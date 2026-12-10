import { testRuntime } from '@camelai/run/testing';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatcherEntrypoint from '../../dispatcher/src/index';
import { clearBundleStoreCachesForTest } from '../../dispatcher/src/dynamic/bundle-store';
import { dynamicBundleObjectKey, type DynamicWorkerBundleRecord } from '../src/dynamic-worker-registry';
import { AGENT_TOOL_IDENTITY_HEADER, APP_AGENT_TOOLS_PATH, decodeAgentToolIdentity } from '../src/app-agent-tools';
import { DynamicServiceBroker } from '../src/dynamic-service-broker';
import { v2RuntimeUrl } from '../src/agent-runtime/runtime-api';

const appId = 'orders--acme123';
const appUrl = 'https://orders--acme123.camelai.app';
const bundleKey = dynamicBundleObjectKey(appId, 'version-1');
const registry = { org_id: 'org-1', workspace_id: 'workspace-1', is_public: false, runtime_mode: 'dynamic', bundle_r2_key: bundleKey };
const bundle: DynamicWorkerBundleRecord = {
  schemaVersion: 2,
  appId,
  dispatchScriptName: appId,
  scriptName: 'orders',
  orgId: registry.org_id,
  orgSlug: 'acme123',
  workspaceId: 'workspace-1',
  bundleSha: 'version-1',
  createdAt: '',
  compatibilityDate: '2026-03-24',
  compatibilityFlags: [],
  mainModule: 'index.js',
  modules: { 'index.js': { name: 'index.js', type: 'js', content: 'export default {};' } },
  bindings: [],
  doBindings: {},
  doClasses: [],
  hasAssets: true,
  hasCodemodeLoader: false,
};

function setup(access: { is_public: boolean; [field: string]: unknown } = registry, options: { dynamic?: boolean; skipAuth?: boolean } = {}) {
  const legacyFetch = vi.fn(async (_request: Request) => new Response('legacy'));
  const getLegacyWorker = vi.fn((_name: string) => ({ fetch: legacyFetch }));
  const dynamicFetch = vi.fn(async (_request: Request) => new Response('dynamic'));
  const getDynamicWorker = vi.fn(() => ({ getEntrypoint: () => ({ fetch: dynamicFetch }) }));
  const getRegistry = vi.fn(async (key: string) => key === `script:${appId}` ? JSON.stringify(access) : null);
  const getR2 = vi.fn(async (key: string): Promise<R2ObjectBody | null> => {
    if (key === bundleKey) return { text: async () => JSON.stringify(bundle) } as R2ObjectBody;
    return null;
  });
  const putR2 = vi.fn();
  const getAssets = vi.fn(() => ({ fetch: () => Promise.resolve(new Response(null, { status: 404 })) }));
  const verify = vi.fn<DynamicServiceBroker['verifyAppAgentToolCall']>().mockResolvedValue({ ok: false, reason: 'invalid_token' });
  const recordEvent = vi.fn();
  const row = { is_public: access.is_public, workspace_id: 'workspace-1', app_instance_id: access.app_instance_id };
  const getWorkerScript = vi.fn(async (): Promise<typeof row | null> => row);
  const dispatcher = new DispatcherEntrypoint(
    { waitUntil: vi.fn(), exports: { AssetsVirtualBinding: getAssets } } as unknown as ExecutionContext,
    {
      APP_KV: { get: getRegistry, put: vi.fn(async () => undefined) },
      TOKEN_SIGNING_SECRET: 'test-dispatch-secret',
      ORG: { idFromName: (id: string) => id, get: () => ({ confirmCustomDomainRoute: async () => ({ status: 'owned', org_slug: 'acme123' }), getWorkerScript }) },
      DISPATCHER: { get: getLegacyWorker },
      R2_BUCKET: { get: getR2, put: putR2 },
      USER_APP_LOADER: options.dynamic === false ? undefined : { get: getDynamicWorker },
      MAIN_APP_BROKER: { verifyAppAgentToolCall: verify },
      OBSERVABILITY_EVENTS: { writeDataPoint: recordEvent },
      SKIP_AUTH: options.skipAuth ? 'true' : undefined,
    } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1],
  );
  return { dispatcher, legacyFetch, getLegacyWorker, dynamicFetch, getR2, putR2, getAssets, getRegistry, verify, recordEvent, getWorkerScript };
}

beforeEach(clearBundleStoreCachesForTest);

describe('dispatcher app agent tools', () => {
  const toolsUrl = appUrl + APP_AGENT_TOOLS_PATH;
  const customOrigin = 'https://orders.example.test';
  let runtime: Awaited<ReturnType<typeof testRuntime>>;
  beforeAll(async () => { runtime = await testRuntime({ url: v2RuntimeUrl({}) }); });

  function brokerEnv(registration: string | null) {
    return {
      AGENT_RUNTIME_V2_TENANT: 'tenant',
      ORG: { idFromName: (id: string) => id, get: () => ({
        getInfo: async () => ({ slug: bundle.orgSlug }),
        getWorkerScript: async (name: string) => name === bundle.scriptName ? { app_instance_id: registration } : null,
      }) },
    };
  }

  function setupCustomDomain() {
    const app = setup({ ...registry, is_public: true });
    app.getRegistry.mockImplementation(async key => {
      if (key === 'custom_domain_host:orders.example.test') return JSON.stringify({
        org_id: registry.org_id, script_name: 'orders', org_slug: 'acme123', dispatch_script_name: appId,
      });
      return key === 'script:' + appId ? JSON.stringify({ ...registry, is_public: true }) : null;
    });
    return app;
  }

  it.each([
    ['fetch', appUrl], ['fetch', customOrigin], ['fetchWorkspaceApp', appUrl], ['fetchWorkspaceApp', customOrigin],
  ] as const)('strips caller-supplied identity on %s at %s', async (entry, origin) => {
    const app = setupCustomDomain();
    const response = await app.dispatcher[entry](new Request(origin + APP_AGENT_TOOLS_PATH + '/', {
      headers: { [AGENT_TOOL_IDENTITY_HEADER]: 'untrusted', Authorization: 'Bearer app-credential' },
    }));
    expect(await response.text()).toBe('dynamic');
    const headers = app.dynamicFetch.mock.calls[0][0].headers;
    expect(headers.get(AGENT_TOOL_IDENTITY_HEADER)).toBeNull();
    expect(headers.get('Authorization')).toBe('Bearer app-credential');
    expect(app.verify).not.toHaveBeenCalled();
    expect(app.recordEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['fetch', 'GET', false], ['fetch', 'DELETE', true], ['fetchWorkspaceApp', 'POST', false],
  ] as const)('requires a token on %s %s (SKIP_AUTH=%s)', async (entry, method, skipAuth) => {
    const app = setup(registry, { skipAuth });
    const response = await app.dispatcher[entry](new Request(toolsUrl, {
      method, headers: { [AGENT_TOOL_IDENTITY_HEADER]: 'untrusted' },
    }));
    expect(response.status).toBe(401);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32001, message: expect.any(String) } });
    expect(app.verify).not.toHaveBeenCalled();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
    expect(app.recordEvent).toHaveBeenCalledOnce();
    expect(app.recordEvent.mock.calls[0][0].blobs[4]).toBe('missing_token');
  });

  it('uses the custom origin and registry app id and refuses an invalid token even for a public app', async () => {
    const app = setupCustomDomain();
    const url = customOrigin + APP_AGENT_TOOLS_PATH + '?session=private';
    const response = await app.dispatcher.fetch(new Request(url, { headers: { Authorization: 'Bearer secret' } }));
    expect(app.verify).toHaveBeenCalledExactlyOnceWith({ url, token: 'secret', appId, orgId: registry.org_id, appRegistration: null, workspaceId: registry.workspace_id });
    expect(response.status).toBe(401);
    expect(app.dynamicFetch).not.toHaveBeenCalled();
    expect(app.recordEvent).toHaveBeenCalledOnce();
    expect(app.recordEvent.mock.calls[0][0].blobs[4]).toBe('invalid_token');
    expect(JSON.stringify(app.recordEvent.mock.calls)).not.toMatch(/secret|session=private/);
  });

  it.each([undefined, ''])('omits the workspace for registry workspace_id %j', async workspaceId => {
    const app = setup({ ...registry, workspace_id: workspaceId });
    const response = await app.dispatcher.fetch(new Request(toolsUrl, { headers: { Authorization: 'Bearer token' } }));
    expect(response.status).toBe(401);
    expect(app.verify).toHaveBeenCalledExactlyOnceWith({ url: toolsUrl, token: 'token', appId, orgId: registry.org_id, appRegistration: null });
  });

  it('uses the registry workspace and refuses an invalid token without reading R2', async () => {
    const app = setup({ ...registry, workspace_id: 'registry-workspace' });
    const response = await app.dispatcher.fetch(new Request(toolsUrl, { headers: { Authorization: 'Bearer token' } }));
    expect(response.status).toBe(401);
    expect(app.verify).toHaveBeenCalledExactlyOnceWith({
      url: toolsUrl, token: 'token', appId, orgId: registry.org_id, workspaceId: 'registry-workspace', appRegistration: null,
    });
    expect(app.getR2).not.toHaveBeenCalled();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });

  it('keeps browser authentication on adjacent paths of a private app', async () => {
    const app = setup();
    const response = await app.dispatcher.fetch(new Request('https://orders--acme123.apps.camelai.dev' + APP_AGENT_TOOLS_PATH + '/', {
      headers: { Authorization: 'Bearer token', [AGENT_TOOL_IDENTITY_HEADER]: 'untrusted' },
    }));
    // Private apps sign in through the main app's /auth/worker redirect on
    // every host; the main session cookie is host-only and never reaches here.
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('Location')!).pathname).toBe('/auth/worker');
    expect(app.verify).not.toHaveBeenCalled();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', 'unmarked'], ['GET', null], ['DELETE', 'unmarked'],
  ] as const)('admits a signed %s for registration %s with custom appInstance context', async (method, registration) => {
    const app = setup({ ...registry, app_instance_id: registration });
    const env = brokerEnv(registration);
    const approval = { input: 'in-1', by: { id: 'reviewer' }, at: 123 };
    const bearer = await runtime.token({
      tenant: env.AGENT_RUNTIME_V2_TENANT, subject: 'customer', actor: 'visitor',
      context: { app: appId, org: registry.org_id, workspace: registry.workspace_id, key: '店員', product: 'café', appInstance: 'custom' },
    }, toolsUrl, { claims: { req: 'run', tcid: 'call', approval } });
    const broker = { env } as unknown as DynamicServiceBroker;
    app.verify.mockImplementation(DynamicServiceBroker.prototype.verifyAppAgentToolCall.bind(broker));
    const jwks = vi.spyOn(globalThis, 'fetch').mockImplementation(runtime.fetch);
    try {
      const body = method === 'POST' ? '{"jsonrpc":"2.0","method":"tools/list","id":1}' : undefined;
      const response = await app.dispatcher.fetch(new Request(toolsUrl + '?session=private', {
        method, body, headers: { Authorization: 'Bearer ' + bearer, [AGENT_TOOL_IDENTITY_HEADER]: 'untrusted' },
      }));
      expect(await response.text()).toBe('dynamic');
      expect(app.verify).toHaveBeenCalledExactlyOnceWith({
        url: toolsUrl + '?session=private', token: bearer, appId, orgId: registry.org_id, appRegistration: registration,
        workspaceId: registry.workspace_id,
      });
      const forwarded = app.dynamicFetch.mock.calls[0][0];
      expect(forwarded.method).toBe(method);
      expect(await forwarded.text()).toBe(body ?? '');
      expect(forwarded.headers.has('Authorization')).toBe(false);
      const header = forwarded.headers.get(AGENT_TOOL_IDENTITY_HEADER);
      expect(header).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeAgentToolIdentity(header)).toEqual({
        agent: '店員', subject: 'customer', actor: 'visitor', context: { product: 'café', appInstance: 'custom' }, runId: 'run', toolCallId: 'call',
        approval, origin: null,
      });
      expect(app.recordEvent).toHaveBeenCalledOnce();
      expect(app.recordEvent.mock.calls[0][0].blobs[4]).toBe('ok');
      expect(JSON.stringify(app.recordEvent.mock.calls)).not.toMatch(/customer|visitor|session=private|café/);
    } finally {
      jwks.mockRestore();
    }
  });

  it('checks signed tool tokens against the instance in the registry', async () => {
    const app = setup({ ...registry, app_instance_id: 'current', storage_scope: 'instance' });
    const env = brokerEnv('current');
    const broker = { env } as unknown as DynamicServiceBroker;
    app.verify.mockImplementation(DynamicServiceBroker.prototype.verifyAppAgentToolCall.bind(broker));
    const jwks = vi.spyOn(globalThis, 'fetch').mockImplementation(runtime.fetch);
    try {
      for (const signedApp of [appId, `${appId}@predecessor`, `${appId}@current`]) {
        const token = await runtime.token({
          tenant: env.AGENT_RUNTIME_V2_TENANT, context: { app: signedApp, org: registry.org_id, workspace: registry.workspace_id, key: 'chat', appInstance: 'current' },
        }, toolsUrl);
        const response = await app.dispatcher.fetch(new Request(toolsUrl, { headers: { Authorization: 'Bearer ' + token } }));
        expect(app.verify).toHaveBeenLastCalledWith({ url: toolsUrl, token, appId, orgId: registry.org_id, workspaceId: registry.workspace_id, appInstanceId: 'current', appRegistration: 'current' });
        if (signedApp !== `${appId}@current`) {
          expect(response.status).toBe(401);
          expect(app.recordEvent.mock.calls.at(-1)?.[0].blobs[4]).toBe('wrong_app_instance');
          expect(app.dynamicFetch).not.toHaveBeenCalled();
        } else {
          expect(await response.text()).toBe('dynamic');
          expect(app.dynamicFetch).toHaveBeenCalledOnce();
        }
      }
    } finally {
      jwks.mockRestore();
    }
  });

  it.each(['not_configured', 'jwks_unavailable'] as const)('returns a JSON-RPC 503 for %s', async reason => {
    const app = setup();
    app.verify.mockResolvedValueOnce({ ok: false, reason });
    const response = await app.dispatcher.fetch(new Request(toolsUrl, { headers: { Authorization: 'Bearer token' } }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: {
      code: -32001, message: 'Agent tools are unavailable on this installation.',
    } });
    expect(app.recordEvent.mock.calls[0][0].blobs[4]).toBe(reason);
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });

  it('retains suspension and missing-app responses before tool authentication', async () => {
    const app = setup({ ...registry, usage_guard_status: 'suspended' });
    const suspended = await app.dispatcher.fetch(new Request(toolsUrl));
    expect(suspended.status).toBe(503);
    expect(suspended.headers.get('X-CamelAI-App-Status')).toBe('suspended');
    app.getRegistry.mockResolvedValue(null);
    expect((await app.dispatcher.fetchWorkspaceApp(new Request(toolsUrl))).status).toBe(404);
    expect(app.verify).not.toHaveBeenCalled();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });
});

describe('dispatcher workspace app quarantine', () => {
  it.each(['suspending', 'suspended', 'error'])('quarantines %s apps on trusted RPC and HTTP', async (status) => {
    const app = setup({ ...registry, usage_guard_status: status }, { dynamic: false });
    for (const response of [
      await app.dispatcher.fetchWorkspaceApp(new Request(appUrl)),
      await app.dispatcher.fetch(new Request(appUrl)),
    ]) {
      expect(response.status).toBe(503);
      expect(response.headers.get('X-CamelAI-App-Status')).toBe('suspended');
      expect(response.headers.get('Retry-After')).toBe('300');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
    expect(app.getLegacyWorker).not.toHaveBeenCalled();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });

  it('dispatches an active private app over trusted RPC without a browser session', async () => {
    const app = setup({ ...registry, usage_guard_status: 'active' });
    const response = await app.dispatcher.fetchWorkspaceApp(new Request(appUrl));
    expect(await response.text()).toBe('dynamic');
    expect(app.legacyFetch).not.toHaveBeenCalled();
    expect(app.getRegistry).toHaveBeenCalledWith(`script:${appId}`);
    expect(app.getR2).toHaveBeenCalledWith(bundleKey);
  });

  it.each(['matching', 'workspace', 'instance', 'registry', 'missing header', 'missing row', 'unbound', 'unavailable'])(
    'checks the trusted platform dispatch binding (%s)', async kind => {
      const app = setup({ ...registry, app_instance_id: 'instance-1' });
      const headers = new Headers({
        'x-camelai-platform-dispatch-script': appId, 'x-camelai-platform-script-name': 'orders',
      });
      if (kind !== 'unbound') {
        headers.set('x-camelai-platform-workspace', kind === 'workspace' ? 'wrong' : 'workspace-1');
        if (kind !== 'missing header') headers.set('x-camelai-platform-app-instance', kind === 'instance' ? 'wrong' : 'instance-1');
      }
      if (kind === 'registry') app.getRegistry.mockResolvedValue(JSON.stringify({ ...registry, app_instance_id: 'replaced' }));
      if (kind === 'missing row') app.getWorkerScript.mockResolvedValue(null);
      if (kind === 'unavailable') app.getWorkerScript.mockRejectedValue(new Error('OrgDO unavailable'));
      const response = await app.dispatcher.fetchWorkspaceApp(new Request(appUrl, { headers }));
      if (kind === 'matching' || kind === 'unbound') {
        expect(await response.text()).toBe('dynamic');
        expect(app.getRegistry.mock.calls.filter(([key]) => key === `script:${appId}`)).toHaveLength(1);
        const forwarded = app.dynamicFetch.mock.calls[0][0];
        for (const name of headers.keys()) expect(forwarded.headers.has(name)).toBe(false);
        if (kind === 'unbound') {
          expect(app.getWorkerScript).not.toHaveBeenCalled();
          expect(app.recordEvent.mock.calls[0][0].blobs[0]).toBe('platform_app_fetch_unbound');
        } else {
          expect(app.getWorkerScript).toHaveBeenCalledExactlyOnceWith('orders');
        }
      } else {
        expect(response.status).toBe(kind === 'unavailable' ? 503 : 409);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        if (response.status === 409) expect(await response.json()).toEqual({ error: 'This app was replaced or removed. Look it up again.' });
        expect(app.dynamicFetch).not.toHaveBeenCalled();
      }
    },
  );

  it('returns a retryable error when registry access fails', async () => {
    const app = setup();
    app.getRegistry.mockRejectedValueOnce(new Error('KV unavailable'));
    const response = await app.dispatcher.fetchWorkspaceApp(new Request(appUrl));
    expect(response.status).toBe(503);
    expect(app.getLegacyWorker).not.toHaveBeenCalled();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });
});

describe('dispatcher Dynamic Worker routing', () => {
  it.each([undefined, 'wfp', 'dynamic_migrating', 'dynamic'])('ignores registry runtime_mode=%s for routing and preserves the request body', async (runtimeMode) => {
    const app = setup({ ...registry, runtime_mode: runtimeMode });
    const bytes = new Uint8Array([0, 17, 128, 255]);
    app.dynamicFetch.mockImplementationOnce(async (request) => {
      expect(request.method).toBe('POST');
      expect(request.url).toBe(`${appUrl}/orders?source=workflow`);
      expect(request.headers.get('content-type')).toBe('application/octet-stream');
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
      return new Response('created', { status: 201 });
    });
    const response = await app.dispatcher.fetchWorkspaceApp(new Request(`${appUrl}/orders?source=workflow`, {
      method: 'POST', body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
    }));
    expect(response.status).toBe(201);
    expect(await response.text()).toBe('created');
    expect(app.getR2).toHaveBeenCalledWith(bundleKey);
    expect(app.dynamicFetch).toHaveBeenCalledOnce();
    expect(app.getLegacyWorker).not.toHaveBeenCalled();
    expect(app.putR2).not.toHaveBeenCalled();
  });

  it('does not fall back to WfP when the registry entry is missing', async () => {
    const app = setup();
    app.getRegistry.mockResolvedValue(null);
    const response = await app.dispatcher.fetchWorkspaceApp(new Request(appUrl));
    expect(response.status).toBe(404);
    expect(app.getLegacyWorker).not.toHaveBeenCalled();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });

  it('routes to the Dynamic Worker after a transient bundle read error', async () => {
    const app = setup();
    app.getR2.mockRejectedValueOnce(new Error('get: We encountered an internal error. Please try again. (10001)'));

    const response = await app.dispatcher.fetchWorkspaceApp(new Request(appUrl));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('dynamic');
    expect(app.getR2.mock.calls).toEqual([[bundleKey], [bundleKey]]);
    expect(app.dynamicFetch).toHaveBeenCalledOnce();
    expect(app.getLegacyWorker).not.toHaveBeenCalled();
  });

  it('does not fall back to WfP when the bundle is absent', async () => {
    const app = setup();
    app.getR2.mockResolvedValue(null);
    const response = await app.dispatcher.fetchWorkspaceApp(new Request(appUrl));
    expect(response.status).toBe(404);
    expect(app.getLegacyWorker).not.toHaveBeenCalled();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });
});

describe('dispatcher edge asset routing', () => {
  it.each([
    ['GET', '/orders.data?_routes=routes%2Forders'],
    ['HEAD', '/assets/orders.data'],
  ])('runs %s %s in the app worker', async (method, path) => {
    const app = setup(registry);
    const response = await app.dispatcher.fetchWorkspaceApp(new Request(`${appUrl}${path}`, { method }));
    expect(response.status).toBe(200);
    expect(app.dynamicFetch).toHaveBeenCalledOnce();
    expect(app.dynamicFetch.mock.calls[0]?.[0].url).toBe(`${appUrl}${path}`);
    expect(app.getAssets).not.toHaveBeenCalled();
    expect(app.getLegacyWorker).not.toHaveBeenCalled();
    expect(app.putR2).not.toHaveBeenCalled();
  });

  it('retains the fast path for static assets', async () => {
    const app = setup(registry);
    app.getAssets.mockReturnValueOnce({ fetch: async () => new Response('asset') });
    const response = await app.dispatcher.fetchWorkspaceApp(new Request(`${appUrl}/assets/orders.css`));
    expect(await response.text()).toBe('asset');
    expect(app.getAssets).toHaveBeenCalledOnce();
    expect(app.dynamicFetch).not.toHaveBeenCalled();
  });
  it('runs a missing asset through the Dynamic Worker without reading WfP or healing state', async () => {
    const app = setup();
    const response = await app.dispatcher.fetchWorkspaceApp(new Request(`${appUrl}/assets/missing.js`));
    expect(await response.text()).toBe('dynamic');
    expect(app.getAssets).toHaveBeenCalledOnce();
    expect(app.dynamicFetch).toHaveBeenCalledOnce();
    expect(app.getLegacyWorker).not.toHaveBeenCalled();
    expect(app.putR2).not.toHaveBeenCalled();
  });

});
