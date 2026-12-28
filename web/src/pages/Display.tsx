import PresentationStage from '@/components/PresentationStage';
import type { PresentationView } from '@/lib/presentation';
import { useMemo, useRef, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { DateTime } from 'luxon';
import { api } from '@/lib/api';
import { resolveAdhkar, resolveAdhkarTitle } from '@/lib/adhkar';
import { duaPreviewSlides } from '@/lib/duaPreview';
import { useNow } from '@/hooks/useNow';
import { useSoundMeter } from '@/hooks/useSoundMeter';
import { useStreamSender } from '@/hooks/useStreamSender';
import { fmtTimeShort, parseTodayHm } from '@/lib/time';
import {
  findCurrentPrayer,
  findIqamahInRange,
  findNextAction,
  findNextAdhan,
  jumuahFromPayload,
  rowsFromPayload,
} from '@/lib/prayer';
import SidebarRight from '@/layouts/SidebarRight';
import SidebarBottom from '@/layouts/SidebarBottom';
import TopBar from '@/layouts/TopBar';
import FlyerBoard from '@/layouts/FlyerBoard';
import type { DisplayProps } from '@/layouts/types';
import type { PublicSettings } from '@/lib/types';

export default function Display() {
  const [searchParams] = useSearchParams();
  const settingsQ = useQuery({
    queryKey: ['public-settings'],
    queryFn: () => api.publicSettings(),
    // Also how the display learns that the live schedule switched the feed.
    refetchInterval: 10_000,
  });
  const prayerQ = useQuery({
    queryKey: ['prayer-times'],
    queryFn: () => api.prayerTimes().catch(() => null),
    refetchInterval: 5 * 60_000,
  });
  const slidesQ = useQuery({
    queryKey: ['slides'],
    queryFn: () => api.slides(),
    refetchInterval: 60_000,
  });

  const tz = settingsQ.data?.timezone ?? 'America/New_York';
  const now = useNow(tz, 1000);
  // Listens the whole time the smart switch is on, whatever is on screen.
  useSoundMeter(
    !!settingsQ.data?.smartSwitchEnabled,
    settingsQ.data?.smartSwitchThresholdDb ?? -50,
  );
  // The speaker remote works independently of the stream.
  const [presentation, setPresentation] = useState<PresentationView | null>(null);
  const preview = !!searchParams.get('test');
  useEffect(() => {
    if (preview) return;
    const events = new EventSource('/api/presentation/events');
    events.onmessage = e => setPresentation(JSON.parse(e.data));
    return () => events.close();
  }, [preview]);

  const rows = useMemo(
    () => rowsFromPayload(prayerQ.data ?? undefined),
    [prayerQ.data],
  );
  const jumuah = useMemo(
    () => jumuahFromPayload(prayerQ.data ?? undefined),
    [prayerQ.data],
  );

  const currentKey = findCurrentPrayer(rows, tz, now);
  const matching = presentation?.showPrayerTimes && presentation.online === 'monitor';
  const clock = matching ? now.toFormat('h:mm a') : '';
  const date = matching ? now.toFormat('ccc, LLL d, yyyy') : '';
  const broadcast = useMemo(() => {
    const settings = settingsQ.data;
    if (!settings || !presentation || !matching) return presentation;
    return {
      ...presentation,
      prayers: {
        layout: settings.layout, percent: settings.sidebarPercent, clock, date,
        rows: rows.filter(r => settings.layout === 'flyer-board' || settings.showSunrise || r.key !== 'sunrise')
          .map(r => ({ label: r.label, sunrise: r.key === 'sunrise', adhan: fmtTimeShort(r.adhan),
            iqamah: r.key === 'sunrise' ? '' : fmtTimeShort(r.iqamah), current: r.key === currentKey })),
        friday: [jumuah.j1, jumuah.j2, jumuah.j3].slice(0, settings.jumuahCount).map(fmtTimeShort),
      },
    };
  }, [settingsQ.data, presentation, matching, clock, date, rows, currentKey, jumuah]);
  useStreamSender(!!settingsQ.data && !preview, settingsQ.data?.liveCameraLabel ?? '', broadcast);

  // All hooks must run before any early return.
  const testStartRef = useRef<DateTime>(now);

  if (!settingsQ.data) {
    return (
      <div className="flex h-full w-full items-center justify-center text-theme-text-dim">
        Loading…
      </div>
    );
  }

  const s = settingsQ.data;
  const presentationArea = presentation && !preview ? (
    <div className="absolute inset-0 grid place-items-center overflow-hidden bg-black">
      <div style={{ width: 'min(100cqw, 177.77778cqh)' }}>
        <PresentationStage view={presentation} cameraLabel={s.liveCameraLabel} />
      </div>
    </div>
  ) : undefined;
  if (presentationArea && !presentation?.showPrayerTimes) {
    return <div className="fixed inset-0 [container-type:size]">{presentationArea}</div>;
  }

  const nextAdhan = findNextAdhan(rows, tz, now);
  const countdownActive =
    nextAdhan !== null &&
    nextAdhan.at.diff(now).as('seconds') <= s.adhanCountdownSeconds &&
    nextAdhan.at.diff(now).as('seconds') > 0;

  const sunriseAt = parseTodayHm(rows.find((r) => r.key === 'sunrise')?.adhan, tz);
  const sunriseWindowSec = s.sunriseCounterMinutes * 60;
  const sunriseActive =
    !!sunriseAt && now >= sunriseAt && now.diff(sunriseAt).as('seconds') <= sunriseWindowSec;
  const sunriseRemaining = sunriseAt
    ? sunriseWindowSec - Math.floor(now.diff(sunriseAt).as('seconds'))
    : 0;
  const sunriseEndTime = sunriseAt
    ? fmtTimeShort(sunriseAt.plus({ minutes: s.sunriseCounterMinutes }).toFormat('HH:mm'))
    : undefined;

  // Post-Iqama phases run back to back: dim first, then (optionally) adhkar.
  const dimSeconds = Math.max(0, s.dimMinutes) * 60;
  const adhkarSeconds = s.postPrayerAdhkarEnabled
    ? Math.max(0, s.postPrayerAdhkarMinutes) * 60
    : 0;
  const iqamahJust = findIqamahInRange(rows, tz, now, 0, dimSeconds);
  const adhkarIqamah = findIqamahInRange(
    rows,
    tz,
    now,
    dimSeconds,
    dimSeconds + adhkarSeconds,
  );
  const adhkarElapsed = adhkarIqamah
    ? Math.floor(now.diff(adhkarIqamah.at).as('seconds')) - dimSeconds
    : 0;
  const nextAction = findNextAction(rows, tz, now);

  // Iqama countdown — the mirror of the Adhan one, for the final seconds
  // before the rows are straightened.
  const iqamahRemaining =
    nextAction?.kind === 'iqamah' ? Math.floor(nextAction.at.diff(now).as('seconds')) : 0;
  const iqamahCountdownActive =
    nextAction?.kind === 'iqamah' &&
    iqamahRemaining > 0 &&
    iqamahRemaining <= s.iqamahCountdownSeconds;

  // Optional preview mode: /?test=countdown|iqamah|sunrise|dim|adhkar|dua
  const testMode = searchParams.get('test');
  const elapsed = Math.floor(now.diff(testStartRef.current).as('seconds'));
  const test = testMode
    ? applyTestMode(testMode, elapsed, s, s.sunriseCounterMinutes * 60)
    : null;

  const slides = slidesQ.data?.slides ?? [];

  const props: DisplayProps = {
    now,
    settings: s,
    presentationArea,
    rows,
    currentKey,
    nextKey: nextAdhan?.key ?? null,
    jumuah,
    slides: testMode === 'dua' ? duaPreviewSlides(slides) : slides,
    countdown:
      test?.countdown ??
      (iqamahCountdownActive
        ? {
            active: true,
            kind: 'iqamah',
            label: nextAction?.label,
            secondsRemaining: iqamahRemaining,
          }
        : {
            active: countdownActive,
            kind: 'adhan',
            label: nextAdhan?.label,
            secondsRemaining: nextAdhan
              ? Math.floor(nextAdhan.at.diff(now).as('seconds'))
              : 0,
          }),
    sunrise: test?.sunrise ?? {
      active: sunriseActive,
      secondsRemaining: Math.max(0, sunriseRemaining),
      totalSeconds: sunriseWindowSec,
      endTime: sunriseEndTime,
    },
    dim: test?.dim ?? { active: !!iqamahJust },
    postAdhkar: {
      ...(test?.postAdhkar ?? {
        active: !!adhkarIqamah,
        secondsElapsed: Math.max(0, adhkarElapsed),
        totalSeconds: adhkarSeconds,
      }),
      items: resolveAdhkar(s.postPrayerAdhkarItems),
      title: resolveAdhkarTitle(s.postPrayerAdhkarTitle),
    },
    nextAction,
  };

  const child =
    s.layout === 'sidebar-bottom' ? (
      <SidebarBottom {...props} />
    ) : s.layout === 'top-bar' ? (
      <TopBar {...props} />
    ) : s.layout === 'flyer-board' ? (
      <FlyerBoard {...props} />
    ) : (
      <SidebarRight {...props} />
    );

  return (
    <>
      {child}
      {testMode && <TestBanner mode={testMode} elapsed={elapsed} test={test} />}
    </>
  );
}

/* ---------- test mode helpers ---------- */

function applyTestMode(
  mode: string,
  elapsed: number,
  settings: PublicSettings,
  sunriseTotalSec: number,
): {
  countdown?: DisplayProps['countdown'];
  sunrise?: DisplayProps['sunrise'];
  dim?: DisplayProps['dim'];
  postAdhkar?: Omit<DisplayProps['postAdhkar'], 'items' | 'title'>;
} | null {
  if (mode === 'countdown' || mode === 'iqamah') {
    const iqamah = mode === 'iqamah';
    const total = Math.max(
      15,
      iqamah ? settings.iqamahCountdownSeconds : settings.adhanCountdownSeconds,
    );
    const remaining = Math.max(0, total - elapsed);
    return {
      countdown: {
        active: remaining > 0,
        kind: iqamah ? 'iqamah' : 'adhan',
        label: 'Maghrib (test)',
        secondsRemaining: remaining,
      },
    };
  }
  if (mode === 'sunrise') {
    // Cap preview at 60s so you don't wait the full configured window.
    const total = Math.min(60, sunriseTotalSec);
    const remaining = Math.max(0, total - elapsed);
    const endHm = DateTime.now().plus({ seconds: remaining });
    return {
      sunrise: {
        active: remaining > 0,
        secondsRemaining: remaining,
        totalSeconds: total,
        endTime: endHm.toFormat('h:mm a'),
      },
    };
  }
  if (mode === 'dim') {
    // Fixed 30s preview.
    return { dim: { active: elapsed < 30 } };
  }
  if (mode === 'adhkar') {
    // Fixed 90s preview — long enough to cycle through every dhikr once.
    const total = 90;
    return {
      postAdhkar: {
        active: elapsed < total,
        secondsElapsed: elapsed,
        totalSeconds: total,
      },
    };
  }
  return null;
}

function TestBanner({
  mode,
  elapsed,
  test,
}: {
  mode: string;
  elapsed: number;
  test: ReturnType<typeof applyTestMode>;
}) {
  const active =
    mode === 'dua' || // the dua preview simply stays on screen
    ((mode === 'countdown' || mode === 'iqamah') && test?.countdown?.active) ||
    (mode === 'sunrise' && test?.sunrise?.active) ||
    (mode === 'dim' && test?.dim?.active) ||
    (mode === 'adhkar' && test?.postAdhkar?.active);
  return (
    <div className="pointer-events-none absolute left-1/2 top-3 z-[60] -translate-x-1/2 rounded-full border border-theme-accent/50 bg-black/70 px-4 py-1.5 text-xs font-semibold uppercase tracking-widest text-theme-accent">
      Test mode · {mode} · {active ? `${elapsed}s elapsed` : 'ended (reload to replay)'}
    </div>
  );
}
