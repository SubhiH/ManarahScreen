import { DateTime } from 'luxon';
import type { SettingsShape, StreamSlot } from './db';

/**
 * When the stream goes out by itself. Each slot is weekly (`day`) or one-off
 * (`date`), with a start, an end and a title.
 *
 * Works like the live-feed schedule (live-switch.ts): the start and end of a
 * slot "press" Go live and Stop, and anything pressed in between stands until
 * the next one. Every slot start is a Go-live press with that slot's title;
 * only the end of a run of overlapping or back-to-back slots is a Stop press,
 * so one slot ending can't cut off the next one.
 *
 * Pure functions: stream-control.ts applies the edges.
 */

const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SLOTS = 50;
export const STREAM_TITLE_MAX = 100;
export const STREAM_SUBTITLE_MAX = 120;

export type StreamEdge =
  | { id: string; at: DateTime; kind: 'start'; slot: StreamSlot }
  | { id: string; at: DateTime; kind: 'stop' };

type Occurrence = { start: DateTime; end: DateTime; slot: StreamSlot };

/** Validates admin input; throws with a message suitable for a 400 response. */
export function sanitizeStreamSchedule(raw: unknown): StreamSlot[] {
  if (!Array.isArray(raw)) throw new Error('streamSchedule must be an array');
  if (raw.length > MAX_SLOTS) throw new Error(`streamSchedule is limited to ${MAX_SLOTS} slots`);
  return raw.map((entry, i) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const start = String(e.start ?? '');
    const end = String(e.end ?? '');
    const title = String(e.title ?? '').replace(/\s+/g, ' ').trim();
    const subtitle = String(e.subtitle ?? '').replace(/\s+/g, ' ').trim();
    if (!HM.test(start) || !HM.test(end)) throw new Error(`slot ${i + 1}: start and end must be HH:MM (24h)`);
    if (end <= start) throw new Error(`slot ${i + 1}: end must be after start`);
    if (title.length > STREAM_TITLE_MAX) throw new Error(`slot ${i + 1}: title is over ${STREAM_TITLE_MAX} characters`);
    if (subtitle.length > STREAM_SUBTITLE_MAX) {
      throw new Error(`slot ${i + 1}: second line is over ${STREAM_SUBTITLE_MAX} characters`);
    }
    if (e.date !== undefined && e.date !== null && e.date !== '') {
      const date = String(e.date);
      if (!DATE.test(date) || !DateTime.fromISO(date).isValid) throw new Error(`slot ${i + 1}: date must be YYYY-MM-DD`);
      return { date, start, end, title, subtitle };
    }
    const day = Number(e.day);
    if (!Number.isInteger(day) || day < 1 || day > 7) {
      throw new Error(`slot ${i + 1}: day must be 1 (Monday) to 7 (Sunday), or give a date`);
    }
    return { day, start, end, title, subtitle };
  });
}

/**
 * A one-off slot from the website, or null when it isn't a valid one. Unlike
 * sanitizeStreamSchedule this never throws and has no slot limit (the website's
 * list also keeps slots that have ended); a title that's too long is cut short.
 */
export function parseOneOffSlot(raw: unknown): StreamSlot | null {
  const e = (raw ?? {}) as Record<string, unknown>;
  const date = String(e.date ?? '');
  const start = String(e.start ?? '');
  const end = String(e.end ?? '');
  if (!DATE.test(date) || !DateTime.fromISO(date).isValid) return null;
  if (!HM.test(start) || !HM.test(end) || end <= start) return null;
  const text = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return { date, start, end, title: text(e.title, STREAM_TITLE_MAX), subtitle: text(e.subtitle, STREAM_SUBTITLE_MAX) };
}

function at(day: DateTime, hm: string): DateTime {
  const [hour, minute] = hm.split(':').map(Number);
  return day.set({ hour, minute, second: 0, millisecond: 0 });
}

/** Every slot occurrence starting on a day from `from` to `to` (inclusive), in order. */
function occurrences(slots: StreamSlot[], from: DateTime, to: DateTime): Occurrence[] {
  const out: Occurrence[] = [];
  const first = from.startOf('day');
  const last = to.startOf('day');
  for (let day = first; day <= last; day = day.plus({ days: 1 })) {
    const iso = day.toISODate();
    for (const slot of slots) {
      if (slot.date ? slot.date !== iso : slot.day !== day.weekday) continue;
      out.push({ start: at(day, slot.start), end: at(day, slot.end), slot });
    }
  }
  return out.sort((a, b) => +a.start - +b.start);
}

/** End times of each run of overlapping or touching occurrences. */
function runEnds(occ: Occurrence[]): DateTime[] {
  const ends: DateTime[] = [];
  let end: DateTime | null = null;
  for (const o of occ) {
    if (end && o.start <= end) {
      if (o.end > end) end = o.end;
    } else {
      if (end) ends.push(end);
      end = o.end;
    }
  }
  if (end) ends.push(end);
  return ends;
}

const edgeId = (t: DateTime, kind: string) => `${t.toFormat("yyyy-LL-dd'T'HH:mm")}|${kind}`;

/** The most recent schedule edge at or before `now` (looking back a week). */
export function latestStreamEdge(s: SettingsShape, now: DateTime): StreamEdge | null {
  if (!s.streamScheduleEnabled || !s.streamSchedule.length) return null;
  const occ = occurrences(s.streamSchedule, now.minus({ days: 8 }), now);
  let best: StreamEdge | null = null;
  const consider = (e: StreamEdge) => {
    if (e.at > now) return;
    // Later wins; at the same moment a start beats a stop.
    if (!best || e.at > best.at || (+e.at === +best.at && e.kind === 'start' && best.kind === 'stop')) best = e;
  };
  for (const o of occ) consider({ id: edgeId(o.start, 'start'), at: o.start, kind: 'start', slot: o.slot });
  for (const end of runEnds(occ)) consider({ id: edgeId(end, 'stop'), at: end, kind: 'stop' });
  return best;
}

/** What the schedule is doing now and next, for the admin page. */
export function streamScheduleInfo(
  s: SettingsShape,
  now: DateTime,
): { current?: { title: string; end: number }; next?: { title: string; start: number } } {
  if (!s.streamScheduleEnabled || !s.streamSchedule.length) return {};
  const lastDated = s.streamSchedule.reduce(
    (max, slot) => (slot.date && slot.date > max ? slot.date : max),
    '',
  );
  const horizon = DateTime.max(now.plus({ days: 8 }), DateTime.fromISO(lastDated || '1970-01-01', { zone: now.zone }));
  const occ = occurrences(s.streamSchedule, now, horizon);
  const current = [...occ].reverse().find((o) => o.start <= now && now < o.end);
  const next = occ.find((o) => o.start > now);
  return {
    current: current && { title: current.slot.title, end: current.end.toMillis() },
    next: next && { title: next.slot.title, start: next.start.toMillis() },
  };
}
