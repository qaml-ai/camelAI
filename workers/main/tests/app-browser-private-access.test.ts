import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const puppeteerMock = vi.hoisted(() => ({
  connect: vi.fn(),
  sessions: vi.fn(async () => []),
  history: vi.fn(async () => []),
  launch: vi.fn(),
}));

vi.mock('@cloudflare/puppeteer', () => ({ default: puppeteerMock }));

import {
  APP_PREVIEW_COOKIE,
  APP_PREVIEW_TOKEN_MAX_TTL_MS,
  mintAppPreviewToken,
  verifyAppPreviewToken,
} from '../src/app-preview-token';
import {
  appBrowserSessionEngine,
  connectAppBrowserSession,
  launchAppBrowserSession,
  resolveAppBrowserEngine,
} from '../src/app-browser-binding';
import { handleWorkerRequest } from '../../dispatcher/src/index';

const SECRET = 'test-signing-secret';
const ORG_ID = 'org-1';
const WORKSPACE_ID = 'ws-1';
const ORG_SLUG = 'acme85';
const DISPATCH_NAME = `private-app--${ORG_SLUG}`;

describe('app preview tokens', () => {
  it('verifies only for the app and org they were minted for, until they expire', async () => {
    const now = 1_800_000_000_000;
    const { token, expiresAt } = await mintAppPreviewToken(
      SECRET,
      { app: DISPATCH_NAME, org: ORG_ID, ws: WORKSPACE_ID, inst: 'instance-1' },
      { now },
    );
    expect(expiresAt - now).toBeLessThanOrEqual(APP_PREVIEW_TOKEN_MAX_TTL_MS);
    expect(await verifyAppPreviewToken(SECRET, token, { app: DISPATCH_NAME, org: ORG_ID }, { now })).toMatchObject({
      app: DISPATCH_NAME,
      org: ORG_ID,
      ws: WORKSPACE_ID, inst: 'instance-1',
    });
    expect(await verifyAppPreviewToken(SECRET, token, { app: `other--${ORG_SLUG}`, org: ORG_ID }, { now })).toBeNull();
    expect(await verifyAppPreviewToken(SECRET, token, { app: DISPATCH_NAME, org: 'org-2' }, { now })).toBeNull();
    expect(await verifyAppPreviewToken('another-secret', token, { app: DISPATCH_NAME, org: ORG_ID }, { now })).toBeNull();
    expect(await verifyAppPreviewToken(SECRET, token, { app: DISPATCH_NAME, org: ORG_ID }, { now: expiresAt })).toBeNull();
  });

  it('caps the lifetime at mint and rejects tampered or over-long tokens', async () => {
    const now = 1_800_000_000_000;
    const { expiresAt } = await mintAppPreviewToken(
      SECRET,
      { app: DISPATCH_NAME, org: ORG_ID, ws: WORKSPACE_ID, inst: 'instance-1' },
      { now, ttlMs: 24 * 60 * 60_000 },
    );
    expect(expiresAt - now).toBe(APP_PREVIEW_TOKEN_MAX_TTL_MS);

    const { token } = await mintAppPreviewToken(SECRET, { app: DISPATCH_NAME, org: ORG_ID, ws: WORKSPACE_ID, inst: 'instance-1' }, { now });
    const [payload, signature] = token.slice('ap1_'.length).split('.');
    const forgedClaims = btoa(JSON.stringify({ app: DISPATCH_NAME, org: ORG_ID, ws: WORKSPACE_ID, iat: now, exp: now + 86_400_000 }))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(await verifyAppPreviewToken(SECRET, `ap1_${forgedClaims}.${signature}`, { app: DISPATCH_NAME, org: ORG_ID }, { now })).toBeNull();
    expect(await verifyAppPreviewToken(SECRET, `ap1_${payload}.${signature.slice(0, -2)}AA`, { app: DISPATCH_NAME, org: ORG_ID }, { now })).toBeNull();
    expect(await verifyAppPreviewToken(SECRET, `ss_${payload}.${signature}`, { app: DISPATCH_NAME, org: ORG_ID }, { now })).toBeNull();
  });

  it('refuses to mint without a signing secret', async () => {
    await expect(mintAppPreviewToken(undefined, { app: DISPATCH_NAME, org: ORG_ID, ws: WORKSPACE_ID, inst: 'instance-1' })).rejects.toThrow(
      'TOKEN_SIGNING_SECRET',
    );
  });
});

describe('dispatcher private-app access with a preview cookie', () => {
  function dispatcherEnv(appFetch: ReturnType<typeof vi.fn>, registryInstance = 'instance-1') {
    return {
      CF_ACCOUNT_ID: 'selfhost',
      MAIN_APP_URL: 'https://camel.example.test',
      TOKEN_SIGNING_SECRET: SECRET,
      ORG: { idFromName: (id: string) => id, get: () => ({ getWorkerScript: async () => ({ is_public: false, workspace_id: WORKSPACE_ID, app_instance_id: 'instance-1' }) }) },
      APP_KV: {
        get: vi.fn(async (key: string) =>
          key === `script:${DISPATCH_NAME}`
            ? JSON.stringify({ org_id: ORG_ID, org_slug: ORG_SLUG, is_public: false, app_instance_id: registryInstance })
            : null),
        put: vi.fn(async () => undefined),
      },
      SELFHOST_APP_RUNNER: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: appFetch }),
      },
    };
  }

  it('admits the app the token names and strips the token before the app sees the request', async () => {
    const appFetch = vi.fn(async (request: Request) => new Response(request.headers.get('Cookie') ?? ''));
    const { token } = await mintAppPreviewToken(SECRET, { app: DISPATCH_NAME, org: ORG_ID, ws: WORKSPACE_ID, inst: 'instance-1' });
    const response = await handleWorkerRequest(
      new Request(`https://${DISPATCH_NAME}.apps.example.test/dashboard`, {
        headers: { Cookie: `app_session=keep; ${APP_PREVIEW_COOKIE}=${token}` },
      }),
      dispatcherEnv(appFetch) as never,
      {} as ExecutionContext,
      'private-app',
      DISPATCH_NAME,
    );
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('app_session=keep');
    expect(appFetch).toHaveBeenCalledOnce();
  });

  it.each(['workspace', 'instance', 'registry', 'legacy'])('checks the signed preview binding (%s)', async kind => {
    const claims = { app: DISPATCH_NAME, org: ORG_ID, ws: WORKSPACE_ID, inst: 'instance-1' };
    const appFetch = vi.fn(async () => new Response('app'));
    let token: string;
    if (kind === 'legacy') {
      const now = Date.now();
      const payload = Buffer.from(JSON.stringify({ app: claims.app, org: claims.org, ws: claims.ws, iat: now, exp: now + 60_000 })).toString('base64url');
      const signature = createHmac('sha256', SECRET).update('camelai-agent-app-preview.v1.' + payload).digest('base64url');
      token = `ap1_${payload}.${signature}`;
    } else {
      if (kind === 'workspace') claims.ws = 'another-workspace';
      if (kind === 'instance') claims.inst = 'old-instance';
      ({ token } = await mintAppPreviewToken(SECRET, claims));
    }
    const response = await handleWorkerRequest(
      new Request(`https://${DISPATCH_NAME}.camelai.app/`, { headers: { Cookie: `${APP_PREVIEW_COOKIE}=${token}` } }),
      dispatcherEnv(appFetch, kind === 'registry' ? 'old-instance' : 'instance-1') as never,
      {} as ExecutionContext, 'private-app', DISPATCH_NAME,
    );
    expect(response.status).toBe(kind === 'legacy' ? 200 : 302);
    expect(appFetch).toHaveBeenCalledTimes(kind === 'legacy' ? 1 : 0);
    if (kind === 'legacy') expect(await response.text()).toBe('app');
  });

  it('sends a token for another app, or an expired one, to sign-in', async () => {
    const appFetch = vi.fn(async () => new Response('app'));
    const other = await mintAppPreviewToken(SECRET, { app: `other--${ORG_SLUG}`, org: ORG_ID, ws: WORKSPACE_ID, inst: 'instance-1' });
    const expired = await mintAppPreviewToken(
      SECRET,
      { app: DISPATCH_NAME, org: ORG_ID, ws: WORKSPACE_ID, inst: 'instance-1' },
      { now: Date.now() - 2 * APP_PREVIEW_TOKEN_MAX_TTL_MS },
    );
    for (const token of [other.token, expired.token, 'ap1_garbage.garbage']) {
      const response = await handleWorkerRequest(
        new Request(`https://${DISPATCH_NAME}.apps.example.test/`, {
          headers: { Cookie: `${APP_PREVIEW_COOKIE}=${token}` },
        }),
        dispatcherEnv(appFetch) as never,
        {} as ExecutionContext,
        'private-app',
        DISPATCH_NAME,
      );
      expect(response.status).toBe(302);
      expect(new URL(response.headers.get('Location')!).pathname).toBe('/auth/worker');
    }
    expect(appFetch).not.toHaveBeenCalled();
  });
});

interface FakePageState {
  url: string;
  cookies: Array<Record<string, unknown>>;
  gotoUrls: string[];
  viewports: Array<{ width: number; height: number }>;
  interception: boolean;
}

function fakeBrowser(options: {
  redirectToSignIn?: boolean;
  landOn?: string;
  redirectChain?: string[];
  /** Top-level navigation requests the goto makes (redirect hops included). */
  navigations?: string[];
} = {}) {
  const state: FakePageState = { url: 'about:blank', cookies: [], gotoUrls: [], viewports: [], interception: false };
  const handlers = new Map<string, Set<(value: unknown) => void>>();
  const mainFrame = {};
  const page = {
    on: vi.fn((event: string, handler: (value: unknown) => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
    }),
    off: vi.fn((event: string, handler: (value: unknown) => void) => {
      handlers.get(event)?.delete(handler);
    }),
    mainFrame: () => mainFrame,
    url: () => state.url,
    viewport: () => state.viewports.at(-1) ?? null,
    setViewport: vi.fn(async (viewport: { width: number; height: number }) => {
      state.viewports.push(viewport);
    }),
    setDefaultTimeout: vi.fn(),
    setCookie: vi.fn(async (...cookies: Array<Record<string, unknown>>) => {
      state.cookies.push(...cookies);
    }),
    setRequestInterception: vi.fn(async (enabled: boolean) => {
      state.interception = enabled;
    }),
    goto: vi.fn(async (url: string) => {
      state.gotoUrls.push(url);
      for (const navigation of options.navigations ?? []) {
        const request = { url: () => navigation, isNavigationRequest: () => true, frame: () => mainFrame };
        for (const handler of handlers.get('request') ?? []) handler(request);
      }
      state.url = options.landOn ?? (options.redirectToSignIn ? 'https://camelai.com/auth/worker?state=abc' : url);
      const chain = (options.redirectChain ?? []).map((chained) => ({ url: () => chained }));
      return { status: () => 200, request: () => ({ redirectChain: () => chain }) };
    }),
    close: vi.fn(async () => {}),
  };
  const browser = {
    newPage: vi.fn(async () => page),
    pages: vi.fn(async () => [page]),
    close: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
  };
  return { browser, page, state };
}

function appEnv(options: { isPublic?: boolean; recorded?: Record<string, unknown> | null } = {}) {
  const isPublic = options.isPublic ?? false;
  const script = {
    script_name: 'private-app',
    workspace_id: WORKSPACE_ID,
    app_instance_id: 'instance-1',
    is_public: isPublic,
    custom_domain_hostname: null,
    custom_domain_status: null,
    custom_domain_ssl_status: null,
  };
  const acquireUrls: string[] = [];
  const recordedSessions: Array<{ sessionId: string; details: Record<string, unknown> }> = [];
  const orgStub = {
    getWorkerScript: vi.fn(async (name: string) => (name === 'private-app' ? script : null)),
    getInfo: vi.fn(async () => ({ slug: ORG_SLUG })),
    listWorkerScriptsByWorkspace: vi.fn(async () => [script]),
    reconcileBrowserSessions: vi.fn(async () => 0),
    recordBrowserSession: vi.fn(async (_ws: string, sessionId: string, details: Record<string, unknown>) => {
      recordedSessions.push({ sessionId, details });
    }),
    getBrowserSession: vi.fn(async () => options.recorded === undefined
      ? { viewportWidth: 390, viewportHeight: 844, engine: 'kitesurf' }
      : options.recorded),
    removeBrowserSession: vi.fn(async () => {}),
  };
  const env = {
    TOKEN_SIGNING_SECRET: SECRET,
    BROWSER: {
      fetch: vi.fn(async (url: string) => {
        acquireUrls.push(url);
        return new Response(JSON.stringify({ sessionId: 'remote-session-1' }), { status: 200 });
      }),
    },
    ORG: {
      idFromName: (name: string) => name,
      get: () => orgStub,
    },
  };
  return { env, orgStub, acquireUrls, recordedSessions };
}

const CONTEXT = { orgId: ORG_ID, workspaceId: WORKSPACE_ID };

describe('agent browser sessions on private apps', () => {
  beforeEach(() => {
    puppeteerMock.connect.mockReset();
    puppeteerMock.launch.mockReset();
  });

  it('launches on Kitesurf by default and admits the private app with a host-only preview cookie, not interception or a URL token', async () => {
    const { env, acquireUrls, recordedSessions } = appEnv();
    const fake = fakeBrowser();
    puppeteerMock.connect.mockResolvedValue(fake.browser);

    const session = await launchAppBrowserSession(env as never, CONTEXT, {
      scriptName: 'private-app',
      path: '/settings',
      width: 390,
      height: 844,
    }, { reconnectable: true });

    expect(appBrowserSessionEngine(session)).toBe('kitesurf');
    const acquire = new URL(acquireUrls[0]);
    expect(acquire.pathname).toBe('/v1/devtools/browser');
    expect(acquire.searchParams.get('browser')).toBe('kitesurf');
    expect(acquire.searchParams.get('keep_alive')).toBe('300000');
    expect(puppeteerMock.launch).not.toHaveBeenCalled();
    expect(puppeteerMock.connect).toHaveBeenCalledWith(env.BROWSER, 'remote-session-1');

    expect(fake.state.interception).toBe(false);
    expect(fake.state.cookies).toHaveLength(1);
    const cookie = fake.state.cookies[0];
    const target = new URL(fake.state.gotoUrls[0]);
    expect(cookie).toMatchObject({
      name: APP_PREVIEW_COOKIE,
      url: target.origin,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    });
    expect(cookie).not.toHaveProperty('domain');
    expect((cookie.expires as number) * 1000 - Date.now()).toBeLessThanOrEqual(APP_PREVIEW_TOKEN_MAX_TTL_MS);
    expect(await verifyAppPreviewToken(SECRET, cookie.value as string, { app: DISPATCH_NAME, org: ORG_ID })).toMatchObject({ ws: WORKSPACE_ID, inst: 'instance-1' });
    // The credential never travels in a URL.
    expect(fake.state.gotoUrls.join(' ')).not.toContain(cookie.value as string);
    expect(target.pathname).toBe('/settings');

    expect(recordedSessions).toEqual([{
      sessionId: 'remote-session-1',
      details: { scriptName: 'private-app', viewportWidth: 390, viewportHeight: 844, engine: 'kitesurf' },
    }]);
  });

  it('uses Chromium only when asked, and reports it', async () => {
    const { env, acquireUrls } = appEnv();
    const fake = fakeBrowser();
    puppeteerMock.connect.mockResolvedValue(fake.browser);

    const session = await launchAppBrowserSession(env as never, CONTEXT, {
      scriptName: 'private-app',
      engine: 'chromium',
    });
    expect(appBrowserSessionEngine(session)).toBe('chromium');
    expect(new URL(acquireUrls[0]).searchParams.has('browser')).toBe(false);
  });

  it('rejects an unknown engine instead of picking one', () => {
    expect(() => resolveAppBrowserEngine('firefox')).toThrow('expected "kitesurf" or "chromium"');
    expect(() => resolveAppBrowserEngine(undefined, { APP_BROWSER_DEFAULT_ENGINE: 'webkit' })).toThrow('APP_BROWSER_DEFAULT_ENGINE');
    expect(resolveAppBrowserEngine(undefined, { APP_BROWSER_DEFAULT_ENGINE: 'chromium' })).toBe('chromium');
    expect(resolveAppBrowserEngine(undefined)).toBe('kitesurf');
  });

  it('fails a Kitesurf acquire loudly with the Chromium hint, without falling back', async () => {
    const { env } = appEnv();
    env.BROWSER.fetch = vi.fn(async () => new Response('engine unavailable', { status: 503 }));
    await expect(launchAppBrowserSession(env as never, CONTEXT, { scriptName: 'private-app' })).rejects.toThrow(
      /kitesurf browser: code: 503.*engine "chromium"/,
    );
    expect(env.BROWSER.fetch).toHaveBeenCalledTimes(1);
    expect(puppeteerMock.connect).not.toHaveBeenCalled();
  });

  it('fails when the private app sends the browser to sign-in instead of returning the sign-in page', async () => {
    const { env } = appEnv();
    const fake = fakeBrowser({ redirectToSignIn: true });
    puppeteerMock.connect.mockResolvedValue(fake.browser);
    const failure = await launchAppBrowserSession(env as never, CONTEXT, { scriptName: 'private-app' })
      .then(() => null, (error: Error) => error.message);
    expect(failure).toMatch(/did not accept the browser's preview credential on kitesurf/);
    // One relaunch hint, not the sign-in check's and the launch wrapper's.
    expect(failure?.match(/engine "chromium"/g)).toHaveLength(1);
    expect(fake.browser.close).toHaveBeenCalled();
  });

  it.each([
    ['the login page /auth/worker sends a signed-out browser to', { landOn: 'https://camelai.com/login?redirect=%2Fauth%2Fworker%3Fstate%3Dabc' }],
    ['an identity proxy login whose return path is /auth/worker', {
      landOn: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/staging.camelai.com?kid=k&redirect_url=%2Fauth%2Fworker%3Fstate%3Dabc',
    }],
    ['an identity provider reached through /auth/worker and client-side redirects', {
      landOn: 'https://accounts.google.com/v3/signin/identifier?redirect_uri=https%3A%2F%2Fteam.cloudflareaccess.com%2Fcdn-cgi%2Faccess%2Fcallback',
      navigations: [
        `https://private-app-${ORG_SLUG}.camelai.app/`,
        'https://staging.camelai.com/auth/worker?state=abc',
        'https://team.cloudflareaccess.com/cdn-cgi/access/login/staging.camelai.com',
        'https://accounts.google.com/v3/signin/identifier',
      ],
    }],
    ['any page reached through /auth/worker', {
      landOn: 'https://camelai.com/elsewhere',
      redirectChain: [`https://private-app-${ORG_SLUG}.camelai.app/`, 'https://camelai.com/auth/worker?state=abc'],
    }],
  ])('fails when the sign-in redirect ends on %s', async (_label, landing) => {
    const { env } = appEnv();
    const fake = fakeBrowser(landing);
    puppeteerMock.connect.mockResolvedValue(fake.browser);
    await expect(launchAppBrowserSession(env as never, CONTEXT, { scriptName: 'private-app' })).rejects.toThrow(
      /did not accept the browser's preview credential on kitesurf/,
    );
  });

  it('does not mistake an app redirecting to an unrelated site for sign-in', async () => {
    const { env } = appEnv();
    const fake = fakeBrowser({ landOn: 'https://accounts.example.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fexample.com%2Fcallback' });
    puppeteerMock.connect.mockResolvedValue(fake.browser);
    const session = await launchAppBrowserSession(env as never, CONTEXT, { scriptName: 'private-app' });
    expect(appBrowserSessionEngine(session)).toBe('kitesurf');
  });

  it('reconnects using just the session ID even after navigation away from the launch app', async () => {
    const { env, orgStub } = appEnv({ recorded: { scriptName: 'private-app', engine: 'kitesurf' } });
    const fake = fakeBrowser();
    fake.state.url = 'https://example.org/redirect';
    puppeteerMock.connect.mockResolvedValue(fake.browser);

    const session = await connectAppBrowserSession(env as never, CONTEXT, { sessionId: 'remote-session-1' });
    expect(orgStub.getBrowserSession).toHaveBeenCalledWith(WORKSPACE_ID, 'remote-session-1');
    expect(orgStub.getWorkerScript).toHaveBeenCalledWith('private-app');
    await session.goto('/settings');
    expect(fake.state.gotoUrls).toEqual([`https://private-app-${ORG_SLUG}.camelai.app/settings`]);
    await session.disconnect();
  });

  it('requires an explicit script_name for legacy sessions with no recorded app', async () => {
    const { env } = appEnv({ recorded: { scriptName: null } });
    await expect(connectAppBrowserSession(env as never, CONTEXT, {
      sessionId: 'remote-session-1',
    })).rejects.toThrow('script_name');
    expect(puppeteerMock.connect).not.toHaveBeenCalled();
  });

  it('rejects a script_name that conflicts with the recorded launch app', async () => {
    const { env } = appEnv({ recorded: { scriptName: 'another-app' } });
    await expect(connectAppBrowserSession(env as never, CONTEXT, {
      sessionId: 'remote-session-1',
      scriptName: 'private-app',
    })).rejects.toThrow('script_name does not match');
    expect(puppeteerMock.connect).not.toHaveBeenCalled();
  });

  it('rechecks that the recorded app still belongs to the session workspace', async () => {
    const { env, orgStub } = appEnv({ recorded: { scriptName: 'private-app' } });
    const [script] = await orgStub.listWorkerScriptsByWorkspace();
    orgStub.getWorkerScript.mockResolvedValue({ ...script, workspace_id: 'other-workspace' });
    await expect(connectAppBrowserSession(env as never, CONTEXT, {
      sessionId: 'remote-session-1',
    })).rejects.toThrow('is not in this workspace');
    expect(puppeteerMock.connect).not.toHaveBeenCalled();
  });

  it('uses the explicit app on legacy sessions, refreshes the preview cookie and restores the launch viewport', async () => {
    const { env } = appEnv();
    const fake = fakeBrowser();
    fake.state.url = `https://private-app-${ORG_SLUG}.camelai.app/settings`;
    puppeteerMock.connect.mockResolvedValue(fake.browser);

    const session = await connectAppBrowserSession(env as never, CONTEXT, {
      scriptName: 'private-app',
      sessionId: 'remote-session-1',
    });
    expect(appBrowserSessionEngine(session)).toBe('kitesurf');
    expect(fake.state.viewports.at(-1)).toMatchObject({ width: 390, height: 844 });
    expect(fake.state.cookies.length).toBeGreaterThanOrEqual(1);
    expect(fake.state.cookies.every((cookie) => cookie.name === APP_PREVIEW_COOKIE && cookie.httpOnly === true)).toBe(true);
    expect(fake.state.interception).toBe(false);
  });

  it('will not reconnect to a session another workspace recorded', async () => {
    const { env } = appEnv({ recorded: null });
    await expect(connectAppBrowserSession(env as never, CONTEXT, {
      scriptName: 'private-app',
      sessionId: 'someone-elses-session',
    })).rejects.toThrow('unavailable in this workspace');
    expect(puppeteerMock.connect).not.toHaveBeenCalled();
  });

  it('sets no preview cookie for a workspace with only public apps', async () => {
    const { env } = appEnv({ isPublic: true });
    const fake = fakeBrowser();
    puppeteerMock.connect.mockResolvedValue(fake.browser);
    await launchAppBrowserSession(env as never, CONTEXT, { scriptName: 'private-app' });
    expect(fake.state.cookies).toHaveLength(0);
  });
});
