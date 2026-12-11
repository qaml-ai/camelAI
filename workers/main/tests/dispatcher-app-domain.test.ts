import { createExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { getPlatformAppDomain, renderSecurityTxt } from '../../dispatcher/src/app-domain';
import { error404Page, errorResponse } from '../../dispatcher/src/error-pages';
import Dispatcher from '../../dispatcher/src/index';

const mainAppUrl = 'https://camelai.dev';
const production = { MAIN_APP_URL: mainAppUrl };
const staging = { MAIN_APP_URL: 'https://staging.camelai.dev' };
const evals = { ...staging, LOCAL_APP_VANITY_DOMAIN: 'evals.camelai.app' };
const origin = 'https://camelai.app';
const securityPath = '/.well-known/security.txt';
const abuseLink = 'href="mailto:abuse@camelai.app?subject=Report%20a%20site%20on%20camelai.app"';
const publicHeaders = { 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' };

function setup(bindings: Record<string, unknown> = {}) {
  const get = vi.fn<(key: string) => Promise<string | null>>().mockResolvedValue(null);
  const env = { ...production, APP_KV: { get }, ...bindings };
  const dispatcher = new Dispatcher(createExecutionContext(), env as never);
  const fetch = (url: string, init?: RequestInit) => dispatcher.fetch(new Request(url, init));
  return { fetch, get, dispatcher };
}

async function expectHead(head: Response, get: Response) {
  expect(head.status).toBe(get.status);
  expect([...head.headers]).toEqual([...get.headers]);
  expect(head.body).toBeNull();
  expect(await head.text()).toBe('');
}

async function expectDefaultResponse(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toBe('application/json');
  expect(await response.json()).toEqual({
    message: 'camelAI Dispatch Worker',
    routes: {
      vanity: '<worker-name>-<org-slug>.camelai.app',
      iframe: '<worker-name>-<org-slug>.apps.camelai.dev',
    },
    example: 'my-app-k7m2p3.camelai.app',
  });
}

describe('dispatcher platform app domain', () => {
  it('serves the public page with matching GET and HEAD headers', async () => {
    const { fetch, get } = setup();
    const page = await fetch(origin);
    expect(page.status).toBe(200);
    expect(Object.fromEntries(page.headers)).toEqual({
      ...publicHeaders,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    expect(await page.text()).toContain(abuseLink);
    await expectHead(await fetch(origin, { method: 'HEAD' }), page);
    expect(get).not.toHaveBeenCalled();
  });

  it('uses the normalized Host header and ignores the query string', async () => {
    const { fetch } = setup();
    const response = await fetch('https://example.com/?x=1', { headers: { Host: 'CamelAI.app:443' } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(abuseLink);
  });

  it('defaults to production and strips the port from a configured domain', () => {
    expect(getPlatformAppDomain({})).toBe('camelai.app');
    expect(getPlatformAppDomain({ LOCAL_APP_VANITY_DOMAIN: 'Local.CamelAI.App:8443' })).toBe('local.camelai.app');
  });

  it('renders security.txt with whole UTC seconds and a final LF', () => {
    expect(renderSecurityTxt('evals.camelai.app', new Date('2026-12-11T13:14:15.678Z'))).toBe(
      'Contact: mailto:security@camelai.app\n' +
      'Expires: 2027-10-07T13:14:15Z\n' +
      'Preferred-Languages: en\n' +
      'Canonical: https://evals.camelai.app/.well-known/security.txt\n',
    );
  });

  it('serves security.txt with an expiry 300 days from the request', async () => {
    const { fetch } = setup();
    const url = origin + securityPath;
    const now = Date.now();
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({ ...publicHeaders, 'content-type': 'text/plain; charset=utf-8' });
    const lines = (await response.text()).split('\n');
    expect(lines).toEqual([
      'Contact: mailto:security@camelai.app',
      expect.stringMatching(/^Expires: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
      'Preferred-Languages: en',
      'Canonical: ' + url,
      '',
    ]);
    const expires = Date.parse(lines[1]!.slice('Expires: '.length));
    expect(Math.abs(expires - now - 300 * 86_400_000)).toBeLessThanOrEqual(60_000);
    await expectHead(await fetch(url, { method: 'HEAD' }), response);
  });

  it.each([
    ['staging.camelai.app', staging],
    ['evals.camelai.app', evals],
  ] as const)('serves the page and canonical security.txt at %s', async (domain, bindings) => {
    const { fetch } = setup(bindings);
    const page = await fetch('https://' + domain);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(abuseLink);
    const url = 'https://' + domain + securityPath;
    const security = await fetch(url);
    expect(security.status).toBe(200);
    expect(await security.text()).toContain('\nCanonical: ' + url + '\n');
    await expectDefaultResponse(await fetch(origin));
  });

  it.each(['/foo', '/index.html', '/.well-known/other.txt', securityPath + '/'])('serves the styled 404 at %s', async path => {
    const { fetch } = setup(staging);
    const url = 'https://staging.camelai.app' + path;
    const expected = await errorResponse(error404Page(staging.MAIN_APP_URL)).text();
    const response = await fetch(url);
    expect(response.status).toBe(404);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toBe(expected);
    await expectHead(await fetch(url, { method: 'HEAD' }), response);
    const post = await fetch(url, { method: 'POST' });
    expect(post.status).toBe(404);
    expect(await post.text()).toBe(expected);
  });

  it.each(['/', securityPath])('returns 405 for POST to %s', async path => {
    const { fetch } = setup();
    const response = await fetch(origin + path, { method: 'POST' });
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD');
    expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await response.text()).toBe('Method Not Allowed');
  });

  it('preserves the reserved self-host bridge response on the bare domain', async () => {
    const { fetch } = setup();
    const response = await fetch(origin + '/__selfhost_do/fetch');
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Not found');
  });
});

describe('dispatcher routes outside the public app domain page', () => {
  it.each(['/', securityPath])('keeps the default JSON for an unknown host at %s', async path => {
    const { fetch } = setup();
    await expectDefaultResponse(await fetch('https://example.com' + path));
  });

  it.each([
    ['camelai.app', production],
    ['apps.camelai.dev', production],
    ['evals.camelai.app', evals],
    ['apps.evals.camelai.dev', evals],
  ] as const)('looks up the app on %s for both public paths', async (domain, bindings) => {
    const { fetch, get } = setup(bindings);
    const expected = await errorResponse(error404Page(bindings.MAIN_APP_URL, 'my-app')).text();
    for (const path of ['/', securityPath]) {
      get.mockClear();
      const response = await fetch('https://my-app-k7m2p3.' + domain + path);
      expect(get).toHaveBeenCalledExactlyOnceWith('script:my-app--k7m2p3');
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(expected);
    }
  });

  it.each(['/', securityPath])('looks up the registered custom domain at %s', async path => {
    const { fetch, get } = setup({
      ORG: {
        idFromName: (id: string) => id,
        get: () => ({ confirmCustomDomainRoute: async () => ({ status: 'owned', org_slug: 'k7m2p3' }) }),
      },
    });
    const key = 'custom_domain_host:reports.example.com';
    get.mockImplementation(async name => name === key
      ? JSON.stringify({ script_name: 'reports', org_id: 'org', org_slug: 'k7m2p3' }) : null);
    const response = await fetch('https://reports.example.com' + path);
    expect(get.mock.calls).toEqual([[key], ['script:reports--k7m2p3']]);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(await errorResponse(error404Page(mainAppUrl, 'reports')).text());
  });

  it('keeps the default JSON on the self-host vanity apex', async () => {
    const bindings = { CF_ACCOUNT_ID: 'selfhost', LOCAL_APP_VANITY_DOMAIN: 'apps.example.com' };
    expect(getPlatformAppDomain(bindings)).toBeNull();
    const { fetch } = setup(bindings);
    for (const path of ['/', securityPath]) await expectDefaultResponse(await fetch('https://apps.example.com' + path));
  });

  it('keeps the workspace RPC response for the platform apex', async () => {
    const { dispatcher } = setup();
    const response = await dispatcher.fetchWorkspaceApp(new Request(origin));
    expect(response.status).toBe(400);
    expect(response.headers.get('Content-Type')).toBe('application/json');
    expect(await response.json()).toEqual({ error: 'Not a workspace deployed app hostname' });
  });
});
