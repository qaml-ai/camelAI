import { beforeEach, describe, expect, it, vi } from 'vitest';
import DispatcherEntrypoint from '../../dispatcher/src/index';
import { clearBundleStoreCachesForTest } from '../../dispatcher/src/dynamic/bundle-store';
import { dynamicBundleObjectKey, type DynamicWorkerBundleRecord } from '../src/dynamic-worker-registry';

const appId = 'orders--acme123';
const appUrl = 'https://orders--acme123.camelai.app';
const bundleKey = dynamicBundleObjectKey(appId, 'version-1');
const registry = { org_id: 'org-1', is_public: false, runtime_mode: 'dynamic', bundle_r2_key: bundleKey };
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

function setup(access: object = registry, options: { dynamic?: boolean } = {}) {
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
  const dispatcher = new DispatcherEntrypoint(
    { waitUntil: vi.fn(), exports: { AssetsVirtualBinding: getAssets } } as unknown as ExecutionContext,
    {
      APP_KV: { get: getRegistry },
      DISPATCHER: { get: getLegacyWorker },
      R2_BUCKET: { get: getR2, put: putR2 },
      USER_APP_LOADER: options.dynamic === false ? undefined : { get: getDynamicWorker },
    } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1],
  );
  return { dispatcher, legacyFetch, getLegacyWorker, dynamicFetch, getR2, putR2, getAssets, getRegistry };
}

beforeEach(async () => {
  clearBundleStoreCachesForTest();
  // The worker pool retains Cache API entries across tests independently of
  // the in-isolate caches. Each fixture must exercise its own R2 response.
  await caches.default.delete(`https://chiridion-bundle-cache.internal/${encodeURIComponent(bundleKey)}`);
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
