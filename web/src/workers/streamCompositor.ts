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

let overlay: ImageBitmap | null = null;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let size = '';
let frames = 0;
setInterval(() => scope.postMessage({ type: 'frames', count: frames }), 1_000);

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'overlay') {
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
