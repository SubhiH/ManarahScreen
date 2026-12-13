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

type InMessage =
  | { type: 'start'; readable: ReadableStream<VideoFrame>; writable: WritableStream<VideoFrame> }
  | { type: 'overlay'; bitmap: ImageBitmap | null }
  /**
   * Send a small picture of the next camera frame, without the overlay: the
   * Admin preview draws the overlay on it with the same code, so its changes
   * show at once.
   */
  | { type: 'snapshot'; width: number };

export type CompositorMessage =
  | { type: 'size'; width: number; height: number }
  /** Frames handled so far; sent every second so the page can tell the video stalled. */
  | { type: 'frames'; count: number }
  | { type: 'snapshot'; blob: Blob }
  | { type: 'error'; message: string };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<InMessage>) => void) | null;
  postMessage: (m: CompositorMessage) => void;
};

let overlay: ImageBitmap | null = null;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let size = '';
let frames = 0;
/** Width of the snapshot asked for; 0 = none wanted. */
let snapshotWidth = 0;
setInterval(() => scope.postMessage({ type: 'frames', count: frames }), 1_000);

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'overlay') {
    overlay?.close();
    overlay = m.bitmap;
  } else if (m.type === 'snapshot') {
    snapshotWidth = Math.max(160, Math.min(1280, Math.round(m.width)));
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
  if (snapshotWidth) snapshot(frame, w, h);
  if (!overlay) {
    out.enqueue(frame);
    return;
  }
  if (!canvas || canvas.width !== w || canvas.height !== h) {
    canvas = new OffscreenCanvas(w, h);
    ctx = canvas.getContext('2d', { alpha: false });
  }
  if (!ctx) {
    out.enqueue(frame);
    return;
  }
  ctx.drawImage(frame, 0, 0, w, h);
  ctx.drawImage(overlay, 0, 0, w, h);
  const composed = new VideoFrame(canvas, {
    timestamp: frame.timestamp,
    duration: frame.duration ?? undefined,
  });
  frame.close();
  out.enqueue(composed);
}

/** A small JPEG of the camera frame, scaled to `snapshotWidth`. */
function snapshot(source: VideoFrame, w: number, h: number) {
  const sw = snapshotWidth;
  snapshotWidth = 0;
  if (!w || !h) return;
  const sh = Math.max(2, Math.round((sw * h) / w / 2) * 2);
  const small = new OffscreenCanvas(sw, sh);
  const c = small.getContext('2d', { alpha: false });
  if (!c) return;
  c.drawImage(source, 0, 0, sw, sh);
  small
    .convertToBlob({ type: 'image/jpeg', quality: 0.75 })
    .then((blob) => scope.postMessage({ type: 'snapshot', blob }))
    .catch(() => {});
}
