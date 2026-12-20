import crypto from 'node:crypto';
import { cacheRead, cacheWrite, getSettings } from './db';
import { streamCode, streamEvent, streamFailure } from './stream-log';

/**
 * The YouTube account connection (YouTube Data API v3), used instead of a
 * plain stream key so each stream gets its own broadcast with a title and a
 * privacy setting (public / unlisted / private) chosen in Admin.
 *
 * Setup is one Google Cloud OAuth client of type "Desktop app" (README →
 * "Connect YouTube"). Signing in sends the browser back to this server on the
 * display PC (a loopback address, which Desktop clients allow on any port);
 * from another computer that last step can't load, so Admin also accepts the
 * address of that failed page pasted in.
 *
 * Per stream: one reusable "live stream" (the ingest address and key, created
 * once and kept) is bound to a new "broadcast" (the video viewers see). The
 * broadcast starts and stops itself with the video (enableAutoStart/Stop), and
 * is completed — or deleted, if it never went live — when the stream stops.
 * About 150 of the 10,000 free daily API units per stream.
 *
 * The refresh token lives in the cache table, never in settings, so it never
 * leaves the server.
 */

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://www.googleapis.com/youtube/v3';
const SCOPE = 'https://www.googleapis.com/auth/youtube';

const AUTH_KEY = 'youtube:auth';
const LIVE_STREAM_KEY = 'youtube:live-stream';
const BROADCAST_KEY = 'youtube:broadcast';
/** A sign-in that isn't finished within this long has to start over. */
const PENDING_MS = 15 * 60_000;
const API_TIMEOUT_MS = 20_000;

export type YoutubePrivacy = 'public' | 'unlisted' | 'private';

type Auth = {
  refreshToken: string;
  /** The client the token belongs to: a new client ID means connecting again. */
  clientId: string;
  channelId: string;
  channelTitle: string;
  connectedAt: number;
  /** Set when Google stopped accepting the token; cleared by connecting again. */
  problem?: string;
};

type SavedBroadcast = { id: string; scheduledStartTime: string };

export class YoutubeError extends Error {}

const pending = new Map<string, { verifier: string; redirectUri: string; at: number }>();
let access: { token: string; until: number; refreshToken: string } | null = null;

let refreshing: { refreshToken: string; request: Promise<string> } | undefined;
let checkFailure: { refreshToken: string; message: string; at: number } | undefined;

function readAuth(): Auth | null {
  const auth = cacheRead<Auth | null>(AUTH_KEY)?.value ?? null;
  // Connected with a different OAuth client than the one now in settings.
  if (auth && auth.clientId !== getSettings().youtubeClientId) return null;
  return auth;
}

export function youtubeStatus(): {
  connected: boolean;
  channelTitle?: string;
  connectedAt?: number;
  checking?: boolean;
  checkError?: string;
  problem?: string;
} {
  const auth = readAuth();
  if (!auth) return { connected: false };
  return {
    connected: !auth.problem,
    channelTitle: auth.channelTitle,
    connectedAt: auth.connectedAt,
    problem: auth.problem,
    checking: refreshing?.refreshToken === auth.refreshToken,
    checkError: checkFailure?.refreshToken === auth.refreshToken ? checkFailure.message : undefined,
  };
}

export function youtubeConnected(): boolean {
  return youtubeStatus().connected;
}

/** Exercise the saved grant even when the current access token is still valid. */
export async function testYoutubeConnection(): Promise<string> {
  const auth = readAuth();
  if (!auth) throw new YoutubeError('Connect a YouTube channel under Setup.');
  const token = await accessToken(true);
  const [channels, streams] = await Promise.all([
    call<{ items?: { id: string }[] }>('GET', 'channels', { part: 'id', mine: 'true' }, undefined, token),
    call<{ items?: unknown[] }>('GET', 'liveStreams', { part: 'id', mine: 'true', maxResults: '1' }, undefined, token),
  ]);
  if (readAuth()?.refreshToken !== auth.refreshToken) throw new YoutubeError('Connection changed. Check again.');
  if (!channels.items?.some((channel) => channel.id === auth.channelId)) {
    throw new YoutubeError('YouTube did not return the saved channel. Reconnect and select the correct channel.');
  }
  if (!Array.isArray(streams.items)) throw new YoutubeError('YouTube returned an incomplete response. Check again.');
  return 'Google renewed access. YouTube confirmed the channel and live stream API access.';
}

/* ---------- connecting ---------- */

/** The Google sign-in page to open. `redirectUri` must be a loopback address of this server. */
export function youtubeAuthUrl(redirectUri: string): string {
  const { youtubeClientId, youtubeClientSecret } = getSettings();
  if (!youtubeClientId || !youtubeClientSecret) {
    throw new YoutubeError('Save the OAuth client ID and client secret first.');
  }
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at > PENDING_MS) pending.delete(k);
  const state = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));
  pending.set(state, { verifier, redirectUri, at: now });
  const params = new URLSearchParams({
    client_id: youtubeClientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    // Always ask, so Google always hands out a refresh token.
    prompt: 'consent',
    state,
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
  });
  return `${AUTH_URL}?${params}`;
}

/** Finishes the sign-in from the address Google sent the browser back to. */
export async function youtubeFinishAuth(returned: { code?: string; state?: string; error?: string }) {
  if (returned.error) {
    throw new YoutubeError(
      returned.error === 'access_denied'
        ? 'Access was not granted on the Google page. Press Connect and allow access.'
        : `Google said: ${returned.error}`,
    );
  }
  const req = returned.state ? pending.get(returned.state) : undefined;
  if (!returned.code || !req || Date.now() - req.at > PENDING_MS) {
    throw new YoutubeError('This sign-in has expired or was already used. Press Connect again.');
  }
  pending.delete(returned.state!);
  const s = getSettings();
  const tokens = await tokenRequest({
    code: returned.code,
    client_id: s.youtubeClientId,
    client_secret: s.youtubeClientSecret,
    redirect_uri: req.redirectUri,
    grant_type: 'authorization_code',
    code_verifier: req.verifier,
  });
  if (!tokens.refresh_token) {
    throw new YoutubeError('Google did not return a long-term token. Press Connect again.');
  }
  const channels = await call<{ items?: { id: string; snippet: { title: string } }[] }>(
    'GET',
    'channels',
    { part: 'snippet', mine: 'true' },
    undefined,
    tokens.access_token,
  );
  const channel = channels.items?.[0];
  if (!channel) {
    throw new YoutubeError(
      'That Google account has no YouTube channel. Sign in with the account (or pick the brand channel) that owns the masjid channel.',
    );
  }
  const auth: Auth = {
    refreshToken: tokens.refresh_token,
    clientId: s.youtubeClientId,
    channelId: channel.id,
    channelTitle: channel.snippet.title,
    connectedAt: Date.now(),
  };
  access = {
    token: tokens.access_token,
    until: Date.now() + tokens.expires_in * 1000,
    refreshToken: tokens.refresh_token,
  };
  checkFailure = undefined;
  cacheWrite(AUTH_KEY, auth);
  streamEvent('youtube.connected', { grantLifetimeSeconds: Number(tokens.refresh_token_expires_in) || undefined });
  return { channelTitle: auth.channelTitle };
}

export function youtubeDisconnect() {
  streamEvent('youtube.disconnected');
  const auth = cacheRead<Auth | null>(AUTH_KEY)?.value;
  cacheWrite(AUTH_KEY, null);
  cacheWrite(LIVE_STREAM_KEY, null);
  access = null;
  if (auth?.refreshToken) {
    // Also remove the access on Google's side; best effort.
    fetch(REVOKE_URL, {
      method: 'POST',
      body: new URLSearchParams({ token: auth.refreshToken }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    }).catch(() => {});
  }
}

/* ---------- broadcasts ---------- */

/**
 * A broadcast for this stream, bound to the channel's reusable stream.
 * With `resume`, keeps the broadcast from before a restart if it's still open,
 * so viewers stay on the same video.
 */
export async function youtubeStartBroadcast(opts: {
  title: string;
  privacy: YoutubePrivacy;
  resume: boolean;
}): Promise<{ broadcastId: string; url: string; key: string; watchUrl: string }> {
  const ingest = await ensureLiveStream();
  let saved = opts.resume ? await openSavedBroadcast() : null;
  if (!saved) {
    const created = await call<{ id: string; snippet: { scheduledStartTime: string } }>(
      'POST',
      'liveBroadcasts',
      { part: 'snippet,status,contentDetails' },
      {
        snippet: { title: youtubeTitle(opts.title), scheduledStartTime: new Date().toISOString() },
        status: { privacyStatus: opts.privacy, selfDeclaredMadeForKids: false },
        // Goes live when the video arrives and ends when it stops: no YouTube Studio clicks.
        contentDetails: { enableAutoStart: true, enableAutoStop: true },
      },
    );
    await call('POST', 'liveBroadcasts/bind', {
      id: created.id,
      part: 'id,contentDetails',
      streamId: ingest.id,
    });
    saved = { id: created.id, scheduledStartTime: created.snippet.scheduledStartTime };
    cacheWrite(BROADCAST_KEY, saved);
  }
  return {
    broadcastId: saved.id,
    url: ingest.url,
    key: ingest.key,
    watchUrl: `https://www.youtube.com/watch?v=${saved.id}`,
  };
}

/** Ends the broadcast: completes it if it went live, deletes it if it never did. */
export async function youtubeEndBroadcast(id: string) {
  const saved = cacheRead<SavedBroadcast | null>(BROADCAST_KEY)?.value;
  if (saved?.id === id) cacheWrite(BROADCAST_KEY, null);
  const status = await broadcastLifeCycle(id);
  if (status === 'live' || status === 'liveStarting' || status === 'testing') {
    await call('POST', 'liveBroadcasts/transition', { id, part: 'status', broadcastStatus: 'complete' });
  } else if (status === 'created' || status === 'ready' || status === 'testStarting') {
    // Never received video: don't leave an empty "upcoming" stream on the channel.
    await call('DELETE', 'liveBroadcasts', { id });
  }
}

/** Ends a broadcast left open by a stream that didn't stop cleanly (crash, power cut). */
export async function youtubeEndLeftover() {
  const saved = cacheRead<SavedBroadcast | null>(BROADCAST_KEY)?.value;
  if (saved && youtubeConnected()) await youtubeEndBroadcast(saved.id);
}

export async function youtubeUpdateTitle(id: string, title: string) {
  const saved = cacheRead<SavedBroadcast | null>(BROADCAST_KEY)?.value;
  if (saved?.id !== id) return;
  await call('PUT', 'liveBroadcasts', { part: 'snippet' }, {
    id,
    snippet: { title: youtubeTitle(title), scheduledStartTime: saved.scheduledStartTime },
  });
}

export type YoutubeHealth = {
  /** The broadcast on YouTube: created, ready, testing, liveStarting, live, complete, revoked. */
  broadcast?: string;
  /** How YouTube rates the video it receives: good, ok, bad or noData. */
  signal?: string;
  /** YouTube's most serious complaint about the video (bitrate, resolution…), if any. */
  issue?: string;
  issueKind?: string;
};

/**
 * Asks YouTube itself how the stream looks: whether the broadcast is on air
 * and whether the video is arriving well. Two API calls (2 quota units).
 */
export async function youtubeHealth(broadcastId: string): Promise<YoutubeHealth> {
  const streamId = cacheRead<{ id: string } | null>(LIVE_STREAM_KEY)?.value?.id;
  type Issue = { severity?: string; type?: string; reason?: string; description?: string };
  type StreamItem = { status?: { healthStatus?: { status?: string; configurationIssues?: Issue[] } } };
  const [broadcast, stream] = await Promise.all([
    broadcastLifeCycle(broadcastId),
    streamId
      ? call<{ items?: StreamItem[] }>('GET', 'liveStreams', { part: 'status', id: streamId })
      : Promise.resolve(undefined),
  ]);
  const health = stream?.items?.[0]?.status?.healthStatus;
  const issues = health?.configurationIssues ?? [];
  const worst = issues.find((i) => i.severity === 'error') ?? issues.find((i) => i.severity === 'warning');
  return { broadcast, signal: health?.status, issueKind: worst?.type, issue: worst ? (worst.description ?? worst.reason) : undefined };
}

/** YouTube allows up to 100 characters and no angle brackets. */
export function youtubeTitle(title: string): string {
  return title.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Live';
}

async function openSavedBroadcast(): Promise<SavedBroadcast | null> {
  const saved = cacheRead<SavedBroadcast | null>(BROADCAST_KEY)?.value;
  if (!saved) return null;
  const status = await broadcastLifeCycle(saved.id);
  const open = ['created', 'ready', 'testStarting', 'testing', 'liveStarting', 'live'];
  return status && open.includes(status) ? saved : null;
}

async function broadcastLifeCycle(id: string): Promise<string | undefined> {
  const r = await call<{ items?: { status?: { lifeCycleStatus?: string } }[] }>('GET', 'liveBroadcasts', {
    part: 'status',
    id,
  });
  return r.items?.[0]?.status?.lifeCycleStatus;
}

type LiveStreamItem = {
  id: string;
  cdn?: {
    ingestionInfo?: { ingestionAddress?: string; rtmpsIngestionAddress?: string; streamName?: string };
  };
};

/** The channel's reusable ingest (address + key), created on first use and kept. */
async function ensureLiveStream(): Promise<{ id: string; url: string; key: string }> {
  const auth = readAuth();
  if (!auth) throw new YoutubeError('YouTube is not connected.');
  const saved = cacheRead<{ id: string; channelId: string } | null>(LIVE_STREAM_KEY)?.value;
  if (saved?.channelId === auth.channelId) {
    const r = await call<{ items?: LiveStreamItem[] }>('GET', 'liveStreams', { part: 'id,cdn', id: saved.id });
    const item = r.items?.[0];
    if (item) return ingestOf(item);
  }
  const created = await call<LiveStreamItem>(
    'POST',
    'liveStreams',
    { part: 'snippet,cdn,contentDetails' },
    {
      snippet: { title: 'ManarahScreen' },
      cdn: { ingestionType: 'rtmp', resolution: 'variable', frameRate: 'variable' },
      contentDetails: { isReusable: true },
    },
  );
  cacheWrite(LIVE_STREAM_KEY, { id: created.id, channelId: auth.channelId });
  return ingestOf(created);
}

function ingestOf(item: LiveStreamItem) {
  const info = item.cdn?.ingestionInfo;
  const url = info?.rtmpsIngestionAddress || info?.ingestionAddress;
  if (!url || !info?.streamName) throw new YoutubeError('YouTube did not return a stream address.');
  return { id: item.id, url, key: info.streamName };
}

/* ---------- HTTP ---------- */

/** Warm up the same credentials used by Go live when Admin opens the stream tab.
 * A temporary network failure should never disconnect an account. */
export function checkYoutubeAccess() {
  const auth = readAuth();
  if (!auth || auth.problem || refreshing) return;
  if (checkFailure?.refreshToken === auth.refreshToken && Date.now() - checkFailure.at < 60_000) return;
  void accessToken().catch((e: Error) => {
    checkFailure = { refreshToken: auth.refreshToken, message: e.message, at: Date.now() };
  });
}

async function accessToken(forceRefresh = false): Promise<string> {
  const auth = readAuth();
  if (!auth) throw new YoutubeError('YouTube is not connected.');
  if (auth.problem) throw new YoutubeError(auth.problem);
  if (!forceRefresh && access && access.refreshToken === auth.refreshToken && access.until > Date.now() + 60_000) {
    return access.token;
  }
  // Health checks, Admin and Go live can ask at the same time.
  if (refreshing?.refreshToken === auth.refreshToken) return refreshing.request;
  const request = refreshAccess(auth);
  refreshing = { refreshToken: auth.refreshToken, request };
  try {
    return await request;
  } finally {
    if (refreshing?.request === request) refreshing = undefined;
  }
}

async function refreshAccess(auth: Auth): Promise<string> {
  const s = getSettings();
  try {
    const t = await tokenRequest({
      client_id: s.youtubeClientId,
      client_secret: s.youtubeClientSecret,
      refresh_token: auth.refreshToken,
      grant_type: 'refresh_token',
    });
    if (readAuth()?.refreshToken !== auth.refreshToken) throw new YoutubeError('The YouTube connection changed. Try again.');
    checkFailure = undefined;
    access = { token: t.access_token, until: Date.now() + t.expires_in * 1000, refreshToken: auth.refreshToken };
    return t.access_token;
  } catch (e) {
    if (e instanceof TokenRevoked && readAuth()?.refreshToken === auth.refreshToken) {
      const problem =
        'Google rejected the saved YouTube connection (invalid_grant). Reconnect under Setup → YouTube. If this happens weekly, check whether the Google app is in Testing.';
      cacheWrite(AUTH_KEY, { ...auth, problem });
      access = null;
      throw new YoutubeError(problem);
    }
    throw e;
  }
}

class TokenRevoked extends Error {}

async function tokenRequest(
  form: Record<string, string>,
): Promise<{ access_token: string; expires_in: number; refresh_token?: string; refresh_token_expires_in?: number }> {
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (e) {
    streamEvent('youtube.oauth', { grant: form.grant_type, ms: Date.now() - started, error: streamFailure(e) });
    throw new YoutubeError('Could not reach Google. Check the internet connection.');
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  streamEvent('youtube.oauth', {
    grant: form.grant_type,
    ms: Date.now() - started,
    http: res.status,
    error: res.ok ? undefined : streamCode(body.error),
    subtype: streamCode(body.error_subtype),
  });
  if (!res.ok) {
    if (body.error === 'invalid_grant') {
      if (form.grant_type === 'refresh_token') throw new TokenRevoked();
      throw new YoutubeError('Google rejected the sign-in code (it may have been used already). Press Connect again.');
    }
    if (body.error === 'invalid_client' || body.error === 'unauthorized_client') {
      throw new YoutubeError('Google rejected the OAuth client ID or secret. Check both in Admin.');
    }
    throw new YoutubeError(`Google sign-in failed: ${String(body.error_description ?? body.error ?? res.status)}`);
  }
  return body as { access_token: string; expires_in: number; refresh_token?: string };
}

async function call<T = unknown>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  query: Record<string, string>,
  body?: unknown,
  token?: string,
): Promise<T> {
  const bearer = token ?? (await accessToken());
  const connection = access?.refreshToken;
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(`${API}/${path}?${new URLSearchParams(query)}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (e) {
    streamEvent('youtube.api', { method, path, ms: Date.now() - started, error: streamFailure(e) });
    throw new YoutubeError('Could not reach YouTube. Check the internet connection.');
  }
  const request = { method, path, ms: Date.now() - started, http: res.status };
  if (res.ok || res.status === 401) streamEvent('youtube.api', request);
  if (res.status === 401 && !token && connection && readAuth()?.refreshToken === connection) {
    // A cached access token can be rejected before its stated expiry. Retry
    // exactly once, without invalidating a concurrent successful refresh.
    if (access?.token === bearer) access = null;
    return call<T>(method, path, query, body, await accessToken());
  }
  if (res.status === 204) return undefined as T;
  const json = (await res.json().catch(() => ({}))) as { error?: GoogleError };
  if (!res.ok) {
    if (res.status !== 401) streamEvent('youtube.api', { ...request, reason: streamCode(json.error?.errors?.[0]?.reason) });
    throw new YoutubeError(explain(json.error, res.status));
  }
  return json as T;
}

type GoogleError = { message?: string; status?: string; errors?: { reason?: string; message?: string }[] };

function explain(err: GoogleError | undefined, status: number): string {
  const reason = err?.errors?.[0]?.reason ?? '';
  if (reason === 'liveStreamingNotEnabled' || reason === 'livePermissionBlocked') {
    return 'Live streaming is not turned on for this YouTube channel yet. Turn it on at youtube.com/features (it can take up to 24 hours).';
  }
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded' || reason === 'rateLimitExceeded') {
    return "Today's YouTube API limit is used up. It resets at midnight Pacific time.";
  }
  if (
    reason === 'accessNotConfigured' ||
    (err?.status === 'PERMISSION_DENIED' && /has not been used|is disabled/i.test(err.message ?? ''))
  ) {
    return 'The YouTube Data API v3 is not enabled in the Google Cloud project. Enable it (APIs & Services → Library) and try again.';
  }
  if (reason === 'insufficientPermissions' || err?.status === 'PERMISSION_DENIED') {
    return "YouTube didn't give permission to manage live streams. Disconnect, connect again and allow every permission Google asks for.";
  }
  if (status === 401) return 'YouTube refused the sign-in. Disconnect and connect again.';
  return `YouTube said: ${err?.message ?? `error ${status}`}`;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
