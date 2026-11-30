import { afterEach, describe, expect, it, vi } from 'vitest';
import { OutboundGate, type OutboundGateProps } from '../../dispatcher/src/dynamic/outbound-gate';
import { quotaExceededMessage } from '../../dispatcher/src/dynamic/quota-policy';

function makeGate(props: Partial<OutboundGateProps> = {}, mode = 'observe') {
  const writeDataPoint = vi.fn();
  const gate: OutboundGate = Object.create(OutboundGate.prototype, {
    ctx: { value: { props: { dispatchScriptName: 'demo--acme85', orgId: 'org-1', quotaTier: 'free', ...props } } },
    env: { value: { APP_USAGE_AE: { writeDataPoint }, APP_TIER_QUOTA_MODE: mode, APP_TIER_QUOTA_ENFORCE_LIMITS: 'subrequests' } },
    requestCount: { value: 0, writable: true },
  });
  return { gate, writeDataPoint };
}

function redirect(status: number, location: string): Response {
  return new Response('redirecting', { status, headers: { Location: location } });
}

describe('OutboundGate redirect handling', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['http://169.254.169.254/latest/meta-data/', 'private_ipv4'],
    ['http://localhost:8080/admin', 'blocked_hostname'],
    ['http://[::1]/', 'private_ipv6'],
    ['file:///etc/passwd', 'disallowed_scheme:file:'],
  ])('blocks a redirect from a public host to %s instead of following it', async (location, reason) => {
    const network = vi.fn(async () => redirect(302, location));
    vi.stubGlobal('fetch', network);
    const { gate, writeDataPoint } = makeGate();

    const response = await gate.fetch(new Request('https://api.example.com/login'));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Outbound request blocked by platform egress policy',
      reason,
      redirected_from: 'https://api.example.com/login',
    });
    expect(network).toHaveBeenCalledTimes(1);
    expect((network.mock.calls[0] as unknown as [Request])[0].redirect).toBe('manual');
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect to a public host, resolving a relative Location against the request URL', async () => {
    const network = vi.fn(async (request: Request) =>
      new URL(request.url).pathname === '/old' ? redirect(301, '/new?x=1') : new Response(`landed on ${request.url}`),
    );
    vi.stubGlobal('fetch', network);
    const { gate } = makeGate();

    const response = await gate.fetch(new Request('https://api.example.com/old', { headers: { Authorization: 'Bearer t' } }));

    expect(await response.text()).toBe('landed on https://api.example.com/new?x=1');
    expect(network).toHaveBeenCalledTimes(2);
    // Same origin: credentials travel with the redirect.
    expect(network.mock.calls[1]![0].headers.get('authorization')).toBe('Bearer t');
  });

  it('drops credentials on a cross-origin redirect and turns a POST into a GET on 303', async () => {
    const network = vi.fn(async (request: Request) =>
      request.url.startsWith('https://api.example.com/')
        ? redirect(303, 'https://cdn.example.net/result')
        : new Response(`${request.method} ${request.url} body=${await request.text()}`),
    );
    vi.stubGlobal('fetch', network);
    const { gate } = makeGate();

    const response = await gate.fetch(new Request('https://api.example.com/submit', {
      method: 'POST',
      body: 'payload',
      headers: { Authorization: 'Bearer t', Cookie: 'session=1', 'Content-Type': 'text/plain' },
    }));

    expect(await response.text()).toBe('GET https://cdn.example.net/result body=');
    const second = network.mock.calls[1]![0];
    expect(second.headers.get('authorization')).toBeNull();
    expect(second.headers.get('cookie')).toBeNull();
    expect(second.headers.get('content-type')).toBeNull();
  });

  it('hands a 307 for a request with a body back to the app instead of replaying a consumed stream', async () => {
    const network = vi.fn(async () => redirect(307, 'https://api.example.com/v2/submit'));
    vi.stubGlobal('fetch', network);
    const { gate } = makeGate();

    const response = await gate.fetch(new Request('https://api.example.com/submit', { method: 'POST', body: 'payload' }));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://api.example.com/v2/submit');
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('returns the redirect untouched when the app asked for redirect: manual', async () => {
    const network = vi.fn(async () => redirect(302, 'http://169.254.169.254/'));
    vi.stubGlobal('fetch', network);
    const { gate } = makeGate();

    const response = await gate.fetch(new Request('https://api.example.com/', { redirect: 'manual' }));

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('http://169.254.169.254/');
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('charges every followed hop against the subrequest budget', async () => {
    const network = vi.fn(async (request: Request) => redirect(302, `${request.url}/next`));
    vi.stubGlobal('fetch', network);
    const { gate, writeDataPoint } = makeGate({ maxSubrequests: 2 }, 'enforce');

    const response = await gate.fetch(new Request('https://api.example.com/a'));

    expect(response.status).toBe(429);
    expect(await response.text()).toBe(quotaExceededMessage('free', 'subrequests'));
    expect(network).toHaveBeenCalledTimes(2);
    const trip = writeDataPoint.mock.calls.find(([point]) => point.blobs[2] === 'quota_trip')?.[0];
    expect(trip?.blobs[5]).toBe('enforced');
  });

  it('gives up after the standard redirect limit', async () => {
    const network = vi.fn(async (request: Request) => redirect(302, `${request.url}/n`));
    vi.stubGlobal('fetch', network);
    const { gate } = makeGate({ maxSubrequests: 0 });
    await expect(gate.fetch(new Request('https://api.example.com/a'))).rejects.toThrow(/Too many redirects/);
    expect(network).toHaveBeenCalledTimes(20);
  });
});
