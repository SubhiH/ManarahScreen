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
 * Each platform gets its own copy, so the upload here must carry all of them.
 * When it can't (a platform falls behind), the quality steps down to fit what
 * the upload actually manages, and the next stream starts there.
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
  /** While live: how fast its copy is really going out, kbit/s. */
  sendKbps?: number;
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
  /**
   * What goes out to each platform while on. `reduced`: lowered from the chosen
   * quality to fit the upload. `changing`: switching to a lower one right now.
   * `floor`: already the lowest.
   */
  quality?: { height: number; videoKbps: number; reduced: boolean; changing: boolean; floor: boolean };
  /** The upload here, as last measured while streaming (kbit/s in total); undefined if never too slow. */
  uploadKbps?: number;
  destinations: DestinationStatus[];
  ffmpeg: string;
};

/**
 * Quality steps, best first. A stream starts at the chosen quality — or lower,
 * when the upload here was measured too slow for it before — and steps down
 * if a platform falls behind. Lectures are mostly still, so even the middle
 * steps look fine.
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
const TOP_LEVEL: Record<StreamQuality, number> = { '1080p': 0, '720p': 1 };
/** What one copy needs from the upload, kbit/s: video + audio + a little for packaging. */
function levelKbps(l: Level): number {
  return Math.round((l.videoKbps + l.audioKbps) * 1.08);
}
/** A platform this many seconds behind (video waiting to upload) gets a lower quality. */
const BEHIND_LIMIT_S = 8;
/** How far back the upload speed is measured. */
const UPLOAD_WINDOW_MS = 30_000;
/** A platform this many seconds behind uses all the upload it gets: from then on, what goes out shows the upload's limit. */
const SATURATED_S = 2;
/**
 * Plan to use this share of the measured upload. The measurement runs high (it counts what the
 * platforms' FFmpeg took, and right after the upload slows, network buffers on the way still soak
 * some of that up), and other traffic and busy scenes need room too. Too low a guess costs
 * quality for this stream only; too high costs viewers another pause when it steps down again.
 */
const UPLOAD_HEADROOM = 0.6;
/** A stream that kept up this long at a lowered quality lets the next one try a step higher. */
const PROBE_UP_AFTER_MS = 10 * 60_000;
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
  /**
   * Video waiting for this pusher, handed over one piece at a time. (Node would
   * otherwise batch everything waiting into one big write and only count it gone
   * once all of it is, so how fast the upload really goes would show only in jumps.)
   */
  queue: Buffer[];
  queuedBytes: number;
  writing: boolean;
  /** Bytes queued for this pusher process; minus what's still queued = what it took. */
  written: number;
  samples: { at: number; taken: number }[];
  behind?: number;
  /** Since when it has been SATURATED_S or more behind. */
  behindSince?: number;
  sendKbps?: number;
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
  /** Bytes the encoder has put out, sampled to know its real rate. */
  outBytes: number;
  samples: { at: number; bytes: number }[];
};

export class Streamer {
  private on = false;
  /** Best quality step for this stream (the chosen quality) and the one in use. */
  private topLevel = TOP_LEVEL['720p'];
  private level = TOP_LEVEL['720p'];
  /** The level is picked when the first recording arrives (when it's known how many platforms there are). */
  private levelChosen = false;
  private levelSince = 0;
  private steppedDown = false;
  private floorWarned = false;
  /** Set to ask the display for a new recording (at the new quality); the reason it's told. */
  private newRecordingWanted: string | undefined;
  /** Total upload here (kbit/s), as measured when it last couldn't keep up. */
  private uploadKbps: number | undefined;
  private readonly onUploadMeasured: ((kbps: number) => void) | undefined;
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

  constructor(
    opts: { ffmpeg?: string; log?: (msg: string) => void; onUploadMeasured?: (kbps: number) => void } = {},
  ) {
    this.ffmpeg = opts.ffmpeg ?? resolveFfmpeg();
    this.log = opts.log ?? ((m) => console.log(`[stream] ${m}`));
    this.onUploadMeasured = opts.onUploadMeasured;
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

  /**
   * Go Live. Add where to send it with setDestination / setDestinationState.
   * `uploadKbps`: the upload here as measured before, so the stream starts at
   * a quality that fits instead of falling behind first.
   */
  start(quality: StreamQuality, uploadKbps?: number) {
    this.stopAll();
    this.on = true;
    this.topLevel = TOP_LEVEL[quality];
    this.level = this.topLevel;
    this.levelChosen = false;
    this.steppedDown = false;
    this.floorWarned = false;
    this.newRecordingWanted = undefined;
    this.uploadKbps = uploadKbps;
    this.sourceError = undefined;
    this.lastEncoderError = undefined;
    this.lastChunkAt = 0;
    this.watchdog = setInterval(() => {
      this.checkSource();
      this.checkUpload();
    }, 2_000);
    this.log(`on at ${quality}${uploadKbps ? ` (upload here measured at about ${mbps(uploadKbps)})` : ''}`);
  }

  stop() {
    if (!this.on) return;
    // Kept up all along at a lowered quality: the upload may be better now, so the next stream tries higher.
    if (
      this.levelChosen &&
      !this.steppedDown &&
      this.level > this.topLevel &&
      this.uploadKbps &&
      Date.now() - this.levelSince >= PROBE_UP_AFTER_MS
    ) {
      this.uploadKbps = Math.round(this.uploadKbps * 1.3);
      this.onUploadMeasured?.(this.uploadKbps);
      this.log('kept up for the whole stream — the next one starts a step higher');
    }
    this.stopAll();
    this.log('off');
  }

  /** Forget the measured upload: the next stream starts at the chosen quality. */
  forgetUpload() {
    this.uploadKbps = undefined;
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
      quality: this.on
        ? {
            height: LEVELS[this.level].height,
            videoKbps: LEVELS[this.level].videoKbps,
            reduced: this.level > this.topLevel,
            changing: !!this.newRecordingWanted,
            floor: this.level === LEVELS.length - 1,
          }
        : undefined,
      uploadKbps: this.uploadKbps,
      destinations: [...this.pushers.values()].map((p) => ({
        ...p.status,
        ...(p.proc && p.status.state === 'live'
          ? {
              behind: p.behind !== undefined ? Math.round(p.behind) : undefined,
              sendKbps: p.sendKbps,
            }
          : {}),
      })),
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
      this.log('no video from the display for 15s — stopping the encoder until it comes back');
      this.stopEncoder();
      for (const p of this.pushers.values()) {
        if (!p.dest) continue;
        this.stopPusher(p);
        p.status = { ...p.status, state: 'idle', message: 'Waiting for video from the display…', liveSince: undefined };
      }
    }
  }

  /**
   * Every 2s while sending: how far behind each platform's upload is, and how
   * fast it really goes out. A platform BEHIND_LIMIT_S behind means the upload
   * can't carry this quality to every platform: step down to what it manages.
   */
  private checkUpload() {
    const run = this.run;
    if (!run) return;
    const now = Date.now();
    run.samples.push({ at: now, bytes: run.outBytes });
    trimSamples(run.samples, now);
    const made = rateOf(run.samples.map((x) => ({ at: x.at, n: x.bytes })));
    const nominal = (levelKbps(LEVELS[this.level]) * 1000) / 8;
    const live: Pusher[] = [];
    for (const p of this.pushers.values()) {
      if (!p.proc || !p.dest || p.status.state !== 'live') continue;
      const queued = p.queuedBytes;
      p.samples.push({ at: now, taken: p.written - queued });
      trimSamples(p.samples, now);
      const rate = rateOf(p.samples.map((x) => ({ at: x.at, n: x.taken })));
      p.behind = queued / Math.max(made ?? nominal, nominal / 4);
      if (p.behind < SATURATED_S) p.behindSince = undefined;
      else p.behindSince ??= now;
      p.sendKbps = rate !== undefined ? Math.round((rate * 8) / 1000) : undefined;
      live.push(p);
    }
    if (this.newRecordingWanted || made === undefined || !live.some((p) => (p.behind ?? 0) >= BEHIND_LIMIT_S)) {
      return;
    }
    // The copies share the upload, so together they show what it carries: count what went out
    // since the first of them ran short of it (earlier, they took all they were given, which says
    // nothing about the limit). One that only just reconnected has no speed yet: wait for it.
    const since = Math.min(...live.map((p) => p.behindSince ?? now));
    const rates = live.map((p) => rateOf(p.samples.filter((x) => x.at >= since).map((x) => ({ at: x.at, n: x.taken }))));
    if (rates.some((r) => r === undefined)) return;
    const total = (rates.reduce((sum: number, r) => sum + r!, 0) * 8) / 1000;
    const perCopy = Math.max(50, total / live.length);
    this.uploadKbps = Math.round(total);
    this.onUploadMeasured?.(this.uploadKbps);
    // Each step's full bitrate is the most it will use (still scenes use less), so it surely fits.
    const fits = perCopy * UPLOAD_HEADROOM;
    let next = LEVELS.findIndex((l, i) => i > this.level && levelKbps(l) <= fits);
    if (next < 0) next = LEVELS.length - 1;
    if (next <= this.level) {
      if (!this.floorWarned) {
        this.floorWarned = true;
        this.log(`upload too slow even at the lowest quality (about ${mbps(this.uploadKbps)} for ${live.length})`);
      }
      return;
    }
    this.level = next;
    this.levelSince = now;
    this.steppedDown = true;
    const l = LEVELS[next];
    this.log(
      `upload too slow for ${live.length} platform(s) (about ${mbps(this.uploadKbps)} in total) — lowering to ${l.height}p at ${l.videoKbps} kbps`,
    );
    this.newRecordingWanted = 'lowering the quality to fit the upload';
  }

  /** The quality for a stream's first recording: the chosen one, unless the upload measured before can't carry it. */
  private startingLevel(): number {
    if (!this.uploadKbps) return this.topLevel;
    const copies = Math.max(
      1,
      [...this.pushers.values()].filter((p) => p.dest || p.status.state === 'preparing').length,
    );
    const fits = (this.uploadKbps * UPLOAD_HEADROOM) / copies;
    const i = LEVELS.findIndex((l, idx) => idx >= this.topLevel && levelKbps(l) <= fits);
    return i < 0 ? LEVELS.length - 1 : i;
  }

  private startEncoder(session: string, silentAudio: boolean) {
    this.stopEncoder();
    if (!this.levelChosen) {
      this.levelChosen = true;
      this.level = this.startingLevel();
      this.levelSince = Date.now();
      if (this.level > this.topLevel) {
        this.log(`starting at ${LEVELS[this.level].height}p to fit the upload measured here before`);
      }
    }
    this.newRecordingWanted = undefined;
    // A new recording starts its timestamps from zero, so the pushers
    // reconnect with it rather than splice it onto the old one.
    for (const p of this.pushers.values()) {
      if (!p.dest) continue;
      // Video still waiting to upload is late anyway: drop it rather than send it first.
      this.stopPusher(p, p.queuedBytes > 1024 * 1024);
      if (p.retryTimer) clearTimeout(p.retryTimer);
      p.retryTimer = null;
      p.status = { ...p.status, state: 'idle', message: undefined, liveSince: undefined };
    }
    const q = LEVELS[this.level];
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
      '-b:a', `${q.audioKbps}k`,
      '-ar', '48000',
      '-ac', '2',
      '-f', 'mpegts',
      '-progress', 'pipe:2',
      '-nostats',
      'pipe:1',
    ];
    const encoder = spawn(this.ffmpeg, args, { windowsHide: true });
    const run: Run = { session, nextSeq: 0, silentAudio, startedAt: Date.now(), encoder, outBytes: 0, samples: [] };
    this.run = run;
    this.log(
      `encoder started (${q.height}p at ${kbps} kbps${silentAudio ? ', no mic: silent audio' : ''}, recording ${session.slice(0, 8)})`,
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
      run.outBytes += buf.length;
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
    if (!p.proc.stdin.writable) return;
    if (p.queuedBytes > PUSHER_BACKLOG_BYTES) {
      this.log(`${p.dest.label}: upload can't keep up — reconnecting`);
      p.status = { ...p.status, state: 'retrying', message: "The upload couldn't keep up. Reconnecting…", liveSince: undefined };
      this.stopPusher(p, true);
      this.scheduleRetry(p);
      return;
    }
    p.queue.push(buf);
    p.queuedBytes += buf.length;
    p.written += buf.length;
    this.pumpPusher(p, p.proc);
  }

  /** Hands the next queued piece to the pusher once it has taken the last one. */
  private pumpPusher(p: Pusher, proc: ChildProcessWithoutNullStreams) {
    if (p.writing || p.proc !== proc || !proc.stdin.writable) return;
    const buf = p.queue.shift();
    if (!buf) return;
    p.writing = true;
    proc.stdin.write(buf, () => {
      if (p.proc !== proc) return; // stopped or replaced meanwhile
      p.writing = false;
      p.queuedBytes -= buf.length;
      this.pumpPusher(p, proc);
    });
  }

  private clearQueue(p: Pusher) {
    p.queue = [];
    p.queuedBytes = 0;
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
      this.clearQueue(p);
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
      if (proc.stdin.writable) for (const buf of rest) proc.stdin.write(buf);
      proc.stdin.end();
    }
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

function trimSamples(samples: { at: number }[], now: number) {
  while (samples.length > 2 && now - samples[0].at > UPLOAD_WINDOW_MS) samples.shift();
}

/** Per second, over the samples kept; undefined until there are 6s of them. */
function rateOf(samples: { at: number; n: number }[]): number | undefined {
  if (samples.length < 2) return undefined;
  const a = samples[0];
  const b = samples[samples.length - 1];
  const span = (b.at - a.at) / 1000;
  return span >= 6 ? Math.max(0, (b.n - a.n) / span) : undefined;
}

function mbps(kbps: number): string {
  return `${(kbps / 1000).toFixed(1)} Mbit/s`;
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
