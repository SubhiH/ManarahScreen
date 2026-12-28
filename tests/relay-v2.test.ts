import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { RelayClient } from '../server/relay';
import { frame, QUEUE_BYTES, QUEUE_MS } from '../server/relay-v2';
import { testHeight, VideoTest, videoTestArgs } from '../server/relay-test';
import { encoderOptions, liveRateOptions, planStreamStart, resolveFfmpeg, Streamer } from '../server/stream';

async function until(done: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (done()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for relay');
}

async function fixture(t: TestContext, lanes: 0 | 1 | 8, legacy = false) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const key = 'unit-test'.repeat(5);
  const client = new RelayClient({ endpoint: 'ws://127.0.0.1:' + addr.port, key }, undefined, lanes);
  t.after(() => {
    void client.abort();
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  const pieces: { lane: WebSocket; data: Buffer }[] = [];
  const messages: Record<string, unknown>[] = [];
  const controls: WebSocket[] = [];
  server.on('connection', (ws, req) => {
    assert.equal(req.headers.authorization, 'Bearer ' + key);
    ws.on('message', (bytes, binary) => {
      if (binary) return pieces.push({ lane: ws, data: bytes as Buffer });
      const m = JSON.parse(bytes.toString());
      messages.push(m);
      if (m.type === 'probe' || (m.type === 'start' && m.version === 1)) {
        ws.send(JSON.stringify({ type: 'ready', version: 1, versions: legacy ? undefined : [1, 2] }));
      } else if (m.type === 'start') {
        assert.equal(m.bufferSeconds, 20);
        ws.send(JSON.stringify({ type: 'ready', version: 2, seq: m.seq - 1, resumed: !!controls.length,
          bufferSeconds: 20, maxLanes: 8, maxChunkBytes: 65536 }));
        controls.push(ws);
      } else if (m.type === 'lane') {
        assert.equal(m.sessionId, client.sessionId);
        ws.send(JSON.stringify({ type: 'ready', version: 2, lane: m.lane }));
      } else if (m.type === 'destinations') assert.deepEqual(m.destinations, []);
    });
  });
  const send = (m: object) => controls.at(-1)!.send(JSON.stringify(m));
  const ack = (seq: number, highest = seq, missing: number[][] = []) => send({ type: 'ack', seq, highest, missing });
  return { client, messages, pieces, controls, send, ack };
}

test('v2 framing and automatic start independent of the Direct speed setting', () => {
  const data = frame({ seq: 1000, generation: 3, at: 65536, sentAt: 0, data: Buffer.from([0x47]) });
  assert.equal(data.toString('hex'), '02010003000003e80001000047');
  for (const speed of [0, 0.25, 2.11, 4.39, 10]) {
    const plan = planStreamStart('1080p', speed, 1, [], true);
    assert.equal(plan.height, 1080);
    assert.equal(plan.videoKbps, 1800);
    assert.equal(plan.totalKbps, 2082);
    assert.equal(planStreamStart('720p', speed, 1, [], true).videoKbps, 1400);
  }
  assert.equal(planStreamStart('1080p', 0, 1).height, 1080);
});

test('compatible v1 gets numeric PC reports without session or destination data', async t => {
  const { client, messages } = await fixture(t, 0);
  await client.connectTestVideo();
  client.diagnostics(1400, 1610, 30, 0.99);
  await until(() => messages.some(m => m.type === 'pc'));
  const pc = messages.find(m => m.type === 'pc')!;
  assert.equal(pc.level, 1400);
  assert.equal(pc.previewOpen, false);
  assert.equal(pc.encoderSpeed, 0.99);
  for (const [k, v] of Object.entries(pc)) if (k !== 'type') assert.ok(typeof v === 'boolean' || Number.isFinite(v));
});

test('a v1-only relay cannot start a broadcast or a test', async t => {
  for (const trial of [false, true]) {
    const { client, messages } = await fixture(t, 8, true);
    await assert.rejects(trial ? client.connectTestVideo() : client.connect(), /requires a relay update/);
    assert.equal(client.connected, false);
    assert.deepEqual(messages.map(m => m.type), ['probe']);
  }
});

test('live history is scoped to resolution, expires and cannot change Direct', () => {
  const saved = { height: 1080, videoKbps: 2200, at: Date.now() };
  const start = (row: typeof saved) => planStreamStart('1080p', 0, 1, [], true, row).videoKbps;
  assert.equal(start(saved), 2200);
  assert.equal(start({ ...saved, height: 720 }), 1800);
  assert.equal(start({ ...saved, videoKbps: 4500 }), 3000);
  assert.equal(start({ ...saved, videoKbps: 9999 }), 1800);
  assert.equal(start({ ...saved, at: saved.at - 7 * 86400_000 }), 1800);
  assert.equal(planStreamStart('1080p', 6.25, 2).height, 720);
});

test('lower bitrate 1080p tests keep their size and cannot change 720p broadcast estimates', async t => {
  const { client } = await fixture(t, 8);
  for (const kbps of [1800, 3000, 4500]) {
    const trial = new VideoTest(client, 180, kbps, 1080);
    assert.equal(trial.report.height, 1080);
    const { args } = videoTestArgs(180, kbps, true, trial.report.height);
    assert.ok(args.includes('testsrc2=size=1920x1080:rate=30'));
    for (const flag of ['-b:v', '-minrate', '-maxrate']) assert.equal(args[args.indexOf(flag) + 1], kbps + 'k');
  }
  assert.equal(testHeight(3000), 720);
  assert.equal(testHeight(4500), 1080);
  for (const [kbps, height] of [[1800, 720], [4500, 720], [1400, 1080], [3000, 1440]]) {
    assert.throws(() => testHeight(kbps, height), /supported test/);
  }
  const plan = planStreamStart('720p', 4.3, 1, [{ height: 1080, videoKbps: 3000, encodedKbps: 3600 }], true,
    { height: 720, videoKbps: 3000, at: Date.now() });
  assert.equal(plan.totalKbps, 3378);
});

test('enhanced presets keep B frames and two-second keyframes, legacy tuning stays available', () => {
  assert.deepEqual(encoderOptions(false), ['-preset', 'veryfast', '-tune', 'zerolatency']);
  for (const fast of [false, true]) {
    assert.deepEqual(encoderOptions(true, fast), ['-preset', fast ? 'veryfast' : 'medium', '-bf', '2']);
  }
  for (const kbps of [1400, 2000, 3000, 4500]) {
    const { args } = videoTestArgs(180, kbps);
    assert.ok(args.includes('testsrc2=size=' + (kbps === 4500 ? '1920x1080' : '1280x720') + ':rate=30'));
    assert.equal(args.includes('zerolatency'), false);
    assert.equal(args[args.indexOf('-preset') + 1], 'medium');
    assert.equal(args[args.indexOf('-bf') + 1], '2');
    assert.equal(args[args.indexOf('-g') + 1], '60');
    assert.equal(args[args.indexOf('-bufsize') + 1], 2 * kbps + 'k');
  }
});

test('a relay encoder replacement and normal stop both flush the delayed frames', async t => {
  const { client, pieces, messages, ack, send } = await fixture(t, 8);
  await client.connectTestVideo();
  const ffmpeg = resolveFfmpeg();
  const input = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
    '-frames:v', '30', '-c:v', 'mpeg2video', '-bf', '0', '-f', 'mpegts', 'pipe:1']);
  const streamer = new Streamer({ log: () => {} });
  streamer.start('720p', planStreamStart('720p', 0, 1, [], true), client);
  t.after(() => { streamer.stop(); });
  for (const session of ['first', 'second']) {
    const r = await streamer.acceptChunk({ client: 'display', session, seq: 0, hasAudio: false }, input);
    assert.ok(r.ok);
  }
  const drain = streamer.stop();
  const ordered = new Map<number, Buffer>();
  let through = 0;
  await until(() => {
    for (const { data } of pieces) ordered.set(data.readUInt32BE(4), data);
    const before = through;
    while (ordered.has(through + 1)) through++;
    if (through > before) ack(through);
    return messages.some(m => m.type === 'stop' && m.seq === through);
  });
  const snapshot = messages.find(m => m.type === 'pc' && m.finishing);
  assert.ok(snapshot);
  assert.equal(snapshot.height, 720);
  assert.equal(snapshot.encodedBytes, client.encodedBytes);
  assert.ok(messages.indexOf(snapshot) < messages.findIndex(m => m.type === 'stop'));
  send({ type: 'stopped', result: 'complete' });
  await drain;
  assert.equal(streamer.drainResult()?.result, 'drained');
  for (const generation of [1, 2]) {
    const frames = [...ordered.values()].filter(data => data.readUInt16BE(2) === generation)
      .sort((a, b) => a.readUInt32BE(4) - b.readUInt32BE(4)).map(data => data.subarray(12));
    const decoded = execFileSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-an', '-f', 'framecrc', 'pipe:1'],
      { input: Buffer.concat(frames), encoding: 'utf8' });
    assert.equal(decoded.match(/^0,/gm)?.length, 30);
  }
});

test('selective acknowledgments survive loss of a lane and changes of encoder generation', async t => {
  const { client, messages, pieces, send, ack } = await fixture(t, 8);
  await client.connectTestVideo();
  await until(() => client.stats().lanes === 8);
  assert.ok(client.drainMs >= 40_000);
  assert.throws(() => client.updateTargets([{ id: 'youtube', url: 'unused' }]));
  client.newRecording();
  client.write(Buffer.alloc(16385, 47));
  await until(() => pieces.length === 2);
  pieces.sort((a, b) => a.data.readUInt32BE(4) - b.data.readUInt32BE(4));
  assert.equal(pieces[0].data.length, 16384 + 12);
  assert.equal(pieces[1].data.length, 13);
  ack(0, 2, [[1, 1]]);
  send({ type: 'status', receivedBytes: 99999, destinations: [], reserveMs: 15000 });
  await until(() => client.stats().reserveMs === 15000);
  assert.equal(client.pendingBytes, 16385);
  assert.equal(client.stats().receivedBytes, 0);
  pieces[0].lane.terminate();
  await until(() => pieces.length >= 3);
  assert.equal(pieces[2].data[1], 1);
  assert.deepEqual(pieces[2].data.subarray(2), pieces[0].data.subarray(2));
  ack(2);
  await until(() => !client.pendingBytes);
  client.newRecording();
  client.write(Buffer.from([4]));
  await until(() => pieces.length >= 4);
  assert.equal(pieces[3].data.readUInt16BE(2), 2);
  assert.equal(pieces[3].data.readUInt32BE(4), 3);
  assert.equal(client.stats().resent, 1);
  assert.equal(messages.some(m => m.type === 'reset'), false);
  const stop = client.stop();
  await until(() => messages.some(m => m.type === 'stop' && m.seq === 3));
  ack(3);
  send({ type: 'stopped', result: 'complete' });
  await stop;
  assert.equal(client.drainResult, 'drained');
  assert.equal(client.stats().receivedBytes, 16386);
});

test('control reconnect reuses private session, re-announces empty destinations and resumes oldest pending piece', async t => {
  const { client, controls, messages, pieces, ack, send } = await fixture(t, 1);
  await client.connectTestVideo();
  client.write(Buffer.alloc(17));
  await until(() => pieces.length === 1);
  ack(1);
  await until(() => !client.pendingBytes);
  controls[0].terminate();
  await until(() => !client.connected);
  client.write(Buffer.alloc(20));
  await until(() => messages.filter(m => m.type === 'destinations').length === 2);
  const starts = messages.filter(m => m.type === 'start');
  assert.deepEqual(starts.map(m => m.seq), [1, 2]);
  assert.equal(starts[1].sessionId, starts[0].sessionId);
  assert.notEqual(starts[0].sessionId, client.testId);
  assert.ok(!JSON.stringify(client.stats()).includes(client.sessionId));
  assert.equal(client.pendingBytes, 20);
  const stop = client.abort();
  await until(() => messages.some(m => m.type === 'stop' && m.now));
  send({ type: 'stopped', result: 'cut' });
  await stop;
  assert.equal(client.drainResult, 'immediate');
});

test('stop waits for missing result when relay skips an unsent tail', async t => {
  const { client, messages, pieces, ack, send } = await fixture(t, 1);
  await client.connectTestVideo();
  client.write(Buffer.alloc(65536));
  await until(() => pieces.length === 3);
  const stop = client.stop();
  await until(() => messages.some(m => m.type === 'stop' && m.seq === 4));
  ack(4);
  send({ type: 'stopped', result: 'missing' });
  await stop;
  assert.equal(client.drainResult, 'missing');
  assert.equal(client.stats().receivedBytes, 0);
});

test('an invalid receipt cannot acknowledge unsent video', async t => {
  const { client, ack } = await fixture(t, 1);
  await client.connectTestVideo();
  ack(1);
  await until(() => !!client.drainResult);
  assert.equal(client.drainResult, 'interrupted');
  assert.equal(client.stats().receivedBytes, 0);
});

test('a minute at 5 Mbps fits and the 48 MiB safety limit reports the exact gap', async t => {
  const { client, messages, send } = await fixture(t, 1);
  await client.connectTestVideo();
  const minute = 5_000_000 * 60 / 8;
  client.write(Buffer.alloc(minute));
  assert.equal(client.stats().dropped, 0);
  assert.equal(client.pendingBytes, minute);
  client.write(Buffer.alloc(QUEUE_BYTES - minute + 1));
  await until(() => messages.some(m => m.type === 'skip'));
  const gap = client.stats().lastGap!;
  assert.equal(gap.firstSeq, 1);
  assert.equal(messages.find(m => m.type === 'skip')!.to, gap.lastSeq! + 1);
  assert.equal(gap.pendingBytes + client.pendingBytes, client.encodedBytes);
  assert.equal(client.stats().peakBytes, QUEUE_BYTES + 1);
  assert.equal('reason' in gap && gap.reason, 'bytes');
  assert.ok(client.pendingBytes <= QUEUE_BYTES / 2);
  assert.equal(client.stats().dropped, gap.lastSeq);
  const stop = client.abort();
  await until(() => messages.some(m => m.type === 'stop'));
  send({ type: 'stopped', result: 'cut' });
  await stop;
});

test('enhanced live video uses capped quality while legacy and synthetic loads retain their target rates', () => {
  assert.deepEqual(liveRateOptions(true, 1400), ['-crf', '18', '-maxrate', '1400k', '-bufsize', '2800k']);
  assert.deepEqual(liveRateOptions(false, 3000), ['-b:v', '3000k', '-maxrate', '3000k', '-bufsize', '6000k']);
  const { args } = videoTestArgs(180, 4500);
  assert.equal(args.includes('-crf'), false);
  assert.equal(args[args.indexOf('-minrate') + 1], '4500k');
});

test('PC log separates relay traffic, in-order acknowledgments and pieces held behind a gap', async t => {
  const { client, send, ack, pieces, messages } = await fixture(t, 8);
  await client.connectTestVideo();
  client.write(Buffer.alloc(32768));
  await until(() => pieces.length === 2);
  ack(0, 2, [[1, 1]]);
  send({ type: 'status', receivedBytes: 33200, destinations: [], buffer: { receiveKbps5: 2450, receiveKbps30: 2510 } });
  await until(() => client.stats().wireKbps30 === 2510);
  assert.equal(client.stats().receivedBytes, 0);
  assert.equal(client.stats().heldBytes, 16384);
  assert.equal(client.stats().flightBytes, 16384);
  client.diagnostics(4500, 4700, 23, 1, {
    level: 4500, height: 1080, cameraWidth: 1920, cameraHeight: 1080, cameraFps: 30, encoderFps: 30,
    loopMaxMs: 22, fastPreset: false, sourceGapMs: 250, droppedFrames: 0,
  });
  await until(() => messages.some(m => m.type === 'pc'));
  const { type, ...pc } = messages.find(m => m.type === 'pc')!;
  assert.equal(pc.wireBytes, 33200);
  assert.equal(pc.wireKbps5, 2450);
  assert.equal(pc.confirmedBytes, 0);
  assert.equal(pc.queueBytes, 32768);
  assert.equal(pc.queueLimitMs, 60000);
  assert.equal(pc.cameraWidth, 1920);
  assert.equal(pc.height, 1080);
  assert.equal(pc.laneStalls, 0);
  assert.ok(Object.keys(pc).length + 1 <= 40); // Five-second confirmed rate is still warming up.
  for (const [key, value] of Object.entries(pc)) {
    assert.match(key, /^[A-Za-z][A-Za-z0-9]{0,30}$/);
    assert.ok(Number.isFinite(value) || typeof value === 'boolean');
  }
  ack(2);
  await until(() => client.stats().receivedBytes === 32768);
  assert.equal(client.stats().heldBytes, 0);
  assert.equal(client.stats().flightBytes, 0);
});

test('PC distinguishes a lane closed after six seconds without progress from a remote close', async t => {
  const { client, pieces, messages } = await fixture(t, 1);
  await client.connectTestVideo();
  client.write(Buffer.alloc(512));
  await until(() => pieces.length === 1);
  pieces[0].lane.terminate();
  await until(() => pieces.length === 2);
  assert.equal(client.stats().laneStalls, 0);
  assert.equal(client.stats().laneLosses, 1);
  await delay(6000);
  await until(() => client.stats().laneLosses === 2);
  client.diagnostics(1800, 2020, 20, 1, { level: 1800, height: 1080 });
  await until(() => messages.some(m => m.type === 'pc'));
  const report = messages.find(m => m.type === 'pc')!;
  assert.equal(report.laneStalls, 1);
  assert.equal(report.laneLosses, 2);
});

test('normal stop lets a backlog arrive before starting the relay stop timer', async t => {
  const { client, messages, pieces, ack, send } = await fixture(t, 8);
  await client.connectTestVideo();
  await until(() => client.stats().lanes === 8);
  client.write(Buffer.alloc(64 * 16384));
  const done = client.stop();
  assert.ok(client.drainMs > QUEUE_MS);
  let through = 0;
  const received = new Set<number>();
  await until(() => {
    if (through === 64) return true;
    assert.ok(!messages.some(m => m.type === 'stop'));
    for (const p of pieces) received.add(p.data.readUInt32BE(4));
    const before = through;
    while (received.has(through + 1)) through++;
    if (through > before) ack(through);
    return false;
  });
  await until(() => messages.some(m => m.type === 'stop' && m.seq === 64));
  send({ type: 'stopped', result: 'complete' });
  await done;
  assert.equal(client.drainResult, 'drained');
});

test('an immediate stop can cancel a pending upload', async t => {
  const { client, messages, send } = await fixture(t, 8);
  await client.connectTestVideo();
  client.write(Buffer.alloc(1024 * 1024));
  const done = client.stop();
  void client.abort();
  await until(() => messages.some(m => m.type === 'stop' && m.now));
  send({ type: 'stopped', result: 'cut' });
  await done;
  assert.equal(client.drainResult, 'immediate');
});

test('catch-up respects the relay reserve and resumes as the reserve plays out', async t => {
  const { client, send, pieces, ack } = await fixture(t, 8);
  await client.connectTestVideo();
  await until(() => client.stats().lanes === 8);
  send({ type: 'status', reserveMs: 29000, destinations: [] });
  await until(() => client.stats().reserveMs === 29000);
  client.write(Buffer.alloc(1024));
  assert.equal(client.stats().unsentBytes, 1024);
  send({ type: 'status', reserveMs: 27000, destinations: [] });
  ack(0);
  await until(() => pieces.length === 1);
  assert.equal(client.stats().unsentBytes, 0);
  assert.equal(client.stats().flightBytes, 1024);
});

test('the oldest unconfirmed piece expires after a minute even under the byte limit', async t => {
  const { client } = await fixture(t, 8);
  await client.connectTestVideo();
  const now = performance.now.bind(performance);
  let extra = 0;
  t.mock.method(performance, 'now', () => now() + extra);
  client.write(Buffer.alloc(1024));
  extra = 35_000;
  assert.ok(client.stats().queueAgeMs > 30_000);
  assert.equal(client.stats().dropped, 0);
  extra = QUEUE_MS + 10;
  await until(() => client.stats().dropped === 1);
  const gap = client.stats().lastGap!;
  assert.equal('reason' in gap && gap.reason, 'time');
  assert.equal(client.pendingBytes, 0);
});

for (const pauses of [0, 1]) {
  test(`automatic rehearsal checks delivery without publishing (${pauses} pauses)`, { timeout: 15000 }, async t => {
    const { client, messages, pieces, send, ack } = await fixture(t, 8);
    const plan = planStreamStart('1080p', 0, 1, [], true);
    const trial = new VideoTest(client, 5, plan.videoKbps, plan.height, plan);
    const received = new Set<number>();
    let through = 0;
    const relay = setInterval(() => {
      for (const p of pieces) received.add(p.data.readUInt32BE(4));
      const before = through;
      while (received.has(through + 1)) through++;
      if (through > before) ack(through);
      if (!messages.some(m => m.type === 'stop')) return;
      clearInterval(relay);
      send({ type: 'status', framesParsed: trial.report.frames, skippedFrames: 0, abandonedChunks: 0,
        destinations: [], buffer: { underruns: pauses, undecodableFrames: 0 } });
      send({ type: 'stopped', result: 'complete' });
    }, 50);
    t.after(() => clearInterval(relay));
    await trial.run();
    assert.deepEqual(messages.find(m => m.type === 'destinations')?.destinations, []);
    assert.ok(through > 0);
    assert.deepEqual(trial.report.rates, [1800]);
    assert.equal(trial.report.encodedBytes, trial.report.receivedBytes);
    assert.equal(trial.report.drain, 'drained');
    assert.equal(trial.report.underruns, pauses);
    assert.equal(trial.report.phase, pauses ? 'fail' : 'pass', JSON.stringify(trial.report));
  });
}

test('a real broadcast can interrupt a rehearsal without reusing its destinations', async t => {
  const { client, messages, send } = await fixture(t, 8);
  const plan = planStreamStart('720p', 0, 1, [], true);
  const trial = new VideoTest(client, 300, plan.videoKbps, plan.height, plan);
  const done = trial.run();
  await until(() => messages.some(m => m.type === 'destinations'));
  assert.throws(() => client.updateTargets([{ id: 'youtube', url: 'unused' }]));
  trial.cancel('Broadcast starting.');
  await until(() => messages.some(m => m.type === 'stop' && m.now));
  send({ type: 'stopped', result: 'cut' });
  await done;
  assert.equal(trial.report.phase, 'incomplete');
  assert.equal(trial.report.note, 'Broadcast starting.');
});
