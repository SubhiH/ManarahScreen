import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { RelayClient, RelayError } from './relay';
import { QUEUE_MS } from './relay-v2';
import { cpuTotals, encoderOptions, monitorUpload, resolveFfmpeg } from './stream';
import { startLoopMonitor, streamEvent } from './stream-log';

// Older Admin builds send only a bitrate. Keep those requests unambiguous.
export function testHeight(kbps: number, height?: number) {
  const size = height === undefined ? (kbps === 4500 ? 1080 : 720) : height;
  if (size === 720 && [1400, 2000, 3000].includes(kbps)) return size;
  if (size === 1080 && [1800, 3000, 4500].includes(kbps)) return size;
  throw new RelayError('Choose a supported test resolution and bitrate.');
}

export function videoTestArgs(seconds: number, kbps: number, relay = true, height?: number) {
  const size = testHeight(kbps, height) === 1080 ? '1920x1080' : '1280x720';
  // Use a relative font name so the Windows drive separator never enters the filter.
  const font = [
    ['C:/Windows/Fonts', 'arial.ttf'],
    ['/System/Library/Fonts/Supplemental', 'Arial.ttf'],
    ['/usr/share/fonts/truetype/dejavu', 'DejaVuSans.ttf'],
  ].find(([dir, name]) => existsSync(dir + '/' + name));
  const label = "text='Frame %{n}    Source %{pts} s':fontsize=46:x=40:y=40:fontcolor=white:box=1:boxcolor=black";
  const rate = kbps + 'k';
  return { cwd: font?.[0], args: [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-re', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds), '-vf', 'drawtext=' + (font ? 'fontfile=' + font[1] + ':' : '') + label,
    '-c:v', 'libx264', ...encoderOptions(relay), '-profile:v', 'high',
    '-b:v', rate, '-minrate', rate, '-maxrate', rate, '-bufsize', kbps * 2 + 'k',
    '-x264-params', 'nal-hrd=cbr', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
    '-f', 'mpegts', '-progress', 'pipe:2', '-nostats', 'pipe:1',
  ] };
}

type Phase = 'waiting' | 'connecting' | 'running' | 'finishing' | 'pass' | 'fail' | 'incomplete';
export type VideoReport = {
  height: number; lanes: number; parsedFrames?: number; skippedFrames?: number; recoveredChunks?: number;
  underruns?: number; peakLanes?: number; drain?: string;
  testId: string; seconds: number; videoKbps: number; phase: Phase; frames: number;
  elapsedMs: number; encodedBytes: number; receivedBytes: number; peakAgeMs: number;
  encodedKbps?: number; note?: string; at: number;
  wireKbps5?: number; wireKbps30?: number; wireBytes?: number; confirmedAvgKbps?: number;
  peakBytes?: number; dropped?: number; abandonedChunks?: number; catchUpMs?: number;
};

// A pass covers only this upload at the tested rate. A capped source cannot
// establish how much *additional* bandwidth is available for headroom.
export class VideoTest {
  readonly report: VideoReport;
  private cancelEncoder?: () => void;
  constructor(private client: RelayClient, seconds: number, videoKbps: number, height?: number) {
    this.report = { height: testHeight(videoKbps, height), lanes: client.lanes, testId: client.testId, seconds, videoKbps, at: Date.now(), phase: 'waiting',
      frames: 0, elapsedMs: 0, encodedBytes: 0, receivedBytes: 0, peakAgeMs: 0 };
  }

  private end(phase: 'pass' | 'fail' | 'incomplete', note: string) {
    if (this.report.note) return;
    Object.assign(this.report, { phase, note, at: Date.now() });
    streamEvent('relay.video_test_result', { ...this.report });
  }

  cancel(note: string) {
    this.end('incomplete', note);
    this.cancelEncoder?.();
    this.client.abort();
  }

  async run() {
    const r = this.report;
    if (r.note) return;
    const loop = startLoopMonitor();
    let timer: NodeJS.Timeout | undefined;
    let timeout: NodeJS.Timeout | undefined;
    let stopTelemetry: (() => void) | undefined;
    let speed: number | undefined;
    try {
      r.phase = 'connecting';
      await this.client.connectTestVideo();
      if (r.note) return;
      const capture = () => {
        const stats = this.client.stats();
        r.parsedFrames = stats.framesParsed;
        r.skippedFrames = stats.skippedFrames;
        r.recoveredChunks = stats.recoveredChunks;
        r.underruns = stats.underruns;
        r.peakLanes = stats.peakLanes;
        r.peakBytes = stats.peakBytes;
        r.peakAgeMs = Math.max(r.peakAgeMs, stats.peakAgeMs ?? 0, stats.queueAgeMs);
        r.dropped = stats.dropped;
        r.abandonedChunks = stats.abandonedChunks;
        return stats;
      };
      const { cwd, args } = videoTestArgs(r.seconds, r.videoKbps, !!r.lanes, r.height);
      const child = spawn(resolveFfmpeg(), args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.cancelEncoder = () => child.kill('SIGKILL');
      r.phase = 'running';
      const start = performance.now();
      let last = start, bytes = 0, cpu = cpuTotals();
      streamEvent('relay.video_test_start', { height: r.height, lanes: r.lanes, testId: r.testId, seconds: r.seconds, videoKbps: r.videoKbps });
      let fps: number | undefined;
      stopTelemetry = monitorUpload(this.client, () => ({
        level: r.videoKbps, speed, height: r.height, encoderFps: fps, fastPreset: false,
      }));
      child.stdout.on('data', (buf: Buffer) => {
        if (r.note) return;
        r.encodedBytes += buf.length;
        this.client.write(buf);
      });
      createInterface({ input: child.stderr }).on('line', line => {
        if (line.startsWith('speed=')) speed = parseFloat(line.slice(6));
        if (line.startsWith('fps=')) fps = parseFloat(line.slice(4));
        if (!r.note && /^frame=\s*\d+$/.test(line)) r.frames = Number(line.slice(6));
      });
      // In-order payload and relay traffic count different things.
      // Freeze the upload measurements before the relay plays its reserve.
      const rates = (stats: ReturnType<RelayClient['stats']>, elapsed: number) => {
        r.receivedBytes = stats.receivedBytes;
        r.confirmedAvgKbps = Math.round(8 * r.receivedBytes / Math.max(1, elapsed));
        r.wireKbps5 = stats.wireKbps5;
        r.wireKbps30 = stats.wireKbps30;
        r.wireBytes = stats.wireBytes;
      };
      const sample = () => {
        if (r.note) return;
        const now = performance.now();
        const stats = capture();
        if (r.phase === 'running') r.elapsedMs = Math.round(now - start);
        rates(stats, now - start);
        r.encodedKbps = Math.round(8 * r.encodedBytes / Math.max(1, r.elapsedMs));
        const current = cpuTotals();
        const hostCpuPct = Math.round(100 * (1 - (current.idle - cpu.idle) / Math.max(1, current.total - cpu.total)));
        streamEvent('relay.video_test_sample', { testId: r.testId, elapsedMs: r.elapsedMs, frames: r.frames,
          encodedKbps: Math.round(8 * (r.encodedBytes - bytes) / Math.max(1, now - last)),
          hostCpuPct, ...loop.sample(), relay: stats });
        cpu = current;
        last = now;
        bytes = r.encodedBytes;
        if (stats.problem || stats.dropped || stats.abandonedChunks || stats.resets) {
          const limit = stats.lastGap && 'reason' in stats.lastGap ? stats.lastGap.reason : undefined;
          const cause = limit === 'time' ? '60-second' : limit === 'bytes' ? '48 MiB' : 'piece count';
          this.end('fail', stats.problem ?? (stats.dropped
            ? `The PC reached its ${cause} queue limit and discarded video. Upload fell behind.`
            : stats.resets ? 'The relay session restarted.' : 'The relay reported missing video.'));
          this.cancelEncoder?.();
        } else if (stats.skippedFrames) {
          this.end('fail', 'Relay reported skipped frames.');
          this.cancelEncoder?.();
        } else if (!r.lanes && (!stats.connected || stats.queueAgeMs >= 10_000)) {
          this.end('fail', stats.connected ? 'Upload fell at least 10 seconds behind.' : 'Relay disconnected.');
          this.cancelEncoder?.();
        }
      };
      timer = setInterval(sample, 1000);
      timeout = setTimeout(() => this.cancel('Encoder could not finish in real time.'), r.seconds * 1000 + 5000);
      const [code] = await once(child, 'close');
      this.cancelEncoder = undefined;
      clearTimeout(timeout);
      if (r.note) return;
      sample();
      if (r.note) return;
      if (code !== 0 || r.frames !== r.seconds * 30 || !r.encodedBytes) {
        return this.end('incomplete', 'Check FFmpeg, drawtext and the source frame count.');
      }
      r.phase = 'finishing';
      r.encodedKbps = Math.round(r.encodedBytes * 8 / (r.seconds * 1000));
      const duration = performance.now() - start;
      const finishAge = this.client.stats().queueAgeMs;
      while (!r.note && !this.client.drainResult && this.client.pendingBytes &&
          performance.now() - start - duration < (r.lanes ? QUEUE_MS : 5000)) await delay(100);
      clearInterval(timer);
      if (r.note) return;
      const uploadMs = performance.now() - start;
      r.catchUpMs = Math.round(uploadMs - duration);
      rates(capture(), uploadMs);
      if (!this.client.connected || r.receivedBytes !== r.encodedBytes || (!r.lanes && finishAge >= 5000)) {
        return this.end('fail', 'Upload fell behind or the relay did not confirm all bytes.');
      }
      if (Math.abs(duration - r.seconds * 1000) > 3000 || r.encodedKbps < r.videoKbps) {
        return this.end('incomplete', 'The source did not sustain the test rate in real time.');
      }
      await this.client.stop();
      const final = capture();
      r.wireBytes = final.wireBytes ?? r.wireBytes;
      r.drain = this.client.drainResult;
      if (r.lanes && (r.peakLanes !== r.lanes || r.parsedFrames !== r.frames || r.skippedFrames ||
          r.underruns || final.undecodableFrames || final.abandonedChunks)) {
        return this.end('fail', 'Check the lane count, parsed frames and relay interruptions.');
      }
      if (this.client.drainResult !== 'drained') return this.end('fail', 'Relay did not confirm the final drain.');
      if (r.catchUpMs > Math.max(5000, duration * 0.05)) {
        return this.end('fail', 'All video arrived, but the upload needed extra time after encoding stopped. This rate was not sustained.');
      }
      const warning = r.peakAgeMs > 5000 ? 'Upload recovered after a backlog. ' : '';
      this.end('pass', warning + 'Upload and drain confirmed. Viewer playback and spare capacity are unverified.');
    } catch (error) {
      this.end('incomplete', error instanceof RelayError ? error.message : 'Could not run the test. Check the relay connection and FFmpeg.');
    } finally {
      clearInterval(timer);
      clearTimeout(timeout);
      loop.stop();
      this.cancelEncoder?.();
      if (!this.client.drainResult) this.client.abort();
      stopTelemetry?.();
    }
  }
}
