/**
 * Lays the stream overlay (title banner, logo and QR code, drawn by the page
 * as one transparent image) over every camera frame, off the main thread so the
 * display's animations can't make the stream stutter.
 *
 * The page hands over the camera's frames (MediaStreamTrackProcessor) and a
 * sink for the result (MediaStreamTrackGenerator), then sends a new overlay
 * image whenever the title or logo changes. Reports the frame size, so the
 * page draws the overlay at the camera's resolution.
 */

import { drawPrayerPanel, stageBox } from '../lib/presentationPrayers';
import { layers, type PresentationView, type Layer } from '../lib/presentation';

type InMessage =
  | { type: 'presentation'; view: PresentationView | null }
  | { type: 'start'; readable: ReadableStream<VideoFrame>; writable: WritableStream<VideoFrame> }
  | { type: 'overlay'; bitmap: ImageBitmap | null };

export type CompositorMessage =
  | { type: 'size'; width: number; height: number }
  /** Frames handled so far; sent every second so the page can tell the video stalled. */
  | { type: 'frames'; count: number }
  | { type: 'error'; message: string };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<InMessage>) => void) | null;
  postMessage: (m: CompositorMessage) => void;
};

let layout: Layer[] | null = null;
let prayerBackground: OffscreenCanvas | null = null;
let slide: ImageBitmap | null = null;
let loading: AbortController | undefined;
let slideUrl: string | undefined;

function setPresentation(view: PresentationView | null) {
  layout = view ? layers(view) : null;
  if (view?.prayers && layout) {
    const box = stageBox(view.prayers);
    layout = layout.map(l => ({
      source: l.source, x: box.x + l.x * box.size, y: box.y + l.y * box.size,
      w: l.w * box.size, h: l.h * box.size,
    }));
    // Render text on a schedule or layout change, never on each video frame.
    prayerBackground ??= new OffscreenCanvas(1920, 1080);
    const context = prayerBackground.getContext('2d', { alpha: false });
    if (context) drawPrayerPanel(context, view.prayers);
  } else prayerBackground = null;
  const url = layout?.some(layer => layer.source === 'slides') ? view?.url : undefined;
  if (url === slideUrl) return;
  loading?.abort();
  // Only hold the last frame while turning pages within the same deck.
  if (!url || slideUrl?.slice(0, slideUrl.lastIndexOf('/')) !== url.slice(0, url.lastIndexOf('/'))) {
    slide?.close();
    slide = null;
  }
  slideUrl = url;
  if (url) {
    loading = new AbortController();
    void loadSlide(url, loading.signal);
  }
}

async function loadSlide(url: string, signal: AbortSignal) {
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error();
    const bitmap = await createImageBitmap(await response.blob());
    if (signal.aborted) return bitmap.close();
    slide?.close();
    slide = bitmap;
  } catch {
    if (!signal.aborted) {
      setTimeout(() => { if (!signal.aborted) void loadSlide(url, signal); }, 1000);
    }
  }
}

function paint(context: OffscreenCanvasRenderingContext2D, layer: Layer, frame: VideoFrame) {
  const { width, height } = context.canvas;
  const x = width * layer.x, y = height * layer.y, w = width * layer.w, h = height * layer.h;
  context.fillRect(x, y, w, h);
  const image = layer.source === 'camera' ? frame : slide;
  if (!image) return;
  const iw = 'displayWidth' in image ? image.displayWidth : image.width;
  const ih = 'displayHeight' in image ? image.displayHeight : image.height;
  const scale = Math.min(w / iw, h / ih);
  context.drawImage(image, x + (w - iw * scale) / 2, y + (h - ih * scale) / 2, iw * scale, ih * scale);
}

let overlay: ImageBitmap | null = null;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let size = '';
let frames = 0;
setInterval(() => scope.postMessage({ type: 'frames', count: frames }), 1_000);

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'presentation') {
    setPresentation(m.view);
  } else if (m.type === 'overlay') {
    overlay?.close();
    overlay = m.bitmap;
  } else if (m.type === 'start') {
    m.readable
      .pipeThrough(new TransformStream<VideoFrame, VideoFrame>({ transform: composite }))
      .pipeTo(m.writable)
      .catch((err: unknown) =>
        scope.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) }),
      );
  }
};

function composite(frame: VideoFrame, out: TransformStreamDefaultController<VideoFrame>) {
  frames++;
  const w = frame.displayWidth;
  const h = frame.displayHeight;
  if (`${w}x${h}` !== size) {
    size = `${w}x${h}`;
    scope.postMessage({ type: 'size', width: w, height: h });
  }
  if (!overlay && !layout) {
    out.enqueue(frame);
    return;
  }
  if (!canvas || canvas.width !== w || canvas.height !== h) {
    canvas = new OffscreenCanvas(w, h);
    ctx = canvas.getContext('2d', { alpha: false });
  }
  if (!ctx) {
    frame.close();
    throw new Error('Video compositing unavailable');
  }
  if (layout) {
    if (prayerBackground) ctx.drawImage(prayerBackground, 0, 0, w, h);
    else ctx.fillRect(0, 0, w, h);
    for (const layer of layout) paint(ctx, layer, frame);
  } else {
    ctx.drawImage(frame, 0, 0, w, h);
    if (overlay) ctx.drawImage(overlay, 0, 0, w, h);
  }
  const composed = new VideoFrame(canvas, {
    timestamp: frame.timestamp,
    duration: frame.duration ?? undefined,
  });
  frame.close();
  out.enqueue(composed);
}
