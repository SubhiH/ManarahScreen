import { DateTime } from 'luxon';
import { streamEvent, streamFailure } from './stream-log';
import { cacheRead, cacheWrite, getSettings, saveSettings } from './db';
import {
  goLive,
  rebaselineStreamSchedule,
  setStreamTitle,
  stopStream,
  streamer,
  streamOverview,
  tickStreamSchedule,
  WEBSITE_SCHEDULE_KEY,
  websiteSlots,
  type WebsiteSlot,
} from './stream-control';
import { parseOneOffSlot, STREAM_SUBTITLE_MAX, STREAM_TITLE_MAX } from './stream-schedule';

/**
 * Stream requests made on the masjid website. Admins ask Muse (in WhatsApp) to
 * start the stream now, stop it now, or schedule it; the website keeps those
 * requests, and this PC checks in every 15 seconds to pick them up and to say
 * how the stream is going. Contract: STREAM_API.md in the website's repo.
 *
 * - Start / stop: acted on once each (the ids are remembered before acting, so
 *   a restart can't repeat one), like pressing Go live / Stop in Admin; the
 *   result is reported on the next check-in, which follows straight away.
 * - Schedule: the website's whole list replaces our copy on every answer. It's
 *   kept apart from the Admin schedule and followed the same way, and the last
 *   list stays in use while the website or the internet is down.
 *
 * With control from the website switched off (settings.websiteStreamEnabled),
 * this PC still checks in and says how the stream is going, but refuses start
 * and stop requests straight away (so they can't run later) and doesn't follow
 * the website's slots.
 *
 * The key (settings.websiteStreamKey) is a secret: it's sent only to the
 * website, and never logged or shown to the display.
 */

const CHECK_MS = 15_000;
const TIMEOUT_MS = 10_000;
const HANDLED_KEY = 'website:stream-handled';
const OUTBOX_KEY = 'website:stream-outbox';
const HANDLED_MAX = 100;
const OUTBOX_MAX = 50;
const MESSAGE_MAX = 255;
const RECENT_MAX = 5;

type CommandId = number | string;
type Result = { id: CommandId; status: 'done' | 'failed'; message?: string };

/** A request acted on, for Admin. */
export type WebsiteRequest = {
  id: CommandId;
  action: string;
  title: string;
  requestedBy?: string;
  at: number;
  status: Result['status'];
  message?: string;
};

let state: { lastOkAt?: number; error?: string; keyRejected?: boolean } = {};
let recent: WebsiteRequest[] = [];
let warnedZone: string | undefined;
let timer: NodeJS.Timeout | null = null;
let started = false;
let running = false;
let again = false;

/* ---------- the check-in loop ---------- */

export function startWebsiteStream() {
  if (started) return;
  started = true;
  schedule(0);
}

/** Check in now (e.g. after the key changes); never runs two check-ins at once. */
export function checkWebsiteNow() {
  if (running) again = true;
  else if (started) schedule(0);
}

/** Call after the key, the address or the on/off switch changes in Admin. */
export function websiteSettingsChanged(connectionChanged: boolean) {
  if (connectionChanged) state = {};
  // The website's slots count only while a key is saved and control is on.
  rebaselineStreamSchedule();
  tickStreamSchedule();
  checkWebsiteNow();
}

function schedule(ms: number) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void run(), ms);
}

async function run() {
  timer = null;
  if (running) {
    again = true;
    return;
  }
  running = true;
  again = false;
  let soon = false;
  try {
    soon = await checkIn();
  } catch (e) {
    fail(`The check-in failed: ${e instanceof Error ? e.message : e}`);
  } finally {
    running = false;
  }
  schedule(soon || again ? 0 : CHECK_MS);
}

/** One check-in. Returns true when it acted on a request, so the result goes back straight away. */
async function checkIn(): Promise<boolean> {
  const { websiteStreamUrl: url, websiteStreamKey: key, timezone } = getSettings();
  if (!key) {
    state = {};
    return false;
  }
  const sent = cacheRead<Result[] | null>(OUTBOX_KEY)?.value ?? [];
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        // Cloudflare, in front of the website, blocks some default user agents.
        'User-Agent': 'ManarahScreen/1.0',
      },
      body: JSON.stringify({ live: streamer.isOn(), message: stateMessage(), results: sent }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    fail(
      timedOut
        ? `The website didn't answer within ${TIMEOUT_MS / 1000} seconds.`
        : "Couldn't reach the website. Check the internet connection.",
    );
    return false;
  }
  if (res.status === 401) {
    fail(
      'The website refused the key: it was replaced or removed there. Create a new one on the website (Admin → Settings → Muse → Screen computer) and paste it here.',
      true,
    );
    return false;
  }
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !data || typeof data !== 'object' || Array.isArray(data)) {
    const why = typeof data?.error === 'string' ? `: ${data.error.slice(0, 200)}` : '';
    fail(
      res.ok
        ? 'The website sent an answer this PC doesn\'t understand. Check the website address.'
        : res.status === 403
          ? `The website (or Cloudflare in front of it) refused the check-in (403)${why}.`
          : `The website answered ${res.status}${why}.`,
    );
    return false;
  }

  // The results just sent are saved now, or the website will never accept them.
  if (sent.length) {
    const ids = new Set(sent.map((r) => r.id));
    cacheWrite(OUTBOX_KEY, outbox().filter((r) => !ids.has(r.id)));
  }
  if (typeof data.timeZone === 'string' && data.timeZone !== timezone && data.timeZone !== warnedZone) {
    warnedZone = data.timeZone;
    console.warn(`[website] the website's times are in ${data.timeZone}, but this screen uses ${timezone}`);
  }
  if (Array.isArray(data.schedule)) applySchedule(data.schedule);
  const acted = Array.isArray(data.commands) ? await handleCommands(data.commands) : false;
  if (state.error) {
    streamEvent('website.recovered');
    console.log('[website] checking in again');
  }
  state = { lastOkAt: Date.now() };
  return acted;
}

/** Logs a problem only when it changes, not on every check-in. */
function fail(error: string, keyRejected = false) {
  if (error !== state.error) {
    streamEvent('website.error', { reason: streamFailure(error), keyRejected });
    console.warn(`[website] ${error}`);
  }
  state = { lastOkAt: state.lastOkAt, error, keyRejected: keyRejected || undefined };
}

/* ---------- schedule ---------- */

function applySchedule(raw: unknown[]) {
  const slots: WebsiteSlot[] = [];
  let skipped = 0;
  for (const item of raw) {
    const e = (item ?? {}) as Record<string, unknown>;
    const slot = parseOneOffSlot(e);
    if (!slot || !isId(e.id)) {
      skipped++;
      continue;
    }
    const by = typeof e.requestedBy === 'string' ? e.requestedBy.trim().slice(0, 80) : '';
    slots.push({ ...slot, id: e.id, ...(by ? { requestedBy: by } : {}) });
  }
  const before = cacheRead<WebsiteSlot[] | null>(WEBSITE_SCHEDULE_KEY)?.value ?? [];
  if (JSON.stringify(before) === JSON.stringify(slots)) return;
  cacheWrite(WEBSITE_SCHEDULE_KEY, slots);
  console.log(
    `[website] stream schedule now has ${slots.length} slot(s)${skipped ? ` (${skipped} skipped: not valid)` : ''}`,
  );
  // Like an Admin schedule edit: a new slot that's on right now starts at once.
  rebaselineStreamSchedule();
  try {
    tickStreamSchedule();
  } catch (e) {
    console.error('[stream-schedule] tick failed', e);
  }
}

/* ---------- start / stop now ---------- */

async function handleCommands(raw: unknown[]): Promise<boolean> {
  let acted = false;
  const allowed = getSettings().websiteStreamEnabled;
  for (const item of raw) {
    const c = (item ?? {}) as Record<string, unknown>;
    if (!isId(c.id)) continue;
    const handled = cacheRead<CommandId[] | null>(HANDLED_KEY)?.value ?? [];
    if (handled.includes(c.id)) continue;
    // Remembered before acting, so a restart can never repeat a start or a stop.
    cacheWrite(HANDLED_KEY, [...handled, c.id].slice(-HANDLED_MAX));
    acted = true;
    const action = String(c.action ?? '');
    const title = clean(c.title, STREAM_TITLE_MAX);
    const by = typeof c.requestedBy === 'string' ? c.requestedBy.trim().slice(0, 80) : undefined;
    const r = allowed
      ? await act(action, title, clean(c.subtitle, STREAM_SUBTITLE_MAX))
      : { status: 'failed' as const, message: CONTROL_OFF };
    const message = r.message.slice(0, MESSAGE_MAX);
    streamEvent('website.command', { action: action === 'start' || action === 'stop' ? action : 'unknown', status: r.status });
    cacheWrite(OUTBOX_KEY, [...outbox(), { id: c.id, status: r.status, message }].slice(-OUTBOX_MAX));
    recent = [
      { id: c.id, action, title, requestedBy: by, at: Date.now(), status: r.status, message },
      ...recent,
    ].slice(0, RECENT_MAX);
    console.log(`[website] ${action || '?'} requested${by ? ` by ${by}` : ''}: ${r.status} — ${message}`);
  }
  return acted;
}

/** Acts on one request, like the Go live / Stop buttons; never throws. */
async function act(
  action: string,
  title: string,
  subtitle: string,
): Promise<{ status: Result['status']; message: string }> {
  try {
    if (action === 'stop') {
      if (!streamer.isOn()) return { status: 'done', message: "Wasn't live" };
      stopStream('website');
      return { status: 'done', message: 'Stopped' };
    }
    if (action !== 'start') return { status: 'failed', message: `Unknown request “${action.slice(0, 40)}”` };
    if (streamer.isOn()) {
      if (!title) return { status: 'done', message: 'Already live' };
      const warning = await setStreamTitle(title, subtitle);
      return { status: 'done', message: `Already live; title changed to “${title}”${warning ? `. ${warning}` : ''}` };
    }
    // An empty title keeps the current title and second line, as a schedule slot does.
    if (title) saveSettings({ streamTitle: title, streamSubtitle: subtitle });
    await goLive('website');
    const o = streamOverview();
    const names = o.destinations.filter((d) => d.state !== 'error').map((d) => d.label);
    return {
      status: 'done',
      message:
        (names.length ? `Going live on ${joinAnd(names)}` : 'Going live') +
        (o.displayOpen ? '' : ", but the display page isn't open on the display PC, so there's no video yet"),
    };
  } catch (e) {
    return { status: 'failed', message: e instanceof Error ? e.message : String(e) };
  }
}

const CONTROL_OFF =
  'Control from the website is switched off on the screen computer (Admin → Live Stream → Website requests).';

/* ---------- what the website is told ---------- */

const STATE_WORDS = {
  preparing: 'getting ready',
  idle: 'waiting for video',
  connecting: 'connecting',
  live: 'sending, publication unconfirmed',
  retrying: 'reconnecting',
  error: 'not sending',
} as const;

/** How the stream is going, in a line admins read through Muse (≤255 characters). */
function stateMessage(): string {
  const s = getSettings();
  const o = streamOverview();
  const when = (ms: number, withDay: boolean) =>
    DateTime.fromMillis(ms, { zone: s.timezone }).toFormat(withDay ? 'ccc d LLL, h:mm a' : 'h:mm a');
  const parts: string[] = [];
  if (o.on) {
    if (o.relay) parts.push(o.relay.connected ? 'Via relay' : 'Connecting to relay');
    if (!o.displayOpen) parts.push("The display page isn't open on the display PC");
    else if (!o.receiving) parts.push('Waiting for video from the display');
    for (const d of o.destinations) {
      let state: string = STATE_WORDS[d.state];
      if (d.state === 'live') {
        if (d.id === 'youtube' && o.youtube.health?.broadcast === 'live') state = 'on air';
        if (d.id === 'facebook' && o.facebook.health?.post === 'published') state = 'live post on Page';
        if (d.id === 'facebook' && !o.facebook.viaPage) state = 'check Live Producer';
      }
      parts.push(`${d.label}: ${state}${d.state === 'error' && d.message ? ` (${d.message})` : ''}`);
    }
    if (o.schedule.current) parts.push(`scheduled until ${when(o.schedule.current.end, false)}`);
  } else {
    parts.push(o.draining ? 'Relay finishing buffered video' : 'Not live');
    if (o.schedule.next) {
      const t = o.schedule.next.title;
      parts.push(`next scheduled ${when(o.schedule.next.start, true)}${t ? ` (“${t}”)` : ''}`);
    }
  }
  if (o.schedule.note) parts.push(o.schedule.note);
  if (!s.websiteStreamEnabled) parts.push('Control from the website is switched off on the screen computer');
  if (scheduleOffWithSlots()) parts.push("Schedule is off: scheduled streams won't start");
  const text = parts.join(' · ');
  return text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX - 1)}…` : text;
}

/** The schedule switch in Admin is off while the website has slots still to come. */
function scheduleOffWithSlots(): boolean {
  const s = getSettings();
  return !s.streamScheduleEnabled && websiteSlots(s).some((slot) => !slotEnded(slot, s.timezone));
}

function slotEnded(slot: WebsiteSlot, zone: string): boolean {
  return DateTime.fromISO(`${slot.date}T${slot.end}`, { zone }) <= DateTime.now().setZone(zone);
}

/* ---------- for Admin ---------- */

export function websiteStreamStatus() {
  const s = getSettings();
  // Listed even while control is off (then they aren't followed).
  const slots = s.websiteStreamKey ? (cacheRead<WebsiteSlot[] | null>(WEBSITE_SCHEDULE_KEY)?.value ?? []) : [];
  return {
    configured: !!s.websiteStreamKey,
    enabled: s.websiteStreamEnabled,
    lastOkAt: state.lastOkAt,
    error: state.error,
    keyRejected: state.keyRejected,
    scheduleOff: scheduleOffWithSlots(),
    slots: slots.map((slot) => ({ ...slot, ended: slotEnded(slot, s.timezone) })),
    recent,
  };
}

/* ---------- helpers ---------- */

function outbox(): Result[] {
  return cacheRead<Result[] | null>(OUTBOX_KEY)?.value ?? [];
}

function isId(v: unknown): v is CommandId {
  return (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v !== '' && v.length <= 64);
}

function clean(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function joinAnd(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}
