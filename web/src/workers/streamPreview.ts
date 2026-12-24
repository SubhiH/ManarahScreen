/** Independent of the recording worker. Request one frame at a time, including
 * JPEG encoding and the local POST, so a slow preview cannot build a queue. */
export type PreviewFrame = {
  frame: VideoFrame;
  live: boolean;
  busy: boolean;
  level?: number;
  micProblem?: string;
};

let canvas: OffscreenCanvas | undefined;
let slowUntil = 0;

self.onmessage = async ({ data }: MessageEvent<PreviewFrame>) => {
  const { frame, live, busy, level, micProblem } = data;
  const start = performance.now();
  if (busy) slowUntil = start + 4_000;
  const slow = start < slowUntil;
  const width = slow ? 320 : live ? 512 : 640;
  const height = Math.max(2, Math.round(width * frame.displayHeight / frame.displayWidth));
  try {
    try {
      if (canvas?.width !== width || canvas.height !== height) canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) throw new Error('Preview canvas unavailable');
      ctx.drawImage(frame, 0, 0, width, height);
    } finally {
      frame.close();
    }
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: live ? 0.6 : 0.7 });
    const res = await fetch('/api/stream/preview', {
      method: 'POST',
      signal: AbortSignal.timeout(1_500),
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Preview-Raw': '1',
        ...(level !== undefined ? { 'X-Stream-Level': level.toFixed(1) } : {}),
        ...(micProblem ? { 'X-Preview-Mic': encodeURIComponent(micProblem) } : {}),
      },
      body: blob,
    });
    await res.text();
    if (!res.ok) throw new Error('Preview upload failed');
  } catch {
    slowUntil = performance.now() + 4_000;
  }
  const elapsed = performance.now() - start;
  if (elapsed > 100) slowUntil = performance.now() + 4_000;
  const interval = performance.now() < slowUntil ? 500 : 1000 / 12;
  setTimeout(() => self.postMessage('next'), Math.max(10, interval - elapsed));
};

self.postMessage('next');
