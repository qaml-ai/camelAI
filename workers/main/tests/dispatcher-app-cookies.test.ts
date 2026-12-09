import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@cloudflare/puppeteer', () => ({ default: {} }));

import {
  handleAuthCallback,
  handleWorkerRequest,
  isAppSetCookieAllowed,
  isReservedAppCookieName,
  sanitizeAppResponseCookies,
  stripPlatformAuthMaterial,
} from '../../dispatcher/src/index';
import { createSignedSession } from '../src/signed-session';
import {
  createWorkerAuthToken,
  sanitizeWorkerAuthReturnPath,
  saveWorkerAuthReturnPath,
} from '../src/worker-auth';

const SECRET = 'test-signing-secret';
const ORG_ID = 'org-1';
const ORG_SLUG = 'acme85';
const DISPATCH_NAME = `my-app--${ORG_SLUG}`;
const APP_HOST = `${DISPATCH_NAME}.apps.camelai.dev`;

beforeEach(async () => {
  await caches.default.delete(`https://chiridion-app-public-access.internal/v1/${DISPATCH_NAME}`);
});

function dispatcherEnv(appFetch: ReturnType<typeof vi.fn>, isPublic: boolean) {
  return {
    CF_ACCOUNT_ID: 'selfhost',
    TOKEN_SIGNING_SECRET: SECRET,
    ORG: { idFromName: (id: string) => id, get: () => ({ getWorkerScript: async () => ({ is_public: isPublic }) }) },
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
      Cookie: 'app=keep; __Host-chiridion_session_v3=secret; chiridion_session_v3=legacy',
    });
    stripPlatformAuthMaterial(headers, APP_HOST);
    expect(headers.get('Cookie')).toBe('app=keep');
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

  it('remembers the original path+query across the /auth/worker round trip', async () => {
    const { store, kv } = kvStore(false);
    const env = { ...dispatcherEnv(vi.fn(), false), APP_KV: kv };
    const response = await handleWorkerRequest(
      new Request(`https://${APP_HOST}/reports/q3?tab=2`),
      env as never,
      {} as ExecutionContext,
      'my-app',
      DISPATCH_NAME,
    );
    expect(response.status).toBe(302);
    const state = new URL(response.headers.get('Location')!).searchParams.get('state')!;
    expect(store.get(`wauth_return:${state}`)).toBe('/reports/q3?tab=2');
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
    const response = await handleAuthCallback(
      new Request(`https://${APP_HOST}/__chiridion_auth/callback?token=${token}&state=${state}`),
      { APP_KV: kv, SESSIONS: sessions } as never,
      'my-app',
      ORG_SLUG,
      DISPATCH_NAME,
    );
    expect(response.status).toBe(302);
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
