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
  locale: string;
  clockSeconds: boolean;
  fontScalePrayer: number;
  fontScaleClock: number;
  fontScaleJumuah: number;
  fontScaleNextPrayer: number;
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
