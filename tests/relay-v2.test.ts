import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { RelayClient } from '../server/relay';
import { frame } from '../server/relay-v2';
import { planStreamStart } from '../server/stream';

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

test('v2 framing and 720p-only budget', () => {
  const data = frame({ seq: 1000, generation: 3, at: 65536, sentAt: 0, data: Buffer.from([0x47]) });
  assert.equal(data.toString('hex'), '02010003000003e80001000047');
  for (const [speed, rate] of [[0, 1400], [0.25, 700], [1.6, 1000], [2.2, 1400], [3, 2000], [5, 3000]]) {
    const plan = planStreamStart('1080p', speed, 1, [], true);
    assert.equal(plan.height, 720);
    assert.equal(plan.videoKbps, rate);
    assert.equal(plan.overBudget, speed === 0.25);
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

test('old relay falls back before live start, never during a v2 test', async t => {
  const { client, messages } = await fixture(t, 8, true);
  await client.connect();
  client.diagnostics(1400, 1600, 25);
  await client.stop();
  await until(() => messages.some(m => m.type === 'destinations'));
  assert.equal(client.enhanced, false);
  assert.deepEqual(messages.map(m => m.type), ['probe', 'start', 'destinations']);
  assert.equal(messages[1].version, 1);
  const trial = await fixture(t, 1, true);
  await assert.rejects(trial.client.connectTestVideo(), /requires a v2 relay/);
  assert.deepEqual(trial.messages.map(m => m.type), ['probe']);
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

test('the 12 MiB limit skips the oldest half and reports the exact gap', async t => {
  const { client, messages, send } = await fixture(t, 1);
  await client.connectTestVideo();
  client.write(Buffer.alloc(12 * 1024 * 1024 + 1));
  await until(() => messages.some(m => m.type === 'skip'));
  const gap = client.stats().lastGap!;
  assert.equal(gap.firstSeq, 1);
  assert.equal(messages.find(m => m.type === 'skip')!.to, gap.lastSeq! + 1);
  assert.equal(gap.pendingBytes + client.pendingBytes, client.encodedBytes);
  assert.ok(client.pendingBytes <= 6 * 1024 * 1024);
  assert.equal(client.stats().dropped, gap.lastSeq);
  const stop = client.abort();
  await until(() => messages.some(m => m.type === 'stop'));
  send({ type: 'stopped', result: 'cut' });
  await stop;
});
