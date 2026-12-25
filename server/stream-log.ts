import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';

const DAY_MS = 86_400_000;
const DAYS = 30;
const DAILY_LIMIT = 16 * 1024 * 1024;
const QUEUE_LIMIT = 256;
const FILE = /^stream-\d{4}-\d{2}-\d{2}\.log$/;
let directory = '';
let session: string | undefined;
const pending: { file: string; line: string; records: number }[] = [];
let writing: Promise<void> | undefined;
let dropped = 0;
let currentFile = '';
let written = 0;
let problem: string | undefined;

/** One histogram per active stream or upload test, reset at each log sample.
 * These are raw timer intervals in ms, including the 20 ms sampling interval. */
export function startLoopMonitor() {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  return {
    sample() {
      if (!delay.count) return;
      const timing = {
        eventLoopP99Ms: Math.round(delay.percentile(99) / 1e6),
        eventLoopMaxMs: Math.round(delay.max / 1e6),
      };
      delay.reset();
      return timing;
    },
    stop() { delay.disable(); },
  };
}

function filename(ms: number) {
  return 'stream-' + new Date(ms).toISOString().slice(0, 10) + '.log';
}

function warn(message: string) {
  if (problem !== message) console.warn('[stream-log]', message);
  problem = message;
}

export function streamLogProblem() {
  return problem;
}

async function files() {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && FILE.test(entry.name)).map((entry) => entry.name).sort();
}

function cutoff() {
  return filename(Date.now() - (DAYS - 1) * DAY_MS);
}

async function prune() {
  try {
    const oldest = cutoff();
    for (const file of await files()) {
      if (file < oldest) await fs.rm(path.join(directory, file), { force: true });
    }
  } catch {
    console.warn('[stream-log] Could not clean up old streaming logs.');
  }
}

export function startStreamLog(dataDir: string) {
  if (directory) return;
  directory = path.join(dataDir, 'stream-logs');
  void prune();
  setInterval(prune, 3_600_000).unref();
  streamEvent('server.started', { os: process.platform, node: process.version });
}

// Pass only selected measurements and categories. Never serialize settings,
// user input, raw errors, URLs, command lines or platform responses.
export function streamEvent(event: string, fields: Record<string, unknown> = {}) {
  if (!directory) return;
  if (event === 'stream.start') session = randomUUID().slice(0, 12);
  const now = Date.now();
  const at = new Date(now).toISOString();
  if (pending.length < QUEUE_LIMIT) {
    const line = JSON.stringify({ at, session, event, ...fields, droppedRecords: dropped || undefined }) + '\n';
    pending.push({ file: filename(now), line, records: dropped + 1 });
    dropped = 0;
    writing ??= Promise.resolve().then(drain);
  } else {
    dropped++;
  }
  if (event === 'stream.stop') session = undefined;
}

// Only one async writer. A slow or unavailable disk cannot block the encoder
// or accumulate an unbounded queue of messages.
async function drain() {
  while (pending.length) {
    const file = pending[0].file;
    const next = pending.findIndex((item) => item.file !== file);
    const batch = pending.splice(0, next < 0 ? pending.length : next);
    const records = batch.reduce((count, item) => count + item.records, 0);
    try {
      const target = path.join(directory, file);
      if (currentFile !== file) {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        try {
          written = (await fs.stat(target)).size;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
          written = 0;
        }
        currentFile = file;
      }
      const text = batch.map((item) => item.line).join('');
      const bytes = Buffer.byteLength(text);
      if (written + bytes > DAILY_LIMIT) {
        written = DAILY_LIMIT;
        dropped += records;
        warn('Streaming log reached the daily size limit. Logging resumes tomorrow UTC.');
        continue;
      }
      await fs.appendFile(target, text, { mode: 0o600 });
      written += bytes;
      problem = undefined;
    } catch {
      currentFile = '';
      dropped += records;
      warn('Unable to save streaming logs. Check disk space and permissions on the display PC.');
    }
  }
  writing = undefined;
}

/** Export a fixed snapshot, one file at a time, with HTTP backpressure. */
export async function* streamLogDownload() {
  await writing;
  const oldest = cutoff();
  for (const file of await files()) {
    if (file < oldest) continue;
    const target = path.join(directory, file);
    const { size } = await fs.stat(target);
    if (size) yield* createReadStream(target, { end: size - 1 });
  }
}

/** Accept short API status identifiers only, never arbitrary response text. */
export function streamCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(value) ? value : undefined;
}

/** Classify failures without persisting the text, which can contain credentials. */
export function streamFailure(error: unknown): string {
  if (!error) return 'unknown';
  const text = error instanceof Error ? error.message : String(error);
  if (/server fell behind/i.test(text)) return 'browser_backlog';
  if (/recorder|recording stopped/i.test(text)) return 'recorder';
  if (/overlay/i.test(text)) return 'overlay';
  if (/out of sequence/i.test(text)) return 'sequence';
  if (/invalid_grant|expired|revoked|no longer accepts/i.test(text)) return 'authorization_expired_or_revoked';
  if (/permission|denied|not allowed|allow pages_/i.test(text)) return 'permission';
  if (/client id|app id|secret/i.test(text)) return 'client_configuration';
  if (/quota|limit/i.test(text)) return 'quota_or_rate_limit';
  if (/not enabled|not turned on/i.test(text)) return 'disabled';
  if (/timed out|timeout/i.test(text)) return 'timeout';
  if (/connection refused/i.test(text)) return 'connection_refused';
  if (/broken pipe|end of file|i\/o error/i.test(text)) return 'connection_closed';
  if (/reach|network|internet|fetch failed|resolve/i.test(text)) return 'network';
  if (/not found|enoent/i.test(text)) return 'not_found';
  if (/camera|microphone|mic\b/i.test(text)) return 'capture';
  if (/timestamp|non.monoton/i.test(text)) return 'timestamp';
  if (/decode|invalid data|corrupt/i.test(text)) return 'decode';
  return 'other';
}
