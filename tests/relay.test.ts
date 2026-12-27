// Run with node --import tsx --test tests/relay.test.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { RelayClient, RelayRecovery, relayConfig, relayReceiveRate } from '../server/relay';
import { parseRelayPaste } from '../web/src/lib/relayPaste';
import { planStreamStart, relayBacklogLevel, Streamer } from '../server/stream';
import { RelayQueue } from '../server/relay-queue';
import { VideoTest } from '../server/relay-test';
import { startLoopMonitor } from '../server/stream-log';

const key = 'test-only'.repeat(5);

test('configuration requires a dedicated HTTPS origin and secret', (t) => {
  const old = { ...process.env };
  t.after(() => { process.env = old; });
  process.env.STREAM_RELAY_KEY = key;
  for (const url of ['http://relay.example', 'https://user@relay.example', 'https://relay.example/path', 'https://relay.example/?query']) {
    process.env.STREAM_RELAY_URL = url;
    assert.equal(relayConfig(), undefined);
  }
  process.env.STREAM_RELAY_URL = 'https://relay.example/';
  assert.equal(relayConfig()?.endpoint, 'wss://relay.example/api/relay/video');
  delete process.env.STREAM_RELAY_KEY;
  assert.equal(relayConfig(), undefined);
});

test('paste accepts the two lines copied from Muse, including Windows newlines and padding', () => {
  const origin = 'https://mic-relay-example.azurewebsites.net';
  const padded = key + '==';
  const urlLine = 'STREAM_RELAY_URL=' + origin;
  const keyLine = 'STREAM_RELAY_KEY=' + padded;
  for (const text of ['\n' + urlLine + '\n' + keyLine + '\n', '\r\n' + keyLine + '\r\n' + urlLine + '\r\n']) {
    const pair = parseRelayPaste(text);
    assert.deepEqual(pair, { origin, key: padded });
    assert.equal(relayConfig(pair)?.key, padded);
  }
  for (const text of [urlLine, keyLine, urlLine + '\n' + urlLine, urlLine + '\n' + keyLine + '\nPORT=4000']) {
    assert.equal(parseRelayPaste(text), undefined);
  }
});

test('a new pair never borrows credentials from the environment', (t) => {
  const old = { ...process.env };
  t.after(() => { process.env = old; });
  process.env.STREAM_RELAY_URL = 'https://old.example';
  process.env.STREAM_RELAY_KEY = key;
  assert.equal(relayConfig({ origin: 'https://new.example', key: '' }), undefined);
  assert.equal(relayConfig({ origin: '', key }), undefined);
  assert.equal(relayConfig({ origin: 'https://new.example/../', key }), undefined);
  assert.equal(relayConfig({ origin: 'https://new.example', key: 'short' }), undefined);
  assert.equal(relayConfig({ origin: 'https://new.example', key })?.endpoint, 'wss://new.example/api/relay/video');
});

test('event loop timing records milliseconds and resets per interval', async (t) => {
  const loop = startLoopMonitor();
  t.after(() => loop.stop());
  assert.equal(loop.sample(), undefined);
  await delay(100);
  const sample = loop.sample();
  assert.ok(sample && sample.eventLoopP99Ms > 0 && sample.eventLoopMaxMs >= sample.eventLoopP99Ms);
  assert.equal(loop.sample(), undefined);
});

test('sustained backlog fits one relay upload with headroom in a single change', () => {
  const samples = [0, 1, 2, 3, 4, 5].map(i => ({ at: i * 1000, bytes: i * 29250 }));
  assert.deepEqual(relayReceiveRate(samples, 5500), { kbps: 234, sustained: true });
  const start = planStreamStart('720p', 4.39, 1);
  assert.equal(start.videoKbps, 3000);
  assert.equal(planStreamStart('720p', 0.234, 1).totalKbps, 393);
  for (const [rate, expected] of [[234, 300], [800, 450], [1200, 700], [1700, 1000], [2200, 1400], [3000, 2000]]) {
    const plan = planStreamStart('720p', rate / 1000, 1);
    assert.equal(plan.videoKbps, expected);
    assert.equal(relayBacklogLevel(start.level, rate), plan.level);
  }
  assert.equal(relayBacklogLevel(start.level, undefined), start.level + 1);
  assert.equal(relayBacklogLevel(start.level, 0), start.level + 1);
  assert.equal(relayBacklogLevel(start.level + 2, 5000), start.level + 3);
  assert.equal(planStreamStart('720p', 4.39, 1).videoKbps, 3000);
});

test('short, stale, stalled and bursty reports cannot trigger a multi-level change', () => {
  const samples = [0, 1, 2, 3, 4, 5].map(i => ({ at: i * 1000, bytes: i * 29250 }));
  assert.equal(relayReceiveRate([], 5000), undefined);
  assert.equal(relayReceiveRate(samples, 8000), undefined);
  assert.equal(relayReceiveRate(samples.slice(0, 4), 3000)?.sustained, false);
  assert.equal(relayReceiveRate(samples.map(s => ({ ...s, bytes: 0 })), 5000)?.sustained, false);
  assert.equal(relayReceiveRate(samples.map(s => ({ ...s, bytes: Math.min(29250, s.bytes) })), 5000)?.sustained, false);
  assert.equal(relayReceiveRate([samples[0], ...samples.slice(3)], 5000)?.sustained, false);
});

test('backlog survives repeated short relay sessions even when watchdog samples see zero', () => {
  const recovery = new RelayRecovery();
  recovery.closed(10_000, 8400, 3_200_000, 260_000);
  assert.equal(recovery.takeReduction(), false);
  recovery.closed(20_000, 8300, 3_200_000, 140_000);
  assert.equal(recovery.takeReduction(), true);
  assert.equal(recovery.takeReduction(), false);
  recovery.closed(30_000, 8400, 3_200_000, 250_000);
  recovery.reset();
  recovery.closed(40_000, 8400, 3_200_000, 250_000);
  assert.equal(recovery.takeReduction(), false);
});

test('healthy, brief, unmeasured or unrelated disconnects do not lower quality', () => {
  const recovery = new RelayRecovery();
  for (const [duration, received] of [[8500, 3_000_000], [2000, 1000], [8500, 0]]) {
    recovery.closed(10_000, 8400, 3_200_000, 260_000);
    recovery.closed(20_000, duration, 3_200_000, received);
    assert.equal(recovery.takeReduction(), false);
  }
  recovery.closed(40_000, 8400, 3_200_000, 260_000);
  recovery.closed(90_000, 8400, 3_200_000, 260_000);
  assert.equal(recovery.takeReduction(), false);
});

async function fixture(t: TestContext, version = 1) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = new RelayClient({ key, endpoint: 'ws://127.0.0.1:' + address.port + '/api/relay/video' });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    void client.stop();
    server.close();
  });
  const controls: any[] = [];
  const media: Buffer[] = [];
  server.on('connection', (socket, req) => {
    assert.equal(req.url, '/api/relay/video');
    assert.equal(req.headers.authorization, 'Bearer ' + key);
    socket.on('message', (data, binary) => {
      if (binary) return media.push(data as Buffer);
      const msg = JSON.parse(data.toString());
      controls.push(msg);
      if (msg.type === 'start' || msg.type === 'probe') socket.send(JSON.stringify({ type: 'ready', version }));
    });
  });
  return { server, client, controls, media };
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for the relay');
}

test('probe sends no session, targets or media', async (t) => {
  const { client, controls, media } = await fixture(t);
  await client.connect(true);
  await client.stop();
  assert.deepEqual(controls, [{ type: 'probe', version: 1 }]);
  assert.equal(media.length, 0);
});

test('upload test uses only null packets and relinquishes its session for an actual start', async (t) => {
  const { client, controls, media } = await fixture(t);
  const result = assert.rejects(client.testUpload(), /cancelled/);
  await until(() => media.length >= 2);
  client.stop();
  await result;
  assert.deepEqual(controls.map(m => m.type), ['start', 'destinations']);
  assert.deepEqual(controls[1].destinations, []);
  for (const chunk of media) {
    assert.equal(chunk.length % 188, 0);
    for (let i = 0; i < chunk.length; i += 188) {
      assert.equal(chunk[i], 0x47);
      assert.equal(chunk.readUInt16BE(i + 1), 0x1fff);
    }
  }
});

test('incompatible relay cannot receive destinations or video', async (t) => {
  const { client, controls, media } = await fixture(t, 2);
  client.updateTargets([{ id: 'youtube', url: 'rtmps://youtube.example/live/placeholder' }]);
  await assert.rejects(client.connect(), /protocol v1/);
  client.write(Buffer.alloc(188));
  assert.equal(client.connected, false);
  assert.deepEqual(controls.map(m => m.type), ['start']);
  assert.equal(media.length, 0);
});

test('invalid receive counter disconnects and stop cancels the pending retry', async (t) => {
  const { server, client, controls } = await fixture(t);
  await client.connect();
  const socket = [...server.clients][0];
  socket.send(JSON.stringify({ type: 'status', receivedBytes: 1, destinations: [] }));
  await until(() => !client.connected);
  await client.stop();
  await delay(1100);
  assert.equal(controls.filter(m => m.type === 'start').length, 1);
});

test('one upload, independent reports, fresh reconnect, reset and bounded stop', async (t) => {
  const { client, controls, media, server } = await fixture(t);
  const streamer = new Streamer({ log: () => {} });
  t.after(() => { streamer.stop(); });
  streamer.start('720p', planStreamStart('720p', 4.39, 1), client);
  await client.connect();
  for (const id of ['youtube', 'facebook'] as const) {
    streamer.setDestination({ id, label: id, url: 'rtmps://' + id + '.example/live', key: 'placeholder?x=1' });
  }
  assert.equal(streamer.status().quality?.videoKbps, 3000);
  client.newRecording();
  client.write(Buffer.alloc(188));
  await until(() => media.length === 1);
  assert.equal(controls.at(-1).destinations.length, 2);
  assert.equal(controls.at(-1).destinations[1].url, 'rtmps://facebook.example/live/placeholder?x=1');
  const first = [...server.clients][0];
  first.send(JSON.stringify({ type: 'status', receivedBytes: 188, destinations: [
    { id: 'youtube', state: 'live', sendKbps: 3000, behind: 0 },
    { id: 'facebook', state: 'retrying', message: 'untrusted' },
  ] }));
  await until(() => client.pendingBytes === 0);
  const yt = { id: 'youtube', label: 'YouTube', state: 'idle' } as const;
  assert.equal(client.destination(yt).state, 'live');
  assert.equal(client.destination({ ...yt, id: 'facebook' }).state, 'retrying');
  assert.ok(!JSON.stringify(streamer.status()).includes('placeholder'));
  first.terminate();
  await until(() => !client.connected);
  assert.equal(streamer.previewShouldSlow(), false);
  assert.equal(streamer.status().relay?.disconnects, 1);
  assert.equal(streamer.status().relay?.recentlyDropped, true);
  client.write(Buffer.alloc(99));
  await until(() => client.connected && controls.filter(m => m.type === 'start').length === 2 && controls.at(-1).type === 'destinations');
  assert.equal(controls.filter(m => m.type === 'start')[1].sessionId, controls[0].sessionId);
  assert.equal(controls.at(-1).destinations.length, 2);
  client.newRecording();
  client.write(Buffer.alloc(376));
  const drain = streamer.stop();
  assert.ok(drain);
  await until(() => controls.at(-1).type === 'stop');
  assert.equal(controls.at(-2).type, 'reset');
  assert.deepEqual(media.map(m => m.length), [188, 376]);
  const last = [...server.clients][0];
  last.send(JSON.stringify({ type: 'stopped' }));
  await drain;
  assert.equal(streamer.isOn(), false);
});

test('relay starts at a measured HD rate with room for packaging, leaving Direct unchanged', () => {
  assert.equal(planStreamStart('720p', 0, 1).videoKbps, 3000);
  assert.equal(planStreamStart('720p', 0, 1, []).videoKbps, 1400);
  for (const [mbps, expected] of [[2.06, 1000], [2.07, 1400], [2.88, 2000], [4.23, 3000]]) {
    assert.equal(planStreamStart('720p', mbps, 1, []).videoKbps, expected);
  }
  assert.equal(planStreamStart('720p', 2.11, 1, [{ videoKbps: 1400, encodedKbps: 1720 }]).height, 540);
  assert.ok(planStreamStart('720p', 0.255, 1, []).overBudget);
});

test('ordered bounded queue tracks partial receipts, generation, gaps and contiguous replay', () => {
  const q = new RelayQueue();
  q.record();
  assert.equal(q.append(Buffer.alloc(64), 100), true);
  q.control('reset');
  q.record();
  assert.equal(q.append(Buffer.alloc(16), 120), true);
  assert.throws(() => q.receipt(1));
  const first = q.take();
  assert.ok(first && typeof first !== 'string' && first.seq === 1 && first.generation === 1);
  assert.equal(q.take(), 'reset');
  assert.throws(() => q.resumeAfter(2)); // queued but not submitted
  const second = q.take();
  assert.ok(second && typeof second !== 'string' && second.generation === 2);
  q.receipt(20);
  assert.equal(q.age(150), 50);
  assert.equal(q.pending, 60);
  q.resumeAfter(1);
  assert.equal(q.pending, 16);
  assert.equal(q.age(150), 30);
  assert.throws(() => q.resumeAfter(0));
  assert.throws(() => q.receipt(63));
  assert.equal(q.take(), second);
  assert.equal(q.take(), undefined);
  assert.equal(q.append(Buffer.alloc(1), 30120), false);
  assert.deepEqual(q.abandon(200), { firstSeq: 2, lastSeq: 2, pendingBytes: 16, ageMs: 80 });
  assert.equal(q.take(), undefined);
  assert.equal(q.pending, 0);
  assert.equal(q.append(Buffer.alloc(8 * 1024 * 1024 + 1), 201), false);
  q.append(Buffer.alloc(1), 202);
  const next = q.take();
  assert.ok(next && typeof next !== 'string' && next.seq === 3);
});

test('a normal stop queues the tail before stop, and an immediate stop requires the active drain ID', async t => {
  const { client, controls, media } = await fixture(t);
  const streamer = new Streamer({ log: () => {} });
  streamer.start('720p', planStreamStart('720p', 0, 1), client);
  await client.connect();
  streamer.setDestination({ id: 'youtube', label: 'test', url: 'rtmps://youtube.example/live', key: 'test' });
  for (let i = 0; i < 16; i++) client.write(Buffer.alloc(65536, i));
  const drain = streamer.stop();
  await until(() => controls.at(-1)?.type === 'stop');
  assert.deepEqual(media.map(buf => buf[0]), Array.from({ length: 16 }, (_, i) => i));
  const id = streamer.drainStatus()!.id;
  assert.equal(streamer.finishImmediately('stale'), false);
  assert.equal(streamer.finishImmediately(id), true);
  await drain;
  assert.equal(streamer.drainResult()?.result, 'immediate');
  assert.equal(streamer.finishImmediately(id), false);
});

test('numbered video test cannot add a platform and cancellation is incomplete', async t => {
  const { client, controls } = await fixture(t);
  const trial = new VideoTest(client, 1800, 1400);
  const running = trial.run();
  await until(() => controls.at(-1)?.type === 'destinations');
  assert.deepEqual(controls.at(-1).destinations, []);
  assert.throws(() => client.updateTargets([{ id: 'youtube', url: 'placeholder' }]));
  trial.cancel('Scheduled start');
  await running;
  assert.equal(trial.report.phase, 'incomplete');
  assert.equal(trial.report.note, 'Scheduled start');
  assert.equal(controls.length, 2);
});

test('short real FFmpeg run checks frame count and every byte before drain without publishing', async t => {
  const { client, controls, media, server } = await fixture(t);
  const trial = new VideoTest(client, 3, 1400);
  const timer = setInterval(() => {
    for (const socket of server.clients) {
      if (socket.readyState !== socket.OPEN || !media.length) continue;
      const status = { type: 'status', receivedBytes: media.reduce((sum, b) => sum + b.length, 0), destinations: [] };
      socket.send(JSON.stringify(controls.at(-1)?.type === 'stop' ? { type: 'stopped' } : status));
    }
  }, 100);
  t.after(() => clearInterval(timer));
  await trial.run();
  assert.equal(trial.report.phase, 'pass', JSON.stringify(trial.report));
  assert.equal(trial.report.frames, 90);
  assert.equal(trial.report.receivedBytes, trial.report.encodedBytes);
  assert.deepEqual(controls[1].destinations, []);
  assert.equal(controls.at(-1).type, 'stop');
  assert.equal(media[0][0], 0x47);
});

test('reserve and frame metrics require explicit numeric reports, a byte receipt alone is insufficient', async t => {
  const { client, server } = await fixture(t);
  await client.connect();
  const socket = [...server.clients][0];
  const status = { type: 'status', receivedBytes: 0, destinations: [] };
  assert.equal(client.stats().reserveMs, undefined);
  socket.send(JSON.stringify({ ...status, reserveMs: 7000, framesParsed: 210, skippedFrames: 0 }));
  await until(() => client.stats().framesParsed === 210);
  assert.equal(client.stats().reserveMs, 7000);
  assert.equal(client.stats().skippedFrames, 0);
  socket.send(JSON.stringify({ ...status, reserveMs: 'untrusted', skippedFrames: -1 }));
  await until(() => client.stats().framesParsed === undefined);
  assert.equal(client.stats().reserveMs, undefined);
  assert.equal(client.stats().skippedFrames, undefined);
});

test('legacy disconnect reports the unconfirmed range and never replays old media', async t => {
  const { client, server, media } = await fixture(t);
  await client.connect();
  client.updateTargets([{ id: 'youtube', url: 'placeholder' }]);
  client.write(Buffer.alloc(188));
  await until(() => media.length === 1);
  [...server.clients][0].terminate();
  await until(() => !client.connected);
  const stats = client.stats();
  assert.equal(stats.lastGap?.firstSeq, 1);
  assert.equal(stats.lastGap?.lastSeq, 1);
  assert.equal(stats.lastGap?.pendingBytes, 188);
  assert.equal(stats.acknowledgedChunk, undefined);
  client.write(Buffer.alloc(376));
  await until(() => client.connected);
  assert.equal(client.stats().lostBytes, 376);
  assert.equal(media.length, 1);
});
