import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { parseRelayPaste } from '@/lib/relayPaste';
import { cn } from '@/lib/cn';
import { DEFAULT_ADHKAR_TITLE, DEFAULT_POST_PRAYER_ADHKAR } from '@/lib/adhkar';
import {
  DEFAULT_ADHKAR_PALETTE,
  DHIKR_PALETTE_KEYS,
  DHIKR_PALETTES,
} from '@/lib/dhikrPalettes';
import { DateTime } from 'luxon';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Minus, Plus, RotateCcw } from 'lucide-react';
import {
  DEFAULT_PLACES,
  drawStreamOverlay,
  loadOverlayFonts,
  loadOverlayLogo,
  MAX_SCALE,
  MIN_SCALE,
  qrModules,
  qrTarget,
  type OverlayBox,
  type OverlayBoxes,
  type OverlayItem,
  type OverlayLogo,
} from '@/lib/streamOverlay';
import type {
  LiveSlot,
  OverlayPlace,
  PostPrayerDhikr,
  RelayUploadResult,
  StreamDestinationStatus,
  StreamOverlay,
  StreamSlot,
  StreamStatus,
  UnifiedSlide,
  WebsiteStreamStatus,
} from '@/lib/types';

export default function Admin() {
  const statusQ = useQuery({ queryKey: ['admin-status'], queryFn: () => api.adminStatus() });
  const sessionQ = useQuery({
    queryKey: ['admin-session'],
    queryFn: () => api.adminSession().then(() => true).catch(() => false),
    retry: false,
  });

  if (statusQ.isLoading || sessionQ.isLoading) {
    return <FullScreenCenter>Loading…</FullScreenCenter>;
  }

  if (!statusQ.data?.configured) return <SetupPin />;
  if (!sessionQ.data) return <LoginPin />;
  return <AdminPanel />;
}

/* ---------- gates ---------- */

function FullScreenCenter({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full w-full items-center justify-center p-8 text-theme-text">
      {children}
    </div>
  );
}

function PinBox(props: { onSubmit: (pin: string) => void; title: string; cta: string; error?: string }) {
  const [pin, setPin] = useState('');
  return (
    <FullScreenCenter>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          props.onSubmit(pin);
        }}
        className="flex w-[min(380px,92vw)] flex-col gap-4 rounded-2xl border border-theme-border/10 bg-theme-surface/80 p-8 shadow-2xl backdrop-blur"
      >
        <div className="text-xl font-bold text-theme-accent">{props.title}</div>
        <input
          autoFocus
          type="password"
          inputMode="numeric"
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          placeholder="PIN"
          className="rounded-lg border border-theme-border/10 bg-theme-bg px-4 py-3 text-lg tabular-nums text-theme-text focus:border-theme-accent focus:outline-none"
        />
        {props.error && <div className="text-sm text-red-400">{props.error}</div>}
        <button
          type="submit"
          className="rounded-lg bg-theme-accent px-4 py-2 font-semibold text-theme-accent-contrast hover:brightness-110"
        >
          {props.cta}
        </button>
      </form>
    </FullScreenCenter>
  );
}

function SetupPin() {
  const qc = useQueryClient();
  const [err, setErr] = useState<string>();
  const m = useMutation({
    mutationFn: (pin: string) => api.adminSetup(pin),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-status'] });
      qc.invalidateQueries({ queryKey: ['admin-session'] });
    },
    onError: (e: Error) => setErr(e.message),
  });
  return (
    <PinBox
      title="Set an admin PIN"
      cta="Create PIN"
      error={err}
      onSubmit={(pin) => {
        setErr(undefined);
        if (pin.length < 4) {
          setErr('PIN must be at least 4 characters');
          return;
        }
        m.mutate(pin);
      }}
    />
  );
}

function LoginPin() {
  const qc = useQueryClient();
  const [err, setErr] = useState<string>();
  const m = useMutation({
    mutationFn: (pin: string) => api.adminLogin(pin),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-session'] }),
    onError: (e: Error) => setErr(e.message || 'Invalid PIN'),
  });
  return (
    <PinBox
      title="Enter admin PIN"
      cta="Unlock"
      error={err}
      onSubmit={(pin) => {
        setErr(undefined);
        m.mutate(pin);
      }}
    />
  );
}

/* ---------- main panel ---------- */

type Tab = 'sources' | 'layout' | 'prayer' | 'slides' | 'stream' | 'sync' | 'security';
const TABS: { key: Tab; label: string }[] = [
  { key: 'sources', label: 'Data Sources' },
  { key: 'layout', label: 'Layout' },
  { key: 'prayer', label: 'Prayer Display' },
  { key: 'slides', label: 'Slides' },
  { key: 'stream', label: 'Live Stream' },
  { key: 'sync', label: 'Sync' },
  { key: 'security', label: 'Security' },
];

function AdminPanel() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>('sources');
  const settingsQ = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => api.adminGetSettings(),
  });

  const saveM = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api.adminPutSettings(patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-settings'] });
      qc.invalidateQueries({ queryKey: ['public-settings'] });
    },
  });

  const logout = useMutation({
    mutationFn: () => api.adminLogout(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-session'] }),
  });

  if (!settingsQ.data) return <FullScreenCenter>Loading…</FullScreenCenter>;
  const s = settingsQ.data;
  const save = (patch: Record<string, unknown>) => saveM.mutate(patch);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <header className="flex items-center justify-between border-b border-theme-border/10 bg-theme-bg px-6 py-3">
        <div className="flex items-center gap-3">
          <span className="text-xl font-bold text-theme-accent">ManarahScreen Admin</span>
          <a href="/" className="text-sm text-theme-text-dim hover:text-theme-text">
            ← Display
          </a>
        </div>
        <button
          onClick={() => logout.mutate()}
          className="rounded-md border border-theme-border/10 px-3 py-1 text-sm text-theme-text-dim hover:bg-theme-border/5"
        >
          Log out
        </button>
      </header>

      <nav className="flex gap-1 border-b border-theme-border/10 bg-theme-surface px-4">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={cn(
              'relative px-4 py-3 text-sm font-medium transition-colors',
              tab === t.key ? 'text-theme-accent' : 'text-theme-text-dim hover:text-theme-text',
            )}
          >
            {t.label}
            {tab === t.key && (
              <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-theme-accent" />
            )}
          </button>
        ))}
      </nav>

      <main className="flex-1 overflow-auto bg-theme-bg p-6">
        {tab === 'sources' && <SourcesTab s={s} save={save} />}
        {tab === 'layout' && <LayoutTab s={s} save={save} />}
        {tab === 'prayer' && <PrayerTab s={s} save={save} />}
        {tab === 'slides' && <SlidesTab />}
        {tab === 'stream' && <StreamTab s={s} save={save} />}
        {tab === 'sync' && <SyncTab s={s} save={save} />}
        {tab === 'security' && <SecurityTab />}
      </main>
    </div>
  );
}

/* ---------- helpers ---------- */

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-6 rounded-xl border border-theme-border/10 bg-theme-surface/60 p-5">
      <h2 className="mb-4 text-base font-semibold text-theme-accent">{title}</h2>
      <div className="flex flex-col gap-4">{children}</div>
    </section>
  );
}

/** A card that starts folded, showing a one-line summary (e.g. what's set up) next to its title. */
function CollapsibleCard({
  title,
  summary,
  tone = 'off',
  children,
}: {
  title: string;
  summary?: string;
  tone?: 'ok' | 'bad' | 'off';
  children: React.ReactNode;
}) {
  return (
    <details className="group mb-4 rounded-xl border border-theme-border/10 bg-theme-surface/60">
      <summary className="flex cursor-pointer list-none items-center gap-3 p-5 [&::-webkit-details-marker]:hidden">
        <span className="text-theme-text-dim transition-transform group-open:rotate-90">▸</span>
        <h2 className="text-base font-semibold text-theme-accent">{title}</h2>
        {summary && (
          <span
            className={cn(
              'truncate text-sm',
              tone === 'ok' ? 'text-emerald-400' : tone === 'bad' ? 'text-red-400' : 'text-theme-text-dim',
            )}
          >
            {summary}
          </span>
        )}
      </summary>
      <div className="flex flex-col gap-4 px-5 pb-5">{children}</div>
    </details>
  );
}

function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-theme-text-dim">{label}</span>
      {children}
      {hint && <span className="text-xs text-theme-text-dim/70">{hint}</span>}
    </label>
  );
}

const inputCls =
  'rounded-md border border-theme-border/10 bg-theme-bg px-3 py-2 text-theme-text focus:border-theme-accent focus:outline-none';

type SettingsState = Awaited<ReturnType<typeof api.adminGetSettings>>;
type SaveFn = (patch: Record<string, unknown>) => void;

/* ---------- tabs ---------- */

function SourcesTab({ s, save }: { s: SettingsState; save: SaveFn }) {
  const [email, setEmail] = useState(s.masjidalEmail);
  const [password, setPassword] = useState(s.masjidalPassword);
  const [masjidId, setMasjidId] = useState(s.masjidId);
  const [tz, setTz] = useState(s.timezone);
  const [customApiUrl, setCustomApiUrl] = useState(s.customSlidesApiUrl);
  const [duaCacheDays, setDuaCacheDays] = useState(s.duaCacheDays);
  const [testResult, setTestResult] = useState<string>();
  const [apiTestResult, setApiTestResult] = useState<string>();
  const testM = useMutation({
    mutationFn: () => api.adminTestLogin(),
    onSuccess: (r) => setTestResult(r.ok ? '✓ Login successful' : `✗ ${r.error}`),
  });
  const testApiM = useMutation({
    mutationFn: () => api.adminTestCustomSlidesApi(customApiUrl),
    onSuccess: (r) =>
      setApiTestResult(
        r.ok
          ? `✓ Connected — ${r.screenCount ?? 0} Screen slides (${r.totalCount ?? 0} total)`
          : `✗ ${r.error}`,
      ),
    onError: (error: Error) => setApiTestResult(`✗ ${error.message}`),
  });

  return (
    <>
      <Card title="Active data sources">
        <Field
          label="Prayer times"
          hint="Masjidal prayer times can stay enabled even when slides use the custom API."
        >
          <select
            className={inputCls}
            value={s.prayerTimesSource}
            onChange={(e) => save({ prayerTimesSource: e.target.value })}
          >
            <option value="masjidal">Masjidal</option>
            <option value="disabled">Disabled</option>
          </select>
        </Field>
        <Field
          label="Remote slides"
          hint="Local uploaded slides are always available in addition to this remote source."
        >
          <select
            className={inputCls}
            value={s.slidesSource}
            onChange={(e) => save({ slidesSource: e.target.value })}
          >
            <option value="custom-api">Custom API</option>
            <option value="masjidal">Masjidal</option>
            <option value="disabled">Disabled (local slides only)</option>
          </select>
        </Field>
      </Card>

      <Card title="Dua slide">
        <Field
          label="Show a generated Dua slide"
          hint="Uses a random authentic dua from UmmahAPI and keeps it available offline. Run Sync now after enabling it for the first time."
        >
          <Toggle
            value={s.duaSlideEnabled}
            onChange={(value) => save({ duaSlideEnabled: value })}
          />
        </Field>
        <Field
          label="Refresh interval (days)"
          hint="The current dua remains cached until this many full days have passed."
        >
          <div className="flex flex-wrap items-center gap-3">
            <input
              className={`${inputCls} w-28`}
              type="number"
              min={1}
              max={365}
              step={1}
              value={duaCacheDays}
              onChange={(e) => setDuaCacheDays(Number(e.target.value))}
            />
            <button
              onClick={() =>
                save({ duaCacheDays: Math.max(1, Math.min(365, Math.round(duaCacheDays))) })
              }
              disabled={!Number.isFinite(duaCacheDays)}
              className="rounded-md border border-theme-border/10 px-4 py-2 text-sm font-semibold text-theme-text/90 hover:bg-theme-border/5 disabled:opacity-50"
            >
              Save interval
            </button>
          </div>
        </Field>
        <div className="text-xs text-theme-text-dim/70">
          The generated slide displays Arabic, transliteration, translation, source, and repeat
          count on an emerald-and-gold background, sized to fill the screen. Its display time and
          carousel position can be adjusted in the Slides tab after the first sync.
        </div>
        <PreviewButton
          mode="dua"
          label="Preview dua slide"
          hint="Shows the cached dua, or a sample if none has synced yet."
        />
      </Card>

      <Card title="Custom slides API">
        <Field
          label="Public HTTPS API URL"
          hint="Only enabled slides targeted to Screen and active for today's date are imported."
        >
          <input
            className={inputCls}
            type="url"
            placeholder="https://example.org/api/slides/public"
            value={customApiUrl}
            onChange={(e) => setCustomApiUrl(e.target.value)}
          />
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => save({ customSlidesApiUrl: customApiUrl })}
            className="rounded-md bg-theme-accent px-4 py-2 font-semibold text-theme-accent-contrast hover:brightness-110"
          >
            Save API URL
          </button>
          <button
            onClick={() => {
              setApiTestResult(undefined);
              testApiM.mutate();
            }}
            className="rounded-md border border-theme-border/10 px-4 py-2 text-theme-text/90 hover:bg-theme-border/5 disabled:opacity-50"
            disabled={testApiM.isPending || !customApiUrl.trim()}
          >
            {testApiM.isPending ? 'Testing…' : 'Test API'}
          </button>
          {apiTestResult && (
            <span
              className={cn(
                'text-sm',
                apiTestResult.startsWith('✓') ? 'text-emerald-400' : 'text-red-400',
              )}
            >
              {apiTestResult}
            </span>
          )}
        </div>
      </Card>

      <Card title="Masjidal portal credentials">
        <div className="text-xs text-theme-text-dim/70">
          These credentials are only used for the Masjidal sources selected above.
        </div>
        <Field label="Email">
          <input className={inputCls} value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="Password">
          <input
            className={inputCls}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Field label="Masjid ID" hint="Your masjid's numeric ID in the Masjidal portal.">
          <input
            className={inputCls}
            value={masjidId}
            onChange={(e) => setMasjidId(e.target.value)}
          />
        </Field>
        <Field
          label="Timezone"
          hint="IANA tz, e.g. America/New_York. Also used for custom slide start/end dates."
        >
          <input className={inputCls} value={tz} onChange={(e) => setTz(e.target.value)} />
        </Field>
        <div className="flex items-center gap-3">
          <button
            onClick={() =>
              save({
                masjidalEmail: email,
                masjidalPassword: password,
                masjidId,
                timezone: tz,
              })
            }
            className="rounded-md bg-theme-accent px-4 py-2 font-semibold text-theme-accent-contrast hover:brightness-110"
          >
            Save
          </button>
          <button
            onClick={() => testM.mutate()}
            className="rounded-md border border-theme-border/10 px-4 py-2 text-theme-text/90 hover:bg-theme-border/5"
            disabled={testM.isPending}
          >
            {testM.isPending ? 'Testing…' : 'Test login'}
          </button>
          {testResult && (
            <span
              className={cn(
                'text-sm',
                testResult.startsWith('✓') ? 'text-emerald-400' : 'text-red-400',
              )}
            >
              {testResult}
            </span>
          )}
        </div>
      </Card>
    </>
  );
}

function LayoutTab({ s, save }: { s: SettingsState; save: SaveFn }) {
  return (
    <>
      <Card title="Display layout">
        <Field label="Layout style">
          <div className="flex flex-wrap gap-2">
            {(['sidebar-right', 'sidebar-bottom', 'top-bar', 'flyer-board'] as const).map(
              (k) => (
                <button
                  key={k}
                  onClick={() => save({ layout: k })}
                  className={cn(
                    'rounded-md border px-4 py-2 text-sm',
                    s.layout === k
                      ? 'border-theme-accent bg-theme-accent/10 text-theme-accent'
                      : 'border-theme-border/10 text-theme-text/90 hover:bg-theme-border/5',
                  )}
                >
                  {k === 'sidebar-right' && 'Sidebar (right)'}
                  {k === 'sidebar-bottom' && 'Sidebar (bottom)'}
                  {k === 'top-bar' && 'Top bar'}
                  {k === 'flyer-board' && 'Flyer board (1920×1080)'}
                </button>
              ),
            )}
          </div>
        </Field>
        <Field
          label={`Sidebar size: ${s.sidebarPercent}%`}
          hint="Applies to sidebar layouts (right / bottom)."
        >
          <input
            type="range"
            min={18}
            max={45}
            value={s.sidebarPercent}
            onChange={(e) => save({ sidebarPercent: Number(e.target.value) })}
          />
        </Field>
        <Field label="Clock shows seconds">
          <Toggle
            value={s.clockSeconds}
            onChange={(v) => save({ clockSeconds: v })}
          />
        </Field>
        <Field label="Color theme" hint="Applies to the whole app (display + admin).">
          <div className="flex flex-wrap gap-2">
            {(
              [
                { k: 'midnight', label: 'Midnight Gold', sub: 'dark' },
                { k: 'forest', label: 'Forest Emerald', sub: 'dark' },
                { k: 'royal', label: 'Royal Plum', sub: 'dark' },
                { k: 'navy', label: 'Deep Navy', sub: 'dark' },
                { k: 'graphite', label: 'Graphite', sub: 'dark' },
                { k: 'cream', label: 'Masjid Cream', sub: 'bright' },
                { k: 'parchment', label: 'Parchment Rose', sub: 'bright' },
              ] as const
            ).map((t) => (
              <button
                key={t.k}
                onClick={() => save({ theme: t.k })}
                className={cn(
                  'flex flex-col items-start gap-0.5 rounded-md border px-4 py-2 text-sm transition-colors',
                  s.theme === t.k
                    ? 'border-theme-accent bg-theme-accent/10 text-theme-accent'
                    : 'border-theme-border/10 text-theme-text/90 hover:bg-theme-border/5',
                )}
              >
                <span className="font-semibold">{t.label}</span>
                <span className="text-xs opacity-60">{t.sub}</span>
              </button>
            ))}
          </div>
        </Field>
      </Card>
      <LiveScheduleCard s={s} save={save} />
      <SmartSwitchCard s={s} save={save} />
    </>
  );
}

/** Index + 1 is the ISO weekday the server stores. */
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function slotProblem(slot: LiveSlot): string | null {
  if (!slot.start || !slot.end) return 'Set both times';
  if (slot.end <= slot.start) return 'End must be after start';
  return null;
}

function LiveScheduleCard({ s, save }: { s: SettingsState; save: SaveFn }) {
  const [slots, setSlots] = useState<LiveSlot[]>(s.liveSchedule);
  const [edited, setEdited] = useState(false);
  const editedRef = useRef(false);

  // Adopt server values unless the admin has edits in flight.
  useEffect(() => {
    if (editedRef.current) return;
    setSlots(s.liveSchedule);
  }, [s.liveSchedule]);

  const markEdited = () => {
    editedRef.current = true;
    setEdited(true);
  };
  const update = (index: number, patch: Partial<LiveSlot>) => {
    markEdited();
    setSlots((prev) => prev.map((slot, i) => (i === index ? { ...slot, ...patch } : slot)));
  };
  const hasProblem = slots.some((slot) => slotProblem(slot) !== null);
  const commit = () => {
    if (hasProblem) return;
    editedRef.current = false;
    setEdited(false);
    save({ liveSchedule: slots });
  };
  const layoutShowsLive = s.layout === 'sidebar-right' || s.layout === 'flyer-board';

  return (
    <Card title="Live feed schedule">
      <Field
        label="Switch to the live feed automatically"
        hint="At the start of each slot the display switches to the live feed, and back to the slides when the slot ends. If the camera has no picture, the slides stay up until it does. The Live button on the display still works in between."
      >
        <Toggle
          value={s.liveScheduleEnabled}
          onChange={(v) => save({ liveScheduleEnabled: v })}
        />
      </Field>
      {!layoutShowsLive && (
        <div className="text-xs text-theme-text-dim">
          The live feed only shows on the Sidebar (right) and Flyer board layouts.
        </div>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium text-theme-text-dim">
            Weekly slots · {s.timezone} time
          </span>
          {edited && <span className="text-xs font-semibold text-theme-accent">Unsaved changes</span>}
        </div>
        {slots.length === 0 && (
          <div className="text-sm text-theme-text-dim/70">No slots — the feed never turns on by itself.</div>
        )}
        {slots.map((slot, i) => {
          const problem = slotProblem(slot);
          return (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <select
                className={inputCls}
                value={slot.day}
                onChange={(e) => update(i, { day: Number(e.target.value) })}
                aria-label={`Slot ${i + 1} day`}
              >
                {WEEKDAYS.map((name, d) => (
                  <option key={name} value={d + 1}>
                    {name}
                  </option>
                ))}
              </select>
              <input
                type="time"
                className={inputCls}
                value={slot.start}
                onChange={(e) => update(i, { start: e.target.value })}
                aria-label={`Slot ${i + 1} start`}
              />
              <span className="text-sm text-theme-text-dim">to</span>
              <input
                type="time"
                className={inputCls}
                value={slot.end}
                onChange={(e) => update(i, { end: e.target.value })}
                aria-label={`Slot ${i + 1} end`}
              />
              <IconBtn
                label="Remove slot"
                onClick={() => {
                  markEdited();
                  setSlots((prev) => prev.filter((_, j) => j !== i));
                }}
              >
                ✕
              </IconBtn>
              {problem && <span className="text-xs text-red-400">{problem}</span>}
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => {
            markEdited();
            setSlots((prev) => [
              ...prev,
              { day: prev[prev.length - 1]?.day ?? 5, start: '', end: '' },
            ]);
          }}
          className="rounded-md border border-theme-border/10 px-4 py-2 text-sm font-semibold text-theme-text/90 hover:bg-theme-border/5"
        >
          + Add slot
        </button>
        <button
          type="button"
          onClick={commit}
          disabled={!edited || hasProblem}
          className="rounded-md bg-theme-accent px-4 py-2 text-sm font-semibold text-theme-accent-contrast hover:brightness-110 disabled:opacity-40"
        >
          Save schedule
        </button>
      </div>
    </Card>
  );
}

/* ---------- live stream ---------- */

const DEST_STATE_TEXT: Record<StreamDestinationStatus['state'], string> = {
  preparing: 'Preparing…',
  idle: 'Waiting',
  connecting: 'Connecting…',
  live: 'Live',
  retrying: 'Reconnecting…',
  error: 'Not streaming',
};

const btnPrimary =
  'rounded-md bg-theme-accent px-4 py-2 text-sm font-semibold text-theme-accent-contrast hover:brightness-110 disabled:opacity-40';
const btnSecondary =
  'rounded-md border border-theme-border/10 px-4 py-2 text-sm font-semibold text-theme-text/90 hover:bg-theme-border/5 disabled:opacity-40';

function resultCls(result: string) {
  return cn(
    'text-sm',
    result.startsWith('✓') ? 'text-emerald-400' : result.startsWith('⚠') ? 'text-amber-400' : 'text-red-400',
  );
}

function StreamTab({ s, save }: { s: SettingsState; save: SaveFn }) {
  const statusQ = useQuery({
    queryKey: ['admin-stream'],
    queryFn: () => api.adminStream(),
    refetchInterval: 2_000,
  });
  const st = statusQ.data;
  const enhanced = s.streamMode === 'relay' && s.streamRelayV2;

  return (
    <>
      <StreamStudio s={s} st={st} />
      <div className="mb-5 flex flex-wrap items-center gap-3 text-sm text-theme-text-dim">
        <a className={btnSecondary} href="/api/admin/stream/logs" download>Download streaming logs</a>
        <span>Last 30 days on the display PC · UTC timestamps</span>
        {st?.logProblem && <span role="alert" className="text-amber-400">{st.logProblem}</span>}
      </div>
      <StreamScheduleCard s={s} save={save} />
      <h3 className="mb-3 mt-8 text-sm font-semibold uppercase tracking-wide text-theme-text-dim">Setup</h3>
      <YoutubeCard s={s} save={save} st={st} />
      <FacebookCard s={s} save={save} st={st} />
      <WebsiteRequestsCard s={s} save={save} />
      <StreamRoute s={s} st={st} />

      <CollapsibleCard
        title="Quality"
        summary={enhanced ? '720p · Relay v2' : s.streamUploadMbps ? `${s.streamQuality} · ${s.streamUploadMbps} Mbps upload` : s.streamQuality}
      >
        <Field
          label="Maximum resolution"
          hint={enhanced ? 'Relay v2 keeps 720p and adapts the bitrate. Direct and v1 retain your saved resolution.' :
            'At full quality each upload needs about 3.5 Mbps for 720p or 5 Mbps for 1080p. If video falls behind, quality can drop during the stream.'}
        >
          <div className="flex gap-2">
            {(['720p', '1080p'] as const).map((q) => (
              <button
                key={q}
                type="button"
                disabled={enhanced}
                onClick={() => save({ streamQuality: q })}
                className={cn(
                  'rounded-md border px-4 py-2 text-sm font-semibold',
                  (enhanced ? '720p' : s.streamQuality) === q
                    ? 'border-theme-accent bg-theme-accent/10 text-theme-accent'
                    : 'border-theme-border/10 text-theme-text-dim hover:bg-theme-border/5',
                )}
              >
                {q}
              </button>
            ))}
          </div>
        </Field>
        <UploadSpeed key={s.streamUploadMbps} saved={s.streamUploadMbps} />
        <StartEstimate plan={st?.nextStart} />
        {s.streamMode === 'relay' && st?.uploadTests?.recent?.[0]?.phase === 'fail' && (
          <span className="text-sm text-amber-400">The last video upload test failed. Retest at the planned bitrate before going live.</span>
        )}
      </CollapsibleCard>
    </>
  );
}

const videoTestSelectCls = cn(inputCls,
  'font-semibold disabled:cursor-not-allowed disabled:text-theme-text-dim [&>option]:bg-theme-bg [&>option]:text-theme-text');

function RelayVideoCheck({ tests, locked }: { tests: NonNullable<StreamStatus['uploadTests']>; locked: boolean }) {
  const qc = useQueryClient();
  const [lanes, setLanes] = useState(0);
  const [videoKbps, setRate] = useState(1400);
  const [seconds, setDuration] = useState(180);
  const run = useMutation({
    mutationFn: api.adminVideoTest,
    onSettled: () => qc.invalidateQueries({ queryKey: ['admin-stream'] }),
  });
  const current = tests.video;
  return (
    <section className="flex flex-col gap-2 border-t border-theme-border pt-3 text-sm">
      <strong>720p video upload test</strong>
      <p className="text-theme-text-dim">
        Sends numbered test video with a clock and a test tone to the relay only. No camera or publishing.
        Test v2 with one connection first, then eight at the same bitrate. This choice only affects the test.
        Disconnect remote desktop during the five-second countdown. A real stream cancels the test.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select className={videoTestSelectCls} aria-label="Test upload connections" value={lanes}
          disabled={locked} onChange={e => setLanes(Number(e.target.value))}>
          <option value={0}>v1 · 1 connection</option>
          <option value={1}>v2 · 1 connection</option>
          <option value={8}>v2 · 8 connections</option>
        </select>
        <select className={videoTestSelectCls} aria-label="Test video bitrate" value={videoKbps}
          disabled={locked} onChange={e => setRate(Number(e.target.value))}>
          {[1400, 2000, 3000].map(rate => <option key={rate} value={rate}>{rate} kbps video</option>)}
        </select>
        <select className={videoTestSelectCls} aria-label="Test duration" value={seconds}
          disabled={locked} onChange={e => setDuration(Number(e.target.value))}>
          <option value={180}>3 minutes</option>
          <option value={1800}>30 minutes</option>
        </select>
        {current ? <button type="button" className={btnSecondary} disabled={run.isPending}
          onClick={() => run.mutate(null)}>Cancel video test</button> :
          <button type="button" className={btnSecondary} disabled={locked || run.isPending}
            onClick={() => run.mutate({ seconds, videoKbps, lanes })}>Start video test in 5 seconds</button>}
      </div>
      {run.error && <span role="alert" className="text-red-400">{run.error.message}</span>}
      {current?.phase === 'waiting' && <strong role="status">Disconnect remote desktop now.</strong>}
      {[...(current ? [current] : []), ...(tests.recent ?? [])].map((r, i) => (
        <details key={r.testId} open={i === 0} className="text-theme-text-dim">
          <summary className="cursor-pointer">
            <strong className={r.phase === 'pass' ? 'text-emerald-400' : r.phase === 'fail' ? 'text-red-400' : 'text-amber-400'}>
              {r.phase.toUpperCase()}
            </strong> · {r.lanes ? `v2 × ${r.lanes}` : 'v1'} · {r.videoKbps} kbps · {r.seconds / 60} min · {new Date(r.at).toLocaleString()}
          </summary>
          {r.note && <p>{r.note}</p>}
          {r.parsedFrames !== undefined && (
            <p>Relay parsed {r.parsedFrames.toLocaleString()} frames · {r.skippedFrames ?? '—'} skipped
              {r.lanes ? <> · {r.peakLanes ?? 0} connections at peak · {r.recoveredChunks ?? '—'} pieces recovered · {r.underruns ?? '—'} pauses</> : null}
              {r.drain && <> · stop result {r.drain}</>}</p>
          )}
          <p>{Math.floor(r.elapsedMs / 1000)}s · {r.frames.toLocaleString()} / {(r.seconds * 30).toLocaleString()} source frames
            {r.encodedKbps !== undefined && <> · encoded {fmtMbps(r.encodedKbps)}</>}
            {r.receiveKbps !== undefined && <> · received {fmtMbps(r.receiveKbps)}</>}
            {' '}· oldest pending upload peaked at {(r.peakAgeMs / 1000).toFixed(1)}s</p>
          {r.phase === 'pass' && r.encodedKbps && <p>Allow at least {(Math.ceil(Math.max(r.encodedKbps, (r.videoKbps + 128) * 1.08) / 8) / 100).toFixed(2)} Mbps sustained upload with 20% headroom.</p>}
          <p>{r.receivedBytes.toLocaleString()} / {r.encodedBytes.toLocaleString()} bytes confirmed · Test ID <code className="break-all">{r.testId}</code></p>
        </details>
      ))}
    </section>
  );
}

function UploadTestResult({ label, result }: { label: string; result: RelayUploadResult }) {
  const passed = 'kbps' in result && result.complete && result.kbps >= 3400;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <strong>{label}</strong>
      <span className="text-xs text-theme-text-dim">{new Date(result.at).toLocaleString()}</span>
      {'error' in result ? <span className="text-red-400">{result.error}</span> : (
        <span className={passed ? 'text-emerald-400' : 'text-amber-400'}>
          Relay received {(result.kbps / 1000).toFixed(2)} Mbps over {(result.ms / 1000).toFixed(1)}s.{' '}
          {!result.complete ? 'Test interrupted. Check the connection before going live.'
            : result.kbps < 393 ? 'Below the estimated minimum for 360p. Check for competing uploads and retest before going live.'
            : result.kbps < 3400 ? 'Below the full 720p target of about 3.4 Mbps.'
            : 'Reached the full 720p target in this test.'}
        </span>
      )}
    </div>
  );
}

function StreamRoute({ s, st }: { s: SettingsState; st?: StreamStatus }) {
  const qc = useQueryClient();
  const update = useMutation({
    mutationFn: (patch: { streamMode: SettingsState['streamMode'] } | { streamRelayV2: boolean }) => api.adminPutSettings(patch),
    onSuccess: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['admin-settings'] }),
      qc.invalidateQueries({ queryKey: ['admin-stream'] }),
    ]),
  });
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState('');
  const origin = useRef<HTMLInputElement>(null);
  const key = useRef<HTMLInputElement>(null);
  const probe = useConnectionTest('relay');
  const test = useMutation({
    mutationFn: api.adminTestRelayUpload,
    onSettled: () => qc.invalidateQueries({ queryKey: ['admin-stream'] }),
  });
  const tests = st?.uploadTests;
  const active = tests?.active;
  const locked = !st || st.on || st.draining || update.isPending || saving || probe.isPending || test.isPending || !!active;

  function testUpload(mode: 'instant' | 'delayed') {
    setProblem('');
    setNotice('');
    probe.reset();
    test.mutate(mode);
  }

  function paste(e: React.ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData('text');
    if (!text.includes('STREAM_RELAY_') && !/[\r\n]/.test(text.trim())) return;
    e.preventDefault();
    const pair = parseRelayPaste(text);
    if (!origin.current || !key.current) return;
    origin.current.value = pair?.origin ?? '';
    key.current.value = pair?.key ?? '';
    setProblem(pair ? '' : 'Use Copy both lines on the website, then paste into either field.');
  }

  async function changeRelay(remove = false) {
    if (locked) return;
    if (remove && !window.confirm('Remove the relay settings saved here? Any existing .env settings will apply again.')) return;
    setProblem('');
    setNotice('');
    probe.reset();
    test.reset();
    setSaving(true);
    try {
      if (remove) await api.adminRemoveRelay();
      else await api.adminSaveRelay(origin.current!.value.trim(), key.current!.value.trim());
      if (key.current) key.current.value = '';
      await qc.invalidateQueries({ queryKey: ['admin-stream'] });
      setEditing(false);
      setNotice(remove ? 'Saved relay settings removed.' : s.streamMode === 'direct'
        ? 'Relay checked and saved. Select Relay above to use it.'
        : 'Relay checked and saved. No video was sent.');
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Could not update the relay.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <CollapsibleCard title="Upload route" summary={s.streamMode === 'relay' ? (s.streamRelayV2 ? 'Relay v2 · 8 connections' : 'Relay v1 · one connection') : 'Direct · one upload per platform'}>
      <Field label="Send video from this PC" hint="Applies to manual, website and scheduled streams. Stop streaming before changing routes.">
        <div className="flex gap-2">
          {(['direct', 'relay'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              aria-pressed={mode === s.streamMode}
              disabled={locked || editing || (mode === 'relay' && !st?.relayConfigured)}
              onClick={() => update.mutate({ streamMode: mode })}
              className={mode === s.streamMode ? btnPrimary : btnSecondary}
            >
              {mode === 'direct' ? 'Direct' : 'Relay'}
            </button>
          ))}
        </div>
      </Field>
      <p className="text-sm text-theme-text-dim">
        Direct sends one copy to each platform. Relay sends one copy to MIC for both platforms. If the relay fails, Direct stays off.
      </p>
      {s.streamMode === 'relay' && st?.relayConfigured && (
        <Field label="Relay protocol for broadcasts"
          hint="v2 splits one 720p upload across eight connections and fills a 20-second reserve before forwarding. Older relays use v1 automatically.">
          <div className="flex flex-wrap gap-2">
            {[false, true].map(v2 => (
              <button key={String(v2)} type="button" aria-pressed={!!s.streamRelayV2 === v2}
                className={!!s.streamRelayV2 === v2 ? btnPrimary : btnSecondary}
                disabled={locked || editing} onClick={() => update.mutate({ streamRelayV2: v2 })}>
                {v2 ? 'v2 · 8 connections' : 'v1 · 1 connection'}
              </button>
            ))}
          </div>
        </Field>
      )}
      {st && (editing || !st.relayConfigured ? (
        <form className="flex flex-col gap-3" autoComplete="off" onSubmit={e => { e.preventDefault(); void changeRelay(); }}>
          <p className="text-sm text-theme-text-dim">
            On the MIC website, open <strong>Admin → Settings → Muse → Streaming relay</strong>.
            Choose <strong>Show the relay settings</strong>, then <strong>Copy both lines</strong>.
            Paste into either field below to fill both.
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Relay URL">
              <input ref={origin} className={inputCls} type="url" placeholder="Paste both lines here"
                defaultValue={st.relayOrigin} onPaste={paste} disabled={locked} required maxLength={512} spellCheck={false} />
            </Field>
            <Field label="Relay key">
              <input ref={key} className={inputCls} type="password" autoComplete="new-password" placeholder="Key stays hidden"
                onPaste={paste} disabled={locked} required minLength={32} maxLength={512} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button className={btnPrimary} type="submit" disabled={locked}>{saving ? 'Checking…' : 'Check and save'}</button>
            {st.relayConfigured && <button type="button" className={btnSecondary} disabled={saving}
              onClick={() => { setEditing(false); setProblem(''); }}>Cancel</button>}
            <span className="text-xs text-theme-text-dim">Saves on the display PC after a successful check. No restart needed.</span>
          </div>
        </form>
      ) : (
        <div className="flex flex-col gap-2 text-sm">
          <span className="break-all text-theme-text-dim">{st.relayOrigin} · {st.relaySource === 'admin' ? 'Saved on display PC' : 'From server environment'}</span>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={btnSecondary} disabled={locked}
              onClick={() => { setNotice(''); setProblem(''); probe.mutate(); }}>
              {probe.isPending ? 'Checking…' : 'Check relay'}
            </button>
            <button type="button" className={btnSecondary} disabled={locked} onClick={() => testUpload('instant')}>
              {active === 'instant' || (test.isPending && test.variables === 'instant') ? 'Testing upload…' : 'Test relay upload'}
            </button>
            <button type="button" className={btnSecondary} disabled={locked} onClick={() => testUpload('delayed')}>
              {active === 'delayed' ? 'Testing upload…' : 'Start test in 5 seconds'}
            </button>
            <button type="button" className={btnSecondary} disabled={locked}
              onClick={() => { setEditing(true); setNotice(''); setProblem(''); probe.reset(); }}>Change settings</button>
            {st.relaySource === 'admin' && s.streamMode === 'direct' && (
              <button type="button" className={btnSecondary} disabled={locked} onClick={() => void changeRelay(true)}>Remove settings</button>
            )}
          </div>
          <span className="text-xs text-theme-text-dim">
            These 12-second tests use one v1 connection at up to 4.5 Mbps. Use the 720p test below to compare v2 connections.
            For the delayed test, disconnect remote desktop immediately and return in about 30 seconds. This PC saves both results here.
          </span>
          {test.error && <span role="alert" className="text-red-400">{test.error.message}</span>}
          <div className="flex flex-col gap-1" role="status">
            {active === 'waiting' && <strong className="text-theme-accent">Test scheduled. Disconnect remote desktop now.</strong>}
            {active === 'delayed' && <strong>Delayed upload test running…</strong>}
            {tests?.instant && active !== 'instant' && <UploadTestResult label="Instant" result={tests.instant} />}
            {tests?.delayed && !['waiting', 'delayed'].includes(active ?? '') && <UploadTestResult label="Delayed" result={tests.delayed} />}
          </div>
          {tests && <RelayVideoCheck tests={tests} locked={locked} />}
          {probe.data && <span className="text-emerald-400">{probe.data.message}</span>}
          {probe.error && <span role="alert" className="text-red-400">{probe.error.message}</span>}
        </div>
      ))}
      {notice && <span role="status" className="text-sm text-emerald-400">{notice}</span>}
      {problem && <span role="alert" className="text-sm text-red-400">{problem}</span>}
      {update.error && <span role="alert" className="text-sm text-red-400">{update.error.message}</span>}
    </CollapsibleCard>
  );
}

function UploadSpeed({ saved }: { saved: number }) {
  const [value, setValue] = useState(saved ? String(saved) : '');
  const qc = useQueryClient();
  const update = useMutation({
    mutationFn: () => api.adminPutSettings({ streamUploadMbps: Number(value) }),
    onSuccess: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['admin-settings'] }),
      qc.invalidateQueries({ queryKey: ['admin-stream'] }),
    ]),
  });
  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); update.mutate(); }}>
      <Field
        label="Measured upload speed (Mbps)"
        hint="Use sustained upload speed to the selected service. The next stream budgets 80% across uploads. With no measurement, Relay at 720p starts at 1400 kbps. Other modes start at full quality."
      >
        <input
          className={cn(inputCls, 'max-w-48')}
          type="number"
          inputMode="decimal"
          min="0"
          step="any"
          placeholder="Optional"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </Field>
      <button className={cn(btnPrimary, 'self-start')} type="submit" disabled={update.isPending || Number(value) === saved}>
        Save upload speed
      </button>
      {update.error && <span role="alert" className="text-sm text-red-400">{update.error.message}</span>}
    </form>
  );
}

function StartEstimate({ plan }: { plan: StreamStatus['nextStart'] }) {
  if (!plan?.copies) return null;
  const perCopy = plan.copies === 1 ? 'video' : 'video per platform';
  return (
    <StatusRow
      label="Next stream"
      tone={plan.overBudget ? 'bad' : 'off'}
      text={`${plan.height}p · ${plan.videoKbps} kbps ${perCopy} · about ${fmtMbps(plan.totalKbps)} total upload`}
    >
      {plan.overBudget && <span>Even the lowest setting exceeds the upload budget. Try fewer destinations or a faster connection.</span>}
    </StatusRow>
  );
}

function fmtWhen(ms: number, tz: string, withDay = true) {
  return DateTime.fromMillis(ms, { zone: tz }).toFormat(withDay ? 'ccc d LLL · h:mm a' : 'h:mm a');
}

/** Go live / Stop, what the schedule does next, and whether everything is ready (or, while live, working). */
function GoLivePanel({ s, st }: { s: SettingsState; st?: StreamStatus }) {
  const qc = useQueryClient();
  const [actionError, setActionError] = useState<string>();
  const done = (next: StreamStatus) => qc.setQueryData(['admin-stream'], next);
  const startM = useMutation({
    mutationFn: () => api.adminStreamStart(),
    onMutate: () => setActionError(undefined),
    onSuccess: done,
    onError: (e: Error) => setActionError(e.message),
  });
  const stopM = useMutation({
    mutationFn: (drainId?: string) => drainId ? api.adminFinishImmediately(drainId) : api.adminStreamStop(),
    onMutate: () => setActionError(undefined),
    onSuccess: done,
    onError: (e: Error) => setActionError(e.message),
  });

  const on = st?.on ?? s.streamOn;
  const missingRelay = s.streamMode === 'relay' && !st?.relayConfigured;
  const ready =
    (s.streamYoutubeEnabled && (!!st?.youtube.connected || !!s.streamYoutubeKey)) ||
    (s.streamFacebookEnabled && (!!st?.facebook.connected || !!s.streamFacebookKey));
  const sched = st?.schedule;

  return (
    <div className="flex flex-col gap-3">
      {on ? (
        <button
          type="button"
          onClick={() => stopM.mutate(undefined)}
          disabled={stopM.isPending}
          className="w-full rounded-md bg-red-600 px-5 py-3 text-base font-semibold text-white hover:brightness-110 disabled:opacity-50"
        >
          {stopM.isPending ? 'Stopping…' : '■ Stop stream'}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => startM.mutate()}
          disabled={startM.isPending || !ready || missingRelay || st?.draining}
          className="w-full rounded-md bg-theme-accent px-5 py-3 text-base font-semibold text-theme-accent-contrast hover:brightness-110 disabled:opacity-40"
        >
          {st?.draining ? 'Finishing buffered video…' : startM.isPending ? 'Starting…' : '● Go live'}
        </button>
      )}
      {st?.drain && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>Up to {Math.ceil(st.drain.remainingMs / 1000)}s left to finish · {st.drain.pendingBytes.toLocaleString()} bytes unconfirmed</span>
          <button type="button" className={btnSecondary} disabled={stopM.isPending} onClick={() => {
            if (st.drain && window.confirm('End the broadcast immediately? Viewers may miss buffered video.')) stopM.mutate(st.drain.id);
          }}>Stop immediately</button>
        </div>
      )}
      {!on && !st?.draining && st?.lastDrain && (
        <span role="status" className={st.lastDrain.result === 'drained' && !st.lastDrain.interruptions ? 'text-emerald-400' : 'text-amber-400'}>
          {({
            drained: 'Relay confirmed the final buffer drained.',
            timeout: 'Relay drain timed out. The ending may be missing.',
            missing: 'The relay finished with missing video. Check the streaming log.',
            interrupted: 'Relay disconnected before confirming the ending.',
            immediate: 'Stopped immediately. Buffered video may be missing.',
            empty: 'No video was queued for the relay.',
            encoder_incomplete: 'Encoder did not finish cleanly. Check the ending.',
          } as Record<string, string>)[st.lastDrain.result]}
          {st.lastDrain.interruptions > 0 && ' Earlier interruptions or encoder resets may have caused gaps.'}
        </span>
      )}
      {!on && missingRelay && <span role="alert" className="text-sm text-amber-400">Relay unavailable. Configure it or select Direct under Upload route.</span>}
      {!ready && !on && (
        <span className="text-sm text-theme-text-dim">
          Connect YouTube or the Facebook Page (or add a stream key) under Setup first.
        </span>
      )}
      {actionError && <span className="text-sm text-red-400">{actionError}</span>}

      {s.streamScheduleEnabled && (sched?.current || sched?.next || sched?.note) && (
        <div className="flex flex-col gap-1 text-sm text-theme-text-dim">
          {sched.current && (
            <span>
              Scheduled now{sched.current.title ? `: “${sched.current.title}”` : ''} · stops at{' '}
              {fmtWhen(sched.current.end, s.timezone, false)}
            </span>
          )}
          {sched.next && (
            <span>
              Next: {fmtWhen(sched.next.start, s.timezone)}
              {sched.next.title ? ` · “${sched.next.title}”` : ''}
            </span>
          )}
          {sched.note && <span className="text-red-400">{sched.note}</span>}
        </div>
      )}

      {st && (on ? <LiveChecks st={st} /> : <ReadyChecks s={s} st={st} />)}
    </div>
  );
}

const PRIVACY_TEXT = { public: 'Public', unlisted: 'Unlisted', private: 'Private' } as const;

function useConnectionTest(platform: 'youtube' | 'facebook' | 'relay', connectedAt?: number) {
  const qc = useQueryClient();
  const test = useMutation({
    mutationFn: () => api.adminCheckStreamConnection(platform),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['admin-stream'] });
    },
  });
  // Discard an old result when an admin connects a different account.
  const { reset } = test;
  useEffect(() => reset(), [connectedAt, reset]);
  return test;
}

function connectionResult(test: ReturnType<typeof useConnectionTest>, timezone: string): Check {
  if (test.isPending) return { tone: 'wait', text: 'Checking access…' };
  if (test.error) return { tone: 'bad', text: test.error.message };
  if (test.data) {
    const time = fmtWhen(test.data.checkedAt, timezone);
    return { tone: 'ok', text: `${test.data.message} Checked ${time}.` };
  }
  return { tone: 'off', text: 'Account linked' };
}

/** Before going live: is everything the stream needs in place? (The preview shows the camera and the mic.) */
function ReadyChecks({ s, st }: { s: SettingsState; st: StreamStatus }) {
  const yt = st.youtube;
  const fb = st.facebook;
  const youtubeTest = useConnectionTest('youtube', yt.connectedAt);
  const facebookTest = useConnectionTest('facebook', fb.connectedAt);
  const pending = youtubeTest.isPending || facebookTest.isPending;
  const checkConnections = () => {
    if (yt.connected) youtubeTest.mutate();
    if (fb.connected) facebookTest.mutate();
  };
  const youtube = connectionResult(youtubeTest, s.timezone);
  const facebook = connectionResult(facebookTest, s.timezone);
  return (
    <div className="flex flex-col gap-2 rounded-md border border-theme-border/10 bg-theme-bg/50 p-3 text-sm">
      <StatusRow
        tone={st.displayOpen ? 'ok' : 'bad'}
        label="Display PC"
        text={
          st.displayOpen
            ? 'Display page open'
            : st.otherDisplay
              ? `Open only on another computer (${st.otherDisplay}). Open http://localhost:4000/ on the display PC.`
              : 'Not open. Open http://localhost:4000/ on the display PC.'
        }
      />
      <div aria-live="polite" className="flex flex-col gap-2">
        {yt.connected ? (
          <StatusRow
            label="YouTube"
            tone={yt.checking || yt.checkError ? 'wait' : youtube.tone}
            text={`“${yt.channelTitle ?? 'your channel'}” · ${s.streamYoutubeEnabled ? PRIVACY_TEXT[s.streamYoutubePrivacy] : 'Off'}`}
          >
            <span>{yt.checking ? 'Checking access with Google…' : yt.checkError ?? youtube.text}</span>
          </StatusRow>
        ) : (
          <StatusRow
            label="YouTube"
            tone={!s.streamYoutubeEnabled ? 'off' : s.streamYoutubeKey ? 'wait' : 'bad'}
            text={[
              !s.streamYoutubeEnabled && 'Off',
              yt.problem,
              s.streamYoutubeKey && 'Stream key saved. Verify delivery in YouTube Studio during a stream.',
              s.streamYoutubeEnabled && !yt.problem && !s.streamYoutubeKey && 'Connect a channel under Setup.',
            ].filter(Boolean).join(' ')}
          />
        )}
        {fb.connected ? (
          <StatusRow
            label="Facebook"
            tone={facebook.tone}
            text={`Page “${fb.pageName ?? 'your Page'}”${s.streamFacebookEnabled ? '' : ' · Off'}`}
          >
            <span>{facebook.text}</span>
          </StatusRow>
        ) : (
          <StatusRow
            label="Facebook"
            tone={!s.streamFacebookEnabled ? 'off' : s.streamFacebookKey ? 'wait' : 'bad'}
            text={[
              !s.streamFacebookEnabled && 'Off',
              fb.problem,
              s.streamFacebookKey && 'Stream key saved. Verify delivery and press Go live in Live Producer.',
              s.streamFacebookEnabled && !fb.problem && !s.streamFacebookKey && 'Connect a Page under Setup.',
            ].filter(Boolean).join(' ')}
          />
        )}
      </div>
      <StatusRow label="Upload route" tone="off" text={s.streamMode === 'relay' ? (s.streamRelayV2 ? 'Relay v2 · 8 connections' : 'Relay v1 · one connection') : 'Direct · one upload per platform'} />
      <StartEstimate plan={st.nextStart} />
      {(yt.connected || fb.connected) && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={btnSecondary} disabled={pending} onClick={checkConnections}>
            {pending ? 'Checking…' : 'Check connections'}
          </button>
          <span className="text-xs text-theme-text-dim">Checks linked accounts without going live.</span>
        </div>
      )}
      {(!st.engine || !st.engine.ok) && (
        <StatusRow
          tone={st.engine ? 'bad' : 'wait'}
          label="FFmpeg"
          text={st.engine ? (st.engine.error ?? "FFmpeg can't run on the display PC.") : 'Checking…'}
        />
      )}
    </div>
  );
}

/** While live: is the video coming in, is there sound, and do the platforms have it? */
function LiveChecks({ st }: { st: StreamStatus }) {
  const slowVideo = (st.sourceFps ?? 30) < 20 || parseFloat(st.encoder.speed ?? '') < 0.9;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-theme-border/10 bg-theme-bg/50 p-3 text-sm">
      {!st.receiving && st.encoder.error ? (
        <StatusRow tone="bad" label="Video" text={st.encoder.error} />
      ) : (
        <StatusRow tone={st.receiving && !slowVideo ? 'ok' : 'wait'} label="Video" text={sourceText(st)} />
      )}
      {st.receiving && st.sourceError && <span className="text-xs text-amber-400">{st.sourceError}</span>}
      {st.receiving && <SoundCheck st={st} />}
      {st.relay && <RelayCheck st={st} />}
      {st.receiving && <UploadCheck st={st} />}
      {st.destinations.map((d) => {
        const c = lagging(destinationCheck(d, st), d);
        // With a stream key, someone has to publish it in Live Producer.
        const pageLink = d.id === 'facebook' ? st.facebook.health?.watchUrl : undefined;
        const producer = d.id === 'facebook' && d.state === 'live' && !st.facebook.viaPage;
        return (
          <StatusRow
            key={d.id}
            tone={c.tone}
            label={d.label}
            text={st.relay ? c.text +
              (d.sendKbps !== undefined ? ' · relay output ' + fmtMbps(d.sendKbps) : '') +
              (d.playedSeconds !== undefined ? ` · ${Math.floor(d.playedSeconds)}s forwarded` : '') +
              (d.skippedFrames ? ` · ${d.skippedFrames} frames skipped` : '') : c.text}
            link={producer ? 'https://www.facebook.com/live/producer' : pageLink ?? d.watchUrl}
            linkText={producer ? 'Open Live Producer ↗' : pageLink ? 'Open on Facebook ↗' : undefined}
          />
        );
      })}
      {st.youtube.note && <span className="text-xs text-amber-400">{st.youtube.note}</span>}
      {st.facebook.note && <span className="text-xs text-amber-400">{st.facebook.note}</span>}
    </div>
  );
}

function LevelBar({ level, quiet }: { level: number; quiet: boolean }) {
  return (
    <span className="mt-1 flex items-center gap-2">
      <span className="relative h-1.5 w-40 overflow-hidden rounded-full bg-theme-border/10">
        <span
          className={cn(
            'absolute inset-y-0 left-0 rounded-full transition-[width] duration-300',
            quiet ? 'bg-theme-text-dim/40' : 'bg-emerald-400',
          )}
          style={{ width: `${Math.max(0, Math.min(100, ((level - METER_FLOOR_DB) / -METER_FLOOR_DB) * 100))}%` }}
        />
      </span>
      <span className="tabular-nums text-xs text-theme-text-dim">{level} dB</span>
    </span>
  );
}

/** Quiet for longer than this turns the Sound check amber. */
const QUIET_WARN_SECONDS = 20;

function SoundCheck({ st }: { st: StreamStatus }) {
  if (st.silentAudio) {
    return <StatusRow tone="bad" label="Sound" text="No microphone: viewers hear silence." />;
  }
  const snd = st.sound;
  if (!snd) return <StatusRow tone="ok" label="Sound" text="Sending the mic (this Chrome doesn't report its level)." />;
  const quiet = snd.quietFor >= QUIET_WARN_SECONDS;
  return (
    <StatusRow
      tone={quiet ? 'wait' : 'ok'}
      label="Sound"
      text={
        quiet
          ? `Quiet for ${fmtDuration(snd.quietFor)}. Fine between talks; if someone is speaking, check the mic and the mixer.`
          : snd.quietFor >= 3
            ? `Coming in · quiet for ${fmtDuration(snd.quietFor)}`
            : 'Coming in'
      }
    >
      <LevelBar level={snd.level} quiet={quiet} />
    </StatusRow>
  );
}

/** Warn while the upload still has time to recover. */
const BEHIND_WARN_SECONDS = 4;

function fmtMbps(kbps: number): string {
  return `${(kbps / 1000).toFixed(1)} Mbit/s`;
}

function RelayCheck({ st }: { st: StreamStatus }) {
  const r = st.relay!;
  const live = st.destinations.some(d => d.state === 'live');
  const unstable = r.recentlyDropped && r.disconnects >= 2 && !live;
  const filling = r.protocol === 2 && r.fillSeconds === undefined && !live;
  const stalled = !live && !filling && r.mediaSeconds >= (r.fillSeconds ?? 0) + 25;
  const rate = r.receiveKbps !== undefined ? ` · receiving ${fmtMbps(r.receiveKbps)}` : '';
  const drops = r.disconnects ? ` · ${r.disconnects} disconnect${r.disconnects === 1 ? '' : 's'}` : '';
  const text = r.problem ?? (!r.connected ? 'Connecting to the relay…'
    : filling ? 'Building the video reserve before going live'
    : unstable ? 'Repeated disconnects. Neither platform is receiving a confirmed stream.'
    : stalled ? 'Connected, still waiting for platform output.'
    : live ? 'Forwarding video'
    : r.mediaSeconds ? 'Waiting for platform output' : 'Connected · waiting for video');
  return (
    <StatusRow label="Relay" tone={r.problem || unstable || stalled ? 'bad' : live && r.connected ? 'ok' : 'wait'} text={text + rate + drops}>
      <span>Relay v{r.protocol} · {r.targetSeconds}s target · oldest unconfirmed upload {(r.queueAgeMs / 1000).toFixed(1)}s.
        {' '}{r.reserveMs === undefined ? 'Reserve unavailable' : `Measured reserve ${(r.reserveMs / 1000).toFixed(1)}s`}.
        Viewer delay unmeasured.</span>
      {r.protocol === 1 && r.requestedV2 && r.connected && <span>Using v1 because the relay did not advertise v2.</span>}
      {r.protocol === 2 && <span>{r.lanes} of 8 video connections · {r.resent} pieces resent · {r.recoveredChunks ?? '—'} recovered
        {' '}· {r.abandonedChunks ?? '—'} missing · {r.underruns ?? '—'} pauses</span>}
      {r.tooSlow && <span className="text-amber-400">The relay recently received video too slowly to maintain its reserve.</span>}
      {r.framesParsed !== undefined && <span>Relay parsed {r.framesParsed.toLocaleString()} frames.</span>}
      {!!r.skippedFrames && <span className="text-amber-400">Relay skipped {r.skippedFrames.toLocaleString()} frames.</span>}
      {!!r.resets && <span className="text-amber-400">{r.resets} {r.protocol === 2 ? 'relay restarts' : 'encoder resets'}. Buffered video may have been skipped.</span>}
      {r.lastGap && <span className="text-amber-400">Last possible gap at {new Date(r.lastGap.at).toLocaleTimeString()} · {(r.lastGap.ageMs / 1000).toFixed(1)}s of pending or skipped upload.</span>}
      {unstable && <span>Check for competing uploads and review the relay logs.</span>}
    </StatusRow>
  );
}

/** Is the internet upload keeping up with every platform's copy, and at what quality? */
function UploadCheck({ st }: { st: StreamStatus }) {
  const q = st.quality;
  if (!q) return null;
  const live = st.destinations.filter((d) => d.state === 'live');
  if (!live.length && !st.relay) return null;
  const behind = st.relay?.behind ?? Math.max(0, ...live.map((d) => d.behind ?? 0));
  const what = `${q.height}p, ${fmtMbps(q.videoKbps)}${st.relay ? ' to relay' : live.length > 1 ? ' to each platform' : ''}`;
  if (q.changing) {
    return (
      <StatusRow
        tone="wait"
        label="Upload"
        text={st.relay?.protocol === 2 ? 'Adjusting bitrate at 720p…' : 'Switching to a lower quality. Viewers may see a brief pause.'}
      />
    );
  }
  if (behind >= BEHIND_WARN_SECONDS) {
    return q.floor ? (
      <StatusRow
        tone="bad"
        label="Upload"
        text={`Video is ${behind}s behind even at the lowest quality. Check the connection and the platform status below.`}
      />
    ) : (
      <StatusRow
        tone="wait"
        label="Upload"
        text={`Falling behind by ${behind}s at ${what}. If it doesn't catch up, the quality is lowered automatically.`}
      />
    );
  }
  if (!live.length) {
    return <StatusRow tone="wait" label="Upload" text={`Encoder target · ${what}`} />;
  }
  if (q.reduced) {
    return (
      <StatusRow
        tone="ok"
        label="Upload"
        text={`Keeping up · ${what}. Reduced for this stream.`}
      />
    );
  }
  return <StatusRow tone="ok" label="Upload" text={`Keeping up · ${what}`} />;
}

/** A platform whose copy is waiting on the upload. */
function lagging(c: Check, d: StreamDestinationStatus): Check {
  if (d.state !== 'live' || (d.behind ?? 0) < BEHIND_WARN_SECONDS) return c;
  return { tone: c.tone === 'bad' ? 'bad' : 'wait', text: `${c.text} · ${d.behind}s queued` };
}

/** After this long sending without YouTube starting the broadcast, say so. */
const YOUTUBE_SLOW_START_MS = 90_000;

type Check = { tone: 'ok' | 'wait' | 'bad' | 'off'; text: string };

function destinationCheck(d: StreamDestinationStatus, st: StreamStatus): Check {
  if (d.state !== 'live') {
    return { tone: d.state === 'error' ? 'bad' : 'wait', text: d.message ?? DEST_STATE_TEXT[d.state] };
  }
  const since = d.liveSince ? fmtDuration((Date.now() - d.liveSince) / 1000) : '';
  if (d.id === 'facebook') return facebookCheck(st.facebook, since);
  const health = st.youtube.health;
  if (!health) {
    return {
      tone: 'wait',
      text: d.watchUrl
        ? 'Sending video. Waiting for YouTube to confirm…'
        : 'Sending with a stream key. Check the broadcast in YouTube Studio.',
    };
  }
  if (health.error) return { tone: 'wait', text: `Couldn’t check the broadcast. ${health.error}` };
  const b = health.broadcast;
  if (b === 'complete' || b === 'revoked' || !b) {
    return {
      tone: 'bad',
      text: 'The broadcast was ended or removed on YouTube (YouTube Studio?), so viewers no longer see it. Stop, then Go live to start a new one.',
    };
  }
  if (b === 'live') {
    if (health.signal === 'bad') {
      return { tone: 'wait', text: `On air, but YouTube reports a problem: ${health.issue ?? 'poor video signal'}` };
    }
    if (health.signal === 'noData') return { tone: 'wait', text: "On air, but YouTube isn't getting the video right now." };
    return {
      tone: 'ok',
      text: `On air on YouTube${since ? ` · ${since}` : ''}${health.signal ? ` · signal ${health.signal === 'good' ? 'good' : 'OK'}` : ''}`,
    };
  }
  const waited = health.startingSince ? Date.now() - health.startingSince : 0;
  if (waited > YOUTUBE_SLOW_START_MS) {
    return {
      tone: 'bad',
      text: `YouTube has the video but still hasn't started the broadcast after ${fmtDuration(waited / 1000)}. Check it in YouTube Studio.`,
    };
  }
  return { tone: 'wait', text: 'YouTube has the video and is starting the broadcast (up to a minute)…' };
}

function facebookCheck(fb: StreamStatus['facebook'], since: string): Check {
  if (!fb.viaPage) {
    return { tone: 'wait', text: 'Sending with a stream key. Press Go live in Live Producer to publish on the Page.' };
  }
  if (fb.problem) {
    return {
      tone: 'wait',
      text: `Sending for ${since}, but ${fb.problem.replace(/ Connect again\.$/, '')}: after Stop, check the live video has ended on the Page (end it there if not), then connect again under Setup.`,
    };
  }
  const h = fb.health;
  if (!h) return { tone: 'wait', text: 'Sending video. Waiting for Facebook to confirm…' };
  if (h.error) return { tone: 'wait', text: `Couldn’t check the live video. ${h.error}` };
  const page = fb.pageName ? `“${fb.pageName}”` : 'the Page';
  switch (h.status) {
    case 'LIVE':
      if (h.post === 'hidden') {
        return { tone: 'bad', text: `Facebook reports a hidden post on ${page}. Check its visibility on Facebook.` };
      }
      if (h.post === 'published') {
        return {
          tone: 'ok',
          text: `Facebook lists this live post on ${page}. Check the link with a non-admin account to verify who can watch.`,
        };
      }
      if (h.postError) {
        return { tone: 'wait', text: `Facebook reports LIVE. Couldn’t check posts on ${page}. ${h.postError}` };
      }
      return {
        tone: 'wait',
        text: `Facebook reports LIVE. No matching recent post found on ${page}. Check Live Producer and the post audience.`,
      };
    case 'LIVE_STOPPED':
      return { tone: 'wait', text: "Facebook stopped receiving video." };
    case 'UNPUBLISHED': {
      const waited = h.startingSince ? Date.now() - h.startingSince : 0;
      if (waited > YOUTUBE_SLOW_START_MS) {
        return {
          tone: 'bad',
          text: `Facebook still reports an unpublished video after ${fmtDuration(waited / 1000)}. Check the Page's Live Producer.`,
        };
      }
      return { tone: 'wait', text: 'Facebook reports an unpublished video. Waiting for the Page post…' };
    }
    case undefined:
      return { tone: 'wait', text: 'Facebook returned no status. Checking again…' };
    case 'VOD':
    case 'PROCESSING':
      return {
        tone: 'bad',
        text: 'The live video was ended or removed on Facebook, so viewers no longer see it. Stop, then Go live to start a new one.',
      };
    default:
      return { tone: 'wait', text: `Sending for ${since} · Facebook says ${h.status.toLowerCase().replace(/_/g, ' ')}` };
  }
}

function sourceText(st: StreamStatus): string {
  if (st.receiving) {
    const speed = parseFloat(st.encoder.speed ?? '');
    return [
      st.sourceFps !== undefined ? `Camera feed ${st.sourceFps} fps` : 'Coming in from the display',
      st.encoder.fps ? `encoder ${st.encoder.fps} fps` : '',
      speed && speed < 0.9 ? `encoding below real time (${st.encoder.speed})` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (st.sourceError) return st.sourceError;
  if (st.displayOpen) {
    return st.lastChunkAgo === null
      ? 'Display page found — starting the camera (a few seconds)…'
      : `No video for ${st.lastChunkAgo}s — the display page is restarting the recording…`;
  }
  if (st.otherDisplay) {
    return `The display page isn't open on the display PC itself. Only the one opened there at http://localhost:4000/ can send video (a display at ${st.otherDisplay} is open, but it can't).`;
  }
  return st.lastChunkAgo === null
    ? 'Waiting for the display page on the display PC (http://localhost:4000/)…'
    : `No video for ${st.lastChunkAgo}s — is the display page still open on the display PC?`;
}

function StatusRow({
  tone,
  label,
  text,
  link,
  linkText = 'Watch ↗',
  children,
}: {
  tone: 'ok' | 'wait' | 'bad' | 'off';
  label: string;
  text: string;
  link?: string;
  linkText?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-2">
      <span
        className={cn(
          'mt-1.5 h-2 w-2 shrink-0 rounded-full',
          tone === 'ok'
            ? 'bg-emerald-400'
            : tone === 'bad'
              ? 'bg-red-400'
              : tone === 'off'
                ? 'bg-theme-text-dim/30'
                : 'bg-amber-400',
        )}
      />
      <span className="w-24 shrink-0 font-medium text-theme-text/90">{label}</span>
      <span className="flex flex-col text-theme-text-dim">
        <span>
          {text}
          {link && (
            <>
              {' · '}
              <a href={link} target="_blank" rel="noreferrer" className="text-theme-accent hover:underline">
                {linkText}
              </a>
            </>
          )}
        </span>
        {children}
      </span>
    </div>
  );
}

function StreamTitleEditor({
  serverTitle,
  serverSubtitle,
  on,
  onDraft,
}: {
  serverTitle: string;
  serverSubtitle: string;
  on: boolean;
  /** What's typed, saved or not, so the preview can show it. */
  onDraft?: (title: string, subtitle: string) => void;
}) {
  const qc = useQueryClient();
  const [title, setTitle] = useState(serverTitle);
  const [subtitle, setSubtitle] = useState(serverSubtitle);
  const [result, setResult] = useState<string>();
  const editedRef = useRef(false);

  // The schedule changes the title too: follow it unless the admin is typing.
  useEffect(() => {
    if (editedRef.current) return;
    setTitle(serverTitle);
    setSubtitle(serverSubtitle);
  }, [serverTitle, serverSubtitle]);

  useEffect(() => {
    onDraft?.(title, subtitle);
  }, [title, subtitle]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveM = useMutation({
    mutationFn: () => api.adminStreamTitle(title, subtitle),
    onMutate: () => setResult(undefined),
    onSuccess: (r) => {
      editedRef.current = false;
      setResult(r.warning ? `⚠ ${r.warning}` : '✓ Saved');
      qc.setQueryData(['admin-stream'], r);
      qc.invalidateQueries({ queryKey: ['admin-settings'] });
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const dirty = title !== serverTitle || subtitle !== serverSubtitle;
  const edit = (set: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    editedRef.current = true;
    setResult(undefined);
    set(e.target.value);
  };

  return (
    <div className="flex flex-col gap-3">
      <Field label="Title" hint="On the banner, and the title of the YouTube and Facebook videos.">
        <input className={inputCls} dir="auto" value={title} maxLength={100} onChange={edit(setTitle)} />
      </Field>
      <Field label="Second line (optional)">
        <input
          className={inputCls}
          dir="auto"
          value={subtitle}
          maxLength={120}
          placeholder="e.g. the speaker"
          onChange={edit(setSubtitle)}
        />
      </Field>
      {(dirty || result) && (
        <div className="flex flex-wrap items-center gap-3">
          {dirty && (
            <button
              type="button"
              onClick={() => saveM.mutate()}
              disabled={!title.trim() || saveM.isPending}
              className={btnPrimary}
            >
              {on ? 'Update on the stream' : 'Save title'}
            </button>
          )}
          {result && <span className={resultCls(result)}>{result}</span>}
          {on && dirty && (
            <span className="text-xs text-theme-text-dim/70">
              The preview shows it now; viewers see it once you press Update.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/* ----- stream schedule ----- */

function streamSlotProblem(slot: StreamSlot): string | null {
  if (slot.date !== undefined && !slot.date) return 'Pick a date';
  if (!slot.start || !slot.end) return 'Set both times';
  if (slot.end <= slot.start) return 'End must be after start';
  return null;
}

function StreamScheduleCard({ s, save }: { s: SettingsState; save: SaveFn }) {
  const qc = useQueryClient();
  const [slots, setSlots] = useState<StreamSlot[]>(s.streamSchedule);
  const [edited, setEdited] = useState(false);
  const [result, setResult] = useState<string>();
  const editedRef = useRef(false);
  const today = DateTime.now().setZone(s.timezone).toISODate() ?? '';

  useEffect(() => {
    if (editedRef.current) return;
    setSlots(s.streamSchedule);
  }, [s.streamSchedule]);

  const markEdited = () => {
    editedRef.current = true;
    setEdited(true);
    setResult(undefined);
  };
  const update = (index: number, patch: Partial<StreamSlot>) => {
    markEdited();
    setSlots((prev) => prev.map((slot, i) => (i === index ? { ...slot, ...patch } : slot)));
  };
  const saveM = useMutation({
    mutationFn: (next: StreamSlot[]) => api.adminPutSettings({ streamSchedule: next }),
    onSuccess: () => {
      editedRef.current = false;
      setEdited(false);
      setResult('✓ Saved');
      qc.invalidateQueries({ queryKey: ['admin-settings'] });
      qc.invalidateQueries({ queryKey: ['admin-stream'] });
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const hasProblem = slots.some((slot) => streamSlotProblem(slot) !== null);
  const websiteQ = useWebsiteStream();
  const webSlots = websiteQ.data?.configured ? websiteQ.data.slots : [];
  const slotTime = (date: string, hm: string, fmt: string) =>
    DateTime.fromISO(`${date}T${hm}`, { zone: s.timezone }).toFormat(fmt);

  return (
    <Card title="Stream schedule">
      <Field
        label="Start and stop the stream automatically"
        hint="At the start of each slot the stream goes live with that slot's title; at the end it stops. Go live and Stop still work in between. If a slot starts while already live, the stream carries on with the slot's title."
      >
        <Toggle value={s.streamScheduleEnabled} onChange={(v) => save({ streamScheduleEnabled: v })} />
      </Field>

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium text-theme-text-dim">Slots · {s.timezone} time</span>
          {edited && <span className="text-xs font-semibold text-theme-accent">Unsaved changes</span>}
        </div>
        {slots.length === 0 && webSlots.length === 0 && (
          <div className="text-sm text-theme-text-dim/70">No slots — the stream only starts when someone presses Go live.</div>
        )}
        {slots.map((slot, i) => {
          const problem = streamSlotProblem(slot);
          const once = slot.date !== undefined;
          const past = once && !!slot.date && slot.date < today;
          return (
            <div
              key={i}
              className={cn(
                'flex flex-col gap-2 rounded-md border border-theme-border/10 p-3',
                past && 'opacity-60',
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <select
                  className={inputCls}
                  value={once ? 'once' : String(slot.day ?? 5)}
                  onChange={(e) => {
                    const v = e.target.value;
                    update(
                      i,
                      v === 'once' ? { date: slot.date || today, day: undefined } : { day: Number(v), date: undefined },
                    );
                  }}
                  aria-label={`Slot ${i + 1} repeat`}
                >
                  {WEEKDAYS.map((name, d) => (
                    <option key={name} value={d + 1}>
                      Every {name}
                    </option>
                  ))}
                  <option value="once">One date</option>
                </select>
                {once && (
                  <input
                    type="date"
                    className={inputCls}
                    value={slot.date ?? ''}
                    onChange={(e) => update(i, { date: e.target.value })}
                    aria-label={`Slot ${i + 1} date`}
                  />
                )}
                <input
                  type="time"
                  className={inputCls}
                  value={slot.start}
                  onChange={(e) => update(i, { start: e.target.value })}
                  aria-label={`Slot ${i + 1} start`}
                />
                <span className="text-sm text-theme-text-dim">to</span>
                <input
                  type="time"
                  className={inputCls}
                  value={slot.end}
                  onChange={(e) => update(i, { end: e.target.value })}
                  aria-label={`Slot ${i + 1} end`}
                />
                <IconBtn
                  label="Remove slot"
                  onClick={() => {
                    markEdited();
                    setSlots((prev) => prev.filter((_, j) => j !== i));
                  }}
                >
                  ✕
                </IconBtn>
                {problem && <span className="text-xs text-red-400">{problem}</span>}
                {past && <span className="text-xs text-theme-text-dim">Past — remove when you like</span>}
              </div>
              <div className="grid gap-2 md:grid-cols-2">
                <input
                  className={inputCls}
                  dir="auto"
                  value={slot.title}
                  maxLength={100}
                  placeholder="Title (empty = keep the current title)"
                  onChange={(e) => update(i, { title: e.target.value })}
                  aria-label={`Slot ${i + 1} title`}
                />
                <input
                  className={inputCls}
                  dir="auto"
                  value={slot.subtitle}
                  maxLength={120}
                  placeholder="Second line, e.g. the speaker (optional)"
                  onChange={(e) => update(i, { subtitle: e.target.value })}
                  aria-label={`Slot ${i + 1} second line`}
                />
              </div>
            </div>
          );
        })}
      </div>

      {webSlots.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium text-theme-text-dim">
            Scheduled on the website (through Muse) · change or cancel these there
          </span>
          {webSlots.map((slot) => (
            <div
              key={String(slot.id)}
              className={cn(
                'flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-md border border-theme-border/10 p-3 text-sm',
                (slot.ended || !websiteQ.data?.enabled) && 'opacity-60',
              )}
            >
              <span className="font-medium text-theme-text/90">
                {slotTime(slot.date ?? '', slot.start, 'ccc d LLL · h:mm a')} – {slotTime(slot.date ?? '', slot.end, 'h:mm a')}
              </span>
              <span dir="auto" className="text-theme-text-dim">
                {slot.title ? `“${slot.title}”` : 'Current title'}
                {slot.subtitle ? ` · ${slot.subtitle}` : ''}
              </span>
              {slot.requestedBy && <span className="text-xs text-theme-text-dim/70">by {slot.requestedBy}</span>}
              {slot.ended && <span className="text-xs text-theme-text-dim">Ended</span>}
            </div>
          ))}
          {!websiteQ.data?.enabled && (
            <span className="text-sm text-amber-400">
              Control from the website is switched off (under Website requests), so these won't start.
            </span>
          )}
          {websiteQ.data?.scheduleOff && (
            <span className="text-sm text-amber-400">
              The switch above is off, so these won't start either.
            </span>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => {
            markEdited();
            const last = slots[slots.length - 1];
            setSlots((prev) => [
              ...prev,
              last?.date !== undefined
                ? { date: last.date, start: '', end: '', title: '', subtitle: '' }
                : { day: last?.day ?? 5, start: '', end: '', title: '', subtitle: '' },
            ]);
          }}
          className={btnSecondary}
        >
          + Add slot
        </button>
        <button
          type="button"
          onClick={() => saveM.mutate(slots)}
          disabled={!edited || hasProblem || saveM.isPending}
          className={btnPrimary}
        >
          Save schedule
        </button>
        {result && <span className={resultCls(result)}>{result}</span>}
      </div>
    </Card>
  );
}

/* ----- the stream picture: preview, Go live, and what's drawn on the video ----- */

const OVERLAY_COLORS = ['#d4af37', '#10b981', '#0ea5e9', '#8b5cf6', '#dc2626', '#ffffff'];

/** The overlay settings changed from the picture controls (and by dragging on the preview). */
type OverlayDraft = Pick<
  SettingsState,
  | 'streamOverlayTitle'
  | 'streamOverlayStyle'
  | 'streamOverlayColor'
  | 'streamOverlayLogo'
  | 'streamTitlePlace'
  | 'streamLogoPlace'
  | 'streamQrEnabled'
  | 'streamQrUrl'
  | 'streamQrText'
  | 'streamQrPlace'
>;
type OverlayDraftApi = {
  v: OverlayDraft;
  /** Shows in the preview at once; saved after `delay` ms without another change. */
  change: (patch: Partial<OverlayDraft>, delay?: number) => void;
  error?: string;
};

const PLACE_KEY = { title: 'streamTitlePlace', logo: 'streamLogoPlace', qr: 'streamQrPlace' } as const;

/**
 * Holds overlay changes until they're saved, so the preview follows every
 * click and drag straight away while the server (and a running stream) gets
 * one save once they pause.
 */
function useOverlayDraft(s: SettingsState): OverlayDraftApi {
  const qc = useQueryClient();
  const [pending, setPending] = useState<Partial<OverlayDraft>>({});
  const [error, setError] = useState<string>();
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const timer = useRef<number>();

  const flush = async () => {
    const patch = pendingRef.current;
    if (!Object.keys(patch).length) return;
    try {
      await api.adminPutSettings(patch);
      setError(undefined);
      await qc.invalidateQueries({ queryKey: ['admin-settings'] });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    // Keep only what changed again while this was saving.
    setPending((cur) => {
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(cur)) {
        if (JSON.stringify(v) !== JSON.stringify((patch as Record<string, unknown>)[k])) next[k] = v;
      }
      return next as Partial<OverlayDraft>;
    });
  };

  // Leaving the tab saves what's still waiting.
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      void flush();
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const change = (patch: Partial<OverlayDraft>, delay = 500) => {
    setPending((p) => ({ ...p, ...patch }));
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), delay);
  };

  const v: OverlayDraft = {
    streamOverlayTitle: s.streamOverlayTitle,
    streamOverlayStyle: s.streamOverlayStyle,
    streamOverlayColor: s.streamOverlayColor,
    streamOverlayLogo: s.streamOverlayLogo,
    streamTitlePlace: s.streamTitlePlace,
    streamLogoPlace: s.streamLogoPlace,
    streamQrEnabled: s.streamQrEnabled,
    streamQrUrl: s.streamQrUrl,
    streamQrText: s.streamQrText,
    streamQrPlace: s.streamQrPlace,
    ...pending,
  };
  return { v, change, error };
}

/**
 * The top of the Live Stream tab: the preview on the left; the title, Go live
 * and the checks on the right. Below it, the controls for what's drawn on the
 * video.
 */
function StreamStudio({ s, st }: { s: SettingsState; st?: StreamStatus }) {
  const draft = useOverlayDraft(s);
  const v = draft.v;
  const [typed, setTyped] = useState<{ title: string; subtitle: string }>();
  const logoUrl = s.streamLogoFile ? `/api/stream/logo?v=${s.streamLogoVersion}` : null;
  const serverTitle = st?.title ?? s.streamTitle;
  const serverSubtitle = st?.subtitle ?? s.streamSubtitle;
  const on = st?.on ?? s.streamOn;

  // Keep the camera active only while Admin is visible. Pictures arrive separately.
  const [visible, setVisible] = useState(!document.hidden);
  const [previewFps, setPreviewFps] = useState<number>();
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const paused = on || st?.draining || !!st?.uploadTests?.active;
  const previewQ = useQuery({
    queryKey: ['admin-stream-preview'],
    queryFn: () => api.adminStreamPreview(),
    enabled: visible && !paused,
    refetchInterval: 1_000,
  });
  const p = previewQ.data;
  const live = !!st?.on;
  const hasPicture = visible && !!p?.at && (p.age ?? 0) <= 5;
  const waitingText =
    p?.problem ??
    (p?.at && (p.age ?? 0) > 5
      ? `No new picture for ${fmtDuration(p.age ?? 0)}. Is the display page still open on the display PC?`
      : st && !st.displayOpen
        ? "The display page isn't open on the display PC (http://localhost:4000/), so this is a sample picture."
        : 'Opening the camera on the display PC (a few seconds)…');
  const sound = live ? undefined : p?.sound;

  const title = typed?.title ?? serverTitle;
  const subtitle = typed?.subtitle ?? serverSubtitle;
  const overlay: StreamOverlay = {
    title: v.streamOverlayTitle ? title : '',
    subtitle: v.streamOverlayTitle ? subtitle : '',
    color: v.streamOverlayColor,
    style: v.streamOverlayStyle,
    logo: v.streamOverlayLogo ? logoUrl : null,
    titlePlace: v.streamTitlePlace,
    logoPlace: v.streamLogoPlace,
    qr:
      v.streamQrEnabled && v.streamQrUrl.trim()
        ? { url: v.streamQrUrl, text: v.streamQrText, place: v.streamQrPlace }
        : null,
  };

  return (
    <>
      <Card title="Go live">
        <div className="grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <div className="flex flex-col gap-2">
            {paused ? (
              <div className="flex aspect-video items-center justify-center rounded-lg bg-black/40 p-6 text-center text-sm text-theme-text-dim">
                Preview paused during streaming and upload tests. It will resume automatically.
              </div>
            ) : (
              <>
                <StreamPreview
                  overlay={overlay}
                  picture={hasPicture}
                  onFps={setPreviewFps}
                  raw={!hasPicture || !!p?.raw}
                  onMove={(item, place) => draft.change({ [PLACE_KEY[item]]: place }, 400)}
                />
                <span className="text-xs text-theme-text-dim">
                  {hasPicture ? (
                    <>
                      <span className="font-semibold text-theme-text/80">Display preview{previewFps ? ` · ${previewFps} fps` : ''}</span>
                      {' · '}Drag the banner, logo or QR code to move them, or use the controls under “On the picture”.
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-theme-text/80">Sample picture</span> · {waitingText}
                    </>
                  )}
                </span>
                <div className="text-sm">
                  {hasPicture && !live && p?.micProblem ? (
                    <StatusRow tone="bad" label="Sound" text={p.micProblem} />
                  ) : hasPicture && sound ? (
                    <StatusRow
                      tone={sound.quietFor >= QUIET_WARN_SECONDS ? 'wait' : 'ok'}
                      label="Sound"
                      text={
                        sound.quietFor >= 3 ? `Quiet for ${fmtDuration(sound.quietFor)} — speak into the mic to check it.` : 'Coming in'
                      }
                    >
                      <LevelBar level={sound.level} quiet={sound.quietFor >= QUIET_WARN_SECONDS} />
                    </StatusRow>
                  ) : null}
                </div>
              </>
            )}
          </div>

          <div className="flex flex-col gap-4">
            <StreamTitleEditor
              serverTitle={serverTitle}
              serverSubtitle={serverSubtitle}
              on={on}
              onDraft={(t, sub) => setTyped({ title: t, subtitle: sub })}
            />
            <GoLivePanel s={s} st={st} />
          </div>
        </div>
      </Card>
      <PictureCard draft={draft} logoUrl={logoUrl} />
    </>
  );
}

/** Draws the sample background shown until the display PC sends a camera picture. */
function drawSampleBackground(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, '#3b3f4a');
  grad.addColorStop(1, '#16181d');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(255,255,255,0.18)';
  ctx.font = `500 ${h / 22}px Inter, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.direction = 'ltr';
  ctx.fillText('camera picture', w / 2, h / 2);
}

const clamp01 = (n: number) => Math.round(Math.max(0, Math.min(1, n)) * 1000) / 1000;

/**
 * The camera picture from the display PC with the banner, logo and QR code
 * drawn on it here, by the same code the display uses on the stream, so
 * changes show at once. Items can be dragged with the mouse.
 */
function StreamPreview({
  overlay,
  picture,
  onFps,
  raw,
  onMove,
}: {
  overlay: StreamOverlay;
  /** The latest camera picture; `raw` = without the overlay (an older display page sends it with). */
  picture: boolean;
  onFps: (value: number | undefined) => void;
  raw: boolean;
  onMove: (item: OverlayItem, place: OverlayPlace) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const boxes = useRef<OverlayBoxes>({});
  const logoRef = useRef<{ url: string | null; logo: OverlayLogo }>({ url: null, logo: null });
  const drag = useRef<{ item: OverlayItem; x: number; y: number; place: OverlayPlace; box: OverlayBox } | null>(null);
  const cameraRef = useRef<HTMLCanvasElement | null>(null);
  const [height, setHeight] = useState(720);
  const [hover, setHover] = useState<OverlayItem | null>(null);
  const [dragging, setDragging] = useState<OverlayItem | null>(null);
  const [, setDrawn] = useState(0);

  // The camera is a separate layer. Decode one image at a time without re-rendering
  // React or rebuilding the title, logo and QR code for each new frame.
  useEffect(() => {
    const canvas = cameraRef.current;
    const ctx = canvas?.getContext('2d', { alpha: false });
    if (!picture || !canvas || !ctx) {
      setHeight(720);
      onFps(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let after = 0;
    let drawn = 0;
    const measure = window.setInterval(() => {
      onFps(Math.round(drawn / 2));
      drawn = 0;
    }, 2_000);
    const receive = async () => {
      while (!signal.aborted) {
        try {
          const res = await fetch(`/api/admin/stream/preview.jpg?after=${after}`, {
            signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(4_000)]) : signal,
            cache: 'no-store',
          });
          if (res.status === 204) continue;
          if (!res.ok) throw new Error('Preview unavailable');
          after = Number(res.headers.get('X-Preview-At'));
          const frame = await createImageBitmap(await res.blob());
          try {
            if (signal.aborted) return;
            if (canvas.width !== frame.width || canvas.height !== frame.height) {
              canvas.width = frame.width;
              canvas.height = frame.height;
              setHeight(Math.round(1280 * frame.height / frame.width));
            }
            ctx.drawImage(frame, 0, 0);
            drawn++;
          } finally {
            frame.close();
          }
          if (after) continue;
        } catch {
          if (signal.aborted) return;
        }
        // Transient error or an older server with only single snapshots.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    };
    void receive();
    return () => {
      window.clearInterval(measure);
      controller.abort();
    };
  }, [picture, onFps]);

  const width = 1280;
  const overlayKey = JSON.stringify(overlay);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) return;
      if (overlay.logo !== logoRef.current.url) {
        const url = overlay.logo;
        const logo = url ? await loadOverlayLogo(url).catch(() => null) : null;
        logoRef.current = { url, logo };
      }
      await loadOverlayFonts(overlay);
      if (cancelled) return;
      const { width: w, height: h } = canvas;
      if (picture && !raw) {
        // An older display page sends the picture with the overlay already on it.
        ctx.clearRect(0, 0, w, h);
        boxes.current = {};
      } else {
        boxes.current = drawStreamOverlay(ctx, w, h, overlay, logoRef.current.logo);
        if (!picture) {
          ctx.globalCompositeOperation = 'destination-over';
          drawSampleBackground(ctx, w, h);
          ctx.globalCompositeOperation = 'source-over';
        }
      }
      setDrawn((n) => n + 1);
    })();
    return () => {
      cancelled = true;
    };
  }, [overlayKey, picture, raw, width, height]); // eslint-disable-line react-hooks/exhaustive-deps

  const point = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = e.currentTarget;
    const r = c.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * c.width) / r.width, y: ((e.clientY - r.top) * c.height) / r.height };
  };
  const hit = (pt: { x: number; y: number }): OverlayItem | null =>
    (['title', 'logo', 'qr'] as const).find((k) => {
      const b = boxes.current[k];
      return !!b && pt.x >= b.x && pt.x <= b.x + b.w && pt.y >= b.y && pt.y <= b.y + b.h;
    }) ?? null;
  const placeOf = (item: OverlayItem): OverlayPlace =>
    (item === 'title' ? overlay.titlePlace : item === 'logo' ? overlay.logoPlace : overlay.qr?.place) ??
    DEFAULT_PLACES[item];
  const endDrag = () => {
    drag.current = null;
    setDragging(null);
  };

  const outlined = dragging ?? hover;
  const outline = outlined ? boxes.current[outlined] : undefined;

  return (
    <div
      className="relative w-full overflow-hidden rounded-md border border-theme-border/10 bg-black"
      style={{ aspectRatio: `${width} / ${height}` }}
    >
      {picture && <canvas ref={cameraRef} aria-hidden className="absolute inset-0 h-full w-full" />}
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        className="absolute inset-0 h-full w-full select-none"
        style={{ cursor: dragging ? 'grabbing' : hover ? 'grab' : 'default' }}
        aria-label="Preview of the stream picture"
        onPointerDown={(e) => {
          // Mouse and pen only: on a phone a finger scrolls the page (use the arrows there).
          if (e.pointerType === 'touch' || e.button !== 0) return;
          const pt = point(e);
          const item = hit(pt);
          const box = item ? boxes.current[item] : undefined;
          if (!item || !box) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { item, x: pt.x, y: pt.y, place: placeOf(item), box };
          setDragging(item);
        }}
        onPointerMove={(e) => {
          if (e.pointerType === 'touch') return;
          const pt = point(e);
          const d = drag.current;
          if (!d) {
            setHover(hit(pt));
            return;
          }
          onMove(d.item, {
            ...d.place,
            x: d.box.freeW ? clamp01(d.place.x + (pt.x - d.x) / d.box.freeW) : d.place.x,
            y: d.box.freeH ? clamp01(d.place.y + (pt.y - d.y) / d.box.freeH) : d.place.y,
          });
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => !drag.current && setHover(null)}
      />
      {outline && (
        <div
          className="pointer-events-none absolute rounded border-2 border-dashed border-white/80"
          style={{
            left: `${(outline.x / width) * 100}%`,
            top: `${(outline.y / height) * 100}%`,
            width: `${(outline.w / width) * 100}%`,
            height: `${(outline.h / height) * 100}%`,
          }}
        />
      )}
    </div>
  );
}

/** The banner, the logo and the QR code: turn each on or off, and place and size it. */
function PictureCard({ draft, logoUrl }: { draft: OverlayDraftApi; logoUrl: string | null }) {
  const qc = useQueryClient();
  const { v, change } = draft;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [logoResult, setLogoResult] = useState<string>();
  // Typed text is kept here, so saving (which trims it) doesn't eat a space while typing.
  const [qrUrl, setQrUrl] = useState(v.streamQrUrl);
  const [qrText, setQrText] = useState(v.streamQrText);

  const uploadM = useMutation({
    mutationFn: (file: File) => api.adminStreamLogoUpload(file),
    onMutate: () => setLogoResult(undefined),
    onSuccess: () => {
      setLogoResult('✓ Logo saved');
      qc.invalidateQueries({ queryKey: ['admin-settings'] });
    },
    onError: (e: Error) => setLogoResult(`✗ ${e.message}`),
  });
  const removeM = useMutation({
    mutationFn: () => api.adminStreamLogoDelete(),
    onSuccess: () => {
      setLogoResult(undefined);
      qc.invalidateQueries({ queryKey: ['admin-settings'] });
    },
  });

  const styleBtn = (active: boolean) =>
    cn(
      'rounded-md border px-3 py-1.5 text-sm font-semibold',
      active
        ? 'border-theme-accent bg-theme-accent/10 text-theme-accent'
        : 'border-theme-border/10 text-theme-text-dim hover:bg-theme-border/5',
    );
  const target = qrTarget(qrUrl);
  const qrProblem = !target
    ? v.streamQrEnabled
      ? 'Paste the link the code should open.'
      : undefined
    : qrModules(target)
      ? undefined
      : 'That link is too long for a QR code.';

  return (
    <Card title="On the picture">
      <div className="text-sm text-theme-text-dim">
        Drawn on the video, so YouTube and Facebook viewers see them (the masjid screen doesn't). Changes show in the
        preview at once, and on a running stream within a few seconds.
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        <OverlayPanel title="Title banner" on={v.streamOverlayTitle} onToggle={(x) => change({ streamOverlayTitle: x }, 0)}>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => change({ streamOverlayStyle: 'classic' }, 0)} className={styleBtn(v.streamOverlayStyle !== 'rounded')}>
              Classic
            </button>
            <button type="button" onClick={() => change({ streamOverlayStyle: 'rounded' }, 0)} className={styleBtn(v.streamOverlayStyle === 'rounded')}>
              Rounded
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {OVERLAY_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                title={c}
                aria-label={`Banner colour ${c}`}
                onClick={() => change({ streamOverlayColor: c }, 0)}
                className={cn(
                  'h-7 w-7 rounded-full border-2',
                  v.streamOverlayColor.toLowerCase() === c ? 'border-theme-text' : 'border-transparent',
                )}
                style={{ background: c }}
              />
            ))}
            <input
              type="color"
              value={v.streamOverlayColor}
              onChange={(e) => change({ streamOverlayColor: e.target.value })}
              className="h-7 w-10 cursor-pointer rounded border border-theme-border/10 bg-transparent"
              aria-label="Custom banner colour"
            />
          </div>
          <PlaceControls item="title" place={v.streamTitlePlace} onChange={(p) => change({ streamTitlePlace: p })} />
        </OverlayPanel>

        <OverlayPanel title="Logo" on={v.streamOverlayLogo} onToggle={(x) => change({ streamOverlayLogo: x }, 0)}>
          <div className="flex flex-wrap items-center gap-2">
            {logoUrl ? (
              <img src={logoUrl} alt="Current logo" className="h-10 max-w-[8rem] rounded bg-theme-border/10 object-contain p-1" />
            ) : (
              <span className="text-sm text-theme-text-dim/70">No logo yet.</span>
            )}
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) uploadM.mutate(file);
                e.target.value = '';
              }}
            />
            <button type="button" onClick={() => fileRef.current?.click()} className={btnSecondary}>
              {uploadM.isPending ? 'Uploading…' : logoUrl ? 'Replace' : 'Upload logo'}
            </button>
            {logoUrl && (
              <button type="button" onClick={() => removeM.mutate()} className={btnSecondary}>
                Remove
              </button>
            )}
          </div>
          {logoResult && <span className={resultCls(logoResult)}>{logoResult}</span>}
          <span className="text-xs text-theme-text-dim/70">PNG with a transparent background looks best. Up to 5 MB.</span>
          <PlaceControls item="logo" place={v.streamLogoPlace} onChange={(p) => change({ streamLogoPlace: p })} />
        </OverlayPanel>

        <OverlayPanel title="QR code" on={v.streamQrEnabled} onToggle={(x) => change({ streamQrEnabled: x }, 0)}>
          <Field label="Link">
            <input
              className={cn(inputCls, 'font-mono text-xs')}
              value={qrUrl}
              placeholder="https://maldenislamiccenter.org/donate"
              onChange={(e) => {
                setQrUrl(e.target.value);
                change({ streamQrUrl: e.target.value }, 800);
              }}
            />
          </Field>
          <Field label="Text under it (optional)">
            <input
              className={inputCls}
              dir="auto"
              value={qrText}
              maxLength={60}
              placeholder="e.g. Scan to donate"
              onChange={(e) => {
                setQrText(e.target.value);
                change({ streamQrText: e.target.value }, 800);
              }}
            />
          </Field>
          {qrProblem ? (
            <span className="text-xs text-amber-400">{qrProblem}</span>
          ) : target ? (
            <span className="break-all text-xs text-theme-text-dim/70">Opens {target}</span>
          ) : null}
          <PlaceControls item="qr" place={v.streamQrPlace} onChange={(p) => change({ streamQrPlace: p })} />
        </OverlayPanel>
      </div>
      {draft.error && <span className="text-sm text-red-400">✗ {draft.error}</span>}
    </Card>
  );
}

function OverlayPanel({
  title,
  on,
  onToggle,
  children,
}: {
  title: string;
  on: boolean;
  onToggle: (v: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-theme-border/10 bg-theme-bg/40 p-4">
      <div className="flex items-center justify-between gap-3">
        <span className="font-semibold text-theme-text">{title}</span>
        <Toggle value={on} onChange={onToggle} />
      </div>
      <div className={cn('flex flex-col gap-4', !on && 'opacity-50')}>{children}</div>
    </div>
  );
}

/** One arrow press moves an item this share of the room it has (about 20 presses from edge to edge). */
const NUDGE = 0.05;
const SCALE_STEP = 0.1;

/** A small square with a dot in one corner: "put it in this corner". */
function CornerIcon({ x, y }: { x: 0 | 1; y: 0 | 1 }) {
  return (
    <span className="relative block h-3.5 w-3.5 rounded-[3px] border border-current">
      <span
        className="absolute h-1.5 w-1.5 rounded-[1px] bg-current"
        style={{ [x ? 'right' : 'left']: 1, [y ? 'bottom' : 'top']: 1 }}
      />
    </span>
  );
}

/** Corners to jump to, arrows to nudge, a reset, and the size. */
function PlaceControls({
  item,
  place,
  onChange,
}: {
  item: OverlayItem;
  place: OverlayPlace;
  onChange: (p: OverlayPlace) => void;
}) {
  const set = (patch: Partial<OverlayPlace>) => {
    const next = { ...place, ...patch };
    onChange({ x: clamp01(next.x), y: clamp01(next.y), scale: Math.round(next.scale * 100) / 100 });
  };
  const def = DEFAULT_PLACES[item];
  const btn =
    'flex h-8 w-8 items-center justify-center rounded-md border border-theme-border/10 text-theme-text-dim hover:bg-theme-border/10 hover:text-theme-text disabled:opacity-30 disabled:hover:bg-transparent';
  const at = (x: number, y: number) => Math.abs(place.x - x) < 0.001 && Math.abs(place.y - y) < 0.001;
  const corner = (x: 0 | 1, y: 0 | 1, label: string) => (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={() => set({ x, y })}
      className={cn(btn, at(x, y) && 'border-theme-accent/60 text-theme-accent')}
    >
      <CornerIcon x={x} y={y} />
    </button>
  );
  const arrow = (dx: number, dy: number, label: string, icon: React.ReactNode, disabled: boolean) => (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={() => set({ x: place.x + dx, y: place.y + dy })}
      className={btn}
    >
      {icon}
    </button>
  );

  return (
    <div className="flex flex-wrap items-start gap-6">
      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-theme-text-dim">Position</span>
        <div className="grid w-max grid-cols-3 gap-1">
          {corner(0, 0, 'Top left corner')}
          {arrow(0, -NUDGE, 'Move up', <ChevronUp size={16} />, place.y <= 0)}
          {corner(1, 0, 'Top right corner')}
          {arrow(-NUDGE, 0, 'Move left', <ChevronLeft size={16} />, place.x <= 0)}
          <button
            type="button"
            title="Back to where it starts"
            aria-label="Back to where it starts"
            disabled={at(def.x, def.y)}
            onClick={() => set({ x: def.x, y: def.y })}
            className={btn}
          >
            <RotateCcw size={14} />
          </button>
          {arrow(NUDGE, 0, 'Move right', <ChevronRight size={16} />, place.x >= 1)}
          {corner(0, 1, 'Bottom left corner')}
          {arrow(0, NUDGE, 'Move down', <ChevronDown size={16} />, place.y >= 1)}
          {corner(1, 1, 'Bottom right corner')}
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-theme-text-dim">Size</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Smaller"
            aria-label="Smaller"
            disabled={place.scale <= MIN_SCALE + 0.001}
            onClick={() => set({ scale: Math.max(MIN_SCALE, place.scale - SCALE_STEP) })}
            className={btn}
          >
            <Minus size={16} />
          </button>
          <span className="w-12 text-center text-sm tabular-nums text-theme-text">{Math.round(place.scale * 100)}%</span>
          <button
            type="button"
            title="Bigger"
            aria-label="Bigger"
            disabled={place.scale >= MAX_SCALE - 0.001}
            onClick={() => set({ scale: Math.min(MAX_SCALE, place.scale + SCALE_STEP) })}
            className={btn}
          >
            <Plus size={16} />
          </button>
        </div>
        {Math.abs(place.scale - 1) > 0.001 && (
          <button type="button" onClick={() => set({ scale: 1 })} className="self-start text-xs text-theme-accent hover:underline">
            Normal size
          </button>
        )}
      </div>
    </div>
  );
}

/* ----- YouTube ----- */

function YoutubeCard({ s, save, st }: { s: SettingsState; save: SaveFn; st?: StreamStatus }) {
  const qc = useQueryClient();
  const yt = st?.youtube;
  const [clientId, setClientId] = useState(s.youtubeClientId);
  const [secret, setSecret] = useState(s.youtubeClientSecret);
  const [showSecret, setShowSecret] = useState(false);
  const [pasted, setPasted] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [result, setResult] = useState<string>();

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['admin-settings'] });
    qc.invalidateQueries({ queryKey: ['admin-stream'] });
  };
  const saveClientM = useMutation({
    mutationFn: () => api.adminPutSettings({ youtubeClientId: clientId, youtubeClientSecret: secret }),
    onMutate: () => setResult(undefined),
    onSuccess: () => {
      setResult('✓ Saved');
      refresh();
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const connectM = useMutation({
    mutationFn: () => api.adminYoutubeConnect(),
    onMutate: () => setResult(undefined),
    onSuccess: ({ url }) => {
      setSigningIn(true);
      window.open(url, '_blank', 'noopener');
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const finishM = useMutation({
    mutationFn: () => api.adminYoutubeFinish(pasted),
    onMutate: () => setResult(undefined),
    onSuccess: (r) => {
      setResult(`✓ Connected to “${r.channelTitle}”`);
      setSigningIn(false);
      setPasted('');
      refresh();
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const disconnectM = useMutation({
    mutationFn: () => api.adminYoutubeDisconnect(),
    onSuccess: () => {
      setResult(undefined);
      refresh();
    },
  });

  useEffect(() => {
    if (yt?.connected) setSigningIn(false);
  }, [yt?.connected]);

  const clientDirty = clientId !== s.youtubeClientId || secret !== s.youtubeClientSecret;
  const clientSaved = !!s.youtubeClientId && !!s.youtubeClientSecret;

  const summary = !s.streamYoutubeEnabled
    ? { text: 'Off', tone: 'off' as const }
    : yt?.problem
      ? { text: 'Reconnect your YouTube account', tone: 'bad' as const }
      : yt?.connected
        ? { text: `Linked to “${yt.channelTitle ?? 'your channel'}” · ${PRIVACY_TEXT[s.streamYoutubePrivacy]}`, tone: 'ok' as const }
        : s.streamYoutubeKey
          ? { text: 'Stream key saved · title comes from YouTube Studio', tone: 'ok' as const }
          : { text: 'Not set up yet', tone: 'bad' as const };

  return (
    <CollapsibleCard title="YouTube" summary={summary.text} tone={summary.tone}>
      <Field label="Stream to YouTube">
        <Toggle value={s.streamYoutubeEnabled} onChange={(v) => save({ streamYoutubeEnabled: v })} />
      </Field>

      <div className="flex flex-col gap-3 rounded-md border border-theme-border/10 p-3">
        <span className="text-sm font-medium text-theme-text/90">YouTube account</span>
        {yt?.connected ? (
          <>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-emerald-400">● Connected to “{yt.channelTitle}”</span>
              <button type="button" onClick={() => disconnectM.mutate()} className={btnSecondary}>
                Disconnect
              </button>
            </div>
            <Field
              label="Who can watch"
              hint="Each stream becomes its own YouTube video with the stream title. Applies from the next stream."
            >
              <select
                className={inputCls}
                value={s.streamYoutubePrivacy}
                onChange={(e) => save({ streamYoutubePrivacy: e.target.value })}
              >
                <option value="public">Public — anyone can find and watch it</option>
                <option value="unlisted">Unlisted — only people with the link</option>
                <option value="private">Private — only you (for testing)</option>
              </select>
            </Field>
          </>
        ) : (
          <>
            {yt?.problem && <div className="text-sm text-red-400">{yt.problem}</div>}
            <div className="text-sm text-theme-text-dim">
              Connect the masjid's YouTube account to choose public, unlisted or private here and give every stream
              its own title. Without it, YouTube uses the stream key below and the settings in YouTube Studio.
            </div>
            <details className="text-sm text-theme-text-dim">
              <summary className="cursor-pointer font-medium text-theme-text/90">
                One-time setup in Google Cloud (about 10 minutes)
              </summary>
              <ol className="mt-2 list-decimal space-y-1.5 pl-5">
                <li>
                  Open console.cloud.google.com with the Google account that manages the channel and create a project
                  (any name, e.g. “Masjid stream”).
                </li>
                <li>APIs &amp; Services → Library → “YouTube Data API v3” → Enable.</li>
                <li>
                  OAuth consent screen (Google Auth Platform): choose <b>External</b>, give it a name and your email.
                  For this YouTube connection, Google limits Testing access to 7 days. Check <b>Audience</b> and
                  reconnect after publishing the app.
                </li>
                <li>
                  Clients → Create client → Application type <b>Desktop app</b> → Create. Copy the Client ID and Client
                  secret into the boxes below and Save.
                </li>
                <li>
                  Press Connect, sign in, and pick the masjid's channel. Google will say it hasn't verified the app:
                  choose Advanced → Go to (your app name), and allow access.
                </li>
                <li>The channel must be allowed to live stream (youtube.com/features; takes up to 24 hours the first time).</li>
              </ol>
            </details>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="OAuth client ID">
                <input
                  className={cn(inputCls, 'font-mono text-xs')}
                  value={clientId}
                  autoComplete="off"
                  onChange={(e) => setClientId(e.target.value)}
                />
              </Field>
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-theme-text-dim">OAuth client secret</span>
                <div className="flex gap-2">
                  <input
                    className={cn(inputCls, 'flex-1 font-mono text-xs')}
                    type={showSecret ? 'text' : 'password'}
                    value={secret}
                    autoComplete="off"
                    onChange={(e) => setSecret(e.target.value)}
                    aria-label="OAuth client secret"
                  />
                  <button type="button" onClick={() => setShowSecret((v) => !v)} className={btnSecondary}>
                    {showSecret ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => saveClientM.mutate()}
                disabled={!clientDirty || saveClientM.isPending}
                className={btnSecondary}
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => connectM.mutate()}
                disabled={!clientSaved || clientDirty || connectM.isPending}
                className={btnPrimary}
              >
                {yt?.problem ? 'Connect again' : 'Connect YouTube account'}
              </button>
            </div>
            {signingIn && (
              <div className="flex flex-col gap-2 rounded-md bg-theme-bg/60 p-3 text-sm text-theme-text-dim">
                <span>
                  Finish signing in on the Google tab. On the display PC that tab ends with “YouTube connected” and this
                  page updates by itself. On another computer, the last page won't load (“This site can't be reached”) —
                  that's expected: copy its whole address from the address bar and paste it here.
                </span>
                <div className="flex gap-2">
                  <input
                    className={cn(inputCls, 'flex-1 font-mono text-xs')}
                    value={pasted}
                    placeholder="http://127.0.0.1:4000/api/youtube/callback?state=…&code=…"
                    onChange={(e) => setPasted(e.target.value)}
                    aria-label="Address of the page that didn't load"
                  />
                  <button
                    type="button"
                    onClick={() => finishM.mutate()}
                    disabled={!pasted.trim() || finishM.isPending}
                    className={btnPrimary}
                  >
                    Finish
                  </button>
                </div>
              </div>
            )}
          </>
        )}
        {result && <span className={resultCls(result)}>{result}</span>}
      </div>

      <details className="flex flex-col gap-3" open={!yt?.connected && !!s.streamYoutubeKey}>
        <summary className="cursor-pointer text-sm font-medium text-theme-text/90">
          {yt?.connected ? 'Stream key (only used if creating the broadcast fails)' : 'Or use a stream key instead'}
        </summary>
        <div className="mt-3 flex flex-col gap-3">
          <div className="text-xs text-theme-text-dim/70">
            YouTube Studio → Create → Go live → Stream. Copy the Stream URL and Stream key. The default key stays the
            same every time, but YouTube then reuses the title, description and thumbnail of your last stream: change
            them in YouTube Studio before going live, or connect the account above so each stream gets the title set
            here.
          </div>
          <StreamKeyFields s={s} urlKey="streamYoutubeUrl" keyKey="streamYoutubeKey" />
        </div>
      </details>
    </CollapsibleCard>
  );
}

function FacebookCard({ s, save, st }: { s: SettingsState; save: SaveFn; st?: StreamStatus }) {
  const qc = useQueryClient();
  const fb = st?.facebook;
  const [appId, setAppId] = useState(s.facebookAppId);
  const [secret, setSecret] = useState(s.facebookAppSecret);
  const [showSecret, setShowSecret] = useState(false);
  const [token, setToken] = useState('');
  const [pages, setPages] = useState<{ id: string; name: string }[]>();
  const [result, setResult] = useState<string>();

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['admin-settings'] });
    qc.invalidateQueries({ queryKey: ['admin-stream'] });
  };
  const connected = (pageName: string) => {
    setResult(`✓ Connected to the Page “${pageName}”`);
    setToken('');
    setPages(undefined);
    refresh();
  };
  const saveAppM = useMutation({
    mutationFn: () => api.adminPutSettings({ facebookAppId: appId, facebookAppSecret: secret }),
    onMutate: () => setResult(undefined),
    onSuccess: () => {
      setResult('✓ Saved');
      refresh();
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const connectM = useMutation({
    mutationFn: () => api.adminFacebookConnect(token),
    onMutate: () => {
      setResult(undefined);
      setPages(undefined);
    },
    onSuccess: (r) => {
      if ('choose' in r) {
        setPages(r.choose);
        setToken('');
      } else connected(r.pageName);
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const chooseM = useMutation({
    mutationFn: (pageId: string) => api.adminFacebookChoosePage(pageId),
    onMutate: () => setResult(undefined),
    onSuccess: (r) => connected(r.pageName),
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const disconnectM = useMutation({
    mutationFn: () => api.adminFacebookDisconnect(),
    onMutate: () => setResult(undefined),
    onSuccess: refresh,
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });

  const appDirty = appId !== s.facebookAppId || secret !== s.facebookAppSecret;
  const appSaved = !!s.facebookAppId && !!s.facebookAppSecret;

  const summary = !s.streamFacebookEnabled
    ? { text: 'Off', tone: 'off' as const }
    : fb?.problem
      ? { text: 'Facebook no longer accepts the connection: connect again', tone: 'bad' as const }
      : fb?.connected
      ? { text: `Linked to “${fb.pageName ?? 'your Page'}”`, tone: 'ok' as const }
      : s.streamFacebookKey
        ? { text: 'Stream key saved · press Go live in Live Producer each time', tone: 'ok' as const }
        : { text: 'Not set up yet', tone: 'bad' as const };

  return (
    <CollapsibleCard title="Facebook Page" summary={summary.text} tone={summary.tone}>
      <Field label="Stream to Facebook">
        <Toggle value={s.streamFacebookEnabled} onChange={(v) => save({ streamFacebookEnabled: v })} />
      </Field>

      <div className="flex flex-col gap-3 rounded-md border border-theme-border/10 p-3">
        <span className="text-sm font-medium text-theme-text/90">Facebook Page</span>
        {fb?.connected ? (
          <>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-emerald-400">● Connected to the Page “{fb.pageName}”</span>
              <button
                type="button"
                onClick={() => disconnectM.mutate()}
                disabled={disconnectM.isPending}
                className={btnSecondary}
              >
                Disconnect
              </button>
            </div>
            <div className="text-sm text-theme-text-dim">
              ManarahScreen requests a live video with the stream title and second line. Check the Facebook row
              under Go live for the Page post and its link.
            </div>
          </>
        ) : (
          <>
            {fb?.problem && <div className="text-sm text-red-400">{fb.problem}</div>}
            <div className="text-sm text-theme-text-dim">
              Connect the masjid's Page so each stream goes live there by itself, with its title. You sign in with
              your own Facebook account (the one that manages the Page). Only the Page's access is kept on the display
              PC: it can't post to your profile, and you can remove it any time in Facebook → Settings → Business
              integrations.
            </div>
            <details className="text-sm text-theme-text-dim">
              <summary className="cursor-pointer font-medium text-theme-text/90">
                One-time setup at Meta (about 10 minutes)
              </summary>
              <ol className="mt-2 list-decimal space-y-1.5 pl-5">
                <li>
                  Open developers.facebook.com and log in with your Facebook account (the one that manages the Page).
                  If asked, register as a developer.
                </li>
                <li>
                  My Apps → <b>Create app</b>. Name it (e.g. “Masjid Stream”; Meta doesn't allow “Facebook” or “FB” in
                  the name) → Next. Use cases: <b>Other</b> (at the bottom) → Next. App type: <b>Business</b> → Next.
                  Business portfolio: <b>I don't want to connect a business portfolio yet</b> → Create app.
                </li>
                <li>
                  App settings → <b>Basic</b>: copy the <b>App ID</b> and <b>App secret</b> into the boxes below and
                  Save. On Meta's page, also fill in a <b>Privacy policy URL</b> (any page of the masjid's website) and a{' '}
                  <b>Category</b>, then Save changes.
                </li>
                <li>
                  Switch <b>App mode</b> (top of the app's page) from Development to <b>Live</b>. Check the post audience
                  from a viewer account. If Meta asks for more first (an icon, a data deletion URL), add them on
                  the same Basic page; the privacy page's address works for the data deletion URL.
                </li>
                <li>
                  Open <b>Graph API Explorer</b> (developers.facebook.com/tools/explorer). Meta App: your app. User or
                  Page: <b>Get User Access Token</b>. Add the permissions pages_show_list, pages_read_engagement,
                  pages_manage_posts, business_management, and publish_video if it's in the list. Press{' '}
                  <b>Generate Access Token</b>, continue as yourself, tick the masjid's Page (and its business, if
                  asked), and save.
                </li>
                <li>
                  Copy the token (it starts with EAA), paste it below and press Connect. That token only lasts an hour
                  or two: the display PC swaps it right away for the Page's own token, which doesn't expire.
                </li>
                <li>
                  Facebook only lets apps go live on a Page with at least 100 followers, from an account that's at
                  least 60 days old.
                </li>
              </ol>
            </details>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="App ID">
                <input
                  className={cn(inputCls, 'font-mono text-xs')}
                  value={appId}
                  autoComplete="off"
                  onChange={(e) => setAppId(e.target.value)}
                />
              </Field>
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-theme-text-dim">App secret</span>
                <div className="flex gap-2">
                  <input
                    className={cn(inputCls, 'flex-1 font-mono text-xs')}
                    type={showSecret ? 'text' : 'password'}
                    value={secret}
                    autoComplete="off"
                    onChange={(e) => setSecret(e.target.value)}
                    aria-label="App secret"
                  />
                  <button type="button" onClick={() => setShowSecret((v) => !v)} className={btnSecondary}>
                    {showSecret ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>
            </div>
            <div>
              <button
                type="button"
                onClick={() => saveAppM.mutate()}
                disabled={!appDirty || saveAppM.isPending}
                className={btnSecondary}
              >
                Save
              </button>
            </div>
            <Field label="Access token from the Graph API Explorer">
              <textarea
                className={cn(inputCls, 'h-20 font-mono text-xs')}
                value={token}
                autoComplete="off"
                spellCheck={false}
                placeholder={appSaved ? 'EAA…' : 'Save the App ID and App secret first'}
                disabled={!appSaved || appDirty}
                onChange={(e) => setToken(e.target.value)}
              />
            </Field>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => connectM.mutate()}
                disabled={!appSaved || appDirty || !token.trim() || connectM.isPending}
                className={btnPrimary}
              >
                {connectM.isPending ? 'Connecting…' : fb?.problem ? 'Connect again' : 'Connect Facebook Page'}
              </button>
            </div>
            {pages && (
              <div className="flex flex-col gap-2 rounded-md bg-theme-bg/60 p-3 text-sm text-theme-text-dim">
                <span>You manage more than one Page. Which one should the stream go to?</span>
                <div className="flex flex-wrap gap-2">
                  {pages.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => chooseM.mutate(p.id)}
                      disabled={chooseM.isPending}
                      className={btnSecondary}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
        {result && <span className={resultCls(result)}>{result}</span>}
      </div>

      <details className="flex flex-col gap-3" open={!fb?.connected && !!s.streamFacebookKey}>
        <summary className="cursor-pointer text-sm font-medium text-theme-text/90">
          {fb?.connected ? 'Stream key (only used if creating the live video fails)' : 'Or use a stream key instead'}
        </summary>
        <div className="mt-3 flex flex-col gap-3">
          <div className="text-xs text-theme-text-dim/70">
            facebook.com/live/producer → choose your Page → Streaming software. Turn on “Persistent stream key” under
            Advanced settings so the key stays the same, then copy the Server URL and Stream key below.{' '}
            <b>With a key, Facebook doesn't publish by itself:</b> each time, once the stream has started, open Live
            Producer (the preview appears there within a minute) and press <b>Go live</b>. The post's title is set
            there too.
          </div>
          <StreamKeyFields s={s} urlKey="streamFacebookUrl" keyKey="streamFacebookKey" />
        </div>
      </details>
    </CollapsibleCard>
  );
}

function StreamKeyFields({
  s,
  urlKey,
  keyKey,
}: {
  s: SettingsState;
  urlKey: 'streamYoutubeUrl' | 'streamFacebookUrl';
  keyKey: 'streamYoutubeKey' | 'streamFacebookKey';
}) {
  const qc = useQueryClient();
  const [url, setUrl] = useState(s[urlKey]);
  const [key, setKey] = useState(s[keyKey]);
  const [showKey, setShowKey] = useState(false);
  const [result, setResult] = useState<string>();
  const saveM = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api.adminPutSettings(patch),
    onMutate: () => setResult(undefined),
    onSuccess: () => {
      setResult('✓ Saved');
      qc.invalidateQueries({ queryKey: ['admin-settings'] });
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const dirty = url !== s[urlKey] || key !== s[keyKey];

  return (
    <>
      <Field label="Server URL">
        <input className={inputCls} value={url} onChange={(e) => setUrl(e.target.value)} />
      </Field>
      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-theme-text-dim">Stream key</span>
        <div className="flex gap-2">
          <input
            className={cn(inputCls, 'flex-1 font-mono')}
            type={showKey ? 'text' : 'password'}
            value={key}
            autoComplete="off"
            onChange={(e) => setKey(e.target.value)}
            aria-label="Stream key"
          />
          <button type="button" onClick={() => setShowKey((v) => !v)} className={btnSecondary}>
            {showKey ? 'Hide' : 'Show'}
          </button>
        </div>
        <span className="text-xs text-theme-text-dim/70">
          Kept on the display PC only. Anyone with this key can stream to your channel.
        </span>
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => saveM.mutate({ [urlKey]: url, [keyKey]: key })}
          disabled={!dirty || saveM.isPending}
          className={btnPrimary}
        >
          Save
        </button>
        {result && <span className={resultCls(result)}>{result}</span>}
        <span className="text-xs text-theme-text-dim/70">Changes apply the next time the stream starts.</span>
      </div>
    </>
  );
}

function useWebsiteStream() {
  return useQuery({
    queryKey: ['admin-website-stream'],
    queryFn: () => api.adminWebsiteStream(),
    refetchInterval: 5_000,
  });
}

/** How the check-ins with the website are going. */
function websiteCheck(ws?: WebsiteStreamStatus): { tone: 'ok' | 'wait' | 'bad' | 'off'; summary: string; text: string } {
  const ago = (ms: number) => `${fmtDuration(Math.max(0, Date.now() - ms) / 1000)} ago`;
  if (!ws) return { tone: 'wait', summary: '', text: 'Checking…' };
  if (!ws.configured) return { tone: 'off', summary: 'Off', text: 'Off: paste the key from the website below.' };
  if (ws.error) {
    return {
      tone: 'bad',
      summary: ws.keyRejected ? 'The website refused the key' : 'Last check failed',
      text: ws.lastOkAt ? `${ws.error} Last good check: ${ago(ws.lastOkAt)}.` : ws.error,
    };
  }
  if (ws.lastOkAt) {
    return {
      tone: 'ok',
      summary: ws.enabled ? 'Connected' : 'Connected · control switched off',
      text: `Connected · last check ${ago(ws.lastOkAt)}. Checks every 15 seconds.`,
    };
  }
  return { tone: 'wait', summary: 'Checking…', text: 'Checking…' };
}

const REQUEST_ACTIONS: Record<string, string> = { start: 'Go live', stop: 'Stop' };

/**
 * Requests made on the masjid website: admins ask Muse (in WhatsApp) to start
 * or stop the stream, or to schedule one, and this PC picks them up.
 */
function WebsiteRequestsCard({ s, save }: { s: SettingsState; save: SaveFn }) {
  const qc = useQueryClient();
  const ws = useWebsiteStream().data;
  const [key, setKey] = useState(s.websiteStreamKey);
  const [url, setUrl] = useState(s.websiteStreamUrl);
  const [showKey, setShowKey] = useState(false);
  const [result, setResult] = useState<string>();
  const saveM = useMutation({
    mutationFn: () => api.adminPutSettings({ websiteStreamKey: key, websiteStreamUrl: url }),
    onMutate: () => setResult(undefined),
    onSuccess: () => {
      setResult('✓ Saved');
      qc.invalidateQueries({ queryKey: ['admin-settings'] });
      // The first check-in with the new key follows straight away.
      setTimeout(() => qc.invalidateQueries({ queryKey: ['admin-website-stream'] }), 2_000);
    },
    onError: (e: Error) => setResult(`✗ ${e.message}`),
  });
  const dirty = key.trim() !== s.websiteStreamKey || url.trim() !== s.websiteStreamUrl;
  const check = websiteCheck(ws);

  return (
    <CollapsibleCard title="Website requests (Muse)" summary={check.summary} tone={check.tone === 'ok' && ws?.enabled ? 'ok' : check.tone === 'bad' ? 'bad' : 'off'}>
      <div className="text-sm text-theme-text-dim">
        Admins can ask Muse in WhatsApp to start or stop the stream, or to schedule one, from anywhere. The website keeps
        those requests; this PC checks for them every 15 seconds and tells the website how the stream is going. A start or
        stop from the website works like pressing Go live or Stop here. Streams scheduled there show under Stream schedule,
        and still start and stop on time if the website or the internet is down.
      </div>
      <Field
        label="Allow starting, stopping and scheduling the stream from the website"
        hint="When off, this PC still tells the website how the stream is going, but refuses start and stop requests straight away (they never run later) and doesn't follow streams scheduled there."
      >
        <Toggle value={s.websiteStreamEnabled} onChange={(v) => save({ websiteStreamEnabled: v })} />
      </Field>
      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-theme-text-dim">Screen computer key</span>
        <div className="flex gap-2">
          <input
            className={cn(inputCls, 'flex-1 font-mono')}
            type={showKey ? 'text' : 'password'}
            value={key}
            autoComplete="new-password"
            placeholder="micscreen_…"
            onChange={(e) => setKey(e.target.value)}
            aria-label="Screen computer key"
          />
          <button type="button" onClick={() => setShowKey((v) => !v)} className={btnSecondary}>
            {showKey ? 'Hide' : 'Show'}
          </button>
        </div>
        <span className="text-xs text-theme-text-dim/70">
          Create it on the website: Admin → Settings → Muse → Screen computer (it's shown only once there). Kept on the
          display PC only. Without a key, this PC doesn't contact the website at all.
        </span>
      </div>
      <details className="flex flex-col gap-2">
        <summary className="cursor-pointer text-sm text-theme-text-dim">Website address</summary>
        <input
          className={cn(inputCls, 'mt-2 w-full font-mono text-xs')}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-label="Website address"
        />
      </details>
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => saveM.mutate()} disabled={!dirty || saveM.isPending} className={btnPrimary}>
          Save
        </button>
        {result && <span className={resultCls(result)}>{result}</span>}
      </div>
      <div className="flex flex-col gap-2 rounded-md border border-theme-border/10 bg-theme-bg/50 p-3 text-sm">
        <StatusRow tone={check.tone} label="Website" text={check.text} />
        {ws?.configured && !ws.enabled && (
          <StatusRow
            tone="off"
            label="Control"
            text="Switched off: requests from the website are refused, and streams scheduled there don't start."
          />
        )}
        {ws?.scheduleOff && (
          <StatusRow
            tone="wait"
            label="Schedule"
            text="The stream schedule is switched off, so streams scheduled on the website won't start. Turn it on under Stream schedule."
          />
        )}
        {ws && ws.recent.length > 0 && (
          <div className="flex flex-col gap-1 pt-1">
            <span className="font-medium text-theme-text-dim">Recent requests</span>
            {ws.recent.map((r) => (
              <span key={String(r.id)} className={r.status === 'failed' ? 'text-red-400' : 'text-theme-text-dim'}>
                {fmtWhen(r.at, s.timezone)} · {REQUEST_ACTIONS[r.action] ?? r.action}
                {r.title ? ` “${r.title}”` : ''}
                {r.requestedBy ? ` by ${r.requestedBy}` : ''}
                {r.message ? ` — ${r.message}` : ''}
              </span>
            ))}
          </div>
        )}
      </div>
    </CollapsibleCard>
  );
}

function fmtDuration(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const r = total % 60;
  return r ? `${m} min ${r}s` : `${m} min`;
}

/** Level bar range, dBFS. */
const METER_FLOOR_DB = -80;

function SmartSwitchCard({ s, save }: { s: SettingsState; save: SaveFn }) {
  const statusQ = useQuery({
    queryKey: ['admin-smart-switch'],
    queryFn: () => api.adminSmartSwitch(),
    refetchInterval: 2_000,
    enabled: s.smartSwitchEnabled,
  });
  const displays = statusQ.data?.displays ?? [];
  const pct = (db: number) =>
    `${Math.max(0, Math.min(100, ((db - METER_FLOOR_DB) / -METER_FLOOR_DB) * 100))}%`;

  return (
    <Card title="Smart switch">
      <Field
        label="Switch to the live feed when the mic is in use"
        hint="While this is on, the display listens to its audio input (the imam's mic) the whole time. Only the loudness is measured, on the display PC — nothing is recorded or sent anywhere. During a schedule slot the schedule decides; outside the slots the smart switch does. Pressing the Live button doesn't turn it off, it just restarts its timers."
      >
        <Toggle value={s.smartSwitchEnabled} onChange={(v) => save({ smartSwitchEnabled: v })} />
      </Field>
      <Field
        label={`Switch to live after ${fmtDuration(s.smartSwitchSoundSeconds)} of sound`}
        hint="Pauses shorter than 10 seconds still count as talking."
      >
        <input
          type="range"
          min={10}
          max={600}
          step={10}
          value={s.smartSwitchSoundSeconds}
          onChange={(e) => save({ smartSwitchSoundSeconds: Number(e.target.value) })}
        />
      </Field>
      <Field label={`Back to the slides after ${fmtDuration(s.smartSwitchSilenceSeconds)} of silence`}>
        <input
          type="range"
          min={30}
          max={1800}
          step={30}
          value={s.smartSwitchSilenceSeconds}
          onChange={(e) => save({ smartSwitchSilenceSeconds: Number(e.target.value) })}
        />
      </Field>
      <Field
        label={`Counts as sound from ${s.smartSwitchThresholdDb} dB`}
        hint="Set it between the level shown below while the mic is off and while someone is talking."
      >
        <input
          type="range"
          min={-80}
          max={-10}
          step={1}
          value={s.smartSwitchThresholdDb}
          onChange={(e) => save({ smartSwitchThresholdDb: Number(e.target.value) })}
        />
      </Field>

      {s.smartSwitchEnabled && (
        <div className="flex flex-col gap-3 rounded-md border border-theme-border/10 bg-theme-bg/50 p-3 text-sm">
          <span className="font-medium text-theme-text-dim">What the display hears</span>
          {displays.length === 0 && (
            <span className="text-theme-text-dim/70">
              No display is listening yet. Open the display page — it starts listening within a few
              seconds.
            </span>
          )}
          {displays.map((d) => (
            <div key={d.id} className="flex flex-col gap-1.5">
              {d.status === 'listening' && d.level !== undefined ? (
                <>
                  <div className="relative h-2 overflow-hidden rounded-full bg-theme-border/10">
                    <div
                      className={cn(
                        'h-full rounded-full transition-[width] duration-300',
                        d.level >= s.smartSwitchThresholdDb ? 'bg-theme-accent' : 'bg-theme-text-dim/40',
                      )}
                      style={{ width: pct(d.level) }}
                    />
                    <div
                      className="absolute inset-y-0 w-0.5 bg-theme-text"
                      style={{ left: pct(s.smartSwitchThresholdDb) }}
                      title="Threshold"
                    />
                  </div>
                  <span className="tabular-nums text-theme-text/90">
                    {d.level} dB ·{' '}
                    {d.soundFor
                      ? `sound for ${fmtDuration(d.soundFor)}`
                      : `silent for ${fmtDuration(d.silentFor ?? 0)}`}
                    {d.ageSeconds > 10 && (
                      <span className="text-red-400"> · no report for {d.ageSeconds}s</span>
                    )}
                  </span>
                </>
              ) : (
                <span className="text-red-400">
                  {d.status === 'needs-permission'
                    ? 'Waiting for microphone permission — allow it in Chrome on the display PC.'
                    : d.message ?? 'Not listening.'}
                </span>
              )}
            </div>
          ))}
          {statusQ.data && (
            <span className="text-xs text-theme-text-dim/70">
              Feed is {statusQ.data.liveMode ? 'live' : 'on slides'} (last switched by{' '}
              {statusQ.data.liveModeSource === 'manual'
                ? 'the button'
                : statusQ.data.liveModeSource === 'schedule'
                  ? 'the schedule'
                  : 'the smart switch'}
              ).
            </span>
          )}
        </div>
      )}
    </Card>
  );
}

function PrayerTab({ s, save }: { s: SettingsState; save: SaveFn }) {
  return (
    <>
      <Card title="Prayer table">
        <Field label="Show Sunrise row">
          <Toggle value={s.showSunrise} onChange={(v) => save({ showSunrise: v })} />
        </Field>
        <Field label="Jumu'ah count">
          <select
            className={inputCls}
            value={s.jumuahCount}
            onChange={(e) => save({ jumuahCount: Number(e.target.value) })}
          >
            <option value={1}>1</option>
            <option value={2}>2</option>
            <option value={3}>3</option>
          </select>
        </Field>
      </Card>

      <Card title="Countdown overlays">
        <Field
          label={`Show overlay when next Adhan is ≤ ${s.adhanCountdownSeconds}s away`}
          hint="Full-screen overlay. Default 60 seconds."
        >
          <input
            type="range"
            min={15}
            max={600}
            step={15}
            value={s.adhanCountdownSeconds}
            onChange={(e) => save({ adhanCountdownSeconds: Number(e.target.value) })}
          />
        </Field>
        <PreviewButton mode="countdown" label="Preview Adhan countdown" />

        <div className="border-t border-theme-border/10 pt-4">
          <Field
            label={
              s.iqamahCountdownSeconds > 0
                ? `Show overlay when Iqama is ≤ ${s.iqamahCountdownSeconds}s away`
                : 'Iqama countdown: off'
            }
            hint="Same overlay, counting down to Iqama with a straighten-the-rows reminder. Default 50 seconds; drag to 0 to turn it off."
          >
            <input
              type="range"
              min={0}
              max={300}
              step={5}
              value={s.iqamahCountdownSeconds}
              onChange={(e) => save({ iqamahCountdownSeconds: Number(e.target.value) })}
            />
          </Field>
          <PreviewButton mode="iqamah" label="Preview Iqama countdown" />
        </div>
      </Card>

      <Card title="Time for Duha (post-Sunrise) counter">
        <Field
          label={`Duration: ${s.sunriseCounterMinutes} minutes`}
          hint="Card with circular progress shown after Sunrise. Also drives the Duha time on the prayer table."
        >
          <input
            type="range"
            min={5}
            max={45}
            step={1}
            value={s.sunriseCounterMinutes}
            onChange={(e) => save({ sunriseCounterMinutes: Number(e.target.value) })}
          />
        </Field>
        <Field label="Label text">
          <input
            className={inputCls}
            value={s.sunriseCounterLabel}
            onChange={(e) => save({ sunriseCounterLabel: e.target.value })}
          />
        </Field>
        <Field label="Position">
          <select
            className={inputCls}
            value={s.sunriseCounterPosition}
            onChange={(e) => save({ sunriseCounterPosition: e.target.value })}
          >
            <option value="slide-area">Slide area (large takeover)</option>
            <option value="top-banner">Top banner (over slides)</option>
            <option value="sidebar-inline">Sidebar inline</option>
          </select>
        </Field>
        <PreviewButton
          mode="sunrise"
          label="Preview Duha countdown"
          hint="Capped to 60s for preview."
        />
      </Card>

      <Card title="Sidebar-right font sizes">
        <div className="text-xs text-theme-text-dim/70">
          Multiplier on the baseline size for each block in the right sidebar. 1.00 is the
          built-in default; lower for cramped screens, higher for big monitors.
        </div>
        <FontScaleSlider
          label="Prayer + Iqama"
          value={s.fontScalePrayer}
          onChange={(v) => save({ fontScalePrayer: v })}
        />
        <FontScaleSlider
          label="Main clock"
          value={s.fontScaleClock}
          onChange={(v) => save({ fontScaleClock: v })}
        />
        <FontScaleSlider
          label="Jumu'ah"
          value={s.fontScaleJumuah}
          onChange={(v) => save({ fontScaleJumuah: v })}
        />
        <FontScaleSlider
          label="Time for next prayer"
          value={s.fontScaleNextPrayer}
          onChange={(v) => save({ fontScaleNextPrayer: v })}
        />
      </Card>

      <Card title="Dim after Iqama">
        <Field
          label={`Dim duration: ${s.dimMinutes} min`}
          hint="Keeps slides dark for this many minutes after each Iqama; prayer sidebar stays visible."
        >
          <input
            type="range"
            min={1}
            max={30}
            step={1}
            value={s.dimMinutes}
            onChange={(e) => save({ dimMinutes: Number(e.target.value) })}
          />
        </Field>
        <Field label={`Dim opacity: ${Math.round(s.dimOpacity * 100)}%`}>
          <input
            type="range"
            min={0.5}
            max={0.98}
            step={0.02}
            value={s.dimOpacity}
            onChange={(e) => save({ dimOpacity: Number(e.target.value) })}
          />
        </Field>
        <PreviewButton mode="dim" label="Preview dim overlay" hint="30s preview." />
      </Card>

      <Card title="Adhkar after prayer">
        <Field
          label="Show adhkar when the dim ends"
          hint="Once the post-Iqama dim window finishes, the slide area shows the adhkar recited after salah (استغفار، اللهم أنت السلام، التسبيح والتحميد والتكبير)."
        >
          <Toggle
            value={s.postPrayerAdhkarEnabled}
            onChange={(value) => save({ postPrayerAdhkarEnabled: value })}
          />
        </Field>
        <Field
          label={`Adhkar duration: ${s.postPrayerAdhkarMinutes} min`}
          hint={`Runs from Iqama + ${s.dimMinutes} min (end of dim) to Iqama + ${
            s.dimMinutes + s.postPrayerAdhkarMinutes
          } min, cycling through each dhikr.`}
        >
          <input
            type="range"
            min={1}
            max={30}
            step={1}
            value={s.postPrayerAdhkarMinutes}
            disabled={!s.postPrayerAdhkarEnabled}
            onChange={(e) => save({ postPrayerAdhkarMinutes: Number(e.target.value) })}
          />
        </Field>
        <AdhkarEditor s={s} save={save} />
        <PreviewButton mode="adhkar" label="Preview adhkar" hint="90s preview." />
      </Card>
    </>
  );
}

const EMPTY_DHIKR: PostPrayerDhikr = {
  arabic: '',
  transliteration: '',
  translation: '',
  source: '',
  palette: DEFAULT_ADHKAR_PALETTE,
};

function AdhkarEditor({ s, save }: { s: SettingsState; save: SaveFn }) {
  const savedItems = useMemo(
    () => (s.postPrayerAdhkarItems?.length ? s.postPrayerAdhkarItems : DEFAULT_POST_PRAYER_ADHKAR),
    [s.postPrayerAdhkarItems],
  );
  const savedTitle = s.postPrayerAdhkarTitle || DEFAULT_ADHKAR_TITLE;

  const [items, setItems] = useState<PostPrayerDhikr[]>(savedItems);
  const [title, setTitle] = useState(savedTitle);
  const [edited, setEdited] = useState(false);
  const editedRef = useRef(false);

  // Adopt server values unless the admin has edits in flight (any save on this
  // page refetches the settings).
  useEffect(() => {
    if (editedRef.current) return;
    setItems(savedItems);
    setTitle(savedTitle);
  }, [savedItems, savedTitle]);

  const markEdited = () => {
    editedRef.current = true;
    setEdited(true);
  };
  const update = (index: number, patch: Partial<PostPrayerDhikr>) => {
    markEdited();
    setItems((prev) => prev.map((it, i) => (i === index ? { ...it, ...patch } : it)));
  };
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    markEdited();
    setItems((prev) => {
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const commit = () => {
    const cleaned = items
      .map((it) => ({
        arabic: it.arabic.trim(),
        transliteration: it.transliteration?.trim() || undefined,
        translation: it.translation?.trim() || undefined,
        source: it.source?.trim() || undefined,
        palette: it.palette ?? DEFAULT_ADHKAR_PALETTE,
      }))
      .filter((it) => it.arabic);
    editedRef.current = false;
    setEdited(false);
    setItems(cleaned.length ? cleaned : DEFAULT_POST_PRAYER_ADHKAR);
    save({ postPrayerAdhkarTitle: title.trim(), postPrayerAdhkarItems: cleaned });
  };

  return (
    <div className="flex flex-col gap-3 border-t border-theme-border/10 pt-4">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-theme-text-dim">
          Adhkar text ({items.length})
        </span>
        {edited && <span className="text-xs font-semibold text-theme-accent">Unsaved changes</span>}
      </div>

      <Field label="Header shown above every dhikr">
        <input
          className={inputCls}
          value={title}
          onChange={(e) => {
            markEdited();
            setTitle(e.target.value);
          }}
          placeholder={DEFAULT_ADHKAR_TITLE}
        />
      </Field>

      {items.map((item, i) => (
        <div
          key={i}
          className="flex flex-col gap-2 rounded-lg border border-theme-border/10 bg-theme-bg/40 p-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-theme-text-dim">
              Dhikr {i + 1}
            </span>
            <div className="flex items-center gap-1">
              <IconBtn label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                ↑
              </IconBtn>
              <IconBtn
                label="Move down"
                disabled={i === items.length - 1}
                onClick={() => move(i, 1)}
              >
                ↓
              </IconBtn>
              <button
                type="button"
                onClick={() => {
                  markEdited();
                  setItems((prev) => prev.filter((_, idx) => idx !== i));
                }}
                className="rounded-md border border-red-500/30 px-2 py-1 text-xs font-medium text-red-400 hover:bg-red-500/10"
              >
                Remove
              </button>
            </div>
          </div>
          <textarea
            className={`${inputCls} min-h-[5rem] font-arabic text-xl leading-loose`}
            dir="rtl"
            lang="ar"
            rows={3}
            placeholder="النص العربي"
            value={item.arabic}
            onChange={(e) => update(i, { arabic: e.target.value })}
          />
          <input
            className={inputCls}
            placeholder="Transliteration (optional)"
            value={item.transliteration ?? ''}
            onChange={(e) => update(i, { transliteration: e.target.value })}
          />
          <textarea
            className={`${inputCls} min-h-[3.5rem]`}
            rows={2}
            placeholder="English translation (optional)"
            value={item.translation ?? ''}
            onChange={(e) => update(i, { translation: e.target.value })}
          />
          <input
            className={inputCls}
            placeholder="Source, e.g. Muslim 591 (optional)"
            value={item.source ?? ''}
            onChange={(e) => update(i, { source: e.target.value })}
          />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className="text-xs font-medium uppercase tracking-wider text-theme-text-dim">
              Colour
            </span>
            {DHIKR_PALETTE_KEYS.map((key) => {
              const selected = (item.palette ?? DEFAULT_ADHKAR_PALETTE) === key;
              return (
                <button
                  key={key}
                  type="button"
                  title={DHIKR_PALETTES[key].label}
                  aria-label={DHIKR_PALETTES[key].label}
                  aria-pressed={selected}
                  onClick={() => update(i, { palette: key })}
                  className={cn(
                    'h-7 w-7 rounded-full border-2 transition-transform',
                    selected
                      ? 'scale-110 border-theme-accent'
                      : 'border-theme-border/20 hover:scale-105',
                  )}
                  style={{ backgroundImage: DHIKR_PALETTES[key].swatch }}
                />
              );
            })}
            <span className="text-xs text-theme-text-dim/70">
              {DHIKR_PALETTES[item.palette ?? DEFAULT_ADHKAR_PALETTE].label}
            </span>
          </div>
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => {
            markEdited();
            setItems((prev) => [...prev, { ...EMPTY_DHIKR }]);
          }}
          className="rounded-md border border-theme-border/10 px-4 py-2 text-sm font-semibold text-theme-text/90 hover:bg-theme-border/5"
        >
          + Add dhikr
        </button>
        <button
          type="button"
          onClick={commit}
          disabled={!edited}
          className="rounded-md bg-theme-accent px-4 py-2 text-sm font-semibold text-theme-accent-contrast hover:brightness-110 disabled:opacity-40"
        >
          Save adhkar
        </button>
        <button
          type="button"
          onClick={() => {
            markEdited();
            setItems(DEFAULT_POST_PRAYER_ADHKAR);
            setTitle(DEFAULT_ADHKAR_TITLE);
          }}
          className="text-sm text-theme-text-dim underline-offset-4 hover:text-theme-text hover:underline"
        >
          Restore built-in adhkar
        </button>
      </div>

      <div className="text-xs text-theme-text-dim/70">
        Only Arabic is required — a dhikr with an empty Arabic box is dropped on save. Each one
        stays on screen for up to 45s before the next, cycling until the window ends. Removing all
        of them falls back to the two built-in adhkar.
      </div>
    </div>
  );
}

function IconBtn({
  children,
  label,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="rounded-md border border-theme-border/10 px-2 py-1 text-xs text-theme-text-dim hover:bg-theme-border/5 disabled:opacity-30"
    >
      {children}
    </button>
  );
}

function PreviewButton({
  mode,
  label,
  hint,
}: {
  mode: 'countdown' | 'iqamah' | 'sunrise' | 'dim' | 'adhkar' | 'dua';
  label: string;
  hint?: string;
}) {
  const open = () => window.open(`/?test=${mode}`, '_blank', 'noopener');
  return (
    <div className="flex items-center gap-3">
      <button
        type="button"
        onClick={open}
        className="rounded-md border border-theme-accent/40 bg-theme-accent/10 px-3 py-1.5 text-sm font-medium text-theme-accent hover:bg-theme-accent/20"
      >
        {label} ↗
      </button>
      {hint && <span className="text-xs text-theme-text-dim">{hint}</span>}
    </div>
  );
}

function SyncTab({ s, save }: { s: SettingsState; save: SaveFn }) {
  const [lastMsg, setLastMsg] = useState<string>();
  const lastQ = useQuery({
    queryKey: ['admin-last-sync'],
    queryFn: () => api.adminLastSync(),
    refetchInterval: 30_000,
  });
  const syncM = useMutation({
    mutationFn: () => api.adminSyncNow(),
    onSuccess: (r) => {
      setLastMsg(
        r.ok
          ? `Synced ${r.slideCount ?? 0} remote slides · Dua: ${r.dua}`
          : `Sync had errors — prayer: ${r.prayerTimes}, slides: ${r.slides}, dua: ${r.dua}`,
      );
      lastQ.refetch();
    },
  });

  return (
    <>
      <Card title="Sync">
        <Field
          label="Check for new flyers"
          hint="Downloads only flyers that are new or changed, so frequent checks are light. The display picks them up within a minute."
        >
          <select
            className={inputCls}
            value={s.slideSyncMinutes}
            onChange={(e) => save({ slideSyncMinutes: Number(e.target.value) })}
          >
            {[1, 5, 10, 15, 30, 60].map((m) => (
              <option key={m} value={m}>
                Every {m === 60 ? 'hour' : m === 1 ? 'minute' : `${m} minutes`}
              </option>
            ))}
            <option value={0}>Only with the daily sync</option>
          </select>
        </Field>
        <Field
          label="Daily full sync (HH:MM, 24h)"
          hint="Prayer times, flyers and the dua, once per day in server time."
        >
          <input
            className={inputCls}
            value={s.dailySyncTime}
            onChange={(e) => save({ dailySyncTime: e.target.value })}
          />
        </Field>
        <div className="flex items-center gap-3">
          <button
            onClick={() => syncM.mutate()}
            disabled={syncM.isPending}
            className="rounded-md bg-theme-accent px-4 py-2 font-semibold text-theme-accent-contrast hover:brightness-110 disabled:opacity-50"
          >
            {syncM.isPending ? 'Syncing…' : 'Sync now'}
          </button>
          {lastMsg && <span className="text-sm text-theme-text-dim">{lastMsg}</span>}
        </div>
        {(lastQ.data?.last || lastQ.data?.slides) && (
          <div className="rounded-md border border-theme-border/10 bg-theme-bg/50 p-3 text-sm text-theme-text-dim">
            {lastQ.data.slides && (
              <div>
                Flyers last checked: {new Date(lastQ.data.slides.at).toLocaleString()} ·{' '}
                {lastQ.data.slides.error ? (
                  <span className="text-red-400">{lastQ.data.slides.error}</span>
                ) : (
                  <>
                    {lastQ.data.slides.count ?? 0} flyers
                    {lastQ.data.slides.errors.length > 0 && (
                      <span className="text-amber-400"> · {lastQ.data.slides.errors.length} failed to download</span>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        )}
        {lastQ.data?.last && (
          <div className="rounded-md border border-theme-border/10 bg-theme-bg/50 p-3 text-sm text-theme-text-dim">
            <div>Last full sync: {new Date(lastQ.data.last.at).toLocaleString()}</div>
            <div>Prayer times: {lastQ.data.last.prayerTimes}</div>
            <div>Slides: {lastQ.data.last.slides}</div>
            <div>Dua: {lastQ.data.last.dua}</div>
          </div>
        )}
      </Card>
    </>
  );
}

function SlidesTab() {
  const qc = useQueryClient();
  const slidesQ = useQuery({
    queryKey: ['admin-slides'],
    queryFn: () => api.adminSlides(),
    refetchInterval: 15_000,
  });
  const toggleM = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.adminUpdateSlide(id, { enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-slides'] }),
  });
  const durM = useMutation({
    mutationFn: ({ id, duration }: { id: string; duration: number }) =>
      api.adminUpdateSlide(id, { duration }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-slides'] }),
  });
  const reorderM = useMutation({
    mutationFn: (ids: string[]) => api.adminReorderSlides(ids),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-slides'] }),
  });
  const uploadM = useMutation({
    mutationFn: (files: File[]) => api.adminUploadSlides(files),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-slides'] }),
  });
  const deleteM = useMutation({
    mutationFn: (name: string) => api.adminDeleteLocalSlide(name),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-slides'] }),
  });

  const slides = slidesQ.data?.slides ?? [];

  const move = (i: number, dir: -1 | 1) => {
    const arr = [...slides];
    const j = i + dir;
    if (j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    reorderM.mutate(arr.map((x) => x.id));
  };

  return (
    <>
      <Card title="Upload local slides">
        <input
          type="file"
          multiple
          accept="image/*,video/mp4,video/webm"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length) uploadM.mutate(files);
            e.currentTarget.value = '';
          }}
          className="text-theme-text/90"
        />
        <div className="text-xs text-theme-text-dim/70">
          Also any files dropped into the <code className="text-theme-accent">slides/</code> folder
          appear automatically.
        </div>
      </Card>

      <Card title={`Slides (${slides.length})`}>
        <div className="flex flex-col gap-2">
          {slides.map((sl: UnifiedSlide, i: number) => (
            <div
              key={sl.id}
              className="flex items-center gap-3 rounded-lg border border-theme-border/10 bg-theme-bg/60 p-2"
            >
              {sl.kind === 'dua' ? (
                <div className="flex h-16 w-28 shrink-0 items-center justify-center rounded bg-gradient-to-br from-emerald-950 via-emerald-800 to-amber-950 font-arabic text-2xl text-amber-200">
                  دعاء
                </div>
              ) : (
                <img
                  src={sl.url}
                  alt={sl.name}
                  className="h-16 w-28 rounded object-cover"
                />
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-theme-text">{sl.name}</div>
                <div className="text-xs text-theme-text-dim/70">{sl.source}</div>
              </div>
              <label className="flex items-center gap-1 text-xs text-theme-text-dim">
                Seconds
                <input
                  type="number"
                  min={3}
                  max={120}
                  className="w-16 rounded-md border border-theme-border/10 bg-theme-bg px-2 py-1 text-theme-text"
                  value={sl.duration}
                  onChange={(e) =>
                    durM.mutate({ id: sl.id, duration: Number(e.target.value) })
                  }
                />
              </label>
              {sl.source === 'dua' ? (
                <span className="rounded-full bg-emerald-500/10 px-2 py-1 text-xs text-emerald-300">
                  Enabled
                </span>
              ) : (
                <Toggle
                  value={sl.enabled}
                  onChange={(v) => toggleM.mutate({ id: sl.id, enabled: v })}
                />
              )}
              <div className="flex gap-1">
                <button
                  onClick={() => move(i, -1)}
                  className="rounded bg-theme-border/5 px-2 py-1 text-sm text-theme-text/90 hover:bg-theme-border/10"
                >
                  ↑
                </button>
                <button
                  onClick={() => move(i, 1)}
                  className="rounded bg-theme-border/5 px-2 py-1 text-sm text-theme-text/90 hover:bg-theme-border/10"
                >
                  ↓
                </button>
              </div>
              {sl.source === 'local' && (
                <button
                  onClick={() => {
                    if (confirm(`Delete ${sl.name}?`)) {
                      const name = sl.id.slice('local:'.length);
                      deleteM.mutate(name);
                    }
                  }}
                  className="rounded bg-red-500/10 px-2 py-1 text-sm text-red-300 hover:bg-red-500/20"
                >
                  Delete
                </button>
              )}
            </div>
          ))}
          {!slides.length && (
            <div className="rounded-md border border-dashed border-theme-border/10 p-6 text-center text-theme-text-dim/70">
              No slides yet.
            </div>
          )}
        </div>
      </Card>
    </>
  );
}

function SecurityTab() {
  const [oldPin, setOldPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [msg, setMsg] = useState<string>();
  const m = useMutation({
    mutationFn: () => api.adminChangePin(oldPin, newPin),
    onSuccess: () => {
      setMsg('PIN changed');
      setOldPin('');
      setNewPin('');
    },
    onError: (e: Error) => setMsg(e.message),
  });
  return (
    <Card title="Change admin PIN">
      <Field label="Current PIN">
        <input
          type="password"
          className={inputCls}
          value={oldPin}
          onChange={(e) => setOldPin(e.target.value)}
        />
      </Field>
      <Field label="New PIN">
        <input
          type="password"
          className={inputCls}
          value={newPin}
          onChange={(e) => setNewPin(e.target.value)}
        />
      </Field>
      <button
        onClick={() => m.mutate()}
        disabled={newPin.length < 4}
        className="self-start rounded-md bg-theme-accent px-4 py-2 font-semibold text-theme-accent-contrast hover:brightness-110 disabled:opacity-50"
      >
        Change PIN
      </button>
      {msg && <div className="text-sm text-theme-text-dim">{msg}</div>}
    </Card>
  );
}

function FontScaleSlider({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
}) {
  const v = value ?? 1;
  const step = (delta: number) => {
    const next = Math.round((v + delta) * 100) / 100;
    onChange(Math.max(0.6, Math.min(1.8, next)));
  };
  return (
    <Field label={`${label}: ${v.toFixed(2)}×`}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => step(-0.05)}
          className="rounded-md border border-theme-border/10 px-3 py-1 text-sm text-theme-text/90 hover:bg-theme-border/5"
        >
          −
        </button>
        <input
          type="range"
          min={0.6}
          max={1.8}
          step={0.05}
          value={v}
          onChange={(e) => onChange(Number(e.target.value))}
          className="flex-1"
        />
        <button
          type="button"
          onClick={() => step(0.05)}
          className="rounded-md border border-theme-border/10 px-3 py-1 text-sm text-theme-text/90 hover:bg-theme-border/5"
        >
          +
        </button>
        <button
          type="button"
          onClick={() => onChange(1)}
          className="rounded-md border border-theme-border/10 px-2 py-1 text-xs text-theme-text-dim hover:bg-theme-border/5"
          title="Reset to 1.00"
        >
          Reset
        </button>
      </div>
    </Field>
  );
}

function Toggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!value)}
      className={cn(
        'relative inline-flex h-6 w-11 items-center rounded-full transition-colors',
        value ? 'bg-theme-accent' : 'bg-theme-border/10',
      )}
    >
      <span
        className={cn(
          'inline-block h-5 w-5 transform rounded-full bg-theme-accent-contrast transition-transform',
          value ? 'translate-x-5' : 'translate-x-0.5',
        )}
      />
    </button>
  );
}
