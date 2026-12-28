import { rm } from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
import { makeDeck, sendPictures, type Deck, type Source, type RequestSite } from './presentation-deck';

type Talk = {
  id: number; codeVersion: number; title: string; opensAt: string; closesAt: string;
  status: 'scheduled' | 'live'; source: Source | null; deck: { state: string; pagesVersion: string | null };
};
type Remote = { url: string; ticket: string };
type CheckIn = { serverTime: string; remote: Remote | null; talks: Talk[] };
type Entry = {
  talk: Talk; deck?: Deck; state: 'waiting' | 'starting' | 'live' | 'ended';
  slide: number; hidden?: boolean; at?: string; job?: AbortController; error?: string; retryAt?: number;
};
type Command = { id: string; talk: number; action: 'start' | 'goto' | 'end'; slide?: number };
export type Position = { id: number; revision: number; slide: number; hidden?: boolean; ended: boolean } | null;
const local = (u: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
const remove = (deck?: Deck) => deck && void rm(deck.dir, { recursive: true, force: true }).catch(() => {});

// One service per enabled website connection. All local images are private
// except the current slide, served only to the display on this computer.
export class Presentations {
  private entries = new Map<number, Entry>();
  private socket?: WebSocket;
  private remote?: Remote;
  private ready = false;
  private closed = false;
  private checking = false;
  private again = false;
  private offset = 0;
  private lastOk?: number;
  private problem?: string;
  private retry?: NodeJS.Timeout;
  private attempts = 0;
  private renewedAt = 0;
  private lastHeard = 0;
  private readonly site: RequestSite;
  private readonly tick: NodeJS.Timeout;
  private readonly expiry: NodeJS.Timeout;
  private readonly lifetime = new AbortController();
  private work = Promise.resolve();

  constructor(private root: string, website: string, key: string, private changed: () => void,
    private position: Position = null, private save: (p: Position) => void = () => {}) {
    const url = new URL(website);
    if (url.protocol !== 'https:' && !(local(url) && url.protocol === 'http:')) throw new Error('HTTPS required');
    url.pathname = url.pathname.replace(/\/stream\/?$/, '/presentations');
    if (!url.pathname.endsWith('/screen/presentations')) throw new Error('Invalid website address');
    const base = url.origin + url.pathname;
    this.site = (suffix, init) => fetch(base + suffix, {
      ...init, redirect: 'error', headers: { ...init?.headers, Authorization: 'Bearer ' + key, 'User-Agent': 'ManarahScreen/1.0' },
      signal: AbortSignal.any([this.lifetime.signal, init?.signal ?? AbortSignal.timeout(12000)]),
    });
    this.tick = setInterval(() => {
      // The remote pings every 15 seconds. Recover from a half-open socket.
      if (this.socket && Date.now() - this.lastHeard > 45000) this.socket.terminate();
      void this.check();
    }, 15000);
    this.expiry = setInterval(() => {
      for (const e of this.entries.values()) {
        if ((e.state === 'live' || e.state === 'starting') && this.now() >= Date.parse(e.talk.closesAt)) this.end(e);
      }
    }, 1000);
    void this.check();
  }

  close() {
    this.closed = true;
    this.lifetime.abort();
    clearInterval(this.tick);
    clearInterval(this.expiry);
    clearTimeout(this.retry);
    this.socket?.terminate();
    for (const e of this.entries.values()) { e.job?.abort(); remove(e.deck); }
    this.entries.clear();
  }

  private now() { return Date.now() + this.offset; }
  private current() { return [...this.entries.values()].find(e => e.state === 'live' || e.state === 'starting'); }

  status() {
    return { connected: this.ready, lastOk: this.lastOk, error: this.problem,
      talks: [...this.entries.values()].map(e => ({ id: e.talk.id, title: e.talk.title, slide: e.slide,
        hidden: !!e.hidden, state: e.state, pages: e.deck?.pages, processing: !!e.job, problem: e.error })) };
  }

  // Hiding a talk keeps the speaker paired. Page turns still update the
  // saved position, and a subsequent talk starts visible.
  visibility() {
    const e = this.current();
    return e?.state === 'live' ? !e.hidden : null;
  }

  setVisible(visible: boolean) {
    const e = this.current();
    if (e?.state !== 'live' || !e.deck) throw new Error('No presentation is active.');
    e.hidden = !visible;
    this.show(e, e.slide);
  }

  active() {
    const e = this.current();
    if (e?.state !== 'live' || !e.deck || e.hidden) return null;
    const name = e.slide + '.jpg';
    return { id: e.talk.id, version: e.deck.pagesVersion, name, file: path.join(e.deck.dir, name) };
  }

  private async check() {
    if (this.closed) return;
    if (this.checking) { this.again = true; return; }
    this.checking = true;
    const decks = [];
    const talks = [];
    for (const { talk, state, at, deck, job, error } of this.entries.values()) {
      if (talk.source && state !== 'ended') decks.push({ id: talk.id, revision: talk.source.revision, message: error,
        state: job ? 'processing' : deck ? 'ready' : 'failed', pages: deck?.pages, pagesVersion: deck?.pagesVersion });
      if (state === 'live' || state === 'ended') talks.push({ id: talk.id, status: state, at });
    }
    try {
      const res = await this.site('', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accepts: ['pdf','image','google_slides'], decks, talks }) });
      if (this.closed) return;
      if (res.status === 401) {
        this.socket?.terminate();
        this.remote = undefined;
        this.clearMissing(new Set());
        this.problem = 'The website rejected the screen computer key.';
        return;
      }
      if (!res.ok) throw new Error();
      const data = await res.json() as CheckIn;
      if (this.closed) return;
      if (!Number.isFinite(Date.parse(data.serverTime)) || !Array.isArray(data.talks) ||
          !data.talks.every(t => Number.isSafeInteger(t?.id) && Number.isInteger(t.codeVersion) &&
            ['scheduled', 'live'].includes(t.status) && Number.isFinite(Date.parse(t.opensAt)) &&
            Number.isFinite(Date.parse(t.closesAt)) && t.deck && (t.source === null || Number.isInteger(t.source.revision)))) throw new Error();
      this.lastOk = Date.now();
      this.offset = Date.parse(data.serverTime) - this.lastOk;
      this.problem = data.remote ? undefined : 'The website has no presentation remote configured.';
      this.clearMissing(new Set(data.talks.map(t => t.id)));
      for (const talk of data.talks) {
        let e = this.entries.get(talk.id);
        if (!e || e.talk.source?.revision !== talk.source?.revision) {
          const replacedLive = e?.state === 'live';
          e?.job?.abort();
          remove(e?.deck);
          e = { talk, slide: 0, state: 'waiting' };
          this.entries.set(talk.id, e);
          if (replacedLive) this.changed();
          if (this.position?.id === talk.id && this.position.ended) {
            e.state = 'ended';
            this.again = true;
          }
        }
        e.talk = talk;
        if (!talk.source || e.state === 'ended' || e.job || (e.retryAt ?? 0) > Date.now()) continue;
        if (!e.deck) this.prepare(e);
        else if (decks.some(d => d.id === talk.id && d.state === 'ready' && d.pagesVersion === e.deck?.pagesVersion)
          && (talk.deck.state !== 'ready' || talk.deck.pagesVersion !== e.deck.pagesVersion)) this.prepare(e, 'resend');
      }
      if (data.remote?.url !== this.remote?.url) {
        this.socket?.terminate();
        this.socket = undefined;
        this.ready = false;
      }
      this.remote = data.remote ?? undefined;
      if (this.ready && this.remote && Date.now() - this.renewedAt > 290000) {
        this.send({ type: 'renew', ticket: this.remote.ticket });
        this.renewedAt = Date.now();
      }
      this.connect();
      this.tell();
    } catch {
      if (!this.closed) this.problem = 'Website check-in failed. Retrying automatically.';
    } finally {
      this.checking = false;
      if (this.again && !this.closed) { this.again = false; void this.check(); }
    }
  }

  private clearMissing(keep: Set<number>) {
    for (const [id, e] of this.entries) if (!keep.has(id)) {
      this.entries.delete(id);
      e.job?.abort();
      remove(e.deck);
      if (e.state === 'live') this.changed();
    }
    if (this.position && !keep.has(this.position.id)) this.remember(null);
  }

  private prepare(e: Entry, mode: 'new' | 'resend' | 'refresh' = 'new') {
    const { id, source } = e.talk;
    if (!source || e.job) return;
    const job = e.job = new AbortController();
    e.error = undefined;
    e.retryAt = undefined;
    void this.check();
    // Serialize conversions and uploads so a batch of new talks cannot swamp the PC.
    this.work = this.work.then(async () => {
      let deck: Deck | undefined;
      try {
        job.signal.throwIfAborted();
        deck = mode === 'resend' ? e.deck : await makeDeck(this.root, this.site, id, source, job.signal, e.deck);
        if (!deck) throw new Error();
        if (mode === 'resend' || deck !== e.deck) await sendPictures(this.site, id, deck, job.signal);
        job.signal.throwIfAborted();
        if (e.deck !== deck) remove(e.deck);
        e.deck = deck;
      } catch {
        if (deck !== e.deck) remove(deck);
        if (job.signal.aborted) return;
        e.error = e.deck ? 'Using the saved slides. Could not refresh the website pictures.'
          : source.kind === 'google_slides' ? 'Could not open the slides. Share with anyone with the link or upload a PDF.'
          : 'Could not prepare the slides. Try a PDF with up to 300 pages or an image.';
        e.retryAt = Date.now() + 60000;
      }
      e.job = undefined;
      const resume = this.position?.id === id && this.position.revision === source.revision && !this.position.ended;
      if (e.deck && !this.current() && (e.talk.status === 'live' || resume)) {
        e.hidden = resume && this.position?.hidden;
        this.show(e, resume ? Math.min(e.deck.pages, this.position!.slide) : 1);
      } else if (e.state === 'starting') {
        if (e.deck) this.show(e, 1);
        else e.state = 'waiting';
      }
      this.tell();
      void this.check();
    }).catch(() => { this.problem = 'Could not prepare this presentation.'; });
  }

  private connect() {
    if (this.closed || this.socket || this.retry || !this.remote) return;
    const url = new URL(this.remote.url);
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && local(url))) throw new Error();
    const socket = this.socket = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: 10000, maxPayload: 65536 });
    this.lastHeard = Date.now();
    socket.on('ping', () => { if (this.socket === socket) this.lastHeard = Date.now(); });
    socket.on('open', () => {
      if (this.socket === socket) socket.send(JSON.stringify({ type: 'hello', version: 1, ticket: this.remote?.ticket }));
    });
    socket.on('message', data => {
      if (this.socket !== socket || this.closed) return;
      try {
        this.lastHeard = Date.now();
        const msg = JSON.parse(data.toString());
        if (msg.type === 'ready' && msg.version === 1) {
          this.ready = true;
          this.attempts = 0;
          this.renewedAt = Date.now();
          this.tell();
        } else if (this.ready && msg.type === 'command') this.command(msg);
      } catch { socket.close(); }
    });
    socket.on('error', () => socket.terminate());
    socket.on('close', code => {
      if (this.closed || this.socket !== socket) return;
      this.ready = false;
      this.socket = undefined;
      if (code === 4409) {
        this.problem = 'Another screen computer connected. Disable presentations here or on that PC.';
        this.close();
        this.changed();
        return;
      }
      this.retry = setTimeout(() => { this.retry = undefined; void this.check(); },
        [500, 1000, 2000][this.attempts++] ?? 5000);
    });
  }

  private send(msg: object) {
    if (this.ready && this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(msg));
  }

  private tell() {
    this.send({ type: 'talks', talks: [...this.entries.values()].map(e => ({
      id: e.talk.id, codeVersion: e.talk.codeVersion, state: e.state, slide: e.slide || null,
      pages: e.deck?.pages ?? null, pagesVersion: e.deck?.pagesVersion ?? null, message: e.error ?? null,
    })) });
  }

  private remember(position: Position) {
    this.position = position;
    try { this.save(position); } catch { this.problem = 'Could not save the current slide on this PC.'; }
  }

  private show(e: Entry, slide: number) {
    if (this.now() >= Date.parse(e.talk.closesAt)) return this.end(e);
    e.state = 'live';
    e.slide = slide;
    e.at ??= new Date(this.now()).toISOString();
    this.remember({ id: e.talk.id, revision: e.deck!.revision, slide, ended: false, ...(e.hidden ? { hidden: true } : {}) });
    this.changed();
  }

  private end(e: Entry) {
    e.job?.abort();
    e.job = undefined;
    e.state = 'ended';
    remove(e.deck);
    e.deck = undefined;
    e.slide = 0;
    e.at = new Date(this.now()).toISOString();
    this.remember({ id: e.talk.id, revision: e.talk.source?.revision ?? 0, slide: 0, ended: true });
    this.changed();
    this.tell();
    void this.check();
  }

  private command(m: Command) {
    const e = this.entries.get(m.talk);
    const refuse = (message: string) => this.send({ type: 'refused', id: m.id, message });
    if (!e || e.state === 'ended' || this.now() >= Date.parse(e.talk.closesAt)) return refuse('This talk is closed.');
    if (m.action === 'goto') {
      if (e.state !== 'live' || !e.deck || !Number.isInteger(m.slide) || m.slide! < 1 || m.slide! > e.deck.pages) {
        return refuse('That slide is unavailable.');
      }
      this.show(e, m.slide!);
    } else if (m.action === 'start' && e.state === 'waiting') {
      if (this.current()) return refuse('Another talk is on the screens.');
      if (this.now() < Date.parse(e.talk.opensAt)) return refuse('This talk is not open yet.');
      if (!e.deck || e.job) return refuse('The slides are still being prepared.');
      if (e.talk.source?.kind === 'google_slides') { e.state = 'starting'; this.prepare(e, 'refresh'); }
      else { this.show(e, 1); void this.check(); }
    } else if (m.action === 'end') {
      if (e !== this.current()) return refuse('This talk is not on the screens.');
      return this.end(e);
    }
    this.tell();
  }
}
