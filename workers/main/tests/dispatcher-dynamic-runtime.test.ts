import { env as workerEnv, runInDurableObject } from 'cloudflare:test';
import { exports as workerExports } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkerAccessInfo } from '../../dispatcher/src/access-control';
import { clearBundleStoreCachesForTest, type ManagedAppEnvVar } from '../../dispatcher/src/dynamic/bundle-store';
import { dispatchDynamicWorkerEdge } from '../../dispatcher/src/dynamic/edge-dispatch';
import { TenantDoRouter, type TenantDoRouterProps } from '../../dispatcher/src/dynamic/entrypoints';
import { currentUtcDayBucket, nextUtcDayStartMs, quotaExceededMessage, QUOTA_LIMITS_BY_TIER, type PersistedShardQuotaState } from '../../dispatcher/src/dynamic/quota-policy';
import { META_QUOTA_KEY, TenantObjectSupervisorDO, type SupervisorEnv } from '../../dispatcher/src/dynamic/supervisor-do';
import type { DynamicServiceBroker } from '../src/dynamic-service-broker';
import { dynamicBundleObjectKey, type AppRuntimeMode, type DynamicWorkerBundleRecord } from '../src/dynamic-worker-registry';
import { handleAdminApi } from '../src/routes/admin/index';
import type { Env } from '../src/types';
import { KVVirtualNamespace } from '../src/kv-virtual-namespace';
import { createOrg, createUser, type TestEnv } from './test-helpers';

const appId = 'dynamic-test--acme';
const className = 'Store';
const objectId = 'primary';
const bundleSha = 'abcdef0123456789';
const bundleR2Key = dynamicBundleObjectKey(appId, bundleSha);
const runtimeMode = 'dynamic';
const identity = { supervisorKey: `${appId}:${className}:${objectId}`, dispatchScriptName: appId, className, objectId };
const bundle: DynamicWorkerBundleRecord = {
  schemaVersion: 2,
  appId,
  scriptName: 'dynamic-test',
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
  kvMode: AppRuntimeMode = 'dynamic',
  { record = bundle, storeId = objectId, broker, getAppEnvVarsForDeploy, appQuota, storage, quotaMode, quotaEnforceLimits }: {
    storeId?: string;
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
  let accessInfo: WorkerAccessInfo | null = { org_id: record.orgId, is_public: true, runtime_mode: kvMode };
  const setAppAccessInfo = (next: WorkerAccessInfo | null) => { accessInfo = next; };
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
  let alarmAt: number | null = null;
  const setAlarm = vi.fn((time: number) => { alarmAt = time; });
  const getAlarm = vi.fn(async () => alarmAt);
  const deleteAlarm = vi.fn(async () => { alarmAt = null; });
  const startFacet = vi.fn((_name: string) => facet);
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
          return Response.json(await router.rpcObject(fixtureAppId, record.doBindings.STORE, storeId, 'read', []));
        }
        return router.fetchObject(fixtureAppId, record.doBindings.STORE, storeId, request);
      } }),
    };
  };
  const env = {
    APP_KV: appKv,
    R2_BUCKET: { get: r2Get },
    USER_APP_LOADER: { get: loadWorker },
    ORG: getAppEnvVarsForDeploy && { idFromName: (name: string) => name, get: () => ({ getAppEnvVarsForDeploy }) },
    DO_RPC_CAPABILITY_KEY: "dispatcher-runtime-test-capability-key",
    MAIN_APP_BROKER: broker,
    APP_QUOTA: appQuota,
    APP_TIER_QUOTA_MODE: quotaMode,
    APP_TIER_QUOTA_ENFORCE_LIMITS: quotaEnforceLimits ?? 'daily_rows_written,daily_rows_read,event_rows_written,event_rows_read,db_size_bytes,subrequests,do_hops,alarm_interval,daily_alarms',
  } as unknown as SupervisorEnv;
  const createSupervisor = (): TenantObjectSupervisorDO => Object.create(TenantObjectSupervisorDO.prototype, {
    ctx: { value: ctx },
    env: { value: env },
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
    request: new Request(`https://dynamic-test.example${path}`, {
      headers: { 'x-chiridion-runtime-mode': 'dynamic' },
    }),
    env,
    ctx: {} as ExecutionContext,
    exports: { TenantDoRouter: tenantDoRouter },
    dispatchScriptName: fixtureAppId,
    accessInfo: { runtime_mode: mode, is_public: true, org_id: bundle.orgId, bundle_r2_key: recordKey },
  });
  return {
    edgeFetch, supervisor, createSupervisor, makeRouter, facet, setAlarm, deleteAlarm, tenantDoRouter, values,
    workerCodes, abortFacet, startFacet, bundleBodies, r2Get, loaderGet, setAppAccessInfo, backgroundTasks, settled, env, ctx,
  };
}

it.each(['instance', 'unmarked'])('isolates a replacement from its %s predecessor’s ItemStore and HTTP isolate', async scope => {
  const bindings = workerEnv as unknown as TestEnv;
  const { userId } = await createUser(bindings, `item-store-${crypto.randomUUID()}@example.test`, 'password123', 'Owner');
  const { org, defaultWorkspaceId } = await createOrg(bindings, 'Item Store Org', userId);
  const orgStub = bindings.ORG.get(bindings.ORG.idFromName(org.id));
  const scriptName = 'items';
  const dispatchScriptName = `${scriptName}--${org.slug}`;
  const record = {
    ...bundle, appId: dispatchScriptName, dispatchScriptName, scriptName, orgId: org.id, orgSlug: org.slug,
    workspaceId: defaultWorkspaceId, doBindings: { STORE: 'ItemStore' }, doClasses: ['ItemStore'],
  };
  const { env, loaderGet } = setup(undefined, { record, storeId: 'name:default' });
  const records = new Map<string, string[]>();
  const namespace = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: async (request: Request) => {
        const items = records.get(name) ?? [];
        if (request.method === 'POST') items.push(await request.text());
        records.set(name, items);
        return Response.json(items);
      },
    }),
  };
  const deploy = async (isPublic: boolean) => {
    await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    await orgStub.setWorkerScriptPublic(scriptName, isPublic, userId);
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: {
      runtime_mode: 'dynamic', bundle_r2_key: dynamicBundleObjectKey(dispatchScriptName, bundleSha),
      bundle_sha: bundleSha, do_classes: record.doClasses, has_assets: false,
    } });
    const access = await bindings.APP_KV.get<WorkerAccessInfo>(`script:${dispatchScriptName}`, 'json');
    expect(access?.is_public).toBe(isPublic);
    expect(access?.app_instance_id).toMatch(/^[0-9a-f-]{36}$/);
    return access!;
  };
  const serve = async (accessInfo: WorkerAccessInfo, init?: RequestInit) => {
    const response = await dispatchDynamicWorkerEdge({
      request: new Request('https://items.example/', init), env, ctx: {} as ExecutionContext, dispatchScriptName, accessInfo,
      exports: {
        TenantDoRouter: ({ props }) => Object.create(TenantDoRouter.prototype, {
          ctx: { value: { props, waitUntil() {} } },
          env: { value: { APP_KV: bindings.APP_KV, TENANT_DO_SUPERVISOR: namespace } },
        }),
      },
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  let original = await deploy(false);
  const legacyKey = `${dispatchScriptName}:ItemStore:name:default`;
  if (scope === 'unmarked') {
    await runInDurableObject(orgStub, (_, state) => {
      state.storage.sql.exec('UPDATE worker_scripts SET storage_scope = NULL WHERE script_name = ?', scriptName);
    });
    original = await deploy(false);
    expect(original).not.toHaveProperty('storage_scope');
    records.set(legacyKey, ['private record']);
  } else {
    expect(await serve(original, { method: 'POST', body: 'private record' })).toEqual(['private record']);
  }
  expect(await serve(original)).toEqual(['private record']);
  await orgStub.deleteWorkerScript(scriptName, userId);
  const replacement = await deploy(true);
  expect(replacement.app_instance_id).not.toBe(original.app_instance_id);
  expect(await serve(replacement)).toEqual([]);
  expect([...records]).toEqual([
    [scope === 'unmarked' ? legacyKey : `${dispatchScriptName}@${original.app_instance_id}:ItemStore:name:default`, ['private record']],
    [`${dispatchScriptName}@${replacement.app_instance_id}:ItemStore:name:default`, []],
  ]);
  const [readId, replacementId] = loaderGet.mock.calls.slice(-2).map(([id]) => id);
  expect(loaderGet.mock.calls[0][0]).toBe(readId);
  expect(replacementId).not.toBe(readId);
  const originalName = scope === 'unmarked' ? dispatchScriptName : `${dispatchScriptName}@${original.app_instance_id}`;
  expect(readId).toContain(`http:${originalName}:${bundleSha}:`);
  expect(replacementId).toContain(`http:${dispatchScriptName}@${replacement.app_instance_id}:${bundleSha}:`);
});

const kvExports = workerExports as unknown as {
  KVVirtualNamespace(options: { props: Record<string, unknown> }): Service<KVVirtualNamespace>;
};

it.each(['instance', 'unmarked', 'legacy'])('serves and exports the same %s KV data and isolates a replacement', async scope => {
  const bindings = workerEnv as unknown as TestEnv;
  const { userId } = await createUser(bindings, `kv-${crypto.randomUUID()}@example.test`, 'password123', 'Owner');
  const { org, defaultWorkspaceId } = await createOrg(bindings, 'KV Org', userId);
  const orgStub = bindings.ORG.get(bindings.ORG.idFromName(org.id));
  const scriptName = 'cache';
  const dispatchScriptName = `${scriptName}--${org.slug}`;
  const key = dynamicBundleObjectKey(dispatchScriptName, bundleSha);
  const props = { workspaceId: defaultWorkspaceId, appId: dispatchScriptName, namespaceId: 'cache' };
  const code = `export default {
    async fetch(request, env) {
      if (request.method === 'POST') await env.KV.put('k', await request.text());
      return Response.json({ value: await env.KV.get('k'), keys: (await env.KV.list()).keys.map(key => key.name) });
    }
  };`;
  const record: DynamicWorkerBundleRecord = {
    ...bundle, appId: dispatchScriptName, dispatchScriptName, scriptName, orgId: org.id, orgSlug: org.slug,
    workspaceId: defaultWorkspaceId, doClasses: [], doBindings: {},
    modules: { 'index.js': { name: 'index.js', type: 'js', content: code } },
    bindings: [{ type: 'service', name: 'KV', entrypoint: 'KVVirtualNamespace', props }],
  };
  const env = {
    APP_KV: bindings.APP_KV, R2_BUCKET: workerEnv.R2_BUCKET, USER_APP_LOADER: workerEnv.CODE_MODE_LOADER,
    ORG: bindings.ORG, DO_RPC_CAPABILITY_KEY: bindings.DO_RPC_CAPABILITY_KEY,
  };
  await env.R2_BUCKET.put(key, JSON.stringify(record));
  const deploy = async (isPublic: boolean, storage = 'instance') => {
    await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    if (storage !== 'instance') {
      await runInDurableObject(orgStub, (_, state) => {
        state.storage.sql.exec('UPDATE worker_scripts SET storage_scope = NULL WHERE script_name = ?', scriptName);
        if (storage === 'legacy') state.storage.sql.exec('UPDATE worker_scripts SET app_instance_id = NULL WHERE script_name = ?', scriptName);
      });
    }
    await orgStub.setWorkerScriptPublic(scriptName, isPublic, userId);
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: {
      runtime_mode: 'dynamic', bundle_r2_key: key, bundle_sha: bundleSha, do_classes: [], has_assets: false,
    } });
    const access = await bindings.APP_KV.get<WorkerAccessInfo>(`script:${dispatchScriptName}`, 'json');
    expect(access?.is_public).toBe(isPublic);
    if (storage === 'legacy') expect(access).not.toHaveProperty('app_instance_id');
    else expect(access?.app_instance_id).toMatch(/^[0-9a-f-]{36}$/);
    return access!;
  };
  const serve = async (accessInfo: WorkerAccessInfo, init?: RequestInit) => {
    const response = await dispatchDynamicWorkerEdge({
      request: new Request('https://cache.example/', init), env, ctx: {} as ExecutionContext,
      dispatchScriptName, accessInfo, exports: { KVVirtualNamespace: opts => kvExports.KVVirtualNamespace(opts) },
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const original = await deploy(false, scope);
  const suffix = scope === 'instance' ? `@${original.app_instance_id}` : '';
  const storageKey = `selfhost:user-kv/${defaultWorkspaceId}/${dispatchScriptName}${suffix}/cache/k`;
  await bindings.APP_KV.put(storageKey, 'before rollout');
  expect(await serve(original)).toEqual({ value: 'before rollout', keys: ['k'] });
  expect(await serve(original, { method: 'POST', body: 'private' })).toEqual({ value: 'private', keys: ['k'] });
  const url = new URL(`https://local/api/admin/org-export/${org.id}/workspaces/${defaultWorkspaceId}/apps/${scriptName}/kv`);
  const response = await handleAdminApi({
    url, req: new Request(url, { headers: { Authorization: 'Bearer test-key' } }),
    env: { ...workerEnv, ADMIN_API_KEY: 'test-key' } as unknown as Env, ctx: {} as ExecutionContext, match: [''],
  });
  expect(await response?.json()).toMatchObject({ items: [{ key: 'cache/k', value_base64: btoa('private') }] });
  await orgStub.deleteWorkerScript(scriptName, userId);
  const replacement = await deploy(true);
  expect(replacement.app_instance_id).not.toBe(original.app_instance_id);
  expect(await serve(replacement)).toEqual({ value: null, keys: [] });
  expect(await bindings.APP_KV.get(storageKey)).toBe('private');
});

it('keeps legacy and instance KV prefixes disjoint and returns relative key names', async () => {
  const props = { workspaceId: 'ws-1', appId: 'app--acme', namespaceId: 'cache' };
  const legacy = kvExports.KVVirtualNamespace({ props });
  const instance = kvExports.KVVirtualNamespace({ props: { ...props, appInstanceId: 'c8e1137a-15a6-4df3-b869-6acc4fb34d3b' } });
  await legacy.put('k', 'legacy');
  expect(await workerEnv.APP_KV.get('selfhost:user-kv/ws-1/app--acme/cache/k')).toBe('legacy');
  expect((await legacy.list()).keys.map(key => key.name)).toEqual(['k']);
  for (const appInstanceId of [null, '']) {
    expect(await kvExports.KVVirtualNamespace({ props: { ...props, appInstanceId } }).get('k')).toBe('legacy');
  }
  expect((await instance.list()).keys).toEqual([]);
  await instance.put('k', 'instance');
  expect(await workerEnv.APP_KV.get('selfhost:user-kv/ws-1/app--acme@c8e1137a-15a6-4df3-b869-6acc4fb34d3b/cache/k')).toBe('instance');
  await legacy.delete('k');
  expect((await legacy.list()).keys).toEqual([]);
  expect((await instance.list({ prefix: 'k' })).keys.map(key => key.name)).toEqual(['k']);
  expect((await instance.list({ prefix: 'other' })).keys).toEqual([]);
});

it('rejects invalid KV app instances', async () => {
  const props = { workspaceId: 'ws-1', appId: 'app--acme', namespaceId: 'cache', appInstanceId: 'a/b' };
  const kv = new KVVirtualNamespace({ props } as ExecutionContext<typeof props>, { APP_KV: workerEnv.APP_KV });
  await expect(kv.put('k', 'value')).rejects.toThrow('Invalid KV app instance ID');
  await expect(kv.list()).rejects.toThrow('Invalid KV app instance ID');
});

it('isolates cached edge assets by app instance for identical bundle SHAs', async () => {
  const dispatchScriptName = 'asset-test--' + crypto.randomUUID();
  const fetchAsset = vi.fn(async () => new Response('old', { headers: { 'Cache-Control': 'public, max-age=60' } }));
  const get = async (instance: string) => (await dispatchDynamicWorkerEdge({
    request: new Request('https://dynamic-test.example/assets/theme.css'),
    env: { TOKEN_SIGNING_SECRET: 'test-edge-asset-signing-secret' },
    ctx: {} as ExecutionContext,
    exports: { AssetsVirtualBinding: () => ({ fetch: fetchAsset }) },
    dispatchScriptName,
    accessInfo: { org_id: 'org', is_public: true, bundle_sha: 'same', app_instance_id: instance },
  })).text();
  expect(await get('first')).toBe('old');
  fetchAsset.mockImplementation(async () => new Response('new', { headers: { 'Cache-Control': 'public, max-age=60' } }));
  expect(await get('first')).toBe('old');
  expect(await get('replacement')).toBe('new');
  expect(fetchAsset).toHaveBeenCalledTimes(2);
});

describe('TenantDoRouter result lifetime', () => {
  const url = 'https://dynamic-test.example/borrows';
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

describe('Dynamic supervisor routing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { registered: undefined, appInstanceId: undefined },
    // A legacy record that spells the missing instance as null is still legacy.
    { registered: null, appInstanceId: undefined },
    { registered: 'unmarked', appInstanceId: undefined },
    { registered: 'first', appInstanceId: 'first' },
  ])('routes fetch, RPC and alarms with the trusted instance $registered', async ({ registered, appInstanceId }) => {
    clearBundleStoreCachesForTest();
    const getAppEnvVarsForDeploy = vi.fn(async () => []);
    const { makeRouter, facet, supervisor, tenantDoRouter, setAppAccessInfo, ctx } = setup(undefined, { getAppEnvVarsForDeploy });
    const rpcCall = vi.spyOn(supervisor, 'rpcCall');
    Object.assign(ctx, { exports: { TenantDoRouter: tenantDoRouter } });
    setAppAccessInfo({
      org_id: bundle.orgId, is_public: false, bundle_r2_key: bundleR2Key,
      app_instance_id: registered as string | undefined,
      storage_scope: appInstanceId ? 'instance' : undefined,
    });
    const router = makeRouter({ dispatchScriptName: appId, orgId: bundle.orgId, appInstanceId });
    const request = new Request('https://dynamic-test.example/', { headers: { 'x-chiridion-app-instance': 'caller-value' } });
    expect((await router.fetchObject(appId, className, objectId, request)).status).toBe(200);
    expect(facet.fetch.mock.calls[0]![0].headers.has('x-chiridion-app-instance')).toBe(false);
    await expect(router.rpcObject(appId, className, objectId, 'read', [])).resolves.toBe('rpc');
    expect(rpcCall.mock.calls[0]![0].appInstanceId).toBe(appInstanceId);
    await supervisor.alarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledOnce();
    expect(tenantDoRouter).toHaveBeenCalledOnce();
    expect(tenantDoRouter.mock.calls[0]![0].props.appInstanceId).toBe(appInstanceId);
    expect(getAppEnvVarsForDeploy).toHaveBeenCalledExactlyOnceWith(bundle.scriptName, expect.any(String), registered ?? null);
  });

  it.each([
    { owner: 'first', registry: 'second' },
    { owner: 'second', registry: 'first' },
    { owner: 'first', registry: null },
    { owner: 'first', registry: undefined },
    { owner: undefined, registry: 'second' },
    { owner: undefined, registry: null },
  ])('refuses fetch and RPC and retries alarms for a bounded time when owner=$owner and registry=$registry', async ({ owner, registry }) => {
    const { supervisor, createSupervisor, facet, setAppAccessInfo, setAlarm, deleteAlarm, values } = setup();
    const fireAlarm = async () => {
      await deleteAlarm(); // Native delivery consumes the scheduled alarm.
      await createSupervisor().alarm();
    };
    const access = { org_id: bundle.orgId, is_public: false, bundle_r2_key: bundleR2Key };
    const current = { ...access, app_instance_id: owner, storage_scope: owner ? 'instance' as const : undefined };
    setAppAccessInfo(current);
    const headers = new Headers({
      'x-chiridion-app-id': appId, 'x-chiridion-do-class': className, 'x-chiridion-do-id': objectId,
      'x-chiridion-bundle-key': bundleR2Key,
    });
    if (owner) headers.set('x-chiridion-app-instance', owner);
    const fetch = () => supervisor.fetch(new Request('https://dynamic-test.example/', { headers }));
    expect((await fetch()).status).toBe(200);
    const supervisorKey = `dynamic-test--acme${owner ? '@' + owner : ''}:Store:primary`;
    expect(values.get('__chiridion_meta:identity')).toMatchObject({ supervisorKey });

    const stale = registry === null ? null : { ...access, app_instance_id: registry, storage_scope: registry ? 'instance' as const : undefined };
    setAppAccessInfo(stale);
    expect((await fetch()).status).toBe(404);
    await expect(supervisor.rpcCall({ ...identity, supervisorKey, appInstanceId: owner }, 'read', [])).rejects.toThrow('Worker bundle not found');
    expect(facet.fetch).toHaveBeenCalledOnce();
    expect(facet.__chiridionCallMethod).not.toHaveBeenCalled();
    expect(setAlarm).not.toHaveBeenCalled();
    const key = '__chiridion_meta:registry_miss_since';
    expect(values.has(key)).toBe(false);

    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    await fireAlarm();
    expect(setAlarm).toHaveBeenCalledExactlyOnceWith(start + 60_000);
    expect(values.get(key)).toBe(start);
    expect(facet.__chiridionRunAlarm).not.toHaveBeenCalled();

    clock.mockReturnValue(start + 60_000);
    setAppAccessInfo(current);
    await fireAlarm();
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledOnce();
    expect(values.has(key)).toBe(false);

    setAppAccessInfo(stale);
    const nextMiss = start + 120_000;
    clock.mockReturnValue(nextMiss);
    await fireAlarm();
    clock.mockReturnValue(nextMiss + 9 * 60_000);
    await fireAlarm();
    expect(setAlarm).toHaveBeenLastCalledWith(nextMiss + 10 * 60_000);
    expect(values.get(key)).toBe(nextMiss);
    setAlarm.mockClear();
    clock.mockReturnValue(nextMiss + 10 * 60_000);
    await fireAlarm();
    expect(setAlarm).not.toHaveBeenCalled();
    expect(values.has(key)).toBe(false);
    expect(facet.__chiridionRunAlarm).toHaveBeenCalledOnce();

    const later = nextMiss + 60 * 60_000;
    await supervisor.setFacetAlarm(later);
    clock.mockReturnValue(later);
    await fireAlarm();
    expect(setAlarm).toHaveBeenLastCalledWith(later + 60_000);
    expect(values.get(key)).toBe(later);
    await supervisor.deleteFacetAlarm();
    expect(values.has(key)).toBe(false);
  });

  it('keeps the tenant alarm scheduled during a registry read', async () => {
    const { supervisor, env, values, setAlarm } = setup(undefined, { quotaMode: 'observe' });
    const key = '__chiridion_meta:registry_miss_since';
    values.set('__chiridion_meta:identity', identity);
    values.set(key, Date.now() - 60_000);
    const readStarted = Promise.withResolvers<void>();
    const registry = Promise.withResolvers<null>();
    env.APP_KV = { get: () => { readStarted.resolve(); return registry.promise; } } as unknown as KVNamespace;

    const alarm = supervisor.alarm();
    await readStarted.promise;
    const later = Date.now() + 60 * 60_000;
    await supervisor.setFacetAlarm(later);
    registry.resolve(null);
    await alarm;

    expect(setAlarm).toHaveBeenCalledExactlyOnceWith(later, undefined);
    expect(await supervisor.getFacetAlarm()).toBe(later);
    expect(values.has(key)).toBe(false);
  });

  it('still retries when a tenant alarm set fails during a registry read', async () => {
    const { supervisor, env, values, setAlarm } = setup(undefined, { quotaMode: 'observe' });
    values.set('__chiridion_meta:identity', identity);
    const readStarted = Promise.withResolvers<void>();
    const registry = Promise.withResolvers<null>();
    env.APP_KV = { get: () => { readStarted.resolve(); return registry.promise; } } as unknown as KVNamespace;
    setAlarm.mockImplementationOnce(() => { throw new Error('setAlarm() cannot be called with an alarm time <= 0'); });

    const start = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(start);
    const alarm = supervisor.alarm();
    await readStarted.promise;
    await expect(supervisor.setFacetAlarm(0)).rejects.toThrow('alarm time');
    registry.resolve(null);
    await alarm;

    expect(setAlarm).toHaveBeenLastCalledWith(start + 60_000);
    expect(values.get('__chiridion_meta:registry_miss_since')).toBe(start);
  });

  it('does not revive an alarm the tenant deleted during a registry read', async () => {
    const { supervisor, env, values, setAlarm } = setup(undefined, { quotaMode: 'observe' });
    const key = '__chiridion_meta:registry_miss_since';
    values.set('__chiridion_meta:identity', identity);
    values.set(key, Date.now() - 60_000);
    const readStarted = Promise.withResolvers<void>();
    const registry = Promise.withResolvers<null>();
    env.APP_KV = { get: () => { readStarted.resolve(); return registry.promise; } } as unknown as KVNamespace;

    const alarm = supervisor.alarm();
    await readStarted.promise;
    await supervisor.deleteFacetAlarm();
    registry.resolve(null);
    await alarm;

    expect(setAlarm).not.toHaveBeenCalled();
    expect(await supervisor.getFacetAlarm()).toBeNull();
    expect(values.has(key)).toBe(false);
  });

  it.each(['dynamic', 'dynamic_migrating', 'wfp'] as const)(
    'serves HTTP, RPC and alarms from the registered dynamic bundle regardless of runtime_mode=%s',
    async (mode) => {
      const { supervisor, facet, setAppAccessInfo } = setup();
      setAppAccessInfo({ org_id: bundle.orgId, is_public: true, runtime_mode: mode, bundle_r2_key: bundleR2Key });
      const request = new Request('https://dynamic-test.example/', {
        headers: {
          'x-chiridion-app-id': appId,
          'x-chiridion-do-class': className,
          'x-chiridion-do-id': objectId,
        },
      });
      expect((await supervisor.fetch(request)).status).toBe(200);
      await expect(supervisor.rpcCall(identity, 'read', [])).resolves.toBe('rpc');
      await supervisor.alarm();
      expect(facet.fetch).toHaveBeenCalledOnce();
      expect(facet.__chiridionCallMethod).toHaveBeenCalledOnce();
      expect(facet.__chiridionRunAlarm).toHaveBeenCalledOnce();
    },
  );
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
    return new Request('https://dynamic-test.example', { headers });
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
    const { supervisor, bundleBodies, loaderGet, setAppAccessInfo, setAlarm } = setup(undefined, { record: largeBundle() });
    setAppAccessInfo({ ...dynamicAccess, bundle_r2_key: bundleR2Key, bundle_sha: bundleSha });
    expect((await supervisor.fetch(request())).status).toBe(200);
    await supervisor.abortFacet('operator restart');
    bundleBodies.delete(bundleR2Key);

    const response = await supervisor.fetch(request());
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Worker bundle not found');
    await expect(supervisor.rpcCall(identity, 'read', [])).rejects.toThrow(`Worker bundle not found: ${appId}`);
    await expect(supervisor.alarm()).resolves.toBeUndefined();
    expect(setAlarm).not.toHaveBeenCalled();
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

  it('preserves the usual loader and warm facet keys for unlisted apps', async () => {
    const { edgeFetch, supervisor, env, workerCodes, abortFacet, startFacet } = setup();
    env.USER_APP_CPU_MS_OVERRIDES = 'other-test--acme=0';

    // Freeze the WfP-free key format before explicit CPU overrides were added.
    const httpKey = 'http:dynamic-test--acme:abcdef0123456789:0:exempt:unlimited:t0';
    const doKey = `do:${appId}:${className}:${objectId}:${bundleSha}:0:exempt:unlimited:t0`;
    const facetKey = `${bundleR2Key}:${bundleSha}:0:unlimited:0`;

    expect((await edgeFetch('/fetch')).status).toBe(200);
    expect([...workerCodes.keys()]).toEqual([httpKey, doKey]);
    expect(Reflect.get(supervisor, 'activeFacetConfig')).toEqual({ key: facetKey });

    expect((await edgeFetch('/fetch')).status).toBe(200);
    expect(abortFacet).not.toHaveBeenCalled();
    expect(startFacet).toHaveBeenCalledTimes(1);
    expect([...workerCodes.keys()]).toEqual([httpKey, doKey]);
  });

  it.each([
    { name: 'inherited default', defaultCpu: undefined, overrides: undefined, expected: undefined },
    { name: 'ignored global default', defaultCpu: '22000', overrides: undefined, expected: undefined },
    { name: 'positive exact app override', defaultCpu: '22000', overrides: `${appId}=45000`, expected: 45_000 },
    { name: 'zero app override', defaultCpu: '22000', overrides: `${appId}=0`, expected: 300_000 },
    { name: 'ignored zero global default', defaultCpu: '0', overrides: undefined, expected: undefined },
    { name: 'override above the platform maximum', defaultCpu: '22000', overrides: `${appId}=600000`, expected: 300_000 },
    { name: 'different organization', defaultCpu: '22000', overrides: 'dynamic-test--other=0', expected: undefined },
    { name: 'different script in the same organization', defaultCpu: '22000', overrides: 'other-test--acme=0', expected: undefined },
  ])('preserves the $name CPU policy for both fetch and facet workers', async ({ defaultCpu, overrides, expected }) => {
    const { edgeFetch, env, workerCodes } = setup();
    env.USER_APP_CPU_MS = defaultCpu;
    env.USER_APP_CPU_MS_OVERRIDES = overrides;

    expect((await edgeFetch('/fetch')).status).toBe(200);

    expect(cpuLimits(workerCodes, 'http:')).toEqual([expected]);
    expect(cpuLimits(workerCodes, 'do:')).toEqual([expected]);
  });

  it('replaces warm fetch and facet workers only when their resolved CPU budget changes', async () => {
    const { edgeFetch, env, workerCodes, abortFacet, startFacet, loaderGet } = setup();
    expect((await edgeFetch('/fetch')).status).toBe(200);
    const inheritedIds = [...workerCodes.keys()];
    expect(cpuLimits(workerCodes, 'http:')).toEqual([undefined]);
    expect(cpuLimits(workerCodes, 'do:')).toEqual([undefined]);

    env.USER_APP_CPU_MS_OVERRIDES = `${appId}=45000`;
    expect((await edgeFetch('/fetch')).status).toBe(200);
    expect(abortFacet).toHaveBeenCalledExactlyOnceWith('main', expect.any(Error));
    expect(startFacet).toHaveBeenCalledTimes(2);

    // Global defaults, unrelated overrides and formatting changes must not restart this app.
    env.USER_APP_CPU_MS_OVERRIDES = `other-test--acme=0,\n ${appId}=45000`;
    env.USER_APP_CPU_MS = '30000';
    expect((await edgeFetch('/fetch')).status).toBe(200);
    expect(abortFacet).toHaveBeenCalledTimes(1);
    expect(startFacet).toHaveBeenCalledTimes(2);

    env.USER_APP_CPU_MS_OVERRIDES = `${appId}=0`;
    expect((await edgeFetch('/fetch')).status).toBe(200);
    expect(abortFacet).toHaveBeenCalledTimes(2);
    expect(startFacet).toHaveBeenCalledTimes(3);
    expect(cpuLimits(workerCodes, 'http:')).toEqual([undefined, 45_000, 300_000]);
    expect(cpuLimits(workerCodes, 'do:')).toEqual([undefined, 45_000, 300_000]);

    env.USER_APP_CPU_MS_OVERRIDES = 'other-test--acme=0';
    expect((await edgeFetch('/fetch')).status).toBe(200);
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

describe('Dynamic runtime environment rotation', () => {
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


describe('TenantObjectSupervisorDO alarm budget', () => {
  const dynamicAccess = { quota_tier: 'free', org_id: bundle.orgId, is_public: true, runtime_mode: 'dynamic', bundle_r2_key: bundleR2Key, bundle_sha: bundleSha } as const;
  const epoch = Date.UTC(2026, 10, 28, 12, 0, 0);

  function doRequest(): Request {
    return new Request('https://dynamic-test.example', {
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
