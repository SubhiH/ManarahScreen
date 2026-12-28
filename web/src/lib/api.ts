import type {
  OverlayPlace,
  PublicSettings,
  StreamSlot,
  StreamStatus,
  TodayPrayerPayload,
  UnifiedSlide,
  WebsiteStreamStatus,
} from './types';

async function j<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', ...init });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {}
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export const api = {
  publicSettings: () => j<PublicSettings>('/api/settings/public'),
  cosmeticSettings: (patch: { sidebarPercent?: number; liveMode?: boolean }) =>
    j<{ sidebarPercent?: number; liveMode?: boolean }>('/api/settings/cosmetic', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  prayerTimes: () => j<TodayPrayerPayload>('/api/prayer-times/today'),
  slides: () => j<{ slides: UnifiedSlide[] }>('/api/slides'),

  // admin
  adminPresentations: () => j<{
    connected: boolean; lastOk?: number; error?: string; controlsRevision: number;
    talks: { id: number; title: string; state: string; pages?: number; slide: number; hidden: boolean; processing: boolean; problem?: string }[];
  }>('/api/admin/presentations'),
  adminPresentationVisible: (id: number, visible: boolean) =>
    j<{ ok: true }>('/api/admin/presentations/visibility', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, visible }),
    }),
  adminStatus: () => j<{ configured: boolean }>('/api/admin/status'),
  adminSetup: (pin: string) =>
    j<{ ok: true }>('/api/admin/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    }),
  adminLogin: (pin: string) =>
    j<{ ok: true }>('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    }),
  adminSession: () => j<{ ok: true }>('/api/admin/session'),
  adminLogout: () => j<{ ok: true }>('/api/admin/logout', { method: 'POST' }),

  adminGetSettings: () =>
    j<
      Omit<PublicSettings, 'masjidalConfigured'> & {
        masjidalEmail: string;
        masjidalPassword: string;
        adminConfigured: boolean;
        streamOn: boolean;
        streamMode: 'direct' | 'relay';
        streamRelayQuality: '720p' | '1080p';
        streamQuality: '720p' | '1080p';
        streamUploadMbps: number;
        streamYoutubeEnabled: boolean;
        streamYoutubeUrl: string;
        streamYoutubeKey: string;
        streamFacebookEnabled: boolean;
        streamFacebookUrl: string;
        streamFacebookKey: string;
        streamTitle: string;
        streamSubtitle: string;
        streamScheduleEnabled: boolean;
        streamSchedule: StreamSlot[];
        streamOverlayTitle: boolean;
        streamOverlayLogo: boolean;
        streamOverlayColor: string;
        streamOverlayStyle: 'classic' | 'rounded';
        streamTitlePlace: OverlayPlace;
        streamLogoPlace: OverlayPlace;
        streamQrEnabled: boolean;
        streamQrUrl: string;
        streamQrText: string;
        streamQrPlace: OverlayPlace;
        streamLogoFile: string;
        streamLogoVersion: number;
        streamYoutubePrivacy: 'public' | 'unlisted' | 'private';
        youtubeClientId: string;
        youtubeClientSecret: string;
        facebookAppId: string;
        facebookAppSecret: string;
        websiteStreamEnabled: boolean;
        websiteStreamUrl: string;
        websiteStreamKey: string;
      }
    >('/api/admin/settings'),
  adminPutSettings: (patch: Record<string, unknown>) =>
    j<Record<string, unknown>>('/api/admin/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  adminChangePin: (oldPin: string, newPin: string) =>
    j<{ ok: true }>('/api/admin/change-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPin, newPin }),
    }),
  adminTestLogin: () =>
    j<{ ok: boolean; error?: string }>('/api/admin/test-login', { method: 'POST' }),
  adminTestCustomSlidesApi: (url: string) =>
    j<{ ok: boolean; totalCount?: number; screenCount?: number; error?: string }>(
      '/api/admin/test-custom-slides-api',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      },
    ),
  adminSyncNow: () =>
    j<{
      ok: boolean;
      at: number;
      prayerTimes: string;
      slides: string;
      dua: string;
      slideCount?: number;
      slideErrors?: string[];
    }>('/api/admin/sync', { method: 'POST' }),
  adminLastSync: () =>
    j<{
      last: {
        ok: boolean;
        at: number;
        prayerTimes: string;
        slides: string;
        dua: string;
      } | null;
      /** The last flyer check (frequent check or full sync). */
      slides: { at: number; ok: boolean; count?: number; error?: string; errors: string[] } | null;
    }>('/api/admin/sync'),
  adminSmartSwitch: () =>
    j<{
      displays: {
        id: string;
        status: 'listening' | 'needs-permission' | 'suspended' | 'error';
        message?: string;
        level?: number;
        soundFor?: number;
        silentFor?: number;
        ageSeconds: number;
      }[];
      liveMode: boolean;
      liveModeSource: 'manual' | 'schedule' | 'smart';
    }>('/api/admin/smart-switch'),
  adminStream: () => j<StreamStatus>('/api/admin/stream'),
  adminSaveRelay: (origin: string, key: string) =>
    j<{ ok: true }>('/api/admin/stream/relay', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ origin, key }),
    }),
  adminVideoTest: (settings: { seconds: number; height: number; videoKbps: number } | { seconds: number; automatic: true } | null) =>
    j('/api/admin/stream/relay/video-test', settings ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings),
    } : { method: 'DELETE' }),
  adminRemoveRelay: () => j<{ ok: true }>('/api/admin/stream/relay', { method: 'DELETE' }),
  adminCheckStreamConnection: (platform: 'youtube' | 'facebook' | 'relay') =>
    j<{ message: string; checkedAt: number }>(`/api/admin/stream/check/${platform}`, { method: 'POST' }),
  /** Asking keeps the display PC sending preview pictures for a few seconds. */
  adminStreamPreview: () =>
    j<{
      at?: number;
      age?: number;
      problem?: string;
      micProblem?: string;
      /** The picture is the plain camera: Admin draws the banner, logo and QR code on it. */
      raw?: boolean;
      sound?: { level: number; quietFor: number };
    }>('/api/admin/stream/preview'),
  adminStreamStart: () => j<StreamStatus>('/api/admin/stream/start', { method: 'POST' }),
  adminFinishImmediately: (drainId: string) => j<StreamStatus>('/api/admin/stream/stop-now', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ drainId, confirmed: true }),
  }),
  adminStreamStop: () => j<StreamStatus>('/api/admin/stream/stop', { method: 'POST' }),
  adminStreamTitle: (title: string, subtitle: string) =>
    j<StreamStatus & { warning?: string }>('/api/admin/stream/title', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, subtitle }),
    }),
  adminStreamLogoUpload: (file: File) => {
    const fd = new FormData();
    fd.append('logo', file);
    return j<{ ok: true }>('/api/admin/stream/logo', { method: 'POST', body: fd });
  },
  adminStreamLogoDelete: () => j<{ ok: true }>('/api/admin/stream/logo', { method: 'DELETE' }),
  adminYoutubeConnect: () =>
    j<{ url: string; redirect: string }>('/api/admin/youtube/connect', { method: 'POST' }),
  adminYoutubeFinish: (url: string) =>
    j<{ ok: true; channelTitle: string }>('/api/admin/youtube/finish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }),
  adminYoutubeDisconnect: () => j<{ ok: true }>('/api/admin/youtube/disconnect', { method: 'POST' }),
  adminWebsiteStream: () => j<WebsiteStreamStatus>('/api/admin/website-stream'),
  adminFacebookConnect: (token: string) =>
    j<{ connected: true; pageName: string } | { choose: { id: string; name: string }[] }>(
      '/api/admin/facebook/connect',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) },
    ),
  adminFacebookChoosePage: (pageId: string) =>
    j<{ connected: true; pageName: string }>('/api/admin/facebook/page', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId }),
    }),
  adminFacebookDisconnect: () => j<{ ok: true }>('/api/admin/facebook/disconnect', { method: 'POST' }),
  adminSlides: () => j<{ slides: UnifiedSlide[] }>('/api/admin/slides'),
  adminUpdateSlide: (
    id: string,
    patch: Partial<Pick<UnifiedSlide, 'enabled' | 'sortOrder' | 'duration'>>,
  ) =>
    j<{ ok: true }>(`/api/admin/slides/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  adminReorderSlides: (ids: string[]) =>
    j<{ ok: true }>('/api/admin/slides/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    }),
  adminUploadSlides: async (files: File[]) => {
    const fd = new FormData();
    for (const f of files) fd.append('files', f);
    const res = await fetch('/api/admin/slides/upload', {
      method: 'POST',
      credentials: 'include',
      body: fd,
    });
    if (!res.ok) throw new Error(`upload failed: ${res.status}`);
    return res.json() as Promise<{ uploaded: string[] }>;
  },
  adminDeleteLocalSlide: (name: string) =>
    j<{ ok: true }>(`/api/admin/slides/local/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
};
