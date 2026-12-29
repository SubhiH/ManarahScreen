import { useRef, type ReactNode } from 'react';
import { layers, type VideoLayout, type InsetPoint } from '@/lib/presentation';
import LiveStream from './LiveStream';
import MovableInset from './MovableInset';

export default function PresentationStage({ view, cameraLabel, sample = false, position, frame, children }: {
  view: VideoLayout; cameraLabel?: string; sample?: boolean;
  position?: InsetPoint | null;
  frame?: { x: number; y: number; size: number };
  children?: ReactNode;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const parts = layers(view);
  const movable = view.layout === 'inset' && position !== undefined;
  const picture = (source: 'slides' | 'camera') => sample ? <Sample source={source} /> : source === 'slides'
    ? <img className="h-full w-full object-contain" src={view.url} alt="Presentation slide" />
    : <LiveStream cameraLabel={cameraLabel} />;
  return (
    <div className="relative aspect-video w-full overflow-hidden bg-black">
      {children}
      <div ref={stage} className="absolute aspect-video" style={{
        left: (frame?.x ?? 0) * 100 + '%', top: (frame?.y ?? 0) * 100 + '%', width: (frame?.size ?? 1) * 100 + '%',
      }}>
        {parts.map(({ source, x, y, w, h }, i) => movable && i === 1 ? null : (
          <div key={source} className="absolute overflow-hidden bg-black"
            style={{ left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' }}>
            {picture(source)}
          </div>
        ))}
      </div>
      {movable && <MovableInset key={frame && [frame.x, frame.y].join(',')}
        stage={stage} position={position} layer={parts[1]} sample={sample}>
        {picture(parts[1].source)}
      </MovableInset>}
    </div>
  );
}

function Sample({ source }: { source: 'camera' | 'slides' }) {
  return (
    <svg viewBox="0 0 320 180" className="h-full w-full" aria-label={source === 'camera' ? 'Camera' : 'Presentation'}>
      {source === 'slides' ? <>
        <rect width="320" height="180" fill="#faf4df" />
        <g fill="none" stroke="#c7b275" opacity=".55">
          {[0, 15, 30, 45, 60, 75].map(angle =>
            <rect key={angle} x="214" y="-49" width="134" height="134" transform={`rotate(${angle} 281 18)`} />)}
        </g>
        <path d="M25 52h26" stroke="#bb8735" strokeWidth="3"/>
        <text x="24" y="88" fontFamily="Georgia,serif" fontSize="25" fill="#11453f">Friday reflections</text>
        <text x="25" y="113" fontSize="10" fill="#477268" letterSpacing="2">PRESENTATION</text>
      </> : <>
        <rect width="320" height="180" fill="#174741"/>
        <path d="M78 180V98Q78 56 160 14Q242 56 242 98V180" fill="#2d6358" stroke="#8cad92" strokeWidth="2" />
        <circle cx="160" cy="75" r="24" fill="#efc99d"/>
        <path d="M110 150Q110 105 160 105Q210 105 210 150" fill="#b3d1c5"/>
        <rect x="86" y="130" width="148" height="50" fill="#0b2f30"/>
        <text x="160" y="161" textAnchor="middle" fill="#fef5db" fontSize="16" letterSpacing="2">CAMERA</text>
      </>}
    </svg>
  );
}
