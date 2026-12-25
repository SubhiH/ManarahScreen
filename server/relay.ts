import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { DestinationId, DestinationStatus } from './stream';
import { streamEvent } from './stream-log';

// See STREAMING_RELAY.md. Neither the endpoint nor its credential is a browser setting.
type Config = { endpoint: string; key: string };
export function relayConfig(): Config | undefined {
  const key = process.env.STREAM_RELAY_KEY?.trim();
  const origin = process.env.STREAM_RELAY_URL?.trim();
  if (!key || !origin || !/^[!-~]{32,512}$/.test(key)) return;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
    return { endpoint: 'wss://' + url.host + '/api/relay/video', key };
  } catch {
    return;
  }
}

export class RelayError extends Error {}
export function requireRelay() {
  const config = relayConfig();
  if (!config) throw new RelayError('Configure STREAM_RELAY_URL and STREAM_RELAY_KEY on the display PC, then restart ManarahScreen.');
  return config;
}

const TIMEOUT = 10_000;
const MAX_PENDING = 8 * 1024 * 1024;
const states = ['connecting', 'live', 'retrying', 'error'] as const;
type Output = { state: typeof states[number]; liveSince?: number; sendKbps?: number; behind?: number };
type Target = { id: DestinationId; url: string };

export async function testRelayConnection() {
  const probe = new RelayClient(requireRelay());
  try {
    await probe.connect(true);
    return 'Relay accepted the connection. No video sent.';
  } finally {
    void probe.stop();
  }
}

/** One authenticated upload per broadcast. A new socket always starts at the live edge. */
export class RelayClient {
  private readonly sessionId = randomUUID();
  private socket?: WebSocket;
  private ready = false;
  private ended = false;
  private retry?: NodeJS.Timeout;
  private backoff = 1000;
  private targets: Target[] = [];
  private outputs = new Map<DestinationId, Output>();
  private sent = 0;
  private received = 0;
  private lastProgress = 0;
  private recording = false;
  private finish?: (drained: boolean) => void;

  constructor(private config: Config) {}

  connect(probe = false): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.config.endpoint, {
        headers: { Authorization: 'Bearer ' + this.config.key },
        handshakeTimeout: TIMEOUT, maxPayload: 16 * 1024, perMessageDeflate: false, followRedirects: false,
      });
      this.socket = socket;
      let accepted = false;
      let reason = 'Could not connect to the relay. Check the service, URL and key.';
      const timer = setTimeout(() => socket.terminate(), TIMEOUT);
      socket.on('open', () => {
        socket.send(JSON.stringify(probe ? { type: 'probe', version: 1 } : {
          type: 'start', version: 1, sessionId: this.sessionId, bufferSeconds: 8,
        }));
      });
      socket.on('message', (data, binary) => {
        if (socket !== this.socket) return;
        try {
          if (binary) throw new Error();
          const msg = JSON.parse(data.toString());
          if (!accepted) {
            if (msg.type !== 'ready' || msg.version !== 1 || this.ended) throw new Error();
            accepted = this.ready = true;
            this.sent = this.received = 0;
            this.lastProgress = Date.now();
            if (!probe) {
              this.updateTargets(this.targets);
              streamEvent('relay.connected');
            }
            resolve();
          } else if (msg.type === 'stopped' && this.ended) {
            this.finish?.(true);
          } else if (msg.type === 'status') {
            this.statusUpdate(msg.receivedBytes, msg.destinations);
          } else throw new Error();
          timer.refresh();
        } catch {
          reason = 'Unexpected relay response. Check that the relay supports protocol v1.';
          socket.terminate();
        }
      });
      socket.on('error', () => socket.terminate());
      socket.on('close', () => {
        clearTimeout(timer);
        if (socket !== this.socket) return;
        this.socket = undefined;
        this.ready = false;
        this.outputs.clear();
        this.finish?.(false);
        if (!accepted) reject(new RelayError(reason));
        else if (!this.ended && !probe) this.reconnect();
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

  private statusUpdate(bytes: number, reports: (Output & { id: DestinationId })[]) {
    if (!Number.isSafeInteger(bytes) || bytes < this.received || bytes > this.sent || !Array.isArray(reports)) throw new Error();
    if (bytes > this.received) this.lastProgress = Date.now();
    this.received = bytes;
    this.backoff = 1000;
    const next = new Map<DestinationId, Output>();
    for (const r of reports) {
      if (!this.targets.some(t => t.id === r.id) || !states.includes(r.state)) continue;
      const old = this.outputs.get(r.id);
      if (old?.state !== r.state) streamEvent('relay.output', { platform: r.id, state: r.state });
      next.set(r.id, {
        state: r.state,
        liveSince: r.state === 'live' ? old?.liveSince ?? Date.now() : undefined,
        sendKbps: typeof r.sendKbps === 'number' && Number.isFinite(r.sendKbps) ? Math.round(r.sendKbps) : undefined,
        behind: typeof r.behind === 'number' && Number.isFinite(r.behind) ? Math.round(r.behind) : undefined,
      });
    }
    this.outputs = next;
    if (this.sent > bytes && Date.now() - this.lastProgress > TIMEOUT) this.socket?.terminate();
  }

  destination(status: DestinationStatus): DestinationStatus {
    if (!this.ready) return { ...status, state: 'retrying', message: 'Reconnecting to the relay…' };
    const output = this.outputs.get(status.id);
    if (!output) return { ...status, state: 'connecting', message: 'Waiting for relay output…' };
    const message = output.state === 'error' ? 'Relay could not publish to this destination. Check its RTMPS settings.'
      : output.state === 'retrying' ? 'Relay reconnecting to this platform…' : undefined;
    return { ...status, ...output, message };
  }

  updateTargets(targets: Target[]) {
    this.targets = targets;
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'destinations', destinations: targets }));
    }
  }

  newRecording() {
    if (this.recording && this.ready && this.socket?.readyState === WebSocket.OPEN) {
      this.outputs.clear();
      this.socket.send(JSON.stringify({ type: 'reset' }));
    }
    this.recording = true;
  }

  write(buf: Buffer) {
    const socket = this.socket;
    if (!this.ready || this.ended || socket?.readyState !== WebSocket.OPEN || !this.targets.length) return;
    if (this.pendingBytes + buf.length > MAX_PENDING) {
      socket.terminate();
      return;
    }
    if (this.sent === this.received) this.lastProgress = Date.now();
    this.sent += buf.length;
    socket.send(buf);
  }

  get pendingBytes() { return this.ready ? this.sent - this.received : 0; }
  get connected() { return this.ready; }

  /** Discard queued bytes on a congested connection before changing the encode. */
  discardBacklog() { this.socket?.terminate(); }

  stop(): Promise<void> | undefined {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.retry);
    const socket = this.socket;
    if (!this.ready || socket?.readyState !== WebSocket.OPEN || !this.sent) {
      socket?.terminate();
      return;
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.finish?.(false), 15_000);
      this.finish = (drained) => {
        this.finish = undefined;
        clearTimeout(timer);
        streamEvent('relay.stopped', { drained });
        socket.terminate();
        resolve();
      };
      socket.send(JSON.stringify({ type: 'stop' }));
    });
  }
}
