import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { RelayClient } from './relay';
import { cpuTotals, resolveFfmpeg } from './stream';
import { startLoopMonitor, streamEvent } from './stream-log';

export function videoTestArgs(seconds: number, kbps: number) {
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
    '-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds), '-vf', 'drawtext=' + (font ? 'fontfile=' + font[1] + ':' : '') + label,
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high',
    '-b:v', rate, '-minrate', rate, '-maxrate', rate, '-bufsize', kbps * 2 + 'k',
    '-x264-params', 'nal-hrd=cbr', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
    '-f', 'mpegts', '-progress', 'pipe:2', '-nostats', 'pipe:1',
  ] };
}

type Phase = 'waiting' | 'connecting' | 'running' | 'finishing' | 'pass' | 'fail' | 'incomplete';
export type VideoReport = {
  testId: string; seconds: number; videoKbps: number; phase: Phase; frames: number;
  elapsedMs: number; encodedBytes: number; receivedBytes: number; peakAgeMs: number;
  encodedKbps?: number; receiveKbps?: number; note?: string; at: number;
};

// A pass covers only this upload at the tested rate. A capped source cannot
// establish how much *additional* bandwidth is available for headroom.
export class VideoTest {
  readonly report: VideoReport;
  private cancelEncoder?: () => void;
  constructor(private client: RelayClient, seconds: number, videoKbps: number) {
    this.report = { testId: client.sessionId, seconds, videoKbps, at: Date.now(), phase: 'waiting',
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
    try {
      r.phase = 'connecting';
      await this.client.connectTestVideo();
      if (r.note) return;
      const { cwd, args } = videoTestArgs(r.seconds, r.videoKbps);
      const child = spawn(resolveFfmpeg(), args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.cancelEncoder = () => child.kill('SIGKILL');
      r.phase = 'running';
      const start = performance.now();
      let last = start, bytes = 0, cpu = cpuTotals();
      streamEvent('relay.video_test_start', { testId: r.testId, seconds: r.seconds, videoKbps: r.videoKbps });
      child.stdout.on('data', (buf: Buffer) => {
        if (r.note) return;
        r.encodedBytes += buf.length;
        this.client.write(buf);
      });
      createInterface({ input: child.stderr }).on('line', line => {
        if (!r.note && /^frame=\s*\d+$/.test(line)) r.frames = Number(line.slice(6));
      });
      const sample = () => {
        if (r.note) return;
        const now = performance.now();
        const stats = this.client.stats();
        r.elapsedMs = Math.round(now - start);
        if (stats.connected) r.receivedBytes = stats.receivedBytes;
        r.encodedKbps = Math.round(8 * r.encodedBytes / Math.max(1, r.elapsedMs));
        r.peakAgeMs = Math.max(r.peakAgeMs, stats.queueAgeMs);
        r.receiveKbps = stats.receiveKbps;
        const current = cpuTotals();
        const hostCpuPct = Math.round(100 * (1 - (current.idle - cpu.idle) / Math.max(1, current.total - cpu.total)));
        streamEvent('relay.video_test_sample', { testId: r.testId, elapsedMs: r.elapsedMs, frames: r.frames,
          encodedKbps: Math.round(8 * (r.encodedBytes - bytes) / Math.max(1, now - last)),
          hostCpuPct, ...loop.sample(), relay: stats });
        cpu = current;
        last = now;
        bytes = r.encodedBytes;
        if (stats.skippedFrames) {
          this.end('fail', 'Relay reported skipped frames.');
          this.cancelEncoder?.();
        } else if (!stats.connected || stats.queueAgeMs >= 10_000) {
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
      while (!r.note && this.client.connected && this.client.pendingBytes && performance.now() - start - duration < 5000) await delay(100);
      clearInterval(timer);
      if (r.note) return;
      r.receivedBytes = this.client.stats().receivedBytes;
      r.receiveKbps = Math.round(r.receivedBytes * 8 / (performance.now() - start));
      if (!this.client.connected || r.receivedBytes !== r.encodedBytes || finishAge >= 5000) {
        return this.end('fail', 'Upload fell behind or the relay did not confirm all bytes.');
      }
      if (Math.abs(duration - r.seconds * 1000) > 3000 || r.encodedKbps < r.videoKbps) {
        return this.end('incomplete', 'The source did not sustain the test rate in real time.');
      }
      await this.client.stop();
      if (this.client.drainResult !== 'drained') return this.end('fail', 'Relay did not confirm the final drain.');
      const warning = r.peakAgeMs > 5000 ? 'Upload recovered after a backlog. ' : '';
      this.end('pass', warning + 'Upload and drain confirmed. Viewer playback and spare capacity are unverified.');
    } catch {
      this.end('incomplete', 'Could not run the test. Check the relay connection and FFmpeg.');
    } finally {
      clearInterval(timer);
      clearTimeout(timeout);
      loop.stop();
      this.cancelEncoder?.();
      if (!this.client.drainResult) this.client.abort();
    }
  }
}
