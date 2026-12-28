import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Streamer, resolveFfmpeg } from '../server/stream';
import { test } from 'node:test';
import { planDirectStart, DirectBitrate } from '../server/direct-quality';

test('Direct budgets one upload per platform and keeps the selected resolution', () => {
  const one = planDirectStart('1080p', 4.39, 1);
  const both = planDirectStart('1080p', 4.39, 2);
  assert.equal(one.videoKbps, 3000);
  assert.equal(both.videoKbps, 1400);
  assert.equal(both.height, 1080);
  assert.equal(both.totalKbps, 3300);
  assert.equal(planDirectStart('720p', 2.11, 2).videoKbps, 450);
  assert.equal(planDirectStart('720p', 0.2, 1).overBudget, true);
  assert.equal(planDirectStart('720p', 0, 0).totalKbps, 0);
});

test('Direct starts conservatively without a measurement and respects budget and history expiry', () => {
  const saved = { height: 1080, at: Date.now(), videoKbps: 2500 };
  assert.equal(planDirectStart('1080p', 0, 2).videoKbps, 1000);
  assert.equal(planDirectStart('1080p', 0, 2, saved).videoKbps, 2500);
  assert.equal(planDirectStart('1080p', 4.39, 2, saved).videoKbps, 1400);
  assert.equal(planDirectStart('720p', 0, 1, saved).videoKbps, 1400);
  assert.equal(planDirectStart('1080p', 0, 1, { ...saved, at: 1 }).videoKbps, 1800);
});

test('Direct requires sustained evidence, honors its ceiling and backs off after a reduction', () => {
  const plan = planDirectStart('1080p', 0, 2);
  const control = new DirectBitrate(plan);
  const level = plan.level;
  for (let t = 0; t < 180000; t += 2000) {
    assert.equal(control.observe(t, level, true), false);
  }
  assert.equal(control.stable?.videoKbps, 1000);
  assert.equal(control.observe(180000, level, true), true);
  control.reduced(200000);
  assert.equal(control.stable, undefined);
  for (let t = 202000; t < 500000; t += 2000) assert.equal(control.observe(t, level, true), false);
  assert.equal(control.observe(500000, level, true), true);
  const capped = planDirectStart('1080p', 4.39, 2);
  const limited = new DirectBitrate(capped);
  for (let t = 0; t < 300000; t += 2000) assert.equal(limited.observe(t, capped.level, true), false);
});

test('Direct forgets uninterrupted health on missed samples or a stalled platform', () => {
  const plan = planDirectStart('720p', 0, 1);
  const control = new DirectBitrate(plan);
  for (let t = 0; t < 160000; t += 2000) control.observe(t, plan.level, true);
  assert.ok(control.stable);
  assert.equal(control.observe(200000, plan.level, true), false);
  assert.equal(control.observe(202000, plan.level, false), false);
  assert.equal(control.observe(204000, plan.level, true), false);
});

test('both Direct publishers survive a clock reset and flush audio and delayed video on stop', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'direct-flv-'));
  const ffmpeg = resolveFfmpeg();
  const stream = new Streamer({ log: () => {} });
  t.after(async () => {
    await stream.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const input = execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '2',
    '-c:v', 'mpeg2video', '-c:a', 'mp2', '-f', 'mpegts', 'pipe:1',
  ]);
  stream.start('720p', planDirectStart('720p', 0, 2));
  const outputs = ['youtube', 'facebook'] as const;
  for (const id of outputs) stream.setDestination({ id, label: id, url: join(directory, id + '.flv'), key: '' });
  for (const session of ['first', 'second']) {
    assert.ok((await stream.acceptChunk({ session, client: 'test', seq: 0, hasAudio: true }, input)).ok);
  }
  assert.equal(await stream.stop(), true);
  for (const id of outputs) {
    const frames = execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', join(directory, id + '.flv'),
      '-f', 'framecrc', 'pipe:1'], { encoding: 'utf8' });
    assert.match(frames, /1280x720/);
    assert.equal(frames.match(/^0,/gm)?.length, 120);
    assert.ok((frames.match(/^1,/gm)?.length ?? 0) > 175);
  }
});
