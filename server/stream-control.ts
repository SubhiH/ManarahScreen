import { DateTime } from 'luxon';
import { cacheRead, cacheWrite, getSettings, saveSettings, SettingsShape, type StreamSlot } from './db';
import {
  facebookEndLeftover,
  facebookEndLive,
  facebookHealth,
  facebookStartLive,
  facebookStatus,
  facebookUpdateTitle,
  type FacebookHealth,
} from './facebook';
import { type DestinationId, monitorUpload, planStreamStart, Streamer, StreamStatus } from './stream';
import { RelayClient, RelayError } from './relay';
import { VideoTest, type VideoReport } from './relay-test';
import { currentRelay, requireRelay } from './relay-settings';
import { startLoopMonitor, streamCode, streamEvent, streamFailure, streamLogProblem } from './stream-log';
import { latestStreamEdge, streamScheduleInfo } from './stream-schedule';
import {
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

export const streamer = new Streamer();

const APPLIED_KEY = 'stream-schedule:applied-edge';
const TICK_MS = 5_000;
/** A display that checked in this recently counts as open. */
const DISPLAY_SEEN_MS = 10_000;
/** How often to ask YouTube how the stream looks while it's live (2 quota units each). */
const HEALTH_MS = 20_000;

/** Bumped by every Go live / Stop, so a slow YouTube answer for an old stream is dropped. */
let generation = 0;
let draining = false;
type TestMode = 'instant' | 'delayed';
type UploadResult = Awaited<ReturnType<RelayClient['testUpload']>> | { error: string };
type UploadTest = { client: RelayClient; mode: TestMode; origin: string; timer?: NodeJS.Timeout };
let uploadTest: UploadTest | undefined;
let videoTest: { client: RelayClient; origin: string; test: VideoTest; timer: NodeJS.Timeout } | undefined;
const VIDEO_RESULTS = 'stream:video-tests';

function videoResults(origin: string) {
  const row = cacheRead<{ origin: string; results: VideoReport[] }>(VIDEO_RESULTS);
  return row?.value.origin === origin ? row.value.results : [];
}

function finishVideoTest(active: NonNullable<typeof videoTest>) {
  if (videoTest !== active) return;
  videoTest = undefined;
  const { origin, test } = active;
  try {
    cacheWrite(VIDEO_RESULTS, { origin, results: [test.report, ...videoResults(origin)].slice(0, 6) });
  } catch {
    streamEvent('relay.upload_test_save_failed', { mode: 'video' });
  }
}

export function startVideoTest(seconds: number, videoKbps: number, lanes: 0 | 1 | 8 = 0) {
  if (![0, 1, 8].includes(lanes)) throw new RelayError('Choose v1 or a v2 test with one or eight connections.');
  if (![180, 1800].includes(seconds) || ![1400, 2000, 3000].includes(videoKbps)) {
    throw new RelayError('Choose a supported duration and 720p video rate.');
  }
  if (streamer.isOn() || draining || relayTestActive()) throw new RelayError('Wait for the current stream or test to finish.');
  const config = requireRelay();
  const client = new RelayClient(config, undefined, lanes);
  const origin = 'https://' + new URL(config.endpoint).host;
  const test = new VideoTest(client, seconds, videoKbps);
  const timer = setTimeout(() => {
    if (videoTest === active) void test.run().finally(() => finishVideoTest(active));
  }, 5000);
  const active = { client, origin, test, timer };
  videoTest = active;
  streamEvent('relay.video_test_scheduled', { testId: client.testId, seconds, videoKbps });
}

export function cancelVideoTest(note = 'Cancelled by the operator.') {
  if (!videoTest) return;
  clearTimeout(videoTest.timer);
  videoTest.test.cancel(note);
  finishVideoTest(videoTest);
}

export function relayTestActive() {
  return !!uploadTest || !!videoTest;
}

// Keep one result of each kind so a reconnect or page reload preserves the comparison.
function uploadTestStatus(origin: string) {
  function last(mode: TestMode) {
    const row = cacheRead<{ origin: string; result: UploadResult }>('stream:upload-test:' + mode);
    if (row?.value.origin === origin) return { at: row.updatedAt, ...row.value.result };
  }
  return {
    video: videoTest?.test.report,
    recent: videoResults(origin),
    active: videoTest ? 'video' as const : uploadTest?.timer ? 'waiting' as const : uploadTest?.mode,
    instant: last('instant'),
    delayed: last('delayed'),
  };
}

function finishUploadTest(test: UploadTest, result: UploadResult) {
  if (uploadTest !== test) return;
  uploadTest = undefined;
  try {
    cacheWrite('stream:upload-test:' + test.mode, { origin: test.origin, result });
  } catch {
    streamEvent('relay.upload_test_save_failed', { mode: test.mode });
  }
}

export function testRelayUpload(delayed = false) {
  if (streamer.isOn() || draining || relayTestActive()) throw new RelayError('Wait for streaming or the current upload test to finish.');
  const config = requireRelay();
  const test: UploadTest = {
    client: new RelayClient(config), mode: delayed ? 'delayed' : 'instant',
    origin: 'https://' + new URL(config.endpoint).host,
  };
  uploadTest = test;
  if (!delayed) return runUploadTest(test);

  // The browser can go away immediately. Only the display server owns the timer.
  test.timer = setTimeout(() => {
    if (uploadTest !== test) return;
    test.timer = undefined;
    // Errors are recorded by runUploadTest for the returning admin.
    void runUploadTest(test).catch(() => {});
  }, 5000);
  streamEvent('relay.upload_test_scheduled', { delayMs: 5000 });
}

async function runUploadTest(test: UploadTest) {
  const loop = startLoopMonitor();
  const telemetry = monitorUpload(test.client, () => ({ level: 0 }));
  try {
    const result = await test.client.testUpload();
    streamEvent('relay.upload_test', { mode: test.mode, ...result, ...loop.sample() });
    finishUploadTest(test, result);
    return result;
  } catch (error) {
    streamEvent('relay.upload_test_failed', { mode: test.mode, reason: streamFailure(error), ...loop.sample() });
    finishUploadTest(test, { error: error instanceof RelayError ? error.message : 'Could not test the relay upload.' });
    throw error;
  } finally {
    clearInterval(telemetry);
    loop.stop();
  }
}

export function relayDraining() {
  return draining;
}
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
  logProblem?: string;
  relayConfigured: boolean;
  relayOrigin?: string;
  relaySource?: 'admin' | 'environment';
  uploadTests?: ReturnType<typeof uploadTestStatus>;
  draining: boolean;
  drain?: ReturnType<Streamer['drainStatus']>;
  lastDrain?: ReturnType<Streamer['drainResult']>;
  nextStart: ReturnType<typeof planStreamStart>;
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

function streamTargets(s: SettingsShape) {
  const fb = facebookStatus();
  const yt = youtubeStatus();
  const facebookApi = s.streamFacebookEnabled && fb.connected;
  const facebookKey = s.streamFacebookEnabled && !!s.streamFacebookKey.trim();
  const youtubeApi = s.streamYoutubeEnabled && yt.connected;
  const youtubeKey = s.streamYoutubeEnabled && !!s.streamYoutubeKey.trim();
  const copies = Number(youtubeApi || youtubeKey) + Number(facebookApi || facebookKey);
  const relay = s.streamMode === 'relay' && currentRelay();
  const measurements = relay ? videoResults(relay.origin).filter(r => r.phase === 'pass') : undefined;
  const plan = planStreamStart(s.streamQuality, s.streamUploadMbps,
    s.streamMode === 'relay' ? Math.min(copies, 1) : copies, measurements, !!relay && s.streamRelayV2);
  return { fb, yt, facebookApi, facebookKey, youtubeApi, youtubeKey, plan };
}

/** Throws with a message for the admin when there is nowhere to stream to. */
export async function goLive(from: 'admin' | 'schedule' | 'resume' | 'website') {
  const s = getSettings();
  if (draining) throw new Error('The relay is finishing the previous stream. Try again in a few seconds.');
  if (streamer.isOn() && streamer.status().relay) throw new Error('Stop the current relay stream first.');
  // Only v1 can replace an idle test with the same session ID. A v2
  // broadcast must never resume a test or publish its queued pattern.
  const prior = uploadTest?.client ?? videoTest?.client;
  const relay = s.streamMode === 'relay' ? new RelayClient(requireRelay(),
    !prior?.lanes && !s.streamRelayV2 ? prior?.sessionId : undefined, s.streamRelayV2 ? 8 : 0) : undefined;
  const { fb, yt, facebookApi, facebookKey, youtubeApi, youtubeKey, plan } = streamTargets(s);
  if (!facebookApi && !facebookKey && !youtubeApi && !youtubeKey) {
    streamEvent('stream.rejected', { from, youtubeAuthProblem: !!yt.problem, facebookAuthProblem: !!fb.problem });
    if (s.streamYoutubeEnabled && yt.problem) throw new Error(yt.problem);
    if (s.streamFacebookEnabled && fb.problem) throw new Error(fb.problem);
    throw new Error('Turn on YouTube or Facebook below and connect it (or add its stream key) first.');
  }
  cancelVideoTest('Cancelled because a stream started.');
  if (uploadTest) {
    clearTimeout(uploadTest.timer);
    uploadTest.client.stop();
    streamEvent('relay.upload_test_cancelled', { mode: uploadTest.mode });
    finishUploadTest(uploadTest, { error: 'Cancelled because a stream started.' });
  }
  endBroadcast();
  if (streamer.isOn()) {
    streamer.stop();
    streamEvent('stream.stop', { from: 'restart' });
  }
  const gen = ++generation;
  youtubeNote = undefined;
  facebookNote = undefined;
  streamEvent('stream.start', {
    from,
    mode: s.streamMode,
    quality: s.streamQuality,
    uploadMbps: s.streamUploadMbps || undefined,
    plan,
    youtube: youtubeApi ? 'account' : youtubeKey ? 'key' : s.streamYoutubeEnabled ? 'unavailable' : 'off',
    facebook: facebookApi ? 'page' : facebookKey ? 'key' : s.streamFacebookEnabled ? 'unavailable' : 'off',
  });
  streamer.start(s.streamQuality, plan, relay);
  if (relay) {
    // Check the actual socket before creating either platform broadcast.
    try {
      if (prior?.enhanced) await prior.stop();
      if (gen !== generation) throw new Error('Relay start cancelled.');
      await relay.connect();
      if (gen === generation && s.streamRelayV2 && !relay.enhanced) {
        streamer.useLegacyPlan(s.streamQuality, streamTargets({ ...s, streamRelayV2: false }).plan);
      }
    } catch (error) {
      if (gen !== generation) throw new Error('Relay start cancelled.');
      streamer.stop();
      saveSettings({ streamOn: false });
      streamEvent('relay.start_failed', { from });
      streamEvent('stream.stop', { from: 'relay_failed' });
      if (error instanceof RelayError) throw error;
      throw new Error('Relay unavailable. Check the relay connection under Setup or select Direct.');
    }
    if (gen !== generation) throw new Error('Relay start cancelled.');
    // A scheduled slot or Admin can change the title during the handshake.
    const current = getSettings();
    s.streamTitle = current.streamTitle;
    s.streamSubtitle = current.streamSubtitle;
  }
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
    facebookNote = fb.problem;
    streamer.setDestination({ id: 'facebook', label: 'Facebook', url: s.streamFacebookUrl, key: s.streamFacebookKey });
  } else if (s.streamFacebookEnabled) {
    streamer.setDestinationState('facebook', 'Facebook', 'error', fb.problem ?? 'Connect the Page under Setup.');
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
    youtubeNote = yt.problem;
    streamer.setDestination({ id: 'youtube', label: 'YouTube', url: s.streamYoutubeUrl, key: s.streamYoutubeKey });
  } else if (s.streamYoutubeEnabled) {
    streamer.setDestinationState('youtube', 'YouTube', 'error', yt.problem ?? 'Connect the channel under Setup.');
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
    streamEvent('youtube.prepared', { privacy: s.streamYoutubePrivacy, resume });
    streamer.setDestination({ id: 'youtube', label: 'YouTube', url: b.url, key: b.key }, b.watchUrl);
  } catch (e) {
    if (gen !== generation) return;
    const why = e instanceof Error ? e.message : String(e);
    streamEvent('youtube.prepare_failed', { reason: streamFailure(e), fallbackKey: !!s.streamYoutubeKey.trim() });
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
    streamEvent('facebook.prepared', { resume });
    streamer.setDestination({ id: 'facebook', label: 'Facebook', url: v.url, key: v.key }, v.watchUrl);
  } catch (e) {
    if (gen !== generation) return;
    const why = e instanceof Error ? e.message : String(e);
    streamEvent('facebook.prepare_failed', { reason: streamFailure(e), fallbackKey: !!s.streamFacebookKey.trim() });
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
  const drain = streamer.stop();
  saveSettings({ streamOn: false });
  if (drain) {
    draining = true;
    void drain.then(() => {
      endBroadcast();
      draining = false;
    });
  } else if (!draining) endBroadcast();
  if (wasOn) streamEvent('stream.stop', { from });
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

/** A reconnect starts a new upload. Discard reports from the previous one. */
function sendingSince(id: DestinationId, status = streamer.status()) {
  if (!status.receiving) return;
  return status.destinations.find((d) => d.id === id && d.state === 'live')?.liveSince;
}

async function checkYoutubeHealth() {
  const id = broadcastId;
  const sending = sendingSince('youtube');
  if (!id || !sending) {
    health = null;
    return;
  }
  if (health && health.checkedAt < sending) health = null;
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
    if (gen !== generation || broadcastId !== id || sendingSince('youtube') !== sending) return;
    streamEvent('youtube.health', {
      broadcast: streamCode(report.broadcast),
      signal: streamCode(report.signal),
      issue: streamCode(report.issueKind),
      error: report.error && streamFailure(report.error),
    });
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

/** Ask about the video and, once live, check the Page post. */
async function checkFacebookHealth() {
  const id = facebookLiveId;
  const sending = sendingSince('facebook');
  if (!id || !sending) {
    facebookReport = null;
    return;
  }
  if (facebookReport && facebookReport.checkedAt < sending) facebookReport = null;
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
    if (gen !== generation || facebookLiveId !== id || sendingSince('facebook') !== sending) return;
    streamEvent('facebook.health', {
      status: streamCode(report.status),
      post: report.post,
      postError: report.postError && streamFailure(report.postError),
      error: report.error && streamFailure(report.error),
    });
    report.startingSince =
      report.status === 'UNPUBLISHED' ? (facebookReport?.startingSince ?? report.checkedAt) : undefined;
    if (
      report.status !== facebookReport?.status ||
      report.post !== facebookReport?.post ||
      report.error !== facebookReport?.error ||
      report.postError !== facebookReport?.postError
    ) {
      console.log(`[stream] Facebook: ${report.status ?? report.error ?? 'unknown'}, Page post: ${report.post ?? report.postError ?? 'unchecked'}`);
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

/** Older Admin tabs can still clear their legacy estimate. New streams ignore it. */
export function forgetUpload() {
  cacheWrite('stream:upload', null);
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
  const { fb, yt, plan } = streamTargets(s);
  const relay = currentRelay();
  const youtubeSince = sendingSince('youtube', status);
  const facebookSince = sendingSince('facebook', status);
  return {
    ...status,
    logProblem: streamLogProblem(),
    relayConfigured: !!relay,
    relayOrigin: relay?.origin,
    relaySource: relay?.source,
    uploadTests: relay && uploadTestStatus(relay.origin),
    draining,
    drain: streamer.drainStatus(),
    lastDrain: streamer.drainResult(),
    nextStart: plan,
    title: s.streamTitle,
    subtitle: s.streamSubtitle,
    displayOpen: now - localDisplaySeen < DISPLAY_SEEN_MS,
    otherDisplay: remoteDisplay && now - remoteDisplay.at < DISPLAY_SEEN_MS ? remoteDisplay.ip : undefined,
    youtube: {
      ...yt,
      note: youtubeNote,
      health: health && youtubeSince && health.checkedAt >= youtubeSince ? health : undefined,
    },
    facebook: {
      ...fb,
      viaPage: facebookLiveId !== null || undefined,
      note: facebookNote,
      health: facebookReport && facebookSince && facebookReport.checkedAt >= facebookSince ? facebookReport : undefined,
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
  scheduleNote = undefined;
  void goLive('schedule').catch((e) => {
    scheduleNote = `The ${when} slot couldn't start: ${e instanceof Error ? e.message : e}`;
    console.warn(`[stream-schedule] ${scheduleNote}`);
  });
}

let timer: NodeJS.Timeout | null = null;

/** At server start: pick up a stream that was on before, then follow the schedule. */
export function startStreamControl() {
  if (timer) return;
  if (!cacheRead<string>(APPLIED_KEY)) rebaselineStreamSchedule();
  if (getSettings().streamOn) {
    void goLive('resume').catch((e) => {
      console.error('[stream] could not resume', e);
      if (!streamer.isOn()) saveSettings({ streamOn: false });
    });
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
