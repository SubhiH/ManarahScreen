import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import type { DestinationId, DestinationStatus } from './stream';
import { RelayV2, DRAIN_MS, QUEUE_MS, type Drain } from './relay-v2';
import { RelayQueue } from './relay-queue';
import { streamEvent } from './stream-log';

// See STREAMING_RELAY.md. Always validate a complete pair from the same source.
type Config = { endpoint: string; key: string };
export function relayConfig(settings?: { origin: string; key: string }): Config | undefined {
  const key = (settings ? settings.key : process.env.STREAM_RELAY_KEY)?.trim();
  const origin = (settings ? settings.origin : process.env.STREAM_RELAY_URL)?.trim();
  if (!key || !origin || !/^[!-~]{32,512}$/.test(key) || !/^https:\/\/[^\s/@?#\\]+\/?$/i.test(origin)) return;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
    return { endpoint: 'wss://' + url.host + '/api/relay/video', key };
  } catch {
    return;
  }
}

export class RelayError extends Error {}
const UPDATE_RELAY = 'This server requires a relay update. Update the relay or select Direct.';

const TIMEOUT = 10_000;
const WRITE_WINDOW = 128 * 1024;
const states = ['connecting', 'live', 'retrying', 'error'] as const;
type Output = { playedSeconds?: number; restarts?: number; skippedFrames?: number; state: typeof states[number]; liveSince?: number; sendKbps?: number; behind?: number };
type Target = { id: DestinationId; url: string };

function counter(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function measurement(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function observations(m: Record<string, unknown>) {
  const b = m.buffer as Record<string, unknown> | undefined;
  const trip = m.roundTripMs as Record<string, unknown> | undefined;
  return {
    tooSlow: m.tooSlow === true, pace: measurement(b?.pace), fillSeconds: measurement(b?.fillSeconds),
    wireBytes: counter(m.receivedBytes), recoveredChunks: counter(m.recoveredChunks),
    wireKbps5: counter(b?.receiveKbps5), wireKbps30: counter(b?.receiveKbps30),
    abandonedChunks: counter(m.abandonedChunks), recoveredFrames: counter(m.recoveredFrames),
    rttMs: counter(trip?.last), underruns: counter(b?.underruns), underrunSeconds: measurement(b?.underrunSeconds),
    undecodableFrames: counter(b?.undecodableFrames), longestGapMs: counter(b?.longestGapMs),
    playheadMs: measurement(b?.playheadMs), reportedLanes: counter(m.lanes),
  };
}

type Receipt = { at: number; bytes: number };

export type EncoderDiagnostics = {
  level: number; speed?: number; height?: number; cameraWidth?: number; cameraHeight?: number;
  cameraFps?: number; encoderFps?: number; loopMaxMs?: number; fastPreset?: boolean;
  sourceGapMs?: number; droppedFrames?: number;
};

/** Reports are cumulative within one socket. A brief reading is useful for
 * diagnostics, but only trust sustained progress for a multi-level change. */
export function relayReceiveRate(samples: readonly Receipt[], now: number) {
  const first = samples[0];
  const last = samples.at(-1);
  if (!last || now - last.at > 2500 || last.at - first.at < 2000) return;
  const span = last.at - first.at;
  const kbps = Math.round((last.bytes - first.bytes) * 8 / span);
  let advances = 0;
  for (let i = 1; i < samples.length; i++) {
    // A long gap followed by a burst of queued status messages is unreliable.
    if (samples[i].at - samples[i - 1].at > 2500) return { kbps, sustained: false };
    if (samples[i].bytes > samples[i - 1].bytes) advances++;
  }
  return { kbps, sustained: span >= 4000 && advances >= 3 && kbps > 0 };
}

export async function testRelayConnection(config: Config) {
  const probe = new RelayClient(config);
  try {
    await probe.connect(true);
    if (!probe.supportsV2) throw new RelayError(UPDATE_RELAY);
    return 'Relay ready. No video sent.';
  } finally {
    void probe.stop();
  }
}

// An interrupted upload can disappear between two watchdog ticks. Require two
// recent, substantially unacknowledged uploads before changing the encoder.
// Normal reconnects, absent reports and our own quality switches do not count.
export class RelayRecovery {
  private slowAt?: number;
  private lower = false;

  closed(now: number, durationMs: number, sent: number, received: number) {
    if (durationMs < 4500 || !received || received * 2 >= sent) {
      this.slowAt = undefined;
      return;
    }
    if (this.slowAt !== undefined && now - this.slowAt < 30_000) {
      this.lower = true;
      this.slowAt = undefined;
    } else this.slowAt = now;
  }

  takeReduction() {
    const lower = this.lower;
    this.lower = false;
    return lower;
  }

  reset() {
    this.lower = false;
    this.slowAt = undefined;
  }
}

/** One authenticated upload per broadcast. Only v2 can resume a session. */
export class RelayClient {
  private testing = false;
  private transport?: RelayV2;
  private probe?: RelayClient;
  private metrics = observations({});
  private negotiated = false;
  get negotiationComplete() {
    return this.negotiated && (this.connected || (this.transport?.losses ?? this.disconnects) > 0);
  }
  get enhanced() { return !!this.transport; }
  get drainMs() { return this.transport ? DRAIN_MS + (this.transport.waitingToStop ? QUEUE_MS : 0) : 15_000; }
  private supportsPc = false;
  supportsV2 = false;
  readonly testId = randomUUID();
  private produced = 0;
  get encodedBytes() { return this.produced; }
  beforeStop?: () => void;

  diagnostics(level: number, encodedKbps: number, cpuPercent: number, encoderSpeed?: number, source?: EncoderDiagnostics) {
    const stats = this.stats();
    const message = {
      type: 'pc', level, encodedKbps, cpuPercent, previewOpen: false,
      encoderSpeed: Number.isFinite(encoderSpeed) ? encoderSpeed : undefined,
      queueMs: stats.queueAgeMs, queueBytes: stats.pendingBytes,
      droppedBytes: stats.lostBytes,
    };
    if (this.transport) {
      // Relay accepts 40 numbers/booleans. Explicit allowlist: no URLs, keys,
      // titles, destination objects or raw error strings on the control socket.
      const reason = this.transport.gap?.reason;
      const pc = {
        ...message, resent: this.transport.resent, dropped: this.transport.dropped,
        encodedBytes: this.produced, confirmedBytes: stats.receivedBytes, wireBytes: stats.wireBytes,
        wireKbps5: stats.wireKbps5, wireKbps30: stats.wireKbps30,
        // A live camera report uses all 40 slots. Keep the extra rate window on tests only.
        confirmedKbps5: stats.receiveKbps, confirmedKbps30: source?.cameraWidth == null ? stats.receive30sKbps : undefined,
        ...this.transport.flow, lanes: stats.lanes, laneLosses: stats.laneLosses, disconnects: stats.disconnects,
        skipReason: reason === 'time' ? 1 : reason === 'bytes' ? 2 : reason === 'pieces' ? 3 : 0,
        finishing: this.ended && !this.transport.waitingToStop, height: source?.height, cameraWidth: source?.cameraWidth,
        cameraHeight: source?.cameraHeight, cameraFps: source?.cameraFps, encoderFps: source?.encoderFps,
        loopMaxMs: source?.loopMaxMs, fastPreset: source?.fastPreset, sourceGapMs: source?.sourceGapMs,
        droppedFrames: source?.droppedFrames,
      };
      this.transport.send(pc);
      return;
    }
    // The original v1 server closes on any unrecognized control.
    if (this.supportsPc && this.ready && !this.ended) this.control(JSON.stringify(message));
  }

  private socket?: WebSocket;
  private ready = false;
  private ended = false;
  private retry?: NodeJS.Timeout;
  private backoff = 1000;
  private targets: Target[] = [];
  private outputs = new Map<DestinationId, Output>();
  private queue = new RelayQueue();
  private writing = 0;
  private videoTest = false;
  private reserveMs?: number;
  private skippedFrames?: number;
  private framesParsed?: number;
  private lostBytes = 0;
  private lastGap?: { at: number; ageMs: number; pendingBytes: number; firstSeq?: number; lastSeq?: number };
  private gapStart?: number;
  private gapBytes = 0;
  private resets = 0;
  private get sent() { return this.queue.sent; }
  private get received() { return this.queue.received; }
  private outcome?: Drain;
  get drainResult() { return this.transport?.result ?? this.outcome; }
  async connectTestVideo() {
    this.videoTest = true;
    this.targets = [];
    await this.connect();
  }
  private lastProgress = 0;
  private lastStatus?: number;
  private firstMediaAt = 0;
  private rateSamples: Receipt[] = [];
  private longSamples: Receipt[] = [];
  private disconnects = 0;
  private lastDisconnect = 0;
  private closeCause?: 'backlog' | 'unacknowledged' | 'queue_limit' | 'status_timeout' | 'protocol' | 'transport';
  readonly recovery = new RelayRecovery();
  private recording = false;
  private finish?: (drained: boolean) => void;

  constructor(private config: Config, readonly sessionId = randomUUID(), readonly lanes: 0 | 1 | 8 = 0) {}

  /** Exercise the real ingest path without a camera, account or destination.
   * Only receivedBytes reported by the service count toward the result. */
  async testUpload() {
    this.testing = true;
    try {
      await this.connect();
      // Standard MPEG-TS null packets. 150 packets per 50 ms = 4.512 Mbps,
      // enough to exercise the 720p target with some room for fluctuations.
      const data = Buffer.alloc(188 * 150, 0xff);
      for (let i = 0; i < data.length; i += 188) {
        data[i] = 0x47;
        data[i + 1] = 0x1f;
        data[i + 3] = 0x10;
      }
      const start = Date.now();
      while (this.connected && !this.ended && Date.now() - start < 12_000) {
        if (this.pendingBytes < 1_500_000) this.write(data);
        await delay(50);
      }
      if (this.ended) throw new RelayError('Upload test cancelled because a stream is starting.');
      const sample = this.rateSamples.at(-1);
      const ms = sample ? sample.at - start : 0;
      if (ms < 2000) throw new RelayError('No sustained upload report from the relay. Check its connection and try again.');
      return {
        kbps: Math.round(this.received * 8 / ms),
        ms, complete: this.connected && ms >= 10_000,
      };
    } finally {
      this.stop();
    }
  }

  async connect(probe = false): Promise<void> {
    if (!probe && this.lanes) {
      if (this.negotiated) throw new RelayError('This relay session has already started.');
      this.probe = new RelayClient(this.config);
      try { await this.probe.connect(true); }
      finally { this.probe.stop(); }
      if (this.ended) throw new RelayError('Relay start cancelled.');
      this.negotiated = true;
      if (this.probe.supportsV2) {
        this.transport = new RelayV2({
          ...this.config, sessionId: this.sessionId, lanes: this.lanes,
          testId: this.videoTest ? this.testId : undefined,
          ready: () => this.updateTargets(this.targets),
          beforeStop: () => this.beforeStop?.(),
          status: m => this.observe(m),
        });
        try { await this.transport.connect(); }
        catch { throw new RelayError(this.transport.problem ?? 'Relay start cancelled.'); }
        return;
      }
      throw new RelayError(UPDATE_RELAY);
    }
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.config.endpoint, {
        headers: { Authorization: 'Bearer ' + this.config.key },
        handshakeTimeout: TIMEOUT, maxPayload: 16 * 1024, perMessageDeflate: false, followRedirects: false,
      });
      this.socket = socket;
      let accepted = false;
      let reason = 'Could not connect to the relay. Check the service, URL and key.';
      this.closeCause = undefined;
      const timer = setTimeout(() => {
        this.closeCause = 'status_timeout';
        socket.terminate();
      }, TIMEOUT);
      socket.on('open', () => {
        socket.send(JSON.stringify(probe ? { type: 'probe', version: 1 } : {
          type: 'start', version: 1, sessionId: this.sessionId, bufferSeconds: 8,
          testId: this.videoTest ? this.testId : undefined,
        }));
      });
      socket.on('message', (data, binary) => {
        if (socket !== this.socket) return;
        try {
          if (binary) throw new Error();
          const msg = JSON.parse(data.toString());
          if (!accepted) {
            if (msg.type !== 'ready' || msg.version !== 1 || this.ended) throw new Error();
            this.supportsPc = Array.isArray(msg.versions) && msg.versions.includes(1);
            this.supportsV2 = Array.isArray(msg.versions) && msg.versions.includes(2);
            accepted = this.ready = true;
            this.firstMediaAt = this.writing = 0;
            this.finishGap();
            this.rateSamples = [];
            this.longSamples = [];
            this.lastProgress = Date.now();
            if (!probe) {
              this.updateTargets(this.targets);
              streamEvent('relay.connected');
            }
            resolve();
          } else if (msg.type === 'stopped' && this.ended) {
            this.finish?.(true);
          } else if (msg.type === 'status') {
            this.observe(msg);
          } else throw new Error();
          timer.refresh();
        } catch {
          this.closeCause = 'protocol';
          reason = 'Unexpected relay response. Check that the relay supports protocol v1.';
          socket.terminate();
        }
      });
      socket.on('error', () => {
        this.closeCause ??= 'transport';
        socket.terminate();
      });
      socket.on('close', (code) => {
        clearTimeout(timer);
        if (socket !== this.socket) return;
        if (accepted && !this.ended && !probe && !this.testing) {
          const now = Date.now();
          const durationMs = this.firstMediaAt ? now - this.firstMediaAt : 0;
          this.disconnects++;
          this.lastDisconnect = now;
          if (this.closeCause !== 'backlog' && this.closeCause !== 'protocol' && this.closeCause !== 'status_timeout') {
            this.recovery.closed(now, durationMs, this.sent, this.received);
          }
          streamEvent('relay.disconnected', {
            code, cause: this.closeCause ?? 'socket_close', durationMs,
            sentBytes: this.sent, receivedBytes: this.received, pendingBytes: this.pendingBytes,
          });
        }
        const range = this.queue.abandon(Date.now());
        if (range && !this.testing && this.outcome !== 'drained') {
          this.lastGap = { at: Date.now(), ...range };
          streamEvent('relay.unconfirmed', range);
        }
        this.socket = undefined;
        this.ready = false;
        this.reserveMs = this.skippedFrames = this.framesParsed = undefined;
        this.outputs.clear();
        this.finish?.(false);
        if (!accepted) reject(new RelayError(reason));
        else if (!this.ended && !probe && !this.testing && !this.videoTest) this.reconnect();
      });
    });
  }

  private reconnect() {
    if (this.ended) return;
    streamEvent('relay.retry', { delayMs: this.backoff });
    this.retry = setTimeout(() => {
      void this.connect().catch(() => this.reconnect());
    }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 15_000);
  }

  private observe(m: Record<string, unknown>) {
    const bytes = this.transport?.confirmedBytes ?? counter(m.receivedBytes);
    const reports = m.destinations;
    if (bytes === undefined || !Array.isArray(reports)) throw Error();
    this.skippedFrames = counter(m.skippedFrames);
    this.framesParsed = counter(m.framesParsed);
    this.reserveMs = counter(m.reserveMs);
    this.metrics = observations(m);
    this.lastStatus = Date.now();
    if (!this.transport) this.queue.receipt(bytes);
    const now = Date.now();
    if (bytes > (this.rateSamples.at(-1)?.bytes ?? 0)) this.lastProgress = now;
    if (this.firstMediaAt) {
      const receipt = { at: now, bytes };
      this.rateSamples.push(receipt);
      this.longSamples.push(receipt);
      while (this.longSamples.length > 2 && this.longSamples[1].at <= now - 30_000) this.longSamples.shift();
      while (this.rateSamples.length > 2 && this.rateSamples[1].at <= now - 5000) this.rateSamples.shift();
    }
    this.backoff = 1000;
    const next = new Map<DestinationId, Output>();
    for (const r of reports) {
      if (!this.targets.some(t => t.id === r.id) || !states.includes(r.state)) continue;
      const old = this.outputs.get(r.id);
      if (old?.state !== r.state) streamEvent('relay.output', { platform: r.id, state: r.state });
      next.set(r.id, {
        state: r.state,
        playedSeconds: measurement(r.playedSeconds), restarts: counter(r.restarts), skippedFrames: counter(r.skippedFrames),
        liveSince: r.state === 'live' ? old?.liveSince ?? Date.now() : undefined,
        sendKbps: typeof r.sendKbps === 'number' && Number.isFinite(r.sendKbps) ? Math.round(r.sendKbps) : undefined,
        behind: typeof r.behind === 'number' && Number.isFinite(r.behind) ? Math.round(r.behind) : undefined,
      });
    }
    this.outputs = next;
    if (this.sent > bytes && now - this.lastProgress > TIMEOUT) {
      this.closeCause = 'unacknowledged';
      this.socket?.terminate();
    }
  }

  destination(status: DestinationStatus): DestinationStatus {
    if (this.transport?.problem) return { ...status, state: 'error', message: this.transport.problem };
    if (!this.connected) return { ...status, state: 'retrying', message: 'Reconnecting to the relay…' };
    const output = this.outputs.get(status.id);
    if (!output) return { ...status, state: 'connecting', message: 'Waiting for relay output…' };
    const message = output.state === 'error' ? 'Relay could not publish to this destination. Check its RTMPS settings.'
      : output.state === 'retrying' ? 'Relay reconnecting to this platform…' : undefined;
    return { ...status, ...output, message };
  }

  updateTargets(targets: Target[]) {
    if (this.videoTest && targets.length) throw new RelayError('A video test cannot publish.');
    this.targets = targets;
    if (this.transport) return this.transport.send({ type: 'destinations', destinations: targets });
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
      this.control(JSON.stringify({ type: 'destinations', destinations: targets }));
    }
  }

  newRecording() {
    if (this.transport) return this.transport.record();
    this.queue.record();
    if (this.recording && this.ready && this.socket?.readyState === WebSocket.OPEN) {
      this.outputs.clear();
      this.resets++;
      this.reserveMs = this.skippedFrames = this.framesParsed = undefined;
      streamEvent('relay.reset', { pendingBytes: this.pendingBytes });
      this.control(JSON.stringify({ type: 'reset' }));
    }
    this.recording = true;
  }

  private control(message: string) {
    try { this.queue.control(message); }
    catch { this.closeCause = 'queue_limit'; this.socket?.terminate(); return; }
    this.pump();
  }

  private pump() {
    const socket = this.socket;
    if (!this.ready || socket?.readyState !== WebSocket.OPEN) return;
    while (this.writing < WRITE_WINDOW) {
      const item = this.queue.take();
      if (!item) return;
      const data = typeof item === 'string' ? item : item.data;
      this.writing += data.length;
      socket.send(data, (error) => {
        if (socket !== this.socket) return;
        this.writing -= data.length;
        if (error) socket.terminate();
        else this.pump();
      });
    }
  }

  private finishGap() {
    if (this.gapStart === undefined) return;
    const now = Date.now();
    this.lastGap = { at: now, ageMs: now - this.gapStart, pendingBytes: this.gapBytes };
    streamEvent('relay.skipped', { skippedBytes: this.gapBytes, durationMs: now - this.gapStart });
    this.gapStart = undefined;
    this.gapBytes = 0;
  }

  write(buf: Buffer) {
    if (this.ended || !buf.length || (!this.targets.length && !this.testing && !this.videoTest)) return;
    const now = Date.now();
    this.produced += buf.length;
    if (this.transport) {
      if (!this.firstMediaAt) {
        this.firstMediaAt = this.lastProgress = now;
        this.rateSamples.push({ at: now, bytes: 0 });
        this.longSamples.push({ at: now, bytes: 0 });
      }
      return this.transport.write(buf);
    }
    const empty = this.sent === this.received;
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN || !this.queue.append(buf, now)) {
      this.gapStart ??= now;
      this.gapBytes += buf.length;
      this.lostBytes += buf.length;
      if (this.socket?.readyState === WebSocket.OPEN && this.ready) {
        this.closeCause = 'queue_limit';
        this.socket.terminate();
      }
      return;
    }
    if (!this.firstMediaAt) {
      this.firstMediaAt = now;
      this.rateSamples.push({ at: now, bytes: 0 });
      this.longSamples.push({ at: now, bytes: 0 });
    }
    if (empty) this.lastProgress = now;
    this.pump();
  }

  get pendingBytes() { return this.transport?.pending ?? (this.ready ? this.sent - this.received : 0); }
  get connected() { return this.transport?.connected ?? this.ready; }

  get sustainedReceiveKbps() {
    const rate = this.connected && relayReceiveRate(this.rateSamples, Date.now());
    return rate && rate.sustained ? rate.kbps : undefined;
  }

  stats() {
    const now = Date.now();
    const v2 = this.transport;
    const longRate = this.connected && this.longSamples.length && now - this.longSamples[0].at >= 30_000
      ? relayReceiveRate(this.longSamples, now) : undefined;
    const disconnects = v2?.losses ?? this.disconnects;
    return {
      ...this.metrics,
      ...v2?.flow,
      reserveMs: this.reserveMs, skippedFrames: this.skippedFrames, framesParsed: this.framesParsed,
      protocol: v2 ? 2 : 1, targetSeconds: v2 ? 20 : 8, queueAgeMs: v2?.age ?? this.queue.age(now),
      lanes: v2?.openLanes, peakLanes: v2?.peakLanes, laneLosses: v2?.laneLosses, problem: v2?.problem,
      resent: v2?.resent, dropped: v2?.dropped, requestedV2: this.lanes > 0,
      receivedBytes: v2?.confirmedBytes ?? this.received, acknowledgedChunk: v2?.acknowledged ?? this.queue.ackSeq,
      lostBytes: v2?.lostBytes ?? this.lostBytes, lastGap: v2?.gap ?? this.lastGap, resets: v2?.restarts ?? this.resets,
      connected: this.connected, pendingBytes: this.pendingBytes, disconnects,
      recentlyDropped: disconnects > 0 && now - (v2?.lastLoss ?? this.lastDisconnect) < 30_000,
      mediaSeconds: this.firstMediaAt ? Math.floor((now - this.firstMediaAt) / 1000) : 0,
      statusAgeMs: this.lastStatus === undefined ? undefined : now - this.lastStatus,
      receive30sKbps: longRate?.sustained ? longRate.kbps : undefined,
      progressAgeMs: this.pendingBytes ? now - this.lastProgress : 0,
      receiveKbps: this.connected ? relayReceiveRate(this.rateSamples, now)?.kbps : undefined,
    };
  }

  /** Last resort at minimum quality when the time limit is near. */
  discardBacklog() {
    this.closeCause = 'backlog';
    this.socket?.terminate();
  }

  abort() {
    this.probe?.stop();
    if (this.transport) {
      this.ended = true;
      return this.transport.stop(true);
    }
    this.outcome = 'immediate';
    this.ended = true;
    this.finishGap();
    clearTimeout(this.retry);
    this.finish?.(false);
    this.socket?.terminate();
  }

  stop(): Promise<void> | undefined {
    this.probe?.stop();
    if (this.transport) {
      this.ended = true;
      return this.transport.stop();
    }
    if (this.ended) return;
    this.ended = true;
    this.finishGap();
    clearTimeout(this.retry);
    const socket = this.socket;
    if (this.testing || !this.ready || socket?.readyState !== WebSocket.OPEN || !this.sent) {
      this.outcome = this.disconnects || this.lostBytes ? 'interrupted' : 'empty';
      socket?.terminate();
      return;
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.outcome = 'timeout';
        this.finish?.(false);
      }, 15_000);
      this.finish = (drained) => {
        this.finish = undefined;
        clearTimeout(timer);
        this.outcome ??= drained ? 'drained' : 'interrupted';
        streamEvent('relay.stopped', { drained, result: this.outcome });
        socket.terminate();
        resolve();
      };
      this.control(JSON.stringify({ type: 'stop' }));
    });
  }
}
