import cron, { ScheduledTask } from 'node-cron';
import { cacheWrite, getSettings } from './db';
import { fetchPrayerTimesForToday } from './masjidal';
import { refreshConfiguredSlides, refreshDuaSlide } from './slides';

export type SyncResult = {
  ok: boolean;
  at: number;
  prayerTimes: 'ok' | string;
  slides: 'ok' | string;
  dua: 'disabled' | 'cached' | 'refreshed' | string;
  slideCount?: number;
  slideErrors?: string[];
};

let lastResult: SyncResult | null = null;

export function getLastSync(): SyncResult | null {
  return lastResult;
}

/** The last flyer check, whether from the frequent check or a full sync. */
export type SlideSyncResult = { at: number; ok: boolean; count?: number; error?: string; errors: string[] };
let lastSlideSync: SlideSyncResult | null = null;

export function getLastSlideSync(): SlideSyncResult | null {
  return lastSlideSync;
}

/**
 * Fetches the flyer list and downloads new or changed flyers. A check that's
 * already running (big videos can take a while) is shared, never doubled.
 */
let slidesRunning: Promise<Awaited<ReturnType<typeof refreshConfiguredSlides>>> | null = null;
function refreshSlidesOnce() {
  if (!slidesRunning) {
    const at = Date.now();
    slidesRunning = refreshConfiguredSlides()
      .then((r) => {
        lastSlideSync = { at, ok: r.errors.length === 0, count: r.count, errors: r.errors };
        return r;
      })
      .catch((e: unknown) => {
        lastSlideSync = { at, ok: false, error: e instanceof Error ? e.message : String(e), errors: [] };
        throw e;
      })
      .finally(() => {
        slidesRunning = null;
      });
  }
  return slidesRunning;
}

export async function runSync(): Promise<SyncResult> {
  const at = Date.now();
  const settings = getSettings();
  let prayerOk = true;
  let prayerErr: string | undefined;
  let slideCount: number | undefined;
  let slideErrors: string[] = [];
  let slideOk = true;
  let slideErr: string | undefined;
  let duaOk = true;
  let duaStatus: SyncResult['dua'] = 'disabled';

  if (settings.prayerTimesSource === 'masjidal') {
    try {
      const pt = await fetchPrayerTimesForToday();
      cacheWrite('prayer:today', { data: pt, fetchedAt: at });
    } catch (e) {
      prayerOk = false;
      prayerErr = e instanceof Error ? e.message : String(e);
    }
  }

  try {
    const r = await refreshSlidesOnce();
    slideCount = r.count;
    slideErrors = r.errors;
  } catch (e) {
    slideOk = false;
    slideErr = e instanceof Error ? e.message : String(e);
  }

  try {
    const result = await refreshDuaSlide();
    duaStatus = result.status;
  } catch (e) {
    duaOk = false;
    duaStatus = e instanceof Error ? e.message : String(e);
  }

  const res: SyncResult = {
    ok: prayerOk && slideOk && duaOk,
    at,
    prayerTimes:
      settings.prayerTimesSource === 'disabled'
        ? 'disabled'
        : prayerOk
          ? 'ok'
          : prayerErr ?? 'error',
    slides:
      settings.slidesSource === 'disabled'
        ? 'disabled'
        : slideOk
          ? 'ok'
          : slideErr ?? 'error',
    dua: duaStatus,
    slideCount,
    slideErrors,
  };
  lastResult = res;
  return res;
}

let job: ScheduledTask | null = null;
let jobExpr = '';
let slideTimer: NodeJS.Timeout | null = null;
let slideTimerMinutes = -1;

/** Whether a flyer source is set up enough to check (no point logging the same error every few minutes). */
function slideSourceReady(): boolean {
  const s = getSettings();
  if (s.slidesSource === 'masjidal') return !!s.masjidalEmail && !!s.masjidId;
  if (s.slidesSource === 'custom-api') return !!s.customSlidesApiUrl;
  return false;
}

/** Checks for new or changed flyers every `slideSyncMinutes`, between the daily full syncs. */
function scheduleSlideSync() {
  const minutes = getSettings().slideSyncMinutes;
  if (minutes === slideTimerMinutes) return; // unchanged: keep the timer's rhythm
  slideTimerMinutes = minutes;
  if (slideTimer) clearInterval(slideTimer);
  slideTimer = null;
  if (minutes > 0) {
    slideTimer = setInterval(() => {
      if (!slideSourceReady()) return;
      refreshSlidesOnce().catch((e) => console.error('[sync] flyer check failed', e instanceof Error ? e.message : e));
    }, minutes * 60_000);
    console.log(`[sync] checking for new flyers every ${minutes} min`);
  }
}

export function scheduleDailySync() {
  scheduleSlideSync();
  const { dailySyncTime } = getSettings();
  const [hh, mm] = dailySyncTime.split(':').map((x) => Number(x));
  const expr = `${isNaN(mm) ? 0 : mm} ${isNaN(hh) ? 3 : hh} * * *`;
  if (job && expr === jobExpr) return; // called after every settings save; only re-register on a change
  if (job) {
    job.stop();
    job = null;
  }
  jobExpr = expr;
  job = cron.schedule(expr, () => {
    runSync().catch((e) => console.error('[sync] failed', e));
  });
  console.log(`[sync] scheduled daily at ${dailySyncTime} (cron: ${expr})`);
}
