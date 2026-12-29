import 'dotenv/config';
import { RelayError, testRelayConnection } from './relay';
import { checkRelaySettings, currentRelay, requireRelay, storeRelay } from './relay-settings';
import express, { Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import multer from 'multer';
import {
  cacheRead, cacheWrite,
  DATA_DIR,
  DhikrPalette,
  DHIKR_PALETTES,
  getSettings,
  PostPrayerDhikr,
  saveSettings,
  SettingsShape,
  type OverlayPlace,
} from './db';
import {
  adminConfigured,
  changePin,
  clearSession,
  issueSession,
  requireAdmin,
  setInitialPin,
  verifyPin,
} from './auth';
import { fetchIqamaTimingsRaw, fetchPrayerTimesRaw, fetchSlidesRaw, testLogin } from './masjidal';
import { fetchPublicSlidesFromUrl, validatePublicSlidesApiUrl } from './public-slides';
import {
  LOCAL_SLIDES_ROOT,
  SLIDE_CACHE_ROOT,
  deleteLocalSlide,
  listSlides,
  reorderSlides,
  updateSlide,
} from './slides';
import { getLastSlideSync, getLastSync, runSync, scheduleDailySync } from './sync';
import {
  rebaselineLiveSchedule,
  sanitizeLiveSchedule,
  startLiveSwitch,
  tickLiveSwitch,
} from './live-switch';
import { recordSound, SOUND_STATUSES, SoundStatus, soundDisplays } from './sound';
import {
  facebookLiveInUse,
  forgetUpload,
  goLive,
  noteDisplay,
  rebaselineStreamSchedule,
  setStreamTitle,
  startStreamControl,
  stopStream,
  streamer,
  relayDraining,
  relayTestActive,
  streamOverview,
  startVideoTest,
  cancelVideoTest,
  tickStreamSchedule,
} from './stream-control';
import { sanitizeStreamSchedule, STREAM_SUBTITLE_MAX, STREAM_TITLE_MAX } from './stream-schedule';
import {
  acceptPreview,
  claimPreview,
  nextPreview,
  previewProblem,
  previewStatus,
  wantPreview,
} from './stream-preview';
import { checkYoutubeAccess, testYoutubeConnection, youtubeAuthUrl, youtubeDisconnect, YoutubeError, youtubeFinishAuth } from './youtube';
import { facebookChoosePage, facebookConnectWithToken, facebookDisconnect, FacebookError, testFacebookConnection } from './facebook';
import { Presentations, type Position } from './presentations';
import { startWebsiteStream, websiteSettingsChanged, websiteStreamStatus, websiteControlsRevision } from './website-stream';
import { startStreamLog, streamEvent, streamFailure, streamLogDownload } from './stream-log';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());

const PORT = Number(process.env.PORT ?? 4000);

/* ---------- public API ---------- */

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.get('/api/settings/public', (_req, res) => {
  const s = getSettings();
  const {
    masjidalEmail,
    masjidalPassword,
    adminPinHash,
    streamMode,
    streamRelayQuality,
    streamUploadMbps,
    streamYoutubeKey,
    streamFacebookKey,
    youtubeClientId,
    youtubeClientSecret,
    facebookAppId,
    facebookAppSecret,
    websiteStreamEnabled,
    websiteStreamUrl,
    websiteStreamKey,
    ...publicBits
  } = s;
  res.json({
    ...publicBits,
    masjidalConfigured: !!masjidalEmail && !!masjidalPassword,
    liveCameraLabel: process.env.LIVE_CAMERA_LABEL ?? '',
  });
});

// Cosmetic settings writable without PIN (LAN-trusted device).
// Whitelist only visual-layout fields the display lets the user drag/adjust.
app.put('/api/settings/cosmetic', (req, res) => {
  const patch: Partial<SettingsShape> = {};
  const { sidebarPercent, liveMode, presentationInset } = req.body ?? {};
  if (presentationInset !== undefined) {
    if (!fromThisPc(req)) return void res.sendStatus(403);
    if (!validInset(presentationInset)) return void res.status(400).json({ error: 'Invalid inset position.' });
    patch.presentationInset = presentationInset;
  }
  if (sidebarPercent !== undefined) {
    const n = Number(sidebarPercent);
    if (!Number.isFinite(n) || n < 15 || n > 55) {
      res.status(400).json({ error: 'invalid sidebarPercent (expected 15..55)' });
      return;
    }
    patch.sidebarPercent = Math.round(n);
  }
  if (liveMode !== undefined) {
    patch.liveMode = !!liveMode;
    // A button press always wins over the schedule until its next edge.
    patch.liveModeSource = 'manual';
  }
  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: 'no writable fields provided' });
    return;
  }
  saveSettings(patch);
  if (presentationInset !== undefined) {
    insetRevision++;
    sendPresentation();
  }
  res.json(patch);
});

// The display reports what its microphone hears (LAN-trusted, like the cosmetic settings).
app.post('/api/live/sound', (req, res) => {
  const { client, status, message, level, soundFor, silentFor } = req.body ?? {};
  if (typeof client !== 'string' || !client || client.length > 64) {
    res.status(400).json({ error: 'client must be a short string' });
    return;
  }
  if (!SOUND_STATUSES.includes(status)) {
    res.status(400).json({ error: `status must be one of: ${SOUND_STATUSES.join(', ')}` });
    return;
  }
  const seconds = (v: unknown) => (Number.isFinite(v) && (v as number) >= 0 ? (v as number) : undefined);
  recordSound(client, {
    status: status as SoundStatus,
    message: typeof message === 'string' ? message.slice(0, 300) : undefined,
    level: Number.isFinite(level) ? Math.max(-120, Math.min(0, level)) : undefined,
    soundFor: seconds(soundFor),
    silentFor: seconds(silentFor),
  });
  tickLiveSwitch(); // react now rather than at the next tick
  res.json({ ok: true });
});

/* ---------- streaming to YouTube / Facebook ---------- */

/**
 * Only a display running on this PC may feed the stream: the camera and mic
 * are attached here, and nobody else on the network can push video into it.
 */
function fromThisPc(req: Request): boolean {
  const ip = req.socket.remoteAddress ?? '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** What the display burns into the stream: the title banner and the logo. */
function streamOverlay(s: SettingsShape) {
  return {
    title: s.streamOverlayTitle ? s.streamTitle : '',
    subtitle: s.streamOverlayTitle ? s.streamSubtitle : '',
    color: s.streamOverlayColor,
    style: s.streamOverlayStyle,
    logo: s.streamOverlayLogo && s.streamLogoFile ? `/api/stream/logo?v=${s.streamLogoVersion}` : null,
    titlePlace: s.streamTitlePlace,
    logoPlace: s.streamLogoPlace,
    qr: s.streamQrEnabled && s.streamQrUrl ? { url: s.streamQrUrl, text: s.streamQrText, place: s.streamQrPlace } : null,
  };
}

/** A position and size on the stream picture, as sent by Admin; null if it isn't one. */
function sanitizePlace(raw: unknown): OverlayPlace | null {
  const e = (raw ?? {}) as Record<string, unknown>;
  const x = Number(e.x);
  const y = Number(e.y);
  const scale = Number(e.scale);
  if (![x, y, scale].every(Number.isFinite)) return null;
  const r = (v: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, v)) * 1000) / 1000;
  return { x: r(x, 0, 1), y: r(y, 0, 1), scale: r(scale, 0.5, 2) };
}

// Coordinates are fractions of the distance the inset can move on each axis.
function validInset(value: unknown): value is SettingsShape['presentationInset'] {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const point = value as Record<string, unknown>;
  return Object.keys(point).length === 2 && [point.x, point.y].every(n =>
    typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1);
}

let insetRevision = 0;
let presentations: Presentations | undefined;
let setupProblem: string | undefined;
const displays = new Set<Response>();
const positionKey = 'presentation:position';
function sendPresentation(target?: Response) {
  const a = presentations?.active();
  const s = getSettings();
  const view = a ? {
    url: '/api/presentation/page/' + a.version + '/' + a.name,
    main: s.presentationMain, corner: s.presentationCorner, scale: s.presentationScale,
    layout: s.presentationLayout, online: s.presentationOnline,
    showPrayerTimes: s.presentationShowPrayerTimes, inset: s.presentationInset,
  } : null;
  const message = 'data: ' + JSON.stringify(view) + '\n\n';
  if (target) target.write(message);
  else for (const display of displays) display.write(message);
}

function configurePresentations() {
  presentations?.close();
  presentations = undefined;
  setupProblem = undefined;
  const s = getSettings();
  if (s.presentationEnabled && s.websiteStreamKey) {
    try {
      presentations = new Presentations(path.join(DATA_DIR, 'presentations'), s.websiteStreamUrl, s.websiteStreamKey,
        sendPresentation, cacheRead<Position>(positionKey)?.value, value => cacheWrite(positionKey, value));
    } catch { setupProblem = 'Check the website address under Live Stream → Website requests.'; }
  }
  sendPresentation();
}

function presentationSettingsChanged(reconnect: boolean, visible?: boolean) {
  if (reconnect) {
    cacheWrite(positionKey, null);
    configurePresentations();
  } else if (visible !== undefined) presentations?.setVisible(visible);
  else sendPresentation();
}

app.get('/api/presentation/events', (req, res) => {
  if (!fromThisPc(req)) return void res.sendStatus(403);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  displays.add(res);
  sendPresentation(res);
  const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 15000);
  res.on('close', () => { displays.delete(res); clearInterval(heartbeat); });
});
app.get('/api/presentation/page/:version/:name', (req, res) => {
  const a = presentations?.active();
  if (!fromThisPc(req) || !a || a.version !== req.params.version || a.name !== req.params.name) return void res.sendStatus(404);
  res.set('Cache-Control', 'private, no-store').sendFile(a.file);
});
app.get('/api/admin/presentations', requireAdmin, (_req, res) => {
  const status = presentations?.status() ?? { connected: false, error: setupProblem, talks: [] };
  res.json({ ...status, controlsRevision: websiteControlsRevision() + insetRevision });
});

app.put('/api/admin/presentations/visibility', requireAdmin, (req, res) => {
  const { id, visible } = req.body ?? {};
  if (typeof visible !== 'boolean' || !presentations?.status().talks.some(t => t.id === id && t.state === 'live')) {
    return void res.status(409).json({ error: 'That presentation is no longer active.' });
  }
  presentations.setVisible(visible);
  res.json({ ok: true });
});

function previewPaused() {
  return streamer.isOn() || relayDraining() || relayTestActive();
}

// Every display polls this; the one on the display PC sends the video while it says so.
app.get('/api/stream/state', (req, res) => {
  const local = fromThisPc(req);
  const client = String(req.query.client ?? '').slice(0, 64);
  if (client) noteDisplay(local, req.socket.remoteAddress ?? '');
  const on = streamer.isOn();
  // A preview tab or a second display tab on the PC waits while another one sends.
  const isSource = on && local && streamer.claimSource(client);
  // Admin is looking at the preview: this display (the one on the PC) sends pictures.
  const preview = local && !previewPaused() && claimPreview(client);
  const settings = on || preview ? getSettings() : null;
  let quality = settings?.streamQuality;
  if (settings?.streamMode === 'relay') {
    const height = on ? streamer.status().quality?.height : undefined;
    quality = height === undefined ? settings.streamRelayQuality : height === 1080 ? '1080p' : '720p';
  }
  res.json({ on, isSource, preview, quality,
    overlay: settings ? streamOverlay(settings) : null });
});

app.post(
  '/api/stream/preview',
  express.raw({ type: ['image/jpeg', 'application/octet-stream'], limit: '3mb' }),
  (req, res) => {
    if (!fromThisPc(req)) {
      res.status(403).json({ error: 'only the display on this PC can send a preview' });
      return;
    }
    if (previewPaused()) return res.json({ ok: true });
    const problem = req.header('x-preview-problem');
    if (problem) {
      previewProblem(decodeURIComponent(problem));
      res.json({ ok: true });
      return;
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!body.length || body[0] !== 0xff || body[1] !== 0xd8) {
      res.status(400).json({ error: 'expected a JPEG picture' });
      return;
    }
    const levelHeader = req.header('x-stream-level');
    const level = levelHeader ? Number(levelHeader) : NaN;
    const mic = req.header('x-preview-mic');
    acceptPreview(
      body,
      Number.isFinite(level) ? Math.max(-120, Math.min(0, level)) : undefined,
      mic ? decodeURIComponent(mic) : undefined,
      req.header('x-preview-raw') === '1',
    );
    res.json({ ok: true });
  },
);

app.post(
  '/api/stream/chunk',
  express.raw({ type: 'application/octet-stream', limit: '25mb' }),
  async (req, res) => {
    if (!fromThisPc(req)) {
      res.status(403).json({ error: 'only the display on this PC can send video' });
      return;
    }
    const client = String(req.header('x-stream-client') ?? '');
    const session = String(req.header('x-stream-session') ?? '');
    const seq = Number(req.header('x-stream-seq'));
    if (!client || client.length > 64 || !session || session.length > 64 || !Number.isInteger(seq) || seq < 0) {
      res.status(400).json({ error: 'bad client, session or seq' });
      return;
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    // Loudest mic level (dBFS) in this piece, when the display measures it.
    const levelHeader = req.header('x-stream-level');
    const level = levelHeader ? Number(levelHeader) : NaN;
    const sourceFps = Number(req.header('x-stream-fps'));
    const width = Number(req.header('x-stream-width'));
    const height = Number(req.header('x-stream-height'));
    const queueMs = Number(req.header('x-stream-queue-ms'));
    const r = await streamer.acceptChunk(
      {
        client,
        session,
        seq,
        hasAudio: req.header('x-stream-audio') !== '0',
        camera: seq === 0 && [width, height].every(n => Number.isInteger(n) && n > 0 && n <= 8192)
          ? { width, height } : undefined,
        sourceFps: Number.isInteger(sourceFps) && sourceFps >= 0 && sourceFps <= 240 ? sourceFps : undefined,
        queueMs: Number.isFinite(queueMs) && queueMs >= 0 ? Math.min(queueMs, 60_000) : undefined,
        level: Number.isFinite(level) ? Math.max(-120, Math.min(0, level)) : undefined,
      },
      body,
    );
    if (!r.ok) {
      res.status(409).json({ error: r.reason, on: streamer.isOn(), busy: !!r.busy, newRecording: !!r.newRecording });
      return;
    }
    res.json({ ok: true });
  },
);

app.get('/api/stream/logo', (_req, res) => {
  const { streamLogoFile } = getSettings();
  const file = streamLogoFile ? path.join(DATA_DIR, streamLogoFile) : '';
  if (!file || !fs.existsSync(file)) {
    res.status(404).json({ error: 'no logo' });
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(file);
});

app.post('/api/stream/source-status', (req, res) => {
  if (!fromThisPc(req)) {
    res.status(403).json({ error: 'only the display on this PC can report' });
    return;
  }
  const { error } = req.body ?? {};
  streamer.reportSourceError(typeof error === 'string' ? error : undefined);
  res.json({ ok: true });
});

app.get('/api/prayer-times/today', (_req, res) => {
  if (getSettings().prayerTimesSource === 'disabled') {
    res.status(404).json({ error: 'prayer times are disabled' });
    return;
  }
  const c = cacheRead<{ data: unknown; fetchedAt: number }>('prayer:today');
  if (!c) {
    res.status(404).json({ error: 'no cached prayer times yet — run sync' });
    return;
  }
  res.json({ data: c.value.data, updatedAt: c.value.fetchedAt });
});

app.get('/api/slides', (_req, res) => {
  res.json({ slides: listSlides().filter((s) => s.enabled) });
});

app.get('/slides-files/local/:name', (req, res) => {
  const name = decodeURIComponent(String(req.params.name));
  const full = path.normalize(path.join(LOCAL_SLIDES_ROOT, name));
  if (!full.startsWith(LOCAL_SLIDES_ROOT + path.sep)) {
    res.status(400).end();
    return;
  }
  if (!fs.existsSync(full)) {
    res.status(404).end();
    return;
  }
  res.sendFile(full);
});
app.get('/slides-files/cache/:name', (req, res) => {
  const name = decodeURIComponent(String(req.params.name));
  const full = path.normalize(path.join(SLIDE_CACHE_ROOT, name));
  if (!full.startsWith(SLIDE_CACHE_ROOT + path.sep)) {
    res.status(400).end();
    return;
  }
  if (!fs.existsSync(full)) {
    res.status(404).end();
    return;
  }
  res.sendFile(full);
});

/* ---------- admin auth ---------- */

app.get('/api/admin/status', (_req, res) => {
  res.json({ configured: adminConfigured() });
});

app.post('/api/admin/setup', (req: Request, res: Response) => {
  if (adminConfigured()) {
    res.status(400).json({ error: 'already configured' });
    return;
  }
  const pin = String(req.body?.pin ?? '');
  if (pin.length < 4) {
    res.status(400).json({ error: 'PIN must be at least 4 characters' });
    return;
  }
  setInitialPin(pin);
  issueSession(res);
  res.json({ ok: true });
});

app.post('/api/admin/login', (req: Request, res: Response) => {
  if (!adminConfigured()) {
    res.status(400).json({ error: 'not configured' });
    return;
  }
  const pin = String(req.body?.pin ?? '');
  if (!verifyPin(pin, getSettings().adminPinHash)) {
    res.status(401).json({ error: 'invalid PIN' });
    return;
  }
  issueSession(res);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  clearSession(req, res);
  res.json({ ok: true });
});

app.get('/api/admin/session', requireAdmin, (_req, res) => res.json({ ok: true }));

/* ---------- admin API ---------- */

const MAX_ADHKAR_ITEMS = 20;
const MAX_ADHKAR_FIELD = 2000;

/** Keeps only the known fields, and only entries that actually carry Arabic text. */
function sanitizeAdhkarItems(raw: unknown): PostPrayerDhikr[] {
  if (!Array.isArray(raw)) throw new Error('postPrayerAdhkarItems must be an array');
  if (raw.length > MAX_ADHKAR_ITEMS) {
    throw new Error(`postPrayerAdhkarItems is limited to ${MAX_ADHKAR_ITEMS} entries`);
  }
  const field = (value: unknown, name: string): string => {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') throw new Error(`dhikr ${name} must be a string`);
    if (value.length > MAX_ADHKAR_FIELD) {
      throw new Error(`dhikr ${name} is limited to ${MAX_ADHKAR_FIELD} characters`);
    }
    return value.trim();
  };

  const items: PostPrayerDhikr[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('each dhikr must be an object');
    }
    const e = entry as Record<string, unknown>;
    const arabic = field(e.arabic, 'arabic');
    if (!arabic) continue; // blank rows from the editor are dropped, not an error
    if (e.palette !== undefined && !DHIKR_PALETTES.includes(e.palette as DhikrPalette)) {
      throw new Error(`dhikr palette must be one of: ${DHIKR_PALETTES.join(', ')}`);
    }
    items.push({
      arabic,
      transliteration: field(e.transliteration, 'transliteration') || undefined,
      translation: field(e.translation, 'translation') || undefined,
      source: field(e.source, 'source') || undefined,
      palette: e.palette as DhikrPalette | undefined,
    });
  }
  return items;
}

app.get('/api/admin/settings', requireAdmin, (_req, res) => {
  const s = getSettings();
  // never send hash
  const { adminPinHash, ...safe } = s;
  res.json({ ...safe, adminConfigured: adminPinHash !== '' });
});

app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const body = req.body as Partial<SettingsShape>;
  delete (body as Record<string, unknown>).streamRelayV2;
  // Never allow directly writing the PIN hash via this endpoint.
  if ('adminPinHash' in body) delete (body as Record<string, unknown>).adminPinHash;
  if (
    body.prayerTimesSource !== undefined &&
    !['masjidal', 'disabled'].includes(body.prayerTimesSource)
  ) {
    res.status(400).json({ error: 'invalid prayerTimesSource' });
    return;
  }
  if (
    body.slidesSource !== undefined &&
    !['masjidal', 'custom-api', 'disabled'].includes(body.slidesSource)
  ) {
    res.status(400).json({ error: 'invalid slidesSource' });
    return;
  }
  if (body.customSlidesApiUrl !== undefined) {
    if (typeof body.customSlidesApiUrl !== 'string') {
      res.status(400).json({ error: 'customSlidesApiUrl must be a string' });
      return;
    }
    const trimmed = body.customSlidesApiUrl.trim();
    try {
      body.customSlidesApiUrl = trimmed ? validatePublicSlidesApiUrl(trimmed) : '';
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }
  if (body.duaSlideEnabled !== undefined && typeof body.duaSlideEnabled !== 'boolean') {
    res.status(400).json({ error: 'duaSlideEnabled must be a boolean' });
    return;
  }
  if (body.slideSyncMinutes !== undefined) {
    const minutes = Number(body.slideSyncMinutes);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
      res.status(400).json({ error: 'slideSyncMinutes must be a whole number from 0 to 1440' });
      return;
    }
    body.slideSyncMinutes = minutes;
  }
  if (body.iqamahCountdownSeconds !== undefined) {
    const seconds = Number(body.iqamahCountdownSeconds);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 300) {
      res.status(400).json({ error: 'iqamahCountdownSeconds must be from 0 to 300' });
      return;
    }
    body.iqamahCountdownSeconds = Math.round(seconds);
  }
  if (
    body.postPrayerAdhkarEnabled !== undefined &&
    typeof body.postPrayerAdhkarEnabled !== 'boolean'
  ) {
    res.status(400).json({ error: 'postPrayerAdhkarEnabled must be a boolean' });
    return;
  }
  if (body.postPrayerAdhkarMinutes !== undefined) {
    const minutes = Number(body.postPrayerAdhkarMinutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 30) {
      res.status(400).json({ error: 'postPrayerAdhkarMinutes must be from 1 to 30' });
      return;
    }
    body.postPrayerAdhkarMinutes = Math.round(minutes);
  }
  if (body.postPrayerAdhkarTitle !== undefined) {
    if (typeof body.postPrayerAdhkarTitle !== 'string') {
      res.status(400).json({ error: 'postPrayerAdhkarTitle must be a string' });
      return;
    }
    body.postPrayerAdhkarTitle = body.postPrayerAdhkarTitle.trim().slice(0, 200);
  }
  if (body.postPrayerAdhkarItems !== undefined) {
    try {
      body.postPrayerAdhkarItems = sanitizeAdhkarItems(body.postPrayerAdhkarItems);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }
  if (body.duaCacheDays !== undefined) {
    const days = Number(body.duaCacheDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      res.status(400).json({ error: 'duaCacheDays must be an integer from 1 to 365' });
      return;
    }
    body.duaCacheDays = days;
  }
  if (
    body.liveScheduleEnabled !== undefined &&
    typeof body.liveScheduleEnabled !== 'boolean'
  ) {
    res.status(400).json({ error: 'liveScheduleEnabled must be a boolean' });
    return;
  }
  if (body.liveSchedule !== undefined) {
    try {
      body.liveSchedule = sanitizeLiveSchedule(body.liveSchedule);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }
  const ranges: [keyof SettingsShape, number, number][] = [
    ['smartSwitchSoundSeconds', 5, 1800],
    ['smartSwitchSilenceSeconds', 10, 3600],
    ['smartSwitchThresholdDb', -90, 0],
  ];
  for (const [key, min, max] of ranges) {
    if (body[key] === undefined) continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < min || n > max) {
      res.status(400).json({ error: `${key} must be from ${min} to ${max}` });
      return;
    }
    (body as Record<string, unknown>)[key] = Math.round(n);
  }
  if (body.smartSwitchEnabled !== undefined && typeof body.smartSwitchEnabled !== 'boolean') {
    res.status(400).json({ error: 'smartSwitchEnabled must be a boolean' });
    return;
  }
  // Streaming is started and stopped with its own endpoints, not saved settings;
  // the logo with its upload endpoint.
  delete (body as Record<string, unknown>).streamOn;
  delete (body as Record<string, unknown>).streamLogoFile;
  delete (body as Record<string, unknown>).streamLogoVersion;
  for (const key of ['streamTitlePlace', 'streamLogoPlace', 'streamQrPlace'] as const) {
    if (body[key] === undefined) continue;
    const place = sanitizePlace(body[key]);
    if (!place) {
      res.status(400).json({ error: `${key} must be { x, y, scale }` });
      return;
    }
    body[key] = place;
  }
  if (body.streamQrUrl !== undefined) {
    const v = String(body.streamQrUrl).trim();
    if (/\s/.test(v) || v.length > 500) {
      res.status(400).json({ error: 'The QR code link must be a single address without spaces (up to 500 characters)' });
      return;
    }
    body.streamQrUrl = v;
  }
  if (body.streamQrText !== undefined) {
    const v = String(body.streamQrText).replace(/\s+/g, ' ').trim();
    if (v.length > 60) {
      res.status(400).json({ error: 'The text under the QR code can have up to 60 characters' });
      return;
    }
    body.streamQrText = v;
  }
  for (const key of [
    'streamScheduleEnabled',
    'streamOverlayTitle',
    'streamOverlayLogo',
    'streamQrEnabled',
  ] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') {
      res.status(400).json({ error: `${key} must be a boolean` });
      return;
    }
  }
  for (const [key, max] of [
    ['streamTitle', STREAM_TITLE_MAX],
    ['streamSubtitle', STREAM_SUBTITLE_MAX],
  ] as const) {
    if (body[key] === undefined) continue;
    const v = String(body[key]).replace(/\s+/g, ' ').trim();
    if (v.length > max) {
      res.status(400).json({ error: `${key} must be at most ${max} characters` });
      return;
    }
    body[key] = v;
  }
  if (body.streamTitle !== undefined && !body.streamTitle) {
    res.status(400).json({ error: 'The stream needs a title' });
    return;
  }
  if (body.streamSchedule !== undefined) {
    try {
      body.streamSchedule = sanitizeStreamSchedule(body.streamSchedule);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }
  if (body.streamOverlayColor !== undefined && !/^#[0-9a-f]{6}$/i.test(String(body.streamOverlayColor))) {
    res.status(400).json({ error: 'streamOverlayColor must be a #rrggbb colour' });
    return;
  }
  if (body.streamOverlayStyle !== undefined && !['classic', 'rounded'].includes(body.streamOverlayStyle)) {
    res.status(400).json({ error: 'streamOverlayStyle must be classic or rounded' });
    return;
  }
  if (
    body.streamYoutubePrivacy !== undefined &&
    !['public', 'unlisted', 'private'].includes(body.streamYoutubePrivacy)
  ) {
    res.status(400).json({ error: 'streamYoutubePrivacy must be public, unlisted or private' });
    return;
  }
  for (const key of ['youtubeClientId', 'youtubeClientSecret', 'facebookAppId', 'facebookAppSecret'] as const) {
    if (body[key] === undefined) continue;
    const v = String(body[key]).trim();
    if (/\s/.test(v) || v.length > 300) {
      res.status(400).json({ error: `${key} must be a single value without spaces` });
      return;
    }
    body[key] = v;
  }
  if (body.streamRelayQuality !== undefined && !['720p', '1080p'].includes(body.streamRelayQuality)) {
    res.status(400).json({ error: 'Select 720p or 1080p for the relay.' });
    return;
  }
  if (body.streamMode !== undefined) {
    if (body.streamMode !== 'direct' && body.streamMode !== 'relay') {
      res.status(400).json({ error: 'streamMode must be direct or relay' });
      return;
    }
    if (body.streamMode !== getSettings().streamMode && (streamer.isOn() || relayDraining() || relayTestActive())) {
      res.status(409).json({ error: 'Wait for streaming or the upload test to finish before changing the upload route.' });
      return;
    }
    if (body.streamMode === 'relay' && !currentRelay()) {
      res.status(400).json({ error: 'Set up the relay under Upload route first.' });
      return;
    }
  }
  if (body.streamQuality !== undefined && !['720p', '1080p'].includes(body.streamQuality)) {
    res.status(400).json({ error: 'streamQuality must be 720p or 1080p' });
    return;
  }
  if (body.streamUploadMbps !== undefined && (!Number.isFinite(body.streamUploadMbps) || body.streamUploadMbps < 0)) {
    res.status(400).json({ error: 'Enter a non-negative upload speed in Mbps.' });
    return;
  }
  for (const key of ['streamYoutubeEnabled', 'streamFacebookEnabled'] as const) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') {
      res.status(400).json({ error: `${key} must be a boolean` });
      return;
    }
  }
  for (const key of ['streamYoutubeUrl', 'streamFacebookUrl'] as const) {
    if (body[key] === undefined) continue;
    const v = String(body[key]).trim();
    if (!/^rtmps?:\/\/[^\s]+$/i.test(v) || v.length > 300) {
      res.status(400).json({ error: `${key} must be an rtmp:// or rtmps:// address` });
      return;
    }
    body[key] = v;
  }
  for (const key of ['streamYoutubeKey', 'streamFacebookKey'] as const) {
    if (body[key] === undefined) continue;
    const v = String(body[key]).trim();
    if (/\s/.test(v) || v.length > 500) {
      res.status(400).json({ error: `${key} must be a single stream key without spaces` });
      return;
    }
    body[key] = v;
  }
  const choices = {
    presentationMain: ['slides', 'camera'], presentationLayout: ['inset', 'split', 'full'],
    presentationOnline: ['camera', 'slides', 'monitor'],
    presentationCorner: ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
  };
  for (const field of Object.keys(choices) as (keyof typeof choices)[]) {
    if (body[field] !== undefined && !choices[field].includes(body[field]!)) {
      res.status(400).json({ error: 'Choose a valid presentation setting.' });
      return;
    }
  }
  for (const field of ['presentationEnabled', 'presentationShowPrayerTimes'] as const) {
    if (body[field] !== undefined && typeof body[field] !== 'boolean') {
      res.status(400).json({ error: 'Choose on or off for presentation settings.' });
      return;
    }
  }
  if (body.presentationInset !== undefined && !validInset(body.presentationInset)) {
    return void res.status(400).json({ error: 'Invalid inset position.' });
  }
  if (body.presentationScale !== undefined && (!Number.isInteger(body.presentationScale) ||
      body.presentationScale < 15 || body.presentationScale > 45)) {
    res.status(400).json({ error: 'Choose a presentation inset size from 15% to 45%.' });
    return;
  }
  if (body.websiteStreamUrl !== undefined) {
    const v = String(body.websiteStreamUrl).trim();
    let ok = false;
    try {
      ok = ['https:', 'http:'].includes(new URL(v).protocol);
    } catch {}
    if (!ok || /\s/.test(v) || v.length > 300) {
      res.status(400).json({ error: 'The website address must start with https://' });
      return;
    }
    body.websiteStreamUrl = v;
  }
  if (body.websiteStreamKey !== undefined) {
    const v = String(body.websiteStreamKey).trim();
    if (v && (!v.startsWith('micscreen_') || /\s/.test(v) || v.length > 300)) {
      res.status(400).json({
        error:
          'The key from the website starts with micscreen_. Copy it again from the website: Admin → Settings → Muse → Screen computer.',
      });
      return;
    }
    body.websiteStreamKey = v;
  }
  if (body.websiteStreamEnabled !== undefined && typeof body.websiteStreamEnabled !== 'boolean') {
    res.status(400).json({ error: 'websiteStreamEnabled must be a boolean' });
    return;
  }
  const before = getSettings();
  const websiteConnectionChanged =
    (body.websiteStreamUrl !== undefined && body.websiteStreamUrl !== before.websiteStreamUrl) ||
    (body.websiteStreamKey !== undefined && body.websiteStreamKey !== before.websiteStreamKey);
  const websiteChanged =
    websiteConnectionChanged ||
    (body.websiteStreamEnabled !== undefined && body.websiteStreamEnabled !== before.websiteStreamEnabled);
  // Setting liveMode here counts as a button press; only the automations mark it otherwise.
  delete (body as Record<string, unknown>).liveModeChangedAt;
  if (body.liveMode !== undefined) body.liveModeSource = 'manual';
  else delete (body as Record<string, unknown>).liveModeSource;
  const next = saveSettings(body);
  scheduleDailySync(); // re-registers the timers if dailySyncTime or slideSyncMinutes changed
  if (
    body.liveSchedule !== undefined ||
    body.liveScheduleEnabled !== undefined ||
    body.timezone !== undefined
  ) {
    rebaselineLiveSchedule();
    tickLiveSwitch();
  }
  if (
    body.streamSchedule !== undefined ||
    body.streamScheduleEnabled !== undefined ||
    body.timezone !== undefined
  ) {
    rebaselineStreamSchedule();
    tickStreamSchedule();
  }
  if (websiteChanged) websiteSettingsChanged(websiteConnectionChanged);
  if (websiteConnectionChanged || Object.keys(body).some(k => k.startsWith('presentation'))) {
    presentationSettingsChanged(websiteConnectionChanged || before.presentationEnabled !== next.presentationEnabled);
  }
  const { adminPinHash, ...safe } = next;
  res.json(safe);
});

app.post('/api/admin/change-pin', requireAdmin, (req, res) => {
  const { oldPin, newPin } = req.body ?? {};
  if (typeof newPin !== 'string' || newPin.length < 4) {
    res.status(400).json({ error: 'newPin must be at least 4 characters' });
    return;
  }
  if (!changePin(String(oldPin ?? ''), newPin)) {
    res.status(401).json({ error: 'invalid current PIN' });
    return;
  }
  res.json({ ok: true });
});

app.post('/api/admin/test-login', requireAdmin, async (_req, res) => {
  const result = await testLogin();
  res.json(result);
});

app.post('/api/admin/test-custom-slides-api', requireAdmin, async (req, res) => {
  try {
    const url = String(req.body?.url ?? getSettings().customSlidesApiUrl);
    const result = await fetchPublicSlidesFromUrl(url, getSettings().timezone);
    res.json({
      ok: true,
      totalCount: result.totalCount,
      screenCount: result.slides.length,
    });
  } catch (error) {
    res.json({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

app.get('/api/admin/debug/slides-raw', requireAdmin, async (_req, res) => {
  try {
    const raw = await fetchSlidesRaw();
    res.json({ ok: true, raw });
  } catch (e) {
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.get('/api/admin/debug/prayer-raw', requireAdmin, async (_req, res) => {
  try {
    const raw = await fetchPrayerTimesRaw();
    res.json({ ok: true, raw });
  } catch (e) {
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.get('/api/admin/debug/iqama-raw', requireAdmin, async (_req, res) => {
  try {
    const ymd = new Date().toLocaleDateString('en-CA', {
      timeZone: getSettings().timezone,
    });
    const raw = await fetchIqamaTimingsRaw(ymd);
    res.json({ ok: true, date: ymd, raw });
  } catch (e) {
    res.status(500).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

app.get('/api/admin/smart-switch', requireAdmin, (_req, res) => {
  const s = getSettings();
  res.json({
    displays: soundDisplays(),
    liveMode: s.liveMode,
    liveModeSource: s.liveModeSource,
  });
});

app.get('/api/admin/stream', requireAdmin, (_req, res) => {
  if (!streamer.isOn() && getSettings().streamYoutubeEnabled) checkYoutubeAccess();
  res.json(streamOverview());
});

app.get('/api/admin/stream/logs', requireAdmin, async (_req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.attachment(`ManarahScreen-stream-${new Date().toISOString().slice(0, 10)}.log`);
  try {
    await pipeline(streamLogDownload(), res);
  } catch {
    // pipeline closes the response if the browser disconnects or a read fails.
    if (!res.destroyed) res.destroy();
  }
});

// A connection check can take several seconds. A scheduled stream could
// start while it runs, so check the lock again before replacing credentials.
function relaySettingsLocked(res: Response) {
  if (!streamer.isOn() && !relayDraining() && !relayTestActive()) return false;
  res.status(409).json({ error: 'Wait for streaming or the upload test to finish before changing relay settings.' });
  return true;
}

app.put('/api/admin/stream/relay', requireAdmin, async (req, res) => {
  if (relaySettingsLocked(res)) return;
  try {
    const settings = await checkRelaySettings(req.body?.origin, req.body?.key);
    if (relaySettingsLocked(res)) return;
    storeRelay(settings);
    res.json({ ok: true });
  } catch (error) {
    const known = error instanceof RelayError;
    res.status(known ? 400 : 500).json({ error: known ? error.message : 'Could not check and save the relay settings.' });
  }
});

app.delete('/api/admin/stream/relay', requireAdmin, (_req, res) => {
  if (relaySettingsLocked(res)) return;
  if (getSettings().streamMode !== 'direct') {
    res.status(409).json({ error: 'Select Direct before removing the saved relay settings.' });
    return;
  }
  storeRelay(null);
  res.json({ ok: true });
});

app.post('/api/admin/stream/relay/video-test', requireAdmin, (req, res) => {
  try {
    startVideoTest(req.body?.seconds, req.body?.videoKbps, req.body?.lanes, req.body?.height, req.body?.automatic);
    res.status(202).json({ scheduled: true });
  } catch (error) {
    if (!(error instanceof RelayError)) throw error;
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/admin/stream/relay/video-test', requireAdmin, (_req, res) => {
  cancelVideoTest();
  res.json({ ok: true });
});

app.post('/api/admin/stream/check/:platform', requireAdmin, async (req, res) => {
  const { platform } = req.params;
  if (platform !== 'youtube' && platform !== 'facebook' && platform !== 'relay') {
    res.status(400).json({ error: 'Unknown streaming platform.' });
    return;
  }
  const started = Date.now();
  try {
    const tests = { relay: () => testRelayConnection(requireRelay()), youtube: testYoutubeConnection, facebook: testFacebookConnection };
    const message = await tests[platform]();
    streamEvent('account.check', { platform, durationMs: Date.now() - started, ok: true });
    res.json({ message, checkedAt: Date.now() });
  } catch (error) {
    const known = error instanceof YoutubeError || error instanceof FacebookError || error instanceof RelayError;
    streamEvent('account.check', { platform, durationMs: Date.now() - started, ok: false, reason: streamFailure(error) });
    res.status(known ? 400 : 500).json({ error: known ? error.message : 'Could not check the connection. Try again.' });
  }
});

/** The preview's status; asking keeps the display sending pictures. */
app.get('/api/admin/stream/preview', requireAdmin, (_req, res) => {
  if (previewPaused()) return res.json({});
  wantPreview();
  res.json(previewStatus());
});

app.get('/api/admin/stream/preview.jpg', requireAdmin, (req, res) => {
  const after = Number(req.query.after);
  res.set('Cache-Control', 'private, no-store');
  if (previewPaused()) return res.status(204).end();
  const cancel = nextPreview(after, (frame) => {
    if (!frame) return res.status(after ? 204 : 404).end();
    res.set('X-Preview-At', String(frame.at)).type('image/jpeg').end(frame.jpeg);
  });
  if (cancel) res.once('close', cancel);
});

app.post('/api/admin/stream/start', requireAdmin, async (_req, res) => {
  try {
    await goLive('admin');
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    return;
  }
  res.json(streamOverview());
});

// Start / stop / schedule requests from the masjid website: is the check-in working, and what came in.
app.get('/api/admin/website-stream', requireAdmin, (_req, res) => {
  res.json(websiteStreamStatus());
});

app.post('/api/admin/stream/stop-now', requireAdmin, (req, res) => {
  if (req.body?.confirmed !== true || !streamer.finishImmediately(req.body?.drainId)) {
    res.status(409).json({ error: 'That stream is no longer finishing.' });
    return;
  }
  res.json(streamOverview());
});

app.post('/api/admin/stream/stop', requireAdmin, (_req, res) => {
  stopStream('admin');
  res.json(streamOverview());
});

// Title + second line together; while live this also renames the YouTube broadcast.
app.post('/api/admin/stream/title', requireAdmin, async (req, res) => {
  const title = String(req.body?.title ?? '').replace(/\s+/g, ' ').trim();
  const subtitle = String(req.body?.subtitle ?? '').replace(/\s+/g, ' ').trim();
  if (!title || title.length > STREAM_TITLE_MAX || subtitle.length > STREAM_SUBTITLE_MAX) {
    res.status(400).json({
      error: `The title is needed (up to ${STREAM_TITLE_MAX} characters); the second line can have up to ${STREAM_SUBTITLE_MAX}.`,
    });
    return;
  }
  const warning = await setStreamTitle(title, subtitle);
  res.json({ ...streamOverview(), warning });
});

const LOGO_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

app.post('/api/admin/stream/logo', requireAdmin, logoUpload.single('logo'), (req, res) => {
  const file = req.file;
  const ext = file ? LOGO_TYPES[file.mimetype] : undefined;
  if (!file || !ext) {
    res.status(400).json({ error: 'Choose a PNG, JPEG or WebP image (PNG with a transparent background looks best).' });
    return;
  }
  const name = `stream-logo.${ext}`;
  const old = getSettings().streamLogoFile;
  fs.writeFileSync(path.join(DATA_DIR, name), file.buffer);
  if (old && old !== name) fs.rmSync(path.join(DATA_DIR, old), { force: true });
  saveSettings({ streamLogoFile: name, streamLogoVersion: Date.now() });
  res.json({ ok: true });
});

app.delete('/api/admin/stream/logo', requireAdmin, (_req, res) => {
  const old = getSettings().streamLogoFile;
  if (old) fs.rmSync(path.join(DATA_DIR, old), { force: true });
  saveSettings({ streamLogoFile: '', streamLogoVersion: Date.now() });
  res.json({ ok: true });
});

/* ---------- YouTube account ---------- */

// Google sends the browser back here after sign-in. A loopback address is the
// only kind a Desktop-app OAuth client accepts without registering it, so this
// only loads in a browser on the display PC; elsewhere, Admin takes the
// address pasted in (/api/admin/youtube/finish).
const YOUTUBE_REDIRECT = `http://127.0.0.1:${PORT}/api/youtube/callback`;

app.post('/api/admin/youtube/connect', requireAdmin, (_req, res) => {
  try {
    res.json({ url: youtubeAuthUrl(YOUTUBE_REDIRECT), redirect: YOUTUBE_REDIRECT });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

app.get('/api/youtube/callback', async (req, res) => {
  // No admin cookie needed: the one-time `state` was issued to a signed-in admin.
  let heading = 'YouTube connected';
  let detail = 'You can close this tab and go back to Admin → Live Stream.';
  try {
    const r = await youtubeFinishAuth({
      code: typeof req.query.code === 'string' ? req.query.code : undefined,
      state: typeof req.query.state === 'string' ? req.query.state : undefined,
      error: typeof req.query.error === 'string' ? req.query.error : undefined,
    });
    detail = `Connected to the channel “${r.channelTitle}”. ${detail}`;
  } catch (error) {
    heading = 'YouTube was not connected';
    detail = error instanceof Error ? error.message : String(error);
  }
  res.type('html').send(
    `<!doctype html><meta charset="utf-8"><title>${escapeHtml(heading)}</title>` +
      `<body style="font-family:system-ui,sans-serif;background:#0b1120;color:#e2e8f0;display:grid;place-items:center;height:100vh;margin:0">` +
      `<div style="max-width:32rem;text-align:center"><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(detail)}</p></div>`,
  );
});

app.post('/api/admin/youtube/finish', requireAdmin, async (req, res) => {
  let returned: URL;
  try {
    returned = new URL(String(req.body?.url ?? '').trim());
  } catch {
    res.status(400).json({ error: 'Paste the whole address from the tab that failed to load.' });
    return;
  }
  try {
    const r = await youtubeFinishAuth({
      code: returned.searchParams.get('code') ?? undefined,
      state: returned.searchParams.get('state') ?? undefined,
      error: returned.searchParams.get('error') ?? undefined,
    });
    res.json({ ok: true, channelTitle: r.channelTitle });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

app.post('/api/admin/youtube/disconnect', requireAdmin, (_req, res) => {
  youtubeDisconnect();
  res.json({ ok: true });
});

app.post('/api/admin/stream/upload-reset', requireAdmin, (_req, res) => {
  forgetUpload();
  res.json(streamOverview());
});

// Facebook Page: the admin pastes a user token from Meta's Graph API Explorer;
// the server keeps only the Page's own token (server/facebook.ts).
app.post('/api/admin/facebook/connect', requireAdmin, async (req, res) => {
  if (facebookLiveInUse()) {
    res.status(409).json({ error: 'Stop the stream before changing the Facebook connection.' });
    return;
  }
  const token = String(req.body?.token ?? '');
  if (token.length > 2000) {
    res.status(400).json({ error: 'That is too long to be an access token.' });
    return;
  }
  try {
    res.json(await facebookConnectWithToken(token));
  } catch (error) {
    const known = error instanceof FacebookError;
    if (!known) console.error('[facebook] connect failed', error);
    res.status(400).json({ error: known ? error.message : 'Connecting to Facebook failed.' });
  }
});

app.post('/api/admin/facebook/page', requireAdmin, (req, res) => {
  if (facebookLiveInUse()) {
    res.status(409).json({ error: 'Stop the stream before changing the Facebook connection.' });
    return;
  }
  try {
    res.json({ connected: true, ...facebookChoosePage(String(req.body?.pageId ?? '')) });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

app.post('/api/admin/facebook/disconnect', requireAdmin, (_req, res) => {
  if (facebookLiveInUse()) {
    res.status(409).json({ error: 'Stop the stream before disconnecting Facebook.' });
    return;
  }
  facebookDisconnect();
  res.json({ ok: true });
});

app.post('/api/admin/sync', requireAdmin, async (_req, res) => {
  const result = await runSync();
  res.json(result);
});

app.get('/api/admin/sync', requireAdmin, (_req, res) => {
  res.json({ last: getLastSync(), slides: getLastSlideSync() });
});

app.get('/api/admin/slides', requireAdmin, (_req, res) => {
  res.json({ slides: listSlides() });
});

app.put('/api/admin/slides/:id', requireAdmin, (req, res) => {
  const id = String(req.params.id);
  updateSlide(id, req.body ?? {});
  res.json({ ok: true });
});

app.post('/api/admin/slides/reorder', requireAdmin, (req, res) => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids)) {
    res.status(400).json({ error: 'ids must be an array' });
    return;
  }
  reorderSlides(ids.map(String));
  res.json({ ok: true });
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, LOCAL_SLIDES_ROOT),
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}_${safe}`);
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});

app.post('/api/admin/slides/upload', requireAdmin, upload.array('files', 20), (req, res) => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  res.json({ uploaded: files.map((f) => f.filename) });
});

app.delete('/api/admin/slides/local/:name', requireAdmin, (req, res) => {
  const ok = deleteLocalSlide(decodeURIComponent(String(req.params.name)));
  if (!ok) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ ok: true });
});

/* ---------- static web (production) ---------- */

// Try both compiled (dist/server → ../web === dist/web) and source-tree layouts.
// We only attach the static handler when there is a real built bundle, so dev
// mode (running via tsx from source) falls through to Vite on :5173 instead
// of serving raw .tsx files with octet-stream.
const CANDIDATES = [
  path.resolve(__dirname, '../web'),
  path.resolve(__dirname, '../dist/web'),
  path.resolve(process.cwd(), 'dist/web'),
];
const WEB_DIST = CANDIDATES.find(
  (p) => fs.existsSync(path.join(p, 'index.html')) && fs.existsSync(path.join(p, 'assets')),
);

if (WEB_DIST) {
  app.use(express.static(WEB_DIST));
  app.get(/^(?!\/api\/|\/slides-files\/).*/, (_req, res) => {
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
  console.log(`[manarah-screen] serving web bundle from ${WEB_DIST}`);
} else {
  console.log('[manarah-screen] no web bundle found — in dev, open http://localhost:5173/');
}

/* ---------- start ---------- */

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

app.listen(PORT, () => {
  startStreamLog(DATA_DIR);
  console.log(`[manarah-screen] listening on http://localhost:${PORT}`);
  scheduleDailySync();
  startLiveSwitch();
  // Picks a stream back up after a restart, then follows the stream schedule.
  startStreamControl();
  // Then checks the website for start / stop / schedule requests.
  startWebsiteStream({
    visibility: () => presentations?.visibility() ?? null,
    settingsChanged: presentationSettingsChanged,
  });
  // Rebuild only current decks after a restart. Never keep abandoned slides indefinitely.
  void fs.promises.rm(path.join(DATA_DIR, 'presentations'), { recursive: true, force: true })
    .catch(() => console.warn('[presentations] Could not clear old slides.'))
    .then(configurePresentations);
  const settings = getSettings();
  const hasConfiguredSource =
    ((settings.prayerTimesSource === 'masjidal' || settings.slidesSource === 'masjidal') &&
      !!settings.masjidalEmail) ||
    (settings.slidesSource === 'custom-api' && !!settings.customSlidesApiUrl) ||
    settings.duaSlideEnabled;
  if (adminConfigured() && hasConfiguredSource) {
    runSync().catch((e) => console.error('[sync] startup run failed', e));
  }
});
