import { SOUND_DB } from './stream';
import { streamEvent } from './stream-log';

/**
 * A preview of the stream for Admin: what the camera shows with the title
 * banner and logo on it, and how loud the mic is — before going live, and
 * while live.
 *
 * Only while someone looks at it: Admin asks every second, and the display
 * PC sends one shared set of small camera frames, plus the mic level when
 * it isn't streaming. Viewers pull the newest frame at their own pace.
 */

/** Keep sending pictures this long after Admin last asked. */
const WANTED_MS = 8_000;

let wantedUntil = 0;
const waiting = new Set<() => void>();
let sampleStart = 0;
let frames = 0;
let bytes = 0;
/** `raw`: the plain camera, without the banner, logo and QR code (Admin draws them on, so changes show at once). */
let image: { jpeg: Buffer; at: number; micProblem?: string; raw: boolean } | null = null;
let problem: { message: string; at: number } | null = null;
let sound: { level: number; at: number; lastSoundAt: number | null; since: number } | null = null;

export function previewWanted(): boolean {
  return Date.now() < wantedUntil;
}

/** One display tab makes the preview, like one sends the stream; it keeps the job while it checks in. */
let lease: { client: string; until: number } | null = null;
const LEASE_MS = 10_000;

export function claimPreview(client: string): boolean {
  if (!client || !previewWanted()) return false;
  const now = Date.now();
  if (!lease || lease.until < now || lease.client === client) {
    lease = { client, until: now + LEASE_MS };
    return true;
  }
  return false;
}

/** Admin is looking at the preview. */
export function wantPreview() {
  if (!previewWanted()) {
    // A fresh look: don't show a picture or level from minutes ago.
    image = null;
    sampleStart = frames = bytes = 0;
    problem = null;
    sound = null;
  }
  wantedUntil = Date.now() + WANTED_MS;
}

/**
 * A picture from the display, and the mic level (dBFS) when it measured one,
 * or why there's no sound.
 */
export function acceptPreview(jpeg: Buffer, level?: number, micProblem?: string, raw = false) {
  const now = Date.now();
  image = { jpeg, at: now, micProblem: micProblem?.slice(0, 300), raw };
  for (const ready of waiting) ready();
  if (!sampleStart) sampleStart = now;
  frames++;
  bytes += jpeg.length;
  const ms = now - sampleStart;
  if (ms >= 10_000) {
    streamEvent('preview.sample', { ms, fps: Math.round(frames * 1000 / ms), inputKbps: Math.round(bytes * 8 / ms) });
    frames = bytes = 0;
    sampleStart = now;
  }
  problem = null;
  if (level !== undefined) {
    const loud = level > SOUND_DB;
    sound = {
      level,
      at: now,
      lastSoundAt: loud ? now : (sound?.lastSoundAt ?? null),
      since: sound?.since ?? now,
    };
  }
}

/** The display couldn't make a preview (no camera, blocked, old Chrome…). */
export function previewProblem(message: string) {
  problem = { message: message.slice(0, 300), at: Date.now() };
}

/** Wait for a newer picture without queuing old frames for slow viewers. */
export function nextPreview(after: number, send: (frame: typeof image) => void) {
  if (!after || (image && image.at !== after)) {
    send(image);
    return;
  }
  const cancel = () => {
    clearTimeout(timer);
    waiting.delete(ready);
  };
  const ready = () => {
    cancel();
    send(image?.at === after ? null : image);
  };
  const timer = setTimeout(ready, 1_500);
  waiting.add(ready);
  return cancel;
}

export function previewStatus(): {
  /** When the latest picture arrived (ms epoch); undefined if none yet. */
  at?: number;
  /** Seconds since that picture. */
  age?: number;
  problem?: string;
  /** Why the preview has no sound (no mic, blocked…). */
  micProblem?: string;
  /** The picture is the plain camera: draw the overlay on it (older display pages send it with the overlay). */
  raw?: boolean;
  /** The mic, measured for the preview (not while live: the stream status has it then). */
  sound?: { level: number; quietFor: number };
} {
  const now = Date.now();
  const freshSound = sound && now - sound.at < 5_000 ? sound : null;
  return {
    at: image?.at,
    age: image ? Math.round((now - image.at) / 1000) : undefined,
    problem: problem && (!image || problem.at > image.at) ? problem.message : undefined,
    micProblem: image?.micProblem,
    raw: image?.raw,
    sound: freshSound
      ? {
          level: Math.round(freshSound.level),
          quietFor: Math.round((now - (freshSound.lastSoundAt ?? freshSound.since)) / 1000),
        }
      : undefined,
  };
}
