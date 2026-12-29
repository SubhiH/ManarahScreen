import type { PublicSettings } from './types';

export type InsetPoint = NonNullable<PublicSettings['presentationInset']>;

export type VideoLayout = {
  url: string;
  layout: PublicSettings['presentationLayout'];
  main: PublicSettings['presentationMain'];
  corner: PublicSettings['presentationCorner'];
  scale: number;
};

export type PresentationView = VideoLayout & {
  showPrayerTimes?: boolean;
  inset?: InsetPoint | null;
  online: PublicSettings['presentationOnline'];
};

export type Layer = { source: 'camera' | 'slides'; x: number; y: number; w: number; h: number };

// Normalized 16:9 rectangles in paint order, shared by the monitor, preview and video worker.
export function layers(v: VideoLayout): Layer[] {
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

// Only video layout fields cross into the worker. The prayer panel and
// free placement on the physical monitor have no broadcast equivalent.
export function onlineView(view: PresentationView | null): VideoLayout | null {
  if (!view || view.online === 'camera') return null;
  const { url, layout, main, corner, scale } = view;
  return view.online === 'monitor'
    ? { url, layout, main, corner, scale }
    : { url, layout: 'full', main: 'slides', corner, scale };
}

// A position of (1, 1) aligns the right and bottom edges at any display size.
export function insetPoint(x: number, y: number, travelX: number, travelY: number): InsetPoint {
  const fraction = (offset: number, travel: number) => travel > 0 ? Math.max(0, Math.min(1, offset / travel)) : 0;
  return { x: fraction(x, travelX), y: fraction(y, travelY) };
}
