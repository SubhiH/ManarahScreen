import { DateTime } from 'luxon';
import { cacheRead, cacheWrite, getSettings, saveSettings, SettingsShape } from './db';
import { Streamer, StreamStatus } from './stream';
import { latestStreamEdge, streamScheduleInfo } from './stream-schedule';
import {
  youtubeConnected,
  youtubeEndBroadcast,
  youtubeEndLeftover,
  youtubeHealth,
  youtubeStartBroadcast,
  youtubeStatus,
  youtubeUpdateTitle,
  type YoutubeHealth,
} from './youtube';

/**
 * Go live / Stop for the stream, whoever presses it: an admin, the stream
 * schedule, or the server picking a stream back up after a restart.
 *
 * Facebook (and YouTube without a connected account) stream to a saved stream
 * key. With the YouTube account connected, each stream first creates its own
 * broadcast with the current title and the chosen privacy; Facebook doesn't
 * wait for that.
 */

export const streamer = new Streamer();

const APPLIED_KEY = 'stream-schedule:applied-edge';
const TICK_MS = 5_000;
/** A display that checked in this recently counts as open. */
const DISPLAY_SEEN_MS = 10_000;
/** How often to ask YouTube how the stream looks while it's live (2 quota units each). */
const HEALTH_MS = 20_000;

/** Bumped by every Go live / Stop, so a slow YouTube answer for an old stream is dropped. */
let generation = 0;
let broadcastId: string | null = null;
let youtubeNote: string | undefined;
let scheduleNote: string | undefined;
let localDisplaySeen = 0;
let remoteDisplay: { ip: string; at: number } | null = null;

/** YouTube's own view of the current broadcast, refreshed while we're sending to it. */
type HealthReport = YoutubeHealth & {
  /** Couldn't ask YouTube (quota, network). */
  error?: string;
  checkedAt: number;
  /** When YouTube first reported the broadcast as not yet on air, while we were sending. */
  startingSince?: number;
};
let health: HealthReport | null = null;
let healthBusy = false;

export type StreamOverview = StreamStatus & {
  title: string;
  subtitle: string;
  /** Display tabs: whether the one on the display PC is open, and any other one seen. */
  displayOpen: boolean;
  otherDisplay?: string;
  youtube: ReturnType<typeof youtubeStatus> & { note?: string; health?: HealthReport };
  /** Whether FFmpeg (the streaming engine) runs on this PC; null while first checked. */
  engine: ReturnType<Streamer['ffmpegStatus']>;
  schedule: ReturnType<typeof streamScheduleInfo> & { note?: string };
};

/** Throws with a message for the admin when there is nowhere to stream to. */
export function goLive(from: 'admin' | 'schedule' | 'resume') {
  const s = getSettings();
  const facebook = s.streamFacebookEnabled && !!s.streamFacebookKey.trim();
  const youtubeApi = s.streamYoutubeEnabled && youtubeConnected();
  const youtubeKey = s.streamYoutubeEnabled && !!s.streamYoutubeKey.trim();
  if (!facebook && !youtubeApi && !youtubeKey) {
    throw new Error('Turn on YouTube or Facebook below and connect it (or add its stream key) first.');
  }
  endBroadcast();
  const gen = ++generation;
  youtubeNote = undefined;
  streamer.start(s.streamQuality);
  saveSettings({ streamOn: true });
  console.log(`[stream] go live (${from}): "${s.streamTitle}"`);

  if (facebook) {
    streamer.setDestination({ id: 'facebook', label: 'Facebook', url: s.streamFacebookUrl, key: s.streamFacebookKey });
  }
  if (youtubeApi) {
    streamer.setDestinationState(
      'youtube',
      'YouTube',
      'preparing',
      from === 'resume' ? 'Reopening the YouTube broadcast…' : 'Creating the YouTube broadcast…',
    );
    void prepareYoutube(gen, s, from === 'resume');
  } else if (youtubeKey) {
    streamer.setDestination({ id: 'youtube', label: 'YouTube', url: s.streamYoutubeUrl, key: s.streamYoutubeKey });
  }
}

async function prepareYoutube(gen: number, s: SettingsShape, resume: boolean) {
  try {
    const b = await youtubeStartBroadcast({ title: s.streamTitle, privacy: s.streamYoutubePrivacy, resume });
    if (gen !== generation) {
      // Stopped (or restarted) while YouTube was answering.
      youtubeEndBroadcast(b.broadcastId).catch(() => {});
      return;
    }
    broadcastId = b.broadcastId;
    streamer.setDestination({ id: 'youtube', label: 'YouTube', url: b.url, key: b.key }, b.watchUrl);
  } catch (e) {
    if (gen !== generation) return;
    const why = e instanceof Error ? e.message : String(e);
    if (s.streamYoutubeKey.trim()) {
      youtubeNote = `Couldn't create the broadcast (${why}) — streaming with the saved stream key instead.`;
      streamer.setDestination({ id: 'youtube', label: 'YouTube', url: s.streamYoutubeUrl, key: s.streamYoutubeKey });
    } else {
      streamer.setDestinationState('youtube', 'YouTube', 'error', why);
    }
  }
}

export function stopStream(from: 'admin' | 'schedule') {
  generation++;
  const wasOn = streamer.isOn();
  streamer.stop();
  saveSettings({ streamOn: false });
  endBroadcast();
  if (wasOn) console.log(`[stream] stopped (${from})`);
}

function endBroadcast() {
  const id = broadcastId;
  broadcastId = null;
  health = null;
  if (id) {
    youtubeEndBroadcast(id).catch((e) => console.warn(`[stream] could not end the YouTube broadcast: ${e.message}`));
  }
}

/** New title (and second line). While live, also renames the YouTube broadcast. */
export async function setStreamTitle(title: string, subtitle: string): Promise<string | undefined> {
  const before = getSettings().streamTitle;
  saveSettings({ streamTitle: title, streamSubtitle: subtitle });
  if (!broadcastId || !streamer.isOn() || title === before) return undefined;
  try {
    await youtubeUpdateTitle(broadcastId, title);
    return undefined;
  } catch (e) {
    return `Saved, but the YouTube title didn't change: ${e instanceof Error ? e.message : e}`;
  }
}

/**
 * While we're sending to a broadcast we created, asks YouTube every 20s
 * whether it's on air and how the video arrives — the check that viewers
 * actually see it, beyond YouTube accepting the connection.
 */
async function checkYoutubeHealth() {
  const id = broadcastId;
  const sending = streamer.status().destinations.some((d) => d.id === 'youtube' && d.state === 'live');
  if (!id || !sending) {
    health = null;
    return;
  }
  if (healthBusy || (health && Date.now() - health.checkedAt < HEALTH_MS)) return;
  healthBusy = true;
  const gen = generation;
  try {
    let report: HealthReport;
    try {
      report = { ...(await youtubeHealth(id)), checkedAt: Date.now() };
    } catch (e) {
      report = { error: e instanceof Error ? e.message : String(e), checkedAt: Date.now() };
    }
    if (gen !== generation || broadcastId !== id) return;
    const starting = ['created', 'ready', 'testStarting', 'testing', 'liveStarting'].includes(report.broadcast ?? '');
    report.startingSince = starting ? (health?.startingSince ?? report.checkedAt) : undefined;
    if (report.broadcast !== health?.broadcast && report.broadcast) {
      console.log(`[stream] YouTube says the broadcast is ${report.broadcast} (signal: ${report.signal ?? '?'})`);
    }
    health = report;
  } finally {
    healthBusy = false;
  }
}

/* ---------- which display is sending ---------- */

export function noteDisplay(local: boolean, ip: string) {
  if (local) localDisplaySeen = Date.now();
  else remoteDisplay = { ip, at: Date.now() };
}

export function streamOverview(): StreamOverview {
  const s = getSettings();
  const now = Date.now();
  return {
    ...streamer.status(),
    title: s.streamTitle,
    subtitle: s.streamSubtitle,
    displayOpen: now - localDisplaySeen < DISPLAY_SEEN_MS,
    otherDisplay: remoteDisplay && now - remoteDisplay.at < DISPLAY_SEEN_MS ? remoteDisplay.ip : undefined,
    youtube: { ...youtubeStatus(), note: youtubeNote, health: health ?? undefined },
    engine: streamer.ffmpegStatus(),
    schedule: { ...streamScheduleInfo(s, DateTime.now().setZone(s.timezone)), note: scheduleNote },
  };
}

/* ---------- schedule ---------- */

function currentEdge() {
  const s = getSettings();
  return latestStreamEdge(s, DateTime.now().setZone(s.timezone));
}

/**
 * Call after the schedule (or timezone) changes. Marks a past Stop as already
 * done, so editing the schedule doesn't end a stream someone started by hand —
 * but leaves a Go live pending, so adding a slot that's on right now starts it.
 */
export function rebaselineStreamSchedule() {
  const edge = currentEdge();
  if (edge?.kind === 'stop') cacheWrite(APPLIED_KEY, edge.id);
}

export function tickStreamSchedule() {
  const edge = currentEdge();
  if (!edge || cacheRead<string>(APPLIED_KEY)?.value === edge.id) return;
  cacheWrite(APPLIED_KEY, edge.id);
  const when = edge.at.toFormat('ccc d LLL HH:mm');
  if (edge.kind === 'stop') {
    scheduleNote = undefined;
    if (streamer.isOn()) {
      console.log(`[stream-schedule] ${when} — slot ended`);
      stopStream('schedule');
    }
    return;
  }
  const s = getSettings();
  const title = edge.slot.title || s.streamTitle;
  const subtitle = edge.slot.title ? edge.slot.subtitle : s.streamSubtitle;
  if (streamer.isOn()) {
    console.log(`[stream-schedule] ${when} — slot started while already live; new title "${title}"`);
    void setStreamTitle(title, subtitle);
    return;
  }
  saveSettings({ streamTitle: title, streamSubtitle: subtitle });
  try {
    goLive('schedule');
    scheduleNote = undefined;
  } catch (e) {
    scheduleNote = `The ${when} slot couldn't start: ${e instanceof Error ? e.message : e}`;
    console.warn(`[stream-schedule] ${scheduleNote}`);
  }
}

let timer: NodeJS.Timeout | null = null;

/** At server start: pick up a stream that was on before, then follow the schedule. */
export function startStreamControl() {
  if (timer) return;
  if (!cacheRead<string>(APPLIED_KEY)) rebaselineStreamSchedule();
  if (getSettings().streamOn) {
    try {
      goLive('resume');
    } catch (e) {
      console.error('[stream] could not resume', e);
      saveSettings({ streamOn: false });
    }
  } else {
    youtubeEndLeftover().catch(() => {});
  }
  const tick = () => {
    try {
      tickStreamSchedule();
    } catch (e) {
      console.error('[stream-schedule] tick failed', e);
    }
    void checkYoutubeHealth();
  };
  tick();
  timer = setInterval(tick, TICK_MS);
}
