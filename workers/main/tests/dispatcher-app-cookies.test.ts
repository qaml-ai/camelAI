import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@cloudflare/puppeteer', () => ({ default: {} }));

import {
  handleAuthCallback,
  handleWorkerRequest,
  isAppSetCookieAllowed,
  isReservedAppCookieName,
  parseAcceptMediaRanges,
  sanitizeAppResponseCookies,
  stripPlatformAuthMaterial,
} from '../../dispatcher/src/index';
import { createSignedSession } from '../src/signed-session';
import {
  createWorkerAuthToken,
  DISPATCHER_SESSION_COOKIE,
  WORKER_AUTH_NONCE_COOKIE,
  saveWorkerAuthBrowserBinding,
  sanitizeWorkerAuthReturnPath,
  saveWorkerAuthReturnPath,
} from '../src/worker-auth';

const SECRET = 'test-signing-secret';
const ORG_ID = 'org-1';
const ORG_SLUG = 'acme85';
const DISPATCH_NAME = `my-app--${ORG_SLUG}`;
const APP_HOST = `${DISPATCH_NAME}.apps.camelai.dev`;

function dispatcherEnv(appFetch: ReturnType<typeof vi.fn>, isPublic: boolean) {
  return {
    CF_ACCOUNT_ID: 'selfhost',
    TOKEN_SIGNING_SECRET: SECRET,
    ORG: { idFromName: (id: string) => id, get: () => ({
      getWorkerScript: async () => ({ is_public: isPublic }),
      getInfo: async () => ({ archived: false }),
      getSsoConfig: async () => null,
      isMember: async () => true,
    }) },
    APP_KV: {
      get: vi.fn(async (key: string) =>
        key === `script:${DISPATCH_NAME}`
          ? JSON.stringify({ org_id: ORG_ID, org_slug: ORG_SLUG, is_public: isPublic })
          : null),
      put: vi.fn(async () => undefined),
    },
    SELFHOST_APP_RUNNER: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: appFetch }),
    },
  };
}

describe('deployed-app Set-Cookie filtering', () => {
  it('reserves the platform cookie namespace regardless of case or prefix', () => {
    for (const name of [
      'chiridion_session_v3',
      '__Host-chiridion_session_v3',
      '__Secure-chiridion_session_staging',
      'CHIRIDION_SESSION_V3',
      'chiridion_run_session',
      'chiridion_oauth_state',
      'CF_Authorization',
      '_pomerium',
    ]) {
      expect(isReservedAppCookieName(name), name).toBe(true);
    }
    expect(isReservedAppCookieName('app_session')).toBe(false);
  });

  it('refuses Domain= cookies on platform hosts and reserved names everywhere', () => {
    const platform = { platformHost: true, hostname: APP_HOST };
    const custom = { platformHost: false, hostname: 'shop.example.com' };
    expect(isAppSetCookieAllowed('chiridion_session_v3=attacker; Domain=.camelai.dev; Path=/', platform)).toBe(false);
    expect(isAppSetCookieAllowed('chiridion_session_v3=attacker; Path=/', platform)).toBe(false);
    expect(isAppSetCookieAllowed('innocent=1; Path=/; domain=camelai.dev', platform)).toBe(false);
    expect(isAppSetCookieAllowed('innocent=1; Path=/; DOMAIN=.apps.camelai.dev', platform)).toBe(false);
    expect(isAppSetCookieAllowed('app_session=1; Path=/; HttpOnly; Secure', platform)).toBe(true);
    expect(isAppSetCookieAllowed('app_session=1; Domain=example.com', custom)).toBe(true);
    expect(isAppSetCookieAllowed('chiridion_session_v3=x; Domain=example.com', custom)).toBe(false);
    expect(isAppSetCookieAllowed('garbage-without-equals', platform)).toBe(false);
    // Domain equal to the app's own host (with or without a leading dot) is fine.
    expect(isAppSetCookieAllowed(`app=1; Domain=${APP_HOST}`, platform)).toBe(true);
    expect(isAppSetCookieAllowed(`app=1; Domain=.${APP_HOST.toUpperCase()}`, platform)).toBe(true);
    expect(isAppSetCookieAllowed(`app=1; Domain=${APP_HOST}; Domain=.camelai.app`, platform)).toBe(false);
    expect(isAppSetCookieAllowed(`app=1; Domain=${APP_HOST}; Domain=`, platform)).toBe(false);
    // ...but not a sibling app host.
    expect(isAppSetCookieAllowed('app=1; Domain=other--acme85.apps.camelai.dev', platform)).toBe(false);
  });

  it('rewrites a response only when it drops something', async () => {
    const clean = new Response('ok', { headers: { 'Set-Cookie': 'app=1; Path=/' } });
    expect(sanitizeAppResponseCookies(clean, { platformHost: true, hostname: APP_HOST })).toBe(clean);

    const headers = new Headers({ 'Content-Type': 'text/plain' });
    headers.append('Set-Cookie', 'app=1; Path=/');
    headers.append('Set-Cookie', 'chiridion_session_v3=attacker; Domain=.camelai.dev; Path=/');
    headers.append('Set-Cookie', 'other=2; Domain=.camelai.dev');
    const sanitized = sanitizeAppResponseCookies(
      new Response('body', { status: 201, headers }),
      { platformHost: true, hostname: APP_HOST },
    );
    expect(sanitized.status).toBe(201);
    expect(sanitized.headers.getSetCookie()).toEqual(['app=1; Path=/']);
    expect(sanitized.headers.get('Content-Type')).toBe('text/plain');
    await expect(sanitized.text()).resolves.toBe('body');
  });

  it('strips planted parent-domain cookies from a public app on *.apps.camelai.dev', async () => {
    const appFetch = vi.fn(async () => {
      const headers = new Headers();
      headers.append('Set-Cookie', 'chiridion_session_v3=attacker; Domain=.camelai.dev; Path=/');
      headers.append('Set-Cookie', 'app_pref=1; Path=/');
      return new Response('app', { headers });
    });
    const response = await handleWorkerRequest(
      new Request(`https://${APP_HOST}/`),
      dispatcherEnv(appFetch, true) as never,
      {} as ExecutionContext,
      'my-app',
      DISPATCH_NAME,
    );
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(['app_pref=1; Path=/']);
  });

  it('strips __Host- session cookies from requests forwarded to apps', () => {
    const headers = new Headers({
      Cookie: 'app=keep; __Host-chiridion_session_v3=secret; chiridion_session_v3=legacy; ' +
        '__Host-chiridion_run_session=session; chiridion_run_session=old; __Host-chiridion_app_signin=nonce',
      Referer: `https://${APP_HOST}/__chiridion_auth/callback?state=state&token=grant`,
    });
    stripPlatformAuthMaterial(headers, APP_HOST);
    expect(headers.get('Cookie')).toBe('app=keep');
    expect(headers.has('Referer')).toBe(false);
  });

  it('strips every platform cookie name, including ones a newer dispatcher sets', () => {
    // A browser signed in on a newer dispatcher still sends its cookies here
    // after a rollback; none of them may reach app code.
    const headers = new Headers({
      Cookie: 'app=keep; __Host-chiridion_run_session=bearer; chiridion_run_session=legacy; ' +
        '__Host-chiridion_app_signin=nonce; __Secure-Chiridion_Future=x; chiridion_app=keep-not; ' +
        'camelai_agent_preview=token; my_chiridion_note=keep',
    });
    stripPlatformAuthMaterial(headers, APP_HOST);
    expect(headers.get('Cookie')).toBe('app=keep; my_chiridion_note=keep');
  });
});

describe('parseAcceptMediaRanges', () => {
  it('defaults missing quality to 1 and parses whitespace and case-insensitive ranges and weights', () => {
    expect(parseAcceptMediaRanges(' TEXT/HTML ; charset=utf-8,\tTEXT/* ; Q = 0.001 , */*;q=1.000 ')).toEqual([
      { mediaRange: 'text/html', quality: 1 },
      { mediaRange: 'text/*', quality: 0.001 },
      { mediaRange: '*/*', quality: 1 },
    ]);
  });

  it('keeps quoted parameter delimiters inside their range', () => {
    expect(parseAcceptMediaRanges(String.raw`application/json;profile="a\",text/html;q=0", text/html;q=0; charset=utf-8`)).toEqual([
      { mediaRange: 'application/json', quality: 1 },
      { mediaRange: 'text/html', quality: 0 },
    ]);
  });

  it.each(['0', '0.000', '-0.1', '1.001', '2', 'nonsense', ''])('gives text/html;q=%s zero quality', (value) => {
    expect(parseAcceptMediaRanges(`text/html;q=${value}`)).toEqual([{ mediaRange: 'text/html', quality: 0 }]);
  });
});

describe('private apps on *.apps.camelai.dev', () => {
  function kvStore(isPublic: boolean) {
    const store = new Map<string, string>([
      [`script:${DISPATCH_NAME}`, JSON.stringify({ org_id: ORG_ID, org_slug: ORG_SLUG, is_public: isPublic })],
    ]);
    return {
      store,
      kv: {
        get: vi.fn(async (key: string, type?: string) => {
          const value = store.get(key) ?? null;
          return value !== null && type === 'json' ? JSON.parse(value) : value;
        }),
        put: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
        delete: vi.fn(async (key: string) => { store.delete(key); }),
      },
    };
  }

  it.each([
    ['GET', { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }],
    ['GET', { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' }],
    ['GET', {}],
    ['HEAD', {}],
    ['GET', { Accept: '*/*' }],
    ['HEAD', { Accept: '*/*' }],
    ['GET', { Accept: '*/*;q=0.5' }],
    ['GET', { Accept: 'application/xhtml+xml, text/html;q=0' }],
    ['GET', { Accept: 'application/json, TEXT/*;Q=0.5' }],
    ['GET', { 'Sec-Fetch-Mode': 'navigate', Accept: 'application/json, text/html;q=0' }],
    ['POST', { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }],
    ['POST', { Accept: 'application/xhtml+xml,text/html;q=0.9' }],
  ])('starts sign-in and remembers the return path for %s with headers %j', async (method, headers) => {
    const { store, kv } = kvStore(false);
    const env = { ...dispatcherEnv(vi.fn(), false), APP_KV: kv };
    const response = await handleWorkerRequest(
      new Request(`https://${APP_HOST}/reports/q3?tab=2`, { method, headers: headers as HeadersInit }),
      env as never,
      {} as ExecutionContext,
      'my-app',
      DISPATCH_NAME,
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location')!);
    expect(location.pathname).toBe('/auth/worker');
    const state = location.searchParams.get('state')!;
    expect(kv.put).toHaveBeenCalledWith(`wauth_state:${state}`, expect.any(String), { expirationTtl: 900 });
    expect(kv.put).toHaveBeenCalledWith(`wauth_return:${state}`, '/reports/q3?tab=2', { expirationTtl: 900 });
    expect(store.get(`wauth_return:${state}`)).toBe('/reports/q3?tab=2');
    expect(JSON.parse(store.get(`wauth_state:${state}`)!)).toMatchObject({ app_script_name: 'my-app' });
    const cookie = response.headers.get('Set-Cookie')!;
    expect(cookie).toMatch(/^__Host-chiridion_app_signin=([A-Za-z0-9_-]{43});/);
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=900']) expect(cookie.split('; ')).toContain(attribute);
    const digest = createHash('sha256').update(cookie.split(';')[0].split('=')[1]).digest('hex');
    expect(kv.put).toHaveBeenCalledWith(`wauth_bind:${state}`, digest, { expirationTtl: 900 });
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
  });

  it('reuses the sign-in nonce across navigations from one browser', async () => {
    const nonce = 'n'.repeat(43);
    const { kv } = kvStore(false);
    const response = await handleWorkerRequest(new Request(`https://${APP_HOST}/`, {
      headers: { Cookie: `${WORKER_AUTH_NONCE_COOKIE}=${nonce}` },
    }), { ...dispatcherEnv(vi.fn(), false), APP_KV: kv } as never, {} as ExecutionContext, 'my-app', DISPATCH_NAME);
    expect(response.headers.get('Set-Cookie')?.split(';')[0]).toBe(`${WORKER_AUTH_NONCE_COOKIE}=${nonce}`);
  });

  it.each([
    ['GET', { 'Sec-Fetch-Mode': 'cors' }],
    ['GET', { 'Sec-Fetch-Mode': 'no-cors' }],
    ['GET', { 'Sec-Fetch-Mode': 'same-origin' }],
    ['GET', { Accept: 'application/json' }],
    ['HEAD', { Accept: 'application/json' }],
    ['GET', { Accept: 'application/json, */*' }],
    ['GET', { Accept: 'application/json, text/plain, */*' }],
    ['GET', { Accept: 'text/html;q=0, */*;q=0.9' }],
    ['GET', { Accept: 'application/xhtml+xml;q=0, text/*;q=0' }],
    ['GET', { Accept: '*/*;q=0' }],
    ['POST', { Accept: '*/*;q=0.5' }],
    ['POST', { 'Sec-Fetch-Mode': 'cors', Accept: 'text/html' }],
    ['POST', {}],
    ['POST', { Accept: 'application/json' }],
  ])('returns a read-only 401 for unauthenticated %s with headers %j', async (method, headers) => {
    const { kv } = kvStore(false);
    const appFetch = vi.fn();
    const env = { ...dispatcherEnv(appFetch, false), APP_KV: kv };
    const response = await handleWorkerRequest(
      new Request(`https://${APP_HOST}/reports/q3?tab=2`, {
        method,
        headers: headers as HeadersInit,
      }),
      env as never,
      {} as ExecutionContext,
      'my-app',
      DISPATCH_NAME,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.has('Location')).toBe(false);
    await expect(response.json()).resolves.toEqual({ error: 'Sign in required' });
    expect(kv.put).not.toHaveBeenCalled();
    expect(kv.delete).not.toHaveBeenCalled();
    expect(appFetch).not.toHaveBeenCalled();
  });

  it.each([true, false])('leaves app session KV untouched on a background 401 (expired: %s)', async (expired) => {
    const { kv } = kvStore(false);
    const { store, kv: sessions } = kvStore(false);
    const sessionId = 'stale-session';
    store.set(`worker_session:${sessionId}`, JSON.stringify({
      security_version: 1,
      user_id: 'user-1',
      org_id: ORG_ID,
      app_origin: `https://${APP_HOST}`,
      created_at: 1,
      expires_at: expired ? Date.now() - 1 : null,
    }));
    const env = {
      ...dispatcherEnv(vi.fn(), false),
      APP_KV: kv,
      SESSIONS: sessions,
      USER: { idFromName: (id: string) => id, get: () => ({ getSessionInvalidatedAt: async () => 2 }) },
    };
    const response = await handleWorkerRequest(
      new Request(`https://${APP_HOST}/reports`, {
        headers: { Accept: 'application/json, text/html;q=0', Cookie: `${DISPATCHER_SESSION_COOKIE}=${sessionId}` },
      }),
      env as never,
      {} as ExecutionContext,
      'my-app',
      DISPATCH_NAME,
    );

    expect(response.status).toBe(401);
    expect(kv.put).not.toHaveBeenCalled();
    expect(kv.delete).not.toHaveBeenCalled();
    expect(sessions.put).not.toHaveBeenCalled();
    expect(sessions.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['/reports/q3?tab=2', '/reports/q3?tab=2'],
    ['//evil.test/x', '/'],
    [null, '/'],
  ])('sends the browser back to the remembered path after sign-in (%j)', async (saved, expected) => {
    const { kv } = kvStore(false);
    const sessions = kvStore(false).kv;
    const state = crypto.randomUUID();
    if (saved) await saveWorkerAuthReturnPath(kv as never, state, saved);
    const token = await createWorkerAuthToken(kv as never, {
      user_id: 'user-1',
      org_id: ORG_ID,
      state,
      script_name: 'my-app',
      callback_origin: `https://${APP_HOST}`,
      auth_source: null,
      user_email: null,
      expires_at: null,
      sso_connection_id: null,
      sso_config_version: null,
    });
    const nonce = 'n'.repeat(43);
    await saveWorkerAuthBrowserBinding(kv as never, state, nonce);
    const callback = (cookie?: string) => handleAuthCallback(
      new Request(`https://${APP_HOST}/__chiridion_auth/callback?token=${token}&state=${state}`, {
        headers: cookie ? { Cookie: `${WORKER_AUTH_NONCE_COOKIE}=${cookie}` } : {},
      }),
      { APP_KV: kv, SESSIONS: sessions } as never, 'my-app', ORG_SLUG, DISPATCH_NAME,
    );

    for (const wrong of [undefined, 'x'.repeat(43)]) {
      const retry = await callback(wrong);
      expect(retry.status).toBe(302);
      expect(retry.headers.get('Location')).toBe(`https://${APP_HOST}${expected}`);
      expect(retry.headers.get('Cache-Control')).toBe('no-store');
      expect(retry.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(retry.headers.has('Set-Cookie')).toBe(false);
      expect(sessions.put).not.toHaveBeenCalled();
      expect(kv.delete).not.toHaveBeenCalled();
      expect(await kv.get(`wauth_token:${token}`)).toBeTruthy();
    }

    // Replay the same pre-deletion KV view on two callback requests.
    const grant = await kv.get(`wauth_token:${token}`);
    const binding = await kv.get(`wauth_bind:${state}`);
    const response = await callback(nonce);
    expect(response.status).toBe(302);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    const digest = createHash('sha256').update(`chiridion-dispatcher-session.v2\n${token}\n${nonce}`).digest('base64url');
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(new RegExp('^__Host-chiridion_run_session=ds2_' + digest + ';')),
      'chiridion_run_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax',
    ]);
    // The binding stays until it expires, for a retried callback from this browser.
    expect(await kv.get(`wauth_bind:${state}`)).toBe(binding);
    expect(await kv.get(`wauth_token:${token}`)).toBeNull();
    await kv.put(`wauth_token:${token}`, grant!);
    await kv.put(`wauth_bind:${state}`, binding!);
    expect((await callback(nonce)).headers.getSetCookie()).toEqual(response.headers.getSetCookie());
    expect(sessions.put.mock.calls.map(([key]) => key)).toEqual(Array(2).fill('worker_session:ds2_' + digest));
    // The session admits only the app origin whose callback created it.
    expect(JSON.parse(String(sessions.put.mock.calls[0][1]))).toMatchObject({ app_origin: `https://${APP_HOST}` });

    // KV takes one write per key per second: a concurrent redemption that loses
    // the write still answers with the session the first one stored.
    await kv.put(`wauth_token:${token}`, grant!);
    await kv.put(`wauth_bind:${state}`, binding!);
    sessions.put.mockRejectedValueOnce(new Error('KV PUT failed: 429 Too Many Requests'));
    expect((await callback(nonce)).headers.getSetCookie()).toEqual(response.headers.getSetCookie());

    // A retried callback after the grant is gone gets the session it already created.
    expect(await kv.get(`wauth_token:${token}`)).toBeNull();
    const retried = await callback(nonce);
    expect(retried.status).toBe(302);
    expect(retried.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(retried.headers.getSetCookie()[0]).toBe(response.headers.getSetCookie()[0]);
    // ...but never without this browser's nonce.
    expect((await callback('x'.repeat(43))).headers.has('Set-Cookie')).toBe(false);
    const location = new URL(response.headers.get('Location')!);
    expect(location.origin).toBe(`https://${APP_HOST}`);
    expect(`${location.pathname}${location.search}`).toBe(expected);
  });

  it.each([
    ['/reports/q3?tab=2', '/reports/q3?tab=2'],
    ['//evil.test/x', null],
    ['/\\evil.test', null],
    ['https://evil.test/', null],
    ['/__chiridion_auth/callback?token=x', null],
    ['', null],
  ])('sanitizes return path %j', (value, expected) => {
    expect(sanitizeWorkerAuthReturnPath(value, '/__chiridion_auth/callback')).toBe(expected);
  });

  it('no longer accept the main-app session cookie; they redirect to /auth/worker', async () => {
    const appFetch = vi.fn(async () => new Response('app'));
    const mainSession = await createSignedSession(SECRET, {
      user_id: 'user-1',
      org_id: ORG_ID,
      workspace_id: null,
      created_at: Date.now(),
    });
    const response = await handleWorkerRequest(
      new Request(`https://${APP_HOST}/`, {
        headers: { Cookie: `chiridion_session_v3=${mainSession}` },
      }),
      dispatcherEnv(appFetch, false) as never,
      {} as ExecutionContext,
      'my-app',
      DISPATCH_NAME,
    );
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('Location')!).pathname).toBe('/auth/worker');
    expect(appFetch).not.toHaveBeenCalled();
  });
});
