import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';

/**
 * Streams the display's camera and mic to YouTube and a Facebook Page, from
 * the display PC itself — no cloud relay.
 *
 * The camera (NDI) and the mic only exist inside Chrome on the display, so the
 * display page records them (MediaRecorder, WebM) and POSTs the recording to
 * this server in one-second pieces. From there:
 *
 *   display ──WebM──▶ encoder ffmpeg ──MPEG-TS──▶ pusher ffmpeg ──RTMPS──▶ YouTube
 *                     (H.264 + AAC,          └──▶ pusher ffmpeg ──RTMPS──▶ Facebook
 *                      encoded once)
 *
 * The video is encoded once; each destination gets its own small "pusher"
 * process that only copies it out. If one platform drops, only its pusher
 * restarts — the other keeps streaming.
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
  /**
   * The mic, as the display measures it: the loudest level in the last second
   * (dBFS, 0 is the loudest possible) and how many seconds it has been quiet.
   * Undefined when not receiving or not measured.
   */
  sound?: { level: number; quietFor: number };
  encoder: { running: boolean; fps?: number; speed?: string; error?: string };
  destinations: DestinationStatus[];
  ffmpeg: string;
};

const QUALITY: Record<StreamQuality, { height: number; videoKbps: number }> = {
  '720p': { height: 720, videoKbps: 3000 },
  '1080p': { height: 1080, videoKbps: 4500 },
};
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
  /** Set once the pusher has a progress report after start. */
  sawProgress: boolean;
};

type Run = {
  session: string;
  nextSeq: number;
  silentAudio: boolean;
  startedAt: number;
  /** Latest mic level from the display (dBFS); undefined if it doesn't measure. */
  soundLevel?: number;
  lastSoundAt?: number;
  encoder: ChildProcessWithoutNullStreams;
  encoderError?: string;
  fps?: number;
  speed?: string;
};

export class Streamer {
  private on = false;
  private quality: StreamQuality = '720p';
  private run: Run | null = null;
  private pushers = new Map<DestinationId, Pusher>();
  private lastChunkAt = 0;
  /** Why the last encoder stopped, kept after it's gone so Admin can say what's wrong. */
  private lastEncoderError: string | undefined;
  private ffmpegCheck: { ok: boolean; version?: string; error?: string; at: number } | null = null;
  private ffmpegChecking = false;
  private sourceError: string | undefined;
  private lease: { client: string; until: number } | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private readonly ffmpeg: string;
  private readonly log: (msg: string) => void;

  constructor(opts: { ffmpeg?: string; log?: (msg: string) => void } = {}) {
    this.ffmpeg = opts.ffmpeg ?? resolveFfmpeg();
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

  /** Go Live. Add where to send it with setDestination / setDestinationState. */
  start(quality: StreamQuality) {
    this.stopAll();
    this.on = true;
    this.quality = quality;
    this.sourceError = undefined;
    this.lastEncoderError = undefined;
    this.lastChunkAt = 0;
    this.watchdog = setInterval(() => this.checkSource(), 2_000);
    this.log(`on at ${quality}`);
  }

  stop() {
    if (!this.on) return;
    this.stopAll();
    this.log('off');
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
    this.log(`${dest.label}: ready`);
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
    if (state === 'error') this.log(`${label}: ${message}`);
  }

  /**
   * Whether this display tab may send the video. The first tab to ask gets
   * the job and keeps it while it checks in; others are told to wait.
   */
  claimSource(client: string): boolean {
    if (!this.on || !client) return false;
    const now = Date.now();
    if (!this.lease || this.lease.until < now || this.lease.client === client) {
      this.lease = { client, until: now + SOURCE_LEASE_MS };
      return true;
    }
    return false;
  }

  /** The display reports a problem with its camera or mic (undefined: all good). */
  reportSourceError(message: string | undefined) {
    this.sourceError = message?.slice(0, 300) || undefined;
  }

  /**
   * One piece of the display's recording. `seq` 0 starts a new recording
   * (a fresh WebM header), which replaces whatever was running. Returns false
   * when the piece doesn't fit — the display then starts a new recording.
   */
  async acceptChunk(
    piece: { client: string; session: string; seq: number; hasAudio: boolean; level?: number },
    data: Buffer,
  ): Promise<{ ok: boolean; busy?: boolean; reason?: string }> {
    const { session, seq } = piece;
    if (!this.on) return { ok: false, reason: 'not streaming' };
    if (!this.claimSource(piece.client)) {
      return { ok: false, busy: true, reason: 'another display tab is already sending the video' };
    }
    if (seq === 0) {
      this.startEncoder(session, !piece.hasAudio);
    } else if (!this.run || this.run.session !== session || seq !== this.run.nextSeq) {
      return { ok: false, reason: 'out of sequence — start a new recording' };
    }
    const run = this.run!;
    run.nextSeq = seq + 1;
    this.lastChunkAt = Date.now();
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
      destinations: [...this.pushers.values()].map((p) => ({ ...p.status })),
      ffmpeg: this.ffmpeg,
    };
  }

  /* ---------- internals ---------- */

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
        sawProgress: false,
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
      this.log('no video from the display for 15s — stopping the encoder until it comes back');
      this.stopEncoder();
      for (const p of this.pushers.values()) {
        if (!p.dest) continue;
        this.stopPusher(p);
        p.status = { ...p.status, state: 'idle', message: 'Waiting for video from the display…', liveSince: undefined };
      }
    }
  }

  private startEncoder(session: string, silentAudio: boolean) {
    this.stopEncoder();
    // A new recording starts its timestamps from zero, so the pushers
    // reconnect with it rather than splice it onto the old one.
    for (const p of this.pushers.values()) {
      if (!p.dest) continue;
      this.stopPusher(p);
      if (p.retryTimer) clearTimeout(p.retryTimer);
      p.retryTimer = null;
      p.status = { ...p.status, state: 'idle', message: undefined, liveSince: undefined };
    }
    const q = QUALITY[this.quality];
    const kbps = q.videoKbps;
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-fflags', '+genpts+discardcorrupt',
      '-thread_queue_size', '1024',
      '-i', 'pipe:0',
      // Without a mic, add silence: the platforms (Facebook especially) expect sound.
      ...(silentAudio
        ? ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000', '-map', '0:v:0', '-map', '1:a:0', '-shortest']
        : ['-map', '0:v:0', '-map', '0:a:0?']),
      '-vf', `fps=${FPS},scale=-2:${q.height}:flags=bicubic,format=yuv420p`,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-profile:v', 'high',
      '-b:v', `${kbps}k`,
      '-maxrate', `${kbps}k`,
      '-bufsize', `${kbps * 2}k`,
      '-g', String(FPS * 2),
      '-keyint_min', String(FPS * 2),
      '-sc_threshold', '0',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '48000',
      '-ac', '2',
      '-f', 'mpegts',
      '-progress', 'pipe:2',
      '-nostats',
      'pipe:1',
    ];
    const encoder = spawn(this.ffmpeg, args, { windowsHide: true });
    const run: Run = { session, nextSeq: 0, silentAudio, startedAt: Date.now(), encoder };
    this.run = run;
    this.log(
      `encoder started (${this.quality}${silentAudio ? ', no mic: silent audio' : ''}, recording ${session.slice(0, 8)})`,
    );

    encoder.on('error', (err) => {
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
      if (this.run !== run) return;
      this.lastEncoderError = undefined;
      for (const p of this.pushers.values()) this.feedPusher(p, buf);
    });
    readLines(encoder.stderr, (line) => {
      // -progress reports are key=value lines; anything else is FFmpeg complaining.
      if (/^[a-z0-9_]+=/.test(line)) {
        const [k, v] = line.split('=');
        if (k === 'fps') run.fps = Math.round(Number(v));
        else if (k === 'speed') run.speed = v?.trim();
        return;
      }
      // Stopped on purpose (Stop, or a new recording): it complains that its input ended mid-way. Not a problem.
      if (this.run !== run) return;
      run.encoderError = this.mask(line).slice(0, 300);
      this.log(`encoder: ${run.encoderError}`);
    });
    encoder.on('close', (code) => {
      if (this.run === run) {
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
    const stdin = p.proc.stdin;
    if (!stdin.writable) return;
    if (stdin.writableLength > PUSHER_BACKLOG_BYTES) {
      this.log(`${p.dest.label}: upload can't keep up — reconnecting`);
      p.status = { ...p.status, state: 'retrying', message: "The upload couldn't keep up. Reconnecting…", liveSince: undefined };
      this.stopPusher(p);
      this.scheduleRetry(p);
      return;
    }
    stdin.write(buf);
  }

  private startPusher(p: Pusher) {
    if (!p.dest) return;
    const label = p.dest.label;
    const url = ingestUrl(p.dest.url, p.dest.key);
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'mpegts',
      '-i', 'pipe:0',
      '-c', 'copy',
      '-f', 'flv',
      '-flvflags', 'no_duration_filesize',
      '-progress', 'pipe:2',
      '-nostats',
      url,
    ];
    const proc = spawn(this.ffmpeg, args, { windowsHide: true });
    p.proc = proc;
    p.startedAt = Date.now();
    p.sawProgress = false;
    p.status = { ...p.status, state: 'connecting', message: undefined, liveSince: undefined };
    let lastError: string | undefined;

    proc.on('error', (err) => {
      lastError = err.message;
    });
    proc.stdin.on('error', () => {
      /* reported on close */
    });
    readLines(proc.stderr, (line) => {
      if (line.startsWith('progress=')) {
        if (!p.sawProgress && p.proc === proc) {
          p.sawProgress = true;
          p.status = { ...p.status, state: 'live', message: undefined, liveSince: Date.now() };
          this.log(`${label}: live`);
        }
        if (Date.now() - p.startedAt > HEALTHY_AFTER_MS) p.retryMs = RETRY_MIN_MS;
      } else if (!line.includes('=')) {
        lastError = this.mask(line).slice(0, 300);
      }
    });
    proc.on('close', (code) => {
      if (p.proc !== proc) return; // replaced or stopped on purpose
      p.proc = null;
      if (!this.on) return;
      const why = lastError ?? `disconnected (exit ${code})`;
      this.log(`${label}: ${why}`);
      p.status = { ...p.status, state: 'retrying', message: friendlyPushError(why), liveSince: undefined };
      this.scheduleRetry(p);
    });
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

  private stopPusher(p: Pusher) {
    const proc = p.proc;
    p.proc = null;
    if (!proc) return;
    proc.stdin.end();
    setTimeout(() => proc.kill('SIGKILL'), 3_000).unref();
  }

  private stopAll() {
    this.on = false;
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
