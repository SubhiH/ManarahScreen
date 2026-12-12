import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';

const DATA_DIR = path.resolve(__dirname, '../data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'app.db'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cache (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS slide_state (
    id         TEXT PRIMARY KEY,
    enabled    INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    duration   INTEGER NOT NULL DEFAULT 10
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
`);

/** Keep in sync with web/src/lib/dhikrPalettes.ts. */
export const DHIKR_PALETTES = [
  'emerald',
  'royal',
  'midnight',
  'maroon',
  'teal',
  'charcoal',
] as const;
export type DhikrPalette = (typeof DHIKR_PALETTES)[number];

export type PostPrayerDhikr = {
  arabic: string;
  transliteration?: string;
  translation?: string;
  source?: string;
  palette?: DhikrPalette;
};

/** One weekly window when the live feed replaces the slides. */
export type LiveSlot = {
  day: number;   // ISO weekday: 1 = Monday … 5 = Friday … 7 = Sunday
  start: string; // 'HH:mm', masjid time
  end: string;   // 'HH:mm', masjid time, after start (no overnight slots)
};

export type SettingsShape = {
  masjidalEmail: string;
  masjidalPassword: string;
  masjidId: string;
  prayerTimesSource: 'masjidal' | 'disabled';
  slidesSource: 'masjidal' | 'custom-api' | 'disabled';
  customSlidesApiUrl: string;
  duaSlideEnabled: boolean;
  duaCacheDays: number;
  timezone: string;
  layout: 'sidebar-right' | 'sidebar-bottom' | 'top-bar' | 'flyer-board';
  theme: 'midnight' | 'forest' | 'royal' | 'navy' | 'graphite' | 'cream' | 'parchment';
  sidebarPercent: number;           // 20..50 for sidebar layouts
  showSunrise: boolean;
  jumuahCount: 1 | 2 | 3;
  adhanCountdownSeconds: number;    // default 60
  iqamahCountdownSeconds: number;   // default 50
  dimMinutes: number;               // default 10
  dimOpacity: number;               // 0..1 (default 0.85)
  postPrayerAdhkarEnabled: boolean; // show adhkar after the dim window ends
  postPrayerAdhkarMinutes: number;  // default 3
  postPrayerAdhkarTitle: string;    // '' = built-in title
  postPrayerAdhkarItems: PostPrayerDhikr[]; // [] = built-in adhkar
  sunriseCounterMinutes: number;    // default 15
  sunriseCounterLabel: string;      // default "Time for Duha"
  sunriseCounterPosition: 'slide-area' | 'top-banner' | 'sidebar-inline';
  dailySyncTime: string;            // 'HH:MM', default '03:00'
  adminPinHash: string;             // scrypt hash; empty = unconfigured
  locale: string;                   // 'en' default; for hijri display
  clockSeconds: boolean;            // show seconds
  // Sidebar-right font scale knobs (1 = baseline; range ~0.6..1.6).
  fontScalePrayer: number;
  fontScaleClock: number;
  fontScaleJumuah: number;
  fontScaleNextPrayer: number;
  liveMode: boolean;                // when true, slide area shows live camera feed
  liveModeSource: 'manual' | 'schedule' | 'smart'; // who set liveMode last
  liveModeChangedAt: number;        // ms epoch of the last actual liveMode change (set by saveSettings)
  liveScheduleEnabled: boolean;     // switch liveMode on/off at the liveSchedule edges
  liveSchedule: LiveSlot[];         // default: the two Jumu'ah slots on Friday
  smartSwitchEnabled: boolean;      // listen to the mic and switch on sound / back on silence
  smartSwitchSoundSeconds: number;  // this long of sound -> live (default 120)
  smartSwitchSilenceSeconds: number; // this long of silence -> slides (default 300)
  smartSwitchThresholdDb: number;   // level (dBFS) that counts as sound (default -50)
};

export const DEFAULT_SETTINGS: SettingsShape = {
  masjidalEmail: '',
  masjidalPassword: '',
  masjidId: '1501',
  prayerTimesSource: 'masjidal',
  slidesSource: 'masjidal',
  customSlidesApiUrl: '',
  duaSlideEnabled: false,
  duaCacheDays: 1,
  timezone: 'America/New_York',
  layout: 'sidebar-right',
  theme: 'midnight',
  sidebarPercent: 30,
  showSunrise: true,
  jumuahCount: 2,
  adhanCountdownSeconds: 60,
  iqamahCountdownSeconds: 50,
  dimMinutes: 10,
  dimOpacity: 0.85,
  postPrayerAdhkarEnabled: false,
  postPrayerAdhkarMinutes: 3,
  postPrayerAdhkarTitle: '',
  postPrayerAdhkarItems: [],
  sunriseCounterMinutes: 15,
  sunriseCounterLabel: 'Time for Duha',
  sunriseCounterPosition: 'slide-area',
  dailySyncTime: '03:00',
  adminPinHash: '',
  locale: 'en',
  clockSeconds: true,
  fontScalePrayer: 1,
  fontScaleClock: 1,
  fontScaleJumuah: 1,
  fontScaleNextPrayer: 1,
  liveMode: false,
  liveModeSource: 'manual',
  liveModeChangedAt: 0,
  liveScheduleEnabled: true,
  liveSchedule: [
    { day: 5, start: '12:15', end: '13:00' },
    { day: 5, start: '13:15', end: '14:00' },
  ],
  smartSwitchEnabled: false,
  smartSwitchSoundSeconds: 120,
  smartSwitchSilenceSeconds: 300,
  smartSwitchThresholdDb: -50,
};

const getStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
const setStmt = db.prepare(
  'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
);

export function getSettings(): SettingsShape {
  const row = getStmt.get('all') as { value: string } | undefined;
  if (!row) return { ...DEFAULT_SETTINGS };
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(row.value) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(patch: Partial<SettingsShape>): SettingsShape {
  const current = getSettings();
  const next = { ...current, ...patch };
  // The smart switch times its rules from the last real switch, whoever made it.
  if (patch.liveMode !== undefined && patch.liveMode !== current.liveMode) {
    next.liveModeChangedAt = Date.now();
  }
  setStmt.run('all', JSON.stringify(next));
  return next;
}

const cacheGet = db.prepare('SELECT value, updated_at FROM cache WHERE key = ?');
const cacheSet = db.prepare(
  'INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
);

export function cacheRead<T>(key: string): { value: T; updatedAt: number } | null {
  const row = cacheGet.get(key) as { value: string; updated_at: number } | undefined;
  if (!row) return null;
  try {
    return { value: JSON.parse(row.value) as T, updatedAt: row.updated_at };
  } catch {
    return null;
  }
}

export function cacheWrite<T>(key: string, value: T) {
  cacheSet.run(key, JSON.stringify(value), Date.now());
}

const slideStateGet = db.prepare('SELECT * FROM slide_state WHERE id = ?');
const slideStateUpsert = db.prepare(
  `INSERT INTO slide_state (id, enabled, sort_order, duration)
   VALUES (?, ?, ?, ?)
   ON CONFLICT(id) DO UPDATE SET
     enabled    = excluded.enabled,
     sort_order = excluded.sort_order,
     duration   = excluded.duration`,
);
const slideStateAll = db.prepare('SELECT * FROM slide_state');

export type SlideState = {
  id: string;
  enabled: number;
  sort_order: number;
  duration: number;
};

export function getSlideState(id: string): SlideState | undefined {
  return slideStateGet.get(id) as SlideState | undefined;
}
export function upsertSlideState(s: SlideState) {
  slideStateUpsert.run(s.id, s.enabled, s.sort_order, s.duration);
}
export function allSlideStates(): SlideState[] {
  return slideStateAll.all() as SlideState[];
}

const sessionInsert = db.prepare('INSERT INTO sessions (id, created_at, expires_at) VALUES (?, ?, ?)');
const sessionGet = db.prepare('SELECT expires_at FROM sessions WHERE id = ?');
const sessionDelete = db.prepare('DELETE FROM sessions WHERE id = ?');
const sessionGC = db.prepare('DELETE FROM sessions WHERE expires_at < ?');

export function createSession(id: string, ttlMs: number) {
  const now = Date.now();
  sessionGC.run(now);
  sessionInsert.run(id, now, now + ttlMs);
}
export function isSessionValid(id: string): boolean {
  const row = sessionGet.get(id) as { expires_at: number } | undefined;
  if (!row) return false;
  if (row.expires_at < Date.now()) {
    sessionDelete.run(id);
    return false;
  }
  return true;
}
export function destroySession(id: string) {
  sessionDelete.run(id);
}

// One-time migration: rename the old default sunrise label to the new "Duha" wording.
// Idempotent — only runs once per install.
(function migrateSunriseLabelToDuha() {
  const KEY = 'migration:rename-ishraq-to-duha';
  const done = getStmt.get(KEY) as { value: string } | undefined;
  if (done) return;
  const cur = getSettings();
  if (cur.sunriseCounterLabel === 'Ishraq in') {
    saveSettings({ sunriseCounterLabel: 'Time for Duha' });
  }
  setStmt.run(KEY, '1');
})();
