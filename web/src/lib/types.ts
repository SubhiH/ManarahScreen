import type { DhikrPalette } from './dhikrPalettes';

export type LayoutName = 'sidebar-right' | 'sidebar-bottom' | 'top-bar' | 'flyer-board';
export type ThemeName =
  | 'midnight'
  | 'forest'
  | 'royal'
  | 'navy'
  | 'graphite'
  | 'cream'
  | 'parchment';

export type PublicSettings = {
  masjidId: string;
  prayerTimesSource: 'masjidal' | 'disabled';
  slidesSource: 'masjidal' | 'custom-api' | 'disabled';
  customSlidesApiUrl: string;
  duaSlideEnabled: boolean;
  duaCacheDays: number;
  timezone: string;
  layout: LayoutName;
  theme: ThemeName;
  sidebarPercent: number;
  showSunrise: boolean;
  jumuahCount: 1 | 2 | 3;
  adhanCountdownSeconds: number;
  iqamahCountdownSeconds: number;
  dimMinutes: number;
  dimOpacity: number;
  postPrayerAdhkarEnabled: boolean;
  postPrayerAdhkarMinutes: number;
  /** Empty string = use the built-in title. */
  postPrayerAdhkarTitle: string;
  /** Empty array = use the built-in adhkar. */
  postPrayerAdhkarItems: PostPrayerDhikr[];
  sunriseCounterMinutes: number;
  sunriseCounterLabel: string;
  sunriseCounterPosition: 'slide-area' | 'top-banner' | 'sidebar-inline';
  dailySyncTime: string;
  /** Check for new or changed flyers this often (minutes); 0 = only the daily sync. */
  slideSyncMinutes: number;
  locale: string;
  clockSeconds: boolean;
  fontScalePrayer: number;
  fontScaleClock: number;
  fontScaleJumuah: number;
  fontScaleNextPrayer: number;
  presentationEnabled: boolean;
  presentationShowPrayerTimes: boolean;
  presentationLayout: 'inset' | 'split' | 'full';
  presentationMain: 'slides' | 'camera';
  presentationCorner: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  presentationScale: number;
  presentationInset: { x: number; y: number } | null;
  presentationOnline: 'camera' | 'slides' | 'monitor';
  liveMode: boolean;
  /** Who switched liveMode last: the button, the weekly schedule, or the smart switch. */
  liveModeSource: 'manual' | 'schedule' | 'smart';
  liveModeChangedAt: number;
  liveScheduleEnabled: boolean;
  liveSchedule: LiveSlot[];
  smartSwitchEnabled: boolean;
  smartSwitchSoundSeconds: number;
  smartSwitchSilenceSeconds: number;
  smartSwitchThresholdDb: number;
  masjidalConfigured: boolean;
  liveCameraLabel: string;
};

/** A weekly window when the live feed replaces the slides. Keep in sync with server/db.ts. */
export type LiveSlot = {
  /** ISO weekday: 1 = Monday … 5 = Friday … 7 = Sunday. */
  day: number;
  /** 'HH:mm', masjid time. */
  start: string;
  /** 'HH:mm', masjid time, after start. */
  end: string;
};

export type UnifiedSlide = {
  id: string;
  source: 'masjidal' | 'custom-api' | 'local' | 'dua';
  name: string;
  url: string;
  originalUrl?: string;
  enabled: boolean;
  sortOrder: number;
  duration: number;
  kind: 'image' | 'video' | 'dua';
  dua?: DuaContent;
};

export type PostPrayerDhikr = {
  arabic: string;
  transliteration?: string;
  translation?: string;
  source?: string;
  /** Background/accent set for this dhikr; falls back to the default palette. */
  palette?: DhikrPalette;
};

export type DuaContent = {
  id: string;
  title: string;
  arabic: string;
  transliteration?: string;
  translation: string;
  source?: string;
  category?: string;
  repeat?: number;
};

export type PrayerRow = {
  key: 'fajr' | 'sunrise' | 'dhuhr' | 'asr' | 'maghrib' | 'isha';
  label: string;
  adhan?: string;   // 'HH:mm' local
  iqamah?: string;  // 'HH:mm' local
};

export type TodayPrayerPayload = {
  data: {
    adhan?: Record<string, string>;
    iqamah?: Record<string, string>;
  } & Record<string, unknown>;
  updatedAt: number;
};

/**
 * When the stream goes out by itself: weekly on `day`, or once on `date`.
 * Keep in sync with server/db.ts.
 */
export type StreamSlot = {
  day?: number;
  /** 'yyyy-MM-dd', masjid time. */
  date?: string;
  start: string;
  end: string;
  /** '' = keep the current title. */
  title: string;
  subtitle: string;
};

export type StreamDestinationStatus = {
  id: 'youtube' | 'facebook';
  label: string;
  state: 'preparing' | 'idle' | 'connecting' | 'live' | 'retrying' | 'error';
  message?: string;
  liveSince?: number;
  watchUrl?: string;
  /** While live: seconds of video waiting to upload to it. */
  behind?: number;
  /** Rate accepted by the local pusher, kbit/s. */
  sendKbps?: number; playedSeconds?: number; restarts?: number; skippedFrames?: number;
};

export type VideoReport = {
  rates?: number[];
  height?: number; lanes?: number; parsedFrames?: number; skippedFrames?: number; recoveredChunks?: number;
  underruns?: number; peakLanes?: number; drain?: string;
  testId: string; seconds: number; videoKbps: number; at: number; phase: string; frames: number;
  elapsedMs: number; peakAgeMs: number; encodedBytes: number; receivedBytes: number;
  encodedKbps?: number; receiveKbps?: number; note?: string;
  wireKbps5?: number; wireKbps30?: number; wireBytes?: number; confirmedAvgKbps?: number;
  peakBytes?: number; dropped?: number; abandonedChunks?: number; catchUpMs?: number;
};

/** Keep in sync with StreamOverview in server/stream-control.ts. */
export type StreamStatus = {
  on: boolean;
  logProblem?: string;
  draining: boolean;
  drain?: { id: string; remainingMs: number; pendingBytes: number };
  lastDrain?: { at: number; result: string; interruptions: number };
  relayConfigured: boolean;
  relayOrigin?: string;
  relaySource?: 'admin' | 'environment';
  uploadTests?: {
    video?: VideoReport;
    recent: VideoReport[];
  };
  relay?: {
    lanes?: number; laneLosses?: number; recoveredChunks?: number; abandonedChunks?: number;
    requestedV2?: boolean; problem?: string; fillSeconds?: number; tooSlow?: boolean;
    rttMs?: number; underruns?: number; resent?: number; dropped?: number;
    reserveMs?: number; framesParsed?: number; skippedFrames?: number;
    protocol: number; targetSeconds: number; queueAgeMs: number; resets: number; lostBytes: number;
    lastGap?: { at: number; ageMs: number; pendingBytes: number };
    connected: boolean; behind: number; pendingBytes: number;
    disconnects: number; recentlyDropped: boolean; mediaSeconds: number; receiveKbps?: number;
    wireKbps5?: number; wireKbps30?: number; queueLimitMs?: number; queueLimitBytes?: number;
  };
  nextStart?: { copies: number; height: number; videoKbps: number; totalKbps: number; overBudget: boolean };
  receiving: boolean;
  lastChunkAgo: number | null;
  sourceError?: string;
  silentAudio: boolean;
  sourceFps?: number;
  /** The mic: loudest level in the last second (dBFS) and seconds it has been quiet. */
  sound?: { level: number; quietFor: number };
  encoder: { running: boolean; fps?: number; speed?: string; error?: string };
  /** What goes out to each platform while on; `reduced` = lowered to fit the upload. */
  quality?: { height: number; videoKbps: number; reduced: boolean; changing: boolean; floor: boolean };
  destinations: StreamDestinationStatus[];
  ffmpeg: string;
  title: string;
  subtitle: string;
  displayOpen: boolean;
  otherDisplay?: string;
  youtube: {
    connected: boolean;
    channelTitle?: string;
    checking?: boolean;
    checkError?: string;
    connectedAt?: number;
    problem?: string;
    note?: string;
    /** YouTube's own view of the broadcast, while we're sending to it. */
    health?: {
      broadcast?: string;
      signal?: string;
      issue?: string;
      error?: string;
      checkedAt: number;
      startingSince?: number;
    };
  };
  facebook: {
    /** The masjid's Page is connected (each stream becomes a live video on it). */
    connected: boolean;
    pageName?: string;
    connectedAt?: number;
    problem?: string;
    /** This stream went to a live video made through the connection (not the stream key). */
    viaPage?: boolean;
    note?: string;
    /** Facebook's own view of the live video, while we're sending to it. */
    health?: {
      /** UNPUBLISHED (not out yet), LIVE, LIVE_STOPPED (no video arriving), VOD / PROCESSING (ended)… */
      status?: string;
      post?: 'published' | 'hidden' | 'unconfirmed';
      postError?: string;
      watchUrl?: string;
      error?: string;
      checkedAt: number;
      startingSince?: number;
    };
  };
  /** Whether FFmpeg (the streaming engine) runs on the display PC; null while first checked. */
  engine: { ok: boolean; version?: string; error?: string } | null;
  schedule: {
    current?: { title: string; end: number };
    next?: { title: string; start: number };
    note?: string;
  };
};

/** Start / stop / schedule requests from the masjid website. Keep in sync with server/website-stream.ts. */
export type WebsiteStreamStatus = {
  controlsRevision: number;
  /** A website key is saved (otherwise requests are off). */
  configured: boolean;
  /** Control from the website is switched on (off: still checks in, but refuses requests and skips its slots). */
  enabled: boolean;
  /** When the last check-in got an answer. */
  lastOkAt?: number;
  /** Why the last check-in failed; cleared by the next one that works. */
  error?: string;
  /** The website refused the key (replaced or removed there). */
  keyRejected?: boolean;
  /** The schedule switch is off while the website has slots still to come. */
  scheduleOff: boolean;
  /** Streams scheduled on the website (one-off slots), including today's and yesterday's that ended. */
  slots: (StreamSlot & { id: number | string; requestedBy?: string; ended: boolean })[];
  /** Start / stop requests acted on since the server started, newest first. */
  recent: {
    id: number | string;
    action: string;
    title: string;
    requestedBy?: string;
    at: number;
    status: 'done' | 'failed';
    message?: string;
  }[];
};

/**
 * Where something sits on the stream picture: `x` from 0 (as far left as it
 * goes) to 1 (as far right), `y` from 0 (top) to 1 (bottom); `scale` 1 = normal
 * size. Keep in sync with server/db.ts.
 */
export type OverlayPlace = { x: number; y: number; scale: number };

/** What the display draws over the streamed video (from /api/stream/state). */
export type StreamOverlay = {
  /** '' = no title banner. */
  title: string;
  subtitle: string;
  /** Banner accent, '#rrggbb'. */
  color: string;
  /** classic: dark panel with a colour bar; rounded: a pill filled with the colour. */
  style?: 'classic' | 'rounded';
  /** URL of the logo, or null for none. */
  logo: string | null;
  /** Where the title banner and the logo go (default bottom left and top right). */
  titlePlace?: OverlayPlace;
  logoPlace?: OverlayPlace;
  /** A QR code with a short text under it (default bottom right), or null for none. */
  qr?: { url: string; text: string; place?: OverlayPlace } | null;
};
