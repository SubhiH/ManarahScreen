import { useEffect, useRef } from 'react';
import { onlineView, type PresentationView } from '@/lib/presentation';
import { loadOverlayLogo, renderOverlayBitmap, type OverlayLogo } from '@/lib/streamOverlay';
import type { StreamOverlay } from '@/lib/types';
import type { PreviewFrame } from '@/workers/streamPreview';
import type { CompositorMessage } from '@/workers/streamCompositor';

/** How often the display asks the server whether an admin pressed Go Live. */
const POLL_MS = 3_000;
/** Length of each recorded piece sent to the server. */
const TIMESLICE_MS = 250;
/** Wait before recording again after something went wrong. */
const RESTART_MS = 3_000;
const RETRY_AFTER_ERROR_MS = 10_000;
/** Pieces waiting to be sent before we give up on this recording (~8s behind). */
const MAX_QUEUE = 30;
/** Another tab on this PC is already sending: check again after this long. */
const BUSY_WAIT_MS = 5_000;
/** No new video (or no recorded data) for this long: the recording is stuck, start it again. */
const STALL_MS = 8_000;

/**
 * What the sender is doing, for a look from DevTools on the display PC
 * (`__manarahStream` in the console).
 */
const debug = {
  recordings: 0,
  chunks: 0,
  emptyChunks: 0,
  bytes: 0,
  frames: 0,
  /** Loudest mic level in the last piece sent (dBFS); null if not measured. */
  soundDb: null as number | null,
  restarts: [] as string[],
};
(window as unknown as { __manarahStream: typeof debug }).__manarahStream = debug;

const MIME_CANDIDATES = [
  // H.264 straight from the browser is the cheapest for Chrome to make.
  'video/webm;codecs=h264,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

/**
 * While the stream is on (Go live in /admin, or the stream schedule), records
 * this display's camera (the same one the live feed uses, e.g. NDI) and its
 * audio input (the imam's mic), lays the title banner and logo over the video,
 * and sends the recording to the local server in short pieces. The server
 * encodes it and streams it to YouTube and Facebook (server/stream.ts).
 *
 * Only runs on the display opened on the PC itself (http://localhost…), and
 * only in one tab there: the server says so in `isSource`. Any other open
 * display ignores it. Pass enabled=false for preview tabs.
 */
export function useStreamSender(enabled: boolean, cameraLabel: string, presentation: PresentationView | null = null) {
  // Slide changes must never reopen the camera or restart a healthy recorder.
  const view = useRef<PresentationView | null>(null);
  const update = useRef<(() => void) | null>(null);
  useEffect(() => {
    view.current = onlineView(presentation);
    update.current?.();
  }, [presentation]);

  useEffect(() => {
    if (!enabled) return;
    const client = newId();
    let disposed = false;
    /** Bumped on every start/stop, so a late async step from an old run backs off. */
    let generation = 0;
    let running = false;
    let recorder: MediaRecorder | null = null;
    /** What the recorder records (camera with the overlay, and the mic), kept to start a new recording of it. */
    let recordedStream: MediaStream | null = null;
    let tracks: MediaStreamTrack[] = [];
    let session = '';
    let seq = 0;
    let queue: { data: Blob; queuedAt: number }[] = [];
    let sending = false;
    let blockedUntil = 0;
    let hasAudio = true;
    let fullHD = true;
    let compositor: Compositor | null = null;
    let soundMeter: SoundMeter | null = null;
    /** Set when the overlay failed once: later recordings send the plain camera. */
    let overlayBroken = false;
    let overlay: StreamOverlay | null = null;
    /** When the recording last produced data. */
    let lastData = 0;

    const report = (error?: string) =>
      fetch('/api/stream/source-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error }),
      }).catch(() => {});

    const stopRecording = () => {
      stopPictures();
      generation++;
      running = false;
      session = '';
      queue = [];
      const r = recorder;
      recorder = null;
      recordedStream = null;
      if (r && r.state !== 'inactive') {
        try {
          r.stop();
        } catch {
          /* already stopped */
        }
      }
      tracks.forEach((t) => t.stop());
      tracks = [];
      compositor?.dispose();
      compositor = null;
      soundMeter?.dispose();
      soundMeter = null;
    };

    const restartSoon = (why: string, wait = RESTART_MS) => {
      console.warn(`[stream] ${why} — recording again shortly`);
      if (running && wait !== BUSY_WAIT_MS) void report(why);
      debug.restarts = [...debug.restarts.slice(-9), `${new Date().toLocaleTimeString()} ${why}`];
      stopRecording();
      blockedUntil = Date.now() + wait;
    };

    update.current = () => {
      if (compositor) compositor.setPresentation(view.current);
      else if (recorder && view.current) restartSoon('Presentation requires video compositing');
    };

    /** Records `stream` from the start: a new session whose first piece carries the WebM header. */
    const beginRecorder = (stream: MediaStream) => {
      const mimeType = MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m));
      const rec = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: 8_000_000, // only travels inside this PC; the server sets the real bitrate
        audioBitsPerSecond: 128_000,
      });
      recorder = rec;
      recordedStream = stream;
      session = newId();
      seq = 0;
      queue = [];
      const mine = session;
      rec.ondataavailable = (e) => {
        if (session !== mine) return;
        debug.chunks++;
        if (!e.data.size) {
          debug.emptyChunks++;
          return;
        }
        debug.bytes += e.data.size;
        lastData = Date.now();
        queue.push({ data: e.data, queuedAt: performance.now() });
        if (queue.length > MAX_QUEUE) restartSoon('the server fell behind');
        else void pump();
      };
      rec.onerror = () => {
        if (session === mine) restartSoon('the recorder failed');
      };
      lastData = Date.now();
      debug.recordings++;
      rec.start(TIMESLICE_MS);
      return mimeType;
    };

    /**
     * The server wants a new recording (to change the quality): restart only
     * the recorder, keeping the camera and mic open, so viewers see a pause of
     * about a second rather than the camera reopening.
     */
    const newRecording = (why: string) => {
      const stream = recordedStream;
      const old = recorder;
      if (!stream || !old || stream.getTracks().some((t) => t.readyState === 'ended')) {
        restartSoon(why);
        return;
      }
      console.info(`[stream] ${why} — new recording`);
      debug.restarts = [...debug.restarts.slice(-9), `${new Date().toLocaleTimeString()} ${why}`];
      session = '';
      recorder = null;
      try {
        if (old.state !== 'inactive') old.stop();
      } catch {
        /* already stopped */
      }
      beginRecorder(stream);
    };

    const pump = async () => {
      if (sending) return;
      sending = true;
      try {
        while (queue.length && session) {
          const mine = session;
          const piece = queue[0];
          // The mic's level since the last piece, so Admin can show that sound is coming in.
          const level = soundMeter?.take();
          const fps = compositor?.fps();
          const camera = seq === 0 ? tracks.find(t => t.kind === 'video')?.getSettings() : undefined;
          if (level !== undefined) debug.soundDb = Math.round(level);
          let res: Response;
          try {
            res = await fetch('/api/stream/chunk', {
              method: 'POST',
              signal: AbortSignal.timeout(STALL_MS),
              headers: {
                'Content-Type': 'application/octet-stream',
                'X-Stream-Client': client,
                'X-Stream-Session': mine,
                'X-Stream-Seq': String(seq),
                'X-Stream-Queue-Ms': String(Math.round(performance.now() - piece.queuedAt)),
                'X-Stream-Audio': hasAudio ? '1' : '0',
                ...(camera?.width && camera.height ? {
                  'X-Stream-Width': String(camera.width), 'X-Stream-Height': String(camera.height),
                } : {}),
                ...(fps !== undefined ? { 'X-Stream-FPS': String(fps) } : {}),
                ...(level !== undefined ? { 'X-Stream-Level': level.toFixed(1) } : {}),
              },
              body: piece.data,
            });
          } catch {
            if (session === mine) restartSoon('could not reach the server');
            return;
          }
          if (session !== mine) return;
          if (!res.ok) {
            const body = (await res.json().catch(() => ({}))) as {
              on?: boolean;
              busy?: boolean;
              newRecording?: boolean;
              error?: string;
            };
            if (body.on === false) stopRecording();
            else if (body.busy) restartSoon('another display tab is sending', BUSY_WAIT_MS);
            else if (body.newRecording) newRecording(body.error ?? 'the server asked for a new recording');
            else restartSoon(body.error ?? `server said ${res.status}`);
            return;
          }
          queue.shift();
          seq++;
        }
      } finally {
        sending = false;
      }
    };

    const openCamera = async (hd: boolean) => {
      const deviceId = await findCamera(cameraLabel);
      return navigator.mediaDevices.getUserMedia({
        video: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          width: { ideal: hd ? 1920 : 1280 },
          height: { ideal: hd ? 1080 : 720 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });
    };

    const openMic = () => navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });

    const startRecording = async () => {
      const gen = ++generation;
      running = true;
      const opened: MediaStreamTrack[] = [];
      const cleanupIfStale = () => {
        if (gen === generation && !disposed) return false;
        opened.forEach((t) => t.stop());
        return true;
      };
      try {
        if (!navigator.mediaDevices || typeof MediaRecorder === 'undefined') {
          throw new Error('This browser cannot record the camera. Use Chrome on the display PC.');
        }
        // Hand off a healthy preview without closing and reopening the camera
        // and mic on Go live. Reopen if the requested resolution has changed.
        const warm = preview?.fullHD === fullHD && preview.tracks.every((t) => t.readyState === 'live' && !t.muted)
          ? preview : null;
        if (warm) {
          preview = null;
          warm.meter?.dispose();
          opened.push(...warm.tracks);
        } else {
          stopPreview();
          const video = await openCamera(fullHD);
          opened.push(...video.getTracks());
          if (cleanupIfStale()) return;
        }

        let warning: string | undefined;
        const audioTracks = opened.filter((t) => t.kind === 'audio');
        if (!audioTracks.length) {
          try {
            const mic = await openMic();
            audioTracks.push(...mic.getAudioTracks());
            opened.push(...mic.getTracks());
          } catch (err) {
            warning = `Streaming without sound: ${describeError(err, 'microphone')}`;
          }
        }
        if (cleanupIfStale()) return;

        // The title banner and logo, burned into the video.
        let videoTrack = opened.find((t) => t.kind === 'video')!;
        if (!overlayBroken || view.current) {
          const failed = (message: string) => {
            if (gen !== generation) return;
            overlayBroken = true;
            restartSoon(`overlay failed (${message})`);
          };
          const c = startCompositor(videoTrack, failed, view.current);
          if (c) {
            compositor = c;
            c.setOverlay(overlay);
            videoTrack = c.track;
          } else {
            if (view.current) throw new Error('Update Chrome on the display PC to broadcast presentations.');
            warning = [warning, "This Chrome can't add the title and logo to the stream; update Chrome on the display PC."]
              .filter(Boolean)
              .join(' ');
          }
        }
        hasAudio = audioTracks.length > 0;

        const stream = new MediaStream([videoTrack, ...audioTracks]);
        tracks = opened;
        soundMeter = audioTracks[0] ? startSoundMeter(audioTracks[0]) : null;
        opened.forEach((t) =>
          t.addEventListener(
            'ended',
            () => {
              // Any recording of this camera (the server may have asked for new ones since).
              if (gen === generation && running) {
                restartSoon(`the ${t.kind === 'video' ? 'camera' : 'microphone'} stopped`);
              }
            },
            { once: true },
          ),
        );

        void report(warning);
        const mimeType = beginRecorder(stream);
        updatePictures();
        console.info(`[stream] recording (${mimeType ?? 'default format'})`);
      } catch (err) {
        if (cleanupIfStale()) return;
        stopPictures();
        opened.forEach((t) => t.stop());
        compositor?.dispose();
        compositor = null;
        soundMeter?.dispose();
        soundMeter = null;
        running = false;
        blockedUntil = Date.now() + RETRY_AFTER_ERROR_MS;
        report(describeError(err, 'camera'));
      }
    };

    /* ---------- preview: Admin is looking, the stream isn't on ---------- */

    type PreviewSession = {
      fullHD: boolean;
      tracks: MediaStreamTrack[];
      camera: MediaStreamTrack;
      meter: SoundMeter | null;
      micProblem?: string;
    };
    let preview: PreviewSession | null = null;
    let previewStarting = false;
    let previewBlockedUntil = 0;
    /** The server says Admin is looking at the preview (from the last check-in). */
    let previewWanted = false;
    let pictures: { camera: MediaStreamTrack; dispose: () => void } | null = null;
    const stopPictures = () => {
      pictures?.dispose();
      pictures = null;
    };

    const reportPreviewProblem = (message: string) =>
      fetch('/api/stream/preview', {
        method: 'POST',
        headers: { 'X-Preview-Problem': encodeURIComponent(message) },
      }).catch(() => {});

    const stopPreview = () => {
      const p = preview;
      preview = null;
      if (!p) return;
      stopPictures();
      p.meter?.dispose();
      p.tracks.forEach((t) => t.stop());
    };

    /** Admin draws the overlay. No recorder or full-size compositing before going live. */
    const startPreview = async () => {
      if (previewStarting || preview) return;
      previewStarting = true;
      const opened: MediaStreamTrack[] = [];
      const stale = () => disposed || !previewWanted || running;
      try {
        if (!navigator.mediaDevices) throw new Error('This browser cannot open the camera. Use Chrome on the display PC.');
        const hd = fullHD;
        const video = await openCamera(hd);
        opened.push(...video.getTracks());
        if (stale()) {
          opened.forEach((t) => t.stop());
          return;
        }
        let mic: MediaStreamTrack | undefined;
        let micProblem: string | undefined;
        try {
          const a = await openMic();
          mic = a.getAudioTracks()[0];
          opened.push(...a.getTracks());
        } catch (err) {
          micProblem = `No sound: ${describeError(err, 'microphone')}`;
        }
        if (stale()) {
          opened.forEach((t) => t.stop());
          return;
        }
        preview = { fullHD: hd, tracks: opened, camera: video.getVideoTracks()[0], meter: mic ? startSoundMeter(mic) : null, micProblem };
        updatePictures();
      } catch (err) {
        opened.forEach((t) => t.stop());
        previewBlockedUntil = Date.now() + RETRY_AFTER_ERROR_MS;
        void reportPreviewProblem(describeError(err, 'camera'));
      } finally {
        previewStarting = false;
      }
    };

    /** Read only the latest camera frame, never wait for a preview in the recording path. */
    const updatePictures = () => {
      const camera = previewWanted ? (recorder ? tracks.find((t) => t.kind === 'video') : preview?.camera) : undefined;
      if (camera === pictures?.camera) return;
      stopPictures();
      if (!camera) return;
      const failed = () => {
        stopPictures();
        void reportPreviewProblem('Camera preview unavailable. Check Chrome on the display PC.');
      };
      try {
        pictures = startPictures(camera, () => {
          const live = !!recorder;
          const busy = queue.length > 1 || (compositor?.fps() ?? 30) < 12;
          return { live, busy, level: live ? undefined : preview?.meter?.take(), micProblem: preview?.micProblem };
        }, failed);
      } catch {
        failed();
      }
    };

    const poll = async () => {
      try {
        const res = await fetch(`/api/stream/state?client=${client}`);
        if (!res.ok || disposed) return;
        const state = (await res.json()) as {
          on: boolean;
          isSource: boolean;
          quality?: '720p' | '1080p';
          preview?: boolean;
          overlay: StreamOverlay | null;
        };
        if (disposed) return;
        fullHD = state.quality !== '720p';
        overlay = state.overlay;
        compositor?.setOverlay(overlay);
        previewWanted = !state.on && !!state.preview;
        const want = state.on && state.isSource;
        if (!want && running) stopRecording();
        if (want && !running && Date.now() >= blockedUntil) void startRecording();
        else if (state.on || !previewWanted) stopPreview();
        else if (!preview && Date.now() >= previewBlockedUntil) void startPreview();
        if (want && recorder) {
          // A camera or recorder that stops without saying so.
          const now = Date.now();
          if (now - lastData > STALL_MS) restartSoon('the recording stopped producing data');
          else if (compositor && now - compositor.lastFrameAt() > STALL_MS) {
            restartSoon('no new frames from the camera');
          }
        }
        updatePictures();
      } catch {
        /* server restarting; try again next poll */
      }
    };

    void poll();
    const stopTicking = everyFewSeconds(poll, POLL_MS);
    return () => {
      disposed = true;
      update.current = null;
      stopTicking();
      stopRecording();
      stopPreview();
    };
  }, [enabled, cameraLabel]);
}

/* ---------- overlay compositing ---------- */

type Compositor = {
  /** The camera with the overlay on it, for the recorder. */
  track: MediaStreamTrack;
  /** When the last new camera frame went through. */
  lastFrameAt: () => number;
  fps: () => number | undefined;
  setPresentation: (view: PresentationView | null) => void;
  setOverlay: (o: StreamOverlay | null) => void;
  dispose: () => void;
};

// Chrome's "breakout box" API: frames out of a camera track, frames into a new track.
type TrackProcessor = new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => { readable: ReadableStream<VideoFrame> };
type TrackGenerator = new (init: { kind: 'video' }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };

/** A separate one-frame buffer on the same camera. Closing this reader must
 * never stop the track used by the broadcast, so give it its own clone. */
function startPictures(camera: MediaStreamTrack, info: () => Omit<PreviewFrame, 'frame'>, failed: () => void) {
  const Processor = (window as unknown as { MediaStreamTrackProcessor: TrackProcessor }).MediaStreamTrackProcessor;
  const track = camera.clone();
  let worker: Worker;
  let processor: InstanceType<TrackProcessor> | null;
  try {
    processor = new Processor({ track, maxBufferSize: 1 });
    worker = new Worker(new URL('../workers/streamPreview.ts', import.meta.url), { type: 'module' });
  } catch (err) {
    track.stop();
    throw err;
  }
  const reader = processor.readable.getReader();
  worker.onerror = () => { if (processor) failed(); };
  worker.onmessage = async () => {
    try {
      const { value, done } = await reader.read();
      if (!processor) return value?.close();
      if (done) return failed();
      try {
        worker.postMessage({ ...info(), frame: value }, [value]);
      } catch (err) {
        value.close();
        throw err;
      }
    } catch {
      if (processor) failed();
    }
  };
  return {
    camera,
    dispose() {
      processor = null;
      worker.terminate();
      void reader.cancel().catch(() => {});
      track.stop();
    },
  };
}

/** Null when this browser can't do it; the stream then goes out without overlay. */
function startCompositor(camera: MediaStreamTrack, onFail: (message: string) => void, view: PresentationView | null): Compositor | null {
  const w = window as unknown as { MediaStreamTrackProcessor?: TrackProcessor; MediaStreamTrackGenerator?: TrackGenerator };
  if (!w.MediaStreamTrackProcessor || !w.MediaStreamTrackGenerator || typeof OffscreenCanvas === 'undefined') {
    return null;
  }
  // Both must stay referenced from here for as long as the stream runs: once
  // its stream has moved to the worker, Chrome may garbage-collect an
  // unreferenced processor, and the video then silently stops.
  let processor: { readable: ReadableStream<VideoFrame> } | null = new w.MediaStreamTrackProcessor({ track: camera });
  const generator = new w.MediaStreamTrackGenerator({ kind: 'video' });
  const worker = new Worker(new URL('../workers/streamCompositor.ts', import.meta.url), { type: 'module' });
  const setPresentation = (view: PresentationView | null) => worker.postMessage({ type: 'presentation', view });
  if (view) setPresentation(view);
  worker.postMessage({ type: 'start', readable: processor.readable, writable: generator.writable }, [
    processor.readable as unknown as Transferable,
    generator.writable as unknown as Transferable,
  ]);

  const settings = camera.getSettings();
  let width = settings.width ?? 1920;
  let height = settings.height ?? 1080;
  let wanted: StreamOverlay | null = null;
  let wantedKey = '';
  let logoUrl: string | null = null;
  let logo: OverlayLogo = null;
  let drawing = 0;
  let disposed = false;
  let frames = 0;
  let fps: number | undefined;
  let sampledAt = performance.now();
  let lastFrameAt = Date.now();

  const redraw = async () => {
    const mine = ++drawing;
    const o = wanted;
    if (!o || (!o.title && !o.logo && !o.qr)) {
      worker.postMessage({ type: 'overlay', bitmap: null });
      return;
    }
    if (o.logo !== logoUrl) {
      try {
        logo = o.logo ? await loadOverlayLogo(o.logo) : null;
        logoUrl = o.logo;
      } catch {
        logo = null; // try again on the next check-in
      }
    }
    if (mine !== drawing || disposed) return;
    const bitmap = await renderOverlayBitmap(width, height, o, logo);
    if (mine !== drawing || disposed) {
      bitmap.close();
      return;
    }
    worker.postMessage({ type: 'overlay', bitmap }, [bitmap]);
  };

  worker.onmessage = (e: MessageEvent<CompositorMessage>) => {
    if (e.data.type === 'frames') {
      const now = performance.now();
      if (now - sampledAt >= 500) fps = Math.round(((e.data.count - frames) * 1000) / (now - sampledAt));
      sampledAt = now;
      if (e.data.count !== frames) lastFrameAt = Date.now();
      debug.frames += e.data.count - frames;
      frames = e.data.count;
    } else if (e.data.type === 'size') {
      width = e.data.width;
      height = e.data.height;
      void redraw();
    } else {
      onFail(e.data.message);
    }
  };
  worker.onerror = (e) => onFail(e.message || 'worker error');

  return {
    track: generator,
    setPresentation,
    lastFrameAt: () => lastFrameAt,
    fps: () => fps,
    setOverlay(o) {
      const key = JSON.stringify(o);
      // Same overlay, and its logo (if any) is loaded: nothing to do.
      if (key === wantedKey && (!o?.logo || logoUrl === o.logo)) return;
      wantedKey = key;
      wanted = o;
      void redraw().catch((err) => console.warn('[stream] overlay', err));
    },
    dispose() {
      disposed = true;
      worker.terminate();
      generator.stop();
      processor = null;
    },
  };
}

/* ---------- mic level ---------- */

type SoundMeter = {
  /** Loudest level (dBFS) since the last call; undefined if no audio arrived meanwhile. */
  take: () => number | undefined;
  dispose: () => void;
};

type AudioTrackProcessor = new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<AudioData> };

/**
 * Measures the mic from a copy of its track (Chrome's track processor: no
 * AudioContext, so nothing waits for someone to click the display). Only
 * levels leave this function.
 */
function startSoundMeter(mic: MediaStreamTrack): SoundMeter | null {
  const w = window as unknown as { MediaStreamTrackProcessor?: AudioTrackProcessor };
  if (!w.MediaStreamTrackProcessor) return null;
  const track = mic.clone();
  // Kept referenced for as long as it runs (see startCompositor).
  let processor: { readable: ReadableStream<AudioData> } | null;
  try {
    processor = new w.MediaStreamTrackProcessor({ track });
  } catch {
    track.stop();
    return null;
  }
  const reader = processor.readable.getReader();
  let peak = 0;
  let pieces = 0;
  let stopped = false;
  void (async () => {
    try {
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        try {
          peak = Math.max(peak, peakOf(value));
          pieces++;
        } finally {
          value.close();
        }
      }
    } catch {
      /* the track ended */
    }
  })();
  return {
    take() {
      if (!pieces) return undefined;
      const p = peak;
      peak = 0;
      pieces = 0;
      return p > 0 ? Math.max(-120, 20 * Math.log10(p)) : -120;
    },
    dispose() {
      stopped = true;
      reader.cancel().catch(() => {});
      track.stop();
      processor = null;
    },
  };
}

/** Largest sample in a piece of audio, 0..1, whatever sample format Chrome hands over. */
function peakOf(a: AudioData): number {
  const format = a.format ?? 'f32-planar';
  const planes = format.endsWith('-planar') ? a.numberOfChannels : 1;
  let peak = 0;
  for (let p = 0; p < planes; p++) {
    const bytes = a.allocationSize({ planeIndex: p });
    let samples: Float32Array | Int16Array | Int32Array | Uint8Array;
    let scale: number;
    let offset = 0;
    if (format.startsWith('f32')) {
      samples = new Float32Array(bytes / 4);
      scale = 1;
    } else if (format.startsWith('s16')) {
      samples = new Int16Array(bytes / 2);
      scale = 1 / 32768;
    } else if (format.startsWith('s32')) {
      samples = new Int32Array(bytes / 4);
      scale = 1 / 2147483648;
    } else {
      samples = new Uint8Array(bytes);
      scale = 1 / 128;
      offset = 128;
    }
    a.copyTo(samples, { planeIndex: p });
    for (let i = 0; i < samples.length; i++) {
      const m = Math.abs(samples[i] - offset) * scale;
      if (m > peak) peak = m;
    }
  }
  return Math.min(1, peak);
}

/**
 * Calls `fn` every `ms`, from a tiny worker when possible. Chrome slows a
 * hidden tab's own timers to once a minute after five minutes (say, Admin
 * opened in front of the display on the display PC), which would delay Go
 * live and the stall check; a worker's timers keep their pace.
 */
function everyFewSeconds(fn: () => void, ms: number): () => void {
  try {
    const url = URL.createObjectURL(
      new Blob([`setInterval(() => postMessage(0), ${ms});`], { type: 'text/javascript' }),
    );
    const ticker = new Worker(url);
    URL.revokeObjectURL(url);
    ticker.onmessage = () => fn();
    return () => ticker.terminate();
  } catch {
    const timer = window.setInterval(fn, ms);
    return () => window.clearInterval(timer);
  }
}

/** The camera whose name contains `label` (case-insensitive); undefined = system default. */
async function findCamera(label: string): Promise<string | undefined> {
  const needle = label.trim().toLowerCase();
  if (!needle) return undefined;
  const list = async () =>
    (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  let cams = await list();
  if (!cams.some((d) => d.label)) {
    // Labels stay hidden until camera access is granted once.
    const priming = await navigator.mediaDevices.getUserMedia({ video: true });
    priming.getTracks().forEach((t) => t.stop());
    cams = await list();
  }
  const match = cams.find((d) => d.label.toLowerCase().includes(needle));
  if (!match) {
    const available = cams.map((d) => d.label).join(', ') || '(none)';
    throw new Error(`No camera matched "${label}". Available: ${available}`);
  }
  return match.deviceId;
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function describeError(err: unknown, what: 'camera' | 'microphone'): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError') {
    return `${what === 'camera' ? 'Camera' : 'Microphone'} access is blocked in Chrome on the display PC.`;
  }
  if (name === 'NotFoundError') return `No ${what} is connected to the display PC.`;
  if (name === 'NotReadableError') return `The ${what} is busy or not responding.`;
  return err instanceof Error ? err.message : String(err);
}
