import crypto from 'node:crypto';
import { cacheRead, cacheWrite, getSettings } from './db';
import { streamEvent, streamFailure } from './stream-log';

/**
 * The Facebook Page connection (Graph API), used instead of a stream key so
 * each stream becomes its own live post on the Page, published as soon as the
 * video arrives (no Go live click in Live Producer), with the stream's title.
 *
 * Setup is one Meta app (README → "Connect Facebook"). The admin gets a user
 * token for that app from Meta's Graph API Explorer — logging in as themselves
 * and choosing the masjid's Page — and pastes it into Admin once. The server
 * swaps it for a long-lived token and keeps only the Page's own token, which
 * doesn't expire and can only act as the Page (not the person's profile).
 *
 * Per stream: POST /{page}/live_videos?status=LIVE_NOW gives a stream address;
 * Facebook publishes the post when video reaches it. Stop ends it (saved as a
 * video on the Page), or deletes it if no video ever arrived.
 *
 * The Page token lives in the cache table, never in settings, so it never
 * leaves the server.
 */

const GRAPH = 'https://graph.facebook.com/v27.0';
const AUTH_KEY = 'facebook:auth';
const LIVE_KEY = 'facebook:live';
const API_TIMEOUT_MS = 20_000;
/**
 * What streaming to a Page needs; the Explorer token must include all of them.
 * (publish_video is asked for too, but Meta doesn't offer it to every kind of app any more.)
 */
export const FACEBOOK_PERMISSIONS = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];

type Auth = {
  appId: string;
  pageId: string;
  pageName: string;
  pageToken: string;
  connectedAt: number;
  /** Set when Facebook stopped accepting the token; Admin shows it. */
  problem?: string;
};

type SavedLive = { id: string };

export class FacebookError extends Error {
  constructor(
    message: string,
    /** Graph API error code, when Facebook answered with one. */
    readonly code?: number,
    /** Facebook's own wording. */
    readonly detail?: string,
  ) {
    super(message);
  }
}

/** Pages found in the last pasted token, waiting for the admin to pick one (tokens stay here). */
let choices: { appId: string; pages: { id: string; name: string; token: string }[]; at: number } | null = null;

function readAuth(): Auth | null {
  const auth = cacheRead<Auth | null>(AUTH_KEY)?.value ?? null;
  // A different Meta app in settings: the old Page token belongs to the old app.
  if (auth && auth.appId !== getSettings().facebookAppId) return null;
  return auth;
}

export function facebookStatus(): { connected: boolean; pageName?: string; connectedAt?: number; problem?: string } {
  const auth = readAuth();
  if (!auth) return { connected: false };
  if (auth.problem) return { connected: false, pageName: auth.pageName, problem: auth.problem };
  return { connected: true, pageName: auth.pageName, connectedAt: auth.connectedAt };
}

export function facebookConnected(): boolean {
  return facebookStatus().connected;
}

type TokenInfo = {
  app_id?: string;
  is_valid?: boolean;
  scopes?: string[];
  granular_scopes?: { scope: string; target_ids?: string[] }[];
};

async function inspectToken(token: string, appId: string, secret: string) {
  const result = await graph<{ data?: TokenInfo }>('GET', '/debug_token', {
    input_token: token,
    access_token: `${appId}|${secret}`,
  });
  return result.data;
}

/** Validate the Page identity and permissions without creating a live post. */
export async function testFacebookConnection(): Promise<string> {
  const auth = requireAuth();
  const { facebookAppSecret } = getSettings();
  if (!facebookAppSecret) throw new FacebookError('Save the Meta app secret under Setup.');
  const page = await graph<{ id?: string }>('GET', '/me', { fields: 'id', access_token: auth.pageToken });
  if (page.id !== auth.pageId) {
    throw new FacebookError('Facebook did not return the saved Page. Reconnect and select the correct Page.');
  }
  const info = await inspectToken(auth.pageToken, auth.appId, facebookAppSecret);
  if (readAuth()?.pageToken !== auth.pageToken) throw new FacebookError('Connection changed. Check again.');
  if (!info?.is_valid || info.app_id !== auth.appId) {
    throw new FacebookError('Facebook could not validate the Page token for this app. Reconnect under Setup.');
  }
  const missing = ['pages_read_engagement', 'pages_manage_posts'].filter((permission) => {
    const targets = info.granular_scopes?.find((entry) => entry.scope === permission)?.target_ids;
    return !info.scopes?.includes(permission) || (targets && !targets.includes(auth.pageId));
  });
  if (missing.length) throw new FacebookError(`Reconnect the Page and allow ${missing.join(', ')}.`);
  return 'Facebook confirmed the Page and its read and posting permissions.';
}

/**
 * Takes a user token from the Graph API Explorer: checks its permissions,
 * swaps it for a long-lived one, and finds the Pages it manages. With one
 * Page, connects it; with several, returns them to choose from.
 */
export async function facebookConnectWithToken(
  userToken: string,
): Promise<{ connected: true; pageName: string } | { choose: { id: string; name: string }[] }> {
  const { facebookAppId: appId, facebookAppSecret: secret } = getSettings();
  if (!appId || !secret) throw new FacebookError('Save the Meta app ID and app secret first.');
  const token = userToken.trim();
  if (!token || /\s/.test(token)) throw new FacebookError('Paste the access token from the Graph API Explorer.');

  // Checks the app ID + secret, and that the token is for this app and has the permissions.
  let info: TokenInfo | undefined;
  try {
    info = await inspectToken(token, appId, secret);
  } catch (e) {
    if (e instanceof FacebookError && e.code !== undefined) {
      throw new FacebookError(
        `Facebook rejected the Meta app ID or app secret (${e.detail ?? e.message}). Check both above.`,
      );
    }
    throw e;
  }
  if (!info?.is_valid) {
    throw new FacebookError('That token has expired or is not valid. Press Generate Access Token again and paste the new one.');
  }
  if (info.app_id !== appId) {
    throw new FacebookError(
      'That token was made for a different app. In the Graph API Explorer, choose your app under "Meta App", then generate the token again.',
    );
  }
  const have = new Set(info.scopes ?? []);
  const missing = FACEBOOK_PERMISSIONS.filter((p) => !have.has(p));
  if (missing.length) {
    throw new FacebookError(
      `The token is missing: ${missing.join(', ')}. In the Graph API Explorer, add them under Permissions and press Generate Access Token again.`,
    );
  }

  // Long-lived user token: Page tokens fetched with it don't expire.
  const long = await graph<{ access_token?: string }>('GET', '/oauth/access_token', {
    grant_type: 'fb_exchange_token',
    client_id: appId,
    client_secret: secret,
    fb_exchange_token: token,
  });
  if (!long.access_token) throw new FacebookError('Facebook did not return a long-lived token.');

  const accounts = await graph<{ data?: { id: string; name: string; access_token?: string; tasks?: string[] }[] }>(
    'GET',
    '/me/accounts',
    { fields: 'id,name,access_token,tasks', limit: '100', access_token: long.access_token },
  );
  type PageRow = { id: string; name: string; access_token?: string; tasks?: string[] };
  let rows: PageRow[] = accounts.data ?? [];
  if (!rows.length) {
    // A Page owned by a business portfolio is left out of /me/accounts (unless the token has
    // business_management), but the Pages ticked in the dialog can still be asked for directly.
    const ticked = new Set(
      (info.granular_scopes ?? [])
        .filter((g) => g.scope === 'pages_manage_posts' || g.scope === 'pages_show_list')
        .flatMap((g) => g.target_ids ?? []),
    );
    for (const id of [...ticked].slice(0, 25)) {
      const row = await graph<PageRow>('GET', `/${encodeURIComponent(id)}`, {
        fields: 'id,name,access_token,tasks',
        access_token: long.access_token,
      }).catch(() => null);
      if (row?.id) rows.push(row);
    }
  }
  const pages = rows
    .filter((p) => p.access_token && (!p.tasks || p.tasks.includes('CREATE_CONTENT')))
    .map((p) => ({ id: p.id, name: p.name, token: p.access_token! }));
  if (!pages.length) {
    throw new FacebookError(
      rows.length
        ? `Facebook says you can't post to ${rows.map((p) => `“${p.name}”`).join(', ')}. You need full control (or content) access to the Page.`
        : "Facebook didn't return the masjid's Page. In the Graph API Explorer, also add business_management (needed when a business portfolio owns the Page), press Generate Access Token, and tick the masjid's Page, and its business if asked.",
    );
  }
  if (pages.length === 1) {
    saveAuth(appId, pages[0]);
    return { connected: true, pageName: pages[0].name };
  }
  choices = { appId, pages, at: Date.now() };
  return { choose: pages.map(({ id, name }) => ({ id, name })) };
}

/** The admin picked one of several Pages. */
export function facebookChoosePage(pageId: string): { pageName: string } {
  const c = choices;
  if (!c || Date.now() - c.at > 15 * 60_000 || c.appId !== getSettings().facebookAppId) {
    throw new FacebookError('That list has expired. Paste the token again.');
  }
  const page = c.pages.find((p) => p.id === pageId);
  if (!page) throw new FacebookError('Unknown Page.');
  saveAuth(c.appId, page);
  choices = null;
  return { pageName: page.name };
}

function saveAuth(appId: string, page: { id: string; name: string; token: string }) {
  cacheWrite<Auth>(AUTH_KEY, { appId, pageId: page.id, pageName: page.name, pageToken: page.token, connectedAt: Date.now() });
  streamEvent('facebook.connected');
}

export function facebookDisconnect() {
  streamEvent('facebook.disconnected');
  cacheWrite(AUTH_KEY, null);
  cacheWrite(LIVE_KEY, null);
  choices = null;
}

/**
 * A live post for this stream on the Page. With `resume`, keeps the one from
 * before a restart if Facebook still has it open, so viewers stay on it.
 */
export async function facebookStartLive(opts: {
  title: string;
  description: string;
  resume: boolean;
}): Promise<{ liveId: string; url: string; key: string; watchUrl?: string }> {
  const auth = requireAuth();
  const saved = cacheRead<SavedLive | null>(LIVE_KEY)?.value;
  if (!opts.resume && saved) {
    // One an earlier stream couldn't end (e.g. while the connection was lost).
    await facebookEndLive(saved.id).catch((e) => console.warn(`[facebook] could not end an earlier live video: ${e.message}`));
  }
  if (opts.resume && saved) {
    const v = await graph<LiveFields>('GET', `/${saved.id}`, {
      fields: 'status,secure_stream_url,permalink_url',
      access_token: auth.pageToken,
    }).catch(() => null);
    if (v?.secure_stream_url && v.status && ['UNPUBLISHED', 'LIVE', 'LIVE_STOPPED'].includes(v.status)) {
      return { liveId: saved.id, ...splitStreamUrl(v.secure_stream_url), watchUrl: watchUrl(v.permalink_url) };
    }
  }
  const created = await graph<{ id: string; secure_stream_url?: string; stream_url?: string }>(
    'POST',
    `/${auth.pageId}/live_videos`,
    {
      status: 'LIVE_NOW',
      title: facebookTitle(opts.title),
      description: opts.description.slice(0, 5000),
      access_token: auth.pageToken,
    },
  );
  const streamUrl = created.secure_stream_url ?? created.stream_url;
  if (!created.id || !streamUrl) throw new FacebookError('Facebook did not return a stream address.');
  cacheWrite<SavedLive>(LIVE_KEY, { id: created.id });
  // The permalink can arrive later. Start sending immediately and read it
  // in the health poll once the encoder is running.
  return { liveId: created.id, ...splitStreamUrl(streamUrl) };
}

/** Ends the live post (it stays on the Page as a video), or deletes it if no video ever reached it. */
export async function facebookEndLive(id: string) {
  const auth = requireAuth();
  let status: string | undefined;
  try {
    status = (await graph<LiveFields>('GET', `/${id}`, { fields: 'status', access_token: auth.pageToken })).status;
  } catch (e) {
    // Code 100: it no longer exists (deleted on Facebook), so there's nothing to end.
    if (!(e instanceof FacebookError && e.code === 100)) throw e;
  }
  if (status === 'UNPUBLISHED') {
    await graph('DELETE', `/${id}`, { access_token: auth.pageToken });
  } else if (status === 'LIVE' || status === 'LIVE_STOPPED') {
    await graph('POST', `/${id}`, { end_live_video: 'true', access_token: auth.pageToken });
  }
  // Forgotten only once it's ended, so a later start (or restart) can still end it.
  if (cacheRead<SavedLive | null>(LIVE_KEY)?.value?.id === id) cacheWrite(LIVE_KEY, null);
}

/** Ends a live post left open by a stream that didn't stop cleanly (crash, power cut). */
export async function facebookEndLeftover() {
  const saved = cacheRead<SavedLive | null>(LIVE_KEY)?.value;
  if (saved && facebookConnected()) await facebookEndLive(saved.id);
}

export async function facebookUpdateTitle(id: string, title: string, description: string) {
  const auth = requireAuth();
  await graph('POST', `/${id}`, {
    title: facebookTitle(title),
    description: description.slice(0, 5000),
    access_token: auth.pageToken,
  });
}

export type FacebookHealth = {
  status?: string;
  watchUrl?: string;
  post?: 'published' | 'hidden' | 'unconfirmed';
  postError?: string;
};

type PagePost = {
  permalink_url?: string;
  is_hidden?: boolean;
  attachments?: { data?: { target?: { id?: string } }[] };
};

function videoId(permalink?: string): string | undefined {
  if (!permalink) return;
  try {
    const url = new URL(permalink, 'https://www.facebook.com');
    return url.pathname.match(/\/videos\/(?:[^/]+\/)?(\d+)\/?$/)?.[1] ?? url.searchParams.get('v') ?? undefined;
  } catch {
    return undefined;
  }
}

/** A LIVE encoder session and a published Page post are different observations.
 * Match the exact video, since scheduled talks often reuse the same title. */
export async function facebookHealth(id: string): Promise<FacebookHealth> {
  const auth = requireAuth();
  const v = await graph<LiveFields>('GET', `/${id}`, {
    fields: 'status,permalink_url',
    access_token: auth.pageToken,
  });
  const result: FacebookHealth = { status: v.status, watchUrl: watchUrl(v.permalink_url) };
  if (v.status !== 'LIVE') return result;
  const ids = new Set([id]);
  const video = videoId(v.permalink_url);
  if (video) ids.add(video);
  try {
    const posts = await graph<{ data?: PagePost[] }>('GET', `/${auth.pageId}/published_posts`, {
      fields: 'permalink_url,is_hidden,attachments{target}',
      limit: '25',
      access_token: auth.pageToken,
    });
    const post = posts.data?.find((item) =>
      ids.has(videoId(item.permalink_url) ?? '') ||
      item.attachments?.data?.some((a) => ids.has(a.target?.id ?? '')),
    );
    if (!post) return { ...result, post: 'unconfirmed' };
    return {
      ...result,
      post: post.is_hidden ? 'hidden' : 'published',
      watchUrl: watchUrl(post.permalink_url) ?? result.watchUrl,
    };
  } catch (e) {
    return { ...result, postError: e instanceof Error ? e.message : String(e) };
  }
}

/** Facebook allows up to 254 characters. */
export function facebookTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim().slice(0, 254) || 'Live';
}

type LiveFields = { status?: string; secure_stream_url?: string; permalink_url?: string };

function requireAuth(): Auth {
  const auth = readAuth();
  if (!auth) throw new FacebookError('Facebook is not connected.');
  if (auth.problem) throw new FacebookError(auth.problem);
  return auth;
}

/**
 * "rtmps://live-api-s.facebook.com:443/rtmp/FB-123…?s_bl=1…" → server URL and
 * stream key, the way a stream key is entered by hand (keeps the key masked in logs).
 */
function splitStreamUrl(full: string): { url: string; key: string } {
  const at = full.indexOf('/rtmp/');
  const i = at >= 0 ? at + '/rtmp/'.length : full.lastIndexOf('/') + 1;
  return { url: full.slice(0, i), key: full.slice(i) };
}

function watchUrl(permalink?: string): string | undefined {
  if (!permalink) return undefined;
  return permalink.startsWith('http') ? permalink : `https://www.facebook.com${permalink}`;
}

/* ---------- HTTP ---------- */

async function graph<T = unknown>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params: Record<string, string>,
): Promise<T> {
  const query = new URLSearchParams(params);
  // Signs calls made with a user or Page token, so a leaked token alone is useless.
  const secret = getSettings().facebookAppSecret;
  if (params.access_token && !params.access_token.includes('|') && secret && !params.client_secret) {
    query.set('appsecret_proof', crypto.createHmac('sha256', secret).update(params.access_token).digest('hex'));
  }
  const started = Date.now();
  // Graph paths often contain Page or video IDs. Record only the operation.
  const operation = path.split('/').pop();
  const action = ['me', 'accounts', 'debug_token', 'access_token', 'live_videos', 'published_posts'].includes(operation ?? '')
    ? operation : 'object';
  let res: Response;
  try {
    res =
      method === 'GET' || method === 'DELETE'
        ? await fetch(`${GRAPH}${path}?${query}`, { method, signal: AbortSignal.timeout(API_TIMEOUT_MS) })
        : await fetch(`${GRAPH}${path}`, {
            method,
            body: query,
            signal: AbortSignal.timeout(API_TIMEOUT_MS),
          });
  } catch (e) {
    streamEvent('facebook.api', { method, action, ms: Date.now() - started, error: streamFailure(e) });
    throw new FacebookError('Could not reach Facebook. Check the internet connection.');
  }
  const json = (await res.json().catch(() => ({}))) as { error?: GraphError } & Record<string, unknown>;
  streamEvent('facebook.api', {
    method, action, ms: Date.now() - started, http: res.status,
    code: Number(json.error?.code) || undefined, subcode: Number(json.error?.error_subcode) || undefined,
  });
  if (!res.ok || json.error) {
    const err = json.error;
    // The Page token stopped working (password change, access removed, app removed): say so until reconnected.
    if (err?.code === 190 && params.access_token) {
      const auth = cacheRead<Auth | null>(AUTH_KEY)?.value;
      if (auth && auth.pageToken === params.access_token) {
        cacheWrite<Auth>(AUTH_KEY, {
          ...auth,
          problem: 'Facebook no longer accepts the connection (access removed or password changed). Connect again.',
        });
      }
    }
    throw new FacebookError(explain(err, res.status), err?.code ?? res.status, err?.message);
  }
  return json as T;
}

type GraphError = { message?: string; type?: string; code?: number; error_subcode?: number };

function explain(err: GraphError | undefined, status: number): string {
  const code = err?.code;
  if (code === 190) return 'Facebook rejected the token (expired or access removed). Get a new one and connect again.';
  if (code === 10 || code === 200 || (code !== undefined && code >= 200 && code < 300)) {
    return `Facebook refused: ${err?.message ?? 'missing permission'}. Connect again and allow every permission it asks for.`;
  }
  if (code === 101 || code === 1 || (err?.type === 'OAuthException' && /app secret|client_secret|app id/i.test(err.message ?? ''))) {
    return 'Facebook rejected the Meta app ID or app secret. Check both in Admin.';
  }
  if (code === 4 || code === 17 || code === 32 || code === 613) {
    return 'Facebook is limiting requests right now. Try again in a few minutes.';
  }
  return `Facebook said: ${err?.message ?? `error ${status}`}`;
}
