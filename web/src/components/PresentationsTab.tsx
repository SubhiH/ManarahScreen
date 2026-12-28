import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Monitor, Radio } from 'lucide-react';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';
import { onlineView, type PresentationView } from '@/lib/presentation';
import PresentationStage from './PresentationStage';

type Settings = Awaited<ReturnType<typeof api.adminGetSettings>>;
const panel = 'rounded-xl border border-theme-border/10 bg-theme-surface/50 p-5 space-y-5';
const hint = 'text-sm text-theme-text-dim leading-relaxed';

function Choices<T extends string>({ label, value, options, select }: {
  label: string; value: T; options: [T, string][]; select: (value: T) => void;
}) {
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map(([key, text]) => (
          <button key={key} aria-pressed={value === key} onClick={() => select(key)}
            className={cn('rounded-lg border px-3 py-2 text-sm font-medium', value === key
              ? 'border-transparent bg-theme-accent text-theme-bg'
              : 'border-theme-border/15 hover:border-theme-accent')}>
            {text}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export default function PresentationsTab({ s, save }: {
  s: Settings; save: (patch: Record<string, unknown>) => void;
}) {
  const [draft, setDraft] = useState<number>();
  const scale = draft ?? s.presentationScale;
  const commitScale = () => {
    if (draft !== undefined && draft !== s.presentationScale) save({ presentationScale: draft });
    setDraft(undefined);
  };
  const [key, setKey] = useState('');
  const enabled = s.presentationEnabled;
  const status = useQuery({ queryKey: ['presentations'], queryFn: api.adminPresentations,
    refetchInterval: 3000, enabled: enabled && !!s.websiteStreamKey });
  const info = status.data;
  const view: PresentationView = {
    url: '', main: s.presentationMain, corner: s.presentationCorner, scale,
    layout: s.presentationLayout, online: s.presentationOnline,
  };
  const online = onlineView(view) ?? { ...view, main: 'camera', layout: 'full' };
  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <section className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="mb-1 text-lg font-semibold text-theme-accent">Speaker presentations</h2>
            <p className={hint}>Create a talk on the MIC website. The speaker can then show slides from their phone, even when streaming is off.</p>
          </div>
          <button role="switch" aria-checked={enabled} aria-label="Enable presentations"
            onClick={() => save({ presentationEnabled: !enabled })}
            className={cn('flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-semibold',
              enabled ? 'border-theme-accent bg-theme-accent text-theme-bg' : 'border-theme-border/20')}>
            <span className="h-2 w-2 rounded-full bg-current" />{enabled ? 'Enabled' : 'Enable presentations'}
          </button>
        </div>
        {enabled && !s.websiteStreamKey && (
          <form className="space-y-2" onSubmit={e => {
            e.preventDefault();
            // Connecting a PC just for presentations must not grant remote broadcast control.
            save({ websiteStreamKey: key.trim(), websiteStreamEnabled: false });
            setKey('');
          }}>
            <p className={hint}>Get the screen computer key from the website under Admin → Settings → Muse. Connecting here leaves remote streaming control off.</p>
            <input aria-label="Screen computer key" type="password" autoComplete="off" placeholder="Screen computer key"
              value={key} onChange={e => setKey(e.target.value)}
              className="mr-2 rounded-lg border border-theme-border/20 bg-theme-bg p-2" />
            <button className="rounded-lg bg-theme-accent px-3 py-2 text-theme-bg disabled:opacity-40"
              disabled={!key.trim().startsWith('micscreen_')}>Connect website</button>
          </form>
        )}
        {enabled && s.websiteStreamKey && <div className="space-y-2 border-t border-theme-border/10 pt-3 text-sm">
          <p role="status" className={info?.connected && !info.error && !status.isError ? 'text-emerald-400' : 'text-amber-400'}>
            {status.isError ? 'Could not reach the display PC.' : info?.error ??
              (info?.connected ? 'Speaker remote connected' : 'Connecting to the speaker remote…')}
          </p>
          {info?.talks.map(t => (
            <div key={t.id} className="flex flex-wrap justify-between gap-2">
              <strong>{t.title}</strong>
              <span className="text-theme-text-dim">{t.state === 'live' ? `Showing slide ${t.slide} of ${t.pages}`
                : t.state === 'ended' ? 'Ended' : t.processing ? 'Preparing slides…' : t.pages ? `Ready · ${t.pages} slides` : 'Waiting for slides'}</span>
              {t.problem && <span className="text-amber-400">{t.problem}</span>}
            </div>
          ))}
          {info?.lastOk && !info.talks.length && <p className={hint}>No upcoming presentations.</p>}
        </div>}
      </section>
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <section className={panel}>
          <h3 className="flex items-center gap-2 font-semibold text-theme-accent"><Monitor size={19} /> On the monitor</h3>
          <PresentationStage view={view} sample />
          <Choices label="Layout" value={view.layout} select={presentationLayout => save({ presentationLayout })}
            options={[['inset', 'Picture in picture'], ['split', 'Side by side'], ['full', 'Full screen']]} />
          <Choices label="Main view" value={view.main} select={presentationMain => save({ presentationMain })}
            options={[['slides', 'Presentation'], ['camera', 'Camera']]} />
          {view.layout === 'inset' && <Choices label="Inset position" value={view.corner}
            select={presentationCorner => save({ presentationCorner })}
            options={[['bottom-left', '↙ Bottom left'], ['bottom-right', '↘ Bottom right'], ['top-left', '↖ Top left'], ['top-right', '↗ Top right']]} />}
          {view.layout !== 'full' && <label className="block text-sm font-medium">
            {view.main === 'slides' ? 'Camera' : 'Presentation'} width <span className="float-right">{scale}%</span>
            <input type="range" min={15} max={45} value={scale} className="mt-3 w-full accent-theme-accent"
              onChange={e => setDraft(Number(e.target.value))} onPointerUp={commitScale}
              onKeyUp={commitScale} onBlur={commitScale} onPointerCancel={() => setDraft(undefined)} />
          </label>}
        </section>
        <section className={panel}>
          <h3 className="flex items-center gap-2 font-semibold text-theme-accent"><Radio size={19} /> Online during a broadcast</h3>
          <PresentationStage view={online} sample />
          <Choices label="What viewers see" value={view.online} select={presentationOnline => save({ presentationOnline })}
            options={[['camera', 'Camera only'], ['slides', 'Presentation only'], ['monitor', 'Match monitor']]} />
          <p className={hint}>Starting a presentation never starts a broadcast. During a stream, this choice takes effect immediately and keeps the stream audio. Ending the talk returns viewers to the regular camera feed.</p>
          <p className={hint}>Both previews use sample images. Changes save automatically.</p>
        </section>
      </div>
    </div>
  );
}
