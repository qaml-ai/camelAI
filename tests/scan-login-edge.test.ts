import { createHmac, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionCookie } from '../workers/main/src/cookies';
import {
  SCAN_LOGIN_HASH_HEADER,
  SCAN_LOGIN_IP_HEADER,
  SCAN_LOGIN_PATH,
  SCAN_LOGIN_PROOF_HEADER,
  verifyScanLoginProof,
} from '../workers/main/src/scan-login-handoff';
import { handleScanLoginIngress } from '../workers/scan-login/src/index';

const originHost = 'staging.camelai.dev';
const originUrl = `https://${originHost}${SCAN_LOGIN_PATH}`;
const token = 'A'.repeat(43);
const ip = '203.0.113.77';
const secret = 'unit-test-only-scan-login-secret';

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('scan login ingress', () => {
  it.each([
    [undefined, originHost],
    ['scan-origin.example.test', 'scan-origin.example.test'],
  ])('forwards the signed handoff to origin override %s with a clean URL', async (configuredHost, forwardedHost) => {
    const canonicalRequest = new Request(originUrl, { headers: { host: originHost } });
    const fetchOrigin = vi.fn(async (_request: Request) => new Response(null, {
      status: 303, headers: { location: '/', 'set-cookie': createSessionCookie('signed', canonicalRequest) },
    }));
    const request = new Request(`${originUrl}?t=${token}`, {
      headers: {
        'cf-connecting-ip': ip,
        'x-forwarded-for': '203.0.113.99',
        'x-real-ip': '203.0.113.99',
        host: 'other.example.test',
        referer: `${originUrl}?t=${token}`,
        cookie: `junk=${token}`,
        [SCAN_LOGIN_IP_HEADER]: '203.0.113.99',
        [SCAN_LOGIN_HASH_HEADER]: token,
        [SCAN_LOGIN_PROOF_HEADER]: token,
      },
    });

    const response = await handleScanLoginIngress(request, {
      SCAN_LOGIN_SECRET: secret,
      SCAN_LOGIN_ORIGIN: configuredHost,
    }, fetchOrigin);
    expect(fetchOrigin).toHaveBeenCalledTimes(1);
    const [forwarded] = fetchOrigin.mock.calls[0];
    const hash = createHmac('sha256', secret).update(`scan-login-token\0${token}`).digest('hex');
    const proof = createHmac('sha256', secret).update(`${ip}\0${hash}`).digest('hex');

    expect(forwarded.url).toBe(`https://${forwardedHost}${SCAN_LOGIN_PATH}`);
    expect(forwarded.redirect).toBe('manual');
    expect(forwarded.cache).toBe('no-store');
    expect(Object.fromEntries(forwarded.headers)).toEqual({
      host: forwardedHost,
      [SCAN_LOGIN_IP_HEADER]: ip,
      [SCAN_LOGIN_HASH_HEADER]: hash,
      [SCAN_LOGIN_PROOF_HEADER]: proof,
    });
    expect(await verifyScanLoginProof(secret, ip, hash, proof)).toBe(true);
    expect(await verifyScanLoginProof(secret, '203.0.113.99', hash, proof)).toBe(false);
    expect(await verifyScanLoginProof(secret, ip, 'f'.repeat(64), proof)).toBe(false);
    expect(response.status).toBe(303);
    expect(response.headers.get('set-cookie')).toBe(
      'chiridion_session_staging=signed; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure; Domain=.staging.camelai.dev',
    );
    expect(JSON.stringify([...response.headers])).not.toContain(token);
    expect(await response.text()).toBe('');
  });

  it.each([
    [`${originUrl}?t=${token}`, 'GET', {}],
    [`${originUrl}/other?t=${token}`, 'GET', { SCAN_LOGIN_SECRET: secret }],
    [`${originUrl}?t=${token}`, 'POST', { SCAN_LOGIN_SECRET: secret }],
    [`http://example.test${SCAN_LOGIN_PATH}?t=${token}`, 'GET', { SCAN_LOGIN_SECRET: secret }],
  ] as const)('404s before forwarding %s with method %s when disabled or out of scope', async (url, method, env) => {
    const fetchOrigin = vi.fn();
    const response = await handleScanLoginIngress(new Request(url, { method }), env, fetchOrigin);
    expect(response.status).toBe(404);
    expect(fetchOrigin).not.toHaveBeenCalled();
  });

  it.each(['t=malformed', `t=${token}&t=${token}`])('makes malformed tokens ineligible at the origin', async (query) => {
    const fetchOrigin = vi.fn(async (_request: Request) => new Response('Forbidden', { status: 403 }));
    const request = new Request(`${originUrl}?${query}`, { headers: { 'cf-connecting-ip': ip } });
    const response = await handleScanLoginIngress(request, { SCAN_LOGIN_SECRET: secret }, fetchOrigin);
    const [forwarded] = fetchOrigin.mock.calls[0];
    expect(forwarded.url).toBe(originUrl);
    expect(forwarded.headers.get(SCAN_LOGIN_IP_HEADER)).toBe(ip);
    expect(forwarded.headers.get(SCAN_LOGIN_HASH_HEADER)).toBe('');
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Forbidden');
  });

  it('rejects a Worker subrequest before contacting the origin', async () => {
    const fetchOrigin = vi.fn();
    const request = new Request(`${originUrl}?t=${token}`, {
      headers: { 'cf-worker': 'camelai.dev', 'cf-connecting-ip': ip },
    });
    const response = await handleScanLoginIngress(request, { SCAN_LOGIN_SECRET: secret }, fetchOrigin);
    expect(fetchOrigin).not.toHaveBeenCalled();
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Forbidden');
    expect(JSON.stringify([...response.headers])).not.toContain(token);
  });

  it.each(['https://scan-origin.example.test', 'scan-origin.example.test:443', 'scan-origin.example.test/path'])(
    'rejects a non-hostname origin override %s without forwarding', async (configuredHost) => {
      const fetchOrigin = vi.fn();
      const request = new Request(`${originUrl}?t=${token}`, { headers: { 'cf-connecting-ip': ip } });
      const response = await handleScanLoginIngress(request, {
        SCAN_LOGIN_SECRET: secret,
        SCAN_LOGIN_ORIGIN: configuredHost,
      }, fetchOrigin);
      expect(response.status).toBe(503);
      expect(fetchOrigin).not.toHaveBeenCalled();
    },
  );
});
