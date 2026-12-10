import { describe, expect, it } from 'vitest';
import {
  FRAME_ANCESTORS_SELF,
  guardFraming,
  rejectCrossOriginMutation,
  withFrameAncestorsPolicy,
} from '../workers/main/src/browser-request-security';
import { FILE_SANDBOX_CSP } from '../src/lib/file-content-headers';

const url = 'https://staging.camelai.dev/api/workspaces/ws/settings';
const check = (headers: Record<string, string>, method = 'POST') =>
  rejectCrossOriginMutation(new Request(url, { method, headers }));

describe('browser write boundary', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('rejects sibling-origin %s even with same-site cookies', (method) => {
    expect(check({ Origin: 'https://evil.apps.staging.camelai.dev', 'Sec-Fetch-Site': 'same-site', Cookie: 'session=x' }, method)?.status).toBe(403);
  });
  it.each(['null', 'https://staging.camelai.dev.evil.test', 'https://evil.test', 'http://staging.camelai.dev'])('rejects Origin %s', (Origin) => {
    expect(check({ Origin })?.status).toBe(403);
  });
  it('accepts same-origin forms and JSON writes', () => {
    expect(check({ Origin: new URL(url).origin, Cookie: 'session=x', 'Content-Type': 'application/x-www-form-urlencoded' })).toBeNull();
    expect(check({ 'Sec-Fetch-Site': 'same-origin', Cookie: 'session=x' })).toBeNull();
  });
  it('checks Referer for older browsers', () => {
    expect(check({ Referer: 'https://staging.camelai.dev/settings', Cookie: 'session=x' })).toBeNull();
    expect(check({ Referer: 'https://evil.test/settings', Cookie: 'session=x' })?.status).toBe(403);
  });
  it('fails closed for cookie writes without source metadata', () => {
    expect(check({ Cookie: 'session=x' })?.status).toBe(403);
    expect(check({ Cookie: 'session=x', 'Sec-Fetch-Site': 'none' })?.status).toBe(403);
  });
  it('preserves non-browser explicit-token callers and safe navigations', () => {
    expect(check({ Authorization: 'Bearer example' })).toBeNull();
    for (const method of ['GET', 'HEAD', 'OPTIONS']) expect(check({ Origin: 'https://evil.test' }, method)).toBeNull();
  });
});

describe('framing boundary', () => {
  const html = (headers: Record<string, string> = {}, status = 200) =>
    new Response('<!DOCTYPE html><p>page</p>', { status, headers: { 'Content-Type': 'text/html', ...headers } });

  it.each([200, 404, 500])('lets only the product frame its pages (status %s)', async (status) => {
    const response = withFrameAncestorsPolicy(html({ 'Set-Cookie': 'a=b', 'Cache-Control': 'no-store' }, status));
    expect(response.status).toBe(status);
    expect(response.headers.get('Content-Security-Policy')).toBe(FRAME_ANCESTORS_SELF);
    expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(response.headers.getSetCookie()).toEqual(['a=b']);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.text()).toBe('<!DOCTYPE html><p>page</p>');
  });

  it('adds to a page policy that does not decide framing, without loosening a stricter header', () => {
    const response = withFrameAncestorsPolicy(html({ 'Content-Security-Policy': "script-src 'self'", 'X-Frame-Options': 'DENY' }));
    expect(response.headers.get('Content-Security-Policy')).toBe(`script-src 'self', ${FRAME_ANCESTORS_SELF}`);
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('covers redirects and non-HTML bodies (a missing or wrong type can still render as a page)', () => {
    const redirect = withFrameAncestorsPolicy(new Response(null, { status: 302, headers: { Location: '/login' } }));
    expect(redirect.headers.get('Location')).toBe('/login');
    expect(redirect.headers.get('Content-Security-Policy')).toBe(FRAME_ANCESTORS_SELF);
    const json = withFrameAncestorsPolicy(Response.json({ ok: true }));
    expect(json.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
  });

  it.each([
    FILE_SANDBOX_CSP,
    `default-src 'none'; sandbox`,
    "frame-ancestors 'self' https://camel.example.com",
  ])('keeps a response that decides its own framing: %s', (csp) => {
    const original = html({ 'Content-Security-Policy': csp });
    const response = withFrameAncestorsPolicy(original);
    expect(response).toBe(original);
    expect(response.headers.get('X-Frame-Options')).toBeNull();
  });

  it('does not treat a directive value that merely mentions sandbox as a sandbox', () => {
    const response = withFrameAncestorsPolicy(html({ 'Content-Security-Policy': "script-src https://sandbox.example" }));
    expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
  });

  it('wraps a fetch handler', async () => {
    const handler = guardFraming(async (request: Request) => html({ 'X-Path': new URL(request.url).pathname }));
    const response = await handler(new Request('https://camelai.dev/chat/t'), {}, {});
    expect(response.headers.get('X-Path')).toBe('/chat/t');
    expect(response.headers.get('Content-Security-Policy')).toBe(FRAME_ANCESTORS_SELF);
  });
});
