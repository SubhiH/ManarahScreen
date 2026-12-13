import { DateTime } from 'luxon';
import { cacheRead, cacheWrite, getSettings, saveSettings, SettingsShape, type StreamSlot } from './db';
import {
  facebookConnected,
  facebookEndLeftover,
  facebookEndLive,
  facebookHealth,
  facebookStartLive,
  facebookStatus,
  facebookUpdateTitle,
  type FacebookHealth,
} from './facebook';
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
 * With an account connected (YouTube account, Facebook Page), each stream
 * first creates its own live video there with the current title, then sends to
 * it; the two don't wait for each other. Without one, a platform streams to its
 * saved stream key.
 */

/** The upload here, as measured the last time it couldn't keep up, so the next stream starts at a quality that fits. */
const UPLOAD_KEY = 'stream:upload';
type UploadMeasure = { kbps: number; at: number };

export const streamer = new Streamer({
  onUploadMeasured: (kbps) => cacheWrite<UploadMeasure>(UPLOAD_KEY, { kbps, at: Date.now() }),
});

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
let facebookLiveId: string | null = null;
let facebookNote: string | undefined;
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

/** Facebook's own view of the current live video, refreshed while we're sending to it. */
type FacebookReport = FacebookHealth & {
  error?: string;
  checkedAt: number;
  /** When Facebook first reported it as not yet published, while we were sending. */
  startingSince?: number;
};
let facebookReport: FacebookReport | null = null;
let facebookBusy = false;

export type StreamOverview = StreamStatus & {
  title: string;
  subtitle: string;
  /** Display tabs: whether the one on the display PC is open, and any other one seen. */
  displayOpen: boolean;
  otherDisplay?: string;
  youtube: ReturnType<typeof youtubeStatus> & { note?: string; health?: HealthReport };
  facebook: ReturnType<typeof facebookStatus> & { viaPage?: boolean; note?: string; health?: FacebookReport };
  /** Whether FFmpeg (the streaming engine) runs on this PC; null while first checked. */
  engine: ReturnType<Streamer['ffmpegStatus']>;
  schedule: ReturnType<typeof streamScheduleInfo> & { note?: string };
};

/** Throws with a message for the admin when there is nowhere to stream to. */
export function goLive(from: 'admin' | 'schedule' | 'resume' | 'website') {
  const s = getSettings();
  const facebookApi = s.streamFacebookEnabled && facebookConnected();
  const facebookKey = s.streamFacebookEnabled && !!s.streamFacebookKey.trim();
  const youtubeApi = s.streamYoutubeEnabled && youtubeConnected();
  const youtubeKey = s.streamYoutubeEnabled && !!s.streamYoutubeKey.trim();
  if (!facebookApi && !facebookKey && !youtubeApi && !youtubeKey) {
    throw new Error('Turn on YouTube or Facebook below and connect it (or add its stream key) first.');
  }
  endBroadcast();
  const gen = ++generation;
  youtubeNote = undefined;
  facebookNote = undefined;
  streamer.start(s.streamQuality, cacheRead<UploadMeasure | null>(UPLOAD_KEY)?.value?.kbps);
  saveSettings({ streamOn: true });
  console.log(`[stream] go live (${from}): "${s.streamTitle}"`);

  if (facebookApi) {
    streamer.setDestinationState(
      'facebook',
      'Facebook',
      'preparing',
      from === 'resume' ? 'Reopening the Facebook live video…' : 'Creating the Facebook live video…',
    );
    void prepareFacebook(gen, s, from === 'resume');
  } else if (facebookKey) {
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

async function prepareFacebook(gen: number, s: SettingsShape, resume: boolean) {
  try {
    const v = await facebookStartLive({
      title: s.streamTitle,
      description: facebookDescription(s.streamTitle, s.streamSubtitle),
      resume,
    });
    if (gen !== generation) {
      facebookEndLive(v.liveId).catch(() => {});
      return;
    }
    facebookLiveId = v.liveId;
    streamer.setDestination({ id: 'facebook', label: 'Facebook', url: v.url, key: v.key }, v.watchUrl);
  } catch (e) {
    if (gen !== generation) return;
    const why = e instanceof Error ? e.message : String(e);
    if (s.streamFacebookKey.trim()) {
      facebookNote = `Couldn't create the live video (${why}) — streaming with the saved stream key instead, so press Go live in Live Producer.`;
      streamer.setDestination({ id: 'facebook', label: 'Facebook', url: s.streamFacebookUrl, key: s.streamFacebookKey });
    } else {
      streamer.setDestinationState('facebook', 'Facebook', 'error', why);
    }
  }
}

/** The text of the Facebook post: the title, and the second line if there is one. */
function facebookDescription(title: string, subtitle: string): string {
  return [title.trim(), subtitle.trim()].filter(Boolean).join('\n');
}

export function stopStream(from: 'admin' | 'schedule' | 'website') {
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
  const fb = facebookLiveId;
  facebookLiveId = null;
  facebookReport = null;
  if (fb) {
    facebookEndLive(fb).catch((e) => console.warn(`[stream] could not end the Facebook live video: ${e.message}`));
  }
}

/** New title (and second line). While live, also renames the YouTube broadcast and the Facebook live video. */
export async function setStreamTitle(title: string, subtitle: string): Promise<string | undefined> {
  const before = getSettings();
  saveSettings({ streamTitle: title, streamSubtitle: subtitle });
  if (!streamer.isOn()) return undefined;
  const problems: string[] = [];
  if (broadcastId && title !== before.streamTitle) {
    try {
      await youtubeUpdateTitle(broadcastId, title);
    } catch (e) {
      problems.push(`the YouTube title didn't change: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (facebookLiveId && (title !== before.streamTitle || subtitle !== before.streamSubtitle)) {
    try {
      await facebookUpdateTitle(facebookLiveId, title, facebookDescription(title, subtitle));
    } catch (e) {
      problems.push(`the Facebook title didn't change: ${e instanceof Error ? e.message : e}`);
    }
  }
  return problems.length ? `Saved, but ${problems.join('; ')}` : undefined;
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

/** Like checkYoutubeHealth, for the Facebook live video (one API call every 20s). */
async function checkFacebookHealth() {
  const id = facebookLiveId;
  const sending = streamer.status().destinations.some((d) => d.id === 'facebook' && d.state === 'live');
  if (!id || !sending) {
    facebookReport = null;
    return;
  }
  if (facebookBusy || (facebookReport && Date.now() - facebookReport.checkedAt < HEALTH_MS)) return;
  facebookBusy = true;
  const gen = generation;
  try {
    let report: FacebookReport;
    try {
      report = { ...(await facebookHealth(id)), checkedAt: Date.now() };
    } catch (e) {
      report = { error: e instanceof Error ? e.message : String(e), checkedAt: Date.now() };
    }
    if (gen !== generation || facebookLiveId !== id) return;
    report.startingSince =
      report.status === 'UNPUBLISHED' ? (facebookReport?.startingSince ?? report.checkedAt) : undefined;
    if (report.status !== facebookReport?.status && report.status) {
      console.log(`[stream] Facebook says the live video is ${report.status}`);
    }
    facebookReport = report;
  } finally {
    facebookBusy = false;
  }
}

/** Whether the stream is using (or setting up) a Facebook live video made through the connection. */
export function facebookLiveInUse(): boolean {
  return (
    streamer.isOn() &&
    (facebookLiveId !== null ||
      streamer.status().destinations.some((d) => d.id === 'facebook' && d.state === 'preparing'))
  );
}

/** Admin: forget the measured upload, so the next stream starts at the chosen quality again. */
export function forgetUpload() {
  cacheWrite(UPLOAD_KEY, null);
  streamer.forgetUpload();
}

/* ---------- which display is sending ---------- */

export function noteDisplay(local: boolean, ip: string) {
  if (local) localDisplaySeen = Date.now();
  else remoteDisplay = { ip, at: Date.now() };
}

export function streamOverview(): StreamOverview {
  const s = getSettings();
  const now = Date.now();
  const status = streamer.status();
  return {
    ...status,
    uploadKbps: status.uploadKbps ?? cacheRead<UploadMeasure | null>(UPLOAD_KEY)?.value?.kbps,
    title: s.streamTitle,
    subtitle: s.streamSubtitle,
    displayOpen: now - localDisplaySeen < DISPLAY_SEEN_MS,
    otherDisplay: remoteDisplay && now - remoteDisplay.at < DISPLAY_SEEN_MS ? remoteDisplay.ip : undefined,
    youtube: { ...youtubeStatus(), note: youtubeNote, health: health ?? undefined },
    facebook: {
      ...facebookStatus(),
      viaPage: facebookLiveId !== null || undefined,
      note: facebookNote,
      health: facebookReport ?? undefined,
    },
    engine: streamer.ffmpegStatus(),
    schedule: { ...streamScheduleInfo(withWebsiteSlots(s), DateTime.now().setZone(s.timezone)), note: scheduleNote },
  };
}

/* ---------- schedule ---------- */

/**
 * Slots scheduled through the masjid website (website-stream.ts keeps the list
 * up to date). Kept apart from the Admin schedule, so neither overwrites the
 * other, and followed the same way. Ignored while no website key is saved, or
 * while control from the website is switched off.
 */
export const WEBSITE_SCHEDULE_KEY = 'website:stream-schedule';
export type WebsiteSlot = StreamSlot & { id: number | string; requestedBy?: string };

export function websiteSlots(s: SettingsShape = getSettings()): WebsiteSlot[] {
  if (!s.websiteStreamKey || !s.websiteStreamEnabled) return [];
  return cacheRead<WebsiteSlot[] | null>(WEBSITE_SCHEDULE_KEY)?.value ?? [];
}

function withWebsiteSlots(s: SettingsShape): SettingsShape {
  const extra = websiteSlots(s);
  return extra.length ? { ...s, streamSchedule: [...s.streamSchedule, ...extra] } : s;
}

function currentEdge() {
  const s = getSettings();
  return latestStreamEdge(withWebsiteSlots(s), DateTime.now().setZone(s.timezone));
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
    facebookEndLeftover().catch(() => {});
  }
  const tick = () => {
    try {
      tickStreamSchedule();
    } catch (e) {
      console.error('[stream-schedule] tick failed', e);
    }
    void checkYoutubeHealth();
    void checkFacebookHealth();
  };
  tick();
  timer = setInterval(tick, TICK_MS);
}
