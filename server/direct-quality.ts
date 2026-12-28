import { FULL_HD, HD, type StableRate } from './relay-quality';
import type { StreamQuality } from './stream';

// RTMP viewers keep the same picture size and audio format across encoder changes.
// Keep two emergency rates for connections below the relay's minimum.
export function directLevels(height: number) {
  return [...(height === 1080 ? FULL_HD : HD),
    { height, videoKbps: 450, audioKbps: 64 }, { height, videoKbps: 300, audioKbps: 64 }];
}

export function planDirectStart(quality: StreamQuality, uploadMbps: number, copies: number, saved?: StableRate) {
  const height = quality === '1080p' ? 1080 : 720;
  const levels = directLevels(height);
  const budget = uploadMbps > 0 ? uploadMbps * 800 : Infinity;
  const cost = (level: number) => Math.round((levels[level].videoKbps + levels[level].audioKbps) * 1.08) * copies;
  let ceiling = 0;
  while (ceiling < levels.length - 1 && cost(ceiling) > budget) ceiling++;
  const now = Date.now();
  const recent = saved && saved.height === height && saved.at <= now && now - saved.at < 7 * 86400_000 &&
    levels.some(l => l.videoKbps === saved.videoKbps);
  const initial = recent ? Math.min(3000, saved.videoKbps)
    : uploadMbps ? levels[ceiling].videoKbps : copies > 1 ? 1000 : height === 1080 ? 1800 : 1400;
  const level = Math.max(ceiling, levels.findIndex(l => l.videoKbps <= initial));
  return { height, copies, ceiling, level, videoKbps: levels[level].videoKbps,
    totalKbps: cost(level), overBudget: cost(level) > budget };
}

/** Direct has no receipt protocol. Only probe higher after every local
 * output has sustained real-time progress with enough actual video traffic. */
export class DirectBitrate {
  private since?: number;
  private last?: number;
  private nextProbe = 0;
  stable?: StableRate;
  readonly levels;
  constructor(readonly plan: ReturnType<typeof planDirectStart>) {
    this.levels = directLevels(plan.height);
  }

  reduced(now: number) {
    this.stable = undefined;
    this.since = undefined;
    this.nextProbe = now + 300_000;
  }

  observe(now: number, level: number, healthy: boolean) {
    if (!healthy || (this.last !== undefined && now - this.last > 6000)) this.since = undefined;
    this.last = now;
    if (!healthy) return false;
    this.since ??= now;
    const duration = now - this.since;
    const { height, videoKbps } = this.levels[level];
    if (duration >= 90_000) this.stable = { height, videoKbps, at: now };
    if (duration < 180_000 || level <= this.plan.ceiling || now < this.nextProbe) return false;
    this.since = undefined;
    return true;
  }
}
