import { describe, it, expect } from 'vitest';
import {
  createDeleteSessionCookie,
  createOAuthStateCookie,
  createSessionCookie,
  getSessionIdFromRequest,
  upgradeLegacySessionCookie,
  withLegacySessionCookieUpgrade,
  getOAuthStateFromRequest,
  type SignedOAuthStateData,
} from '../src/cookies';
import { createSignedSession } from '../src/signed-session';

const TEST_SECRET = 'test-signing-secret-for-cookie-tests';

describe('cookie security attributes', () => {
  it('does not mark localhost OAuth state cookies as Secure', async () => {
    const request = new Request('http://localhost:3001/api/auth/google', {
      headers: { host: 'localhost:3001' },
    });
    const state: SignedOAuthStateData = {
      provider: 'google',
      redirect_url: '/',
      nonce: 'nonce-123',
      created_at: Date.now(),
    };

    const cookie = await createOAuthStateCookie(state, TEST_SECRET, request);
    expect(cookie).toContain('chiridion_oauth_state=');
    expect(cookie).not.toContain('Secure');
  });

  it('does not mark localhost session cookies as Secure', () => {
    const request = new Request('http://localhost:3001/login', {
      headers: { host: 'localhost:3001' },
    });

    const cookie = createSessionCookie('session-token', request);
    expect(cookie).toContain('chiridion_session_local=session-token');
    expect(cookie).not.toContain('Secure');
  });

  it('marks forwarded https cookies as Secure', () => {
    const request = new Request('http://internal/api/auth/google', {
      headers: {
        host: 'dev-miguel.camelai.dev',
        'x-forwarded-proto': 'https',
      },
    });

    const cookie = createSessionCookie('session-token', request);
    expect(cookie).toContain('Secure');
  });
});

it('keeps the OAuth verifier cookie host-only and prevents subdomain cookie injection', async () => {
  const request = new Request('https://staging.camelai.dev/api/auth/google', { headers: { host: 'staging.camelai.dev' } });
  const state: SignedOAuthStateData = { provider: 'google', redirect_url: '/', nonce: 'state', created_at: Date.now(), code_verifier: 'private-verifier' };
  const cookie = await createOAuthStateCookie(state, TEST_SECRET, request);
  expect(cookie).toMatch(/^__Host-chiridion_oauth_state=/);
  expect(cookie).toContain('Secure');
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('Path=/');
  expect(cookie).not.toContain('Domain=');
  const cookiePair = cookie.split(';')[0];
  await expect(getOAuthStateFromRequest(new Request(request.url, { headers: { Cookie: cookiePair } }), TEST_SECRET)).resolves.toMatchObject({ code_verifier: 'private-verifier' });
  await expect(getOAuthStateFromRequest(new Request(request.url, { headers: { Cookie: cookiePair.replace('__Host-', '') } }), TEST_SECRET)).resolves.toBeNull();
});

describe('host-only __Host- session cookie', () => {
  const prod = (cookie?: string) =>
    new Request('https://camelai.dev/chat', {
      headers: { host: 'camelai.dev', ...(cookie ? { Cookie: cookie } : {}) },
    });

  it('writes the prod session as a __Host- cookie with no Domain', () => {
    const cookie = createSessionCookie('tok', prod());
    expect(cookie).toMatch(/^__Host-chiridion_session_v3=tok;/);
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('Path=/');
    expect(cookie).not.toMatch(/Domain=/i);
    const deletion = createDeleteSessionCookie(prod());
    expect(deletion).toMatch(/^__Host-chiridion_session_v3=;/);
    expect(deletion).not.toMatch(/Domain=/i);
  });

  it('keeps per-environment names host-only on staging', () => {
    const request = new Request('https://staging.camelai.dev/', { headers: { host: 'staging.camelai.dev' } });
    const cookie = createSessionCookie('tok', request);
    expect(cookie).toMatch(/^__Host-chiridion_session_staging=tok;/);
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it('prefers the __Host- cookie over a planted legacy Domain cookie', () => {
    // A sibling host can plant `chiridion_session_v3; Domain=.camelai.dev`
    // but cannot set a __Host- cookie.
    const request = prod('chiridion_session_v3=attacker; __Host-chiridion_session_v3=victim');
    expect(getSessionIdFromRequest(request)).toBe('victim');
  });

  it('still reads the legacy cookie during the migration window', () => {
    expect(getSessionIdFromRequest(prod('chiridion_session_v3=legacy'))).toBe('legacy');
  });
});

describe('legacy session cookie upgrade', () => {
  const SECRET = 'upgrade-secret';
  const prod = (cookie: string) =>
    new Request('https://camelai.dev/chat', { headers: { host: 'camelai.dev', Cookie: cookie } });
  const session = (createdAt = Date.now()) =>
    createSignedSession(SECRET, { user_id: 'u1', org_id: 'o1', workspace_id: null, created_at: createdAt });

  it('copies a valid legacy session into __Host- and clears the Domain cookie', async () => {
    const token = await session();
    const cookies = await upgradeLegacySessionCookie(prod(`chiridion_session_v3=${token}`), [], SECRET);
    expect(cookies[0].startsWith(`__Host-chiridion_session_v3=${token};`)).toBe(true);
    expect(cookies[0]).not.toMatch(/Domain=/i);
    expect(cookies).toContainEqual(expect.stringMatching(/^chiridion_session_v3=;.*Max-Age=0.*Domain=\.camelai\.dev/));
    expect(cookies).toContainEqual(expect.stringMatching(/^chiridion_session_v3=;(?!.*Domain=)/));
  });

  it('only clears the legacy cookie when the token does not verify', async () => {
    const cookies = await upgradeLegacySessionCookie(prod('chiridion_session_v3=forged'), [], SECRET);
    expect(cookies.every((cookie) => cookie.startsWith('chiridion_session_v3=;'))).toBe(true);
  });

  it('does not overwrite an existing __Host- session', async () => {
    const token = await session();
    const cookies = await upgradeLegacySessionCookie(
      prod(`chiridion_session_v3=${token}; __Host-chiridion_session_v3=current`), [], SECRET);
    expect(cookies.some((cookie) => cookie.startsWith('__Host-'))).toBe(false);
    expect(cookies.length).toBeGreaterThan(0);
  });

  it('does not fight a response that writes the session itself (logout/login)', async () => {
    const token = await session();
    const cookies = await upgradeLegacySessionCookie(
      prod(`chiridion_session_v3=${token}`),
      ['__Host-chiridion_session_v3=; Path=/; Max-Age=0'],
      SECRET,
    );
    expect(cookies.some((cookie) => cookie.startsWith('__Host-'))).toBe(false);
  });

  it('does not resurrect an expired legacy session', async () => {
    const token = await session(Date.now() - 31 * 24 * 60 * 60 * 1000);
    const cookies = await upgradeLegacySessionCookie(prod(`chiridion_session_v3=${token}`), [], SECRET);
    expect(cookies.some((cookie) => cookie.startsWith('__Host-'))).toBe(false);
  });

  it('is a no-op without a legacy cookie and on plain-http localhost', async () => {
    expect(await upgradeLegacySessionCookie(prod('other=1'), [], SECRET)).toEqual([]);
    const local = new Request('http://localhost:3001/', {
      headers: { host: 'localhost:3001', Cookie: 'chiridion_session_local=x' },
    });
    expect(await upgradeLegacySessionCookie(local, [], SECRET)).toEqual([]);
  });

  it('appends the upgrade to a main-app response', async () => {
    const token = await session();
    const response = await withLegacySessionCookieUpgrade(
      prod(`chiridion_session_v3=${token}`),
      new Response('ok', { headers: { 'Set-Cookie': 'theme=dark; Path=/' } }),
      SECRET,
    );
    const setCookies = response.headers.getSetCookie();
    expect(setCookies[0]).toBe('theme=dark; Path=/');
    expect(setCookies.some((cookie) => cookie.startsWith('__Host-chiridion_session_v3='))).toBe(true);
    expect(await response.text()).toBe('ok');
  });
});
