import type { PrayerPanel } from './presentationPrayers';
import type { PublicSettings } from './types';

export type PresentationView = {
  url: string;
  showPrayerTimes?: boolean;
  prayers?: PrayerPanel;
  layout: PublicSettings['presentationLayout'];
  main: PublicSettings['presentationMain'];
  corner: PublicSettings['presentationCorner'];
  scale: number;
  online: PublicSettings['presentationOnline'];
};

export type Layer = { source: 'camera' | 'slides'; x: number; y: number; w: number; h: number };

// Normalized 16:9 rectangles in paint order, shared by the monitor, preview and video worker.
export function layers(v: PresentationView): Layer[] {
  const main: Layer = { source: v.main, x: 0, y: 0, w: 1, h: 1 };
  if (v.layout === 'full') return [main];
  const size = v.scale / 100;
  const other: Layer = {
    source: v.main === 'slides' ? 'camera' : 'slides', w: size, h: size,
    x: v.corner.endsWith('left') ? .02 : .98 - size,
    y: v.corner.startsWith('top') ? .035 : .965 - size,
  };
  if (v.layout === 'split') {
    main.w = main.h = 1 - size;
    main.y = size / 2;
    other.x = main.w;
    other.y = (1 - size) / 2;
  }
  return [main, other];
}

// null preserves the regular camera stream, including any configured branding.
export function onlineView(view: PresentationView | null): PresentationView | null {
  if (!view || view.online === 'camera') return null;
  if (view.online === 'monitor') return view;
  return { ...view, layout: 'full', main: 'slides', showPrayerTimes: false, prayers: undefined };
}
