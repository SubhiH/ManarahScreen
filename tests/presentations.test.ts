import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import sharp from 'sharp';
import { Presentations, type Position } from '../server/presentations';
import { makeDeck } from '../server/presentation-deck';
import { stageBox, type PrayerPanel } from '../web/src/lib/presentationPrayers';
import { insetPoint, layers, onlineView, type PresentationView } from '../web/src/lib/presentation';

const view: PresentationView = {
  url: '/slide', layout: 'inset', main: 'slides', corner: 'bottom-left', scale: 25, online: 'camera',
};

test('the local layout and the broadcast selection are independent', () => {
  assert.equal(onlineView(null), null);
  assert.equal(onlineView(view), null);
  const monitor = { ...view, online: 'monitor' as const };
  assert.deepEqual(layers(onlineView(monitor)!), [
    { source: 'slides', x: 0, y: 0, w: 1, h: 1 },
    { source: 'camera', x: .02, y: .715, w: .25, h: .25 },
  ]);
  const swapped = { ...view, main: 'camera' as const, layout: 'full' as const, online: 'slides' as const };
  assert.deepEqual(layers(onlineView(swapped)!), [{ source: 'slides', x: 0, y: 0, w: 1, h: 1 }]);
  assert.deepEqual(layers(swapped).map(l => l.source), ['camera']);
  const [left, right] = layers({ ...swapped, layout: 'split', scale: 40 });
  assert.equal(left.w, right.x);
  assert.equal(right.x + right.w, 1);
  assert.equal(right.source, 'slides');
  assert.deepEqual(layers({ ...view, corner: 'top-right', scale: 45 })[1],
    { source: 'camera', x: .53, y: .035, w: .45, h: .45 });
});

const panel: PrayerPanel = {
  layout: 'sidebar-right', percent: 30, clock: '1:15 PM', date: 'Friday',
  rows: [{ label: 'Dhuhr', adhan: '12:04 PM', iqamah: '1:30 PM' }], friday: ['1:00 PM'],
};

test('no broadcast mode receives monitor prayer times or the dragged position', () => {
  const show = { ...view, showPrayerTimes: true, prayers: panel, inset: { x: .9, y: .3 } };
  assert.equal(onlineView(show), null);
  const layout = { url: '/slide', main: 'slides', corner: 'bottom-left', scale: 25 };
  assert.deepEqual(onlineView({ ...show, online: 'slides' }), { ...layout, layout: 'full' });
  assert.deepEqual(onlineView({ ...show, online: 'monitor' }), { ...layout, layout: 'inset' });
});

test('monitor inset uses the available travel and stays on screen', () => {
  assert.deepEqual(insetPoint(750, 100, 1000, 500), { x: .75, y: .2 });
  assert.deepEqual(insetPoint(-5, 800, 1000, 500), { x: 0, y: 1 });
  assert.deepEqual(insetPoint(5, 20, 0, 0), { x: 0, y: 0 });
});

test('the monitor preview fits the presentation inside the selected display layout', () => {
  assert.deepEqual(stageBox(panel), { x: 0, y: .15, size: .7 });
  assert.deepEqual(stageBox({ ...panel, layout: 'sidebar-bottom' }), { x: .15, y: 0, size: .7 });
  assert.deepEqual(stageBox({ ...panel, layout: 'flyer-board', percent: 55 }), { x: 0, y: 0, size: .6 });
  const top = stageBox({ ...panel, layout: 'top-bar' });
  assert.equal(top.y, .12);
  assert.equal(top.size, .8);
  assert.equal(stageBox({ ...panel, layout: 'top-bar', friday: [] }).size, .88);
});

function samplePdf() {
  let text = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const body of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 360] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 640] >>',
  ]) {
    offsets.push(text.length);
    text += `${offsets.length} 0 obj\n${body}\nendobj\n`;
  }
  const start = text.length;
  text += 'xref\n0 5\n0000000000 65535 f \n';
  for (const offset of offsets) text += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(text + `trailer\n<< /Root 1 0 R /Size 5 >>\nstartxref\n${start}\n%%EOF\n`);
}

async function until(fn: () => boolean) {
  for (let n = 0; n < 300; n++) {
    if (fn()) return;
    await wait(30);
  }
  assert.fail('Timed out waiting for ' + fn);
}

test('speaker control prepares a PDF, resends missing pictures, resumes after disconnect and ends without streaming', async t => {
  const root = await mkdtemp(join(tmpdir(), 'talks-'));
  const file = samplePdf();
  const pictures: Buffer[] = [];
  const reports: any[] = [];
  const site = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-key');
    const url = new URL(req.url!, 'http://localhost');
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    if (url.pathname.endsWith('/file')) {
      assert.equal(url.searchParams.get('revision'), '3');
      return res.end(file);
    }
    if (url.pathname.includes('/pages/')) {
      assert.equal(req.headers['content-type'], 'image/jpeg');
      pictures.push(Buffer.concat(parts));
      return res.writeHead(204).end();
    }
    assert.equal(url.pathname, '/api/screen/presentations');
    const report = JSON.parse(Buffer.concat(parts).toString());
    reports.push(report);
    const done = report.talks.some((r: any) => r.status === 'ended');
    res.end(JSON.stringify({
      serverTime: new Date().toISOString(), remote: { url: base.replace('http:', 'ws:'), ticket: 'local' },
      talks: done ? [] : [{
        id: 7, codeVersion: 1, title: 'A talk', status: 'scheduled',
        opensAt: new Date(Date.now() - 60000).toISOString(), closesAt: new Date(Date.now() + 60000).toISOString(),
        source: { kind: 'pdf', revision: 3, size: file.length, sha256: createHash('sha256').update(file).digest('hex') },
        deck: pictures.length >= 4 ? report.decks[0] : { state: 'processing', pagesVersion: null },
      }],
    }));
  });
  const remote = new WebSocketServer({ server: site });
  let socket: WebSocket;
  const messages: any[] = [];
  remote.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      if (msg.type === 'hello') ws.send(JSON.stringify({ type: 'ready', version: 1 }));
    });
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const address = site.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  let position: Position = null;
  const changes: (string | undefined)[] = [];
  const pc = new Presentations(root, base + '/api/screen/stream', 'test-key',
    () => changes.push(pc.active()?.name), null, p => { position = p; });
  t.after(async () => {
    pc.close();
    remote.close();
    site.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const command = (action: string, slide?: number) => socket.send(JSON.stringify({
    type: 'command', action, slide, talk: 7, id: 'c1',
  }));
  await until(() => pictures.length === 4 && pc.status().connected && !pc.status().talks[0]?.processing);
  assert.equal(pc.active(), null);
  assert.deepEqual(reports[0].accepts, ['pdf', 'image', 'google_slides']);
  assert.deepEqual(pictures[0], pictures[2]);
  assert.equal((await sharp(pictures[0]).metadata()).width, 960);
  assert.equal(pc.visibility(), null);
  assert.throws(() => pc.setVisible(true), /No presentation/);
  command('start');
  await until(() => pc.active()?.name === '1.jpg');
  assert.equal((await sharp(await readFile(pc.active()!.file)).metadata()).width, 1920);
  command('goto', 3);
  await until(() => messages.some(m => m.type === 'refused'));
  assert.equal(pc.visibility(), true);
  pc.setVisible(false);
  assert.equal(pc.active(), null);
  assert.equal(pc.visibility(), false);
  command('goto', 2);
  await until(() => pc.status().talks[0].slide === 2);
  assert.equal(pc.active(), null);
  assert.deepEqual(position, { id: 7, revision: 3, slide: 2, ended: false, hidden: true });
  pc.setVisible(true);
  assert.equal(pc.active()?.name, '2.jpg');
  assert.deepEqual(position, { id: 7, revision: 3, slide: 2, ended: false });
  socket!.terminate();
  await until(() => messages.filter(m => m.type === 'hello').length === 2 && pc.status().connected);
  assert.equal(pc.active()?.name, '2.jpg');
  command('end');
  await until(() => !pc.status().talks.length);
  assert.equal(position, null);
  assert.equal(pc.visibility(), null);
  assert.deepEqual(changes, ['1.jpg', undefined, undefined, '2.jpg', undefined]);
  assert.equal(pc.active(), null);
});

test('rejects a damaged download before rendering', async () => {
  await assert.rejects(makeDeck('.', async () => new Response('wrong'), 1, {
    kind: 'image', revision: 1, size: 5, sha256: 'wrong-hash', googleId: null,
  }, new AbortController().signal));
});
