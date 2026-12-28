import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FULL_HD, HD, RelayBitrate } from '../server/relay-quality';

const healthy = {
  connected: true, lanes: 8, queueAgeMs: 300, reserveMs: 19_500, receive30sKbps: 2050,
  pace: 1, tooSlow: false, recentlyDropped: false, statusAgeMs: 200, fillSeconds: 20,
};
const at = (kbps: number) => FULL_HD.findIndex(l => l.videoKbps === kbps);

test('jitter, initial buffering and a transient lane loss do not lower 1080p', () => {
  const auto = new RelayBitrate(FULL_HD);
  for (let i = 0; i < 60; i++) {
    const s = i < 10 ? { ...healthy, fillSeconds: undefined, reserveMs: 0, pace: 0 }
      : { ...healthy, lanes: i % 4 === 0 ? 7 : 8, queueAgeMs: [2100, 3900, 600, 2800][i % 4] };
    assert.equal(auto.observe(2000 * i, at(1800), s), undefined);
  }
});

test('sustained backlog with uneven progress responds before a relay alarm and skips unaffordable steps', () => {
  const auto = new RelayBitrate(FULL_HD);
  const changes = [3300, 4300, 3900, 6200, 7000].map((queueAgeMs, i) =>
    auto.observe(i * 2000, at(3000), { ...healthy, queueAgeMs, receive30sKbps: 2700 }));
  assert.deepEqual(changes.filter(Boolean), [{ level: at(1800), reason: 'backlog' }]);
  // Already draining the old backlog. Avoid another encoder restart.
  for (let i = 1; i <= 15; i++) {
    assert.equal(auto.observe(8000 + i * 2000, at(1800), { ...healthy, queueAgeMs: 7400 - i * 280 }), undefined);
  }
});

test('reserve pressure and new pauses trigger reductions, latched warnings do not repeat', () => {
  const auto = new RelayBitrate(FULL_HD);
  const low = { ...healthy, queueAgeMs: 2300, reserveMs: 9000, pace: 0.75, receive30sKbps: undefined };
  for (let i = 0; i < 4; i++) assert.equal(auto.observe(i * 2000, at(2200), low), undefined);
  assert.equal(auto.observe(8000, at(2200), low)?.level, at(1800));
  const warning = { ...healthy, tooSlow: true };
  assert.equal(auto.observe(10000, at(1800), warning), undefined);
  for (let i = 6; i <= 9; i++) auto.observe(i * 2000, at(1800), warning);
  assert.equal(auto.observe(20000, at(1800), warning)?.level, at(1400));
  for (let i = 11; i < 28; i++) assert.equal(auto.observe(i * 2000, at(1400), warning), undefined);
  assert.equal(auto.observe(56000, at(1400), { ...warning, underruns: 1 })?.level, at(1000));
});

test('old frames clearing after a reduction do not force a second drop while the new rate fits', () => {
  const auto = new RelayBitrate(FULL_HD);
  const s = { ...healthy, receive30sKbps: 2700, reserveMs: 16000 };
  assert.equal(auto.observe(0, at(3000), { ...s, tooSlow: true })?.level, at(1800));
  for (const [i, queueAgeMs] of [6400, 6700, 7000, 7800, 7900, 7300, 6850, 5500, 4600, 3200, 1800].entries()) {
    assert.equal(auto.observe(2000 + i * 2000, at(1800), { ...s, queueAgeMs }), undefined);
  }
  assert.equal(auto.observe(24000, at(1800), { ...s, underruns: 1 })?.level, at(1400));
});

test('learn only sustained delivery, probe above the starting bitrate and back off after congestion', () => {
  const auto = new RelayBitrate(FULL_HD);
  for (let i = 0; i < 90; i++) {
    assert.equal(auto.observe(i * 2000, at(1800), healthy), undefined);
    if (i < 45) assert.equal(auto.stable, undefined);
  }
  assert.equal(auto.stable?.videoKbps, 1800);
  assert.equal(auto.observe(180000, at(1800), healthy)?.level, at(2200));
  for (let i = 91; i < 96; i++) auto.observe(i * 2000, at(2200), healthy);
  assert.equal(auto.observe(192000, at(2200), { ...healthy, tooSlow: true, receive30sKbps: 2600 })?.level, at(1800));
  for (let i = 97; i < 246; i++) assert.equal(auto.observe(i * 2000, at(1800), healthy), undefined);
  assert.equal(auto.observe(492000, at(1800), healthy)?.level, at(2200));
});

test('stale feedback, outages and low-traffic scenes never prove capacity', () => {
  for (const patch of [{ statusAgeMs: 9000 }, { connected: false }, { lanes: 0 },
    { receive30sKbps: 300 }, { receive30sKbps: undefined }, { recentlyDropped: true }]) {
    const auto = new RelayBitrate(HD);
    for (let i = 0; i < 110; i++) assert.equal(auto.observe(i * 2000, 2, { ...healthy, ...patch }), undefined);
    assert.equal(auto.stable, undefined);
  }
});

test('both resolutions respect the floor and ceiling', () => {
  for (const levels of [HD, FULL_HD]) {
    const auto = new RelayBitrate(levels);
    for (let i = 0; i <= 100; i++) assert.equal(auto.observe(i * 2000, 0, { ...healthy, receive30sKbps: 5000 }), undefined);
    const floor = levels.length - 1;
    assert.deepEqual(auto.observe(202000, floor, { ...healthy, tooSlow: true }), { level: floor, reason: 'floor' });
  }
});
