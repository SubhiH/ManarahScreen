import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { RelayClient, type EncoderDiagnostics } from './relay';
import { DirectBitrate, planDirectStart } from './direct-quality';
import { FULL_HD, HD, RelayBitrate, relayStart, type StableRate } from './relay-quality';
import { startLoopMonitor, streamEvent, streamFailure } from './stream-log';

/**
 * Streams the display's camera and mic to YouTube and a Facebook Page, from
 * the display PC directly or via a single upload to the MIC relay.
 *
 * The camera (NDI) and the mic only exist inside Chrome on the display, so the
 * display page records them (MediaRecorder, WebM) and POSTs the recording to
 * this server in short pieces. From there:
 *
 *   display ──WebM──▶ encoder ffmpeg ──MPEG-TS──▶ pusher ffmpeg ──RTMPS──▶ YouTube
 *                     (H.264 + AAC,          └──▶ pusher ffmpeg ──RTMPS──▶ Facebook
 *                      encoded once)
 *
 * The video is encoded once; each destination gets its own small "pusher"
 * process that only copies it out. If one platform drops, only its pusher
 * restarts — the other keeps streaming.
 *
 * In Direct mode the PC uploads each copy. In Relay mode the remote host does the fan-out.
 * Direct measures local pusher progress. Relay also confirms remote delivery.
 *
 * Only a display opened on this PC itself (localhost) is accepted as the
 * source, so another screen or laptop on the network can't feed the stream.
 */

export type DestinationId = 'youtube' | 'facebook';

export type DestinationConfig = {
  id: DestinationId;
  label: string;
  /** rtmp:// or rtmps:// server URL, as the platform shows it. */
  url: string;
  key: string;
};

export type StreamQuality = '720p' | '1080p';

export type DestinationStatus = {
  id: DestinationId;
  label: string;
  /**
   * preparing: getting its stream address (e.g. creating the YouTube broadcast).
   * error: gave up on it for this stream; `message` says why.
   */
  state: 'preparing' | 'idle' | 'connecting' | 'live' | 'retrying' | 'error';
  message?: string;
  /** ms epoch when it last became live. */
  liveSince?: number;
  /** Where viewers watch it, when known. */
  watchUrl?: string;
  /** While live: seconds of video waiting to be uploaded to it (latency added by a slow upload). */
  behind?: number;
  /** Rate accepted by the local pusher, kbit/s. */
  sendKbps?: number;
  playedSeconds?: number;
  restarts?: number;
  skippedFrames?: number;
};

export type StreamStatus = {
  /** An admin pressed Go Live and hasn't pressed Stop. */
  on: boolean;
  /** The display is sending video right now. */
  receiving: boolean;
  /** Seconds since the last piece of video arrived; null if none this run. */
  lastChunkAgo: number | null;
  /** What the display said went wrong (camera, mic, permission), if anything. */
  sourceError?: string;
  /** The display is sending video without sound (no microphone); silence is added. */
  silentAudio: boolean;
  sourceFps?: number;
  /**
   * The mic, as the display measures it: the loudest level in the last second
   * (dBFS, 0 is the loudest possible) and how many seconds it has been quiet.
   * Undefined when not receiving or not measured.
   */
  sound?: { level: number; quietFor: number };
  encoder: { running: boolean; fps?: number; speed?: string; error?: string };
  /**
   * What goes out to each platform while on. `reduced`: lowered from the chosen
   * quality to fit the upload. `changing`: switching to a lower one right now.
   * `floor`: already the lowest.
   */
  quality?: { height: number; videoKbps: number; reduced: boolean; changing: boolean; floor: boolean };
  relay?: ReturnType<RelayClient['stats']> & { behind: number };
  destinations: DestinationStatus[];
  ffmpeg: string;
};

/**
 * Legacy single-lane relay ladder. Current Direct and v2 streams keep their chosen height.
 */
type Level = { height: number; videoKbps: number; audioKbps: number };
const LEVELS: Level[] = [
  { height: 1080, videoKbps: 4500, audioKbps: 128 },
  { height: 720, videoKbps: 3000, audioKbps: 128 },
  { height: 720, videoKbps: 2000, audioKbps: 128 },
  { height: 720, videoKbps: 1400, audioKbps: 128 },
  { height: 540, videoKbps: 1000, audioKbps: 96 },
  { height: 480, videoKbps: 700, audioKbps: 96 },
  { height: 360, videoKbps: 450, audioKbps: 64 },
  { height: 360, videoKbps: 300, audioKbps: 64 },
];
// Keep synthetic tests and live broadcasts on the same H.264 settings.
export function encoderOptions(enhanced: boolean, fast = false) {
  return enhanced ? ['-preset', fast ? 'veryfast' : 'medium', '-bf', '2']
    : ['-preset', 'veryfast', '-tune', 'zerolatency'];
}

// Keep the same VBV ceiling and two-second buffer. Live video can
// spend fewer bits on still scenes. Synthetic capacity tests stay fixed-rate.
export function liveRateOptions(enhanced: boolean, kbps: number) {
  return [
    ...(enhanced ? ['-crf', '18'] : ['-b:v', kbps + 'k']),
    '-maxrate', kbps + 'k', '-bufsize', kbps * 2 + 'k',
  ];
}
const TOP_LEVEL: Record<StreamQuality, number> = { '1080p': 0, '720p': 1 };
/** What one copy needs from the upload, kbit/s: video + audio + a little for packaging. */
function levelKbps(l: Level): number {
  return Math.round((l.videoKbps + l.audioKbps) * 1.08);
}
function levelForBudget(level: number, budgetKbps: number) {
  while (level < LEVELS.length - 1 && levelKbps(LEVELS[level]) > budgetKbps) level++;
  return level;
}
const UPLOAD_SHARE = 0.8;
/** Relay v2 learns from confirmed video. Legacy uploads use the supplied budget. */
export function planStreamStart(quality: StreamQuality, uploadMbps: number, copies: number,
  relayMeasurements?: readonly { height?: number; videoKbps: number; encodedKbps?: number }[], enhanced = false, saved?: StableRate) {
  const budget = uploadMbps > 0 ? uploadMbps * 1000 * UPLOAD_SHARE : Infinity;
  const cost = (l: Level) => Math.max(levelKbps(l), ...(relayMeasurements ?? [])
    .filter(r => r.videoKbps === l.videoKbps && (r.height === undefined || r.height === l.height))
    .map(r => r.encodedKbps ?? 0));
  if (enhanced) {
    const levels = quality === '1080p' ? FULL_HD : HD;
    const level = relayStart(levels[0].height, saved);
    const { height, videoKbps } = levels[level];
    return { level, copies, height, videoKbps, totalKbps: cost(levels[level]) * copies, overBudget: false };
  }
  const levels = LEVELS;
  let level = relayMeasurements && !uploadMbps && quality === '720p' ? 3 : TOP_LEVEL[quality];
  while (level < levels.length - 1 && cost(levels[level]) * copies > budget) level++;
  const { height, videoKbps } = levels[level];
  const totalKbps = cost(levels[level]) * copies;
  return { level, copies, height, videoKbps, totalKbps, overBudget: totalKbps > budget };
}

/** A sustained relay backlog costs a fresh connection and buffer refill.
 * Use the single-upload budget once, without changing the next broadcast. */
export function relayBacklogLevel(current: number, receiveKbps?: number) {
  const next = Math.min(current + 1, LEVELS.length - 1);
  if (!receiveKbps || receiveKbps < 0 || !Number.isFinite(receiveKbps)) return next;
  return levelForBudget(next, receiveKbps * UPLOAD_SHARE);
}

/** A platform this many seconds behind (video waiting to upload) gets a lower quality. */
const BEHIND_LIMIT_S = 8;
/** How far back the upload speed is measured. */
const UPLOAD_WINDOW_MS = 30_000;
/** Start timing a persistent backlog once two seconds are queued. */
const SATURATED_S = 2;
const SUSTAINED_MS = 6_000;
/**
 * Plan to use this share of the measured upload. The measurement runs high (it counts what the
 * platforms' FFmpeg took, and right after the upload slows, network buffers on the way still soak
 * some of that up), and other traffic and busy scenes need room too. Too low a guess costs
 * quality for this stream only; too high costs viewers another pause when it steps down again.
 */
const UPLOAD_HEADROOM = 0.6;
/** Give a blocked connection one fresh attempt before reducing the shared encode. */
const STALL_MS = 15_000;
/** At the lowest quality a trickle of data can keep the socket alive while
 * the queue grows indefinitely. Discard stale video, spacing out retries. */
const FLOOR_BACKLOG_S = 30;
const FLOOR_RECOVERY_MS = 30_000;
const MAX_DIRECT_QUEUE_MS = 60_000;
const SAMPLE_MS = 10_000;
const FPS = 30;
/** No video from the display for this long ends the encoder (the platforms see the stream drop). */
const SOURCE_TIMEOUT_MS = 15_000;
/** A pusher that has buffered this much unsent video is stuck; restart it. */
const PUSHER_BACKLOG_BYTES = 32 * 1024 * 1024;
const RETRY_MIN_MS = 3_000;
const RETRY_MAX_MS = 30_000;
/** A pusher that kept going this long counts as connected, and resets the retry delay. */
const HEALTHY_AFTER_MS = 5_000;
/**
 * One display tab feeds the stream at a time. It holds the job as long as it
 * keeps checking in; a second tab (or a preview) waits instead of restarting
 * the recording every few seconds.
 */
const SOURCE_LEASE_MS = 10_000;
/**
 * Louder than this counts as sound. A connected mic or mixer with nothing
 * said sits well below it (around -70 dBFS or lower); speech peaks far above.
 */
export const SOUND_DB = -50;

export function resolveFfmpeg(): string {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    // Bundled binary from the ffmpeg-static package (downloaded by npm install).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const bundled: unknown = require('ffmpeg-static');
    if (typeof bundled === 'string' && fs.existsSync(bundled)) return bundled;
  } catch {
    /* not installed: fall back to ffmpeg on PATH */
  }
  return 'ffmpeg';
}

/** Joins a server URL and a stream key the way the platforms expect. */
export function ingestUrl(url: string, key: string): string {
  const base = url.trim();
  const k = key.trim();
  // A full address with the key already in it (Facebook's stream URL, if it can't be split).
  if (!k) return base;
  return base.endsWith('/') ? `${base}${k}` : `${base}/${k}`;
}

type Pusher = {
  /** null while preparing or after an error: nothing to push to. */
  dest: DestinationConfig | null;
  proc: ChildProcessWithoutNullStreams | null;
  status: DestinationStatus;
  startedAt: number;
  retryMs: number;
  retryTimer: NodeJS.Timeout | null;
  lastProgressAt: number;
  outputTime: number;
  lastRecoveryAt?: number;
  peakQueuedBytes: number;
  muxedBytes?: number;
  sampledBytes: number;
  sampledAt: number;
  /**
   * Video waiting for this pusher, handed over one piece at a time. (Node would
   * otherwise batch everything waiting into one big write and only count it gone
   * once all of it is, so how fast the upload really goes would show only in jumps.)
   */
  queue: { buf: Buffer; at: number }[];
  writingSince?: number;
  queuedBytes: number;
  writing: boolean;
  /** Bytes queued for this pusher process; minus what's still queued = what it took. */
  written: number;
  samples: { at: number; taken: number; queued: number }[];
  behind?: number;
  /** Since when it has been SATURATED_S or more behind. */
  behindSince?: number;
  sendKbps?: number;
};

type Run = {
  flushingTo?: Pick<RelayClient, 'write'>;
  replacing?: boolean;
  preset: string;
  session: string;
  nextSeq: number;
  silentAudio: boolean;
  sourceFps?: number;
  camera?: { width: number; height: number };
  startedAt: number;
  /** Latest mic level from the display (dBFS); undefined if it doesn't measure. */
  soundLevel?: number;
  lastSoundAt?: number;
  encoder: ChildProcessWithoutNullStreams;
  encoderError?: string;
  fps?: number;
  speed?: string;
  /** Bytes the encoder has put out, sampled to know its real rate. */
  outBytes: number;
  samples: { at: number; bytes: number }[];
  inputBytes: number;
  sampledOutBytes: number;
  maxGapMs: number;
  maxQueueMs?: number;
  maxDrainMs: number;
  droppedFrames?: number;
  duplicateFrames?: number;
};

export function cpuTotals() {
  let idle = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.user + times.sys + times.nice + times.irq + times.idle;
  }
  return { idle, total };
}

/** The admin preview is paused during broadcasts and path tests. Measure
 * FFmpeg production separately from media the relay has confirmed. */
export function monitorUpload(client: RelayClient, encoder: () => EncoderDiagnostics) {
  let cpu = cpuTotals(), bytes = client.encodedBytes, at = performance.now();
  const loop = startLoopMonitor();
  const report = () => {
    const now = performance.now(), current = cpuTotals();
    const percent = Math.round(100 * (1 - (current.idle - cpu.idle) / Math.max(1, current.total - cpu.total)));
    const source = encoder();
    client.diagnostics(source.level, Math.round((client.encodedBytes - bytes) * 8 / Math.max(1, now - at)), percent,
      source.speed, { ...source, loopMaxMs: loop.sample()?.eventLoopMaxMs });
    cpu = current;
    bytes = client.encodedBytes;
    at = now;
  };
  const timer = setInterval(report, 5000);
  client.beforeStop = report;
  return () => { client.beforeStop = undefined; clearInterval(timer); loop.stop(); };
}

export class Streamer {
  private telemetry?: () => void;
  private on = false;
  private relay?: RelayClient;
  private drain?: { id: string; deadline: number; relay: RelayClient; force: () => void };
  private lastDrain?: { at: number; result: string; interruptions: number };

  drainStatus() {
    const d = this.drain;
    return d ? { id: d.id, remainingMs: Math.max(0, d.deadline - Date.now()), pendingBytes: d.relay.pendingBytes } : undefined;
  }

  drainResult() { return this.lastDrain; }

  finishImmediately(id: string) {
    if (!this.drain || this.drain.id !== id) return false;
    this.drain.force();
    return true;
  }

  private async finishRelay(relay: RelayClient, run: Run | null) {
    const stopTelemetry = this.telemetry;
    this.telemetry = undefined;
    // Keep the old encoder paired with its own socket through stdout EOF.
    // No further display chunks can enter this run after stopAll().
    let flushFailed = false;
    let finishFlush: (() => void) | undefined;
    const drain = this.drain = {
      id: randomUUID(), deadline: Date.now() + relay.drainMs + (run ? 3000 : 0), relay,
      force: () => {
        relay.abort();
        finishFlush?.();
      },
    };
    if (run) {
      run.flushingTo = relay;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          flushFailed = true;
          finishFlush?.();
        }, 3000);
        finishFlush = () => {
          clearTimeout(timer);
          run.flushingTo = undefined;
          finishFlush = undefined;
          resolve();
        };
        run.encoder.once('close', code => {
          if (code !== 0) flushFailed = true;
          finishFlush?.();
        });
      });
    }
    const finishing = relay.stop();
    drain.deadline = Date.now() + relay.drainMs;
    await finishing;
    stopTelemetry?.();
    const stats = relay.stats();
    const result = relay.drainResult === 'immediate' ? 'immediate' :
      flushFailed ? 'encoder_incomplete' : relay.drainResult ?? 'interrupted';
    this.lastDrain = { at: Date.now(), result, interruptions: stats.disconnects + stats.resets };
    streamEvent('relay.drain', { ...this.lastDrain, lostBytes: stats.lostBytes });
    if (this.drain === drain) this.drain = undefined;
  }

  private levels = LEVELS;
  private fastPreset = false;
  private pressureSamples = 0;
  private adaptive?: RelayBitrate;
  private direct?: DirectBitrate;
  private directChangeAt = 0;

  stableDirectRate() {
    const d = this.direct;
    return this.on && d?.stable ? { ...d.stable, copies: d.plan.copies } : undefined;
  }

  stableRelayRate() {
    return this.on ? this.adaptive?.stable : undefined;
  }

  private relayBehind = 0;
  private relayBehindSince?: number;
  /** Best quality step for this stream (the chosen quality) and the one in use. */
  private topLevel = TOP_LEVEL['720p'];
  private level = TOP_LEVEL['720p'];
  private floorWarned = false;
  /** Set to ask the display for a new recording (at the new quality); the reason it's told. */
  private newRecordingWanted: string | undefined;
  private run: Run | null = null;
  private pushers = new Map<DestinationId, Pusher>();
  private lastChunkAt = 0;
  private sampledAt = 0;
  private loopMonitor?: ReturnType<typeof startLoopMonitor>;
  private cpu = { idle: 0, total: 0 };
  /** Why the last encoder stopped, kept after it's gone so Admin can say what's wrong. */
  private lastEncoderError: string | undefined;
  private ffmpegCheck: { ok: boolean; version?: string; error?: string; at: number } | null = null;
  private ffmpegChecking = false;
  private sourceError: string | undefined;
  private lease: { client: string; until: number } | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private readonly ffmpeg: string;
  private readonly log: (msg: string) => void;
  private readonly rehearsal?: { testId: string; countFrames: (delta: number) => void };

  constructor(opts: { ffmpeg?: string; log?: (msg: string) => void; rehearsal?: Streamer['rehearsal'] } = {}) {
    this.ffmpeg = opts.ffmpeg ?? resolveFfmpeg();
    this.rehearsal = opts.rehearsal;
    this.log = opts.log ?? ((m) => console.log(`[stream] ${m}`));
  }

  isOn() {
    return this.on;
  }

  /**
   * Whether FFmpeg can run here, for the checklist before going live. Checked
   * once, and again every 30s while it fails (e.g. until npm install is run).
   */
  ffmpegStatus(): { ok: boolean; version?: string; error?: string } | null {
    const c = this.ffmpegCheck;
    if (!this.ffmpegChecking && (!c || (!c.ok && Date.now() - c.at > 30_000))) {
      this.ffmpegChecking = true;
      const done = (r: { ok: boolean; version?: string; error?: string }) => {
        this.ffmpegCheck = { ...r, at: Date.now() };
        this.ffmpegChecking = false;
      };
      try {
        const proc = spawn(this.ffmpeg, ['-hide_banner', '-version'], { windowsHide: true });
        let out = '';
        proc.stdout.on('data', (b: Buffer) => (out += b.toString()));
        proc.on('error', (err) => done({ ok: false, error: this.describeSpawnError(err) }));
        proc.on('close', (code) => {
          if (!this.ffmpegChecking) return; // the error handler already answered
          const version = out.match(/ffmpeg version (\S+)/)?.[1];
          done(code === 0 ? { ok: true, version } : { ok: false, error: `FFmpeg failed to start (exit code ${code}).` });
        });
      } catch (err) {
        done({ ok: false, error: this.describeSpawnError(err as Error) });
      }
    }
    return c ? { ok: c.ok, version: c.version, error: c.error } : null;
  }

  private describeSpawnError(err: Error): string {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? `FFmpeg was not found (${this.ffmpeg}). Run "npm install" on the display PC (it downloads FFmpeg), then restart the server.`
      : `FFmpeg could not start: ${err.message}`;
  }

  start(quality: StreamQuality, plan: ReturnType<typeof planStreamStart> & { ceiling?: number } = planDirectStart(quality, 0, 1), relay?: RelayClient) {
    this.stopAll();
    this.on = true;
    this.relay = relay;
    this.lastDrain = undefined;
    this.relayBehind = 0;
    this.relayBehindSince = undefined;
    this.fastPreset = false;
    this.pressureSamples = 0;
    this.directChangeAt = 0;
    this.direct = relay ? undefined : new DirectBitrate(plan.ceiling === undefined
      ? planDirectStart(quality, 0, plan.copies) : { ...plan, ceiling: plan.ceiling });
    this.levels = this.direct?.levels ?? (relay?.lanes ? (plan.height === 1080 ? FULL_HD : HD) : LEVELS);
    this.topLevel = relay?.lanes || this.direct ? 0 : TOP_LEVEL[quality];
    this.level = this.direct?.plan.level ?? plan.level;
    this.adaptive = relay?.lanes ? new RelayBitrate(this.levels) : undefined;
    this.floorWarned = false;
    this.newRecordingWanted = undefined;
    this.sourceError = undefined;
    this.lastEncoderError = undefined;
    this.lastChunkAt = 0;
    this.sampledAt = Date.now();
    this.loopMonitor = startLoopMonitor();
    this.cpu = cpuTotals();
    if (relay) this.telemetry = monitorUpload(relay, () => ({
      level: this.levels[this.level].videoKbps, speed: parseFloat(this.run?.speed ?? ''),
      height: this.levels[this.level].height, cameraWidth: this.run?.camera?.width,
      cameraHeight: this.run?.camera?.height, cameraFps: this.run?.sourceFps,
      encoderFps: this.run?.fps, fastPreset: this.fastPreset, sourceGapMs: this.run?.maxGapMs,
      droppedFrames: this.run?.droppedFrames,
    }));
    this.watchdog = setInterval(() => {
      this.checkSource();
      this.checkUpload();
      if (Date.now() - this.sampledAt >= SAMPLE_MS) this.sample(true);
    }, 2_000);
    this.log(`on at ${this.levels[this.level].height}p, ${this.levels[this.level].videoKbps} kbps ${relay ? 'to relay' : 'per destination'}`);
  }

  stop() {
    if (!this.on) return;
    this.sample();
    const drain = this.stopAll();
    this.log('off');
    return drain;
  }

  /** Where to send one platform's copy. Replaces any earlier address for it. */
  setDestination(dest: DestinationConfig, watchUrl?: string) {
    if (!this.on) return;
    const p = this.pusherFor(dest.id, dest.label);
    this.stopPusher(p);
    if (p.retryTimer) clearTimeout(p.retryTimer);
    p.retryTimer = null;
    p.retryMs = RETRY_MIN_MS;
    p.dest = dest;
    p.status = {
      id: dest.id,
      label: dest.label,
      state: 'idle',
      message: this.run ? undefined : 'Waiting for video from the display…',
      watchUrl,
    };
    this.updateRelay();
    this.log(`${dest.label}: ready`);
    streamEvent('destination.ready', { platform: dest.id });
  }

  /** A platform that has no address yet (preparing) or won't get one this time (error). */
  setDestinationState(id: DestinationId, label: string, state: 'preparing' | 'error', message: string) {
    if (!this.on) return;
    const p = this.pusherFor(id, label);
    this.stopPusher(p);
    if (p.retryTimer) clearTimeout(p.retryTimer);
    p.retryTimer = null;
    p.dest = null;
    p.status = { id, label, state, message };
    this.updateRelay();
    streamEvent('destination.' + state, { platform: id, reason: state === 'error' ? streamFailure(message) : undefined });
    if (state === 'error') this.log(`${label}: ${message}`);
  }

  /**
   * Whether this display tab may send the video. The first tab to ask gets
   * the job and keeps it while it checks in; others are told to wait.
   */
  claimSource(client: string): boolean {
    if (!this.on || !client || (this.relay?.lanes && !this.relay.negotiationComplete)) return false;
    const now = Date.now();
    if (!this.lease || this.lease.until < now || this.lease.client === client) {
      this.lease = { client, until: now + SOURCE_LEASE_MS };
      return true;
    }
    return false;
  }

  /** The display reports a problem with its camera or mic (undefined: all good). */
  reportSourceError(message: string | undefined) {
    if (this.on && message !== this.sourceError) {
      streamEvent('source.status', { reason: message ? streamFailure(message) : 'recovered' });
    }
    this.sourceError = message?.slice(0, 300) || undefined;
  }

  /**
   * One piece of the display's recording. `seq` 0 starts a new recording
   * (a fresh WebM header), which replaces whatever was running. Returns false
   * when the piece doesn't fit — the display then starts a new recording.
   */
  async acceptChunk(
    piece: {
      client: string; session: string; seq: number; hasAudio: boolean;
      level?: number; sourceFps?: number; queueMs?: number;
      camera?: { width: number; height: number };
    },
    data: Buffer,
  ): Promise<{ ok: boolean; busy?: boolean; newRecording?: boolean; reason?: string }> {
    const { session, seq } = piece;
    if (!this.on) return { ok: false, reason: 'not streaming' };
    if (!this.claimSource(piece.client)) {
      return { ok: false, busy: true, reason: 'another display tab is already sending the video' };
    }
    if (this.newRecordingWanted && seq !== 0) {
      // A new quality needs a new encoder, which needs a recording from its start.
      return { ok: false, newRecording: true, reason: this.newRecordingWanted };
    }
    if (seq === 0) {
      // A lookahead encoder holds frames after the last input write. Drain
      // them under their original generation before starting the next one.
      const prior = this.run;
      if (prior && (this.direct || this.relay?.enhanced)) {
        if (prior.replacing) return { ok: false, busy: true };
        prior.replacing = true;
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => prior.encoder.kill('SIGKILL'), 3000);
          prior.encoder.once('close', code => {
            clearTimeout(timer);
            if (code !== 0) streamEvent('encoder.flush_failed', { code });
            resolve();
          });
          prior.encoder.stdin.end();
        });
        if (!this.on || this.run !== prior) return { ok: false, reason: 'stream ended during encoder change' };
      }
      if (piece.camera) streamEvent('source.camera', piece.camera);
      this.startEncoder(session, !piece.hasAudio);
    } else if (!this.run || this.run.session !== session || seq !== this.run.nextSeq) {
      streamEvent('source.sequence_error', { expected: this.run?.nextSeq, received: seq });
      return { ok: false, reason: 'out of sequence — start a new recording' };
    }
    const run = this.run!;
    if (seq === 0) run.camera = piece.camera;
    run.nextSeq = seq + 1;
    run.sourceFps = piece.sourceFps;
    const now = Date.now();
    if (seq > 0) run.maxGapMs = Math.max(run.maxGapMs, now - this.lastChunkAt);
    if (piece.queueMs !== undefined) run.maxQueueMs = Math.max(run.maxQueueMs ?? 0, piece.queueMs);
    run.inputBytes += data.length;
    this.lastChunkAt = now;
    if (piece.level !== undefined && !run.silentAudio) {
      run.soundLevel = piece.level;
      if (piece.level > SOUND_DB) run.lastSoundAt = this.lastChunkAt;
    }
    if (!data.length) return { ok: true };
    const stdin = run.encoder.stdin;
    if (stdin.destroyed || !stdin.writable) return { ok: false, reason: 'encoder stopped' };
    const flushed = stdin.write(data);
    if (!flushed) {
      // Hold the display's next piece until the encoder catches up.
      await new Promise<void>((resolve) => {
        const done = () => {
          stdin.off('drain', done);
          stdin.off('close', done);
          resolve();
        };
        stdin.on('drain', done);
        stdin.on('close', done);
      });
      run.maxDrainMs = Math.max(run.maxDrainMs, Date.now() - now);
    }
    return { ok: true };
  }

  status(): StreamStatus {
    const now = Date.now();
    const ago = this.lastChunkAt ? (now - this.lastChunkAt) / 1000 : null;
    const receiving = ago !== null && ago * 1000 < SOURCE_TIMEOUT_MS && !!this.run;
    const run = this.run;
    return {
      on: this.on,
      receiving,
      lastChunkAgo: ago === null ? null : Math.round(ago),
      sourceError: this.sourceError,
      silentAudio: !!run?.silentAudio,
      sourceFps: run?.sourceFps,
      sound:
        receiving && run && run.soundLevel !== undefined
          ? {
              level: Math.round(run.soundLevel),
              quietFor: Math.max(0, Math.round((now - (run.lastSoundAt ?? run.startedAt)) / 1000)),
            }
          : undefined,
      encoder: {
        running: !!this.run,
        fps: this.run?.fps,
        speed: this.run?.speed,
        error: this.run?.encoderError ?? this.lastEncoderError,
      },
      quality: this.on
        ? {
            height: this.levels[this.level].height,
            videoKbps: this.levels[this.level].videoKbps,
            reduced: this.level > this.topLevel,
            changing: !!this.newRecordingWanted,
            floor: this.level === this.levels.length - 1,
          }
        : undefined,
      relay: this.relay && {
        ...this.relay.stats(), behind: this.relay.pendingBytes ? Math.round(this.relayBehind) : 0,
      },
      destinations: [...this.pushers.values()].map((p) => {
        if (this.relay && p.dest && receiving) return this.relay.destination(p.status);
        if (!p.proc || p.status.state !== 'live') return { ...p.status };
        return {
          ...p.status,
          behind: p.behind !== undefined ? Math.round(p.behind) : undefined,
          sendKbps: p.sendKbps,
        };
      }),
      ffmpeg: this.ffmpeg,
    };
  }

  /* ---------- internals ---------- */

  /** Summarize existing counters only. Never keep video or write files on the chunk path. */
  private sample(watchCpu = false) {
    const now = Date.now();
    const ms = now - this.sampledAt;
    if (ms <= 0) return;
    const run = this.run;
    const cpu = cpuTotals();
    const total = cpu.total - this.cpu.total;
    const status = this.status();
    const destinations = this.relay ? status.destinations.map(d => ({
      platform: d.id, state: d.state, muxKbps: d.sendKbps, behindSeconds: d.behind,
      playedSeconds: d.playedSeconds, restarts: d.restarts, skippedFrames: d.skippedFrames,
    })) : [...this.pushers.values()].map((p) => {
      const span = now - p.sampledAt;
      const output = p.proc && p.muxedBytes !== undefined && span > 0
        ? Math.round(8 * (p.muxedBytes - p.sampledBytes) / span) : undefined;
      p.sampledAt = now;
      p.sampledBytes = p.muxedBytes ?? 0;
      const peakQueuedBytes = p.peakQueuedBytes;
      p.peakQueuedBytes = p.queuedBytes;
      return {
        platform: p.status.id, state: p.status.state,
        muxKbps: output, pusherInputKbps: p.proc ? p.sendKbps : undefined,
        queuedBytes: p.queuedBytes, peakQueuedBytes,
        behindSeconds: p.proc && p.behind !== undefined ? Number(p.behind.toFixed(2)) : undefined,
        progressAgeMs: p.proc ? now - p.lastProgressAt : undefined,
        mediaMs: p.proc ? Math.round(p.outputTime / 1000) : undefined,
      };
    });
    const hostCpuPct = total > 0 ? Math.round(100 * (1 - (cpu.idle - this.cpu.idle) / total)) : undefined;
    // Ignore startup and brief CPU spikes. Switch once for this broadcast,
    // leaving lookahead and B-frames enabled even on the lighter preset.
    if (watchCpu && run && !run.replacing && (this.direct || this.relay?.enhanced) && !this.fastPreset &&
        !this.newRecordingWanted && ms >= SAMPLE_MS && now - run.startedAt >= SAMPLE_MS) {
      const loaded = (hostCpuPct ?? 0) >= 85;
      this.pressureSamples = loaded ? this.pressureSamples + 1 : 0;
      if (this.pressureSamples >= 2) {
        this.fastPreset = true;
        this.newRecordingWanted = 'switching to a lighter encoder preset';
        streamEvent('encoder.cpu_fallback', { hostCpuPct, preset: 'veryfast' });
        this.log(this.newRecordingWanted);
      }
    }
    streamEvent('sample', {
      testId: this.rehearsal?.testId,
      preset: run?.preset,
      ms,
      ...this.loopMonitor?.sample(),
      relay: status.relay,
      hostCpuPct,
      freeMB: Math.round(os.freemem() / 1048576),
      receiving: status.receiving,
      lastChunkAgo: status.lastChunkAgo,
      inputKbps: run ? Math.round(8 * run.inputBytes / ms) : 0,
      maxGapMs: run?.maxGapMs, maxBrowserQueueMs: run?.maxQueueMs, maxEncoderWaitMs: run?.maxDrainMs,
      cameraFps: run?.sourceFps, silentAudio: run?.silentAudio, quietSeconds: status.sound?.quietFor,
      encoderFps: run?.fps, speed: run?.speed ? parseFloat(run.speed) : undefined,
      droppedFrames: run?.droppedFrames, duplicateFrames: run?.duplicateFrames,
      encodedKbps: run ? Math.round(8 * (run.outBytes - run.sampledOutBytes) / ms) : 0,
      height: this.levels[this.level].height, targetKbps: this.levels[this.level].videoKbps,
      destinations,
    });
    if (run) {
      run.sampledOutBytes = run.outBytes;
      run.inputBytes = run.maxGapMs = run.maxDrainMs = 0;
      run.maxQueueMs = undefined;
    }
    this.sampledAt = now;
    this.cpu = cpu;
  }

  private updateRelay() {
    this.relay?.updateTargets([...this.pushers.values()].flatMap(({ dest }) =>
      dest ? [{ id: dest.id, url: ingestUrl(dest.url, dest.key) }] : []));
  }

  private pusherFor(id: DestinationId, label: string): Pusher {
    let p = this.pushers.get(id);
    if (!p) {
      p = {
        dest: null,
        proc: null,
        status: { id, label, state: 'idle' },
        startedAt: 0,
        retryMs: RETRY_MIN_MS,
        retryTimer: null,
        lastProgressAt: 0,
        outputTime: 0,
        peakQueuedBytes: 0,
        sampledAt: 0,
        sampledBytes: 0,
        queue: [],
        queuedBytes: 0,
        writing: false,
        written: 0,
        samples: [],
      };
      this.pushers.set(id, p);
    }
    return p;
  }

  private mask(text: string): string {
    let out = text;
    for (const p of this.pushers.values()) {
      const key = p.dest?.key.trim();
      if (key) out = out.split(key).join('••••');
    }
    return out;
  }

  private checkSource() {
    if (!this.run) return;
    if (Date.now() - this.lastChunkAt > SOURCE_TIMEOUT_MS) {
      this.sample();
      streamEvent('source.timeout', { gapMs: Date.now() - this.lastChunkAt });
      this.log('no video from the display for 15s — stopping the encoder until it comes back');
      this.stopEncoder();
      for (const p of this.pushers.values()) {
        if (!p.dest) continue;
        this.stopPusher(p);
        p.status = { ...p.status, state: 'idle', message: 'Waiting for video from the display…', liveSince: undefined };
      }
    }
  }

  private adaptV2(now: number, stats: ReturnType<RelayClient['stats']>) {
    this.relayBehind = stats.queueAgeMs / 1000;
    if (this.newRecordingWanted) return;
    const change = this.adaptive?.observe(now, this.level, stats);
    if (!change) return;
    const details = {
      protocol: 2, behindSeconds: this.relayBehind, reserveMs: stats.reserveMs, reason: change.reason,
      confirmedKbps: stats.receive30sKbps, previousKbps: this.levels[this.level].videoKbps,
    };
    if (change.reason === 'floor') {
      streamEvent('quality.floor', details);
      return;
    }
    this.sample();
    const lower = change.level > this.level;
    this.level = change.level;
    const { height, videoKbps: targetKbps } = this.levels[this.level];
    this.newRecordingWanted = lower ? 'reducing relay bitrate' : 'raising relay bitrate';
    streamEvent(lower ? 'quality.reduced' : 'quality.restored', { ...details, height, targetKbps });
    this.log(`${this.newRecordingWanted} to ${height}p at ${targetKbps} kbps (${change.reason})`);
  }

  /** Check for blocked pushers and sustained backpressure every two seconds. */
  private checkUpload() {
    const run = this.run;
    if (!run) return;
    const now = Date.now();
    run.samples.push({ at: now, bytes: run.outBytes });
    trimSamples(run.samples, now);
    const made = rateOf(run.samples.map((x) => ({ at: x.at, n: x.bytes })));
    const nominal = (levelKbps(this.levels[this.level]) * 1000) / 8;
    if (this.relay?.enhanced) return this.adaptV2(now, this.relay.stats());
    if (this.relay) {
      // Only bytes not yet received by the relay count. Its intentional buffer
      // and a single platform's output backlog must not reduce both streams.
      // The oldest unconfirmed chunk is a better limit across bitrate changes
      // than dividing the entire queue by the new, lower encoding rate.
      this.relayBehind = this.relay.stats().queueAgeMs / 1000;
      if (this.relayBehind < SATURATED_S) this.relayBehindSince = undefined;
      else this.relayBehindSince ??= now;
      const repeatedLoss = this.relay.recovery.takeReduction();
      const sustained = this.relayBehind >= 10 && now - (this.relayBehindSince ?? now) >= 10_000;
      if (!this.newRecordingWanted && (repeatedLoss || sustained)) {
        const behindSeconds = Math.round(this.relayBehind);
        const cause = repeatedLoss ? 'repeated_disconnects' : 'backlog';
        const receiveKbps = repeatedLoss ? undefined : this.relay.sustainedReceiveKbps;
        // Give a recovering connection time to drain the queue.
        if (receiveKbps && receiveKbps * 1000 / 8 >= (made ?? nominal) && this.relayBehind < 25) return;
        const pressure = { relay: true, cause, behindSeconds, receiveKbps };
        if (this.level < LEVELS.length - 1) {
          this.sample();
          this.level = repeatedLoss
            ? Math.min(this.level + 2, LEVELS.length - 1)
            : relayBacklogLevel(this.level, receiveKbps);
          const q = this.levels[this.level];
          this.newRecordingWanted = 'lowering the quality to fit the relay upload';
          streamEvent('quality.reduced', { ...pressure, height: q.height, targetKbps: q.videoKbps });
          const reason = repeatedLoss ? 'relay repeatedly disconnected with video queued' : `relay upload ${behindSeconds}s behind`;
          this.log(`${reason} — lowering to ${q.height}p at ${q.videoKbps} kbps`);
          if (receiveKbps && receiveKbps < levelKbps(q)) {
            this.floorWarned = true;
            streamEvent('quality.floor', { ...pressure, minimumKbps: levelKbps(q) });
            this.log(`relay received ${receiveKbps} kbps, below the lowest quality's estimated ${levelKbps(q)} kbps`);
          }
          this.relay.recovery.reset();
          this.relayBehindSince = undefined;
          // Keep the socket. The ordered v1 reset follows queued media.
          // Reconnecting here also destroys both destinations and the reserve.
        } else if (this.relayBehind >= 25) {
          streamEvent('relay.backlog', pressure);
          this.relay.discardBacklog();
        } else if (!this.floorWarned) {
          this.floorWarned = true;
          streamEvent('quality.floor', pressure);
          this.log('relay upload cannot keep up even at the lowest quality');
        }
      }
      return;
    }
    const live: Pusher[] = [];
    for (const p of this.pushers.values()) {
      if (!p.proc || !p.dest) continue;
      if (now - p.lastProgressAt > STALL_MS && now - this.lastChunkAt < 3000 && run.outBytes > 0) {
        this.reconnect(p);
        continue;
      }
      if (p.status.state !== 'live') continue;
      const queued = p.queuedBytes;
      p.samples.push({ at: now, taken: p.written - queued, queued });
      trimSamples(p.samples, now);
      const rate = rateOf(p.samples.map((x) => ({ at: x.at, n: x.taken })));
      // Use the oldest write's actual age, even across a bitrate change.
      const oldest = p.writingSince ?? p.queue[0]?.at;
      p.behind = oldest === undefined ? 0 : Math.max(0, now - oldest) / 1000;
      if (p.behind < SATURATED_S) p.behindSince = undefined;
      else p.behindSince ??= now;
      p.sendKbps = rate !== undefined ? Math.round((rate * 8) / 1000) : undefined;
      live.push(p);
    }
    const direct = this.direct;
    if (!direct || this.newRecordingWanted || run.replacing) return;
    const current = this.levels[this.level].videoKbps;
    const healthy = live.length > 0 && live.length === direct.plan.copies && now - this.lastChunkAt < 3000 &&
      live.every(p => (p.behind ?? 0) < 1 && now - p.lastProgressAt < 3000 && (p.sendKbps ?? 0) >= current * 0.8);
    if (direct.observe(now, this.level, healthy)) {
      this.sample();
      this.level--;
      this.directChangeAt = now;
      this.newRecordingWanted = 'raising Direct bitrate after sustained recovery';
      const { height, videoKbps: targetKbps } = this.levels[this.level];
      streamEvent('quality.restored', { height, targetKbps, previousKbps: current, mode: 'direct' });
      this.log(`raising Direct bitrate to ${height}p at ${targetKbps} kbps`);
      return;
    }
    if (made === undefined || now - this.directChangeAt < 12000) return;
    const slow = live.filter(
      (p) => (p.behind ?? 0) >= BEHIND_LIMIT_S && now - (p.behindSince ?? now) >= SUSTAINED_MS,
    );
    if (!slow.length) return;
    if (this.level === this.levels.length - 1) {
      for (const p of slow) {
        if ((p.behind ?? 0) < FLOOR_BACKLOG_S) continue;
        if (p.lastRecoveryAt !== undefined && now - p.lastRecoveryAt < FLOOR_RECOVERY_MS) continue;
        // Allow a draining queue to catch up, even after a long slowdown.
        const before = p.samples.filter((x) => now - x.at >= SUSTAINED_MS).at(-1);
        if (!before || p.queuedBytes < before.queued) continue;
        this.reconnect(p, 'backlog');
        // Give the other destination a chance to catch up with capacity freed.
        return;
      }
    }
    // Don't discard a slow destination's queued frames just because the other
    // one is healthy. An actual stall is handled independently above.
    // Let a shrinking backlog drain before cutting the rate again.
    if (slow.every(p => {
      const prior = p.samples.filter(x => now - x.at >= SUSTAINED_MS).at(-1);
      return prior && p.queuedBytes < prior.queued;
    })) return;
    const since = Math.min(...live.map((p) => p.behindSince ?? now));
    // Distinguish the destinations triggering a reduction from the other
    // copies sharing the encoder. Pipe input is not a network speed test.
    const destinations = [];
    let bytesPerSecond = 0;
    for (const p of live) {
      const rate = rateOf(p.samples.filter((x) => x.at >= since).map((x) => ({ at: x.at, n: x.taken })));
      if (rate === undefined) return;
      bytesPerSecond += rate;
      destinations.push({
        platform: p.status.id,
        triggered: slow.includes(p),
        behindSeconds: Number((p.behind ?? 0).toFixed(1)),
        pusherInputKbps: Math.round((rate * 8) / 1000),
      });
    }
    const total = (bytesPerSecond * 8) / 1000;
    const perCopy = Math.max(50, total / live.length);
    // Bytes accepted by FFmpeg are only a proxy for throughput. Bound each
    // reduction so a brief dip cannot send a 720p stream straight to 360p.
    const fits = perCopy * UPLOAD_HEADROOM;
    const target = this.levels.findIndex((l, i) => i > this.level && levelKbps(l) <= fits);
    const next = Math.min(this.level + 2, target < 0 ? this.levels.length - 1 : target);
    if (next <= this.level && this.floorWarned) return;
    const details = destinations
      .map((d) => `${d.platform} ${d.behindSeconds}s queued (${d.pusherInputKbps} kbps into FFmpeg)${d.triggered ? ' [slow]' : ''}`)
      .join(', ');
    const pressure = { destinations, pusherInputKbps: Math.round(total) };
    if (next <= this.level) {
      this.floorWarned = true;
      streamEvent('quality.floor', pressure);
      this.log(`video queued even at the lowest quality — ${details}`);
      return;
    }
    this.sample();
    direct.reduced(now);
    this.directChangeAt = now;
    this.level = next;
    const l = this.levels[next];
    streamEvent('quality.reduced', { height: l.height, targetKbps: l.videoKbps, ...pressure });
    this.log(`${details} — lowering to ${l.height}p at ${l.videoKbps} kbps`);
    this.newRecordingWanted = 'lowering the quality to fit the upload';
  }

  private startEncoder(session: string, silentAudio: boolean) {
    if (this.run) this.sample();
    this.stopEncoder();
    this.relay?.newRecording();
    this.newRecordingWanted = undefined;
    // Direct keeps the RTMPS publishers alive. Each new transport stream
    // signals a discontinuity and the publisher joins its clock to the last.
    const enhanced = !!this.direct || !!this.relay?.enhanced;
    const q = this.levels[this.level];
    const kbps = q.videoKbps;
    const options = encoderOptions(enhanced, this.fastPreset);
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-fflags', '+genpts+discardcorrupt',
      '-analyzeduration', '500000',
      '-thread_queue_size', '1024',
      '-i', 'pipe:0',
      // Without a mic, add silence: the platforms (Facebook especially) expect sound.
      ...(silentAudio
        ? ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000', '-map', '0:v:0', '-map', '1:a:0', '-shortest']
        : ['-map', '0:v:0', '-map', '0:a:0?']),
      '-vf', `fps=${FPS},scale=-2:${q.height}:flags=bicubic,format=yuv420p`,
      '-c:v', 'libx264',
      ...options,
      '-profile:v', 'high',
      ...liveRateOptions(enhanced, kbps),
      '-g', String(FPS * 2),
      '-keyint_min', String(FPS * 2),
      '-sc_threshold', '0',
      '-c:a', 'aac',
      '-b:a', `${q.audioKbps}k`,
      '-ar', '48000',
      '-ac', '2',
      ...(this.direct ? ['-mpegts_flags', '+initial_discontinuity'] : []),
      '-f', 'mpegts',
      '-progress', 'pipe:2',
      '-nostats',
      'pipe:1',
    ];
    const encoder = spawn(this.ffmpeg, args, { windowsHide: true });
    const run: Run = {
      session, nextSeq: 0, silentAudio, preset: options[1], startedAt: Date.now(), encoder, outBytes: 0, samples: [],
      inputBytes: 0, sampledOutBytes: 0, maxGapMs: 0, maxDrainMs: 0,
    };
    this.run = run;
    this.pressureSamples = 0;
    this.sampledAt = run.startedAt;
    this.cpu = cpuTotals();
    streamEvent('encoder.start', { height: q.height, targetKbps: kbps, silentAudio, preset: run.preset,
      bFrames: enhanced ? 2 : 0, crf: enhanced ? 18 : undefined });
    this.log(
      `encoder started (${q.height}p at ${kbps} kbps${silentAudio ? ', no mic: silent audio' : ''}, recording ${session.slice(0, 8)})`,
    );

    encoder.on('error', (err) => {
      streamEvent('encoder.spawn_error', { reason: streamFailure(err) });
      run.encoderError = this.describeSpawnError(err);
      this.lastEncoderError = run.encoderError;
      this.ffmpegCheck = { ok: false, error: run.encoderError, at: Date.now() };
      this.log(run.encoderError);
    });
    encoder.stdin.on('error', () => {
      /* the encoder exited; the close handler reports it */
    });
    encoder.stdout.on('data', (buf: Buffer) => {
      // A stopped encoder still flushes its last output; it must not reach
      // the platforms mixed into the next recording.
      if (this.run !== run) {
        run.flushingTo?.write(buf);
        return;
      }
      this.lastEncoderError = undefined;
      if (!run.outBytes) streamEvent('encoder.first_output', { ms: Date.now() - run.startedAt });
      run.outBytes += buf.length;
      if (this.relay) this.relay.write(buf);
      else for (const p of this.pushers.values()) this.feedPusher(p, buf);
    });
    let frames = 0;
    readLines(encoder.stderr, (line) => {
      // -progress reports are key=value lines; anything else is FFmpeg complaining.
      if (/^[a-z0-9_]+=/.test(line)) {
        const [k, v] = line.split('=');
        if (k === 'frame' && this.rehearsal && Number(v) > frames) {
          this.rehearsal.countFrames(Number(v) - frames);
          frames = Number(v);
        } else if (k === 'fps') run.fps = Math.round(Number(v));
        else if (k === 'speed') run.speed = v?.trim();
        else if (k === 'drop_frames') run.droppedFrames = Number(v);
        else if (k === 'dup_frames') run.duplicateFrames = Number(v);
        return;
      }
      // Stopped on purpose (Stop, or a new recording): it complains that its input ended mid-way. Not a problem.
      if (this.run !== run || run.replacing) return;
      if (!run.encoderError) streamEvent('encoder.error', { reason: streamFailure(line) });
      run.encoderError = this.mask(line).slice(0, 300);
      this.log(`encoder: ${run.encoderError}`);
    });
    encoder.on('close', (code) => {
      if (this.run === run && !run.replacing) {
        this.sample();
        streamEvent('encoder.exit', { code, reason: streamFailure(run.encoderError) });
        // It stopped by itself (we clear this.run before stopping it on purpose).
        this.run = null;
        this.lastEncoderError = run.encoderError ?? `FFmpeg stopped unexpectedly (exit code ${code}).`;
        if (this.on) this.log(`encoder exited (${code}); waiting for the display to start a new recording`);
      }
    });
  }

  private stopEncoder() {
    const run = this.run;
    if (!run) return;
    this.run = null;
    run.encoder.stdin.end();
    // Give it a moment to flush, then make sure it's gone.
    setTimeout(() => run.encoder.kill('SIGKILL'), 3_000).unref();
  }

  private feedPusher(p: Pusher, buf: Buffer) {
    if (!this.on || !p.dest) return;
    if (!p.proc) {
      if (!p.retryTimer) this.startPusher(p);
      if (!p.proc) return;
    }
    if (!p.proc.stdin.writable) return;
    const at = Date.now();
    const oldest = p.writingSince ?? p.queue[0]?.at ?? at;
    if (p.queuedBytes + buf.length > PUSHER_BACKLOG_BYTES || at - oldest > MAX_DIRECT_QUEUE_MS) {
      this.reconnect(p, 'backlog');
      return;
    }
    p.queue.push({ buf, at });
    p.queuedBytes += buf.length;
    p.peakQueuedBytes = Math.max(p.peakQueuedBytes, p.queuedBytes);
    p.written += buf.length;
    this.pumpPusher(p, p.proc);
  }

  /** Hands the next queued piece to the pusher once it has taken the last one. */
  private pumpPusher(p: Pusher, proc: ChildProcessWithoutNullStreams) {
    if (p.writing || p.proc !== proc || !proc.stdin.writable) return;
    const piece = p.queue.shift();
    if (!piece) return;
    const { buf, at } = piece;
    p.writingSince = at;
    p.writing = true;
    proc.stdin.write(buf, () => {
      if (p.proc !== proc) return; // stopped or replaced meanwhile
      p.writingSince = undefined;
      p.writing = false;
      p.queuedBytes -= buf.length;
      this.pumpPusher(p, proc);
    });
  }

  private clearQueue(p: Pusher) {
    p.queue = [];
    p.queuedBytes = 0;
    p.writingSince = undefined;
    p.writing = false;
  }

  private startPusher(p: Pusher) {
    if (!p.dest) return;
    const label = p.dest.label;
    const url = ingestUrl(p.dest.url, p.dest.key);
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'mpegts',
      // A reconnect can start mid-GOP. Allow one complete two-second GOP
      // to find the next H.264 header and the audio stream.
      '-analyzeduration', '2500000',
      '-dts_delta_threshold', '0.5',
      '-i', 'pipe:0',
      '-c', 'copy',
      // AAC priming can overlap the last packet at an encoder boundary.
      '-bsf:a', 'aac_adtstoasc,setts=ts=if(eq(N\\,0)\\,TS\\,max(TS\\,PREV_OUTDTS+1))',
      '-f', 'flv',
      '-flvflags', 'no_duration_filesize',
      '-progress', 'pipe:2',
      '-nostats',
      url,
    ];
    const proc = spawn(this.ffmpeg, args, { windowsHide: true });
    p.proc = proc;
    p.startedAt = Date.now();
    p.lastProgressAt = p.startedAt;
    p.outputTime = 0;
    p.muxedBytes = undefined;
    p.sampledBytes = 0;
    p.sampledAt = p.startedAt;
    p.peakQueuedBytes = 0;
    streamEvent('destination.connecting', { platform: p.status.id });
    this.clearQueue(p);
    p.written = 0;
    p.samples = [];
    p.behind = undefined;
    p.behindSince = undefined;
    p.sendKbps = undefined;
    p.status = { ...p.status, state: 'connecting', message: undefined, liveSince: undefined };
    let lastError: string | undefined;

    proc.on('error', (err) => {
      lastError = err.message;
    });
    proc.stdin.on('error', () => {
      /* reported on close */
    });
    readLines(proc.stderr, (line) => {
      if (p.proc !== proc) return;
      if (line.startsWith('total_size=')) {
        const bytes = Number(line.slice('total_size='.length));
        if (Number.isFinite(bytes) && bytes >= 0) p.muxedBytes = bytes;
      } else if (line.startsWith('out_time_us=')) {
        const outputTime = Number(line.slice('out_time_us='.length));
        if (!Number.isFinite(outputTime) || outputTime <= p.outputTime) return;
        p.outputTime = outputTime;
        p.lastProgressAt = Date.now();
        if (p.status.state === 'connecting') {
          streamEvent('destination.sending', { platform: p.status.id, ms: Date.now() - p.startedAt });
          p.status = { ...p.status, state: 'live', message: undefined, liveSince: Date.now() };
          this.log(`${label}: sending video`);
        }
        if (Date.now() - p.startedAt > HEALTHY_AFTER_MS) p.retryMs = RETRY_MIN_MS;
      } else if (!line.includes('=')) {
        lastError = this.mask(line).slice(0, 300);
      }
    });
    proc.on('close', (code) => {
      if (p.proc !== proc) return; // replaced or stopped on purpose
      streamEvent('destination.exit', {
        platform: p.status.id, code, reason: streamFailure(lastError), queuedBytes: p.queuedBytes, retryMs: p.retryMs,
      });
      p.proc = null;
      this.clearQueue(p);
      if (!this.on) return;
      const why = lastError ?? `disconnected (exit ${code})`;
      this.log(`${label}: ${why}`);
      p.status = { ...p.status, state: 'retrying', message: friendlyPushError(why), liveSince: undefined };
      this.scheduleRetry(p);
    });
  }

  private reconnect(p: Pusher, reason: 'stall' | 'backlog' = 'stall') {
    p.lastRecoveryAt = Date.now();
    streamEvent('destination.stall', {
      platform: p.status.id, reason, behindSeconds: p.behind, queuedBytes: p.queuedBytes,
      progressAgeMs: p.lastRecoveryAt - p.lastProgressAt, retryMs: p.retryMs,
    });
    const problem = reason === 'backlog' ? `${Math.round(p.behind ?? 0)}s queued` : 'stalled';
    this.log(`${p.status.label}: ${problem}, reconnecting this destination`);
    p.status = { ...p.status, state: 'retrying', message: 'Video stalled. Reconnecting…', liveSince: undefined };
    this.stopPusher(p, true);
    this.scheduleRetry(p);
  }

  private scheduleRetry(p: Pusher) {
    if (p.retryTimer) return;
    const wait = p.retryMs;
    p.retryMs = Math.min(RETRY_MAX_MS, p.retryMs * 2);
    p.retryTimer = setTimeout(() => {
      p.retryTimer = null;
      // Restarts on the next piece of video from the encoder.
    }, wait);
  }

  /** `now`: drop whatever is still waiting to upload instead of letting it finish (it's late anyway). */
  private stopPusher(p: Pusher, now = false) {
    const proc = p.proc;
    const rest = p.queue;
    p.proc = null;
    this.clearQueue(p);
    if (!proc) return;
    if (now) {
      proc.stdin.destroy();
      proc.kill();
    } else {
      // Let it finish what was already waiting.
      if (proc.stdin.writable) for (const { buf } of rest) proc.stdin.write(buf);
      proc.stdin.end();
    }
    setTimeout(() => proc.kill('SIGKILL'), 3_000).unref();
  }

  // Detach only the current publishers. Flush queued packets before the
  // encoder's delayed B-frames and wait for FFmpeg to finish before ending
  // the platform broadcasts. Process exit cannot confirm viewer playback.
  private async finishDirect(run: Run | null) {
    const expected = this.direct?.plan.copies;
    const outputs = [...this.pushers.values()].flatMap(p => {
      const proc = p.proc;
      if (!proc) return [];
      p.proc = null;
      const done = new Promise<boolean>(resolve => {
        const timer = setTimeout(() => proc.kill('SIGKILL'), 20000);
        proc.once('close', code => { clearTimeout(timer); resolve(code === 0); });
      });
      for (const { buf } of p.queue) if (proc.stdin.writable) proc.stdin.write(buf);
      return [{ proc, done }];
    });
    let flushed = true;
    if (run) {
      run.flushingTo = { write: buf => {
        for (const { proc } of outputs) if (proc.stdin.writable) proc.stdin.write(buf);
      } };
      flushed = await new Promise<boolean>(resolve => run.encoder.once('close', code => resolve(code === 0)));
      run.flushingTo = undefined;
    }
    for (const { proc } of outputs) proc.stdin.end();
    const results = await Promise.all(outputs.map(o => o.done));
    const complete = flushed && results.length === expected && results.every(Boolean);
    streamEvent('direct.drain', { complete, flushed, outputs: results.length });
    return complete;
  }

  private stopAll() {
    this.on = false;
    this.loopMonitor?.stop();
    this.loopMonitor = undefined;
    const drain = this.relay ? this.finishRelay(this.relay, this.run)
      : this.direct && (this.run || this.pushers.size) ? this.finishDirect(this.run) : undefined;
    this.relay = undefined;
    this.lease = null;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.stopEncoder();
    for (const p of this.pushers.values()) {
      if (p.retryTimer) clearTimeout(p.retryTimer);
      this.stopPusher(p);
    }
    this.pushers.clear();
    this.sourceError = undefined;
    this.lastEncoderError = undefined;
    return drain;
  }
}

function friendlyPushError(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes('protocol not found')) {
    return 'This FFmpeg cannot connect over rtmps://. Point FFMPEG_PATH in .env to a full FFmpeg build.';
  }
  if (s.includes('connection refused') || s.includes('error number -111')) {
    return 'The platform refused the connection. Check the server URL.';
  }
  if (s.includes('i/o error') || s.includes('broken pipe') || s.includes('end of file')) {
    return 'The platform closed the connection — usually a wrong or expired stream key. Retrying…';
  }
  if (s.includes('timed out') || s.includes('network is unreachable') || s.includes('name or service')) {
    return 'Could not reach the platform. Check the internet connection. Retrying…';
  }
  return `${raw} — retrying…`;
}

function trimSamples(samples: { at: number }[], now: number) {
  while (samples.length > 2 && now - samples[0].at > UPLOAD_WINDOW_MS) samples.shift();
}

/** Per second, over the samples kept; undefined until there are 6s of them. */
function rateOf(samples: { at: number; n: number }[]): number | undefined {
  if (samples.length < 2) return undefined;
  const a = samples[0];
  const b = samples[samples.length - 1];
  const span = (b.at - a.at) / 1000;
  return span * 1000 >= SUSTAINED_MS ? Math.max(0, (b.n - a.n) / span) : undefined;
}

function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.search(/[\r\n]/)) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
    if (buf.length > 8192) buf = '';
  });
}
