import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import DispatcherEntrypoint, { applyAppResponseCachePolicy, handleWorkerRequest, selfhostRecordMismatch } from '../../dispatcher/src/index';
import { resolveAppPublicAccess, resolveRegistryScriptName } from '../../dispatcher/src/public-access';
import { isSameOriginCredentialedRequest } from '../../dispatcher/src/app-request-origin';
import { APP_DOWNLOAD_RECHECK_MS, APP_PRIVATE_ACCESS_RECHECK_MS } from '../../dispatcher/src/revocable-response';
import { APP_AGENT_TOOLS_PATH } from '../src/app-agent-tools';
import { DISPATCHER_SESSION_COOKIE } from '../src/worker-auth';
import {
  APP_PUBLIC_ACCESS_CLOCK_SKEW_MS, APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS,
  APP_PUBLIC_ACCESS_EARLY_REFRESH_MS, APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS,
  APP_PUBLIC_ACCESS_STREAM_RECHECK_MS, APP_SESSION_VALIDATION_TIMEOUT_MS,
} from '../src/app-public-access';
import { APP_PREVIEW_COOKIE, mintAppPreviewToken } from '../src/app-preview-token';
import { PLATFORM_CACHE_SIGNATURE_HEADER, PlatformEdgeCache } from '../src/platform-edge-cache';
import { SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET } from '../src/selfhost-placeholder-secrets.mjs';

function fixture(kvPublic: boolean, sqlPublic: boolean | null, scriptName = 'app-' + crypto.randomUUID(), slug = 'acme85') {
  const dispatchScriptName = scriptName + '--' + slug;
  const accessInfo = { org_id: 'org-1', org_slug: slug, is_public: kvPublic, app_instance_id: undefined as string | undefined };
  const input = { scriptName, dispatchScriptName, accessInfo };
  const getWorkerScript = vi.fn(async (_name: string): Promise<{ is_public: boolean; workspace_id?: string; app_instance_id?: string | null } | null> => sqlPublic === null ? null : { is_public: sqlPublic, workspace_id: 'workspace-1' });
  const isMember = vi.fn(async () => true);
  const getSsoConfig = vi.fn<() => Promise<{ enabled: boolean; require_sso: boolean } | null>>(async () => null);
  const getWorkspaceAccessContext = vi.fn(async () => ({ access: 'full' }));
  const appFetch = vi.fn(async (_req: Request) => new Response('app', {
    headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
  }));
  const recordEvent = vi.fn();
  const env = {
    CF_ACCOUNT_ID: 'selfhost',
    MAIN_APP_URL: 'https://main.example.test',
    TOKEN_SIGNING_SECRET: '  test-public-access-signing-secret  ',
    ORG: { idFromName: vi.fn((name: string) => name), get: () => ({
      confirmCustomDomainRoute: async () => ({ status: 'owned', org_slug: slug }),
      getWorkerScript, getInfo: async () => ({ archived: false }), isMember, getWorkspaceAccessContext, getSsoConfig,
    }) },
    USER: { idFromName: (id: string) => id, get: () => ({ getSessionInvalidatedAt: async () => null }) },
    SESSIONS: { get: vi.fn(async () => ({
      org_id: accessInfo.org_id, user_id: 'member', security_version: 1, created_at: Date.now(), expires_at: null,
      app_origin: 'https://' + dispatchScriptName + '.camelai.app',
    })), delete: vi.fn(async () => {}) },
    APP_KV: {
      get: vi.fn(async (key: string) => key === 'script:' + dispatchScriptName ? JSON.stringify(accessInfo) : null),
      put: vi.fn(async () => {}),
    },
    OBSERVABILITY_EVENTS: { writeDataPoint: recordEvent },
    SELFHOST_APP_RUNNER: { idFromName: (name: string) => name, get: () => ({ fetch: appFetch }) },
  };
  async function request(path = '/', headers?: HeadersInit, method = 'GET') {
    const ctx = createExecutionContext();
    const response = await handleWorkerRequest(
      new Request('https://' + dispatchScriptName + '.camelai.app' + path, { headers, method }),
      env as never, ctx, input.scriptName, dispatchScriptName,
    );
    await waitOnExecutionContext(ctx);
    return response;
  }
  async function visibilityCache() {
    const edge = await PlatformEdgeCache.open(env.TOKEN_SIGNING_SECRET);
    if (!edge) throw new Error('Expected a visibility cache for this fixture');
    const url = await edge.url('visibility', JSON.stringify([accessInfo.org_id, dispatchScriptName]));
    return { edge, url };
  }
  return { input, visibilityCache, env, getWorkerScript, appFetch, request, recordEvent, isMember, getWorkspaceAccessContext, getSsoConfig };
}

describe('dispatcher public visibility', () => {
  it('admits a private-app member using the production OrgDO RPCs', async () => {
    const app = fixture(false, false);
    const response = await app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('app');
  });

  it('redirects anonymous requests when KV still says public after revocation', async () => {
    const app = fixture(true, false);
    const response = await app.request();
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('Location')!).pathname).toBe('/auth/worker');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(app.appFetch).not.toHaveBeenCalled();
    expect(app.recordEvent.mock.calls[0][0].blobs.slice(0, 5)).toEqual([
      'app_public_access_check', 'info', 'dispatcher', 'confirm', 'kv_stale_public',
    ]);
    expect((await app.request()).status).toBe(302);
    expect(app.getWorkerScript).toHaveBeenCalledExactlyOnceWith(app.input.scriptName);
    expect(app.recordEvent).toHaveBeenCalledOnce();
  });

  it('dispatches public apps and refreshes a signed confirmation at its exact TTL', async () => {
    const app = fixture(true, true);
    const response = await app.request();
    expect(await response.text()).toBe('app');
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable');
    expect((await app.request()).status).toBe(200);
    expect(app.getWorkerScript).toHaveBeenCalledExactlyOnceWith(app.input.scriptName);
    expect(app.env.ORG.idFromName).toHaveBeenCalledExactlyOnceWith(app.input.accessInfo.org_id);
    expect(app.recordEvent).not.toHaveBeenCalled();

    const { url } = await app.visibilityCache();
    const cached = await caches.default.match(url);
    const { checkedAt } = await cached!.json() as { checkedAt: number };
    app.getWorkerScript.mockResolvedValue({ is_public: false });
    const confirmAt = (age: number) => resolveAppPublicAccess(app.env as never, undefined, app.input, {
      now: () => checkedAt + age,
    });
    await expect(confirmAt(APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS - 1)).resolves.toBe('public');
    await expect(confirmAt(APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS)).resolves.toBe('private');
    expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
  });

  it('dispatches when KV still says private after a public grant', async () => {
    const app = fixture(false, true);
    expect((await app.request()).status).toBe(200);
    expect(app.appFetch).toHaveBeenCalledOnce();
    expect(app.recordEvent.mock.calls[0][0].blobs[4]).toBe('kv_stale_private');
  });

  it('requires authentication when the SQL row has been deleted', async () => {
    const app = fixture(true, null);
    expect((await app.request()).status).toBe(302);
    expect(app.appFetch).not.toHaveBeenCalled();
  });

  it('returns an uncacheable 503 without redirecting or caching a failed check', async () => {
    const app = fixture(true, true);
    app.getWorkerScript.mockRejectedValueOnce(new TypeError('RPC unavailable'));
    const response = await app.request();
    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(response.headers.has('Location')).toBe(false);
    expect(app.appFetch).not.toHaveBeenCalled();
    expect(app.getWorkerScript).toHaveBeenCalledOnce();
    const event = app.recordEvent.mock.calls[0][0];
    expect(event.blobs[1]).toBe('warn');
    expect(event.blobs[4]).toBe('unavailable');
    expect(event.blobs[15]).toBe('TypeError');
    const { url } = await app.visibilityCache();
    expect(await caches.default.match(url)).toBeUndefined();
    expect((await app.request()).status).toBe(200);
  });

  it('requires an authoritative row even for a valid preview cookie', async () => {
    const app = fixture(false, false);
    app.getWorkerScript.mockRejectedValueOnce(new Error('unavailable'));
    const { token } = await mintAppPreviewToken(app.env.TOKEN_SIGNING_SECRET, {
      app: app.input.dispatchScriptName, org: app.input.accessInfo.org_id, ws: 'workspace-1', inst: '',
    });
    const response = await app.request('/', { Cookie: APP_PREVIEW_COOKIE + '=' + token });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('5');
    expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
    expect(app.appFetch).not.toHaveBeenCalled();
    expect(app.recordEvent.mock.calls[0][0].blobs.slice(3, 5)).toEqual(['preview', 'unavailable']);
  });

  it.each([true, false])('retries a retryable error only once (recovery=%s)', async (recovers) => {
    const app = fixture(true, true);
    const error = Object.assign(new Error('transient RPC failure'), { retryable: true });
    app.getWorkerScript.mockRejectedValueOnce(error);
    if (!recovers) app.getWorkerScript.mockRejectedValueOnce(error);
    expect((await app.request()).status).toBe(recovers ? 200 : 503);
    expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
    expect(app.appFetch).toHaveBeenCalledTimes(recovers ? 1 : 0);
  });

  it.each(['unsigned', 'bad signature', 'padded after signing'])(
    'consults OrgDO for an untrusted public confirmation (%s)', async (reason) => {
      const app = fixture(true, false);
      const { edge, url } = await app.visibilityCache();
      const now = Date.now();
      const entry = {
        v: 1, app: app.input.dispatchScriptName, org: app.input.accessInfo.org_id, instance: '', public: true, checkedAt: now,
      };
      const headers = new Headers({ 'Cache-Control': 'max-age=60' });
      if (reason === 'bad signature') headers.set(PLATFORM_CACHE_SIGNATURE_HEADER, 'A'.repeat(43));
      let body = JSON.stringify(entry);
      if (reason === 'padded after signing') {
        await edge.putSigned(url, body, { 'Cache-Control': 'max-age=60' });
        const signed = await edge.cache.match(url);
        headers.set(PLATFORM_CACHE_SIGNATURE_HEADER, signed!.headers.get(PLATFORM_CACHE_SIGNATURE_HEADER)!);
        body = JSON.stringify({ ...entry, pad: 'x'.repeat(4096) });
      }
      await edge.cache.put(url, new Response(body, { headers }));
      await expect(edge.matchSigned(url)).resolves.toEqual({
        status: 'rejected', reason: reason === 'unsigned' ? 'unsigned' : 'bad_signature',
      });
      await expect(resolveAppPublicAccess(app.env as never, undefined, app.input, { now: () => now })).resolves.toBe('private');
      expect(app.getWorkerScript).toHaveBeenCalledExactlyOnceWith(app.input.scriptName);
    },
  );

  it.each(['another app', 'another org', 'another instance', 'expired', 'future'])(
    'consults OrgDO for a signed public confirmation with %s', async (reason) => {
      const app = fixture(true, false);
      const { edge, url } = await app.visibilityCache();
      const now = Date.now();
      const entry = {
        v: 1, app: app.input.dispatchScriptName, org: app.input.accessInfo.org_id, instance: '', public: true, checkedAt: now,
      };
      if (reason === 'another app') entry.app += '-another';
      if (reason === 'another org') entry.org = 'org-2';
      if (reason === 'another instance') entry.instance = 'previous-instance';
      if (reason === 'expired') entry.checkedAt -= APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS + 1;
      if (reason === 'future') entry.checkedAt += APP_PUBLIC_ACCESS_CLOCK_SKEW_MS + 1;
      const body = JSON.stringify(entry);
      await edge.putSigned(url, body, { 'Cache-Control': 'max-age=60' });
      await expect(edge.matchSigned(url)).resolves.toEqual({ status: 'hit', text: body });

      await expect(resolveAppPublicAccess(app.env as never, undefined, app.input, { now: () => now })).resolves.toBe('private');
      expect(app.getWorkerScript).toHaveBeenCalledExactlyOnceWith(app.input.scriptName);
    },
  );

  it('checks the name before consulting the cache or OrgDO', async () => {
    const app = fixture(true, true);
    await app.request();
    app.getWorkerScript.mockClear();
    app.input.accessInfo.org_slug = 'different';
    expect((await app.request()).status).toBe(302);
    expect(app.getWorkerScript).not.toHaveBeenCalled();
    expect(app.appFetch).toHaveBeenCalledOnce();
    expect(app.recordEvent.mock.calls[0][0].blobs[4]).toBe('name_mismatch');
  });

  it.each([' ', 'short-secret', SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET])('asks OrgDO directly with an unusable signing secret (%j) and reports a missing binding', async secret => {
    const app = fixture(true, true);
    await app.request();
    app.getWorkerScript.mockResolvedValue({ is_public: false });
    app.env.TOKEN_SIGNING_SECRET = secret;
    expect((await app.request()).status).toBe(302);
    expect((await app.request()).status).toBe(302);
    expect(app.getWorkerScript).toHaveBeenCalledTimes(3);
    await expect(resolveAppPublicAccess({}, undefined, app.input)).resolves.toBe('unavailable');
  });

  it.each([true, false])('re-reads a late public reply and rejects a second late answer (late=%s)', async twiceLate => {
    const app = fixture(true, true);
    let clock = Date.now();
    const late = async () => {
      clock += APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS;
      return { is_public: true };
    };
    app.getWorkerScript.mockImplementationOnce(late);
    app.getWorkerScript.mockImplementationOnce(twiceLate ? late : async () => ({ is_public: false }));
    await expect(resolveAppPublicAccess(app.env as never, undefined, app.input, { now: () => clock }))
      .resolves.toBe(twiceLate ? 'unavailable' : 'private');
    expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
    if (twiceLate) {
      const { url } = await app.visibilityCache();
      expect(await caches.default.match(url)).toBeUndefined();
    }
  });

  it.each([false, true])('rejects a different registry instance even with a signed grant (warm=%s)', async warm => {
    const app = fixture(true, true);
    app.getWorkerScript.mockResolvedValue({ is_public: true, app_instance_id: 'X' });
    if (warm) {
      app.input.accessInfo.app_instance_id = 'X';
      expect(await (await app.request()).text()).toBe('app');
    }
    app.input.accessInfo.app_instance_id = 'Y';
    expect((await app.request()).status).toBe(302);
    expect(app.getWorkerScript).toHaveBeenCalledTimes(warm ? 2 : 1);
    expect(app.recordEvent.mock.calls.at(-1)?.[0].blobs.slice(1, 5)).toEqual(['warn', 'dispatcher', 'confirm', 'instance_mismatch']);
  });

  it.each([null, undefined])('admits a legacy registry with SQL instance %s', async instance => {
    const app = fixture(true, true);
    app.getWorkerScript.mockResolvedValue({ is_public: true, app_instance_id: instance });
    expect(await (await app.request()).text()).toBe('app');
  });

  it('looks up the full app name before the exact org suffix', async () => {
    const app = fixture(true, true, 'sales--q4', 'acme-85b');
    app.input.scriptName = 'sales';
    expect(await (await app.request()).text()).toBe('app');
    expect(app.getWorkerScript).toHaveBeenCalledExactlyOnceWith('sales--q4');
  });

  it('serves a legacy public "--" app whose record has no org_slug and a NULL instance', async () => {
    const app = fixture(true, true, 'sales--q4', 'acme-85b');
    // The hostname parse splits at the first "--"; the record predates org_slug.
    app.input.scriptName = 'sales';
    delete (app.input.accessInfo as { org_slug?: string }).org_slug;
    app.getWorkerScript.mockResolvedValue({ is_public: true, app_instance_id: null });
    const { edge, url } = await app.visibilityCache();
    await edge.cache.delete(url);

    const response = await app.request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('app');
    expect(app.getWorkerScript).toHaveBeenCalledExactlyOnceWith('sales--q4');
  });

  it('resolves the OrgDO name from the exact registry key', () => {
    const key = 'sales--q4--acme-85b';
    expect(resolveRegistryScriptName(key, { script_name: 'sales--q4' })).toBe('sales--q4');
    expect(resolveRegistryScriptName(key, { org_slug: 'acme-85b' })).toBe('sales--q4');
    expect(resolveRegistryScriptName(key, {})).toBe('sales--q4');
    expect(resolveRegistryScriptName(key, { script_name: 'sales' })).toBe('sales');
    expect(resolveRegistryScriptName(key, { script_name: 'other' })).toBeNull();
    expect(resolveRegistryScriptName(key, { org_slug: 'other' })).toBeNull();
    expect(resolveRegistryScriptName('no-separator', {})).toBeNull();
  });

  it('coalesces 32 cold reads and discards the completed attempt', async () => {
    const app = fixture(false, true);
    const confirm = () => resolveAppPublicAccess(app.env as never, undefined, app.input, { cache: null });
    const results = await Promise.all(Array.from({ length: 32 }, confirm));
    expect(results).toEqual(Array(32).fill('public'));
    expect(app.getWorkerScript).toHaveBeenCalledOnce();
    app.getWorkerScript.mockResolvedValue({ is_public: false });
    await expect(confirm()).resolves.toBe('private');
    expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('gives a timed-out joiner one fresh read with a full timeout (recovers=%s)', async recovers => {
    vi.useFakeTimers();
    try {
      const app = fixture(true, true);
      const hang = () => new Promise<never>(() => {});
      app.getWorkerScript.mockImplementationOnce(hang);
      const retry = Promise.withResolvers<{ is_public: boolean }>();
      app.getWorkerScript.mockReturnValueOnce(retry.promise);
      const confirm = () => resolveAppPublicAccess(app.env as never, undefined, app.input, { cache: null });
      const first = confirm();
      await vi.advanceTimersByTimeAsync(APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS / 2);
      const joiner = confirm();
      await vi.advanceTimersByTimeAsync(APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS / 2);
      await expect(first).resolves.toBe('unavailable');
      expect(app.getWorkerScript).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS / 2);
      expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS - 1);
      if (recovers) retry.resolve({ is_public: true });
      await vi.advanceTimersByTimeAsync(1);
      await expect(joiner).resolves.toBe(recovers ? 'public' : 'unavailable');
      expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])('replaces a stranded read after its deadline (swept by another insert=%s)', async sweep => {
    const app = fixture(true, true);
    const stranded = Promise.withResolvers<{ is_public: boolean }>();
    app.getWorkerScript.mockReturnValueOnce(stranded.promise);
    let clock = 0;
    const options = { cache: null, now: () => clock };
    const confirm = () => resolveAppPublicAccess(app.env as never, undefined, app.input, options);
    const owner = confirm();
    try {
      await vi.waitFor(() => expect(app.getWorkerScript).toHaveBeenCalledOnce());
      clock = APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS + 1;
      if (sweep) {
        const other = fixture(false, false);
        await resolveAppPublicAccess(other.env as never, undefined, other.input, options);
        // The lookup itself now sees a pre-deadline clock. Only the sweep
        // could have removed the original entry.
        clock = 0;
      }
      const next = confirm();
      await vi.waitFor(() => expect(app.getWorkerScript).toHaveBeenCalledTimes(2));
      await expect(next).resolves.toBe('public');
    } finally {
      stranded.resolve({ is_public: false });
      await owner;
    }
  });

  it('serves a valid confirmation while refreshing it in the background', async () => {
    const app = fixture(true, true);
    let clock = Date.now();
    const options = { now: () => clock, random: () => 0 };
    await resolveAppPublicAccess(app.env as never, undefined, app.input, options);
    clock += APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS - APP_PUBLIC_ACCESS_EARLY_REFRESH_MS;
    const refresh = Promise.withResolvers<{ is_public: boolean }>();
    app.getWorkerScript.mockReturnValueOnce(refresh.promise);
    const ctx = createExecutionContext();
    await expect(resolveAppPublicAccess(app.env as never, ctx, app.input, options)).resolves.toBe('public');
    expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
    refresh.resolve({ is_public: false });
    await waitOnExecutionContext(ctx);
    await expect(resolveAppPublicAccess(app.env as never, undefined, app.input, options)).resolves.toBe('private');
    expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
  });

  it('finishes invalid session handling even when its parallel viewer read hangs', async () => {
    const app = fixture(false, false);
    app.isMember.mockResolvedValue(false);
    app.getWorkerScript.mockImplementationOnce(() => new Promise(() => {}));
    const response = await app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member', Accept: 'application/json' });
    expect(response.status).toBe(401);
    expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
    expect(app.appFetch).not.toHaveBeenCalled();
  });

  it('serves a public app after the session validation deadline', async () => {
    vi.useFakeTimers();
    try {
      const app = fixture(true, true);
      app.env.USER.get = () => ({ getSessionInvalidatedAt: () => new Promise(() => {}) });
      const response = app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member' });
      await vi.advanceTimersByTimeAsync(APP_SESSION_VALIDATION_TIMEOUT_MS);
      expect(await (await response).text()).toBe('app');
      expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('checks visibility after a session store error (public=%s)', async isPublic => {
    const app = fixture(true, isPublic);
    app.env.SESSIONS.get.mockRejectedValueOnce(new Error('session store unavailable'));
    const response = await app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member' });
    expect(app.getWorkerScript).toHaveBeenCalledOnce();
    if (isPublic) {
      expect(await response.text()).toBe('app');
    } else {
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('5');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(app.appFetch).not.toHaveBeenCalled();
    }
  });

  it('rechecks a slow app response before sending its first byte', async () => {
    const app = fixture(true, true);
    app.env.TOKEN_SIGNING_SECRET = '';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      app.appFetch.mockImplementationOnce(async () => {
        app.getWorkerScript.mockResolvedValue({ is_public: false });
        vi.setSystemTime(Date.now() + APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS * 2);
        return new Response('late app response');
      });
      expect((await app.request()).status).toBe(302);
      expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it.each(['member', 'preview', 'public', 'session error'])('rechecks admitted SSE streams (%s)', async admission => {
    const app = fixture(true, true);
    let cookie = '';
    if (admission === 'session error') app.env.SESSIONS.get.mockRejectedValueOnce(new Error('unavailable'));
    if (admission === 'member' || admission === 'session error') cookie = DISPATCHER_SESSION_COOKIE + '=member';
    if (admission === 'preview') {
      const { token } = await mintAppPreviewToken(app.env.TOKEN_SIGNING_SECRET, {
        app: app.input.dispatchScriptName, org: app.input.accessInfo.org_id, ws: 'workspace-1', inst: '',
      });
      cookie = APP_PREVIEW_COOKIE + '=' + token;
    }
    app.appFetch.mockResolvedValue(new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const response = await app.request('/', { Cookie: cookie });
      expect(response.status).toBe(200);
      expect(app.getWorkerScript).toHaveBeenCalledOnce();
      app.getWorkerScript.mockResolvedValue({ is_public: false, workspace_id: admission === 'preview' ? 'reassigned' : 'workspace-1' });
      app.getWorkspaceAccessContext.mockResolvedValue({ access: 'none' });
      const { url } = await app.visibilityCache();
      await caches.default.delete(url);
      const ended = expect(response.body!.getReader().read()).rejects.toThrow();
      const privateLease = admission === 'member' || admission === 'preview';
      await vi.advanceTimersByTimeAsync(privateLease ? APP_PRIVATE_ACCESS_RECHECK_MS : APP_PUBLIC_ACCESS_STREAM_RECHECK_MS);
      await ended;
      expect(app.getWorkerScript).toHaveBeenCalledTimes(2);
      if (privateLease) expect(app.recordEvent.mock.calls.map(([event]) => event.blobs.slice(3, 5))).toEqual([['lease', 'revoked']]);
    } finally { vi.useRealTimers(); }
  });

  it.each([200, 206])('aborts a public download when the app turns private (status=%i)', async status => {
    const app = fixture(true, true);
    app.env.TOKEN_SIGNING_SECRET = ''; // Exercise each OrgDO decision directly.
    // Streamed without a declared length; a declared length bounds the body instead.
    const headers = new Headers({ 'Content-Type': 'application/octet-stream' });
    if (status === 206) headers.set('Content-Range', 'bytes 0-31/64');
    const cancel = vi.fn();
    app.appFetch.mockResolvedValue(new Response(new ReadableStream({ cancel }), { headers, status }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const response = await app.request();
      expect(response.status).toBe(status);
      expect(response.headers.get('Content-Length')).toBeNull();
      const aborted = expect(response.body!.getReader().read()).rejects.toThrow();
      app.getWorkerScript.mockResolvedValue({ is_public: false });
      await vi.advanceTimersByTimeAsync(APP_DOWNLOAD_RECHECK_MS);
      await aborted;
      expect(cancel).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each(['member', 'preview'])('ends the admitted %s WebSocket when its authorization ends', async admission => {
    const app = fixture(false, false);
    const pair = new WebSocketPair();
    pair[1].accept();
    app.appFetch.mockResolvedValue(new Response(null, { status: 101, webSocket: pair[0] }));
    vi.useFakeTimers();
    try {
      let cookie = DISPATCHER_SESSION_COOKIE + '=member';
      if (admission === 'preview') {
        // The workspace-scoped agent credential has its own admission and expiry.
        app.getSsoConfig.mockResolvedValue({ enabled: true, require_sso: true });
        const { token } = await mintAppPreviewToken(app.env.TOKEN_SIGNING_SECRET, {
          app: app.input.dispatchScriptName, org: app.input.accessInfo.org_id, ws: 'workspace-1', inst: '',
        }, { ttlMs: 1_000 });
        cookie = APP_PREVIEW_COOKIE + '=' + token;
      }
      const response = await app.request('/', {
        Cookie: cookie, Upgrade: 'websocket', Origin: 'https://' + app.input.dispatchScriptName + '.camelai.app',
      });
      expect(response.status).toBe(101);
      response.webSocket!.accept();
      const closed = new Promise<CloseEvent>(resolve => response.webSocket!.addEventListener('close', resolve));
      app.isMember.mockResolvedValue(false);
      await vi.advanceTimersByTimeAsync(admission === 'preview' ? 1_000 : APP_PRIVATE_ACCESS_RECHECK_MS);
      expect(await closed).toMatchObject(admission === 'preview'
        ? { code: 1012, reason: 'Reconnect to continue' } : { code: 1008, reason: 'Access to this app ended' });
      if (admission === 'member') expect(app.env.SESSIONS.get).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('ends an ordinary private-app WebSocket when its organization starts requiring SSO', async () => {
    const app = fixture(false, false);
    const pair = new WebSocketPair();
    pair[1].accept();
    app.appFetch.mockResolvedValue(new Response(null, { status: 101, webSocket: pair[0] }));
    vi.useFakeTimers();
    try {
      const response = await app.request('/', {
        Cookie: DISPATCHER_SESSION_COOKIE + '=member',
        Upgrade: 'websocket', Origin: 'https://' + app.input.dispatchScriptName + '.camelai.app',
      });
      expect(response.status).toBe(101);
      response.webSocket!.accept();
      const closed = new Promise<CloseEvent>(resolve => response.webSocket!.addEventListener('close', resolve));
      app.getSsoConfig.mockResolvedValue({ enabled: true, require_sso: true });
      await vi.advanceTimersByTimeAsync(APP_PRIVATE_ACCESS_RECHECK_MS);
      expect(await closed).toMatchObject({ code: 1008, reason: 'Access to this app ended' });
      const cookie = DISPATCHER_SESSION_COOKIE + '=member';
      expect((await app.request('/', { Cookie: cookie, Accept: 'application/json' })).status).toBe(401);
      const navigation = await app.request('/', { Cookie: cookie, Accept: 'text/html' });
      expect(navigation.status).toBe(302);
      expect(new URL(navigation.headers.get('Location')!).pathname).toBe('/auth/worker');
      expect(app.appFetch).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each(['user', 'org'])('ends a session whose %s is banned, even while it is a workspace member', async scope => {
    const app = fixture(false, false);
    const get = app.env.APP_KV.get.getMockImplementation()!;
    const banKey = scope === 'user' ? 'ban:user:id:member' : 'ban:org:id:' + app.input.accessInfo.org_id;
    app.env.APP_KV.get.mockImplementation(async key => key === banKey
      ? JSON.stringify({ scope, target_id: scope === 'user' ? 'member' : app.input.accessInfo.org_id, status: 'active' }) : get(key));
    const navigation = await app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member', Accept: 'text/html' });
    expect(navigation.status).toBe(302);
    expect(new URL(navigation.headers.get('Location')!).pathname).toBe('/auth/worker');
    expect(app.env.SESSIONS.delete).toHaveBeenCalledWith('worker_session:member');
    const background = await app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member', Accept: 'application/json' });
    expect(background.status).toBe(401);
    expect(app.appFetch).not.toHaveBeenCalled();
  });

  it.each(['member', 'denied navigation', 'denied fetch', 'replaced', 'public'])(
    'applies workspace admission to a valid session (%s)', async kind => {
      const app = fixture(false, kind === 'public');
      if (kind === 'replaced') app.input.accessInfo.app_instance_id = 'old-instance';
      // Visibility can change between the member denial and the anonymous check.
      if (kind === 'public') app.getWorkerScript.mockResolvedValueOnce({ is_public: false, workspace_id: 'workspace-1' });
      if (kind.startsWith('denied') || kind === 'public') app.getWorkspaceAccessContext.mockResolvedValue({ access: 'none' });
      const response = await app.request('/', {
        Cookie: DISPATCHER_SESSION_COOKIE + '=member', Accept: kind === 'denied fetch' ? 'application/json' : 'text/html',
      });
      if (kind === 'public' || kind === 'member') {
        expect(await response.text()).toBe('app');
        // Served anonymously, so no member denial is recorded.
        if (kind === 'public') expect(app.recordEvent.mock.calls.filter(([event]) => event.blobs[0] === 'app_private_access_check')).toEqual([]);
      } else {
        expect(response.status).toBe(kind === 'replaced' ? 503 : 403);
        expect(response.headers.has('Location')).toBe(false);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        if (kind === 'replaced') expect(response.headers.get('Retry-After')).toBe('5');
        else if (kind === 'denied fetch') expect(await response.json()).toEqual({ error: 'No access to this app' });
        else expect(await response.text()).toContain('This app is private');
        expect(app.appFetch).not.toHaveBeenCalled();
        expect(app.recordEvent.mock.calls[0][0].blobs.slice(3, 5)).toEqual(['member',
          kind === 'replaced' ? 'instance_changed' : 'no_workspace_access']);
      }
    },
  );

  it.each([
    ['POST', false, 'cross-site', false, 403], ['GET', true, 'cross-site', false, 403],
    ['POST', false, 'same-origin', false, 200], ['GET', true, 'same-origin', false, 200],
    ['POST', false, 'cross-site', true, 200], ['GET', false, '', false, 200],
  ] as const)('checks the origin before reading a cookie (%s, upgrade=%s, site=%s, public=%s)', async (method, upgrade, site, isPublic, status) => {
    const app = fixture(isPublic, isPublic);
    const headers = new Headers({ Cookie: DISPATCHER_SESSION_COOKIE + '=member' });
    if (upgrade) headers.set('Upgrade', 'WebSocket');
    if (site) {
      headers.set('Sec-Fetch-Site', site);
      headers.set('Origin', site === 'cross-site' ? 'https://other.example' : 'https://' + app.input.dispatchScriptName + '.camelai.app');
    }
    const response = await app.request('/', headers, method);
    expect(response.status).toBe(status);
    expect(app.env.SESSIONS.get).toHaveBeenCalledTimes(site === 'cross-site' ? 0 : 1);
    if (status === 403) {
      expect(await response.json()).toEqual({ error: 'Invalid request origin' });
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(app.appFetch).not.toHaveBeenCalled();
    } else {
      expect(await response.text()).toBe('app');
      expect(app.appFetch.mock.calls[0][0].headers.has('Cookie')).toBe(false);
    }
  });

  it('skips the legacy session cookie during admission', async () => {
    const app = fixture(false, false);
    expect((await app.request('/', { Cookie: 'chiridion_run_session=member' })).status).toBe(302);
    expect(app.env.SESSIONS.get).not.toHaveBeenCalled();
  });

  it.each([
    [{}, false], [{ 'Sec-Fetch-Site': 'none' }, false], [{ 'Sec-Fetch-Site': 'same-origin' }, true],
    [{ Origin: 'null' }, false], [{ Referer: 'bad url' }, false], [{ Referer: 'https://app.test/page' }, true],
    [{ Origin: 'https://sibling.test', Referer: 'https://app.test/page' }, false],
    [{ Origin: 'https://app.test', 'Sec-Fetch-Site': 'same-site' }, false],
    // A no-referrer page's own form post: opaque Origin, browser-confirmed same origin.
    [{ Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }, true],
    [{ Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }, false],
  ] as const)('validates unsafe request origin metadata %j', (headers, expected) => {
    expect(isSameOriginCredentialedRequest(new Request('https://app.test/', { method: 'POST', headers: headers as HeadersInit }))).toBe(expected);
  });

  it.each([
    ['http://app.test/', { Origin: 'https://app.test', 'X-Forwarded-Proto': 'https' }, true],
    ['http://app.test:443/', { Origin: 'https://app.test', 'X-Forwarded-Proto': 'https' }, true],
    ['http://app.test:443/', { Origin: 'https://app.test:443', 'X-Forwarded-Proto': 'https' }, true],
    ['http://app.test/', { Origin: 'https://app.test', 'CF-Visitor': '{"scheme":"https"}' }, true],
    ['http://app.test:8443/', { Origin: 'https://app.test:8443', 'X-Forwarded-Proto': 'https' }, true],
    ['http://app.test/', { Origin: 'https://app.test' }, false],
    ['http://app.test/', { Origin: 'https://app.test', 'CF-Visitor': '{"scheme":"http"}' }, false],
    ['http://app.test/', { Origin: 'https://app.test', 'CF-Visitor': 'not json' }, false],
    ['http://app.test/', { Origin: 'https://other.test', 'X-Forwarded-Proto': 'https' }, false],
    ['http://app.test:8443/', { Origin: 'https://app.test', 'X-Forwarded-Proto': 'https' }, false],
  ] as const)('accepts the external HTTPS origin behind a TLS-terminating ingress (%s, %j)', (url, headers, expected) => {
    // Self-host: the ingress forwards plain HTTP and states the external scheme.
    expect(isSameOriginCredentialedRequest(new Request(url, { method: 'POST', headers: headers as HeadersInit }))).toBe(expected);
  });

  it.each(['member', 'public'])('tells the self-host runner which workspace and instance it may run (%s)', async admission => {
    const app = fixture(admission === 'public', admission === 'public');
    const headers = new Headers({
      // A client cannot choose the expectation itself.
      'x-camelai-selfhost-expected-workspace': 'workspace-evil',
      'x-camelai-selfhost-expected-instance': 'instance-evil',
    });
    if (admission === 'member') headers.set('Cookie', DISPATCHER_SESSION_COOKIE + '=member');
    expect((await app.request('/', headers)).status).toBe(200);
    const forwarded = app.appFetch.mock.calls[0][0].headers;
    if (admission === 'member') {
      expect(forwarded.get('x-camelai-selfhost-expected-workspace')).toBe('workspace-1');
      expect(forwarded.get('x-camelai-selfhost-expected-instance')).toBe('');
    } else {
      expect(forwarded.has('x-camelai-selfhost-expected-workspace')).toBe(false);
      expect(forwarded.has('x-camelai-selfhost-expected-instance')).toBe(false);
    }
  });

  it('refuses a self-host record that is not the app the dispatcher authorized', () => {
    const record = { workspaceId: 'workspace-1' } as never;
    const expect_ = (headers: Record<string, string>) => selfhostRecordMismatch(record, new Headers(headers));
    expect(expect_({})).toBe(false);
    expect(expect_({ 'x-camelai-selfhost-expected-workspace': 'workspace-1' })).toBe(false);
    expect(expect_({ 'x-camelai-selfhost-expected-workspace': 'workspace-2' })).toBe(true);
    const withInstance = { workspaceId: 'workspace-1', appInstanceId: 'instance-1' } as never;
    const headers = new Headers({ 'x-camelai-selfhost-expected-workspace': 'workspace-1', 'x-camelai-selfhost-expected-instance': 'instance-2' });
    expect(selfhostRecordMismatch(withInstance, headers)).toBe(true);
    headers.set('x-camelai-selfhost-expected-instance', 'instance-1');
    expect(selfhostRecordMismatch(withInstance, headers)).toBe(false);
  });

  it('admits a session only on the app origin that created it', async () => {
    const app = fixture(false, false);
    app.env.SESSIONS.get.mockResolvedValue({
      org_id: 'org-1', user_id: 'member', security_version: 1, created_at: Date.now(), expires_at: null,
      app_origin: 'https://other--acme85.camelai.app',
    } as never);
    const navigation = await app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member', Accept: 'text/html' });
    expect(navigation.status).toBe(302);
    expect(new URL(navigation.headers.get('Location')!).pathname).toBe('/auth/worker');
    expect(app.getWorkspaceAccessContext).not.toHaveBeenCalled();
    expect(app.appFetch).not.toHaveBeenCalled();
  });

  it('ends a member download when the session itself expires, before the next recheck', async () => {
    const app = fixture(false, false);
    const cancel = vi.fn();
    app.env.SESSIONS.get.mockResolvedValue({
      org_id: 'org-1', user_id: 'member', security_version: 1, created_at: Date.now(), expires_at: Date.now() + 1_000,
      app_origin: 'https://' + app.input.dispatchScriptName + '.camelai.app',
    } as never);
    app.appFetch.mockResolvedValue(new Response(new ReadableStream({ cancel }), { headers: { 'Content-Length': '10' } }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const response = await app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member', Accept: 'application/json' });
      expect(response.headers.get('Content-Length')).toBe('10');
      const ended = expect(response.body!.getReader().read()).rejects.toThrow('Access to this app ended');
      await vi.advanceTimersByTimeAsync(1_000);
      await ended;
      expect(cancel).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('withholds a preview response whose token expired while the app answered', async () => {
    const app = fixture(false, false);
    const { token } = await mintAppPreviewToken(app.env.TOKEN_SIGNING_SECRET, {
      app: app.input.dispatchScriptName, org: app.input.accessInfo.org_id, ws: 'workspace-1', inst: '',
    }, { ttlMs: 1_000 });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      app.appFetch.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 2_000);
        return new Response('private data');
      });
      const response = await app.request('/', { Cookie: APP_PREVIEW_COOKIE + '=' + token, Accept: 'application/json' });
      expect(response.status).toBe(403);
    } finally { vi.useRealTimers(); }
  });

  it('rechecks a slow private response before releasing its headers', async () => {
    const app = fixture(false, false);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const cancel = vi.fn();
      app.appFetch.mockImplementationOnce(async () => {
        app.getWorkspaceAccessContext.mockResolvedValue({ access: 'none' });
        vi.setSystemTime(Date.now() + APP_PRIVATE_ACCESS_RECHECK_MS);
        return new Response(new ReadableStream({ cancel }), { headers: { 'Content-Length': '10' } });
      });
      const response = await app.request('/', { Cookie: DISPATCHER_SESSION_COOKIE + '=member', Accept: 'application/json' });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'No access to this app' });
      expect(cancel).toHaveBeenCalledOnce();
      expect(app.getWorkspaceAccessContext).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('preserves the token check on the reserved agent tools path', async () => {
    const app = fixture(true, false);
    expect((await app.request(APP_AGENT_TOOLS_PATH)).status).toBe(401);
    expect(app.getWorkerScript).not.toHaveBeenCalled();
    expect(app.appFetch).not.toHaveBeenCalled();
  });

  it('enforces revocation on a custom domain while the registry still says public', async () => {
    const app = fixture(true, false);
    app.env.APP_KV.get.mockImplementation(async key => {
      if (key === 'custom_domain_host:orders.example.test') return JSON.stringify({
        org_id: app.input.accessInfo.org_id, script_name: app.input.scriptName, org_slug: app.input.accessInfo.org_slug,
      });
      return key === 'script:' + app.input.dispatchScriptName ? JSON.stringify(app.input.accessInfo) : null;
    });
    const ctx = createExecutionContext();
    const dispatcher = new DispatcherEntrypoint(ctx, app.env as never);
    const response = await dispatcher.fetch(new Request('https://orders.example.test/'));
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('Location')!).pathname).toBe('/auth/worker');
    expect(app.getWorkerScript).toHaveBeenCalledExactlyOnceWith(app.input.scriptName);
    expect(app.appFetch).not.toHaveBeenCalled();
  });
});

describe('dispatcher app response cache policy', () => {
  it.each([
    ['public, max-age=600, s-maxage=3600', 'private, max-age=600'],
    [null, 'private'],
    ['NO-STORE, Public, Proxy-Revalidate', 'NO-STORE'],
    ['private="Set-Cookie", max-age=60', 'private, max-age=60'],
    ['no-cache="Set-Cookie, X-Foo", public', 'private, no-cache="Set-Cookie, X-Foo"'],
  ])('rewrites %j as %j', (before, after) => {
    const headers = new Headers();
    if (before) headers.set('Cache-Control', before);
    const result = applyAppResponseCachePolicy(new Response(null, { headers }));
    expect(result.headers.get('Cache-Control')).toBe(after);
  });

  it('removes all shared-cache overrides and preserves the status, body and other headers', async () => {
    const overrides = [
      'CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control', 'Vercel-CDN-Cache-Control', 'Netlify-CDN-Cache-Control',
      'Custom-CDN-Cache-Control', 'Surrogate-Control', 'Edge-Control', 'Akamai-Cache-Control', 'X-Accel-Expires',
    ];
    const response = new Response('app', { status: 201, statusText: 'Created', headers: {
      'Cache-Control': 'private', 'X-App': 'ok', ...Object.fromEntries(overrides.map(name => [name, 'public'])),
    } });
    const result = applyAppResponseCachePolicy(response);
    expect(result.status).toBe(201);
    expect(result.statusText).toBe('Created');
    expect(result.headers.get('Cache-Control')).toBe('private');
    expect(result.headers.get('X-App')).toBe('ok');
    for (const name of overrides) {
      expect(result.headers.has(name)).toBe(false);
    }
    expect(await result.text()).toBe('app');
  });

  it.each(['Private,max-age=60', 'no-store'])('preserves the response object for %s', policy => {
    const response = new Response(null, { headers: { 'Cache-Control': policy } });
    expect(applyAppResponseCachePolicy(response)).toBe(response);
  });

  it('strips CDN overrides from a WebSocket handshake', () => {
    const response = new Response(null, { status: 101, headers: { 'Vercel-CDN-Cache-Control': 'public' },
      webSocket: new WebSocketPair()[0],
    });
    const filtered = applyAppResponseCachePolicy(response);
    expect(filtered.status).toBe(101);
    expect(filtered.webSocket).toBe(response.webSocket);
    expect(filtered.headers.has('Vercel-CDN-Cache-Control')).toBe(false);
  });

  it('preserves upgrade and WebSocket responses without CDN overrides', () => {
    const upgrade = new Response(null, { status: 101, webSocket: new WebSocketPair()[0] });
    expect(applyAppResponseCachePolicy(upgrade)).toBe(upgrade);
    const socketResponse = { status: 200, headers: new Headers(), webSocket: upgrade.webSocket } as Response;
    expect(applyAppResponseCachePolicy(socketResponse)).toBe(socketResponse);
  });
});
