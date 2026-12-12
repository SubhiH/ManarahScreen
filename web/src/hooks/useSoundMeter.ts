import { useEffect, useRef } from 'react';

/** Pauses shorter than this don't end a stretch of sound (breaths, between sentences). */
const PAUSE_MS = 10_000;
/** The meter measures audio in blocks of this length. */
const BLOCK_SECONDS = 0.1;
/** Report every this many blocks (~2s). */
const REPORT_EVERY_BLOCKS = 20;
const RETRY_MS = 30_000;
/** While not listening, repeat the status this often so the admin page keeps showing it. */
const STATUS_REPEAT_MS = 15_000;

/**
 * Runs on the audio thread, so it keeps measuring even when Chrome throttles
 * the page's timers (a hidden tab). Posts the RMS of each block — the loudest
 * channel, since a mixer may feed the imam's mic into one side only.
 */
const METER_WORKLET = `
class SoundMeter extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.blockFrames = Math.round(sampleRate * options.processorOptions.blockSeconds);
    this.sums = [];
    this.frames = 0;
  }
  process(inputs) {
    const channels = inputs[0] || [];
    if (!channels.length) return true;
    for (let c = 0; c < channels.length; c++) {
      const data = channels[c];
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      this.sums[c] = (this.sums[c] || 0) + sum;
    }
    this.frames += channels[0].length;
    if (this.frames >= this.blockFrames) {
      let loudest = 0;
      for (const sum of this.sums) loudest = Math.max(loudest, sum);
      this.port.postMessage(Math.sqrt(loudest / this.frames));
      this.sums = [];
      this.frames = 0;
    }
    return true;
  }
}
registerProcessor('sound-meter', SoundMeter);
`;

type Report =
  | { status: 'listening'; level: number; soundFor: number; silentFor: number }
  | { status: 'needs-permission' | 'suspended' | 'error'; message?: string };

/**
 * While `enabled`, keeps the default audio input open and tells the server
 * how long there has been sound (or silence). The server's smart switch makes
 * the decision; this only measures. Nothing is recorded or sent but levels.
 */
export function useSoundMeter(enabled: boolean, thresholdDb: number) {
  const thresholdRef = useRef(thresholdDb);
  useEffect(() => {
    thresholdRef.current = thresholdDb;
  }, [thresholdDb]);

  useEffect(() => {
    if (!enabled) return;
    const client = newClientId();
    let stopped = false;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let retryTimer: number | undefined;
    let statusTimer: number | undefined;
    const workletUrl = URL.createObjectURL(
      new Blob([METER_WORKLET], { type: 'application/javascript' }),
    );

    const send = (report: Report) => {
      fetch('/api/live/sound', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client, ...report }),
      }).catch(() => {});
    };
    const sendStatus = (report: Exclude<Report, { status: 'listening' }>) => {
      window.clearInterval(statusTimer);
      send(report);
      statusTimer = window.setInterval(() => send(report), STATUS_REPEAT_MS);
    };

    // Chrome may hold a new AudioContext until someone interacts with the page.
    const wake = () => {
      if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
    };
    window.addEventListener('pointerdown', wake);
    window.addEventListener('keydown', wake);

    const teardown = () => {
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
      ctx?.close().catch(() => {});
      ctx = null;
    };

    const fail = (err: unknown) => {
      if (stopped) return;
      teardown();
      sendStatus({ status: 'error', message: describeError(err) });
      retryTimer = window.setTimeout(start, RETRY_MS);
    };

    async function start() {
      try {
        if (!navigator.mediaDevices) {
          throw new Error('Microphone access needs the display to be opened over https or localhost.');
        }
        const permission = await navigator.permissions
          ?.query({ name: 'microphone' as PermissionName })
          .catch(() => null);
        if (permission?.state === 'prompt' && !stopped) sendStatus({ status: 'needs-permission' });

        // Raw input: Chrome's voice processing would boost silence and gate speech.
        const s = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          video: false,
        });
        if (stopped) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        s.getAudioTracks().forEach((t) =>
          t.addEventListener('ended', () => fail(new Error('The microphone stopped sending audio.')), {
            once: true,
          }),
        );

        const audio = new AudioContext();
        ctx = audio;
        await audio.audioWorklet.addModule(workletUrl);
        if (stopped || ctx !== audio) return;
        const meter = new AudioWorkletNode(audio, 'sound-meter', {
          processorOptions: { blockSeconds: BLOCK_SECONDS },
        });
        // Silent path to the speakers: keeps the graph running, plays nothing.
        const mute = audio.createGain();
        mute.gain.value = 0;
        audio.createMediaStreamSource(s).connect(meter).connect(mute).connect(audio.destination);

        const started = performance.now();
        let lastSound: number | null = null;
        let stretchStart = 0;
        let peak = -120;
        let blocks = 0;
        meter.port.onmessage = (e: MessageEvent<number>) => {
          const now = performance.now();
          const db = e.data > 0 ? Math.max(-120, 20 * Math.log10(e.data)) : -120;
          peak = Math.max(peak, db);
          if (db >= thresholdRef.current) {
            if (lastSound === null || now - lastSound > PAUSE_MS) stretchStart = now;
            lastSound = now;
          }
          if (++blocks % REPORT_EVERY_BLOCKS) return;
          window.clearInterval(statusTimer);
          const inStretch = lastSound !== null && now - lastSound <= PAUSE_MS;
          send({
            status: 'listening',
            level: Math.round(peak),
            soundFor: inStretch ? (now - stretchStart) / 1000 : 0,
            silentFor: (now - (lastSound ?? started)) / 1000,
          });
          peak = -120;
        };

        const checkRunning = () => {
          if (!stopped && ctx === audio && audio.state !== 'running') {
            sendStatus({
              status: 'suspended',
              message: 'Chrome is holding the audio until someone clicks or taps the display once.',
            });
          }
        };
        audio.addEventListener('statechange', checkRunning);
        await Promise.race([audio.resume(), new Promise((r) => setTimeout(r, 1000))]).catch(() => {});
        checkRunning();
      } catch (err) {
        fail(err);
      }
    }

    start();
    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      window.clearInterval(statusTimer);
      window.removeEventListener('pointerdown', wake);
      window.removeEventListener('keydown', wake);
      teardown();
      URL.revokeObjectURL(workletUrl);
    };
  }, [enabled]);
}

function newClientId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);
}

function describeError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError') {
    return "Microphone access is blocked. Allow it from the icon in Chrome's address bar on the display, and check the computer's microphone privacy settings.";
  }
  if (name === 'NotFoundError') return 'No microphone or audio input is connected.';
  if (name === 'NotReadableError') {
    return 'The audio input is busy or not responding — another app may be using it.';
  }
  return err instanceof Error ? err.message : String(err);
}
