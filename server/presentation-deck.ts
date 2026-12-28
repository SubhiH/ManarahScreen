import { fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type Source = {
  revision: number; kind: 'image' | 'pdf' | 'google_slides';
  googleId: string | null; size: number | null; sha256: string | null;
};
export type Deck = { revision: number; pagesVersion: string; pages: number; dir: string; digest: string };
export type RequestSite = (suffix: string, init?: RequestInit) => Promise<Response>;
const LIMIT = 50 * 1024 * 1024;

async function download(res: Response) {
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > LIMIT) throw new Error();
  const reader = res.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) throw new Error();
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}

async function render(dir: string, kind: string, signal: AbortSignal) {
  return new Promise<number>((resolve, reject) => {
    const child = fork(path.join(__dirname, 'presentation-render' + path.extname(__filename)), [dir, kind], {
      silent: true, signal, timeout: 180000, killSignal: 'SIGKILL',
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
    });
    child.stdout?.resume();
    child.stderr?.resume();
    let pages = 0;
    child.on('message', value => { if (typeof value === 'number') pages = value; });
    child.once('error', reject);
    child.once('close', code => code === 0 && pages ? resolve(pages) : reject(new Error()));
  });
}

export async function makeDeck(root: string, site: RequestSite, id: number, source: Source,
  signal: AbortSignal, previous?: Deck): Promise<Deck> {
  const { revision, googleId, kind } = source;
  if (kind === 'google_slides' && !/^[a-zA-Z0-9_-]+$/.test(googleId ?? '')) throw new Error();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(180000)]);
  const response = kind === 'google_slides'
    ? await fetch(`https://docs.google.com/presentation/d/${googleId}/export/pdf`, { signal: timeout })
    : await site(`/${id}/file?revision=${revision}`, { signal: timeout });
  const data = await download(response);
  const digest = createHash('sha256').update(data).digest('hex');
  if (kind !== 'google_slides' && (source.size !== data.length || source.sha256 !== digest)) throw new Error();
  if (previous?.revision === revision && previous.digest === digest) return previous;
  const pagesVersion = randomBytes(12).toString('hex');
  const dir = path.join(root, pagesVersion);
  await mkdir(dir, { recursive: true });
  try {
    const file = path.join(dir, 'source');
    await writeFile(file, data);
    const pages = await render(dir, kind, signal);
    await rm(file, { force: true });
    return { pagesVersion, revision, pages, dir, digest };
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function sendPictures(site: RequestSite, id: number, deck: Deck, signal: AbortSignal) {
  for (let n = 1; n <= deck.pages; n++) {
    signal.throwIfAborted();
    const data = await readFile(path.join(deck.dir, n + '-preview.jpg'));
    const reply = await site(`/${id}/pages/${n}?version=${deck.pagesVersion}`, {
      method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: new Uint8Array(data),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    if (reply.status !== 204) throw new Error();
  }
}
