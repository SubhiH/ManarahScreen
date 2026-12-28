// Keep the platform connections open by changing only the encoder's bitrate.
// Each step includes the same audio track. No second upload or speed test.
function levels(height: number, rates: number[]) {
  return rates.map(videoKbps => ({ height, videoKbps, audioKbps: 128 }));
}
export const HD = levels(720, [3000, 2500, 2200, 2000, 1800, 1400, 1000, 700]);
export const FULL_HD = levels(1080, [4500, 3600, 3000, 2500, 2200, 1800, 1400, 1000, 700]);

export type StableRate = { height: number; videoKbps: number; at: number };

export function relayStart(height: number, saved?: StableRate, now = Date.now()) {
  const ladder = height === 1080 ? FULL_HD : HD;
  const recent = saved && saved.height === height && saved.at <= now && now - saved.at < 7 * 86400_000 &&
    ladder.some(l => l.videoKbps === saved.videoKbps);
  // A previously fast connection still has to prove it can sustain the top steps.
  const rate = recent ? Math.min(3000, saved.videoKbps) : height === 1080 ? 1800 : 1400;
  return ladder.findIndex(l => l.videoKbps === rate);
}

type Feedback = {
  connected: boolean; lanes?: number; queueAgeMs: number; reserveMs?: number;
  receive30sKbps?: number; pace?: number; tooSlow: boolean; recentlyDropped: boolean;
  underruns?: number; fillSeconds?: number; statusAgeMs?: number;
};

export type RateChange = { level: number; reason: 'backlog' | 'reserve' | 'stable' | 'floor' };

/** One controller per live broadcast. Samples arrive every two seconds.
 * Use the age of unconfirmed video, including when the relay is still filling.
 * Wire speed alone includes retransmissions and can overstate useful capacity. */
export class RelayBitrate {
  private pressure?: { at: number; age: number };
  private steadySince?: number;
  private lastChange?: number;
  private lastCheck?: number;
  private nextProbe = 0;
  private warning = false;
  private pauses = 0;
  private floor = false;
  stable?: StableRate;

  constructor(private ladder: typeof HD) {}

  observe(now: number, level: number, s: Feedback): RateChange | undefined {
    const missed = this.lastCheck !== undefined && now - this.lastCheck > 6000;
    this.lastCheck = now;
    if (missed || !s.connected || !s.lanes || (s.statusAgeMs ?? Infinity) > 4000) {
      this.steadySince = this.pressure = undefined;
      return;
    }
    const age = s.queueAgeMs;
    const reserve = s.reserveMs ?? 0;
    const pace = s.pace ?? 0;
    // Reserve starts empty on purpose. Only interpret depletion after playout began.
    const low = s.fillSeconds !== undefined && reserve < 12_000 && pace < 0.95 && age >= 2000;
    const urgent = (s.tooSlow && !this.warning) || (s.underruns ?? 0) > this.pauses;
    if (!s.tooSlow) this.warning = false;
    if (age >= 3000 || low) this.pressure ??= { at: now, age };
    else this.pressure = undefined;
    const confirmed = s.receive30sKbps ?? 0;
    // A static scene can encode far below the cap. Do not mistake an idle
    // encoder or missing feedback for evidence that a higher rate will fit.
    const healthy = !s.tooSlow && !s.recentlyDropped && !urgent && age < 5000 &&
      reserve >= 15_000 && confirmed >= this.ladder[level].videoKbps * 0.8;
    if (healthy) this.steadySince ??= now;
    else this.steadySince = undefined;
    const stableMs = now - (this.steadySince ?? now);
    const sinceChange = this.lastChange === undefined ? Infinity : now - this.lastChange;
    if (sinceChange < 12_000) return;

    // Require sustained pressure, but tolerate jitter between observations.
    // Reassess a long queue after each window so a shrinking backlog can drain.
    const window = this.pressure;
    const sustained = window && now - window.at >= 8000;
    // Old, larger frames can still be in flight when a new encoder starts.
    // While the relay can carry the new rate, let those frames clear first.
    const catchingUp = sinceChange < 30_000 && reserve >= 12_000 &&
      confirmed >= (this.ladder[level].videoKbps + 128) * 1.08;
    const congested = sustained && !catchingUp && age >= window.age - 500 && (age >= 5500 || low);
    if (sustained) this.pressure = { at: now, age };
    if (urgent || congested) {
      this.warning = s.tooSlow;
      this.pauses = s.underruns ?? this.pauses;
      this.steadySince = undefined;
      if (level === this.ladder.length - 1) {
        if (this.floor) return;
        this.floor = true;
        return { level, reason: 'floor' };
      }
      let next = level + 1;
      // A full 30-second receipt window can justify skipping several steps.
      // With no reliable estimate, move one step and measure again.
      while (confirmed > 0 && next < this.ladder.length - 1 &&
          (this.ladder[next].videoKbps + 128) * 1.08 > confirmed * 0.85) next++;
      if (this.stable && this.stable.videoKbps > this.ladder[next].videoKbps) this.stable = undefined;
      this.lastChange = now;
      this.pressure = undefined;
      this.nextProbe = now + 5 * 60_000;
      return { level: next, reason: low || urgent ? 'reserve' : 'backlog' };
    }

    if (stableMs < 90_000 || reserve < 18_000 || age >= 2000 || pace < 0.98) return;
    this.stable = { height: this.ladder[level].height, videoKbps: this.ladder[level].videoKbps, at: now };
    if (level === 0 || stableMs < 180_000 || now < this.nextProbe) return;
    this.steadySince = undefined;
    this.floor = false;
    this.lastChange = now;
    return { level: level - 1, reason: 'stable' };
  }
}
