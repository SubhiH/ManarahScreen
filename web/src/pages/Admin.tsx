import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';
import { DEFAULT_ADHKAR_TITLE, DEFAULT_POST_PRAYER_ADHKAR } from '@/lib/adhkar';
import {
  DEFAULT_ADHKAR_PALETTE,
  DHIKR_PALETTE_KEYS,
  DHIKR_PALETTES,
} from '@/lib/dhikrPalettes';
import type { LiveSlot, PostPrayerDhikr, UnifiedSlide } from '@/lib/types';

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

type Tab = 'sources' | 'layout' | 'prayer' | 'slides' | 'sync' | 'security';
const TABS: { key: Tab; label: string }[] = [
  { key: 'sources', label: 'Data Sources' },
  { key: 'layout', label: 'Layout' },
  { key: 'prayer', label: 'Prayer Display' },
  { key: 'slides', label: 'Slides' },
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
      <Card title="Daily sync">
        <Field label="Time of day (HH:MM, 24h)" hint="Runs once per day in server time.">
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
        {lastQ.data?.last && (
          <div className="rounded-md border border-theme-border/10 bg-theme-bg/50 p-3 text-sm text-theme-text-dim">
            <div>Last run: {new Date(lastQ.data.last.at).toLocaleString()}</div>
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
