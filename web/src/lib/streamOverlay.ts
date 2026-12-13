import qrcode from 'qrcode-generator';
import type { OverlayPlace, StreamOverlay } from './types';

/**
 * The graphics burned into the stream: the title banner, the logo and a QR
 * code, each placed and sized in Admin. Drawn on the main thread (where the
 * page's fonts, including Arabic, are loaded) into a transparent full-frame
 * image, which the compositor worker lays over every camera frame. The admin
 * preview draws with the same function, so what it shows is what viewers get.
 *
 * Sizes are for a 1080-line frame and scale with the frame height.
 */

export type OverlayLogo = { image: CanvasImageSource; width: number; height: number } | null;

/** Where an item was drawn, and how much room it had to move in (frame px), for dragging it in Admin. */
export type OverlayBox = { x: number; y: number; w: number; h: number; freeW: number; freeH: number };
export type OverlayItem = 'title' | 'logo' | 'qr';
export type OverlayBoxes = Partial<Record<OverlayItem, OverlayBox>>;

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Where each item goes unless moved: the banner bottom left, the logo top right, the QR code bottom right. */
export const DEFAULT_PLACES: Record<OverlayItem, OverlayPlace> = {
  title: { x: 0, y: 1, scale: 1 },
  logo: { x: 1, y: 0, scale: 1 },
  qr: { x: 1, y: 1, scale: 1 },
};
export const MIN_SCALE = 0.5;
export const MAX_SCALE = 2;

/** Distance kept from the frame's edges (1080-line px): [sides, top and bottom]. */
const MARGINS: Record<OverlayItem, [number, number]> = { title: [56, 64], logo: [44, 40], qr: [48, 48] };

const FONT_STACK = "Inter, Amiri, 'Segoe UI', Tahoma, Arial, sans-serif";
const titleFont = (px: number) => `700 ${px}px ${FONT_STACK}`;
const subtitleFont = (px: number) => `500 ${px}px ${FONT_STACK}`;
const captionFont = (px: number) => `700 ${px}px ${FONT_STACK}`;

/** Arabic, Syriac, Thaana, Hebrew and their presentation forms. */
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;
const ANY_LETTER = /[A-Za-z\u00C0-\u024F\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;

/** Right-to-left when the first letter is Arabic (or Hebrew). */
function isRtl(text: string): boolean {
  const m = text.match(ANY_LETTER);
  return !!m && RTL_LETTER.test(m[0]);
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, Number.isFinite(v) ? v : min));

function scaleOf(p: OverlayPlace | undefined): number {
  return clamp(p?.scale ?? 1, MIN_SCALE, MAX_SCALE);
}

/** Top-left corner for an item of size ew × eh at place `p`, keeping it inside the frame's margins. */
function placeBox(item: OverlayItem, p: OverlayPlace | undefined, w: number, h: number, u: number, ew: number, eh: number) {
  const place = p ?? DEFAULT_PLACES[item];
  const mx = MARGINS[item][0] * u;
  const my = MARGINS[item][1] * u;
  const freeW = Math.max(0, w - 2 * mx - ew);
  const freeH = Math.max(0, h - 2 * my - eh);
  return {
    x: mx + clamp(place.x, 0, 1) * freeW,
    y: my + clamp(place.y, 0, 1) * freeH,
    w: ew,
    h: eh,
    freeW,
    freeH,
  };
}

/** Shrinks the font down to `min`, then cuts the text with an ellipsis, to fit `maxW`. */
function fit(ctx: Ctx, text: string, font: (px: number) => string, size: number, min: number, maxW: number) {
  let px = size;
  ctx.font = font(px);
  while (ctx.measureText(text).width > maxW && px > min) {
    px = Math.max(min, px - 2);
    ctx.font = font(px);
  }
  let shown = text;
  if (ctx.measureText(shown).width > maxW) {
    const chars = [...text];
    while (chars.length > 1 && ctx.measureText(`${chars.join('').trimEnd()}…`).width > maxW) chars.pop();
    shown = `${chars.join('').trimEnd()}…`;
  }
  return { text: shown, px, width: ctx.measureText(shown).width };
}

/** Like fit, but may break into two lines (at a space) before cutting the text short. */
function fitTwoLines(ctx: Ctx, text: string, font: (px: number) => string, size: number, min: number, maxW: number) {
  for (let px = size; px >= min; px -= 2) {
    ctx.font = font(px);
    if (ctx.measureText(text).width <= maxW) return { lines: [text], px };
  }
  const words = text.split(' ');
  for (let px = size; px >= min; px -= 2) {
    ctx.font = font(px);
    let i = 1;
    while (i < words.length && ctx.measureText(words.slice(0, i + 1).join(' ')).width <= maxW) i++;
    const first = words.slice(0, i).join(' ');
    const rest = words.slice(i).join(' ');
    if (ctx.measureText(first).width <= maxW && ctx.measureText(rest).width <= maxW) {
      return { lines: rest ? [first, rest] : [first], px };
    }
  }
  ctx.font = font(min);
  let i = 1;
  while (i < words.length && ctx.measureText(words.slice(0, i + 1).join(' ')).width <= maxW) i++;
  const first = fit(ctx, words.slice(0, i).join(' '), font, min, min, maxW).text;
  const rest = words.slice(i).join(' ');
  return { lines: rest ? [first, fit(ctx, rest, font, min, min, maxW).text] : [first], px: min };
}

/** Loads the web fonts the text needs, so the first frame isn't drawn in a fallback font. */
export async function loadOverlayFonts(o: StreamOverlay) {
  if (typeof document === 'undefined' || !document.fonts) return;
  const sample = `${o.title} ${o.subtitle} ${o.qr?.text ?? ''}`.trim() || 'A';
  await Promise.all([
    document.fonts.load(titleFont(46), sample),
    document.fonts.load(subtitleFont(30), sample),
  ]).catch(() => {});
}

/** Draws the overlay on a cleared canvas; returns where each item went. */
export function drawStreamOverlay(ctx: Ctx, w: number, h: number, o: StreamOverlay, logo: OverlayLogo): OverlayBoxes {
  const u = h / 1080;
  const boxes: OverlayBoxes = {};
  ctx.clearRect(0, 0, w, h);

  // Bottom to top: QR code, logo, title banner.
  if (o.qr?.url.trim()) {
    const box = drawQr(ctx, w, h, u, o.qr);
    if (box) boxes.qr = box;
  }
  if (logo && logo.width && logo.height) boxes.logo = drawLogo(ctx, w, h, u, logo, o.logoPlace);

  const title = o.title.trim();
  if (title) {
    boxes.title =
      o.style === 'rounded' ? drawRoundedBanner(ctx, w, h, u, o, title) : drawClassicBanner(ctx, w, h, u, o, title);
  }
  return boxes;
}

function drawLogo(ctx: Ctx, w: number, h: number, u: number, logo: NonNullable<OverlayLogo>, place?: OverlayPlace) {
  const k = u * scaleOf(place);
  const maxH = 120 * k;
  const maxW = Math.min(320 * k, w * 0.4);
  const s = Math.min(maxH / logo.height, maxW / logo.width);
  const lw = logo.width * s;
  const lh = logo.height * s;
  const box = placeBox('logo', place, w, h, u, lw, lh);
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 14 * u;
  ctx.drawImage(logo.image, box.x, box.y, lw, lh);
  ctx.restore();
  return box;
}

/** Text drawn left-aligned, or right-aligned when it's Arabic (or Hebrew). */
function drawLine(ctx: Ctx, text: string, font: string, color: string, left: number, width: number, cy: number) {
  const rtl = isRtl(text);
  ctx.direction = rtl ? 'rtl' : 'ltr';
  ctx.textAlign = rtl ? 'right' : 'left';
  ctx.textBaseline = 'middle';
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.fillText(text, rtl ? left + width : left, cy);
}

/** A dark panel with a bar in the banner colour on its left. */
function drawClassicBanner(ctx: Ctx, w: number, h: number, u: number, o: StreamOverlay, title: string): OverlayBox {
  const k = u * scaleOf(o.titlePlace);
  const subtitle = o.subtitle.trim();
  const bar = 10 * k;
  const padX = 32 * k;
  const padY = 20 * k;
  const gap = 4 * k;
  const maxText = Math.max(200 * k, w * 0.75 - bar - padX * 2);

  const t = fit(ctx, title, titleFont, 46 * k, 32 * k, maxText);
  const st = subtitle ? fit(ctx, subtitle, subtitleFont, 30 * k, 22 * k, maxText) : null;
  const textW = Math.max(t.width, st?.width ?? 0);
  const titleLine = t.px * 1.25;
  const subLine = st ? st.px * 1.3 : 0;
  const panelW = bar + padX * 2 + textW;
  const panelH = padY * 2 + titleLine + (st ? gap + subLine : 0);
  const box = placeBox('title', o.titlePlace, w, h, u, panelW, panelH);
  const { x, y } = box;
  const r = 8 * k;

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 18 * k;
  ctx.fillStyle = 'rgba(8, 12, 24, 0.84)';
  ctx.beginPath();
  ctx.roundRect(x, y, panelW, panelH, r);
  ctx.fill();
  ctx.restore();

  ctx.fillStyle = o.color;
  ctx.beginPath();
  ctx.roundRect(x, y, bar, panelH, [r, 0, 0, r]);
  ctx.fill();

  const textLeft = x + bar + padX;
  drawLine(ctx, t.text, titleFont(t.px), '#ffffff', textLeft, textW, y + padY + titleLine / 2);
  if (st) {
    drawLine(ctx, st.text, subtitleFont(st.px), 'rgba(255, 255, 255, 0.82)', textLeft, textW, y + padY + titleLine + gap + subLine / 2);
  }
  return box;
}

/** A pill filled with the banner colour, with a light border, like a name tag. */
function drawRoundedBanner(ctx: Ctx, w: number, h: number, u: number, o: StreamOverlay, title: string): OverlayBox {
  const k = u * scaleOf(o.titlePlace);
  const subtitle = o.subtitle.trim();
  const padX = 44 * k;
  const padY = 16 * k;
  const gap = 2 * k;
  const border = 4 * k;
  const maxText = Math.max(200 * k, w * 0.75 - padX * 2);

  const t = fit(ctx, title, titleFont, 44 * k, 30 * k, maxText);
  const st = subtitle ? fit(ctx, subtitle, subtitleFont, 28 * k, 20 * k, maxText) : null;
  const textW = Math.max(t.width, st?.width ?? 0);
  const titleLine = t.px * 1.25;
  const subLine = st ? st.px * 1.3 : 0;
  const pillW = padX * 2 + textW;
  const pillH = padY * 2 + titleLine + (st ? gap + subLine : 0);
  const box = placeBox('title', o.titlePlace, w, h, u, pillW, pillH);
  const { x, y } = box;
  // Round ends for one line; a second line keeps the same corners rather than a big oval.
  const r = Math.min(pillH / 2, (padY * 2 + titleLine) / 2);

  const light = luminance(o.color) > 0.6;
  const text = light ? '#0b0f19' : '#ffffff';
  const subText = light ? 'rgba(11, 15, 25, 0.8)' : 'rgba(255, 255, 255, 0.88)';

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.4)';
  ctx.shadowBlur = 20 * k;
  ctx.shadowOffsetY = 4 * k;
  ctx.fillStyle = o.color;
  ctx.beginPath();
  ctx.roundRect(x, y, pillW, pillH, r);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.lineWidth = border;
  ctx.strokeStyle = light ? 'rgba(11, 15, 25, 0.35)' : 'rgba(255, 255, 255, 0.85)';
  ctx.beginPath();
  ctx.roundRect(x + border / 2, y + border / 2, pillW - border, pillH - border, Math.max(0, r - border / 2));
  ctx.stroke();
  ctx.restore();

  drawLine(ctx, t.text, titleFont(t.px), text, x + padX, textW, y + padY + titleLine / 2);
  if (st) drawLine(ctx, st.text, subtitleFont(st.px), subText, x + padX, textW, y + padY + titleLine + gap + subLine / 2);
  return box;
}

/* ---------- QR code ---------- */

/**
 * What the QR code opens: the link as typed, with https:// added when it's a
 * bare address like "example.org/donate" (phones open those more reliably).
 */
export function qrTarget(url: string): string {
  const v = url.trim();
  if (!v || /^[a-z][a-z0-9+.-]*:/i.test(v)) return v;
  return /^[^\s/]+\.[a-z]{2,}([/?#:]|$)/i.test(v) ? `https://${v}` : v;
}

let qrCache: { text: string; modules: boolean[][] | null } | null = null;

/** The code's dark and light squares, or null if the text is too long for a QR code. */
export function qrModules(text: string): boolean[][] | null {
  if (qrCache?.text === text) return qrCache.modules;
  let modules: boolean[][] | null = null;
  try {
    const q = qrcode(0, 'M');
    // The library takes one byte per character: hand it the text as UTF-8 bytes.
    q.addData(Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join(''), 'Byte');
    q.make();
    const n = q.getModuleCount();
    modules = Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
  } catch {
    modules = null;
  }
  qrCache = { text, modules };
  return modules;
}

/** A white card with the QR code and its text under it. */
function drawQr(ctx: Ctx, w: number, h: number, u: number, qr: NonNullable<StreamOverlay['qr']>) {
  const modules = qrModules(qrTarget(qr.url));
  if (!modules) return undefined;
  const k = u * scaleOf(qr.place);
  const n = modules.length;
  const code = 220 * k;
  const cell = code / n;
  // Two squares of white around the code: what scanners need to find it.
  const pad = Math.max(cell * 2, 14 * k);
  const text = qr.text.trim();
  const caption = text ? fitTwoLines(ctx, text, captionFont, 30 * k, 18 * k, code + pad) : null;
  const lineH = caption ? caption.px * 1.25 : 0;
  const capH = caption ? caption.lines.length * lineH + pad * 0.5 : 0;
  const cardW = code + pad * 2;
  const cardH = code + pad * 2 + capH;
  const box = placeBox('qr', qr.place, w, h, u, cardW, cardH);

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 18 * k;
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(box.x, box.y, cardW, cardH, 12 * k);
  ctx.fill();
  ctx.restore();

  // Each square snapped to whole pixels, so the code stays sharp in the video.
  ctx.fillStyle = '#0b0f19';
  const ox = box.x + pad;
  const oy = box.y + pad;
  for (let r = 0; r < n; r++) {
    const y0 = Math.round(oy + r * cell);
    const y1 = Math.round(oy + (r + 1) * cell);
    for (let c = 0; c < n; c++) {
      if (!modules[r][c]) continue;
      const x0 = Math.round(ox + c * cell);
      ctx.fillRect(x0, y0, Math.round(ox + (c + 1) * cell) - x0, y1 - y0);
    }
  }

  if (caption) {
    ctx.font = captionFont(caption.px);
    ctx.fillStyle = '#0b0f19';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    caption.lines.forEach((line, i) => {
      ctx.direction = isRtl(line) ? 'rtl' : 'ltr';
      ctx.fillText(line, box.x + cardW / 2, oy + code + pad * 0.5 + lineH * (i + 0.5));
    });
  }
  return box;
}

/** Relative brightness of a '#rrggbb' colour, 0 (black) to 1 (white). */
function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return 0;
  const [r, g, b] = m.slice(1).map((v) => parseInt(v, 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The overlay as a transparent full-frame image, for the compositor worker. */
export async function renderOverlayBitmap(w: number, h: number, o: StreamOverlay, logo: OverlayLogo) {
  await loadOverlayFonts(o);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas is not available');
  drawStreamOverlay(ctx, w, h, o, logo);
  return canvas.transferToImageBitmap();
}

/** Loads the logo for drawing (works for any image the browser can show). */
export async function loadOverlayLogo(url: string): Promise<OverlayLogo> {
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  await img.decode();
  return { image: img, width: img.naturalWidth, height: img.naturalHeight };
}
