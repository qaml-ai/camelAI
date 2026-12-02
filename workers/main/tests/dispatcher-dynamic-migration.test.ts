import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env as testEnv, runInDurableObject } from 'cloudflare:test';

import type { WorkerAccessInfo } from '../../dispatcher/src/access-control';
import { clearBundleStoreCachesForTest, type ManagedAppEnvVar } from '../../dispatcher/src/dynamic/bundle-store';
import { dispatchDynamicWorkerEdge } from '../../dispatcher/src/dynamic/edge-dispatch';
import { TenantDoRouter, type TenantDoRouterProps } from '../../dispatcher/src/dynamic/entrypoints';
import { currentUtcDayBucket, nextUtcDayStartMs, quotaExceededMessage, QUOTA_LIMITS_BY_TIER, type PersistedShardQuotaState } from '../../dispatcher/src/dynamic/quota-policy';
import { META_QUOTA_KEY, TenantObjectSupervisorDO, type SupervisorEnv, type SupervisorIdentity } from '../../dispatcher/src/dynamic/supervisor-do';
import { HEX_ROUTE_KEY } from '../../dispatcher/src/dynamic/hex-routing';
import { MIGRATION_IMPORTER_FACET_SOURCE } from '../../dispatcher/src/dynamic/importer-facet';
import type { DynamicServiceBroker } from '../src/dynamic-service-broker';
import { dynamicBundleObjectKey, dynamicCutoverPointerKey, dynamicDoHexRoutingKey, type AppRuntimeMode, type DynamicWorkerBundleRecord } from '../src/dynamic-worker-registry';

const appId = 'migration-test--acme';
const className = 'Store';
const objectId = 'primary';
const bundleSha = 'abcdef0123456789';
const bundleR2Key = dynamicBundleObjectKey(appId, bundleSha);
const runtimeMode = 'dynamic_migrating';
const identity = { supervisorKey: `${appId}:${className}:${objectId}`, dispatchScriptName: appId, className, objectId };
const bundle: DynamicWorkerBundleRecord = {
  schemaVersion: 2,
  appId,
  scriptName: 'migration-test',
  dispatchScriptName: appId,
  orgId: 'org-1',
  orgSlug: 'acme',
  workspaceId: 'workspace-1',
  bundleSha,
  createdAt: '2026-07-13T00:00:00Z',
  compatibilityDate: '2026-07-13',
  compatibilityFlags: [],
  mainModule: 'index.js',
  modules: { 'index.js': { name: 'index.js', type: 'js', content: 'export default {};' } },
  bindings: [],
  doBindings: { STORE: className },
  doClasses: [className],
  hasAssets: false,
  hasCodemodeLoader: false,
};

function setup(
  kvMode?: AppRuntimeMode,
  { record = bundle, broker, getAppEnvVarsForDeploy, appQuota, storage, quotaMode, quotaEnforceLimits }: {
    quotaMode?: string;
    quotaEnforceLimits?: string;
    storage?: DurableObjectStorage;
    appQuota?: unknown;
    record?: DynamicWorkerBundleRecord;
    broker?: Pick<DynamicServiceBroker, 'resolveLegacyIntegrationEnvVars'>;
    getAppEnvVarsForDeploy?: (name: string) => Promise<ManagedAppEnvVar[]>;
  } = {},
) {
  const fixtureAppId = record.dispatchScriptName;
  const recordKey = dynamicBundleObjectKey(fixtureAppId, record.bundleSha);
  const bundleBodies = new Map([[recordKey, JSON.stringify(record)]]);
  const r2Get = vi.fn(async (key: string) => {
    const body = bundleBodies.get(key);
    return body === undefined ? null : { text: async () => body };
  });
  const values = new Map<string, unknown>();
  let accessInfo: WorkerAccessInfo | null = kvMode
    ? { org_id: bundle.orgId, is_public: true, runtime_mode: kvMode }
    : null;
  const setAppAccessInfo = (next: WorkerAccessInfo) => { accessInfo = next; };
  const appKv = {
    get: async (key: string) => key === `script:${fixtureAppId}` && accessInfo ? JSON.stringify(accessInfo) : null,
    put: vi.fn(),
  };
  const facet = {
    fetch: vi.fn(async (request: Request) => Response.json({
      reached: 'fetch',
      runtimeModeHeader: request.headers.get('x-chiridion-runtime-mode'),
    })),
    __chiridionCallMethod: vi.fn(async () => 'rpc'),
    __chiridionRunAlarm: vi.fn(async () => {}),
    __chiridionFlushMetrics: async () => ({ rowsRead: 0, rowsWritten: 0, dbSizeBytes: 0, trips: 0 }),
  };
  const importerFetch = vi.fn(async (request: Request) => {
    switch (new URL(request.url).pathname) {
      case '/__import/schema':
      case '/__import/rows':
        return Response.json({ ok: true });
      case '/__import/finalize':
        return Response.json({ ok: true, integrityOk: true, sqliteSequence: [], kvCount: 0, tableCounts: { rows: 2 } });
      default:
        throw new Error(`Unexpected importer request ${request.url}`);
    }
  });
  const sourceFetch = vi.fn<(request: Request) => Promise<Response>>();
  let alarmAt: number | null = null;
  const setAlarm = vi.fn((time: number) => { alarmAt = time; });
  const getAlarm = vi.fn(async () => alarmAt);
  const deleteAlarm = vi.fn(async () => { alarmAt = null; });
  const startFacet = vi.fn((name: string) => name === 'ChiridionMigrationImporterDO' ? { fetch: importerFetch } : facet);
  type FacetClass = { name: string; code: Promise<WorkerLoaderWorkerCode> };
  type Facet = ReturnType<typeof startFacet>;
  let mountedFacet: { ready: Promise<Facet>; abortReason?: Error } | undefined;
  const abortFacet = vi.fn((_name: string, reason: Error) => {
    if (mountedFacet) mountedFacet.abortReason = reason;
    mountedFacet = undefined;
  });
  const backgroundTasks: Promise<unknown>[] = [];
  const settled = async () => { await Promise.allSettled(backgroundTasks.splice(0)); };
  const ctx = {
    waitUntil: (task: Promise<unknown>) => { backgroundTasks.push(task); },
    storage: storage ?? {
      get: async (key: string) => values.get(key),
      kv: {
        get: (key: string) => values.get(key),
        put: (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
        delete: (key: string) => values.delete(key),
      },
      put: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
      delete: async (key: string) => values.delete(key),
      setAlarm,
      getAlarm,
      deleteAlarm,
    },
    facets: {
      abort: abortFacet,
      get: (_name: string, factory: () => { class: FacetClass } | Promise<{ class: FacetClass }>) => {
        const mount = mountedFacet ??= {
          ready: Promise.resolve(factory()).then(async ({ class: facetClass }) => {
            await facetClass.code;
            return startFacet(facetClass.name);
          }),
        };
        const getFacet = async () => {
          const target = await mount.ready;
          if (mount.abortReason) throw mount.abortReason;
          return target;
        };
        const getTenantFacet = async () => {
          const target = await getFacet();
          if (!('__chiridionCallMethod' in target)) throw new Error('Expected tenant facet');
          return target;
        };
        return {
          fetch: async (request: Request) => (await getFacet()).fetch(request),
          __chiridionCallMethod: async () => (await getTenantFacet()).__chiridionCallMethod(),
          __chiridionRunAlarm: async () => (await getTenantFacet()).__chiridionRunAlarm(),
          __chiridionFlushMetrics: async () => (await getTenantFacet()).__chiridionFlushMetrics(),
        };
      },
    },
  };
  const workerCodes = new Map<string, WorkerLoaderWorkerCode>();
  const loadingWorkerCodes = new Map<string, Promise<WorkerLoaderWorkerCode>>();
  const loaderGet = vi.fn<(key: string) => void>();
  const loadWorker = (key: string, create: () => WorkerLoaderWorkerCode | Promise<WorkerLoaderWorkerCode>) => {
    loaderGet(key);
    const code = loadingWorkerCodes.get(key) ?? Promise.resolve(create()).then((value) => {
      workerCodes.set(key, value);
      return value;
    });
    loadingWorkerCodes.set(key, code);
    return {
      getDurableObjectClass: (name: string): FacetClass => ({ name, code }),
      getEntrypoint: () => ({ fetch: async (request: Request) => {
        const { env } = await code;
        const router = (env as { __CHIRIDION_DO_ROUTER: TenantDoRouter }).__CHIRIDION_DO_ROUTER;
        if (new URL(request.url).pathname === '/rpc') {
          return Response.json(await router.rpcObject(fixtureAppId, className, objectId, 'read', []));
        }
        return router.fetchObject(fixtureAppId, className, objectId, request);
      } }),
    };
  };
  const env = {
    APP_KV: appKv,
    R2_BUCKET: { get: r2Get },
    USER_APP_LOADER: { get: loadWorker },
    ORG: getAppEnvVarsForDeploy && { idFromName: (name: string) => name, get: () => ({ getAppEnvVarsForDeploy }) },
    MAIN_APP_BROKER: broker,
    APP_QUOTA: appQuota,
    APP_TIER_QUOTA_MODE: quotaMode,
    APP_TIER_QUOTA_ENFORCE_LIMITS: quotaEnforceLimits ?? 'daily_rows_written,daily_rows_read,event_rows_written,event_rows_read,db_size_bytes,subrequests,do_hops,alarm_interval,daily_alarms',
    MIGRATION_HMAC_SECRET: 'test-migration-secret',
    DISPATCHER: { get: () => ({ fetch: sourceFetch }) },
  } as unknown as SupervisorEnv;
  const createSupervisor = (): TenantObjectSupervisorDO => Object.create(TenantObjectSupervisorDO.prototype, {
    ctx: { value: ctx },
    env: { value: env },
    // Object.create bypasses class field initializers in this synthetic fixture.
    conflictEpoch: { value: 0, writable: true },
  });
  const supervisor = createSupervisor();
  const makeRouter = (
    props: TenantDoRouterProps,
    target: Pick<TenantObjectSupervisorDO, 'fetch' | 'rpcCall'> = supervisor,
  ): TenantDoRouter =>
    Object.create(TenantDoRouter.prototype, {
      ctx: { value: { props, waitUntil: ctx.waitUntil } },
      env: { value: { APP_KV: appKv, TENANT_DO_SUPERVISOR: { idFromName: (name: string) => name, get: () => target } } },
      hopCount: { value: 0, writable: true },
    });
  const tenantDoRouter = vi.fn(({ props }: { props: TenantDoRouterProps }) => makeRouter(props));
  const edgeFetch = (path: string, mode: AppRuntimeMode = runtimeMode) => dispatchDynamicWorkerEdge({
    request: new Request(`https://migration-test.example${path}`, {
      headers: { 'x-chiridion-runtime-mode': 'dynamic' },
    }),
    env,
    ctx: {} as ExecutionContext,
    exports: { TenantDoRouter: tenantDoRouter },
    dispatchScriptName: fixtureAppId,
    accessInfo: { runtime_mode: mode, is_public: true, org_id: bundle.orgId, bundle_r2_key: recordKey },
  });
  return {
    edgeFetch, supervisor, createSupervisor, makeRouter, facet, setAlarm, deleteAlarm, sourceFetch, tenantDoRouter, values, importerFetch,
    workerCodes, abortFacet, startFacet, bundleBodies, r2Get, loaderGet, setAppAccessInfo, backgroundTasks, settled, env, ctx,
  };
}

describe('TenantDoRouter result lifetime', () => {
  const url = 'https://migration-test.example/borrows';
  const bufferLimit = 4 * 1024 * 1024;

  function setupRouter() {
    const { makeRouter, backgroundTasks, settled } = setup();
    const fetch = vi.fn<TenantObjectSupervisorDO['fetch']>();
    const rpcCall = vi.fn<TenantObjectSupervisorDO['rpcCall']>();
    const router = makeRouter({ dispatchScriptName: appId, orgId: bundle.orgId }, { fetch, rpcCall });
    return { router, fetch, rpcCall, backgroundTasks, settled };
  }

  it.each([
    { kind: 'event stream', headers: { 'Content-Type': 'text/event-stream' } },
    { kind: 'oversized', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bufferLimit + 1) } },
  ])('re-homes a streamed $kind response body on a local pump instead of forwarding it by identity', async ({ headers }) => {
    const { router, fetch, backgroundTasks, settled } = setupRouter();
    const upstream = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: one\n\n'));
        controller.enqueue(new TextEncoder().encode('data: two\n\n'));
        controller.close();
      },
    }), { status: 200, headers });
    const upstreamBody = upstream.body!;
    fetch.mockResolvedValue(upstream);

    const response = await router.fetchObject(appId, className, objectId, new Request(url));

    // An RPC-received stream returned as-is leaves this invocation with no pending
    // work, so the runtime cancels it as hung and the stream dies for the app.
    expect(response).not.toBe(upstream);
    expect(response.body).not.toBe(upstreamBody);
    expect(upstreamBody.locked).toBe(true);
    expect(backgroundTasks).toHaveLength(1);
    expect(response.headers.get('content-type')).toBe(headers['Content-Type']);
    await expect(response.text()).resolves.toBe('data: one\n\ndata: two\n\n');
    await settled();
  });

  it('re-homes a streamed RPC result on a local pump', async () => {
    const { router, rpcCall, backgroundTasks } = setupRouter();
    const stream = new Response('rpc stream').body!;
    rpcCall.mockResolvedValue({ ok: true, value: stream });

    const result = await router.rpcObject(appId, className, objectId, 'read', []);

    expect(result).toBeInstanceOf(ReadableStream);
    expect(result).not.toBe(stream);
    expect(backgroundTasks).toHaveLength(1);
    await expect(new Response(result as ReadableStream).text()).resolves.toBe('rpc stream');
  });

  it.each([
    { contentType: 'application/json', knownLength: true, payload: '{"account":"é"}' },
    { contentType: 'text/plain; charset=utf-8', knownLength: false, payload: 'borrowed items\n' },
  ])('drains a small $contentType response before returning a copy', async ({ contentType, knownLength, payload }) => {
    const { router, fetch } = setupRouter();
    const bytes = new TextEncoder().encode(payload);
    const headers = new Headers({ 'Content-Type': contentType, 'X-Test': 'forwarded' });
    if (knownLength) headers.set('Content-Length', String(bytes.byteLength));
    const upstream = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 5));
        controller.enqueue(bytes.subarray(5));
        controller.close();
      },
    }), { status: 202, statusText: 'Borrowed', headers });
    fetch.mockResolvedValue(upstream);

    const response = await router.fetchObject(appId, className, objectId, new Request(url));

    expect(upstream.bodyUsed).toBe(true);
    expect(response).not.toBe(upstream);
    expect(response.status).toBe(202);
    expect(response.statusText).toBe('Borrowed');
    expect([...response.headers]).toEqual([...headers]);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it('passes a WebSocket upgrade through by identity', async () => {
    const { router, fetch } = setupRouter();
    const pair = new WebSocketPair();
    const upstream = new Response(null, { status: 101, webSocket: pair[0] });
    fetch.mockResolvedValue(upstream);

    const request = new Request(url, { headers: { Upgrade: 'websocket' } });
    const response = await router.fetchObject(appId, className, objectId, request);

    expect(response).toBe(upstream);
    expect(response.webSocket).toBe(pair[0]);
  });

  it.each([
    { method: 'GET', contentType: 'text/event-stream; charset=utf-8', contentLength: undefined },
    { method: 'GET', contentType: 'application/x-ndjson', contentLength: undefined },
    { method: 'GET', contentType: 'application/octet-stream', contentLength: bufferLimit + 1 },
  ])('pipes $method $contentType through without buffering it', async ({ method, contentType, contentLength }) => {
    const { router, fetch, backgroundTasks } = setupRouter();
    const headers = new Headers({ 'Content-Type': contentType });
    if (contentLength !== undefined) headers.set('Content-Length', String(contentLength));
    const upstream = new Response('hello', { headers });
    fetch.mockResolvedValue(upstream);

    const response = await router.fetchObject(appId, className, objectId, new Request(url, { method }));

    expect(response).not.toBe(upstream);
    expect(response.status).toBe(200);
    expect([...response.headers]).toEqual([...headers]);
    expect(backgroundTasks).toHaveLength(1);
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('hello');
  });

  it('passes a HEAD response through by identity', async () => {
    const { router, fetch, backgroundTasks } = setupRouter();
    const upstream = new Response('hello', { headers: { 'Content-Type': 'text/plain', 'Content-Length': '5' } });
    fetch.mockResolvedValue(upstream);

    const response = await router.fetchObject(appId, className, objectId, new Request(url, { method: 'HEAD' }));

    expect(response).toBe(upstream);
    expect(upstream.bodyUsed).toBe(false);
    expect(backgroundTasks).toHaveLength(0);
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe('hello');
  });

  it('replays the buffered prefix and streams the rest when a response without a length exceeds 4 MiB', async () => {
    const { router, fetch } = setupRouter();
    const prefix = new Uint8Array(bufferLimit);
    prefix[0] = 0x10;
    prefix[bufferLimit - 1] = 0x20;
    const upstream = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix);
        controller.enqueue(new Uint8Array([0x30, 0x40]));
        controller.enqueue(new Uint8Array([0x50, 0x60]));
        controller.close();
      },
    }), { status: 206, headers: { 'Content-Type': 'application/octet-stream' } });
    fetch.mockResolvedValue(upstream);

    const response = await router.fetchObject(appId, className, objectId, new Request(url));

    expect(upstream.bodyUsed).toBe(true);
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(response.headers.get('Content-Length')).toBeNull();
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.byteLength).toBe(bufferLimit + 4);
    expect(body[0]).toBe(0x10);
    expect([...body.slice(bufferLimit - 1)]).toEqual([0x20, 0x30, 0x40, 0x50, 0x60]);
    expect(upstream.body!.locked).toBe(false);
  });

  it('cancels an overflowing upstream response when its downstream body is canceled', async () => {
    const { router, fetch, settled } = setupRouter();
    const cancel = vi.fn();
    const upstream = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bufferLimit + 1));
      },
      cancel,
    }));
    fetch.mockResolvedValue(upstream);

    const response = await router.fetchObject(appId, className, objectId, new Request(url));
    expect(response).not.toBe(upstream);
    await response.body!.cancel();
    await settled();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(upstream.body!.locked).toBe(false);
  });

  it('passes a null-body response through by identity', async () => {
    const { router, fetch } = setupRouter();
    const upstream = new Response(null, { status: 204 });
    fetch.mockResolvedValue(upstream);

    await expect(router.fetchObject(appId, className, objectId, new Request(url))).resolves.toBe(upstream);
  });

  it('cancels an unread request body when the supervisor rejects the fetch', async () => {
    const { router, fetch } = setupRouter();
    const error = new Error('supervisor fetch failed');
    const cancel = vi.fn();
    const request = new Request(url, { method: 'POST', body: new ReadableStream({ cancel }) });
    fetch.mockRejectedValue(error);

    await expect(router.fetchObject(appId, className, objectId, request)).rejects.toBe(error);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels an unread request body when cross-app access is denied', async () => {
    const { router, fetch } = setupRouter();
    const cancel = vi.fn();
    const request = new Request(url, { method: 'POST', body: new ReadableStream({ cancel }) });

    const response = await router.fetchObject('different-app', className, objectId, request);

    expect(response.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('clones the RPC result before disposing the upstream result', async () => {
    const { router, rpcCall } = setupRouter();
    const data = { rows: [{ id: 1 }], bytes: new Uint8Array([2, 3]) };
    const dispose = vi.fn(() => { data.rows[0].id = 9; });
    Object.defineProperty(data, Symbol.dispose, { value: dispose });
    rpcCall.mockResolvedValue({ ok: true, value: data });

    const result = await router.rpcObject(appId, className, objectId, 'read', []);

    expect(result).not.toBe(data);
    expect(result).toEqual({ rows: [{ id: 1 }], bytes: new Uint8Array([2, 3]) });
    expect(Object.getOwnPropertySymbols(result as object)).not.toContain(Symbol.dispose);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps a live RPC stream with the reply', async () => {
    const { router, rpcCall } = setupRouter();
    const body = new Response('rpc stream').body!;
    const dispose = vi.fn();
    const data = Object.defineProperty({ body }, Symbol.dispose, { value: dispose });
    rpcCall.mockResolvedValue({ ok: true, value: data });

    const result = await router.rpcObject(appId, className, objectId, 'read', []);

    expect(result).toBe(data);
    expect(dispose).not.toHaveBeenCalled();
    await expect(new Response(body).text()).resolves.toBe('rpc stream');
  });
});

describe('TenantObjectSupervisorDO warm facets', () => {
  const batchSize = 20;
  const dynamicAccess = { org_id: bundle.orgId, is_public: true, runtime_mode: 'dynamic' } as const;

  function largeBundle(sha = bundleSha): DynamicWorkerBundleRecord {
    return {
      ...bundle,
      bundleSha: sha,
      modules: {
        'index.js': { name: 'index.js', type: 'js', content: `export default {}; /*${' '.repeat(3 * 1024 * 1024)}*/` },
      },
    };
  }

  function request(key?: string): Request {
    const headers = new Headers({
      'x-chiridion-app-id': appId,
      'x-chiridion-do-class': className,
      'x-chiridion-do-id': objectId,
    });
    if (key) headers.set('x-chiridion-bundle-key', key);
    return new Request('https://migration-test.example', { headers });
  }

  beforeEach(() => {
    clearBundleStoreCachesForTest();
    // Force every bundle load that bypasses the heap LRU to read from R2.
    vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => {} } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['KV', 'no KV'])('loads a large bundle once across cold and warm concurrent requests with %s', async (source) => {
    const { supervisor, facet, r2Get, loaderGet, startFacet, setAppAccessInfo } = setup(undefined, { record: largeBundle() });
    const key = source === 'no KV' ? bundleR2Key : undefined;
    if (source === 'KV') {
      setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    }

    const batch = () => Promise.all(Array.from({ length: batchSize }, () => supervisor.fetch(request(key))));
    for (const response of await batch()) expect(response.status).toBe(200);
    expect(r2Get).toHaveBeenCalledExactlyOnceWith(bundleR2Key);
    expect(loaderGet).toHaveBeenCalledTimes(1);

    const [warmResponses, result] = await Promise.all([batch(), supervisor.rpcCall(identity, 'read', []), supervisor.alarm()]);

    for (const response of warmResponses) expect(response.status).toBe(200);
    expect(result).toBe('rpc');
    expect(facet.fetch).toHaveBeenCalledTimes(batchSize * 2);
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(1);
    expect(r2Get).toHaveBeenCalledExactlyOnceWith(bundleR2Key);
    expect(loaderGet).toHaveBeenCalledTimes(1);
    expect(startFacet).toHaveBeenCalledExactlyOnceWith(className);
  });

  it('rotates a warm facet once for a new bundle key and once for a new env version', async () => {
    const getAppEnvVarsForDeploy = vi.fn(async () => [{ key: 'APP_SETTING', value: 'initial', isSecret: false }]);
    const { supervisor, workerCodes, abortFacet, startFacet, bundleBodies, r2Get, loaderGet, setAppAccessInfo } = setup(undefined, {
      record: largeBundle(),
      getAppEnvVarsForDeploy,
    });
    const nextBundle = largeBundle('0123456789abcdef');
    const nextKey = dynamicBundleObjectKey(appId, nextBundle.bundleSha);
    bundleBodies.set(nextKey, JSON.stringify(nextBundle));
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha, env_version: 1 });

    expect((await supervisor.fetch(request())).status).toBe(200);
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: nextKey, bundle_sha: nextBundle.bundleSha, env_version: 1 });
    const rotated = await Promise.all(Array.from({ length: batchSize }, () => supervisor.fetch(request())));
    for (const response of rotated) expect(response.status).toBe(200);
    expect(abortFacet).toHaveBeenCalledExactlyOnceWith('main', expect.any(Error));
    expect(r2Get.mock.calls).toEqual([[bundleR2Key], [nextKey]]);
    expect(loaderGet).toHaveBeenCalledTimes(2);

    getAppEnvVarsForDeploy.mockResolvedValue([{ key: 'APP_SETTING', value: 'updated', isSecret: false }]);
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: nextKey, bundle_sha: nextBundle.bundleSha, env_version: 2 });
    expect((await supervisor.fetch(request())).status).toBe(200);
    expect((await supervisor.fetch(request())).status).toBe(200);

    expect(r2Get.mock.calls).toEqual([[bundleR2Key], [nextKey], [nextKey]]);
    expect(loaderGet).toHaveBeenCalledTimes(3);
    expect(abortFacet).toHaveBeenCalledTimes(2);
    expect(startFacet).toHaveBeenCalledTimes(3);
    expect([...workerCodes.values()].map(({ env }) => (env as { APP_SETTING: string }).APP_SETTING))
      .toEqual(['initial', 'initial', 'updated']);
  });

  it('keeps a warm facet after repeated quota reports and only resets for an explicit operator abort', async () => {
    const { supervisor, abortFacet, startFacet, r2Get, loaderGet, setAppAccessInfo } = setup(undefined, { record: largeBundle(), quotaMode: 'enforce' });
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });

    expect((await supervisor.fetch(request())).status).toBe(200);
    await supervisor.reportQuotaTrip('event_rows_written', 10_000, 10_001, 1);
    expect((await supervisor.fetch(request())).status).toBe(200);
    expect(abortFacet).not.toHaveBeenCalled();
    expect(loaderGet).toHaveBeenCalledTimes(1);

    await supervisor.reportQuotaTrip('event_rows_written', 10_000, 10_002, 2);
    expect(abortFacet).not.toHaveBeenCalled();
    expect((await supervisor.fetch(request())).status).toBe(200);
    expect(startFacet).toHaveBeenCalledTimes(1);
    expect(r2Get).toHaveBeenCalledTimes(1);
    expect(loaderGet).toHaveBeenCalledTimes(1);

    await supervisor.abortFacet('operator restart');
    expect(abortFacet).toHaveBeenLastCalledWith('main', new Error('operator restart'));
    expect((await supervisor.fetch(request())).status).toBe(200);
    expect(startFacet).toHaveBeenCalledTimes(2);
    expect(r2Get).toHaveBeenCalledTimes(2);
    expect(loaderGet).toHaveBeenCalledTimes(2);
  });

  it('runs the redeployed bundle from an alarm-only wakeup instead of the key pinned in its identity', async () => {
    const { supervisor, createSupervisor, facet, abortFacet, bundleBodies, r2Get, loaderGet, setAppAccessInfo } = setup(undefined, { record: largeBundle() });
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    // The caller's isolate reports the bundle it was booted from; the identity pins it.
    expect((await supervisor.fetch(request(bundleR2Key))).status).toBe(200);
    expect(r2Get.mock.calls).toEqual([[bundleR2Key]]);

    const nextBundle = largeBundle('0123456789abcdef');
    const nextKey = dynamicBundleObjectKey(appId, nextBundle.bundleSha);
    bundleBodies.set(nextKey, JSON.stringify(nextBundle));
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: nextKey, bundle_sha: nextBundle.bundleSha });

    await supervisor.alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(1);
    expect(abortFacet).toHaveBeenCalledExactlyOnceWith('main', expect.any(Error));
    expect(r2Get.mock.calls).toEqual([[bundleR2Key], [nextKey]]);
    expect(loaderGet).toHaveBeenCalledTimes(2);
    expect(loaderGet.mock.calls[1]![0]).toContain(nextBundle.bundleSha);

    // A cold isolate that only has the stored identity converges on KV too
    // (it re-reads the current bundle once; the old key is never touched again).
    const cold = createSupervisor();
    await cold.alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(2);
    expect(r2Get.mock.calls).toEqual([[bundleR2Key], [nextKey], [nextKey]]);

    // A warm caller still on the old bundle does not drag the DO back.
    expect((await cold.fetch(request(bundleR2Key))).status).toBe(200);
    expect(r2Get.mock.calls).toEqual([[bundleR2Key], [nextKey], [nextKey]]);
    expect(abortFacet).toHaveBeenCalledTimes(1);
  });

  it('refuses HTTP, RPC and alarms for an app the usage guard suspended, then resumes when lifted', async () => {
    const { supervisor, facet, setAlarm, setAppAccessInfo } = setup(undefined, { record: largeBundle() });
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    expect((await supervisor.fetch(request(bundleR2Key))).status).toBe(200);
    const fetchesBefore = facet.fetch.mock.calls.length;

    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha, usage_guard_status: 'suspended' });
    const blocked = await supervisor.fetch(request(bundleR2Key));
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get('X-CamelAI-App-Status')).toBe('suspended');
    await expect(supervisor.rpcCall(identity, 'read', [])).rejects.toThrow('suspended by the usage guard');
    const alarmsBefore = facet.__chiridionRunAlarm.mock.calls.length;
    await supervisor.alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(alarmsBefore);
    expect(facet.fetch).toHaveBeenCalledTimes(fetchesBefore);
    expect(facet.__chiridionCallMethod).not.toHaveBeenCalled();
    // The alarm chain is kept alive for when the suspension lifts.
    expect(setAlarm).toHaveBeenCalledTimes(1);

    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha, usage_guard_status: 'probation' });
    expect((await supervisor.fetch(request(bundleR2Key))).status).toBe(200);
    await supervisor.alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(alarmsBefore + 1);
  });

  it('re-homes a streamed facet RPC result before returning it over RPC', async () => {
    const { supervisor, facet, backgroundTasks, setAppAccessInfo } = setup();
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    const stream = new Response('facet stream').body!;
    facet.__chiridionCallMethod.mockResolvedValueOnce(stream as never);

    const result = await supervisor.rpcCall(identity, 'read', []);

    expect(result).toBeInstanceOf(ReadableStream);
    expect(result).not.toBe(stream);
    expect(backgroundTasks).toHaveLength(1);
    await expect(new Response(result as ReadableStream).text()).resolves.toBe('facet stream');
  });

  it('starts a fresh facet when the platform drops the prior mount', async () => {
    const { supervisor, abortFacet, startFacet, r2Get, loaderGet, setAppAccessInfo } = setup(undefined, { record: largeBundle() });
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    expect((await supervisor.fetch(request())).status).toBe(200);

    abortFacet('main', new Error('Facet disconnected'));

    await expect(supervisor.rpcCall(identity, 'read', [])).resolves.toBe('rpc');
    expect(startFacet).toHaveBeenCalledTimes(2);
    expect(r2Get).toHaveBeenCalledTimes(2);
    expect(loaderGet).toHaveBeenCalledTimes(2);
  });

  it('returns the missing-bundle response if a restart cannot find the artifact', async () => {
    const { supervisor, bundleBodies, loaderGet, setAppAccessInfo } = setup(undefined, { record: largeBundle() });
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    expect((await supervisor.fetch(request())).status).toBe(200);
    await supervisor.abortFacet('operator restart');
    bundleBodies.delete(bundleR2Key);

    const response = await supervisor.fetch(request());
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Worker bundle not found');
    await expect(supervisor.rpcCall(identity, 'read', [])).rejects.toThrow(`Worker bundle not found: ${appId}`);
    await expect(supervisor.alarm()).resolves.toBeUndefined();
    expect(loaderGet).toHaveBeenCalledTimes(1);
  });

  it('recovers on the next request after exhausting bundle read retries during env rotation', async () => {
    const getAppEnvVarsForDeploy = vi.fn(async () => [{ key: 'APP_SETTING', value: 'initial', isSecret: false }]);
    const { supervisor, startFacet, r2Get, loaderGet, setAppAccessInfo } = setup(undefined, {
      record: largeBundle(),
      getAppEnvVarsForDeploy,
    });
    const accessInfo = { ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha };
    setAppAccessInfo({ ...accessInfo, env_version: 1 });
    expect((await supervisor.fetch(request())).status).toBe(200);

    getAppEnvVarsForDeploy.mockResolvedValue([{ key: 'APP_SETTING', value: 'updated', isSecret: false }]);
    setAppAccessInfo({ ...accessInfo, env_version: 2 });
    const originalError = new Error('get: We encountered an internal error. Please try again. (10001)');
    const laterError = new Error('get: We encountered an internal error. Please try again. (10001)');
    r2Get.mockRejectedValueOnce(originalError).mockRejectedValueOnce(laterError).mockRejectedValueOnce(laterError);

    await expect(supervisor.fetch(request())).rejects.toBe(originalError);
    expect(loaderGet).toHaveBeenCalledTimes(1);

    const recovered = await Promise.all(Array.from({ length: batchSize }, () => supervisor.fetch(request())));
    for (const response of recovered) expect(response.status).toBe(200);
    expect(r2Get.mock.calls).toEqual(Array.from({ length: 5 }, () => [bundleR2Key]));
    expect(loaderGet).toHaveBeenCalledTimes(2);
    expect(startFacet).toHaveBeenCalledTimes(2);
  });

  it('shares a bundle read when a newer env supersedes a facet that is still starting', async () => {
    const getAppEnvVarsForDeploy = vi.fn(async () => [{ key: 'APP_SETTING', value: 'initial', isSecret: false }]);
    const { supervisor, abortFacet, workerCodes, r2Get, loaderGet, setAppAccessInfo } = setup(undefined, {
      record: largeBundle(),
      getAppEnvVarsForDeploy,
    });
    const accessInfo = { ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha };
    setAppAccessInfo({ ...accessInfo, env_version: 1 });
    expect((await supervisor.fetch(request())).status).toBe(200);

    const readBundle = r2Get.getMockImplementation()!;
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    r2Get.mockImplementationOnce(async (key) => {
      readStarted.resolve();
      await releaseRead.promise;
      return readBundle(key);
    });

    getAppEnvVarsForDeploy.mockResolvedValue([{ key: 'APP_SETTING', value: 'intermediate', isSecret: false }]);
    setAppAccessInfo({ ...accessInfo, env_version: 2 });
    const superseded = Promise.allSettled([supervisor.fetch(request())]);
    await readStarted.promise;

    getAppEnvVarsForDeploy.mockResolvedValue([{ key: 'APP_SETTING', value: 'latest', isSecret: false }]);
    setAppAccessInfo({ ...accessInfo, env_version: 3 });
    const latest = supervisor.fetch(request());
    try {
      await vi.waitFor(() => expect(abortFacet).toHaveBeenCalledTimes(2));
    } finally {
      releaseRead.resolve();
    }

    expect((await superseded)[0]?.status).toBe('rejected');
    expect((await latest).status).toBe(200);
    expect(r2Get.mock.calls).toEqual([[bundleR2Key], [bundleR2Key]]);
    expect(loaderGet).toHaveBeenCalledTimes(2);
    expect([...workerCodes.values()].map(({ env }) => (env as { APP_SETTING: string }).APP_SETTING))
      .toEqual(['initial', 'latest']);
  });
});

describe('read-only verification rollout isolation', () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => vi.restoreAllMocks());

  it('keeps an unrelated app on the original facet key without replacing its warm facet', async () => {
    const { edgeFetch, supervisor, startFacet, abortFacet, workerCodes } = setup('dynamic');
    const originalKey = `${bundleR2Key}:${bundleSha}:0:unlimited:dynamic:0`;
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(Reflect.get(supervisor, 'activeFacetConfig')).toEqual({ key: originalKey });
    const originalWorkerIds = [...workerCodes.keys()];
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(Reflect.get(supervisor, 'activeFacetConfig')).toEqual({ key: originalKey });
    expect([...workerCodes.keys()]).toEqual(originalWorkerIds);
    expect(startFacet).toHaveBeenCalledTimes(1);
    expect(abortFacet).not.toHaveBeenCalled();
  });
});

describe('Dynamic Workers per-app CPU policy', () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => vi.restoreAllMocks());

  function cpuLimits(workerCodes: Map<string, WorkerLoaderWorkerCode>, prefix: string): Array<number | undefined> {
    return [...workerCodes]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, code]) => {
        const limits = (code as WorkerLoaderWorkerCode & { limits?: { cpuMs?: number } }).limits;
        if (limits === undefined) expect(code).not.toHaveProperty('limits');
        else expect(limits.cpuMs).toBeTypeOf('number');
        return limits?.cpuMs;
      });
  }

  it.each([
    { script: appId, revision: '' },
    { script: 'telegram-loop-bot--hypcaq', revision: '' },
  ])('preserves main-format keys and the warm facet for unlisted $script', async ({ script, revision }) => {
    const { edgeFetch, supervisor, env, workerCodes, abortFacet, startFacet, values } = setup(undefined, {
      record: { ...bundle, appId: script, dispatchScriptName: script },
    });
    env.USER_APP_CPU_MS_OVERRIDES = 'other-test--acme=0';
    if (revision) values.set('__chiridion_meta:wrapper_revision', revision);
    // Freeze the key format from main before CPU overrides were introduced.
    // This fixture has no tier metadata, so main resolves it to exempt/unlimited.
    const mainHttpId = `http:${script}:${bundleSha}:0:exempt:unlimited:t0:dynamic${revision}`;
    const mainDoId = `do:${script}:${className}:${objectId}:${bundleSha}:0:exempt:unlimited:t0:dynamic${revision}`;
    const mainFacetKey = `${dynamicBundleObjectKey(script, bundleSha)}:${bundleSha}:0:unlimited:dynamic:0${revision}`;

    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect([...workerCodes.keys()]).toEqual([mainHttpId, mainDoId]);
    expect(Reflect.get(supervisor, 'activeFacetConfig')).toEqual({ key: mainFacetKey });

    // Model a facet retained from main. The first request after this deploy must
    // reattach it without aborting it or loading a second worker identity.
    Reflect.set(supervisor, 'activeFacetConfig', { key: mainFacetKey });
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(abortFacet).not.toHaveBeenCalled();
    expect(startFacet).toHaveBeenCalledTimes(1);
    expect([...workerCodes.keys()]).toEqual([mainHttpId, mainDoId]);
  });

  it.each([
    { name: 'inherited default', defaultCpu: undefined, overrides: undefined, expected: undefined },
    { name: 'ignored global default', defaultCpu: '22000', overrides: undefined, expected: undefined },
    { name: 'positive exact app override', defaultCpu: '22000', overrides: `${appId}=45000`, expected: 45_000 },
    { name: 'zero app override', defaultCpu: '22000', overrides: `${appId}=0`, expected: 300_000 },
    { name: 'ignored zero global default', defaultCpu: '0', overrides: undefined, expected: undefined },
    { name: 'override above the platform maximum', defaultCpu: '22000', overrides: `${appId}=600000`, expected: 300_000 },
    { name: 'different organization', defaultCpu: '22000', overrides: 'migration-test--other=0', expected: undefined },
    { name: 'different script in the same organization', defaultCpu: '22000', overrides: 'other-test--acme=0', expected: undefined },
  ])('preserves the $name CPU policy for both fetch and facet workers', async ({ defaultCpu, overrides, expected }) => {
    const { edgeFetch, env, workerCodes } = setup();
    env.USER_APP_CPU_MS = defaultCpu;
    env.USER_APP_CPU_MS_OVERRIDES = overrides;

    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);

    expect(cpuLimits(workerCodes, 'http:')).toEqual([expected]);
    expect(cpuLimits(workerCodes, 'do:')).toEqual([expected]);
  });

  it('replaces warm fetch and facet workers only when their resolved CPU budget changes', async () => {
    const { edgeFetch, env, workerCodes, abortFacet, startFacet, loaderGet } = setup();
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    const inheritedIds = [...workerCodes.keys()];
    expect(cpuLimits(workerCodes, 'http:')).toEqual([undefined]);
    expect(cpuLimits(workerCodes, 'do:')).toEqual([undefined]);

    env.USER_APP_CPU_MS_OVERRIDES = `${appId}=45000`;
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(abortFacet).toHaveBeenCalledExactlyOnceWith('main', expect.any(Error));
    expect(startFacet).toHaveBeenCalledTimes(2);

    // Global defaults, unrelated overrides and formatting changes must not restart this app.
    env.USER_APP_CPU_MS_OVERRIDES = `other-test--acme=0,\n ${appId}=45000`;
    env.USER_APP_CPU_MS = '30000';
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(abortFacet).toHaveBeenCalledTimes(1);
    expect(startFacet).toHaveBeenCalledTimes(2);

    env.USER_APP_CPU_MS_OVERRIDES = `${appId}=0`;
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(abortFacet).toHaveBeenCalledTimes(2);
    expect(startFacet).toHaveBeenCalledTimes(3);
    expect(cpuLimits(workerCodes, 'http:')).toEqual([undefined, 45_000, 300_000]);
    expect(cpuLimits(workerCodes, 'do:')).toEqual([undefined, 45_000, 300_000]);

    env.USER_APP_CPU_MS_OVERRIDES = 'other-test--acme=0';
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(abortFacet).toHaveBeenCalledTimes(3);
    expect(startFacet).toHaveBeenCalledTimes(4);
    expect(loaderGet.mock.calls.slice(-2).map(([key]) => key)).toEqual(inheritedIds);
    expect(cpuLimits(workerCodes, 'http:')).toEqual([undefined, 45_000, 300_000]);
    expect(cpuLimits(workerCodes, 'do:')).toEqual([undefined, 45_000, 300_000]);
  });

  it('applies a changed CPU override on an alarm-only wakeup after an RPC mounted the facet', async () => {
    const { supervisor, env, workerCodes, facet, abortFacet, setAppAccessInfo } = setup();
    setAppAccessInfo({
      org_id: bundle.orgId,
      is_public: true,
      runtime_mode: 'dynamic',
      bundle_r2_key: bundleR2Key,
      bundle_sha: bundleSha,
    });
    await expect(supervisor.rpcCall(identity, 'read', [])).resolves.toBe('rpc');
    env.USER_APP_CPU_MS_OVERRIDES = `${appId}=0`;

    await supervisor.alarm();
    await supervisor.alarm();

    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(2);
    expect(abortFacet).toHaveBeenCalledExactlyOnceWith('main', expect.any(Error));
    expect(cpuLimits(workerCodes, 'do:')).toEqual([undefined, 300_000]);
    expect(cpuLimits(workerCodes, 'http:')).toEqual([]);
  });
});

describe('Migration importer verification', () => {
  it('supports the verification queries against real Durable Object SQLite storage', async () => {
    const stub = testEnv.ORG.get(testEnv.ORG.idFromName('migration-importer-verification-sql'));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('CREATE TABLE migration_verification (id INTEGER PRIMARY KEY AUTOINCREMENT)');
      state.storage.sql.exec('INSERT INTO migration_verification (id) VALUES (9)');
      state.storage.sql.exec('DELETE FROM migration_verification');
      expect([...state.storage.sql.exec('PRAGMA quick_check').raw()]).toEqual([['ok']]);
      expect(state.storage.sql.exec("SELECT name, seq FROM sqlite_sequence WHERE name = 'migration_verification'").one())
        .toEqual({ name: 'migration_verification', seq: 9 });
    });
  });

  it.each([
    { quickCheck: ['ok'], expectedStatus: 200, integrityOk: true, extraTable: false },
    { quickCheck: ['*** in database main ***', 'Page 4 is corrupt'], expectedStatus: 500, integrityOk: false, extraTable: false },
    { quickCheck: ['ok'], expectedStatus: 200, integrityOk: true, extraTable: true },
  ])('executes quick_check and returns stored sequences ($expectedStatus, extra table $extraTable)', async ({ quickCheck, expectedStatus, integrityOk, extraTable }) => {
    const runnerSource = `
      import { WorkerEntrypoint } from 'cloudflare:workers';
      import { ChiridionMigrationImporterDO } from './importer.js';
      export class ImporterVerificationTest extends WorkerEntrypoint {
        async run(quickCheck, extraTable) {
          const statements = [];
          const sql = { exec(query, ...bindings) {
            statements.push(query);
            let rows = [];
            if (query.startsWith('SELECT count(*)')) rows = [{ c: 2 }];
            else if (query.includes("AND name NOT GLOB 'sqlite_*'")) rows = extraTable ? [{ name: 'rows' }, { name: 'stale' }] : [{ name: 'rows' }];
            else if (query.startsWith('SELECT name FROM sqlite_master')) rows = [{ name: 'sqlite_sequence' }];
            else if (query.startsWith('SELECT name, seq FROM sqlite_sequence')) rows = [{ name: 'rows', seq: 12 }];
            else if (query === 'PRAGMA quick_check') rows = quickCheck.map(value => ({ quick_check: value }));
            else if (!query.startsWith('PRAGMA defer_foreign_keys') && !query.startsWith('INSERT INTO sqlite_sequence') && !query.startsWith('UPDATE sqlite_sequence')) {
              throw new Error('Unexpected SQL ' + query);
            }
            return { toArray: () => rows, one: () => rows[0], raw: () => rows.map(row => Object.values(row)) };
          }};
          const storage = { sql, transactionSync: (fn) => fn(), list: async () => new Map() };
          const response = await ChiridionMigrationImporterDO.prototype.fetch.call({ ctx: { storage } }, new Request('https://import.internal/__import/finalize', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ schema: [{ type: 'table', name: 'rows' }], tables: [{ name: 'rows' }], sqliteSequence: [{ name: 'rows', seq: 9 }], kvEntries: [] }),
          }));
          return { status: response.status, body: await response.json(), statements };
        }
      }
    `;
    const loader = testEnv.CODE_MODE_LOADER as WorkerLoader & { load(code: WorkerLoaderWorkerCode): WorkerStub };
    const worker = loader.load({
      compatibilityDate: '2026-07-13',
      mainModule: 'runner.js',
      modules: { 'importer.js': { js: MIGRATION_IMPORTER_FACET_SOURCE }, 'runner.js': { js: runnerSource } },
      globalOutbound: null,
    });
    const runner = worker.getEntrypoint('ImporterVerificationTest') as unknown as {
      run(results: string[], extraTable: boolean): Promise<{ status: number; body: { integrityOk: boolean; integrityResults: string[]; sqliteSequence: Array<{ name: string; seq: number }>; tableCounts: Record<string, number> }; statements: string[] }>;
    };
    const result = await runner.run(quickCheck, extraTable);
    expect(result.status).toBe(expectedStatus);
    expect(result.body.integrityOk).toBe(integrityOk);
    expect(result.body.integrityResults).toEqual(quickCheck);
    // Deliberately differs from input seq=9, proving that finalize returns read-back values.
    expect(result.body.sqliteSequence).toEqual([{ name: 'rows', seq: 12 }]);
    expect(result.statements).toContain('PRAGMA quick_check');
    expect(result.statements).toContain('SELECT name, seq FROM sqlite_sequence ORDER BY name');
    expect(result.body.tableCounts).toEqual(extraTable ? { rows: 2, stale: 2 } : { rows: 2 });
  });
});

describe('Dynamic Workers DO migration gate', () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => vi.restoreAllMocks());

  function completedImportFixture() {
    const fixture = setup('wfp');
    const table = { name: 'rows', rowCount: 2, hasRowid: true, primaryKeyColumns: ['id'], columns: ['id'] };
    const freeze = {
      ok: true, hexId: 'a'.repeat(64), databaseSize: 512, alarmMs: null as number | null, kvCount: 0,
      sqliteSequence: [{ name: 'rows', seq: 9 }], tables: [table],
      schema: [{ type: 'table', name: 'rows', tblName: 'rows', sql: 'CREATE TABLE rows (id INTEGER PRIMARY KEY AUTOINCREMENT)' }],
    };
    const finalized = { ok: true, integrityOk: true, sqliteSequence: [{ name: 'rows', seq: 9 }], kvCount: 0, tableCounts: { rows: 2 } };
    fixture.importerFetch.mockImplementation(async (request) =>
      Response.json(new URL(request.url).pathname === '/__import/finalize' ? finalized : { ok: true }),
    );
    fixture.sourceFetch.mockImplementation(async (request) => {
      switch (new URL(request.url).pathname) {
        case '/__migrate/freeze': return Response.json(freeze);
        case '/__migrate/export-sql': return Response.json({ table: 'rows', columns: ['id'], hasRowid: true, rows: [{ rowid: 1, values: [1] }, { rowid: 2, values: [2] }], done: true });
        case '/__migrate/export-kv': return Response.json({ entries: [], done: true });
        case '/__migrate/verify-counts': return Response.json({ ...freeze, alarmMs: null, tableCounts: { rows: 2 }, frozen: true });
        default: throw new Error(`Unexpected source request ${request.url}`);
      }
    });
    return { ...fixture, freeze, finalized };
  }

  async function fetchFreeze(supervisor: unknown, objectId = identity.objectId) {
    return (supervisor as {
      fetchWfpShim(script: string, className: string, objectId: string, path: string): Promise<unknown>;
    }).fetchWfpShim(identity.dispatchScriptName, identity.className, objectId, '/__migrate/freeze');
  }

  it('preserves a specific source auth failure and does not retry or read its body', async () => {
    const { supervisor, sourceFetch, values } = completedImportFixture();
    const response = new Response('private-tenant-data', { status: 503, headers: {
      'x-chiridion-shim-version': '2',
      'x-chiridion-shim-error-code': 'WFP_AUTH_SIGNATURE_MISMATCH',
      'x-chiridion-shim-phase': 'auth',
    } });
    const readText = vi.spyOn(response, 'text');
    const readJson = vi.spyOn(response, 'json');
    sourceFetch.mockResolvedValue(response);
    await expect(supervisor.migrateFromWfpShim(identity, { force: true })).rejects.toMatchObject({
      code: 'WFP_AUTH_SIGNATURE_MISMATCH', phase: 'auth', retryable: false,
    });
    expect(sourceFetch).toHaveBeenCalledOnce();
    expect(readText).not.toHaveBeenCalled();
    expect(readJson).not.toHaveBeenCalled();
    expect(values.has('__chiridion_migration_verification')).toBe(false);
  });

  it.each([
    { version: '2', body: '{}', code: 'WFP_FREEZE_PAYLOAD_INVALID' },
    { version: '2', body: 'private-invalid-json', code: 'WFP_FREEZE_PAYLOAD_INVALID' },
    { version: undefined, body: '{}', code: 'WFP_DO_UNVERSIONED_RESPONSE' },
    { version: undefined, body: 'private-invalid-json', code: 'WFP_DO_UNVERSIONED_RESPONSE' },
  ])('classifies invalid freeze payload without source text ($code)', async ({ version, body, code }) => {
    const { supervisor, sourceFetch } = completedImportFixture();
    sourceFetch.mockResolvedValue(new Response(body, { headers: version ? { 'x-chiridion-shim-version': version } : {} }));
    await expect(fetchFreeze(supervisor)).rejects.toMatchObject({ code });
  });

  it.each([
    { status: 404, code: 'WFP_DO_NOT_READY' },
    { status: 405, code: 'WFP_DO_NOT_READY' },
    { status: 503, code: 'WFP_DO_HTTP_ERROR' },
  ])('distinguishes old object HTTP $status at freeze', async ({ status, code }) => {
    const { supervisor, sourceFetch } = completedImportFixture();
    sourceFetch.mockResolvedValue(new Response('private-tenant-data', { status }));
    await expect(fetchFreeze(supervisor)).rejects.toMatchObject({ code });
  });

  it('rejects unknown versioned error metadata without returning its text', async () => {
    const { supervisor, sourceFetch } = completedImportFixture();
    sourceFetch.mockResolvedValue(new Response('private-tenant-body', { status: 503, headers: {
      'x-chiridion-shim-version': '2', 'x-chiridion-shim-error-code': 'private-tenant-code',
      'x-chiridion-shim-phase': 'private-tenant-phase',
    } }));
    await expect(fetchFreeze(supervisor)).rejects.toMatchObject({
      code: 'WFP_DO_HTTP_ERROR', sourceHttpStatus: 503, responseKind: 'non_json', shimVersion: 2,
    });
  });

  it('rejects a freeze response belonging to a different source hex before import', async () => {
    const { supervisor, sourceFetch, freeze } = completedImportFixture();
    sourceFetch.mockResolvedValue(Response.json({ ...freeze, hexId: 'b'.repeat(64) }, { headers: { 'x-chiridion-shim-version': '2' } }));
    await expect(fetchFreeze(supervisor, 'a'.repeat(64))).rejects.toMatchObject({ code: 'WFP_FREEZE_IDENTITY_MISMATCH', retryable: false });
  });

  it.each([
    ['Handler does not export a fetch', 'WFP_DO_NOT_READY'],
    ['Worker exceeded memory limit private-context', 'WFP_DO_MEMORY_LIMIT'],
    ['Durable Object reset private-context', 'WFP_DO_RUNTIME_RESET'],
  ])('classifies source dispatch rejection without source text (%s)', async (message, code) => {
    const { supervisor, sourceFetch } = completedImportFixture();
    sourceFetch.mockRejectedValue(new Error(message));
    await expect(fetchFreeze(supervisor)).rejects.toMatchObject({ code });
  });

  it('prefetches only one page while importing, and checkpoints only verified rows', async () => {
    const { supervisor, sourceFetch, importerFetch, values } = completedImportFixture();
    const source = sourceFetch.getMockImplementation()!;
    const importer = importerFetch.getMockImplementation()!;
    const nextStarted = Promise.withResolvers<void>();
    const imported: number[] = [];
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== '/__migrate/export-sql') return source(request);
      expect(url.searchParams.get('limit')).toBe('10000');
      expect(url.searchParams.get('maxBytes')).toBe(String(4 * 1024 * 1024));
      const second = url.searchParams.get('afterRowid') === '1';
      if (second) nextStarted.resolve();
      return Response.json({ table: 'rows', columns: ['id'], hasRowid: true,
        rows: [{ rowid: second ? 2 : 1, values: [second ? 2 : 1] }],
        nextCursor: second ? null : 1, done: second });
    });
    importerFetch.mockImplementation(async (request) => {
      if (new URL(request.url).pathname !== '/__import/rows') return importer(request);
      const body = await request.json() as { rows: Array<{ rowid: number }> };
      if (body.rows[0]!.rowid === 1) {
        await nextStarted.promise; // Deadlocks if fetching and writing are serial.
        expect(values.get('__chiridion_migration_checkpoint')).toMatchObject({
          cursor: Number.MIN_SAFE_INTEGER, inflight: 'sql', streamedRowCounts: { rows: 0 },
        });
      }
      imported.push(body.rows[0]!.rowid);
      return Response.json({ ok: true, inserted: 1 });
    });
    await expect(supervisor.migrateFromWfpShim(identity)).resolves.toMatchObject({ status: 'migrated' });
    expect(imported).toEqual([1, 2]);
    expect(sourceFetch.mock.calls.filter(([request]) => new URL(request.url).pathname.endsWith('/export-sql'))).toHaveLength(2);
  });

  it('cancels an unused prefetch at the chunk boundary and resumes from committed rows', async () => {
    const { supervisor, createSupervisor, sourceFetch, importerFetch, values } = completedImportFixture();
    const incidentApp = 'spinback--j7ao5f';
    const incidentIdentity = { ...identity, dispatchScriptName: incidentApp, supervisorKey: `${incidentApp}:${className}:${objectId}` };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const source = sourceFetch.getMockImplementation()!;
    const importer = importerFetch.getMockImplementation()!;
    const epoch = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch);
    const nextStarted = Promise.withResolvers<void>();
    let cancelled = false;
    let resumed = false;
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== '/__migrate/export-sql') return source(request);
      const second = url.searchParams.get('afterRowid') === '1';
      if (second && !resumed) {
        nextStarted.resolve();
        return new Promise<Response>((_resolve, reject) => request.signal.addEventListener('abort', () => {
          cancelled = true;
          reject(new Error('Prefetch aborted'));
        }, { once: true }));
      }
      return Response.json({ table: 'rows', columns: ['id'], hasRowid: true,
        rows: [{ rowid: second ? 2 : 1, values: [second ? 2 : 1] }],
        nextCursor: second ? null : 1, done: second });
    });
    importerFetch.mockImplementation(async (request) => {
      if (new URL(request.url).pathname !== '/__import/rows') return importer(request);
      if (!resumed) {
        await nextStarted.promise;
        clock.mockReturnValue(epoch + 5_000);
      }
      return Response.json({ ok: true, inserted: 1 });
    });
    await expect(supervisor.migrateFromWfpShim(incidentIdentity, { budgetMs: 5_000 })).resolves.toMatchObject({
      status: 'in_progress', progress: { rowsCopied: 1 },
    });
    expect(cancelled).toBe(true);
    expect(values.get('__chiridion_migration_checkpoint')).toMatchObject({ cursor: 1, streamedRowCounts: { rows: 1 } });
    const diagnostics = log.mock.calls.filter(([event]) => event === 'tenant_router_diagnostic').map(([, record]) => record as {
      phase: string; traceId: string; elapsedMs: number; traceElapsedMs: number;
      appHash: string; classHash: string; objectHash: string;
    });
    expect(diagnostics.filter(({ phase }) => phase.startsWith('prefetch.')).map(({ phase, elapsedMs, traceElapsedMs }) => ({
      phase, elapsedMs, traceElapsedMs,
    }))).toEqual([
      { phase: 'prefetch.schedule', elapsedMs: 0, traceElapsedMs: 0 },
      { phase: 'prefetch.cancel.before', elapsedMs: 5_000, traceElapsedMs: 5_000 },
      { phase: 'prefetch.cancel.after', elapsedMs: 5_000, traceElapsedMs: 5_000 },
      { phase: 'prefetch.settle.before', elapsedMs: 5_000, traceElapsedMs: 5_000 },
      { phase: 'prefetch.settle.after', elapsedMs: 5_000, traceElapsedMs: 5_000 },
    ]);
    expect(new Set(diagnostics.map(({ traceId }) => traceId)).size).toBe(1);
    expect(diagnostics.find(({ phase }) => phase === 'prefetch.schedule')).toMatchObject({
      tableHash: expect.stringMatching(/^[0-9a-f]{24}$/),
    });
    for (const record of diagnostics) {
      expect(record.appHash).toMatch(/^[0-9a-f]{24}$/);
      expect(record.classHash).toMatch(/^[0-9a-f]{24}$/);
      expect(record.objectHash).toMatch(/^[0-9a-f]{24}$/);
      expect(record.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(record.traceElapsedMs).toBeGreaterThanOrEqual(record.elapsedMs);
      expect(Object.values(record)).not.toContain('rows');
    }
    const serializedDiagnostics = JSON.stringify(diagnostics);
    for (const rawId of [incidentApp, className, objectId, incidentIdentity.supervisorKey, 'a'.repeat(64)]) {
      expect(serializedDiagnostics).not.toContain(rawId);
    }
    resumed = true;
    await expect(createSupervisor().migrateFromWfpShim(incidentIdentity)).resolves.toMatchObject({ status: 'migrated' });
  });

  it('retries a rejected prefetch from the next uncommitted cursor without importing the previous page again', async () => {
    const { supervisor, createSupervisor, sourceFetch, importerFetch, values } = completedImportFixture();
    const source = sourceFetch.getMockImplementation()!;
    const importer = importerFetch.getMockImplementation()!;
    const copied: number[] = [];
    let failPrefetch = true;
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== '/__migrate/export-sql') return source(request);
      const second = url.searchParams.get('afterRowid') === '1';
      if (second && failPrefetch) throw new Error('Transient prefetch failure');
      return Response.json({ table: 'rows', columns: ['id'], hasRowid: true,
        rows: [{ rowid: second ? 2 : 1, values: [second ? 2 : 1] }],
        nextCursor: second ? null : 1, done: second });
    });
    importerFetch.mockImplementation(async (request) => {
      if (new URL(request.url).pathname !== '/__import/rows') return importer(request);
      const body = await request.json() as { rows: Array<{ rowid: number }> };
      copied.push(body.rows[0]!.rowid);
      return Response.json({ ok: true, inserted: 1 });
    });
    await expect(supervisor.migrateFromWfpShim(identity)).rejects.toThrow('Transient prefetch failure');
    expect(values.get('__chiridion_migration_checkpoint')).toMatchObject({ cursor: 1, streamedRowCounts: { rows: 1 } });
    expect(copied).toEqual([1]);
    failPrefetch = false;
    await expect(createSupervisor().migrateFromWfpShim(identity)).resolves.toMatchObject({ status: 'migrated' });
    expect(copied).toEqual([1, 2]);
  });

  it('preserves retry backoff when a lazy import fails', async () => {
    const { edgeFetch, sourceFetch, setAlarm, supervisor, setAppAccessInfo } = completedImportFixture();
    setAppAccessInfo({ org_id: bundle.orgId, is_public: true, runtime_mode: 'dynamic_migrating' });
    const epoch = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    sourceFetch.mockRejectedValue(new Error('WfP unavailable'));
    expect((await edgeFetch('/fetch')).status).toBe(503);
    expect(setAlarm).toHaveBeenLastCalledWith(epoch + 1_000);
    await supervisor.alarm();
    expect(setAlarm).toHaveBeenLastCalledWith(epoch + 2_000);
  });

  it('copies all pages from an already-installed 1000-row shim', async () => {
    const { supervisor, sourceFetch, importerFetch, freeze, finalized } = completedImportFixture();
    freeze.tables[0]!.rowCount = 2501;
    finalized.tableCounts.rows = 2501;
    const source = sourceFetch.getMockImplementation()!;
    const importer = importerFetch.getMockImplementation()!;
    const copied: number[] = [];
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/__migrate/verify-counts') {
        return Response.json({ ...freeze, tableCounts: { rows: 2501 }, frozen: true });
      }
      if (url.pathname !== '/__migrate/export-sql') return source(request);
      const start = Math.max(0, Number(url.searchParams.get('afterRowid')));
      const end = Math.min(2501, start + 1000); // Old shim ignores maxBytes and caps limit.
      return Response.json({ table: 'rows', columns: ['id'], hasRowid: true,
        rows: Array.from({ length: end - start }, (_, i) => ({ rowid: start + i + 1, values: [start + i + 1] })),
        nextCursor: end, done: end === 2501 });
    });
    importerFetch.mockImplementation(async (request) => {
      if (new URL(request.url).pathname !== '/__import/rows') return importer(request);
      const body = await request.json() as { rows: Array<{ rowid: number }> };
      copied.push(...body.rows.map((row) => row.rowid));
      return Response.json({ ok: true, inserted: body.rows.length });
    });
    await expect(supervisor.migrateFromWfpShim(identity)).resolves.toMatchObject({ status: 'migrated' });
    expect(copied).toEqual(Array.from({ length: 2501 }, (_, i) => i + 1));
  });

  it('persists a freeze-based verification receipt across completion and cold starts without writing on status reads', async () => {
    const { supervisor, createSupervisor, freeze, values, facet, sourceFetch, importerFetch, setAlarm } = completedImportFixture();
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    freeze.alarmMs = startedAt - 60_000;
    await expect(supervisor.migrateFromWfpShim(identity, { force: true })).resolves.toMatchObject({ status: 'migrated' });
    expect(setAlarm).toHaveBeenCalledWith(startedAt + 1_000);
    expect(values.has('__chiridion_migration_checkpoint')).toBe(false);
    const storedBeforeRead = structuredClone([...values.entries()]);
    sourceFetch.mockClear();
    importerFetch.mockClear();
    const receipt = await createSupervisor().getMigrationStatus();
    expect(receipt).toMatchObject({
      verificationVersion: 1,
      state: { status: 'migrated' },
      checkpoint: null,
      alarmMs: startedAt + 1_000,
      verification: {
        startedAt, completedAt: startedAt,
        source: { tableCounts: { rows: 2 }, kvCount: 0, sqliteSequence: [{ name: 'rows', seq: 9 }], autoIncrementTables: ['rows'], alarmMs: freeze.alarmMs },
        target: { tableCounts: { rows: 2 }, kvCount: 0, sqliteSequence: [{ name: 'rows', seq: 9 }], integrityOk: true, alarmMs: startedAt + 1_000 },
      },
    });
    expect([...values.entries()]).toEqual(storedBeforeRead);
    expect(sourceFetch).not.toHaveBeenCalled();
    expect(importerFetch).not.toHaveBeenCalled();
    expect(facet.fetch).not.toHaveBeenCalled();
    expect(setAlarm).toHaveBeenCalledTimes(1);
    clock.mockRestore();
  });

  it('force discards a stale checkpoint and receipt before taking a new freeze', async () => {
    const { supervisor, freeze, values, sourceFetch } = completedImportFixture();
    values.set('__chiridion_meta:migration', { status: 'migrated' });
    values.set('__chiridion_migration_checkpoint', { startedAt: 1 });
    values.set('__chiridion_migration_verification', { startedAt: 1 });
    const fetchSource = sourceFetch.getMockImplementation()!;
    sourceFetch.mockImplementation(async (request) => {
      if (new URL(request.url).pathname === '/__migrate/freeze') {
        expect(values.has('__chiridion_migration_checkpoint')).toBe(false);
        expect(values.has('__chiridion_migration_verification')).toBe(false);
      }
      return fetchSource(request);
    });
    await expect(supervisor.migrateFromWfpShim(identity, { force: true })).resolves.toMatchObject({ status: 'migrated' });
    expect((await supervisor.getMigrationStatus()).verification?.source.sqliteSequence).toEqual(freeze.sqliteSequence);
    expect((await supervisor.getMigrationStatus()).verification?.startedAt).not.toBe(1);
  });

  it('holds an overdue alarm across cold starts until cutover, then releases it to the tenant', async () => {
    const { supervisor, createSupervisor, freeze, values, facet, sourceFetch, r2Get, setAppAccessInfo } = completedImportFixture();
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    freeze.alarmMs = startedAt - 60_000;
    await supervisor.migrateFromWfpShim(identity, { force: true, holdAlarmUntilCutover: true });
    sourceFetch.mockClear();
    r2Get.mockClear();
    // Even without an identity/bundle, the alarm hold must run first and retain the alarm.
    const savedIdentity = values.get('__chiridion_meta:identity');
    values.delete('__chiridion_meta:identity');
    clock.mockReturnValue(startedAt + 5_000);
    await createSupervisor().alarm();
    const held = await createSupervisor().getMigrationStatus();
    expect(held).toMatchObject({ alarmHoldVersion: 1, alarmHeld: true, alarmMs: startedAt + 6_000 });
    expect(held.verification?.target.alarmMs).toBe(held.alarmMs);
    expect(sourceFetch).not.toHaveBeenCalled();
    expect(r2Get).not.toHaveBeenCalled();
    expect(facet.__chiridionRunAlarm).not.toHaveBeenCalled();

    values.set('__chiridion_meta:identity', savedIdentity);
    setAppAccessInfo({ org_id: bundle.orgId, is_public: true, runtime_mode: 'dynamic', bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    expect(await createSupervisor().finishMigrationAlarmHold('release')).toEqual({ status: 'released', alarmMs: startedAt + 6_000 });
    expect((await createSupervisor().getMigrationStatus()).alarmHeld).toBe(false);
    await createSupervisor().alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(1);
    // Retried cleanup cannot cancel an ordinary app alarm after successful release.
    expect(await createSupervisor().finishMigrationAlarmHold('cancel')).toMatchObject({ status: 'not_held' });
  });

  it('cancels a held alarm after abort and restores a missing native alarm on release', async () => {
    const { supervisor, createSupervisor, freeze, deleteAlarm, values } = completedImportFixture();
    freeze.alarmMs = Date.now() + 60_000;
    await supervisor.migrateFromWfpShim(identity, { force: true, holdAlarmUntilCutover: true });
    await deleteAlarm();
    expect(await createSupervisor().finishMigrationAlarmHold('release')).toEqual({ status: 'released', alarmMs: freeze.alarmMs });
    expect((await createSupervisor().getMigrationStatus()).verification?.target.alarmMs).toBe(freeze.alarmMs);

    values.set('__chiridion_migration_alarm_hold', { sourceAlarmMs: freeze.alarmMs });
    expect(await createSupervisor().finishMigrationAlarmHold('cancel')).toEqual({ status: 'cancelled', alarmMs: null });
    expect(await createSupervisor().getMigrationStatus()).toMatchObject({ alarmHeld: false, alarmMs: null, verification: { target: { alarmMs: null } } });
  });

  it('does not recreate a hold when an in-flight import finishes after operator cancellation', async () => {
    const { supervisor, sourceFetch, freeze, values, setAlarm } = completedImportFixture();
    freeze.alarmMs = Date.now() + 60_000;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fetchSource = sourceFetch.getMockImplementation()!;
    sourceFetch.mockImplementation(async (request) => {
      if (new URL(request.url).pathname === '/__migrate/export-sql') {
        entered.resolve();
        await release.promise;
      }
      return fetchSource(request);
    });
    const migrating = supervisor.migrateFromWfpShim(identity, { force: true, holdAlarmUntilCutover: true });
    await entered.promise;
    await supervisor.finishMigrationAlarmHold('cancel');
    release.resolve();
    await expect(migrating).rejects.toThrow('Migration cancelled before cutover');
    expect(values.has('__chiridion_migration_alarm_hold')).toBe(false);
    expect(values.has('__chiridion_migration_verification')).toBe(false);
    expect(setAlarm).not.toHaveBeenCalled();
  });

  it('rejects force while another import is in flight instead of joining a stale run', async () => {
    const { supervisor, sourceFetch } = completedImportFixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fetchSource = sourceFetch.getMockImplementation()!;
    sourceFetch.mockImplementationOnce(async (request) => {
      entered.resolve();
      await release.promise;
      return fetchSource(request);
    });
    const migrating = supervisor.migrateFromWfpShim(identity);
    await entered.promise;
    await expect(supervisor.migrateFromWfpShim(identity, { force: true }))
      .rejects.toThrow('Fresh migration refused: another import is in progress');
    release.resolve();
    await expect(migrating).resolves.toMatchObject({ status: 'migrated' });
  });

  it.each(['integrity', 'missing sequence', 'wrong sequence', 'freeze counts', 'destination-only table'])(
    'keeps the checkpoint and withholds a completion receipt on a %s mismatch', async (kind) => {
      const { supervisor, finalized, freeze, values } = completedImportFixture();
      if (kind === 'integrity') finalized.integrityOk = false;
      if (kind === 'missing sequence') finalized.sqliteSequence = [];
      if (kind === 'wrong sequence') finalized.sqliteSequence[0]!.seq = 10;
      if (kind === 'freeze counts') freeze.tables[0]!.rowCount = 3;
      if (kind === 'destination-only table') Object.assign(finalized.tableCounts, { deleted_table: 1 });
      await expect(supervisor.migrateFromWfpShim(identity, { force: true })).rejects.toThrow(/integrity_check|sqlite_sequence mismatch|parity mismatch/);
      expect(values.has('__chiridion_migration_checkpoint')).toBe(true);
      expect(values.has('__chiridion_migration_verification')).toBe(false);
      expect((await supervisor.getMigrationState())?.status).toBe('in_progress');
    },
  );

  it.each([false, true])('verifies a never-inserted AUTOINCREMENT table (target-only sequence: %s)', async (targetOnlySequence) => {
    const { supervisor, sourceFetch, finalized, freeze, values } = completedImportFixture();
    freeze.tables[0]!.rowCount = 0;
    freeze.sqliteSequence = [];
    finalized.tableCounts.rows = 0;
    finalized.sqliteSequence = targetOnlySequence ? [{ name: 'rows', seq: 9 }] : [];
    const fetchSource = sourceFetch.getMockImplementation()!;
    sourceFetch.mockImplementation(async (request) => new URL(request.url).pathname === '/__migrate/verify-counts'
      ? Response.json({ ...freeze, tableCounts: { rows: 0 }, frozen: true })
      : fetchSource(request));

    const migration = supervisor.migrateFromWfpShim(identity, { force: true });
    if (targetOnlySequence) {
      await expect(migration).rejects.toThrow('sqlite_sequence mismatch');
      expect(values.has('__chiridion_migration_checkpoint')).toBe(true);
      expect(values.has('__chiridion_migration_verification')).toBe(false);
      expect((await supervisor.getMigrationState())?.status).toBe('in_progress');
    } else {
      await expect(migration).resolves.toMatchObject({ status: 'migrated', tableCounts: { rows: 0 } });
      expect(values.get('__chiridion_migration_verification')).toMatchObject({
        source: { autoIncrementTables: ['rows'], sqliteSequence: [] },
        target: { sqliteSequence: [] },
      });
      expect((await supervisor.getMigrationState())?.status).toBe('migrated');
    }
  });

  it.each([404, 405])('uses the legacy verifier only when verify-counts is unsupported (HTTP %s)', async (status) => {
    const { supervisor, sourceFetch, freeze } = completedImportFixture();
    const fetchSource = sourceFetch.getMockImplementation()!;
    sourceFetch.mockImplementation(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/__migrate/verify-counts') return new Response('Unsupported endpoint', { status });
      if (path === '/__migrate/verify') return Response.json({ ...freeze, tableCounts: { rows: 2 }, frozen: true });
      return fetchSource(request);
    });

    await expect(supervisor.migrateFromWfpShim(identity, { force: true })).resolves.toMatchObject({ status: 'migrated' });
    expect(sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname).filter((path) => path.includes('/verify')))
      .toEqual(['/__migrate/verify-counts', '/__migrate/verify']);
  });

  it.each(['HTTP 503', 'network reset'])('preserves the checkpoint without an unbounded verifier after verify-counts %s', async (failure) => {
    const { supervisor, sourceFetch, values } = completedImportFixture();
    const fetchSource = sourceFetch.getMockImplementation()!;
    sourceFetch.mockImplementation(async (request) => {
      if (new URL(request.url).pathname === '/__migrate/verify-counts') {
        if (failure === 'network reset') throw new Error('Synthetic network reset');
        return new Response('Temporarily unavailable', { status: 503 });
      }
      return fetchSource(request);
    });

    await expect(supervisor.migrateFromWfpShim(identity, { force: true })).rejects.toThrow(failure);
    expect(sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).not.toContain('/__migrate/verify');
    expect(values.has('__chiridion_migration_checkpoint')).toBe(true);
    expect(values.has('__chiridion_migration_verification')).toBe(false);
    expect((await supervisor.getMigrationState())?.status).toBe('in_progress');
  });

  it.each(['progress marker', 'legacy checkpoint'])('retries fetch and RPC after a budgeted import and resumes from a %s', async (checkpointKind) => {
    const { edgeFetch, supervisor, createSupervisor, makeRouter, facet, sourceFetch, values, bundleBodies } = setup('wfp');
    // KV still says wfp while the strongly consistent cutover pointer already says dynamic_migrating.
    bundleBodies.set(dynamicCutoverPointerKey(appId), JSON.stringify({ runtime_mode: 'dynamic_migrating', bundle_r2_key: bundleR2Key }));
    const epoch = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch);
    const firstSqlPage = Promise.withResolvers<Response>();
    const startedFirstPage = Promise.withResolvers<void>();
    const table = {
      name: 'rows', rowCount: 2, hasRowid: true, primaryKeyColumns: ['id'], columns: ['id'],
    };
    const freeze = {
      ok: true, hexId: 'a'.repeat(64), databaseSize: 512, alarmMs: null, kvCount: 0,
      sqliteSequence: [], tables: [table],
      schema: [{ type: 'table', name: 'rows', tblName: 'rows', sql: 'CREATE TABLE rows (id INTEGER PRIMARY KEY)' }],
    };
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      switch (url.pathname) {
        case '/__migrate/freeze': return Response.json(freeze);
        case '/__migrate/export-sql': {
          if (url.searchParams.get('afterRowid') === '1') {
            return Response.json({ table: table.name, rows: [{ rowid: 2, values: [2] }], done: true });
          }
          startedFirstPage.resolve();
          return firstSqlPage.promise;
        }
        case '/__migrate/export-kv': return Response.json({ entries: [], done: true });
        case '/__migrate/verify-counts': return Response.json({ ...freeze, tableCounts: { rows: 2 }, frozen: true });
        default: throw new Error(`Unexpected source request ${url}`);
      }
    });

    const migration = supervisor.migrateFromWfpShim(identity, { budgetMs: 5_000 });
    await startedFirstPage.promise;
    const bothWaiting = Promise.withResolvers<void>();
    const run = supervisor.migrateFromWfpShim.bind(supervisor);
    const join = vi.spyOn(supervisor, 'migrateFromWfpShim').mockImplementation((...args) => {
      if (join.mock.calls.length === 2) bothWaiting.resolve();
      return run(...args);
    });
    const fetch = edgeFetch('/fetch');
    const rpc = edgeFetch('/rpc');
    await bothWaiting.promise;
    expect(facet.fetch).not.toHaveBeenCalled();
    expect(facet.__chiridionCallMethod).not.toHaveBeenCalled();
    clock.mockReturnValue(epoch + 5_000);
    firstSqlPage.resolve(Response.json({ table: table.name, rows: [{ rowid: 1, values: [1] }], nextCursor: 1, done: false }));

    await expect(migration).resolves.toMatchObject({ status: 'in_progress', progress: { rowsCopied: 1 } });
    for (const response of await Promise.all([fetch, rpc])) {
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('2');
    }
    await expect(supervisor.getMigrationState()).resolves.toMatchObject({ status: 'in_progress' });
    expect(facet.fetch).not.toHaveBeenCalled();
    expect(facet.__chiridionCallMethod).not.toHaveBeenCalled();

    // Older forced imports could leave the prior terminal marker beside an unfinished checkpoint.
    if (checkpointKind === 'legacy checkpoint') {
      values.set('__chiridion_meta:migration', { status: 'migrated' });
    }
    const restarted = createSupervisor();
    const latestRouter = makeRouter({ dispatchScriptName: appId, orgId: bundle.orgId, bundleR2Key, runtimeMode: 'dynamic' }, restarted);
    const resumed = await latestRouter.fetchObject(appId, className, objectId, new Request('https://migration-test.example'));
    await expect(resumed.json()).resolves.toEqual({ reached: 'fetch', runtimeModeHeader: null });
    await expect(restarted.getMigrationState()).resolves.toMatchObject({ status: 'migrated' });
    await expect(latestRouter.rpcObject(appId, className, objectId, 'read', [])).resolves.toBe('rpc');
    expect(join).toHaveBeenCalledTimes(2);
    expect(sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/__migrate/freeze', '/__migrate/export-sql', '/__migrate/export-sql', '/__migrate/export-kv', '/__migrate/verify-counts',
    ]);
  });

  it('pages a large DB within a memory budget, shrinks pages after an OOM reset and resumes from the checkpoint', async () => {
    const { supervisor, createSupervisor, sourceFetch, importerFetch, values } = setup('wfp');
    const totalRows = 3_000;
    const totalKv = 40;
    const table = { name: 'rows', rowCount: totalRows, hasRowid: true, primaryKeyColumns: ['id'], columns: ['id'] };
    const freeze = {
      ok: true, hexId: 'b'.repeat(64), databaseSize: 64 << 20, alarmMs: null, kvCount: totalKv,
      sqliteSequence: [], tables: [table],
      schema: [{ type: 'table', name: 'rows', tblName: 'rows', sql: 'CREATE TABLE rows (id INTEGER PRIMARY KEY)' }],
    };
    // "Memory budget": the importer isolate dies when a single request carries more than this many items.
    const rowBudget = 200;
    const kvBudget = 5;
    const sqlLimits: number[] = [];
    const kvLimits: number[] = [];
    let kvPagesFromStart = 0;
    let importedRows = 0;
    const importedKv = new Set<string>();
    let resets = 0;
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      const q = url.searchParams;
      switch (url.pathname) {
        case '/__migrate/freeze': return Response.json(freeze);
        case '/__migrate/export-sql': {
          const limit = Number(q.get('limit'));
          sqlLimits.push(limit);
          const after = Number(q.get('afterRowid'));
          const start = Math.max(0, after);
          const end = Math.min(totalRows, start + limit);
          const rows = Array.from({ length: end - start }, (_, i) => ({ rowid: start + i + 1, values: [start + i + 1] }));
          return Response.json({ table: 'rows', columns: ['id'], hasRowid: true, rows, nextCursor: end, done: end >= totalRows });
        }
        case '/__migrate/export-kv': {
          const limit = Number(q.get('limit'));
          kvLimits.push(limit);
          const after = q.get('afterKey');
          if (!after) kvPagesFromStart += 1;
          const start = after ? Number(after.slice(1)) + 1 : 0;
          const end = Math.min(totalKv, start + limit);
          const entries = Array.from({ length: end - start }, (_, i) => ({ key: `k${start + i}`, value: 'x' }));
          return Response.json({ entries, nextAfterKey: end >= totalKv ? null : `k${end - 1}`, done: end >= totalKv });
        }
        case '/__migrate/verify-counts':
          return Response.json({ ...freeze, tableCounts: { rows: totalRows }, frozen: true });
        default: throw new Error(`Unexpected source request ${url}`);
      }
    });
    importerFetch.mockImplementation(async (request: Request) => {
      const body = request.method === 'POST' ? await request.json() as { rows?: unknown[]; entries?: Array<{ key: string }> } : {};
      switch (new URL(request.url).pathname) {
        case '/__import/schema': return Response.json({ ok: true });
        case '/__import/rows':
          if ((body.rows?.length ?? 0) > rowBudget) { resets += 1; throw new Error("Durable Object's isolate exceeded its memory limit and was reset."); }
          importedRows += body.rows?.length ?? 0;
          return Response.json({ ok: true, inserted: body.rows?.length ?? 0 });
        case '/__import/kv':
          if ((body.entries?.length ?? 0) > kvBudget) { resets += 1; throw new Error("Durable Object's isolate exceeded its memory limit and was reset."); }
          for (const e of body.entries ?? []) importedKv.add(e.key);
          return Response.json({ ok: true });
        case '/__import/finalize':
          return Response.json({ ok: true, integrityOk: true, sqliteSequence: [], kvCount: importedKv.size, tableCounts: { rows: totalRows } });
        default: throw new Error(`Unexpected importer request ${request.url}`);
      }
    });

    // Each failed gate leaves a durable checkpoint; every retry is a cold supervisor reading the same storage.
    let result: Awaited<ReturnType<typeof supervisor.migrateFromWfpShim>> | undefined;
    for (let attempt = 0; attempt < 30 && result?.status !== 'migrated'; attempt += 1) {
      try {
        result = await createSupervisor().migrateFromWfpShim(identity, {});
      } catch (error) {
        expect(String(error)).toContain('memory limit');
      }
    }
    expect(result).toMatchObject({ status: 'migrated' });
    expect(resets).toBeGreaterThan(0);
    // Pages shrank below the budget, never exceeded it once shrunk, and nothing was re-streamed from the start.
    expect(Math.min(...sqlLimits)).toBeLessThanOrEqual(rowBudget);
    expect(Math.min(...kvLimits)).toBeLessThanOrEqual(kvBudget);
    // 32 -> 32 -> 16 -> 8 -> 4: the first interruption is retried at the same size (it may be an
    // eviction), repeats at the same page halve it; after that no restart from the beginning.
    expect(kvPagesFromStart).toBeLessThanOrEqual(5);
    expect(importedRows).toBe(totalRows);
    expect(importedKv.size).toBe(totalKv);
    expect(values.has('__chiridion_migration_checkpoint')).toBe(false);
    await expect(createSupervisor().getMigrationState()).resolves.toMatchObject({ status: 'migrated' });
  });

  it('answers a request on a large import with 503 inside the budget and lets the alarm finish it', async () => {
    const { edgeFetch, supervisor, facet, sourceFetch, importerFetch, setAlarm } = setup();
    const totalRows = 100_000;
    const table = { name: 'rows', rowCount: totalRows, hasRowid: true, primaryKeyColumns: ['id'], columns: ['id'] };
    const freeze = {
      ok: true, hexId: 'c'.repeat(64), databaseSize: 800 << 20, alarmMs: null, kvCount: 0,
      sqliteSequence: [], tables: [table],
      schema: [{ type: 'table', name: 'rows', tblName: 'rows', sql: 'CREATE TABLE rows (id INTEGER PRIMARY KEY)' }],
    };
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let importedRows = 0;
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      switch (url.pathname) {
        case '/__migrate/freeze': return Response.json(freeze);
        case '/__migrate/export-sql': {
          now += 2_000; // a slow cross-colo page
          const start = Math.max(0, Number(url.searchParams.get('afterRowid')));
          const end = Math.min(totalRows, start + Number(url.searchParams.get('limit')));
          const rows = Array.from({ length: end - start }, (_, i) => ({ rowid: start + i + 1, values: [start + i + 1] }));
          return Response.json({ table: 'rows', columns: ['id'], hasRowid: true, rows, nextCursor: end, done: end >= totalRows });
        }
        case '/__migrate/export-kv': return Response.json({ entries: [], done: true });
        case '/__migrate/verify-counts': return Response.json({ ...freeze, tableCounts: { rows: totalRows }, frozen: true });
        default: throw new Error(`Unexpected source request ${url}`);
      }
    });
    importerFetch.mockImplementation(async (request: Request) => {
      const body = request.method === 'POST' ? await request.json() as { rows?: unknown[] } : {};
      switch (new URL(request.url).pathname) {
        case '/__import/schema': return Response.json({ ok: true });
        case '/__import/rows': importedRows += body.rows?.length ?? 0; return Response.json({ ok: true, inserted: body.rows?.length ?? 0 });
        case '/__import/finalize': return Response.json({ ok: true, integrityOk: true, sqliteSequence: [], kvCount: 0, tableCounts: { rows: totalRows } });
        default: throw new Error(`Unexpected importer request ${request.url}`);
      }
    });

    const startedAt = now;
    const pending = await edgeFetch('/fetch');
    expect(pending.status).toBe(503);
    expect(pending.headers.get('Retry-After')).toBe('2');
    // Bounded by the request budget plus one page, not by the size of the shard.
    expect(now - startedAt).toBeLessThanOrEqual(12_000);
    expect(importedRows).toBeGreaterThan(0);
    expect(importedRows).toBeLessThan(totalRows);
    expect(setAlarm).toHaveBeenLastCalledWith(now);

    for (let i = 0; i < 10 && (await supervisor.getMigrationState())?.status !== 'migrated'; i += 1) {
      const before = now;
      await supervisor.alarm();
      expect(now - before).toBeLessThanOrEqual(27_000);
    }
    await expect(supervisor.getMigrationState()).resolves.toMatchObject({ status: 'migrated' });
    expect(importedRows).toBe(totalRows);
    // The alarm that finished the import was the import's continuation, not a tenant alarm.
    expect(facet.__chiridionRunAlarm).not.toHaveBeenCalled();
    expect((await edgeFetch('/fetch')).status).toBe(200);
  });

  it('floors the page size when interruptions repeat and regrows it after clean pages', async () => {
    const { createSupervisor, sourceFetch, importerFetch } = setup('wfp');
    const totalRows = 200_000;
    const table = { name: 'rows', rowCount: totalRows, hasRowid: true, primaryKeyColumns: ['id'], columns: ['id'] };
    const freeze = {
      ok: true, hexId: 'd'.repeat(64), databaseSize: 64 << 20, alarmMs: null, kvCount: 0,
      sqliteSequence: [], tables: [table],
      schema: [{ type: 'table', name: 'rows', tblName: 'rows', sql: 'CREATE TABLE rows (id INTEGER PRIMARY KEY)' }],
    };
    const sqlLimits: number[] = [];
    let interruptions = 10;
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      switch (url.pathname) {
        case '/__migrate/freeze': return Response.json(freeze);
        case '/__migrate/export-sql': {
          const limit = Number(url.searchParams.get('limit'));
          sqlLimits.push(limit);
          // An eviction after the caller hung up is indistinguishable from an OOM reset.
          if (interruptions > 0) { interruptions -= 1; throw new Error('Durable Object reset because its code was updated.'); }
          const start = Math.max(0, Number(url.searchParams.get('afterRowid')));
          const end = Math.min(totalRows, start + limit);
          const rows = Array.from({ length: end - start }, (_, i) => ({ rowid: start + i + 1, values: [start + i + 1] }));
          return Response.json({ table: 'rows', columns: ['id'], hasRowid: true, rows, nextCursor: end, done: end >= totalRows });
        }
        case '/__migrate/export-kv': return Response.json({ entries: [], done: true });
        case '/__migrate/verify-counts': return Response.json({ ...freeze, tableCounts: { rows: totalRows }, frozen: true });
        default: throw new Error(`Unexpected source request ${url}`);
      }
    });
    importerFetch.mockImplementation(async (request: Request) => {
      switch (new URL(request.url).pathname) {
        case '/__import/schema': return Response.json({ ok: true });
        case '/__import/rows': return Response.json({ ok: true, inserted: 0 });
        case '/__import/finalize': return Response.json({ ok: true, integrityOk: true, sqliteSequence: [], kvCount: 0, tableCounts: { rows: totalRows } });
        default: throw new Error(`Unexpected importer request ${request.url}`);
      }
    });

    let result: Awaited<ReturnType<TenantObjectSupervisorDO['migrateFromWfpShim']>> | undefined;
    for (let attempt = 0; attempt < 20 && result?.status !== 'migrated'; attempt += 1) {
      try {
        result = await createSupervisor().migrateFromWfpShim(identity, {});
      } catch (error) {
        expect(String(error)).toContain('reset');
      }
    }
    expect(result).toMatchObject({ status: 'migrated' });
    expect(Math.min(...sqlLimits)).toBe(100);
    // The first interruption is retried at full size; only repeats at the same page halve it.
    expect(sqlLimits.slice(0, 10)).toEqual([10000, 10000, 5000, 2500, 1250, 625, 312, 156, 100, 100]);
    // Eight clean pages at the floor, then the page doubles back toward 10000.
    const firstClean = 10;
    expect(sqlLimits.slice(firstClean, firstClean + 8)).toEqual(Array(8).fill(100));
    expect(sqlLimits[firstClean + 8]).toBe(200);
    expect(Math.max(...sqlLimits.slice(firstClean))).toBe(10000);
  });

  it('does not shrink the page for a one-off interruption (an eviction after the caller hung up)', async () => {
    const { createSupervisor, sourceFetch, importerFetch } = setup('wfp');
    const totalRows = 30_000;
    importerFetch.mockImplementation(async (request: Request) => {
      switch (new URL(request.url).pathname) {
        case '/__import/schema': return Response.json({ ok: true });
        case '/__import/rows': return Response.json({ ok: true, inserted: 0 });
        case '/__import/finalize': return Response.json({ ok: true, integrityOk: true, sqliteSequence: [], kvCount: 0, tableCounts: { rows: totalRows } });
        default: throw new Error(`Unexpected importer request ${request.url}`);
      }
    });
    const table = { name: 'rows', rowCount: totalRows, hasRowid: true, primaryKeyColumns: ['id'], columns: ['id'] };
    const freeze = {
      ok: true, hexId: 'e'.repeat(64), databaseSize: 1 << 20, alarmMs: null, kvCount: 0,
      sqliteSequence: [], tables: [table],
      schema: [{ type: 'table', name: 'rows', tblName: 'rows', sql: 'CREATE TABLE rows (id INTEGER PRIMARY KEY)' }],
    };
    const sqlLimits: number[] = [];
    let calls = 0;
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      switch (url.pathname) {
        case '/__migrate/freeze': return Response.json(freeze);
        case '/__migrate/export-sql': {
          calls += 1;
          const limit = Number(url.searchParams.get('limit'));
          sqlLimits.push(limit);
          // Interrupted once on the first and once on the second page.
          if (calls === 1 || calls === 3) throw new Error("Durable Object's isolate exceeded its memory limit and was reset.");
          const start = Math.max(0, Number(url.searchParams.get('afterRowid')));
          const end = Math.min(totalRows, start + limit);
          const rows = Array.from({ length: end - start }, (_, i) => ({ rowid: start + i + 1, values: [start + i + 1] }));
          return Response.json({ table: 'rows', columns: ['id'], hasRowid: true, rows, nextCursor: end, done: end >= totalRows });
        }
        case '/__migrate/export-kv': return Response.json({ entries: [], done: true });
        case '/__migrate/verify-counts': return Response.json({ ...freeze, tableCounts: { rows: totalRows }, frozen: true });
        default: throw new Error(`Unexpected source request ${url}`);
      }
    });
    let result: Awaited<ReturnType<TenantObjectSupervisorDO['migrateFromWfpShim']>> | undefined;
    for (let attempt = 0; attempt < 5 && result?.status !== 'migrated'; attempt += 1) {
      try { result = await createSupervisor().migrateFromWfpShim(identity, {}); } catch { /* interrupted */ }
    }
    expect(result).toMatchObject({ status: 'migrated' });
    expect(new Set(sqlLimits)).toEqual(new Set([10000]));
    const status = await createSupervisor().getMigrationStatus();
    expect(status).toMatchObject({ state: { status: 'migrated' }, checkpoint: null });
  });

  it('rearmAlarmOnce schedules one alarm, and skips when one is pending or identity is unknown', async () => {
    const { createSupervisor, setAlarm, values } = setup();
    // No identity stored yet: nothing would run, so nothing is armed.
    expect(await createSupervisor().rearmAlarmOnce()).toEqual({ status: 'skipped', reason: 'no_identity' });
    expect(setAlarm).not.toHaveBeenCalled();
    values.set('__chiridion_meta:identity', { supervisorKey: `${appId}:${className}:${objectId}`, dispatchScriptName: appId, className, objectId });
    expect((await createSupervisor().rearmAlarmOnce()).status).toBe('rearmed');
    expect(setAlarm).toHaveBeenCalledTimes(1);
    // Idempotent: the first call's alarm is now pending.
    expect(await createSupervisor().rearmAlarmOnce()).toMatchObject({ status: 'skipped', reason: 'alarm_pending' });
    expect(setAlarm).toHaveBeenCalledTimes(1);
  });

  it('never resumes a lazy import against the WfP script after a rollback, and lets the alarm chain die', async () => {
    const { supervisor, createSupervisor, makeRouter, facet, sourceFetch, setAlarm, values, setAppAccessInfo, bundleBodies } = setup('wfp');
    const table = { name: 'rows', rowCount: 10, hasRowid: true, primaryKeyColumns: ['id'], columns: ['id'] };
    const freeze = {
      ok: true, hexId: 'f'.repeat(64), databaseSize: 512, alarmMs: null, kvCount: 0, sqliteSequence: [], tables: [table],
      schema: [{ type: 'table', name: 'rows', tblName: 'rows', sql: 'CREATE TABLE rows (id INTEGER PRIMARY KEY)' }],
    };
    sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/__migrate/freeze') return Response.json(freeze);
      if (url.pathname === '/__migrate/export-sql') {
        return Response.json({ table: 'rows', columns: ['id'], hasRowid: true, rows: [{ rowid: 1, values: [1] }], nextCursor: 1, done: false });
      }
      throw new Error(`Unexpected source request ${url}`);
    });
    // An import is mid-flight (checkpoint + in_progress marker), last reached as dynamic_migrating.
    const epoch = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch);
    sourceFetch.mockImplementationOnce(async () => Response.json(freeze));
    const migrating = supervisor.migrateFromWfpShim({ ...identity, runtimeMode: 'dynamic_migrating' }, { budgetMs: 5_000 });
    clock.mockReturnValue(epoch + 6_000);
    await expect(migrating).resolves.toMatchObject({ status: 'in_progress' });
    clock.mockRestore();
    expect(values.has('__chiridion_migration_checkpoint')).toBe(true);

    // Rollback: registry back to wfp (bundle key kept), cutover pointer deleted.
    setAppAccessInfo({ org_id: bundle.orgId, is_public: true, runtime_mode: 'wfp', bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    bundleBodies.delete(dynamicCutoverPointerKey(appId));
    sourceFetch.mockClear();
    setAlarm.mockClear();

    const cold = createSupervisor();
    await cold.alarm();
    expect(sourceFetch).not.toHaveBeenCalled();
    expect(setAlarm).not.toHaveBeenCalled();
    expect(facet.__chiridionRunAlarm).not.toHaveBeenCalled();

    const router = makeRouter({ dispatchScriptName: appId, orgId: bundle.orgId, bundleR2Key, runtimeMode: 'dynamic_migrating' }, cold);
    const response = await router.fetchObject(appId, className, objectId, new Request('https://migration-test.example'));
    expect(response.status).toBe(503);
    expect(sourceFetch).not.toHaveBeenCalled();
    expect(setAlarm).not.toHaveBeenCalled();
    expect(facet.fetch).not.toHaveBeenCalled();

    // KV lagging a fresh cutover (pointer already dynamic) still migrates.
    bundleBodies.set(dynamicCutoverPointerKey(appId), JSON.stringify({ runtime_mode: 'dynamic_migrating', bundle_r2_key: bundleR2Key }));
    sourceFetch.mockImplementation(async () => new Response('busy', { status: 503 }));
    await createSupervisor().alarm();
    expect(sourceFetch).toHaveBeenCalled();
    expect(setAlarm).toHaveBeenCalledTimes(1);
  });

  it('requires durable completion with missing KV and keeps the gate on cold starts from older routers', async () => {
    const { edgeFetch, supervisor, createSupervisor, makeRouter, facet, setAlarm } = setup();
    const migrate = vi.spyOn(supervisor, 'migrateFromWfpShim').mockResolvedValue({ status: 'migrated' });
    const fetch = await edgeFetch('/fetch');
    expect(fetch.status).toBe(503);
    expect(fetch.headers.get('Retry-After')).toBe('2');
    expect(migrate.mock.calls[0]?.[0]).toMatchObject({ runtimeMode, bundleR2Key });
    expect(facet.fetch).not.toHaveBeenCalled();

    const coldSupervisor = createSupervisor();
    const coldMigrate = vi.spyOn(coldSupervisor, 'migrateFromWfpShim').mockResolvedValue({ status: 'in_progress' });
    const oldRouter = makeRouter({ dispatchScriptName: appId, orgId: bundle.orgId, bundleR2Key }, coldSupervisor);
    const response = await oldRouter.fetchObject(appId, className, objectId, new Request('https://migration-test.example', {
      headers: { 'x-chiridion-runtime-mode': 'dynamic' },
    }));
    expect(response.status).toBe(503);
    expect(coldMigrate.mock.calls[0]?.[0]).toMatchObject({ runtimeMode });

    // The pending request armed the continuation alarm; the alarm re-arms itself while still pending.
    expect(setAlarm).toHaveBeenCalledTimes(1);
    await coldSupervisor.alarm();
    expect(facet.__chiridionRunAlarm).not.toHaveBeenCalled();
    expect(setAlarm).toHaveBeenCalledTimes(2);
    await coldSupervisor.setMigrationState({ status: 'empty' });
    expect((await oldRouter.fetchObject(appId, className, objectId, new Request('https://migration-test.example'))).status).toBe(200);
    await coldSupervisor.alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(1);
  });

  it('builds a fresh router when the mode changes with the same bundle', async () => {
    const { edgeFetch, supervisor, tenantDoRouter, sourceFetch } = setup();
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    await supervisor.setMigrationState({ status: 'empty' });
    expect((await edgeFetch('/fetch')).status).toBe(200);
    expect(tenantDoRouter.mock.calls.map(([{ props }]) => props.runtimeMode)).toEqual(['dynamic', 'dynamic_migrating']);
    expect(sourceFetch).not.toHaveBeenCalled();
  });

  it('rebuilds the edge isolate and warm supervisor facet when the live BigQuery token rotates', async () => {
    const key = 'INT_BIGQUERY_ERP_ACCESS_TOKEN';
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => [{ key, value: 'initial-token', isSecret: true as const }]);
    const { edgeFetch, workerCodes, abortFacet, loaderGet } = setup(undefined, {
      record: { ...bundle, bundleSha: '0123456789abcdef', bindings: [{ name: key, type: 'secret_text' }] },
      broker: { resolveLegacyIntegrationEnvVars },
    });
    const epoch = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch);

    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    resolveLegacyIntegrationEnvVars.mockResolvedValue([{ key, value: 'fresh-token', isSecret: true }]);
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(workerCodes.size).toBe(2);
    expect(loaderGet.mock.calls.filter(([key]) => key.startsWith('do:'))).toHaveLength(1);
    expect(abortFacet).not.toHaveBeenCalled();

    clock.mockReturnValue(epoch + 5 * 60_000);
    expect((await edgeFetch('/fetch', 'dynamic')).status).toBe(200);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(2);
    expect(abortFacet).toHaveBeenCalledExactlyOnceWith('main', expect.any(Error));
    expect(loaderGet.mock.calls.filter(([key]) => key.startsWith('do:'))).toHaveLength(2);
    for (const kind of ['http:', 'do:']) {
      const codes = [...workerCodes].filter(([id]) => id.startsWith(kind)).map(([, code]) => code.env);
      expect(codes).toEqual([expect.objectContaining({ [key]: 'initial-token' }), expect.objectContaining({ [key]: 'fresh-token' })]);
    }
  });
});

describe('hex-keyed lazy migration adoption', () => {
  const hexId = 'a'.repeat(64);
  const nameId = 'name:room';
  const identityFor = (id: string): SupervisorIdentity => ({
    supervisorKey: `${appId}:${className}:${id}`, dispatchScriptName: appId,
    className, objectId: id, bundleR2Key,
  });

  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => vi.restoreAllMocks());

  /**
   * Each synthetic supervisor has its own metadata and physical facet. Passing real
   * storage persists those metadata in SQLite KV and the facet rows in a SQL table;
   * the loader boundary stays synthetic so no remote account or user code runs.
   */
  function adoptionFixture(durable?: DurableObjectStorage, initialMode: AppRuntimeMode = 'dynamic_migrating', initialMarker = true) {
    const fixtures = new Map<string, ReturnType<typeof setup>>();
    const supervisors = new Map<string, TenantObjectSupervisorDO>();
    const rows = new Map<string, Map<number, number>>();
    const aliases = new Map<string, string>();
    let mode = initialMode;
    let marker = initialMarker;
    let importedRows = 0;
    if (durable) durable.sql.exec('CREATE TABLE hex_adoption_rows (owner TEXT, id INTEGER, value INTEGER, PRIMARY KEY (owner, id))');

    const readValue = (owner: string) => durable
      ? durable.sql.exec<{ value: number }>('SELECT value FROM hex_adoption_rows WHERE owner = ? AND id = 1', owner).toArray()[0]?.value
      : rows.get(owner)?.get(1);
    const writeRow = (owner: string, id: number, value: number) => {
      if (durable) durable.sql.exec('INSERT OR REPLACE INTO hex_adoption_rows (owner, id, value) VALUES (?, ?, ?)', owner, id, value);
      else {
        if (!rows.has(owner)) rows.set(owner, new Map());
        rows.get(owner)!.set(id, value);
      }
    };
    const countRows = (owner: string) => durable
      ? durable.sql.exec<{ count: number }>('SELECT count(*) AS count FROM hex_adoption_rows WHERE owner = ?', owner).one().count
      : rows.get(owner)?.size ?? 0;
    const freeze = {
      ok: true, hexId, databaseSize: 4096, alarmMs: null as number | null, kvCount: 0,
      sqliteSequence: [{ name: 'rows', seq: 9 }],
      tables: [{ name: 'rows', rowCount: 2, hasRowid: true, primaryKeyColumns: ['id'], columns: ['id', 'value'] }],
      schema: [{ type: 'table', name: 'rows', tblName: 'rows', sql: 'CREATE TABLE rows (id INTEGER PRIMARY KEY AUTOINCREMENT, value INTEGER)' }],
    };
    const sourceFetch = vi.fn(async (request: Request) => {
      switch (new URL(request.url).pathname) {
        case '/__migrate/resolve-id': return Response.json({ ok: true, hexId });
        case '/__migrate/freeze': return Response.json(freeze);
        case '/__migrate/export-sql': return Response.json({ table: 'rows', columns: ['id', 'value'], hasRowid: true,
          rows: [{ rowid: 1, values: [1, 10] }, { rowid: 2, values: [2, 20] }], done: true });
        case '/__migrate/export-kv': return Response.json({ entries: [], done: true });
        case '/__migrate/verify-counts': return Response.json({ ...freeze, tableCounts: { rows: 2 }, frozen: true });
        default: throw new Error(`Unexpected source request ${request.url}`);
      }
    });
    const prefixedStorage = (id: string): DurableObjectStorage | undefined => {
      if (!durable) return undefined;
      const key = (suffix: string) => `hex-test:${id}:${suffix}`;
      const kv = {
        get: <T>(suffix: string) => durable.kv.get<T>(key(suffix)),
        put: (suffix: string, value: unknown) => durable.kv.put(key(suffix), value),
        delete: (suffix: string) => durable.kv.delete(key(suffix)),
      };
      return {
        kv,
        get: async (suffix: string) => kv.get(suffix),
        put: async (suffix: string, value: unknown) => kv.put(suffix, value),
        delete: async (suffix: string) => kv.delete(suffix),
        getAlarm: async () => kv.get<number>('alarm') ?? null,
        setAlarm: async (time: number) => kv.put('alarm', time),
        deleteAlarm: async () => { kv.delete('alarm'); },
      } as unknown as DurableObjectStorage;
    };
    const get = (id: string): ReturnType<typeof setup> => {
      const existing = fixtures.get(id);
      if (existing) return existing;
      const fixture = setup(mode, { storage: prefixedStorage(id) });
      fixtures.set(id, fixture);
      supervisors.set(id, fixture.supervisor);
      fixture.env.TENANT_DO_SUPERVISOR = {
        idFromName: (key: string) => key,
        get: (key: string) => {
          const target = key.slice(`${appId}:${className}:`.length);
          get(target);
          return supervisors.get(target)!;
        },
      } as unknown as NonNullable<SupervisorEnv['TENANT_DO_SUPERVISOR']>;
      fixture.env.APP_KV = {
        get: async (key: string) => key === `script:${appId}`
          ? JSON.stringify({ org_id: bundle.orgId, is_public: true, runtime_mode: mode, bundle_r2_key: bundleR2Key })
          : aliases.get(key) ?? null,
        put: async (key: string, value: string) => { aliases.set(key, value); },
      } as unknown as KVNamespace;
      if (marker) fixture.bundleBodies.set(dynamicDoHexRoutingKey(appId), JSON.stringify({ version: 1 }));
      fixture.sourceFetch.mockImplementation(sourceFetch);
      fixture.importerFetch.mockImplementation(async (request: Request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/__import/schema') {
          if (durable) durable.sql.exec('DELETE FROM hex_adoption_rows WHERE owner = ?', id);
          else rows.set(id, new Map());
        } else if (pathname === '/__import/rows') {
          const body = await request.json() as { rows: Array<{ values: [number, number] }> };
          for (const row of body.rows) {
            writeRow(id, row.values[0], row.values[1]);
            importedRows += 1;
          }
        } else if (pathname === '/__import/finalize') {
          return Response.json({ ok: true, integrityOk: true, sqliteSequence: freeze.sqliteSequence, kvCount: 0, tableCounts: { rows: countRows(id) } });
        }
        return Response.json({ ok: true });
      });
      fixture.facet.fetch.mockImplementation(async (request: Request) => {
        if (request.method === 'PUT') writeRow(id, 1, Number(await request.text()));
        return Response.json({ owner: id, value: readValue(id) });
      });
      fixture.facet.__chiridionCallMethod.mockImplementation(async () => JSON.stringify({ owner: id, value: readValue(id) }));
      return fixture;
    };
    const supervisor = (id: string) => { get(id); return supervisors.get(id)!; };
    const cold = (id: string) => { supervisors.set(id, get(id).createSupervisor()); };
    const fetch = (id: string, value?: number) => supervisor(id).fetch(new Request('https://adoption.test/', {
      method: value === undefined ? 'GET' : 'PUT',
      ...(value === undefined ? {} : { body: String(value) }),
      headers: {
        'x-chiridion-app-id': appId, 'x-chiridion-do-class': className,
        'x-chiridion-do-id': id, 'x-chiridion-supervisor-key': identityFor(id).supervisorKey,
        'x-chiridion-bundle-key': bundleR2Key, 'x-chiridion-runtime-mode': mode,
      },
    }));
    const router = () => {
      const fixture = get(nameId);
      return Object.create(TenantDoRouter.prototype, {
        ctx: { value: { props: { dispatchScriptName: appId, bundleR2Key, runtimeMode: mode }, waitUntil: fixture.ctx.waitUntil } },
        env: { value: fixture.env },
        hopCount: { value: 0, writable: true },
      }) as TenantDoRouter;
    };
    return {
      get, supervisor, cold, fetch, router, sourceFetch, freeze, readValue,
      importedRows: () => importedRows,
      setMode: (value: AppRuntimeMode) => { mode = value; },
      enableMarker: () => {
        marker = true;
        for (const fixture of fixtures.values()) fixture.bundleBodies.set(dynamicDoHexRoutingKey(appId), JSON.stringify({ version: 1 }));
      },
    };
  }

  async function seededLegacyConflict(actualHexService = true) {
    const f = adoptionFixture(undefined, 'dynamic', false);
    const bareName = 'global-reset-20261123';
    const canonicalName = `name:${bareName}`;
    await f.fetch(hexId, 101);
    await f.fetch(bareName, 202);
    for (const id of [hexId, bareName]) {
      f.get(id).ctx.storage.kv.put('__chiridion_meta:migration', { status: 'migrated', legacyHexId: hexId });
    }
    if (!actualHexService) {
      // A completed import was conservatively marked served by old routing,
      // even though its physical facet never admitted tenant traffic.
      f.get(hexId).ctx.storage.kv.delete('__chiridion_meta:tenant_served');
      f.get(hexId).ctx.storage.kv.delete('__chiridion_meta:tenant_activity');
    }
    f.get(hexId).ctx.storage.kv.put(HEX_ROUTE_KEY, { objectId: hexId, claimedName: canonicalName, served: true });
    await f.get(hexId).ctx.storage.setAlarm(111_111);
    await f.get(bareName).ctx.storage.setAlarm(222_222);
    f.setMode('dynamic_migrating');
    f.enableMarker();
    f.sourceFetch.mockClear();
    return { f, bareName, canonicalName };
  }

  it('recovers an active-state conflict using actual served metadata and retains every physical copy', async () => {
    const { f, bareName, canonicalName } = await seededLegacyConflict(false);
    expect(await (await f.fetch(bareName)).json()).toEqual({ owner: bareName, value: 202 });
    const route = f.get(hexId).ctx.storage.kv.get(HEX_ROUTE_KEY);
    expect(route).toMatchObject({
      objectId: bareName, claimedName: canonicalName, revision: 1,
      conflict: {
        winnerId: bareName, reason: 'tenant_served', requiresReview: true,
        retainedIds: expect.arrayContaining([hexId, canonicalName]),
      },
    });
    expect(f.readValue(hexId)).toBe(101);
    expect(f.readValue(bareName)).toBe(202);
    expect(f.get(hexId).abortFacet).toHaveBeenCalled();
    expect(f.get(bareName).abortFacet).toHaveBeenCalled();
    expect(await f.get(hexId).ctx.storage.getAlarm()).toBe(111_111);
    expect(await f.get(bareName).ctx.storage.getAlarm()).toBe(222_222);

    // Both aliases and a completion rerun continue using the elected facet;
    // the retained copy is never replayed over newer tenant work.
    expect(await (await f.fetch(canonicalName, 203)).json()).toEqual({ owner: bareName, value: 203 });
    expect(await (await f.fetch(hexId)).json()).toEqual({ owner: bareName, value: 203 });
    expect(await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true, resume: true }))
      .toMatchObject({ status: 'already_migrated', hexId });
    expect(f.readValue(hexId)).toBe(101);
    expect(f.importedRows()).toBe(0);
    expect(f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).not.toContain('/__migrate/freeze');
    expect(f.get(hexId).ctx.storage.kv.get(HEX_ROUTE_KEY)).toMatchObject({ revision: 1 });
  });

  it('recovers a claim conflict whose error value has a foreign Error prototype', async () => {
    const { f, bareName } = await seededLegacyConflict(false);
    const coordinator = f.supervisor(hexId);
    const storage = f.get(hexId).ctx.storage.kv;
    const originalGet = storage.get.bind(storage) as <T>(key: string) => T | undefined;
    const foreignError = Object.assign(Object.create({ name: 'Error' }), {
      message: 'Cannot replace an active hex destination with existing named state',
    });
    expect(foreignError instanceof Error).toBe(false);
    let routeReads = 0;
    const read = vi.spyOn(storage, 'get').mockImplementation(<T>(key: string): T | undefined => {
      // preserveExistingHexOwner and the elected-route check read first. Throw
      // only inside claimHexRoute, as a foreign realm/RPC can present an Error.
      if (key === HEX_ROUTE_KEY && ++routeReads === 3) throw foreignError;
      return originalGet<T>(key);
    });
    try {
      expect(await coordinator.claimLegacyName(identityFor(hexId), bareName, true)).toMatchObject({
        objectId: bareName, conflict: { winnerId: bareName, reason: 'tenant_served' },
      });
    } finally {
      read.mockRestore();
    }
    expect(f.readValue(hexId)).toBe(101);
    expect(f.readValue(bareName)).toBe(202);
    expect(f.importedRows()).toBe(0);
    expect(f.sourceFetch).not.toHaveBeenCalled();
  });

  it('serves the current hex owner when both copies have indistinguishable historical writes', async () => {
    const { f, bareName } = await seededLegacyConflict();
    for (const id of [hexId, bareName]) {
      const storage = f.get(id).ctx.storage.kv;
      storage.delete('__chiridion_meta:tenant_activity');
      const quota = storage.get(META_QUOTA_KEY) as PersistedShardQuotaState;
      storage.put(META_QUOTA_KEY, { ...quota, rowsWritten: 1 });
      f.cold(id);
    }
    const route = await f.supervisor(hexId).claimLegacyName(identityFor(hexId), bareName, true);
    expect(route).toMatchObject({
      objectId: hexId,
      conflict: {
        winnerId: hexId, reason: 'current_owner_tie', retainedIds: expect.arrayContaining([bareName]),
        uncertainty: expect.arrayContaining(['historical_write_order_unknown']),
      },
    });
    expect(await (await f.fetch(bareName)).json()).toEqual({ owner: hexId, value: 101 });
    expect(await (await f.fetch(hexId)).json()).toEqual({ owner: hexId, value: 101 });
    expect(await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true, resume: true }))
      .toMatchObject({ status: 'already_migrated', hexId });
    expect(f.readValue(hexId)).toBe(101);
    expect(f.readValue(bareName)).toBe(202);
    expect(f.importedRows()).toBe(0);
    expect(f.sourceFetch).not.toHaveBeenCalled();
  });

  it('inspects a legacy conflict without mutating metadata, rows, alarms or facets', async () => {
    const { f, bareName, canonicalName } = await seededLegacyConflict(false);
    for (const id of [hexId, bareName, canonicalName]) f.get(id);
    const before = [hexId, bareName, canonicalName].map((id) => structuredClone([...f.get(id).values.entries()]));
    const snapshot = await f.supervisor(hexId).inspectLegacyConflict(identityFor(hexId), bareName);
    expect(snapshot.recommendation).toMatchObject({ winnerId: bareName, requiresReview: true });
    expect(snapshot.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ objectId: bareName, tenantServed: true, migrationStatus: 'migrated' }),
      expect.objectContaining({ objectId: hexId, tenantServed: false, migrationStatus: 'migrated' }),
    ]));
    expect([hexId, bareName, canonicalName].map((id) => [...f.get(id).values.entries()])).toEqual(before);
    expect(f.readValue(hexId)).toBe(101);
    expect(f.readValue(bareName)).toBe(202);
    expect(await f.get(hexId).ctx.storage.getAlarm()).toBe(111_111);
    expect(await f.get(bareName).ctx.storage.getAlarm()).toBe(222_222);
    expect(f.get(hexId).abortFacet).not.toHaveBeenCalled();
    expect(f.get(bareName).abortFacet).not.toHaveBeenCalled();
    expect(f.sourceFetch).not.toHaveBeenCalled();
  });

  it('discovers a logical name through the shim without claiming or loading a facet', async () => {
    const { f, bareName, canonicalName } = await seededLegacyConflict(false);
    const ids = [hexId, bareName, canonicalName];
    for (const id of ids) f.get(id);
    const before = ids.map((id) => structuredClone([...f.get(id).values.entries()]));
    const loads = ids.map((id) => f.get(id).loaderGet.mock.calls.length);

    expect(await f.supervisor(canonicalName).resolveLegacyConflictName(identityFor(canonicalName), bareName))
      .toMatchObject({
        hexId, source: 'shim', metadataHexIds: [hexId],
        candidates: expect.arrayContaining([
          expect.objectContaining({ objectId: bareName, legacyHexId: hexId }),
          expect.objectContaining({ objectId: canonicalName }),
        ]),
      });
    expect(f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual(['/__migrate/resolve-id']);
    expect(ids.map((id) => [...f.get(id).values.entries()])).toEqual(before);
    expect(ids.map((id) => f.get(id).loaderGet.mock.calls.length)).toEqual(loads);
    for (const id of ids) expect(f.get(id).abortFacet).not.toHaveBeenCalled();
    expect(f.readValue(hexId)).toBe(101);
    expect(f.readValue(bareName)).toBe(202);
  });

  it('reports foreign source metadata when an operator inspects the wrong explicit hex', async () => {
    const { f, bareName, canonicalName } = await seededLegacyConflict(false);
    const wrongHex = 'b'.repeat(64);
    const ids = [wrongHex, bareName, canonicalName];
    for (const id of ids) f.get(id);
    const before = ids.map((id) => structuredClone([...f.get(id).values.entries()]));
    const loads = ids.map((id) => f.get(id).loaderGet.mock.calls.length);

    const snapshot = await f.supervisor(wrongHex).inspectLegacyConflict(identityFor(wrongHex), bareName);
    expect(snapshot.routeExists).toBe(false);
    expect(snapshot.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ objectId: wrongHex, eligible: true }),
      expect.objectContaining({ objectId: canonicalName, eligible: true }),
      expect.objectContaining({ objectId: bareName, legacyHexId: hexId, eligible: false, exclusionReason: 'different_source_hex' }),
    ]));
    expect(ids.map((id) => [...f.get(id).values.entries()])).toEqual(before);
    expect(ids.map((id) => f.get(id).loaderGet.mock.calls.length)).toEqual(loads);
    for (const id of ids) expect(f.get(id).abortFacet).not.toHaveBeenCalled();
    expect(f.sourceFetch).not.toHaveBeenCalled();
  });

  it('inspects discovered copies before a coordinator route exists without creating one', async () => {
    const { f, bareName, canonicalName } = await seededLegacyConflict(false);
    f.get(hexId).ctx.storage.kv.delete(HEX_ROUTE_KEY);
    const ids = [hexId, bareName, canonicalName];
    for (const id of ids) f.get(id);
    const before = ids.map((id) => structuredClone([...f.get(id).values.entries()]));
    const loads = ids.map((id) => f.get(id).loaderGet.mock.calls.length);

    const snapshot = await f.supervisor(hexId).inspectLegacyConflict(identityFor(hexId), bareName);
    expect(snapshot).toMatchObject({
      routeExists: false, route: { objectId: hexId },
      recommendation: { winnerId: bareName, reason: 'tenant_served' },
    });
    expect(snapshot.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ objectId: bareName, legacyHexId: hexId, eligible: true }),
    ]));
    expect(f.get(hexId).ctx.storage.kv.get(HEX_ROUTE_KEY)).toBeUndefined();
    expect(ids.map((id) => [...f.get(id).values.entries()])).toEqual(before);
    expect(ids.map((id) => f.get(id).loaderGet.mock.calls.length)).toEqual(loads);
    for (const id of ids) expect(f.get(id).abortFacet).not.toHaveBeenCalled();
    expect(f.sourceFetch).not.toHaveBeenCalled();
  });

  it('applies an explicit conflict choice with revision fencing and refreshes stale aliases', async () => {
    const { f, bareName, canonicalName } = await seededLegacyConflict();
    const coordinator = f.supervisor(hexId);
    const first = await coordinator.inspectLegacyConflict(identityFor(hexId), bareName);
    f.get(bareName).ctx.storage.kv.put('__chiridion_meta:tenant_activity', { lastTenantServedAt: Date.now() + 1 });
    await expect(coordinator.resolveLegacyConflict(identityFor(hexId), bareName, first.revision, bareName))
      .rejects.toThrow('metadata changed');
    expect(f.get(hexId).ctx.storage.kv.get(HEX_ROUTE_KEY)).toMatchObject({ objectId: hexId });
    for (const id of [hexId, bareName, canonicalName]) {
      expect(f.get(id).ctx.storage.kv.get('__chiridion_meta:conflict_hold')).toBeUndefined();
    }

    const current = await coordinator.inspectLegacyConflict(identityFor(hexId), bareName);
    const applied = await coordinator.resolveLegacyConflict(identityFor(hexId), bareName, current.revision, bareName);
    expect(applied).toMatchObject({
      applied: true, route: {
        objectId: bareName, revision: 1,
        conflict: { explicitOverride: true, reason: 'operator_selected', retainedIds: expect.arrayContaining([hexId]) },
      },
    });
    await expect(coordinator.resolveLegacyConflict(identityFor(hexId), bareName, current.revision, hexId))
      .rejects.toThrow('metadata changed');
    // An old local forwarding record cannot keep writing to the losing copy.
    f.get(canonicalName).ctx.storage.kv.put('__chiridion_meta:legacy_route', { objectId: hexId, hexId });
    expect(await (await f.fetch(canonicalName, 204)).json()).toEqual({ owner: bareName, value: 204 });
    expect(f.readValue(hexId)).toBe(101);
    expect(f.readValue(bareName)).toBe(204);
    expect(await f.get(hexId).ctx.storage.getAlarm()).toBe(111_111);
    expect(await f.get(bareName).ctx.storage.getAlarm()).toBe(222_222);
    expect(f.importedRows()).toBe(0);
  });

  it('refreshes a stale winning pointer for status and alarms after a conflict election', async () => {
    const { f, bareName } = await seededLegacyConflict(false);
    expect((await f.fetch(bareName)).status).toBe(200);
    const winner = f.get(bareName);
    const stalePointer = { objectId: hexId, hexId };

    // A failed release RPC can leave the elected owner with its old forwarding
    // pointer. Read-only status and native alarms must consult the coordinator.
    winner.ctx.storage.kv.put('__chiridion_meta:legacy_route', stalePointer);
    expect(await f.supervisor(bareName).getMigrationStatus()).toMatchObject({
      state: { status: 'migrated', legacyHexId: hexId }, alarmMs: 222_222,
    });
    expect(winner.ctx.storage.kv.get('__chiridion_meta:legacy_route')).toEqual(stalePointer);

    winner.ctx.storage.kv.put('__chiridion_meta:legacy_route', stalePointer);
    await f.supervisor(bareName).alarm();
    expect(winner.facet.__chiridionRunAlarm).toHaveBeenCalledTimes(1);
    expect(f.get(hexId).facet.__chiridionRunAlarm).not.toHaveBeenCalled();
    expect(winner.ctx.storage.kv.get('__chiridion_meta:legacy_route')).toEqual(stalePointer);
    expect(f.readValue(hexId)).toBe(101);
    expect(f.readValue(bareName)).toBe(202);
  });

  it('holds native alarm mutations while a conflict candidate is quiesced', async () => {
    const { f, bareName } = await seededLegacyConflict(false);
    expect((await f.fetch(bareName)).status).toBe(200);
    const candidate = f.supervisor(bareName);
    const token = 'synthetic-conflict-hold';
    await candidate.prepareLegacyConflict(identityFor(bareName), token, Date.now() + 10_000, hexId);
    try {
      await expect(candidate.setFacetAlarm(333_333)).rejects.toMatchObject({ code: 'DYNAMIC_MIGRATION_PENDING' });
      await expect(candidate.deleteFacetAlarm()).rejects.toMatchObject({ code: 'DYNAMIC_MIGRATION_PENDING' });
      expect(await f.get(bareName).ctx.storage.getAlarm()).toBe(222_222);
    } finally {
      candidate.releaseLegacyConflict(token);
    }
    await candidate.deleteFacetAlarm();
    expect(await f.get(bareName).ctx.storage.getAlarm()).toBeNull();
  });

  it('fences an alarm RPC started before a conflict hold even after the hold releases', async () => {
    const { f, bareName } = await seededLegacyConflict(false);
    expect((await f.fetch(bareName)).status).toBe(200);
    const candidate = f.supervisor(bareName);
    const routeReader = candidate as unknown as { currentLegacyDestination(identity?: SupervisorIdentity): Promise<string | undefined> };
    const originalRead = routeReader.currentLegacyDestination.bind(candidate);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    // Exempt apps skip quota storage; pause the mandatory routing lookup instead.
    const read = vi.spyOn(routeReader, 'currentLegacyDestination').mockImplementationOnce(async (identity) => {
      entered.resolve();
      await resume.promise;
      return originalRead(identity);
    });
    const pendingAlarm = candidate.setFacetAlarm(333_333);
    // Observe rejection immediately so a deliberately blocked call cannot become
    // an unhandled rejection while the coordinator prepares the candidate.
    const rejected = expect(pendingAlarm).rejects.toMatchObject({ code: 'DYNAMIC_MIGRATION_PENDING' });
    await entered.promise;
    const token = 'synthetic-raced-alarm-hold';
    try {
      await candidate.prepareLegacyConflict(identityFor(bareName), token, Date.now() + 10_000, hexId);
      candidate.releaseLegacyConflict(token);
      resume.resolve();
      await rejected;
      expect(await f.get(bareName).ctx.storage.getAlarm()).toBe(222_222);
    } finally {
      resume.resolve();
      candidate.releaseLegacyConflict(token);
      read.mockRestore();
    }
  });

  it('adopts a verified hex import after flip, preserves a write across cold starts and resumes without copying rows', async () => {
    const org = (testEnv as typeof testEnv & { ORG: NonNullable<SupervisorEnv['ORG']> }).ORG;
    const stub = org.get(org.idFromName('hex-adoption-real-sqlite'));
    await runInDurableObject(stub, async (_instance, state) => {
      const f = adoptionFixture(state.storage);
      expect(await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true })).toMatchObject({ status: 'migrated', hexId });
      expect(f.importedRows()).toBe(2);
      f.setMode('dynamic');
      f.sourceFetch.mockClear();

      expect(await (await f.fetch(nameId)).json()).toEqual({ owner: hexId, value: 10 });
      expect(f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual(['/__migrate/resolve-id']);
      expect(f.get(nameId).importerFetch).not.toHaveBeenCalled();
      expect(f.importedRows()).toBe(2);
      expect(await (await f.fetch(nameId, 41)).json()).toEqual({ owner: hexId, value: 41 });
      f.cold(hexId);
      f.cold(nameId);
      f.sourceFetch.mockClear();
      expect(await (await f.fetch(nameId)).json()).toEqual({ owner: hexId, value: 41 });
      expect(await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true, resume: true })).toMatchObject({ status: 'already_migrated', hexId });
      expect(f.sourceFetch).not.toHaveBeenCalled();
      expect(f.importedRows()).toBe(2);
      expect(state.storage.sql.exec<{ owner: string; value: number }>('SELECT owner, value FROM hex_adoption_rows WHERE id = 1').toArray())
        .toEqual([{ owner: hexId, value: 41 }]);
      expect(await f.supervisor(nameId).getMigrationStatus()).toEqual(await f.supervisor(hexId).getMigrationStatus());
      expect((await f.supervisor(nameId).getMigrationStatus()).verification).toMatchObject({
        source: { tableCounts: { rows: 2 }, sqliteSequence: [{ name: 'rows', seq: 9 }] },
        target: { tableCounts: { rows: 2 }, integrityOk: true },
      });
    });
  });

  it('coalesces simultaneous name access and hex callers onto the same imported facet', async () => {
    const f = adoptionFixture();
    await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true });
    f.sourceFetch.mockClear();
    const responses = await Promise.all([
      f.fetch(nameId), f.fetch(nameId), f.fetch(hexId), f.fetch(nameId),
    ]);
    for (const response of responses) expect(await response.json()).toEqual({ owner: hexId, value: 10 });
    expect(JSON.parse(String(await f.supervisor(nameId).rpcCall(identityFor(nameId), 'read', []))))
      .toEqual({ owner: hexId, value: 10 });
    expect(f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual(['/__migrate/resolve-id']);
    expect(f.importedRows()).toBe(2);
    expect(f.get(nameId).facet.fetch).not.toHaveBeenCalled();
    expect(f.get(hexId).ctx.storage.kv.get(HEX_ROUTE_KEY)).toMatchObject({ objectId: hexId, claimedName: nameId, served: true });
  });

  it('keeps forwarded HTTP and RPC streams alive across the adopted-name hop', async () => {
    const f = adoptionFixture();
    await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true });
    const httpStream = new Response('event: ready\ndata: ok\n\n').body!;
    f.get(hexId).facet.fetch.mockResolvedValueOnce(new Response(httpStream, { headers: { 'Content-Type': 'text/event-stream' } }));
    const response = await f.fetch(nameId);
    expect(response.body).not.toBe(httpStream);
    expect(f.get(nameId).backgroundTasks).toHaveLength(1);
    expect(await response.text()).toBe('event: ready\ndata: ok\n\n');

    const rpcStream = new Response('rpc chunk').body!;
    f.get(hexId).facet.__chiridionCallMethod.mockResolvedValueOnce(rpcStream as never);
    const remoteCall = f.supervisor(hexId).rpcCall.bind(f.supervisor(hexId));
    vi.spyOn(f.supervisor(hexId), 'rpcCall').mockImplementation(async (...args) => {
      const remoteResult = await remoteCall(...args);
      const enveloped = args[3]?.errorsAsValues === true;
      const remoteValue = enveloped ? (remoteResult as { value: unknown }).value : remoteResult;
      if (!(remoteValue instanceof ReadableStream)) return remoteResult;
      // A real RPC hop exposes a remote stream. Direct fixture calls otherwise
      // pipe one IdentityTransformStream into another in the same isolate, which
      // workerd explicitly does not implement. Model the RPC stream boundary.
      const reader = remoteValue.getReader();
      const stream = new ReadableStream({
        async pull(controller) {
          const chunk = await reader.read();
          if (chunk.done) controller.close();
          else controller.enqueue(chunk.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return enveloped ? { ...(remoteResult as { ok: true; value: unknown }), value: stream } : stream;
    });
    const result = await f.supervisor(nameId).rpcCall(identityFor(nameId), 'read', []);
    expect(result).toBeInstanceOf(ReadableStream);
    expect(result).not.toBe(rpcStream);
    expect(f.get(nameId).backgroundTasks).toHaveLength(2);
    expect(await new Response(result as ReadableStream).text()).toBe('rpc chunk');
    await f.get(nameId).settled();
    await f.get(hexId).settled();
    expect(f.importedRows()).toBe(2);
  });

  it('keeps user code behind the durable admission fence when the coordinator call fails', async () => {
    const f = adoptionFixture();
    await f.supervisor(nameId).migrateFromWfpShim(identityFor(nameId));
    const mark = vi.spyOn(f.supervisor(hexId), 'markLegacyRouteServed').mockRejectedValueOnce(new Error('coordinator unavailable'));
    await expect(f.fetch(nameId)).rejects.toThrow('coordinator unavailable');
    expect(f.get(nameId).facet.fetch).not.toHaveBeenCalled();
    expect(await (await f.fetch(nameId, 35)).json()).toEqual({ owner: nameId, value: 35 });
    expect(mark).toHaveBeenCalledTimes(2);
    expect(f.importedRows()).toBe(2);
  });

  it('arbitrates concurrent first name access and background import without making two writable copies', async () => {
    const f = adoptionFixture();
    const [response, result] = await Promise.all([
      f.fetch(nameId),
      f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true }),
    ]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ value: 10 });
    expect(['migrated', 'already_migrated']).toContain(result.status);
    expect(f.importedRows()).toBe(2);
    await f.fetch(nameId, 72);
    expect(await (await f.fetch(hexId)).json()).toMatchObject({ value: 72 });
    const route = f.get(hexId).ctx.storage.kv.get(HEX_ROUTE_KEY) as { objectId: string };
    expect(f.readValue(route.objectId)).toBe(72);
    expect(f.readValue(route.objectId === hexId ? nameId : hexId)).toBeUndefined();
  });

  it('claims a legacy checkpoint hex before resuming its rows without the old shim resolver', async () => {
    const f = adoptionFixture(undefined, 'dynamic_migrating', false);
    const epoch = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch);
    const source = f.sourceFetch.getMockImplementation()!;
    f.sourceFetch.mockImplementation(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/__migrate/resolve-id') return new Response('Unknown migration path', { status: 404 });
      if (url.pathname === '/__migrate/export-sql') {
        if (url.searchParams.get('afterRowid') === '1') {
          return Response.json({ table: 'rows', columns: ['id', 'value'], hasRowid: true,
            rows: [{ rowid: 2, values: [2, 20] }], done: true });
        }
        clock.mockReturnValue(epoch + 5_000);
        return Response.json({ table: 'rows', columns: ['id', 'value'], hasRowid: true,
          rows: [{ rowid: 1, values: [1, 10] }], nextCursor: 1, done: false });
      }
      return source(request);
    });
    expect(await f.supervisor(nameId).migrateFromWfpShim(identityFor(nameId), { budgetMs: 5_000 }))
      .toMatchObject({ status: 'in_progress' });
    const namedStorage = f.get(nameId).ctx.storage.kv;
    namedStorage.put('__chiridion_meta:migration', { status: 'in_progress' });
    namedStorage.delete('__chiridion_meta:legacy_route');
    const hexStorage = f.get(hexId).ctx.storage.kv;
    hexStorage.delete(HEX_ROUTE_KEY);
    f.cold(nameId);
    f.cold(hexId);
    const importRows = f.get(nameId).importerFetch.getMockImplementation()!;
    f.get(nameId).importerFetch.mockImplementation(async (request) => {
      if (new URL(request.url).pathname === '/__import/rows') {
        expect(hexStorage.get(HEX_ROUTE_KEY)).toMatchObject({ objectId: nameId, claimedName: nameId });
      }
      return importRows(request);
    });
    clock.mockReturnValue(epoch + 6_000);
    f.enableMarker();
    f.sourceFetch.mockClear();
    const outcomes = await Promise.all([
      f.supervisor(nameId).migrateFromWfpShim(identityFor(nameId), { resume: true, budgetMs: 5_000 }),
      f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true }),
    ]);
    expect(outcomes.every((outcome) => ['migrated', 'already_migrated'].includes(outcome.status))).toBe(true);
    expect(f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).not.toContain('/__migrate/resolve-id');
    expect(f.importedRows()).toBe(2);
    expect(await (await f.fetch(hexId)).json()).toEqual({ owner: nameId, value: 10 });
  });

  it('keeps the native alarm on the physical destination through name adoption', async () => {
    const f = adoptionFixture();
    f.freeze.alarmMs = Date.now() + 60_000;
    await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true });
    const before = await f.supervisor(hexId).getMigrationStatus();
    await f.fetch(nameId);
    expect((await f.supervisor(nameId).getMigrationStatus()).alarmMs).toBe(before.alarmMs);
    expect(before.alarmMs).toBe(f.freeze.alarmMs);
    await f.supervisor(nameId).alarm();
    expect(f.get(nameId).facet.__chiridionRunAlarm).not.toHaveBeenCalled();
    expect(f.get(hexId).facet.__chiridionRunAlarm).not.toHaveBeenCalled();
    await f.supervisor(hexId).alarm();
    expect(f.get(hexId).facet.__chiridionRunAlarm).toHaveBeenCalledTimes(1);
    expect(f.importedRows()).toBe(2);
  });

  it('preserves pre-existing named Dynamic state and rejects an import over its writes', async () => {
    const f = adoptionFixture(undefined, 'dynamic', false);
    expect(await (await f.fetch(nameId, 99)).json()).toEqual({ owner: nameId, value: 99 });
    f.enableMarker();
    f.setMode('dynamic_migrating');
    await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true });
    expect(await (await f.fetch(nameId)).json()).toEqual({ owner: nameId, value: 99 });
    expect(await (await f.fetch(hexId)).json()).toEqual({ owner: nameId, value: 99 });
    expect(f.get(hexId).ctx.storage.kv.get(HEX_ROUTE_KEY)).toMatchObject({ objectId: nameId, claimedName: nameId, served: true });
    const copied = f.importedRows();
    await expect(f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true, resume: true }))
      .rejects.toMatchObject({ errorCode: 'IMPORT_DESTINATION_ACTIVE' });
    expect(f.importedRows()).toBe(copied);
    expect(f.readValue(nameId)).toBe(99);
    await f.supervisor(hexId).alarm();
    expect(f.get(hexId).facet.__chiridionRunAlarm).not.toHaveBeenCalled();
  });

  it('preserves a legacy completed hex facet before any routing metadata exists', async () => {
    const f = adoptionFixture(undefined, 'dynamic', false);
    expect(await (await f.fetch(hexId, 103)).json()).toEqual({ owner: hexId, value: 103 });
    // Old supervisor versions recorded completion but not the later admission or
    // routing markers. Its facet may already contain writes newer than WfP.
    const storage = f.get(hexId).ctx.storage.kv;
    storage.put('__chiridion_meta:migration', { status: 'migrated', legacyHexId: hexId });
    storage.delete('__chiridion_meta:tenant_served');
    expect(storage.get(HEX_ROUTE_KEY)).toBeUndefined();
    f.cold(hexId);
    f.enableMarker();
    f.setMode('dynamic_migrating');
    expect(await (await f.fetch(nameId)).json()).toEqual({ owner: hexId, value: 103 });
    expect(storage.get(HEX_ROUTE_KEY)).toMatchObject({ objectId: hexId, claimedName: nameId, served: true });
    expect(f.get(nameId).facet.fetch).not.toHaveBeenCalled();
    expect(f.importedRows()).toBe(0);
    expect(f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual(['/__migrate/resolve-id']);
  });

  it('rejects another name for an adopted hex and rejects force after tenant work', async () => {
    const f = adoptionFixture();
    await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true });
    await f.fetch(nameId, 56);
    expect((await f.fetch('name:other')).status).toBe(503);
    await expect(f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { force: true }))
      .rejects.toThrow('already admitted Dynamic tenant work');
    expect(f.readValue(hexId)).toBe(56);
    expect(f.importedRows()).toBe(2);
  });

  it('keeps new unique Dynamic identities independent from legacy name resolution', async () => {
    const f = adoptionFixture();
    const uniqueId = 'unique:15a2052b-63c0-4cc1-8ccf-d22ce4a619b4';
    expect(await (await f.fetch(uniqueId, 27)).json()).toEqual({ owner: uniqueId, value: 27 });
    f.cold(uniqueId);
    expect(await (await f.fetch(uniqueId)).json()).toEqual({ owner: uniqueId, value: 27 });
    expect(f.sourceFetch).not.toHaveBeenCalled();
    expect(f.importedRows()).toBe(0);
    expect(f.get(uniqueId).ctx.storage.kv.get(HEX_ROUTE_KEY)).toBeUndefined();
  });

  it('keeps legacy lazy imports usable before the resolver shim capability is installed', async () => {
    const f = adoptionFixture(undefined, 'dynamic_migrating', false);
    const source = f.sourceFetch.getMockImplementation()!;
    f.sourceFetch.mockImplementation(async (request) => new URL(request.url).pathname === '/__migrate/resolve-id'
      ? new Response('Unknown migration path', { status: 404 })
      : source(request));
    expect(await (await f.fetch(nameId)).json()).toEqual({ owner: nameId, value: 10 });
    expect(f.importedRows()).toBe(2);
    // Before hex coordination, idFromString followed the alias in the router;
    // it never addressed the hex supervisor directly after a named import.
    const router = f.router();
    const response = await router.fetchObject(appId, className, hexId, new Request('https://adoption.test/'));
    expect(await response.json()).toEqual({ owner: nameId, value: 10 });
    expect(JSON.parse(String(await router.rpcObject(appId, className, hexId, 'read', []))))
      .toEqual({ owner: nameId, value: 10 });
    expect(f.importedRows()).toBe(2);
    const sourcePaths = f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname);
    expect(sourcePaths).not.toContain('/__migrate/resolve-id');
    expect(sourcePaths[0]).toBe('/__migrate/freeze');
    // The one final verification belongs to the normal import, not a routing probe.
    expect(sourcePaths.filter((path) => path === '/__migrate/verify-counts')).toHaveLength(1);
  });

  it('fails closed on a missing resolver after the permanent routing marker is published', async () => {
    const f = adoptionFixture();
    const source = f.sourceFetch.getMockImplementation()!;
    f.sourceFetch.mockImplementation(async (request) => new URL(request.url).pathname === '/__migrate/resolve-id'
      ? new Response('Unknown migration path', { status: 404 })
      : source(request));
    expect((await f.fetch(nameId)).status).toBe(503);
    expect(f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual(['/__migrate/resolve-id']);
    expect(f.importedRows()).toBe(0);
    expect(f.get(nameId).facet.fetch).not.toHaveBeenCalled();
  });

  it('adopts the legacy owner after a transient routing marker error', async () => {
    const f = adoptionFixture();
    await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true });
    const { r2Get } = f.get(nameId);
    const read = r2Get.getMockImplementation()!;
    const markerKey = dynamicDoHexRoutingKey(appId);
    let markerReads = 0;
    r2Get.mockImplementation(async (key) => {
      if (key === markerKey && ++markerReads === 1) {
        throw new Error('get: We encountered an internal error. Please try again. (10001)');
      }
      return read(key);
    });

    const response = await f.fetch(nameId);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ owner: hexId, value: 10 });
    expect(markerReads).toBe(2);
    expect(f.importedRows()).toBe(2);
    expect(f.get(nameId).facet.fetch).not.toHaveBeenCalled();
  });

  it('fails closed when the permanent routing marker cannot be read', async () => {
    const f = adoptionFixture();
    const fixture = f.get(nameId);
    const read = fixture.r2Get.getMockImplementation()!;
    fixture.r2Get.mockImplementation(async (key) => {
      if (key === dynamicDoHexRoutingKey(appId)) throw new Error('routing marker unavailable');
      return read(key);
    });

    expect((await f.fetch(nameId)).status).toBe(503);
    await expect(f.supervisor(nameId).rpcCall(identityFor(nameId), 'read', []))
      .rejects.toMatchObject({
        message: expect.stringContaining('migration is still in progress'),
        code: 'DYNAMIC_MIGRATION_PENDING', status: 503, retryAfter: 2,
      });
    expect(f.sourceFetch).not.toHaveBeenCalled();
    expect(f.importedRows()).toBe(0);
    expect(fixture.facet.fetch).not.toHaveBeenCalled();
    expect(fixture.facet.__chiridionCallMethod).not.toHaveBeenCalled();
  });

  it('bounds a hanging claim RPC and disposes its pipeline before returning a retryable response', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const f = adoptionFixture();
      const dispose = vi.fn();
      const hangingClaim = Object.assign(new Promise<never>(() => {}), { [Symbol.dispose]: dispose });
      const claim = vi.spyOn(f.supervisor(hexId), 'claimLegacyName').mockImplementation(() => hangingClaim);
      const request = f.fetch(nameId);
      await vi.advanceTimersByTimeAsync(0);
      expect(claim).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await request).status).toBe(503);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(f.get(nameId).facet.fetch).not.toHaveBeenCalled();
      expect(f.importedRows()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails fast on contradictory durable pointers without entering either facet', async () => {
    const f = adoptionFixture();
    await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true });
    await f.fetch(nameId);
    // Simulate conflicting persisted pointers from different earlier versions:
    // name -> hex and hex -> name. Neither path may recurse indefinitely.
    f.get(hexId).ctx.storage.kv.put(HEX_ROUTE_KEY, { objectId: nameId, claimedName: nameId, served: true });
    f.get(nameId).facet.fetch.mockClear();
    f.get(hexId).facet.fetch.mockClear();

    expect((await f.fetch(nameId)).status).toBe(503);
    await expect(f.supervisor(nameId).rpcCall(identityFor(nameId), 'read', []))
      .rejects.toMatchObject({ code: 'DYNAMIC_MIGRATION_PENDING', status: 503 });
    await expect(f.supervisor(nameId).getMigrationStatus())
      .rejects.toThrow('Legacy routing cycle detected');
    await expect(f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true }))
      .rejects.toMatchObject({ errorCode: 'LEGACY_ROUTING_CYCLE' });
    expect(f.get(nameId).facet.fetch).not.toHaveBeenCalled();
    expect(f.get(hexId).facet.fetch).not.toHaveBeenCalled();
    expect(f.get(nameId).facet.__chiridionCallMethod).not.toHaveBeenCalled();
    expect(f.get(hexId).facet.__chiridionCallMethod).not.toHaveBeenCalled();
    expect(f.importedRows()).toBe(2);
  });

  it('keeps a legacy bare alias as the physical owner through canonical adoption and import reruns', async () => {
    const f = adoptionFixture(undefined, 'dynamic_migrating', false);
    const bareName = 'global-reset-20261123';
    const canonicalName = `name:${bareName}`;
    expect(await f.supervisor(bareName).migrateFromWfpShim(identityFor(bareName)))
      .toMatchObject({ status: 'migrated', hexId });
    expect(await (await f.fetch(bareName, 87)).json()).toEqual({ owner: bareName, value: 87 });
    f.enableMarker();
    f.sourceFetch.mockClear();

    expect(await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true }))
      .toMatchObject({ status: 'already_migrated', hexId });
    expect(await (await f.fetch(canonicalName)).json()).toEqual({ owner: bareName, value: 87 });
    expect(await f.supervisor(hexId).migrateFromWfpShim(identityFor(hexId), { pendingByHex: true, resume: true }))
      .toMatchObject({ status: 'already_migrated', hexId });
    expect(f.get(hexId).ctx.storage.kv.get(HEX_ROUTE_KEY))
      .toMatchObject({ objectId: bareName, claimedName: canonicalName, served: true });
    expect(f.readValue(canonicalName)).toBeUndefined();
    expect(f.readValue(hexId)).toBeUndefined();
    expect(f.readValue(bareName)).toBe(87);
    expect(f.sourceFetch.mock.calls.map(([request]) => new URL(request.url).pathname))
      .toEqual(['/__migrate/resolve-id']);
    expect(f.importedRows()).toBe(2);
    expect(f.get(canonicalName).importerFetch).not.toHaveBeenCalled();
  });
});

describe('TenantObjectSupervisorDO alarm budget', () => {
  const dynamicAccess = { quota_tier: 'free', org_id: bundle.orgId, is_public: true, runtime_mode: 'dynamic', bundle_r2_key: bundleR2Key, bundle_sha: bundleSha } as const;
  const epoch = Date.UTC(2026, 10, 28, 12, 0, 0);

  function doRequest(): Request {
    return new Request('https://migration-test.example', {
      headers: { 'x-chiridion-app-id': appId, 'x-chiridion-do-class': className, 'x-chiridion-do-id': objectId },
    });
  }

  function quotaState(overrides: Partial<PersistedShardQuotaState>, nowMs = epoch): PersistedShardQuotaState {
    return { dayBucket: currentUtcDayBucket(nowMs), rowsRead: 0, rowsWritten: 0, alarmsFired: 0, trips: 0, lastTripReason: null, lastUpdatedAt: nowMs, ...overrides };
  }

  afterEach(() => vi.restoreAllMocks());

  describe('runaway per-app cap', () => {
    const overVerdict = () => ({
      over: true, reason: 'app_daily_rows_written', limit: 25_000_000, observed: 25_000_001, day: currentUtcDayBucket(epoch),
      runaway: { reason: 'app_daily_rows_written', limit: 25_000_000, observed: 25_000_001 },
    });
    const quotaNs = (verdict: () => unknown) => ({
      idFromName: (name: string) => name,
      get: () => ({ report: async () => verdict(), recordQuotaTrip: async () => {} }),
    });

    it('re-arms the alarm at the next UTC day while an app is over the runaway cap, then runs the handler after the rollover', async () => {
      let verdict: unknown = overVerdict();
      const { supervisor, createSupervisor, facet, setAlarm, setAppAccessInfo } = setup(undefined, { appQuota: quotaNs(() => verdict), quotaMode: 'enforce' });
      setAppAccessInfo(dynamicAccess);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch);
      await supervisor.fetch(doRequest()); // primes the stored identity
      const cold = createSupervisor();
      await cold.alarm();

      expect(facet.__chiridionRunAlarm).not.toHaveBeenCalled();
      expect(setAlarm).toHaveBeenCalledTimes(1);
      const deferredTo = setAlarm.mock.calls[0]![0] as number;
      expect(deferredTo).toBeGreaterThanOrEqual(nextUtcDayStartMs(epoch));
      expect(deferredTo).toBeLessThan(nextUtcDayStartMs(epoch) + 60_000);

      clock.mockReturnValue(deferredTo);
      verdict = { over: false, day: currentUtcDayBucket(deferredTo) };
      await cold.alarm();
      expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(1);
      expect(setAlarm).toHaveBeenCalledTimes(1);
    });

    it.each(['enforce', 'observe'])('answers fetch with 429 and throws on RPC above the runaway cap in %s mode', async (quotaMode) => {
      const { supervisor, setAppAccessInfo, facet } = setup(undefined, { appQuota: quotaNs(overVerdict), quotaMode, quotaEnforceLimits: '' });
      setAppAccessInfo(dynamicAccess);
      vi.spyOn(Date, 'now').mockReturnValue(epoch);
      const res = await supervisor.fetch(doRequest());
      expect(res.status).toBe(429);
      expect(await res.text()).toBe(quotaExceededMessage('free', 'app_daily_rows_written'));
      expect(facet.fetch).not.toHaveBeenCalled();
      await expect(
        (supervisor as unknown as { rpcCall: (...a: unknown[]) => Promise<unknown> }).rpcCall(
          { supervisorKey: `${appId}:${className}:${objectId}`, dispatchScriptName: appId, className, objectId }, 'read', [],
        ),
      ).rejects.toThrow(quotaExceededMessage('free', 'app_daily_rows_written'));
    });

    it('does not treat a tier-only observation as a runaway block', async () => {
      const { supervisor, setAppAccessInfo } = setup(undefined, { appQuota: quotaNs(() => ({ ...overVerdict(), runaway: undefined })) });
      setAppAccessInfo(dynamicAccess);
      vi.spyOn(Date, 'now').mockReturnValue(epoch);
      expect((await supervisor.fetch(doRequest())).status).toBe(200);
    });
  });

  it.each(['free', 'starter', 'pro'] as const)('blocks the %s daily shard limit for fetch and RPC, then immediately permits observe mode', async (tier) => {
    const { supervisor, facet, values, env, setAppAccessInfo } = setup(undefined, { quotaMode: 'enforce' });
    setAppAccessInfo({ ...dynamicAccess, quota_tier: tier });
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ rowsWritten: QUOTA_LIMITS_BY_TIER[tier].maxRowsWrittenPerDay }));
    const ae = vi.fn();
    env.APP_USAGE_AE = { writeDataPoint: ae } as unknown as AnalyticsEngineDataset;
    const response = await supervisor.fetch(doRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(await response.text()).toBe(quotaExceededMessage(tier, 'daily_rows_written'));
    await expect(supervisor.rpcCall(identity, 'read', [])).rejects.toThrow(quotaExceededMessage(tier, 'daily_rows_written'));
    expect(facet.fetch).not.toHaveBeenCalled();
    expect(facet.__chiridionCallMethod).not.toHaveBeenCalled();
    expect(ae.mock.calls.filter(([point]) => point.blobs[2] === 'quota_trip').map(([point]) => point.blobs[5])).toEqual(['enforced', 'enforced']);

    env.APP_TIER_QUOTA_MODE = 'observe';
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
    await expect(supervisor.rpcCall(identity, 'read', [])).resolves.toBe('rpc');
    env.APP_TIER_QUOTA_MODE = 'enforce';
    expect((await supervisor.fetch(doRequest())).status).toBe(429);
  });

  it('applies the 100,000 Free daily writes to world-market-pulse--gdkwju and delivers the error to its caller', async () => {
    const name = 'world-market-pulse--gdkwju';
    const record = { ...bundle, appId: name, dispatchScriptName: name };
    const { supervisor, facet, values, env, edgeFetch, setAppAccessInfo } = setup(undefined, { record, quotaMode: 'enforce' });
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: dynamicBundleObjectKey(name, record.bundleSha), quota_tier: 'free' });
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ rowsWritten: 100_000 }));
    const ae = vi.fn();
    env.APP_USAGE_AE = { writeDataPoint: ae } as unknown as AnalyticsEngineDataset;
    const response = await supervisor.fetch(new Request('https://world-market-pulse--gdkwju.camelai.app/data', {
      headers: {
        'x-chiridion-app-id': name,
        'x-chiridion-do-class': className,
        'x-chiridion-do-id': objectId,
        'x-chiridion-bundle-key': dynamicBundleObjectKey(name, record.bundleSha),
        'x-chiridion-quota-tier': 'free',
      },
    }));
    expect(response.status).toBe(429);
    expect(await response.text()).toBe("This app reached its free plan's daily database limit. It resets at midnight UTC; upgrade the plan for higher limits.");
    const rpcResponse = await edgeFetch('/rpc', 'dynamic');
    expect(rpcResponse.status).toBe(429);
    expect(await rpcResponse.text()).toBe(quotaExceededMessage('free', 'daily_rows_written'));
    expect(facet.fetch).not.toHaveBeenCalled();
    expect(facet.__chiridionCallMethod).not.toHaveBeenCalled();
    expect(ae).toHaveBeenCalledWith(expect.objectContaining({ indexes: [name], blobs: ['org-1', className, 'quota_trip', 'free', 'shard', 'enforced', expect.any(String)] }));
  });

  it.each(['enterprise', 'exempt'] as const)('keeps %s (SECLOCK) fetch, RPC and alarms unlimited', async (tier) => {
    const { supervisor, facet, values, setAlarm, setAppAccessInfo } = setup(undefined, { quotaMode: 'enforce' });
    setAppAccessInfo({ ...dynamicAccess, org_id: 'SECLOCK', quota_tier: tier });
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ rowsWritten: Number.MAX_SAFE_INTEGER, rowsRead: Number.MAX_SAFE_INTEGER, alarmsFired: Number.MAX_SAFE_INTEGER }));
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
    await expect(supervisor.rpcCall(identity, 'read', [])).resolves.toBe('rpc');
    await supervisor.alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledOnce();
    await supervisor.setFacetAlarm(epoch + 1, undefined, tier);
    expect(setAlarm).toHaveBeenLastCalledWith(epoch + 1, undefined);
  });

  it.each(['free', 'starter', 'pro'] as const)('defers %s alarms with an enforced metric once the daily budget is spent', async (tier) => {
    const { supervisor, facet, values, setAlarm, setAppAccessInfo, env } = setup(undefined, { quotaMode: 'enforce' });
    setAppAccessInfo({ ...dynamicAccess, quota_tier: tier });
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ alarmsFired: QUOTA_LIMITS_BY_TIER[tier].alarmDailyBudget }));
    const ae = vi.fn();
    env.APP_USAGE_AE = { writeDataPoint: ae } as unknown as AnalyticsEngineDataset;
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
    await supervisor.alarm();
    expect(facet.__chiridionRunAlarm).not.toHaveBeenCalled();
    expect(setAlarm.mock.calls.at(-1)?.[0]).toBeGreaterThanOrEqual(nextUtcDayStartMs(epoch));
    expect(ae.mock.calls.some(([point]) => point.blobs[2] === 'quota_trip' && point.blobs[5] === 'enforced')).toBe(true);
    env.APP_TIER_QUOTA_MODE = 'observe';
    await supervisor.alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledOnce();
  });

  it.each(['free', 'starter', 'pro'] as const)('clamps the %s alarm interval only when selected, without emitting quota trips', async (tier) => {
    const { supervisor, setAlarm, setAppAccessInfo, env } = setup(undefined, { quotaMode: 'enforce' });
    setAppAccessInfo({ ...dynamicAccess, quota_tier: tier });
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    await supervisor.fetch(doRequest());
    const ae = vi.fn();
    env.APP_USAGE_AE = { writeDataPoint: ae } as unknown as AnalyticsEngineDataset;
    await supervisor.setFacetAlarm(epoch + 1, undefined, tier);
    expect(setAlarm).toHaveBeenLastCalledWith(epoch + QUOTA_LIMITS_BY_TIER[tier].alarmMinIntervalMs, undefined);
    expect(ae.mock.calls.some(([point]) => point.blobs[2] === 'quota_trip')).toBe(false);
    env.APP_TIER_QUOTA_MODE = 'observe';
    await supervisor.setFacetAlarm(epoch + 1, undefined, tier);
    expect(setAlarm).toHaveBeenLastCalledWith(epoch + 1, undefined);
  });

  it('keeps operator migration status and alarm repair available while tenant work is blocked', async () => {
    const { supervisor, facet, values, setAppAccessInfo } = setup(undefined, { quotaMode: 'enforce' });
    setAppAccessInfo(dynamicAccess);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ rowsWritten: QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay }));
    expect((await supervisor.fetch(doRequest())).status).toBe(429);
    await expect(supervisor.getMigrationStatus()).resolves.toMatchObject({ verificationVersion: 1, alarmHoldVersion: 1 });
    await expect(supervisor.rearmAlarmOnce()).resolves.toEqual({ status: 'rearmed', at: epoch + 1_000 });
    expect(facet.fetch).not.toHaveBeenCalled();
  });

  it('requires each limit to be selected before enforcing it', async () => {
    const { supervisor, values, env, setAppAccessInfo } = setup(undefined, { quotaMode: 'enforce', quotaEnforceLimits: '' });
    setAppAccessInfo(dynamicAccess);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ rowsWritten: 100_000, rowsRead: 25_000_000 }));
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
    env.APP_TIER_QUOTA_ENFORCE_LIMITS = 'daily_rows_read';
    const response = await supervisor.fetch(doRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get('X-CamelAI-Quota-Exceeded')).toBe('daily_rows_read');
    env.APP_TIER_QUOTA_ENFORCE_LIMITS = 'subrequests';
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
  });

  it('checks every aggregate trip when only a later limit is selected', async () => {
    const report = vi.fn(async () => ({ over: true, day: currentUtcDayBucket(epoch), trips: [
      { reason: 'app_daily_rows_written', limit: 100_000, observed: 100_001 },
      { reason: 'app_daily_rows_read', limit: 25_000_000, observed: 25_000_001 },
    ] }));
    const recordQuotaTrip = vi.fn();
    const appQuota = { idFromName: (name: string) => name, get: () => ({ report, recordQuotaTrip }) };
    const { supervisor, setAppAccessInfo } = setup(undefined, { appQuota, quotaMode: 'enforce', quotaEnforceLimits: 'daily_rows_read' });
    setAppAccessInfo(dynamicAccess);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    const response = await supervisor.fetch(doRequest());
    expect(response.status).toBe(429);
    expect(response.headers.get('X-CamelAI-Quota-Exceeded')).toBe('app_daily_rows_read');
    expect(recordQuotaTrip.mock.calls.map(([trip]) => trip.reason)).toEqual(['app_daily_rows_written', 'app_daily_rows_read']);
  });

  it.each([undefined, 'FREE', ' pro', 'future-plan'])('fails open for noncanonical quota metadata %s without restarting a warm facet on mode changes', async (tier) => {
    const { supervisor, values, env, abortFacet, setAppAccessInfo } = setup(undefined, { quotaMode: 'observe' });
    setAppAccessInfo({ ...dynamicAccess, quota_tier: tier } as WorkerAccessInfo);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ rowsWritten: Number.MAX_SAFE_INTEGER, alarmsFired: Number.MAX_SAFE_INTEGER }));
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
    env.APP_TIER_QUOTA_MODE = 'enforce';
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
    expect(abortFacet).not.toHaveBeenCalled();
    await expect(supervisor.rpcCall(identity, 'read', [])).resolves.toBe('rpc');
  });

  it('protects a stale Free SECLOCK app before tier resolution and mode cache keys', async () => {
    const name = 'inventory--seclock';
    const record = { ...bundle, appId: name, dispatchScriptName: name };
    const { supervisor, values, env, abortFacet, edgeFetch, setAppAccessInfo } = setup(undefined, { record, quotaMode: 'observe' });
    env.APP_QUOTA_PROTECTED_ORG_SLUGS = 'seclock';
    setAppAccessInfo({ ...dynamicAccess, quota_tier: 'free', org_slug: 'seclock', bundle_r2_key: dynamicBundleObjectKey(name, bundleSha) });
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ rowsWritten: Number.MAX_SAFE_INTEGER, alarmsFired: Number.MAX_SAFE_INTEGER }));
    expect((await edgeFetch('/', 'dynamic')).status).toBe(200);
    env.APP_TIER_QUOTA_MODE = 'enforce';
    expect((await edgeFetch('/', 'dynamic')).status).toBe(200);
    await supervisor.reportQuotaTrip('event_rows_written', 10_000, 10_001, 100);
    expect(abortFacet).not.toHaveBeenCalled();
  });

  it.each(['observe', 'enforce'])('never aborts a warm customer facet after repeated trips in %s mode', async (mode) => {
    const { supervisor, abortFacet, setAppAccessInfo } = setup(undefined, { quotaMode: mode });
    setAppAccessInfo(dynamicAccess);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
    for (let i = 1; i <= 5; i++) await supervisor.reportQuotaTrip('event_rows_written', 10_000, 10_001, i);
    expect(abortFacet).not.toHaveBeenCalled();
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
  });

  it.each(['shard', 'app'] as const)('does not await %s observations and reports once per reason per day', async (scope) => {
    const pending = Promise.withResolvers<void>();
    const recordQuotaTrip = vi.fn((_input: { scope?: string }) => pending.promise);
    const report = vi.fn(async () => ({
      over: scope === 'app', day: currentUtcDayBucket(),
      trips: scope === 'app' ? [{ reason: 'app_daily_rows_written', limit: 100_000, observed: 100_001 }] : [],
    }));
    const appQuota = { idFromName: (name: string) => name, get: () => ({ report, recordQuotaTrip }) };
    const { supervisor, values, facet, setAppAccessInfo, settled } = setup(undefined, { appQuota, quotaMode: 'observe' });
    setAppAccessInfo(dynamicAccess);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(epoch);
    if (scope === 'shard') values.set(META_QUOTA_KEY, quotaState({ rowsWritten: 100_000 }));
    let response: Response | undefined;
    const fetch = supervisor.fetch(doRequest()).then(value => { response = value; });
    try {
      await vi.waitFor(() => expect(response?.status).toBe(200));
      await fetch;
      await supervisor.fetch(doRequest());
      await expect(supervisor.rpcCall(identity, 'read', [])).resolves.toBe('rpc');
      expect(recordQuotaTrip).toHaveBeenCalledTimes(1);
      expect(recordQuotaTrip.mock.calls[0][0].scope ?? 'shard').toBe(scope);
      expect(facet.fetch).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(epoch + 86_400_000);
      if (scope === 'shard') {
        // Model the new day's usage after the supervisor rolls over its cache.
        await supervisor.fetch(doRequest());
        const state = await (supervisor as unknown as { loadQuotaState(): Promise<PersistedShardQuotaState> }).loadQuotaState();
        state.rowsWritten = 100_000;
      }
      await supervisor.fetch(doRequest());
      expect(recordQuotaTrip).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve();
      await fetch;
      await settled();
    }
  });

  it('keeps wrapper observation reporting off the RPC path and deduplicates before metadata reads', async () => {
    const { supervisor, env, setAppAccessInfo, settled } = setup(undefined, { quotaMode: 'observe' });
    setAppAccessInfo(dynamicAccess);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    await supervisor.fetch(doRequest());
    const pending = Promise.withResolvers<string>();
    const read = vi.fn(() => pending.promise);
    env.APP_KV = { get: read } as unknown as KVNamespace;
    try {
      await supervisor.reportQuotaTrip('db_size_bytes', 100, 101, 1);
      await supervisor.reportQuotaTrip('db_size_bytes', 100, 101, 2);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      pending.resolve(JSON.stringify(dynamicAccess));
      await settled();
    }
  });

  it('does not read alarm quota KV in observe mode, even when the tier is limited', async () => {
    const { supervisor, env, setAlarm, values, setAppAccessInfo, settled } = setup(undefined, { quotaMode: 'observe' });
    setAppAccessInfo(dynamicAccess);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    values.set(META_QUOTA_KEY, quotaState({ alarmsFired: QUOTA_LIMITS_BY_TIER.free.alarmDailyBudget }));
    await supervisor.fetch(doRequest());
    const read = vi.fn(async () => { throw new Error('Observe must not read quota metadata'); });
    env.APP_KV = { get: read } as unknown as KVNamespace;
    await supervisor.setFacetAlarm(epoch + 1, undefined, 'free');
    expect(read).not.toHaveBeenCalled();
    expect(setAlarm).toHaveBeenLastCalledWith(epoch + 1, undefined);
    await settled();
  });

  it.each(['throw', 'bad-json'])('fails open on an alarm quota registry %s without clamping the requested time', async (failure) => {
    const { supervisor, env, setAlarm, setAppAccessInfo } = setup(undefined, { quotaMode: 'enforce' });
    setAppAccessInfo(dynamicAccess);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    await supervisor.fetch(doRequest());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const read = vi.fn(async () => { if (failure === 'throw') throw new Error('KV unavailable'); return '{'; });
    env.APP_KV = { get: read } as unknown as KVNamespace;
    await supervisor.setFacetAlarm(epoch + 1, undefined, 'free');
    expect(read).toHaveBeenCalledOnce();
    expect(setAlarm).toHaveBeenLastCalledWith(epoch + 1, undefined);
    expect(warn).toHaveBeenCalledWith('[app-quota] alarm quota metadata unavailable, failing open', expect.objectContaining({ dispatchScriptName: appId }));
  });

  it.each(['enterprise', 'exempt', undefined, 'FREE'])('does not read alarm quota KV for unlimited metadata %s', async (tier) => {
    const { supervisor, env, setAlarm, setAppAccessInfo } = setup(undefined, { quotaMode: 'enforce' });
    setAppAccessInfo({ ...dynamicAccess, quota_tier: tier } as WorkerAccessInfo);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    await supervisor.fetch(doRequest());
    const read = vi.fn(async () => { throw new Error('Must not access quota KV'); });
    env.APP_KV = { get: read } as unknown as KVNamespace;
    await supervisor.setFacetAlarm(epoch + 1, undefined, tier as 'free' | undefined);
    expect(read).not.toHaveBeenCalled();
    expect(setAlarm).toHaveBeenLastCalledWith(epoch + 1, undefined);
  });

  it('counts a handler run against the budget before the handler executes', async () => {
    const { supervisor, facet, values, setAppAccessInfo } = setup();
    setAppAccessInfo(dynamicAccess);
    vi.spyOn(Date, 'now').mockReturnValue(epoch);
    expect((await supervisor.fetch(doRequest())).status).toBe(200);
    facet.__chiridionRunAlarm.mockRejectedValueOnce(new Error('handler failed'));

    await expect(supervisor.alarm()).rejects.toThrow('handler failed');
    await supervisor.alarm();

    expect(facet.__chiridionRunAlarm).toHaveBeenCalledTimes(2);
    expect(values.get(META_QUOTA_KEY)).toMatchObject({ alarmsFired: 2 });
  });
});
