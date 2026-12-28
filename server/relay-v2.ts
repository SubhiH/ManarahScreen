import WebSocket from 'ws';
import { streamEvent } from './stream-log';

// MIC PROTOCOL.md and the relay's tools/sender.mjs. Only the control socket
// sees destinations. Lanes share one ordered stream, never one copy per lane.
const PIECE = 16 * 1024;
// 60 s at 5 Mbps needs ~36 MiB. Leave room for audio, packaging and bursts.
export const QUEUE_MS = 60_000;
export const QUEUE_BYTES = 48 * 1024 * 1024;
const PIECE_LIMIT = 16_384;
const WINDOW = 48 * 1024;
export const DRAIN_MS = 45_000;
export type Drain = 'drained' | 'missing' | 'interrupted' | 'immediate' | 'timeout' | 'empty';
type Piece = {
  seq: number; generation: number; at: number; data: Buffer;
  sentAt?: number; lane?: Lane; arrived: boolean;
};
type Lane = {
  id: number; socket?: WebSocket; timer?: NodeJS.Timeout; ready: boolean;
  tries: number; window: number; confirmed: number; rated: number; progress: number; outstanding: number;
};
type Options = {
  endpoint: string; key: string; sessionId: string; testId?: string; lanes: 1 | 8;
  ready: () => void; status: (report: Record<string, unknown>) => void;
  beforeStop?: () => void;
};
const delay = (attempt: number) => Math.min(8000, 500 * 2 ** Math.min(attempt, 4)) * (0.75 + Math.random() / 2);
const validSeq = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;

export function frame(piece: Pick<Piece, 'seq' | 'generation' | 'at' | 'data' | 'sentAt'>) {
  const header = Buffer.alloc(12);
  header[0] = 2;
  header[1] = Number(piece.sentAt !== undefined);
  header.writeUInt16BE(piece.generation, 2);
  header.writeUInt32BE(piece.seq, 4);
  header.writeUInt32BE(piece.at >>> 0, 8);
  return Buffer.concat([header, piece.data]);
}

export class RelayV2 {
  private control?: WebSocket;
  private retry?: NodeJS.Timeout;
  private ticker?: NodeJS.Timeout;
  private giveUp?: NodeJS.Timeout;
  private finishingUpload?: NodeJS.Timeout;
  private holdUntil = 0;
  private attempts = 0;
  private lastHeard = 0;
  private readonly start = performance.now();
  private readonly lanes: Lane[];
  private readonly pieces = new Map<number, Piece>();
  private generation = 0;
  private next = 1;
  private submitted = 0;
  private skipTo = 1;
  private first?: { resolve: () => void; reject: (error: Error) => void };
  private complete?: () => void;
  private draining?: Promise<void>;
  private cutting = false;
  private drainLost = false;
  private started = false;
  private lanePeak = 0;
  connected = false;
  result?: Drain;
  problem?: string;
  pending = 0;
  peakBytes = 0;
  peakAgeMs = 0;
  private held = 0;
  acknowledged = 0;
  confirmedBytes = 0;
  lostBytes = 0;
  dropped = 0;
  resent = 0;
  losses = 0;
  laneLosses = 0;
  private laneStalls = 0;
  restarts = 0;
  lastLoss = 0;
  gap?: { at: number; ageMs: number; pendingBytes: number; firstSeq: number; lastSeq: number;
    reason: 'time' | 'bytes' | 'pieces' };

  constructor(private options: Options) {
    this.lanes = Array.from({ length: options.lanes }, (_, i) => ({
      id: i + 1, ready: false, tries: 0, window: WINDOW, outstanding: 0,
      confirmed: 0, rated: 0, progress: 0,
    }));
  }

  private now() { return Math.round(performance.now() - this.start); }
  private get oldest() { return this.pieces.values().next().value; }
  get age() { return this.oldest ? this.now() - this.oldest.at : 0; }
  get openLanes() { return this.lanes.filter(l => l.ready).length; }
  get peakLanes() { return this.lanePeak; }
  get waitingToStop() { return !!this.finishingUpload; }
  get flow() {
    const flightBytes = this.lanes.reduce((sum, l) => sum + l.outstanding, 0);
    return {
      flightBytes, heldBytes: this.held, unsentBytes: this.pending - this.held - flightBytes,
      laneStalls: this.laneStalls,
      windowBytes: this.lanes.reduce((sum, l) => sum + (l.ready ? l.window : 0), 0),
      socketBytes: this.lanes.reduce((sum, l) => sum + (l.socket?.bufferedAmount ?? 0), 0),
      peakBytes: this.peakBytes, peakAgeMs: this.peakAgeMs,
      queueLimitMs: QUEUE_MS, queueLimitBytes: QUEUE_BYTES,
    };
  }

  record() { this.generation = (this.generation + 1) & 0xffff; }

  write(bytes: Buffer) {
    if (this.draining || this.result) return;
    const at = this.now();
    for (let i = 0; i < bytes.length; i += PIECE) {
      const data = Buffer.from(bytes.subarray(i, i + PIECE));
      const seq = this.next++;
      this.pieces.set(seq, { seq, at, data, generation: this.generation, arrived: false });
      this.pending += data.length;
      this.peakBytes = Math.max(this.peakBytes, this.pending);
      if (this.pending > QUEUE_BYTES || this.pieces.size > PIECE_LIMIT) this.trim();
    }
    this.pump();
  }

  private release(p: Piece, confirmed = false) {
    if (!p.lane) return;
    p.lane.outstanding -= p.data.length;
    if (confirmed) {
      p.lane.confirmed += p.data.length;
      p.lane.progress = this.now();
    }
    p.lane = undefined;
  }

  private trim() {
    const ageMs = this.age;
    this.peakAgeMs = Math.max(this.peakAgeMs, ageMs);
    if (this.pending <= QUEUE_BYTES && ageMs <= QUEUE_MS && this.pieces.size <= PIECE_LIMIT) return;
    const reason = this.pending > QUEUE_BYTES ? 'bytes' : ageMs > QUEUE_MS ? 'time' : 'pieces';
    const firstSeq = this.oldest!.seq;
    let pendingBytes = 0;
    for (const p of this.pieces.values()) {
      if (this.pending <= QUEUE_BYTES / 2 && this.age <= QUEUE_MS / 2 && this.pieces.size <= PIECE_LIMIT / 2) break;
      this.release(p);
      this.pieces.delete(p.seq);
      this.pending -= p.data.length;
      this.skipTo = p.seq + 1;
      if (p.arrived) this.held -= p.data.length;
      else {
        this.dropped++;
        this.lostBytes += p.data.length;
        pendingBytes += p.data.length;
      }
    }
    this.gap = { firstSeq, lastSeq: this.skipTo - 1, at: Date.now(), ageMs, pendingBytes, reason };
    streamEvent('relay.skip', this.gap);
    this.send({ type: 'skip', to: this.skipTo });
  }

  private best(size: number, except?: Lane) {
    let best: Lane | undefined;
    for (const l of this.lanes) {
      if (!l.ready || l === except || l.socket?.readyState !== WebSocket.OPEN || l.outstanding + size > l.window) continue;
      if (!best || l.outstanding / l.window < best.outstanding / best.window) best = l;
    }
    return best;
  }

  private give(p: Piece, l: Lane) {
    this.release(p);
    if (p.sentAt !== undefined) this.resent++;
    const payload = frame(p);
    p.lane = l;
    p.sentAt = this.now();
    if (!l.outstanding) l.progress = p.sentAt;
    l.outstanding += p.data.length;
    this.submitted = Math.max(this.submitted, p.seq);
    l.socket!.send(payload);
  }

  private pump() {
    if (this.result || this.cutting || this.drainLost || this.now() < this.holdUntil) return;
    for (const p of this.pieces.values()) {
      if (p.arrived || p.lane) continue;
      const lane = this.best(p.data.length);
      if (!lane) break;
      this.give(p, lane);
    }
  }

  // Selective receipts free lane capacity. Only the contiguous prefix can
  // leave memory. An earlier control socket cannot update a newer session.
  private ack(seq: unknown, highest: unknown, missing: unknown) {
    if (!validSeq(seq) || !validSeq(highest) || highest < seq ||
        !Array.isArray(missing) || missing.length > 64 || (highest > seq && missing[0]?.[0] !== seq + 1)) throw Error();
    if (highest > Math.max(this.submitted, this.skipTo - 1)) {
      // After ten seconds a draining relay skips a missing tail. It can
      // advance past unsent pieces. Wait for stopped.missing, never credit them.
      if (this.draining && seq === this.next - 1 && highest === seq) {
        this.drainLost = true;
        return;
      }
      throw Error();
    }
    if (seq < this.acknowledged) return;
    let end = seq;
    for (const pair of missing) {
      if (!Array.isArray(pair) || pair.length !== 2 || !validSeq(pair[0]) || !validSeq(pair[1]) ||
          pair[0] <= end || pair[1] < pair[0] || pair[1] > highest) throw Error();
      end = pair[1];
    }
    const now = this.now();
    let gap = 0;
    for (const p of this.pieces.values()) {
      if (p.seq > highest) break;
      while (gap < missing.length && p.seq > missing[gap][1]) gap++;
      if (gap < missing.length && p.seq >= missing[gap][0]) continue;
      if (p.sentAt === undefined) throw Error();
      this.release(p, true);
      if (!p.arrived) this.held += p.data.length;
      p.arrived = true;
      if (p.seq <= seq) {
        this.pieces.delete(p.seq);
        this.pending -= p.data.length;
        this.held -= p.data.length;
        this.confirmedBytes += p.data.length;
      }
    }
    this.acknowledged = seq;
    for (const l of this.lanes) {
      const span = now - l.rated;
      if (!l.ready || span < 1000) continue;
      // A two-second window on a slow lane can queue a piece almost to the
      // 2.5 s resend threshold. Allow four 250 ms ACK intervals instead.
      l.window = Math.round(Math.min(512 * 1024, Math.max(32 * 1024, l.window * 0.7, l.confirmed * 1000 / span)));
      l.rated = now;
      l.confirmed = 0;
    }
    const first = this.pieces.get(seq + 1);
    if (first?.lane && first.seq < highest && now - first.sentAt! >= 2500) {
      const other = this.best(first.data.length, first.lane);
      if (other) this.give(first, other);
    }
    this.pump();
    if (this.finishingUpload && !this.pending && this.connected) this.beginDrain();
  }

  connect() {
    return new Promise<void>((resolve, reject) => {
      this.first = { resolve, reject };
      this.ticker = setInterval(() => {
        const now = this.now();
        if (this.control && now - this.lastHeard > 8000) this.control.terminate();
        for (const l of this.lanes) {
          if (this.connected && l.ready && l.outstanding && now - l.progress > 6000 &&
              l.socket?.readyState === WebSocket.OPEN) {
            this.laneStalls++;
            streamEvent('relay.lane_stalled', { lane: l.id, pendingBytes: l.outstanding, stalledMs: now - l.progress });
            l.socket.terminate();
          }
        }
        if (!this.draining) this.trim();
      }, 250);
      this.openControl();
    });
  }

  private dial() {
    const ws = new WebSocket(this.options.endpoint, {
      headers: { Authorization: 'Bearer ' + this.options.key },
      handshakeTimeout: 10_000, maxPayload: 16 * 1024, perMessageDeflate: false, followRedirects: false,
    });
    ws.on('error', () => ws.terminate());
    ws.on('unexpected-response', (_, res) => {
      if (res.statusCode && [401, 403, 429].includes(res.statusCode)) this.fail('Relay refused access. Check the relay settings.');
      ws.terminate();
    });
    return ws;
  }

  send(message: object) {
    if (this.connected && this.control?.readyState === WebSocket.OPEN) this.control.send(JSON.stringify(message));
  }

  private openControl() {
    if (this.result) return;
    const ws = this.control = this.dial();
    this.lastHeard = this.now();
    let requested = 1;
    ws.on('open', () => {
      requested = this.oldest?.seq ?? this.next;
      ws.send(JSON.stringify({ type: 'start', version: 2, bufferSeconds: 20, seq: requested,
        sessionId: this.options.sessionId, testId: this.options.testId }));
    });
    ws.on('message', (raw, binary) => {
      if (this.result || ws !== this.control) return;
      this.lastHeard = this.now();
      try {
        if (binary) throw Error();
        const m = JSON.parse(raw.toString());
        if (!this.connected) {
          if (m.type !== 'ready' || m.version !== 2 || m.bufferSeconds !== 20 ||
              !validSeq(m.seq) || typeof m.resumed !== 'boolean' || m.seq < requested - 1 ||
              !validSeq(m.maxLanes) || m.maxLanes < this.lanes.length || !validSeq(m.maxChunkBytes) || m.maxChunkBytes < PIECE ||
              (!this.started && m.resumed) || (!m.resumed && m.seq !== requested - 1)) throw Error();
          if (this.started && !m.resumed) {
            // The old drain can no longer be confirmed. Never re-open
            // destinations for a session the operator already stopped.
            if (this.draining) {
              this.drainLost = this.connected = this.cutting = true;
              this.restarts++;
              this.sendStop();
              return;
            }
            this.restarts++;
            this.held = 0;
            this.holdUntil = 0;
            streamEvent('relay.history_lost', { firstSeq: requested });
            // Rejoin every lane to the new relay session before replay.
            for (const l of this.lanes) {
              l.ready = false;
              l.socket?.terminate();
            }
            for (const p of this.pieces.values()) {
              this.release(p);
              p.arrived = false;
            }
          }
          this.ack(m.seq, m.seq, []);
          this.connected = this.started = true;
          this.attempts = 0;
          if (this.skipTo > requested) this.send({ type: 'skip', to: this.skipTo });
          this.options.ready();
          for (const l of this.lanes) if (!l.socket && !l.timer) this.openLane(l);
          if (this.finishingUpload && !this.pending) this.beginDrain();
          else if (this.draining && !this.finishingUpload) this.sendStop();
          this.first?.resolve();
          this.first = undefined;
          streamEvent('relay.connected', { protocol: 2, resumed: m.resumed, lanes: this.lanes.length });
        } else if (m.type === 'ack') this.ack(m.seq, m.highest, m.missing);
        else if (m.type === 'status') {
          // Pace catch-up when playback already has extra reserve. Let a
          // missed status expire so it cannot wedge the upload.
          this.holdUntil = validSeq(m.reserveMs) && m.reserveMs >= 28_000 ? this.now() + 1500 : 0;
          this.options.status(m);
        }
        else if (m.type === 'stopped' && this.draining) {
          switch (m.result) {
            case 'complete':
              if (this.drainLost || this.dropped || this.restarts || this.submitted < this.next - 1) return this.end('missing');
              // A short final drain can finish before the next periodic ack.
              this.ack(this.next - 1, this.next - 1, []);
              return this.end('drained');
            case 'missing': return this.end('missing');
            case 'cut': return this.end(this.drainLost ? 'interrupted' : 'immediate');
            case 'timeout': return this.end('timeout');
            default: throw Error();
          }
        } else throw Error();
      } catch { this.fail('Invalid relay v2 control message.'); }
    });
    ws.on('close', code => {
      if (this.result || ws !== this.control) return;
      this.control = undefined;
      this.connected = false;
      if (!this.started || code === 1008 || code === 1009 || code === 1013) {
        return this.fail(code === 1008 ? 'Relay refused the session. Check for another broadcast.' :
          code === 1013 ? 'Relay encoder unavailable.' : 'Relay v2 connection failed.');
      }
      this.losses++;
      this.lastLoss = Date.now();
      streamEvent('relay.control_lost', { code, pendingBytes: this.pending });
      this.retry = setTimeout(() => this.openControl(), delay(this.attempts++));
    });
  }

  private openLane(lane: Lane) {
    lane.timer = undefined;
    if (!this.connected || this.result) return;
    const ws = lane.socket = this.dial();
    const timer = setTimeout(() => ws.terminate(), 8000);
    ws.on('open', () => ws.send(JSON.stringify({
      type: 'lane', version: 2, lane: lane.id, sessionId: this.options.sessionId,
    })));
    ws.on('message', (raw, binary) => {
      if (this.result || lane.socket !== ws) return;
      try {
        const msg = JSON.parse(raw.toString());
        if (binary || lane.ready || msg.type !== 'ready' || msg.version !== 2 || msg.lane !== lane.id) throw Error();
        clearTimeout(timer);
        lane.ready = true;
        lane.tries = lane.confirmed = 0;
        lane.rated = this.now();
        lane.window = WINDOW;
        this.lanePeak = Math.max(this.lanePeak, this.openLanes);
        this.pump();
      } catch { this.fail('Invalid relay v2 lane response.'); }
    });
    ws.on('close', code => {
      clearTimeout(timer);
      if (this.result || lane.socket !== ws) return;
      lane.socket = undefined;
      lane.ready = false;
      for (const p of this.pieces.values()) if (p.lane === lane) this.release(p);
      this.laneLosses++;
      streamEvent('relay.lane_lost', { lane: lane.id, code });
      if (code === 1009 || code === 1013) return this.fail('Relay rejected a video connection.');
      if (code === 1008) {
        // Missing session. Wait for control to re-establish ownership.
        this.control?.terminate();
      } else lane.timer = setTimeout(() => this.openLane(lane), delay(lane.tries++));
      this.pump();
    });
  }

  private sendStop() {
    if (this.connected) this.options.beforeStop?.();
    this.send(this.cutting ? { type: 'stop', now: true } : { type: 'stop', seq: this.next - 1 });
  }

  private beginDrain() {
    clearTimeout(this.finishingUpload);
    this.finishingUpload = undefined;
    this.sendStop();
    clearTimeout(this.giveUp);
    this.giveUp = setTimeout(() => this.end(this.cutting ? 'immediate' : 'timeout'), this.cutting ? 2000 : DRAIN_MS);
  }

  stop(now = false) {
    if (this.result) return Promise.resolve();
    if (!this.started) {
      this.end(now ? 'immediate' : 'empty');
      return Promise.resolve();
    }
    if (this.draining && (!now || this.cutting)) return this.draining;
    this.draining ??= new Promise<void>(resolve => { this.complete = resolve; });
    this.cutting ||= now;
    // The relay only waits ten seconds for missing data after 'stop'.
    // Finish a substantial backlog before starting that countdown.
    if (!now && this.pending && (!this.connected || this.age >= 2000 || this.pending > 512 * 1024)) {
      this.finishingUpload = setTimeout(() => this.beginDrain(), QUEUE_MS);
    } else this.beginDrain();
    return this.draining;
  }

  private fail(message: string) {
    this.problem = message;
    this.end('interrupted');
  }

  private end(result: Drain) {
    if (this.result) return;
    this.result = result;
    this.connected = false;
    clearTimeout(this.finishingUpload);
    this.finishingUpload = undefined;
    clearTimeout(this.giveUp);
    clearInterval(this.ticker);
    clearTimeout(this.retry);
    this.control?.terminate();
    for (const l of this.lanes) {
      clearTimeout(l.timer);
      l.socket?.terminate();
    }
    this.first?.reject(new Error(this.problem ?? 'Relay start cancelled.'));
    this.complete?.();
    streamEvent('relay.stopped', { protocol: 2, result, resent: this.resent, dropped: this.dropped });
  }
}
