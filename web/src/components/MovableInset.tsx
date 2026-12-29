import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { insetPoint, type InsetPoint, type Layer } from '@/lib/presentation';

type Props = {
  stage: RefObject<HTMLDivElement>;
  layer: Layer;
  position: InsetPoint | null;
  sample: boolean;
  children: ReactNode;
};

const arrows: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

export default function MovableInset({ stage, layer, position, sample, children }: Props) {
  const bounds = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ width: number; height: number; dx: number; dy: number; preset: InsetPoint }>();
  const [draft, setDraft] = useState<InsetPoint>();
  const drag = useRef<{ id: number; x: number; y: number }>();
  const editing = useRef<InsetPoint>();
  const qc = useQueryClient();
  const save = useMutation({
    scope: { id: 'presentation-inset' },
    mutationFn: async (presentationInset: InsetPoint | null) => {
      if (sample) {
        await api.adminPutSettings({ presentationInset });
        await qc.invalidateQueries({ queryKey: ['admin-settings'] });
      } else {
        await api.cosmeticSettings({ presentationInset });
      }
    },
  });

  // The slide area can be letterboxed or resized independently of the monitor.
  // Measure it only on layout changes, never on each frame or pointer move.
  const { x, y, w, h } = layer;
  useLayoutEffect(() => {
    const screen = bounds.current!;
    const area = stage.current!;
    const measure = () => {
      const b = screen.getBoundingClientRect(), a = area.getBoundingClientRect();
      const width = w * a.width, height = h * a.height;
      const dx = b.width - width, dy = b.height - height;
      setBox({ width, height, dx, dy,
        preset: insetPoint(a.left - b.left + x * a.width, a.top - b.top + y * a.height, dx, dy) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(screen);
    observer.observe(area);
    return () => observer.disconnect();
  }, [stage, x, y, w, h]);

  function move(next: InsetPoint) {
    editing.current = next;
    setDraft(next);
  }
  function finish() {
    const next = editing.current;
    editing.current = undefined;
    if (next) save.mutate(next, {
      onSettled: () => setDraft(current => current === next ? undefined : current),
    });
  }
  function cancel() {
    editing.current = undefined;
    drag.current = undefined;
    setDraft(undefined);
  }

  const point = draft ?? position ?? box?.preset;
  const overlay = (
    <div ref={bounds} className={`pointer-events-none inset-0 ${sample ? 'absolute' : 'fixed z-40'}`}>
      {box && point && <div
        role="group" tabIndex={0} aria-label={`Move ${layer.source === 'camera' ? 'camera' : 'presentation'} inset`}
        aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home"
        title={sample ? "Drag or move with arrow keys. Home restores the corner." : undefined}
        className="pointer-events-auto absolute cursor-grab touch-none select-none overflow-hidden bg-black focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent active:cursor-grabbing"
        style={{ left: point.x * box.dx, top: point.y * box.dy, width: box.width, height: box.height }}
        onPointerDown={e => {
          if (e.button !== 0 || drag.current) return;
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.focus({ preventScroll: true });
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, x: e.clientX - point.x * box.dx, y: e.clientY - point.y * box.dy };
        }}
        onPointerMove={e => {
          const start = drag.current;
          if (start?.id === e.pointerId) move(insetPoint(e.clientX - start.x, e.clientY - start.y, box.dx, box.dy));
        }}
        onPointerUp={e => {
          if (drag.current?.id !== e.pointerId) return;
          drag.current = undefined;
          finish();
        }}
        onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) cancel(); }}
        onKeyDown={e => {
          if (e.key === 'Escape') { cancel(); return; }
          if (drag.current || e.altKey || e.ctrlKey || e.metaKey) return;
          if (e.key === 'Home') {
            e.preventDefault();
            cancel();
            if (!e.repeat) save.mutate(null);
            return;
          }
          const delta = arrows[e.key];
          if (!delta) return;
          e.preventDefault();
          const step = e.shiftKey ? .05 : .01;
          move(insetPoint(point.x + delta[0] * step, point.y + delta[1] * step, 1, 1));
        }}
        onKeyUp={e => { if (arrows[e.key]) finish(); }}
        onBlur={() => { if (!drag.current) finish(); }}
      >
        <div className="pointer-events-none absolute inset-0">{children}</div>
      </div>}
      {save.isError && <span role="alert" className="absolute bottom-1 left-1 rounded bg-black p-2 text-sm text-white">
        Could not save the inset position.
      </span>}
    </div>
  );
  // The monitor's slide container clips its children. Mount over the full
  // viewport instead. The Admin preview is already the size of the screen model.
  return sample ? overlay : createPortal(overlay, document.body);
}
