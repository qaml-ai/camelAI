import { describe, expect, it, vi } from 'vitest';

vi.mock('@cloudflare/puppeteer', () => ({ default: {} }));

import {
  handleWorkerRequest,
  isAppSetCookieAllowed,
  isReservedAppCookieName,
  sanitizeAppResponseCookies,
  stripPlatformAuthMaterial,
} from '../../dispatcher/src/index';
import { createSignedSession } from '../src/signed-session';

const SECRET = 'test-signing-secret';
const ORG_ID = 'org-1';
const ORG_SLUG = 'acme85';
const DISPATCH_NAME = `my-app--${ORG_SLUG}`;
const APP_HOST = `${DISPATCH_NAME}.apps.camelai.dev`;

function dispatcherEnv(appFetch: ReturnType<typeof vi.fn>, isPublic: boolean) {
  return {
    CF_ACCOUNT_ID: 'selfhost',
    TOKEN_SIGNING_SECRET: SECRET,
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
    const platform = { platformHost: true };
    const custom = { platformHost: false };
    expect(isAppSetCookieAllowed('chiridion_session_v3=attacker; Domain=.camelai.dev; Path=/', platform)).toBe(false);
    expect(isAppSetCookieAllowed('chiridion_session_v3=attacker; Path=/', platform)).toBe(false);
    expect(isAppSetCookieAllowed('innocent=1; Path=/; domain=camelai.dev', platform)).toBe(false);
    expect(isAppSetCookieAllowed('innocent=1; Path=/; DOMAIN=.apps.camelai.dev', platform)).toBe(false);
    expect(isAppSetCookieAllowed('app_session=1; Path=/; HttpOnly; Secure', platform)).toBe(true);
    expect(isAppSetCookieAllowed('app_session=1; Domain=example.com', custom)).toBe(true);
    expect(isAppSetCookieAllowed('chiridion_session_v3=x; Domain=example.com', custom)).toBe(false);
    expect(isAppSetCookieAllowed('garbage-without-equals', platform)).toBe(false);
  });

  it('rewrites a response only when it drops something', async () => {
    const clean = new Response('ok', { headers: { 'Set-Cookie': 'app=1; Path=/' } });
    expect(sanitizeAppResponseCookies(clean, { platformHost: true })).toBe(clean);

    const headers = new Headers({ 'Content-Type': 'text/plain' });
    headers.append('Set-Cookie', 'app=1; Path=/');
    headers.append('Set-Cookie', 'chiridion_session_v3=attacker; Domain=.camelai.dev; Path=/');
    headers.append('Set-Cookie', 'other=2; Domain=.camelai.dev');
    const sanitized = sanitizeAppResponseCookies(
      new Response('body', { status: 201, headers }),
      { platformHost: true },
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
