import type { StreamOverlay } from './types';

/**
 * The graphics burned into the stream: the title banner at the bottom left and
 * the logo at the top right. Drawn on the main thread (where the page's fonts,
 * including Arabic, are loaded) into a transparent full-frame image, which the
 * compositor worker lays over every camera frame. The admin preview draws with
 * the same function, so what it shows is what viewers get.
 *
 * Sizes are for a 1080-line frame and scale with the frame height.
 */

export type OverlayLogo = { image: CanvasImageSource; width: number; height: number } | null;

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const FONT_STACK = "Inter, Amiri, 'Segoe UI', Tahoma, Arial, sans-serif";
const titleFont = (px: number) => `700 ${px}px ${FONT_STACK}`;
const subtitleFont = (px: number) => `500 ${px}px ${FONT_STACK}`;

/** Arabic, Syriac, Thaana, Hebrew and their presentation forms. */
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;
const ANY_LETTER = /[A-Za-z\u00C0-\u024F\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;

/** Right-to-left when the first letter is Arabic (or Hebrew). */
function isRtl(text: string): boolean {
  const m = text.match(ANY_LETTER);
  return !!m && RTL_LETTER.test(m[0]);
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

/** Loads the web fonts the text needs, so the first frame isn't drawn in a fallback font. */
export async function loadOverlayFonts(o: StreamOverlay) {
  if (typeof document === 'undefined' || !document.fonts) return;
  const sample = `${o.title} ${o.subtitle}`.trim() || 'A';
  await Promise.all([
    document.fonts.load(titleFont(46), sample),
    document.fonts.load(subtitleFont(30), sample),
  ]).catch(() => {});
}

export function drawStreamOverlay(ctx: Ctx, w: number, h: number, o: StreamOverlay, logo: OverlayLogo) {
  const u = h / 1080;
  ctx.clearRect(0, 0, w, h);

  if (logo && logo.width && logo.height) {
    const maxH = 120 * u;
    const maxW = Math.min(320 * u, w * 0.25);
    const k = Math.min(maxH / logo.height, maxW / logo.width);
    const lw = logo.width * k;
    const lh = logo.height * k;
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    ctx.shadowBlur = 14 * u;
    ctx.drawImage(logo.image, w - 44 * u - lw, 40 * u, lw, lh);
    ctx.restore();
  }

  const title = o.title.trim();
  if (!title) return;
  const subtitle = o.subtitle.trim();
  const left = 56 * u;
  const bottom = 64 * u;
  const bar = 10 * u;
  const padX = 32 * u;
  const padY = 20 * u;
  const gap = 4 * u;
  const maxText = Math.max(200 * u, w * 0.72 - left - bar - padX * 2);

  const t = fit(ctx, title, titleFont, 46 * u, 32 * u, maxText);
  const st = subtitle ? fit(ctx, subtitle, subtitleFont, 30 * u, 22 * u, maxText) : null;
  const textW = Math.max(t.width, st?.width ?? 0);
  const titleLine = t.px * 1.25;
  const subLine = st ? st.px * 1.3 : 0;
  const panelW = bar + padX * 2 + textW;
  const panelH = padY * 2 + titleLine + (st ? gap + subLine : 0);
  const x = left;
  const y = h - bottom - panelH;
  const r = 8 * u;

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 18 * u;
  ctx.fillStyle = 'rgba(8, 12, 24, 0.84)';
  ctx.beginPath();
  ctx.roundRect(x, y, panelW, panelH, r);
  ctx.fill();
  ctx.restore();

  ctx.fillStyle = o.color;
  ctx.beginPath();
  ctx.roundRect(x, y, bar, panelH, [r, 0, 0, r]);
  ctx.fill();

  ctx.textBaseline = 'middle';
  const textLeft = x + bar + padX;
  const draw = (text: string, font: string, color: string, cy: number) => {
    const rtl = isRtl(text);
    ctx.direction = rtl ? 'rtl' : 'ltr';
    ctx.textAlign = rtl ? 'right' : 'left';
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.fillText(text, rtl ? textLeft + textW : textLeft, cy);
  };
  draw(t.text, titleFont(t.px), '#ffffff', y + padY + titleLine / 2);
  if (st) draw(st.text, subtitleFont(st.px), 'rgba(255, 255, 255, 0.82)', y + padY + titleLine + gap + subLine / 2);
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
