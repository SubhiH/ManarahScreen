/**
 * What the display's microphone hears, as reported by the display itself
 * (POST /api/live/sound). The audio input only exists in the browser on the
 * display PC; the server just keeps the latest report from each open display
 * so the smart switch can decide, and the admin page can show what it hears.
 *
 * Kept in memory only: after a restart the displays report again within
 * seconds.
 */

export const SOUND_STATUSES = ['listening', 'needs-permission', 'suspended', 'error'] as const;
export type SoundStatus = (typeof SOUND_STATUSES)[number];

export type SoundReport = {
  status: SoundStatus;
  message?: string;
  /** Loudest level over the report interval, dBFS. */
  level?: number;
  /** Seconds of sound in the current stretch (pauses under 10s included); 0 when quiet. */
  soundFor?: number;
  /** Seconds since the last sound. */
  silentFor?: number;
};

type Stored = SoundReport & { at: number };

/** A listening display that hasn't reported for this long no longer counts for decisions. */
const FRESH_MS = 10_000;
/**
 * How long a display stays listed on the admin page after its last report —
 * just past the 15s a non-listening display waits between status reports, so
 * a closed display drops off quickly but a broken one stays visible.
 */
const LISTED_MS = 20_000;

const reports = new Map<string, Stored>();

export function recordSound(clientId: string, report: SoundReport) {
  const now = Date.now();
  reports.set(clientId, { ...report, at: now });
  for (const [id, r] of reports) if (now - r.at > LISTED_MS) reports.delete(id);
}

/**
 * Combined view of every display that is currently listening: the longest
 * stretch of sound and the shortest silence, so one display hearing the mic
 * is enough. Null when nothing is listening — the smart switch then leaves
 * things as they are rather than guessing.
 */
export function soundNow(): { soundFor: number; silentFor: number } | null {
  const now = Date.now();
  let out: { soundFor: number; silentFor: number } | null = null;
  for (const r of reports.values()) {
    if (r.status !== 'listening' || now - r.at > FRESH_MS) continue;
    const soundFor = r.soundFor ?? 0;
    const silentFor = r.silentFor ?? 0;
    out = out
      ? { soundFor: Math.max(out.soundFor, soundFor), silentFor: Math.min(out.silentFor, silentFor) }
      : { soundFor, silentFor };
  }
  return out;
}

/** For the admin page. */
export function soundDisplays() {
  const now = Date.now();
  return [...reports.entries()]
    .filter(([, r]) => now - r.at <= LISTED_MS)
    .map(([id, r]) => ({ id, ...r, ageSeconds: Math.round((now - r.at) / 1000) }));
}
