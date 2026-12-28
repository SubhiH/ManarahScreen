import type { LayoutName } from './types';

export type PrayerPanel = {
  layout: LayoutName;
  percent: number;
  clock: string;
  date: string;
  rows: { label: string; adhan: string; iqamah: string; current?: boolean; sunrise?: boolean }[];
  friday: string[];
};

// Fit the complete 16:9 stage into the usual slide area. Both picture-in-picture
// layers move together so the small picture never covers a prayer time.
export function stageBox(panel: PrayerPanel) {
  const { layout, percent, friday } = panel;
  const limit = layout === 'flyer-board' ? 40 : layout === 'sidebar-right' ? 50 : 55;
  const p = Math.min(limit, Math.max(18, percent)) / 100;
  switch (layout) {
    case 'sidebar-right': return { x: 0, y: p / 2, size: 1 - p };
    case 'sidebar-bottom': return { x: p / 2, y: 0, size: 1 - p };
    case 'flyer-board': return { x: 0, y: 0, size: 1 - p };
    case 'top-bar': {
      const size = friday.length ? .80 : .88;
      return { x: (1 - size) / 2, y: .12, size };
    }
  }
}

// The monitor uses its regular React panels. For the worker and Admin preview,
// draw a compact version from the same schedule, without capturing the desktop.
export function drawPrayerPanel(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, panel: PrayerPanel) {
  const { layout, rows, clock, date, friday } = panel;
  const { size } = stageBox(panel);
  const w = 1920, h = 1080;
  const gold = '#e0b33b', white = '#f1f5f9', dim = '#a6bdcd';
  ctx.fillStyle = 'black';
  ctx.fillRect(0, 0, w, h);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  function text(value: string, x: number, y: number, height: number, width: number, color = white) {
    ctx.fillStyle = color;
    ctx.font = '600 ' + Math.round(height) + 'px sans-serif';
    ctx.fillText(value, x, y, width);
  }
  function background(x: number, y: number, width: number, height: number) {
    ctx.fillStyle = '#0c1728';
    ctx.fillRect(x, y, width, height);
  }
  const fridayText = friday.length ? "Jumu’ah   " + friday.join('   ·   ') : '';
  if (layout === 'sidebar-right' || layout === 'flyer-board') {
    const width = w * (1 - size), height = layout === 'flyer-board' ? h * size : h;
    const center = w - width / 2;
    background(w - width, 0, width, height);
    text(clock, center, height * .085, 56, width * .9, gold);
    text(date, center, height * .155, 26, width * .9, dim);
    const list = layout === 'flyer-board' ? rows.filter(r => r.sunrise) : rows;
    const step = height * .61 / Math.max(1, list.length);
    list.forEach((row, i) => {
      if (layout === 'flyer-board') {
        text(row.label, center, height * .42, 34, width * .9, dim);
        text(row.adhan, center, height * .53, 50, width * .9);
        return;
      }
      const y = height * .23 + i * step;
      text(row.label, center, y + step * .18, 30, width * .9, row.current ? gold : dim);
      text(row.adhan, center - width * .24, y + step * .59, 35, width * .45);
      text(row.iqamah, center + width * .24, y + step * .59, 35, width * .45);
    });
    if (layout === 'sidebar-right') {
      text('ADHAN', center - width * .24, 222, 21, width * .45, dim);
      text('IQAMA', center + width * .24, 222, 21, width * .45, dim);
    }
    if (friday.length) {
      text('Jumu’ah', center, height * .89, 28, width * .9, gold);
      text(friday.join('   ·   '), center, height * .95, 30, width * .92);
    }
    if (layout === 'sidebar-right') return;
  }
  const top = layout === 'top-bar';
  const start = top ? 0 : h * size;
  const height = top ? h * .12 : h - start;
  const board = layout === 'flyer-board';
  const list = board ? rows.filter(r => !r.sunrise) : rows;
  const width = w / (list.length + 1);
  background(0, start, w, height);
  const y = start + height * .2;
  const step = height * (top || board ? .30 : .25);
  text(board ? 'PRAYER' : clock, width / 2, y, 30, width * .92, gold);
  text('ADHAN', width / 2, y + step, 24, width * .92, dim);
  text('IQAMA', width / 2, y + step * 2, 24, width * .92, dim);
  list.forEach((row, i) => {
    const x = width * (i + 1.5);
    text(row.label, x, y, 30, width * .92, row.current ? gold : dim);
    text(row.adhan, x, y + step, 32, width * .92);
    text(row.iqamah, x, y + step * 2, 34, width * .92, gold);
  });
  if (!board && friday.length) {
    if (top) background(0, h * .92, w, h * .08);
    text(fridayText, w / 2, top ? h * .96 : start + height * .92, top ? 30 : 22, w * .9, dim);
  }
}
