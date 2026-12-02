import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { buildWfpLiveSource } from '../../dispatcher/src/dynamic/live-source';
import { LIVE_MIGRATION_IMPORTER_FACET_SOURCE } from '../../dispatcher/src/dynamic/live-importer-facet';
import { LiveMigrationCoordinator, type LiveImportCheckpoint } from '../../dispatcher/src/dynamic/live-import';
import { deriveLiveSourceSecret, type LiveChangesPage, type LiveSnapshotPage, type LiveStatus } from '../../dispatcher/src/dynamic/live-protocol';
import { sha256HexString, signMigrationRequest } from '../../dispatcher/src/dynamic/migration-protocol';
import { LIVE_MIGRATION_CUSTOMER_SOURCE } from './fixtures/live-migration-runtime';
import { acquireLiveMutation, assertNoLiveMigration, beginLiveTracking, canRestoreLiveWrapper, claimLiveWrapper, commitLiveOwnership, finishLiveApp, finishLiveWrapperRestore, liveObjectKey, prepareLiveOwnership, readLiveObjectOwnership, releaseLiveMutation, reserveLiveWrapperRestore, resolveLiveOwnership } from '../../dispatcher/src/dynamic/live-ownership';
import type { WorkerAccessInfo } from '../../dispatcher/src/access-control';
import { dynamicCutoverPointerKey } from '../src/dynamic-worker-registry';
import { listLiveObjectInventory } from '../../../scripts/lib/live-object-inventory';
import { TenantDoRouter } from '../../dispatcher/src/dynamic/entrypoints';
import { TenantObjectSupervisorDO } from '../../dispatcher/src/dynamic/supervisor-do';
import { NATIVE_ALARM_APP, NATIVE_ALARM_AUTHORITY_SCOPE, NATIVE_ALARM_SECRET } from './fixtures/live-migration-native-alarm';
import { assertSettingsPreserved, uploadMetadata } from '../../../scripts/lib/live-upload-settings';
import { auditLiveSource } from '../../../scripts/lib/live-source-audit';
import { decodeLiveRpcResponse } from '../../dispatcher/src/dynamic/live-wire';

const SECRET = 'synthetic-live-migration-secret';
const MIGRATION = 'synthetic-session';
const APP_ID = 'synthetic-live--test';
const PREFIX = '/__chiridion_live/';
const benchmarkEnv = env as unknown as {
  LIVE_MIGRATION_BENCHMARK?: string;
  LIVE_MIGRATION_BENCHMARK_ROWS?: string;
  LIVE_MIGRATION_BENCHMARK_REPORTER?: Fetcher;
};
type SqlStatement = { sql: string; params?: Array<string | number | null> };
type JsonResult = Record<string, unknown>;
type Facet = {
  fetch(request: Request): Promise<Response>;
  rpc(value: string): Promise<unknown>;
  testAlarm(): Promise<number>;
  testWebSocket(value: string): Promise<string>;
  delayedWrite(delayMs: number): Promise<void>;
  invokeWrapperAlarmForTest(): Promise<unknown>;
  fieldRpc(value: string): Promise<unknown>;
  testSql(sql: string, params?: Array<string | number | null>): Promise<Array<Record<string, unknown>>>;
  testKvTypes(key: string): Promise<Record<string, unknown>>;
  testKvGet(key: string): Promise<unknown>;
};
type FacetState = DurableObjectState & {
  facets: {
    get(name: string, init: () => { class: DurableObjectClass }): Facet;
    abort(name: string, reason: Error): void;
  };
};
type TestWorkerStub = WorkerStub & {
  getDurableObjectClass(name: string): DurableObjectClass;
};

/** Deterministic R2 conditional-write races; each get returns an immutable snapshot. */
function ownershipBucket() {
  const records = new Map<string, {body: string; etag: string}>();
  let serial = 0;
  let beforePut: ((key: string, body: string) => Promise<void>) | undefined;
  const bucket = {
    async get(key: string) {
      const value = records.get(key);
      return value ? {etag: value.etag, json: async () => JSON.parse(value.body)} : null;
    },
    async put(key: string, body: string, options?: {onlyIf?: Headers | {etagMatches?: string}}) {
      await beforePut?.(key, body);
      const current = records.get(key);
      const condition = options?.onlyIf;
      if (condition instanceof Headers) {
        if (condition.get('If-None-Match') === '*' && current) return null;
      } else if (condition?.etagMatches && current?.etag !== condition.etagMatches) return null;
      const value = {body, etag: String(++serial)};
      records.set(key, value);
      return {etag: value.etag};
    },
    async list(options: {prefix?: string} = {}) {
      return {objects: [...records.keys()].filter(key => key.startsWith(options.prefix ?? '')).sort().map(key => ({key})), truncated: false};
    },
  };
  return {bucket: bucket as unknown as R2Bucket, records, beforePut(fn: typeof beforePut) {beforePut = fn;}};
}

/** Actual generated JavaScript in workerd, backed by isolated SQLite facets. */
export function liveHarness(customerSource = LIVE_MIGRATION_CUSTOMER_SOURCE, options: { authority?: boolean; hmacSecret?: string } = {}) {
  const bindings = env as unknown as {
    ORG: DurableObjectNamespace;
    CODE_MODE_LOADER: { load(code: WorkerLoaderWorkerCode): TestWorkerStub };
    LIVE_MIGRATION_TEST_AUTHORITY: Fetcher;
  };
  const harnessId = crypto.randomUUID();
  const parent = bindings.ORG.get(bindings.ORG.idFromName(`live-migration-${harnessId}`));
  const hmacSecret = options.hmacSecret ?? SECRET;
  const sourceCode = (): WorkerLoaderWorkerCode => ({
    compatibilityDate: '2026-03-24',
    mainModule: 'live.js',
    modules: {
      'live.js': { js: buildWfpLiveSource({ dispatchScriptName: APP_ID, classNames: ['Store'], bindingMap: { STORE: 'Store' }, hmacSecret, customerModule: './customer.js', ownershipAuthorityUrl: `https://synthetic-authority.invalid/__chiridion_migrate/live-ownership?harness=${harnessId}` }) + '\nStore.prototype.invokeWrapperAlarmForTest = function() { return this.alarm(); };\n' },
      'customer.js': { js: customerSource },
    },
    env: { TEST_MARKER: 'preserved', __CHIRIDION_AUTHORITY: bindings.LIVE_MIGRATION_TEST_AUTHORITY },
    globalOutbound: null,
  });
  const targetCode = (): WorkerLoaderWorkerCode => ({
    compatibilityDate: '2026-03-24',
    mainModule: 'importer.js',
    modules: { 'importer.js': { js: LIVE_MIGRATION_IMPORTER_FACET_SOURCE + `
      ChiridionLiveImporterDO.prototype.testSql = function(sql, params = []) {return this.ctx.storage.sql.exec(sql, ...params).toArray();};
      ChiridionLiveImporterDO.prototype.testKvGet = function(key) {return this.ctx.storage.kv.get(key);};
      ChiridionLiveImporterDO.prototype.testKvTypes = function(key) {
        const value = this.ctx.storage.kv.get(key);
        return {arrayBuffer:value.buffer instanceof ArrayBuffer, bufferBytes:[...new Uint8Array(value.buffer)],
          uint8:value.view instanceof Uint8Array, viewBytes:[...value.view], nan:Number.isNaN(value.nan),
          infinity:value.infinity === Infinity, negativeZero:Object.is(value.negativeZero,-0)};
      };
    ` } },
    globalOutbound: null,
  });
  const call = <T>(side: 'source' | 'source-other' | 'target', f: (facet: Facet) => Promise<T>) => runInDurableObject(parent, (_instance, baseState) => {
    const state = baseState as FacetState;
    const getFacet = (which: 'source' | 'source-other' | 'target'): Facet => state.facets.get(which, () => {
      // Worker handles are owned by their I/O context. Create the class within
      // this parent DO, rather than carrying a test-owned WorkerStub into it.
      const isSource = which === 'source' || which === 'source-other';
      const worker = bindings.CODE_MODE_LOADER.load(isSource ? sourceCode() : targetCode());
      return { class: worker.getDurableObjectClass(isSource ? 'Store' : 'ChiridionLiveImporterDO') };
    });
    return f(getFacet(side));
  });
  const raw = async (request: Request, side: 'source' | 'source-other' = 'source') => {
    const url = request.url;
    const method = request.method;
    const headers = [...request.headers];
    const body = method === 'GET' || method === 'HEAD' ? undefined : await request.text();
    const result = await call(side, async facet => {
      const response = await facet.fetch(new Request(url, { method, headers, body }));
      return { status: response.status, headers: [...response.headers], body: await response.text() };
    });
    return new Response(result.body, { status: result.status, headers: result.headers });
  };
  async function control(action: string, query: Record<string, string> = {}, body?: JsonResult, signed = true, stamp = Date.now()) {
    const url = new URL(`${PREFIX}${action}`, 'https://synthetic.invalid');
    url.searchParams.set('dispatchScriptName', APP_ID);
    url.searchParams.set('className', 'Store');
    url.searchParams.set('objectId', 'name:global');
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    if (!body && !url.searchParams.has('migrationId')) url.searchParams.set('migrationId', MIGRATION);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    const bodyText = body ? JSON.stringify(body) : '';
    if (signed) {
      headers.set('x-chiridion-migration-ts', String(stamp));
      headers.set('x-chiridion-migration-sig', await signMigrationRequest(hmacSecret, `${url.pathname}${url.search}:${await sha256HexString(bodyText)}`, stamp));
    }
    return raw(new Request(url, { method: body ? 'POST' : 'GET', headers, ...(body ? { body: bodyText } : {}) }));
  }
  async function source<T = JsonResult>(action: string, query: Record<string, string> = {}, body?: JsonResult): Promise<T> {
    const response = await control(action, query, body);
    const value = await response.json();
    if (!response.ok) throw new Error(`source ${action} HTTP ${response.status}: ${JSON.stringify(value)}`);
    return value as T;
  }
  async function target<T = JsonResult>(action: string, body: JsonResult): Promise<T> {
    const response = await call('target', async facet => {
      const response = await facet.fetch(new Request(`https://synthetic.invalid/__live_import/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }));
      return { ok: response.ok, status: response.status, value: await response.json() };
    });
    if (!response.ok) throw new Error(`target ${action} HTTP ${response.status}: ${JSON.stringify(response.value)}`);
    return response.value as T;
  }
  async function execOn(side: 'source' | 'source-other', ...statements: SqlStatement[]) {
    const response = await raw(new Request('https://synthetic.invalid/exec', { method: 'POST', body: JSON.stringify({ statements }) }), side);
    if (!response.ok) throw new Error(`fixture SQL HTTP ${response.status}: ${await response.text()}`);
    return response.json() as Promise<Array<Record<string, unknown>>>;
  }
  const exec = (...statements: SqlStatement[]) => execOn('source', ...statements);
  const execBatch = async (...statements: SqlStatement[]) => {
    const response = await raw(new Request('https://synthetic.invalid/exec', {
      method: 'POST', body: JSON.stringify({statements, collectResults: true}),
    }));
    if (!response.ok) throw new Error(`fixture batch SQL HTTP ${response.status}: ${await response.text()}`);
    return response.json() as Promise<Array<Record<string, unknown>>>;
  };
  const execOther = (...statements: SqlStatement[]) => execOn('source-other', ...statements);
  const start = async () => {
    await source<LiveStatus>('track-start', {}, { migrationId: MIGRATION, force: true });
    return source<LiveStatus>('status', {counts: '1'});
  };
  const fence = (ttlMs = 5000) => source<LiveStatus>('fence', {}, { migrationId: MIGRATION, ttlMs });
  const unfence = () => source('unfence', {}, { migrationId: MIGRATION });
  const setAuthority = async (ownership: 'wfp' | 'dynamic' | 'unavailable') => {
    const response = await bindings.LIVE_MIGRATION_TEST_AUTHORITY.fetch(new Request(`https://synthetic-authority.invalid/set?harness=${harnessId}`, {method: 'POST',body: JSON.stringify({ownership})}));
    return response.json();
  };
  const authorityState = async () => (await bindings.LIVE_MIGRATION_TEST_AUTHORITY.fetch(new Request(`https://synthetic-authority.invalid/state?harness=${harnessId}`))).json();
  const restartSource = () => runInDurableObject(parent, (_instance, baseState) => {
    (baseState as FacetState).facets.abort('source', new Error('Synthetic source restart'));
  });
  return { call, raw, control, source, target, exec, execBatch, execOther, start, fence, unfence, setAuthority, authorityState, restartSource, sourceWorker: () => bindings.CODE_MODE_LOADER.load(sourceCode()) };
}

describe('per-object durable live ownership', () => {
  const registry: WorkerAccessInfo = {runtime_mode: 'wfp', bundle_r2_key: 'synthetic-bundle.json', org_id: 'synthetic', is_public: true};
  const identity = {className: 'Store', objectId: 'name:global'};
  const transfer = () => ({...identity, migrationId: MIGRATION, hexId: '1'.repeat(64), expiresAt: Date.now() + 5000});

  it('uses one R2 decision for name and hex aliases while leaving another object and the app on WfP', async () => {
    const {bucket, records} = ownershipBucket();
    await prepareLiveOwnership(bucket, APP_ID, registry, transfer());
    await prepareLiveOwnership(bucket, APP_ID, registry, {
      className: 'AuthDO', objectId: 'name:session', migrationId: 'other-session', hexId: '2'.repeat(64), expiresAt: Date.now() + 5000,
    });
    expect((await resolveLiveOwnership(bucket, APP_ID, identity, MIGRATION)).ownership).toBe('pending');
    expect((await commitLiveOwnership(bucket, APP_ID, identity, MIGRATION)).ownership).toBe('dynamic');
    expect((await readLiveObjectOwnership(bucket, APP_ID, 'Store', 'name:global'))?.runtime_mode).toBe('dynamic');
    expect((await readLiveObjectOwnership(bucket, APP_ID, 'Store', '1'.repeat(64)))?.runtime_mode).toBe('dynamic');
    expect((await readLiveObjectOwnership(bucket, APP_ID, 'AuthDO', 'name:session'))?.runtime_mode).toBe('wfp');
    expect(await readLiveObjectOwnership(bucket, APP_ID, 'AuthDO', 'name:unknown')).toBeNull();
    expect(registry.runtime_mode).toBe('wfp');
    expect([...records.keys()].some(key => key.includes('dynamic-bundles/'))).toBe(false);
  });

  it('keeps an unrecorded object on WfP after app promotion and during R2 outages without creating an empty supervisor', async () => {
    const master = 'synthetic-router-master';
    const h = liveHarness(undefined, {hmacSecret: await deriveLiveSourceSecret(master, APP_ID)});
    await h.execOther(
      {sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)'},
      {sql: "INSERT INTO items VALUES(1,'existing-wfp-data')"},
    );
    const {bucket} = ownershipBucket();
    await prepareLiveOwnership(bucket, APP_ID, registry, transfer());
    await commitLiveOwnership(bucket, APP_ID, identity, MIGRATION);
    const requests: string[] = [];
    const supervisorLookups: string[] = [];
    const background: Promise<unknown>[] = [];
    let r2Unavailable = false;
    const router: TenantDoRouter = Object.create(TenantDoRouter.prototype, {
      ctx: {value: {
        props: {dispatchScriptName: APP_ID, orgId: 'synthetic', runtimeMode: 'dynamic', liveRouting: true},
        waitUntil(task: Promise<unknown>) {background.push(task);},
      }},
      hopCount: {value: 0, writable: true},
      env: {value: {
        APP_KV: {get: async () => null}, MIGRATION_HMAC_SECRET: master,
        R2_BUCKET: {get: async (key: string) => {
          if (r2Unavailable) throw new Error('Synthetic R2 authority outage');
          return bucket.get(key);
        }},
        DISPATCHER: {get(app: string) {
          expect(app).toBe(APP_ID);
          return {fetch(request: Request) {requests.push(request.url); return h.raw(request, 'source-other');}};
        }},
        TENANT_DO_SUPERVISOR: {
          idFromName(name: string) {supervisorLookups.push(name); throw new Error('An unrecorded object must retain its WfP data');},
        },
      }},
    });
    const response = await router.fetchObject(APP_ID, 'Store', 'name:created-after-inventory', new Request('https://synthetic.invalid/exec', {
      method: 'POST', body: JSON.stringify({statements: [{sql: "INSERT INTO items VALUES(2,'router-wrote-wfp')"}]}),
    }));
    expect(response.status).toBe(200);
    await response.json();
    expect(await h.execOther({sql: 'SELECT value FROM items ORDER BY id'})).toEqual([
      {value: 'existing-wfp-data'}, {value: 'router-wrote-wfp'},
    ]);
    expect(await router.rpcObject(APP_ID, 'Store', 'name:created-after-inventory', 'rpc', ['through-router'])).toMatchObject({value: 'through-router', marker: 'customer-instance'});
    expect(requests.map(url => new URL(url).pathname)).toEqual(['/__chiridion_live/object-fetch', '/__chiridion_live/object-rpc']);
    r2Unavailable = true;
    const duringOutage = await router.fetchObject(APP_ID, 'Store', 'name:created-after-inventory', new Request('https://synthetic.invalid/exec', {
      method: 'POST', body: JSON.stringify({statements: [{sql: "UPDATE items SET value='writable-during-r2-outage' WHERE id=1"}]}),
    }));
    expect(duringOutage.status).toBe(200);
    await duringOutage.json();
    expect(await router.rpcObject(APP_ID, 'Store', 'name:created-after-inventory', 'rpc', ['during-outage'])).toMatchObject({value: 'during-outage'});
    expect(await h.execOther({sql: 'SELECT value FROM items WHERE id=1'})).toEqual([{value: 'writable-during-r2-outage'}]);
    expect(requests).toHaveLength(4);
    expect(supervisorLookups).toEqual([]);
    await Promise.all(background);
  });

  it('routes a copying supervisor to WfP despite stale Dynamic KV and discards its old alarm', async () => {
    const master = 'synthetic-stale-supervisor-master';
    const h = liveHarness(LIVE_MIGRATION_CUSTOMER_SOURCE.replace('rpc(value) { return', 'rpc(value) { if(value === "throw-synthetic") throw new TypeError("customer rpc failed"); return'), {hmacSecret: await deriveLiveSourceSecret(master, APP_ID)});
    await h.start();
    const {bucket} = ownershipBucket();
    await beginLiveTracking(bucket, APP_ID, registry, identity, MIGRATION);
    const supervisorIdentity = {dispatchScriptName: APP_ID, ...identity, supervisorKey: `${APP_ID}:Store:name:global`, bundleR2Key: 'stale-dynamic-bundle.json', runtimeMode: 'dynamic' as const};
    const values = new Map<string, unknown>([
      ['__chiridion_meta:identity', supervisorIdentity],
      ['__chiridion_live_ownership', {migrationId: MIGRATION}],
      ['__chiridion_meta:migration', {status: 'migrated'}],
    ]);
    const forwarded: string[] = [];
    let mounted = 0;
    let r2Unavailable = false;
    let scheduled = 0;
    const supervisor = Object.create(TenantObjectSupervisorDO.prototype, {
      ctx: {value: {
        storage: {
          get: async (key: string) => values.get(key),
          put: async (key: string, value: unknown) => {values.set(key, value);},
          kv: {get: (key: string) => values.get(key), put: (key: string, value: unknown) => values.set(key, value), delete: (key: string) => values.delete(key)},
          setAlarm: async () => {scheduled++;}, deleteAlarm: async () => {},
        },
        facets: {get: () => {mounted++; throw new Error('A partial copying target must not mount');}},
        blockConcurrencyWhile: (operation: () => Promise<unknown>) => operation(),
      }},
      env: {value: {
        APP_KV: {get: async () => JSON.stringify({...registry, runtime_mode: 'dynamic', live_routing: true, bundle_r2_key: 'stale-dynamic-bundle.json'})},
        R2_BUCKET: {get: async (key: string) => {
          if (r2Unavailable) throw new Error('Synthetic ownership outage');
          return bucket.get(key);
        }, put: bucket.put.bind(bucket)},
        MIGRATION_HMAC_SECRET: master,
        USER_APP_LOADER: {get: () => {mounted++; throw new Error('A partial copying target must not load');}},
        DISPATCHER: {get: (app: string) => ({fetch: (request: Request) => {
          expect(app).toBe(APP_ID);
          forwarded.push(new URL(request.url).pathname);
          return h.raw(request);
        }})},
      }},
    }) as TenantObjectSupervisorDO;
    const request = new Request('https://synthetic.invalid/kv', {
      method: 'POST', headers: {
        'x-chiridion-app-id': APP_ID, 'x-chiridion-do-class': 'Store', 'x-chiridion-do-id': 'name:global',
        'x-chiridion-runtime-mode': 'dynamic', 'x-chiridion-bundle-key': 'stale-dynamic-bundle.json',
      }, body: JSON.stringify({key: 'wfp-write', value: 'during-copy'}),
    });
    expect((await supervisor.fetch(request)).status).toBe(200);
    expect(await supervisor.rpcCall(supervisorIdentity, 'rpc', ['during-copy'])).toMatchObject({value: 'during-copy', marker: 'customer-instance'});
    expect((await h.source<{entries: Array<{key: string; value: unknown}>}>('kv-page')).entries).toEqual([{key: 'wfp-write', value: 'during-copy'}]);
    const beforeAlarm = forwarded.length;
    await supervisor.alarm();
    expect(forwarded).toHaveLength(beforeAlarm);
    expect(scheduled).toBe(0);
    expect(mounted).toBe(0);
    expect(values.has('__chiridion_live_ownership')).toBe(true);
    await prepareLiveOwnership(bucket, APP_ID, registry, transfer());
    expect(await supervisor.rpcCall(supervisorIdentity, 'rpc', ['prepared-owner'])).toMatchObject({value: 'prepared-owner'});
    await supervisor.alarm();
    // During an R2 outage, WfP's own ownership marker still prevents a
    // previously committed source from accepting a write.
    r2Unavailable = true;
    expect(await supervisor.rpcCall(supervisorIdentity, 'rpc', ['authority-outage'])).toMatchObject({value: 'authority-outage'});
    await supervisor.alarm();
    expect(forwarded).toEqual(['/__chiridion_live/object-fetch', '/__chiridion_live/object-rpc', '/__chiridion_live/object-rpc', '/__chiridion_live/object-rpc']);
    expect(mounted).toBe(0);
    r2Unavailable = false;
    // A recovery alarm after lease expiry must retain source routing even when
    // the registry still advertises the old Dynamic target.
    await resolveLiveOwnership(bucket, APP_ID, identity, MIGRATION, Date.now() + 10_000);
    values.set('__chiridion_live_activation', {migrationId: MIGRATION, alarmMs: null});
    await supervisor.alarm();
    expect(values.has('__chiridion_live_activation')).toBe(false);
    expect(values.get('__chiridion_live_ownership')).toEqual({migrationId: MIGRATION});
    expect(await supervisor.rpcCall(supervisorIdentity, 'rpc', ['after-expired-activation'])).toMatchObject({value: 'after-expired-activation'});
    expect(mounted).toBe(0);
    await expect(supervisor.rpcCall(supervisorIdentity, 'rpc', ['throw-synthetic'])).rejects.toMatchObject({name: 'TypeError', message: 'customer rpc failed'});
    await expect(decodeLiveRpcResponse(new Response('binding unavailable', {status: 502}))).rejects.toThrow('Live WfP RPC failed (HTTP 502)');
  });

  it('rejects a late commit after expiry wins the conditional ownership write', async () => {
    const store = ownershipBucket();
    const pending = transfer();
    await prepareLiveOwnership(store.bucket, APP_ID, registry, pending);
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>(resolve => {arrive = resolve;});
    const held = new Promise<void>(resolve => {release = resolve;});
    let intercepted = false;
    store.beforePut(async (key, body) => {
      if (!intercepted && key === liveObjectKey(APP_ID, identity.className, identity.objectId) && JSON.parse(body).live_migration.state === 'committed') {
        intercepted = true; arrive(); await held;
      }
    });
    const lateCommit = commitLiveOwnership(store.bucket, APP_ID, identity, MIGRATION);
    await arrived;
    expect((await resolveLiveOwnership(store.bucket, APP_ID, identity, MIGRATION, pending.expiresAt + 1)).ownership).toBe('wfp');
    release();
    expect((await lateCommit).ownership).toBe('wfp');
    expect((await readLiveObjectOwnership(store.bucket, APP_ID, 'Store', 'name:global'))?.live_migration.state).toBe('aborted');
  });

  it('never reopens WfP when commit wins a racing abort', async () => {
    const store = ownershipBucket();
    await prepareLiveOwnership(store.bucket, APP_ID, registry, transfer());
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>(resolve => {arrive = resolve;});
    const held = new Promise<void>(resolve => {release = resolve;});
    let intercepted = false;
    store.beforePut(async (key, body) => {
      if (!intercepted && key === liveObjectKey(APP_ID, identity.className, identity.objectId) && JSON.parse(body).live_migration.state === 'aborted') {
        intercepted = true; arrive(); await held;
      }
    });
    const lateAbort = resolveLiveOwnership(store.bucket, APP_ID, identity, MIGRATION, Date.now(), {abort: true});
    await arrived;
    expect((await commitLiveOwnership(store.bucket, APP_ID, identity, MIGRATION)).ownership).toBe('dynamic');
    release();
    expect((await lateAbort).ownership).toBe('dynamic');
    expect((await readLiveObjectOwnership(store.bucket, APP_ID, 'Store', 'name:global'))?.live_migration.state).toBe('committed');
  });

  it('repairs the name-to-hex alias when preparation retries after an interrupted alias write', async () => {
    const store = ownershipBucket();
    let fail = true;
    store.beforePut(async key => {
      if (fail && key.startsWith('dynamic-live-alias/')) {fail = false; throw new Error('Synthetic interrupted alias write');}
    });
    const pending = transfer();
    await expect(prepareLiveOwnership(store.bucket, APP_ID, registry, pending)).rejects.toThrow('Synthetic interrupted alias write');
    await prepareLiveOwnership(store.bucket, APP_ID, registry, pending);
    expect((await readLiveObjectOwnership(store.bucket, APP_ID, 'Store', pending.hexId))?.live_migration.state).toBe('prepared');
  });

  it('switches the app pointer only when the complete inventory has committed', async () => {
    const {bucket, records} = ownershipBucket();
    const second = {className: 'AuthDO', objectId: 'name:auth'};
    await prepareLiveOwnership(bucket, APP_ID, registry, transfer());
    await commitLiveOwnership(bucket, APP_ID, identity, MIGRATION);
    await beginLiveTracking(bucket, APP_ID, registry, second, 'auth-migration');
    const inventory = [identity, second];
    expect(await finishLiveApp(bucket, APP_ID, registry, inventory)).toEqual({remaining: [second]});
    expect(records.has(dynamicCutoverPointerKey(APP_ID))).toBe(false);
    await prepareLiveOwnership(bucket, APP_ID, registry, {
      ...second, migrationId: 'auth-migration', hexId: '2'.repeat(64), expiresAt: Date.now() + 5000,
    });
    await commitLiveOwnership(bucket, APP_ID, second, 'auth-migration');
    const finished = await finishLiveApp(bucket, APP_ID, registry, inventory);
    expect(finished.remaining).toEqual([]);
    expect(finished.pointer).toMatchObject({runtime_mode: 'dynamic', live_routing: true});
    expect(JSON.parse(records.get(dynamicCutoverPointerKey(APP_ID))!.body)).toMatchObject({runtime_mode: 'dynamic', live_routing: true});
  });

  it('includes unfinished durable claims omitted from a finishing inventory', async () => {
    const {bucket, records} = ownershipBucket();
    const second = {className: 'AuthDO', objectId: 'name:omitted'};
    await claimLiveWrapper(bucket, APP_ID, identity, MIGRATION);
    await prepareLiveOwnership(bucket, APP_ID, registry, transfer());
    await commitLiveOwnership(bucket, APP_ID, identity, MIGRATION);
    await claimLiveWrapper(bucket, APP_ID, second, 'omitted-generation');
    expect(await finishLiveApp(bucket, APP_ID, registry, [identity])).toEqual({remaining: [second]});
    expect(records.has(dynamicCutoverPointerKey(APP_ID))).toBe(false);
    await beginLiveTracking(bucket, APP_ID, registry, second, 'omitted-generation');
    expect(await finishLiveApp(bucket, APP_ID, registry, [identity])).toEqual({remaining: [second]});
  });

  it('permits only explicit dynamic deploys after all live objects have finished', async () => {
    const {bucket} = ownershipBucket();
    await claimLiveWrapper(bucket, APP_ID, identity, MIGRATION);
    await prepareLiveOwnership(bucket, APP_ID, registry, transfer());
    await commitLiveOwnership(bucket, APP_ID, identity, MIGRATION);
    await expect(assertNoLiveMigration(bucket, APP_ID, false, true)).rejects.toThrow(/live migration/i);
    await finishLiveApp(bucket, APP_ID, registry, [identity]);
    await expect(assertNoLiveMigration(bucket, APP_ID)).rejects.toThrow(/live migration/i);
    await expect(assertNoLiveMigration(bucket, APP_ID, false, true)).resolves.toBeUndefined();
    const token = await acquireLiveMutation(bucket, APP_ID, 'dynamic-deploy', true);
    await expect(claimLiveWrapper(bucket, APP_ID, {className: 'Store', objectId: 'name:new'}, 'new-generation')).rejects.toThrow(/mutation/i);
    await releaseLiveMutation(bucket, APP_ID, token);
    const second = {className: 'Store', objectId: 'name:new'};
    await claimLiveWrapper(bucket, APP_ID, second, 'new-generation');
    await beginLiveTracking(bucket, APP_ID, registry, second, 'new-generation');
    await expect(assertNoLiveMigration(bucket, APP_ID, false, true)).rejects.toThrow(/live migration/i);
    await expect(acquireLiveMutation(bucket, APP_ID, 'dynamic-deploy', true)).rejects.toThrow(/live migration/i);
    await resolveLiveOwnership(bucket, APP_ID, second, 'new-generation', Date.now(), {abort: true});
    await expect(assertNoLiveMigration(bucket, APP_ID, false, true)).resolves.toBeUndefined();
  });

  it('cannot restore the plain bundle while another object is still being copied', async () => {
    const {bucket} = ownershipBucket();
    const second = {className: 'AuthDO', objectId: 'name:auth'};
    await beginLiveTracking(bucket, APP_ID, registry, identity, MIGRATION);
    await beginLiveTracking(bucket, APP_ID, registry, second, 'auth-migration');
    await resolveLiveOwnership(bucket, APP_ID, identity, MIGRATION, Date.now(), {abort: true});
    expect(await canRestoreLiveWrapper(bucket, APP_ID)).toBe(false);
    await resolveLiveOwnership(bucket, APP_ID, second, 'auth-migration', Date.now(), {abort: true});
    expect(await canRestoreLiveWrapper(bucket, APP_ID)).toBe(true);
  });

  it('excludes new copies for the entire plain-wrapper restoration operation', async () => {
    const {bucket} = ownershipBucket();
    const second = {className: 'AuthDO', objectId: 'name:auth'};
    await claimLiveWrapper(bucket, APP_ID, identity, MIGRATION);
    await beginLiveTracking(bucket, APP_ID, registry, identity, MIGRATION);
    await resolveLiveOwnership(bucket, APP_ID, identity, MIGRATION, Date.now(), {abort: true});
    const token = await reserveLiveWrapperRestore(bucket, APP_ID, identity, MIGRATION);
    expect(token).toEqual(expect.any(String));
    expect(await reserveLiveWrapperRestore(bucket, APP_ID, identity, MIGRATION)).toBe(token);
    await expect(claimLiveWrapper(bucket, APP_ID, second, 'new-copy')).rejects.toThrow(/restoration is pending/);
    await expect(finishLiveWrapperRestore(bucket, APP_ID, 'wrong-token')).rejects.toThrow(/token does not match/);
    await finishLiveWrapperRestore(bucket, APP_ID, token!);
    await finishLiveWrapperRestore(bucket, APP_ID, token!);
    await expect(claimLiveWrapper(bucket, APP_ID, second, 'new-copy')).resolves.toBeUndefined();
  });

  it('blocks legacy mutations for tracking, prepared, committed, and claimed live objects', async () => {
    for (const state of ['tracking', 'prepared', 'committed', 'claim'] as const) {
      const {bucket} = ownershipBucket();
      if (state === 'claim') await claimLiveWrapper(bucket, APP_ID, identity, MIGRATION);
      else {
        await beginLiveTracking(bucket, APP_ID, registry, identity, MIGRATION);
        if (state !== 'tracking') await prepareLiveOwnership(bucket, APP_ID, registry, transfer());
        if (state === 'committed') await commitLiveOwnership(bucket, APP_ID, identity, MIGRATION);
      }
      await expect(assertNoLiveMigration(bucket, APP_ID), state).rejects.toThrow(/live migration/i);
      await expect(acquireLiveMutation(bucket, APP_ID, 'legacy-rollback'), state).rejects.toThrow(/live migration/i);
    }
  });

  it('allows cleaned aborted objects but makes a legacy mutation exclude every new live claim', async () => {
    const {bucket} = ownershipBucket();
    await beginLiveTracking(bucket, APP_ID, registry, identity, MIGRATION);
    await resolveLiveOwnership(bucket, APP_ID, identity, MIGRATION, Date.now(), {abort: true});
    await expect(assertNoLiveMigration(bucket, APP_ID)).resolves.toBeUndefined();
    const token = await acquireLiveMutation(bucket, APP_ID, 'plain-bundle-upload');
    await expect(claimLiveWrapper(bucket, APP_ID, identity, 'new-generation')).rejects.toThrow(/mutation/i);
    await expect(releaseLiveMutation(bucket, APP_ID, 'wrong-token')).rejects.toThrow(/token/i);
    await releaseLiveMutation(bucket, APP_ID, token);
    await expect(claimLiveWrapper(bucket, APP_ID, identity, 'new-generation')).resolves.toBeUndefined();
  });

  it('fails closed on missing storage and authority read or listing errors before a legacy mutation', async () => {
    await expect(assertNoLiveMigration(undefined, APP_ID)).rejects.toThrow(/R2/i);
    await expect(acquireLiveMutation(undefined, APP_ID, 'legacy-rollback')).rejects.toThrow(/R2/i);
    const {bucket} = ownershipBucket();
    const brokenRead = Object.create(bucket, {get: {value: async () => {throw new Error('Synthetic R2 read failure');}}}) as R2Bucket;
    const brokenList = Object.create(bucket, {list: {value: async () => {throw new Error('Synthetic R2 listing failure');}}}) as R2Bucket;
    await expect(acquireLiveMutation(brokenRead, APP_ID, 'legacy-rollback')).rejects.toThrow('Synthetic R2 read failure');
    await expect(acquireLiveMutation(brokenList, APP_ID, 'legacy-rollback')).rejects.toThrow('Synthetic R2 listing failure');
  });

  it('retries alarm activation durably and never overwrites a later customer alarm', async () => {
    const originalAlarm = Date.now() + 10_000;
    const values = new Map<string, unknown>([['__chiridion_live_activation', {alarmMs: originalAlarm}]]);
    const alarms: number[] = [];
    let fail = true;
    const storage = {
      kv: {get: (key: string) => values.get(key), delete: (key: string) => values.delete(key)},
      put: async (key: string, value: unknown) => { values.set(key, value); },
      setAlarm: async (time: number) => {
        alarms.push(time);
        if (fail) {fail = false; throw new Error('Synthetic alarm persistence failure');}
      },
      deleteAlarm: async () => {},
    };
    const supervisor = Object.create(TenantObjectSupervisorDO.prototype, {
      ctx: {value: {storage, blockConcurrencyWhile: (operation: () => Promise<void>) => operation()}},
    }) as {activateLiveObject(): Promise<void>};
    await expect(supervisor.activateLiveObject()).rejects.toThrow('Synthetic alarm persistence failure');
    expect(values.has('__chiridion_live_activation')).toBe(true);
    await Promise.all([supervisor.activateLiveObject(), supervisor.activateLiveObject()]);
    expect(alarms).toEqual([originalAlarm, originalAlarm]);
    expect(values.has('__chiridion_live_activation')).toBe(false);
    expect(values.get('__chiridion_meta:migration')).toMatchObject({status: 'migrated'});
    const customerAlarm = originalAlarm + 10_000;
    await storage.setAlarm(customerAlarm);
    await supervisor.activateLiveObject();
    expect(alarms).toEqual([originalAlarm, originalAlarm, customerAlarm]);
  });
});

describe('WfP upload settings preservation', () => {
  const settings = {
    main_module: 'customer.js', compatibility_date: '2026-03-24', compatibility_flags: ['nodejs_compat'],
    bindings: [{type: 'plain_text', name: 'ROLE', text: 'customer'}, {type: 'secret_text', name: 'TOKEN'}],
    tail_consumers: [{service: 'customer-tail', environment: 'production'}],
    streaming_tail_consumers: [{service: 'stream-tail'}], limits: {cpu_ms: 1000}, usage_model: 'standard',
    observability: {enabled: true, head_sampling_rate: 0.25}, logpush: true,
    cache_options: {enabled: true}, placement: {mode: 'smart'}, tags: ['customer-tag'],
    assets: {jwt: 'one-use-upload-token', config: {html_handling: 'auto-trailing-slash', run_worker_first: true}},
    migrations: {new_sqlite_classes: ['Store']},
  };
  it('carries customer runtime and cost settings while adding only the authority binding', () => {
    const metadata = uploadMetadata(settings, '__chiridion_live_entry.js', 'synthetic-dispatcher');
    expect(metadata.assets).toEqual({config: {html_handling: 'auto-trailing-slash', run_worker_first: true}});
    for (const field of ['tail_consumers', 'streaming_tail_consumers', 'limits', 'usage_model', 'observability', 'logpush', 'cache_options', 'placement', 'tags']) {
      expect(metadata[field], field).toEqual(settings[field as keyof typeof settings]);
    }
    expect(metadata.bindings).toEqual([
      {type: 'plain_text', name: 'ROLE', text: 'customer'},
      {type: 'service', name: '__CHIRIDION_AUTHORITY', service: 'synthetic-dispatcher', entrypoint: 'LiveMigrationAuthority'},
    ]);
    expect(metadata.keep_bindings).toEqual(['secret_text', 'secret_key']);
    expect(metadata.keep_assets).toBe(true);
    expect(metadata).not.toHaveProperty('migrations');
    expect(metadata).not.toHaveProperty('assets.jwt');
    expect(() => uploadMetadata({...settings, unknown_runtime_knob: true}, '__chiridion_live_entry.js')).toThrow(/Unsupported WfP upload setting/);
  });
  it('ignores intentional module and token changes but refuses altered limits, logs, or asset behavior', () => {
    const after = {...settings, main_module: '__chiridion_live_entry.js', migrations: {}, assets: {...settings.assets, jwt: 'new-upload-token'}, bindings: [...settings.bindings, {type: 'service', name: '__CHIRIDION_AUTHORITY', service: 'synthetic-dispatcher'}]};
    expect(() => assertSettingsPreserved(settings, after)).not.toThrow();
    expect(() => assertSettingsPreserved(settings, {...after, limits: {cpu_ms: 2000}})).toThrow(/settings changed/);
    expect(() => assertSettingsPreserved(settings, {...after, tail_consumers: []})).toThrow(/settings changed/);
    expect(() => assertSettingsPreserved(settings, {...after, assets: {config: {html_handling: 'none'}}})).toThrow(/settings changed/);
  });
});

describe('live source admission audit', () => {
  const audit = (content: string) => auditLiveSource({'customer.js': {name: 'customer.js', type: 'js', content}});

  it('finds public class-field and constructor RPCs while leaving private arrows private', () => {
    expect(audit(`
      import {DurableObject} from 'cloudflare:workers';
      export class Store extends DurableObject {
        #privateArrow = () => 'private';
        fieldRpc = () => this.#privateArrow();
        constructor(ctx, env) {super(ctx, env); this.assignedRpc = function() {return 'assigned';};}
      }
    `)).toEqual(['assignedRpc', 'fieldRpc']);
    expect(() => audit('const name = "rpc"; class Store {[name] = () => 1;}')).toThrow(/computed RPC/i);
  });

  it.each([
    "import {waitUntil} from 'cloudflare:workers';",
    "import {waitUntil as later} from 'cloudflare:workers';",
    "import * as workers from 'cloudflare:workers';",
    "const workers = await import('cloudflare:workers');",
  ])('refuses a module admission bypass: %s', content => {
    expect(() => audit(content)).toThrow(/waitUntil|admission/i);
  });

  it.each(['const pair = new WebSocketPair();', 'socket.accept();'])('refuses unsupported live WebSockets: %s', content => {
    expect(() => audit(content)).toThrow(/WebSocket|connection-drain/i);
  });
});

describe('complete synthetic live migration inventory', () => {
  it('paginates all matching classes and persisted objects without reading other namespaces', async () => {
    const requested: URL[] = [];
    const namespaces = [
      {id: 'store-namespace', class: 'Store', script: APP_ID, dispatch_namespace: 'synthetic-dispatch'},
      {id: 'auth-namespace', class: 'AuthDO', script: APP_ID, dispatch_namespace: 'synthetic-dispatch'},
      {id: 'other-namespace', class: 'OtherDO', script: APP_ID, dispatch_namespace: 'other-dispatch'},
    ];
    const inventory = await listLiveObjectInventory({
      accountId: 'synthetic-account', dispatchNamespace: 'synthetic-dispatch', app: APP_ID, token: 'synthetic-local-token',
      fetcher: async (rawUrl, init) => {
        const url = new URL(rawUrl); requested.push(url);
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer synthetic-local-token');
        if (!url.pathname.endsWith('/objects')) {
          return Response.json({success: true, result: [namespaces[Number(url.searchParams.get('page')) - 1]], result_info: {per_page: 1, total_count: 3}});
        }
        if (url.pathname.includes('/store-namespace/')) {
          return url.searchParams.has('cursor')
            ? Response.json({success: true, result: [{id: 'b'.repeat(64), hasStoredData: true}], result_info: {}})
            : Response.json({success: true, result: [{id: 'A'.repeat(64), hasStoredData: true}, {id: 'f'.repeat(64), hasStoredData: false}], result_info: {cursor: 'next-page'}});
        }
        if (url.pathname.includes('/auth-namespace/')) return Response.json({success: true, result: [{id: 'c'.repeat(64)}], result_info: {}});
        throw new Error('An unrelated namespace was read');
      },
    });
    expect(inventory).toEqual([
      {className: 'AuthDO', objectId: 'c'.repeat(64)},
      {className: 'Store', objectId: 'a'.repeat(64)},
      {className: 'Store', objectId: 'b'.repeat(64)},
    ]);
    expect(requested).toHaveLength(6);
  });

  it('refuses an incomplete or looping object inventory', async () => {
    await expect(listLiveObjectInventory({
      accountId: 'synthetic-account', dispatchNamespace: 'synthetic-dispatch', app: APP_ID, token: 'synthetic-local-token',
      fetcher: async rawUrl => new URL(rawUrl).pathname.endsWith('/objects')
        ? Response.json({success: true, result: [{id: 'a'.repeat(64)}], result_info: {cursor: 'repeated-cursor'}})
        : Response.json({success: true, result: [{id: 'store', class: 'Store', script: APP_ID, dispatch_namespace: 'synthetic-dispatch'}], result_info: {per_page: 1, total_count: 1}}),
    })).rejects.toThrow(/cursor did not advance/);
  });
});

describe('generated live WfP migration source and importer', () => {
  it('derives distinct per-app source keys and excludes the platform master key from customer code', async () => {
    const master = 'platform-master-only-test-key';
    const appKey = await deriveLiveSourceSecret(master, APP_ID);
    const anotherAppKey = await deriveLiveSourceSecret(master, 'another-app--test');
    expect(appKey).not.toBe(anotherAppKey);
    expect(appKey).not.toBe(master);
    expect(await deriveLiveSourceSecret(master, APP_ID)).toBe(appKey);
    const source = buildWfpLiveSource({
      dispatchScriptName: APP_ID, classNames: ['Store'], bindingMap: { STORE: 'Store' },
      customerModule: './customer.js', hmacSecret: appKey,
    });
    expect(source).toContain(JSON.stringify(appKey));
    expect(source).not.toContain(master);
    expect(source).not.toContain(anotherAppKey);
  });

  it('preserves an own fetch class field while still intercepting signed control routes', async () => {
    const h = liveHarness(`
      import { DurableObject } from 'cloudflare:workers';
      export class Store extends DurableObject {
        marker = 'customer-field';
        fetch = async (request) => new Response(this.marker + ':' + new URL(request.url).pathname, {status: 201});
      }
      export default { fetch() { return new Response('default'); } };
    `);
    const response = await h.raw(new Request('https://synthetic.invalid/plain'));
    expect(response.status).toBe(201);
    expect(await response.text()).toBe('customer-field:/plain');
    expect((await h.start()).migrationId).toBe(MIGRATION);
  });

  it('preserves the customer default handler, normal fetch, alarm, RPC and WebSocket method receiver', async () => {
    const h = liveHarness();
    const defaultResponse = await h.sourceWorker().getEntrypoint().fetch(new Request('https://synthetic.invalid/plain'));
    expect(await defaultResponse.json()).toEqual({ marker: 'customer-default', path: '/plain', env: 'preserved', hasContext: true });
    const response = await h.raw(new Request('https://synthetic.invalid/plain', { method: 'POST' }));
    expect(response.status).toBe(201);
    expect(response.headers.get('x-customer')).toBe('preserved');
    expect(await response.text()).toBe('customer-instance:POST:/plain');
    expect(await h.call('source', facet => facet.rpc('argument'))).toEqual({ value: 'argument', marker: 'customer-instance', initialized: 'constructor-method' });
    expect(await h.call('source', facet => facet.testAlarm())).toBe(1);
    expect(await h.call('source', facet => facet.invokeWrapperAlarmForTest())).toBe(2);
    expect(await h.call('source', facet => facet.testWebSocket('message'))).toBe('customer-ws:message');
  });

  it('requires a current signature on every live route, including unknown routes and the default handler', async () => {
    const h = liveHarness();
    for (const action of ['self-test', 'track-start', 'snapshot-page', 'verify-pages', 'changes', 'kv-changes', 'fence', 'prepare-transfer', 'unfence', 'track-stop', 'status', 'kv-page', 'commit', 'object-fetch', 'object-rpc', 'unknown']) {
      expect((await h.control(action, {}, undefined, false)).status, action).toBe(403);
      expect((await h.control(action, {}, undefined, true, Date.now() - 61_000)).status, action).toBe(403);
      const response = await h.sourceWorker().getEntrypoint().fetch(new Request(`https://synthetic.invalid${PREFIX}${action}`));
      expect(response.status, `${action} default handler`).toBe(403);
    }
  });

  it('proves the bound authority path before fencing and leaves the app open when that probe fails', async () => {
    const h = liveHarness(undefined, {authority: true});
    const result = await h.source<JsonResult>('self-test', {}, {migrationId: MIGRATION});
    expect(result.ok).toBe(true);
    const before = await h.authorityState() as {requests: Array<{path: string}>};
    expect(before.requests.some(request => request.path === '/__chiridion_migrate/live-probe')).toBe(true);
    await h.exec({sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY)'});
    await h.start();
    await h.setAuthority('unavailable');
    await expect(h.fence()).rejects.toThrow(/probe|authority|service|unavailable/i);
    expect((await h.source<LiveStatus>('status')).fenceUntil).toBe(0);
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(201);
  });

  it('copies insert/update/delete and an already copied row by replaying CURRENT change images', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT NOT NULL, payload BLOB)' },
      { sql: "INSERT INTO items VALUES (1,'old',X'00FF'),(2,'delete',NULL),(3,'unchanged',NULL)" });
    const status = await h.start();
    await h.target('schema', { schema: status.schema });
    const first = await h.source<LiveSnapshotPage>('snapshot-page', { table: 'items', limit: '2' });
    expect(first.done).toBe(false);
    expect((await h.target('rows', { table: status.tables[0], rows: first.rows })).pageDigest).toBe(first.pageDigest);
    await h.exec({ sql: "UPDATE items SET value='new' WHERE id=1" }, { sql: 'DELETE FROM items WHERE id=2' },
      { sql: "INSERT INTO items VALUES (4,'inserted',NULL)" });
    const last = await h.source<LiveSnapshotPage>('snapshot-page', { table: 'items', after: JSON.stringify(first.nextCursor), limit: '2' });
    expect((await h.target('rows', { table: status.tables[0], rows: last.rows })).pageDigest).toBe(last.pageDigest);
    const changes = await h.source<LiveChangesPage>('changes');
    expect(changes.done).toBe(true);
    expect(changes.changes.some(c => c.row === null)).toBe(true);
    expect((await h.target('changes', { tables: status.tables, changes: changes.changes })).pageDigest).toBe(changes.pageDigest);
    await h.fence();
    const counts = await h.target('counts', { tables: status.tables });
    expect(counts.tableCounts).toEqual({ items: 3 });
    await h.unfence();
  });

  it('replays WITHOUT ROWID composite key changes and refuses rowid renumbering during tracking', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE settings (scope TEXT, k BLOB, value TEXT, PRIMARY KEY(scope,k)) WITHOUT ROWID' },
      { sql: "INSERT INTO settings VALUES ('a',X'00FF','before'),('b',X'01','keep')" },
      { sql: 'CREATE TABLE row_keys(value TEXT)' }, { sql: "INSERT INTO row_keys(rowid,value) VALUES(7,'before')" });
    const status = await h.start();
    await h.target('schema', { schema: status.schema });
    for (const table of status.tables) {
      const page = await h.source<LiveSnapshotPage>('snapshot-page', { table: table.name });
      expect((await h.target('rows', { table, rows: page.rows })).pageDigest).toBe(page.pageDigest);
    }
    await h.exec({ sql: "UPDATE settings SET scope='c', k=X'02', value='after' WHERE scope='a'" });
    await expect(h.exec({ sql: "UPDATE row_keys SET rowid=8,value='after' WHERE rowid=7" })).rejects.toThrow(/rowid|renumber/i);
    const changes = await h.source<LiveChangesPage>('changes');
    expect(new Set(changes.changes.filter(c => c.row === null).map(c => `${c.table}:${JSON.stringify(c.key)}`)).size).toBe(1);
    expect((await h.target('changes', { tables: status.tables, changes: changes.changes })).pageDigest).toBe(changes.pageDigest);
    expect((await h.target('counts', { tables: status.tables })).tableCounts).toEqual({ row_keys: 1, settings: 2 });
  });

  it('aborts on schema drift and can still remove tracking triggers after drift', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)' });
    await h.start();
    await h.exec({ sql: 'ALTER TABLE items ADD COLUMN extra TEXT' });
    expect((await h.control('snapshot-page', { table: 'items' })).status).toBe(409);
    expect((await h.control('changes')).status).toBe(409);
    await h.source('track-stop', {}, { migrationId: MIGRATION });
    expect(await h.exec({ sql: "SELECT name FROM sqlite_master WHERE name GLOB '__chiridion_*'" })).toEqual([]);
    await h.exec({ sql: "INSERT INTO items VALUES(1,'writable','after-abort')" });
  });

  it('refuses foreign-key schemas before tracking and leaves the original app writable', async () => {
    const h = liveHarness();
    await h.exec(
      {sql: 'CREATE TABLE parents(id INTEGER PRIMARY KEY)'},
      {sql: 'CREATE TABLE children(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE)'},
    );
    await expect(h.start()).rejects.toThrow(/Foreign-key tables/);
    expect(await h.exec({sql: "SELECT name FROM sqlite_master WHERE name GLOB '__chiridion_*'"})).toEqual([]);
    await h.exec({sql: 'INSERT INTO parents VALUES(1)'}, {sql: 'INSERT INTO children VALUES(1,1)'});
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(201);
  });

  it('blocks VACUUM only while tracking and uses a stable noninteger primary key', async () => {
    const h = liveHarness(`
      import {DurableObject} from 'cloudflare:workers';
      export class Store extends DurableObject {
        async fetch(request) {
          const {sql} = await request.json();
          return Response.json(this.ctx.storage.sql.exec(sql).toArray());
        }
      }
      export default {fetch() {return new Response('default');}};
    `);
    const sql = async (statement: string) => {
      const response = await h.raw(new Request('https://synthetic.invalid/sql', {method: 'POST', body: JSON.stringify({sql: statement})}));
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    };
    await sql('CREATE TABLE records(code TEXT PRIMARY KEY NOT NULL,value TEXT)');
    await sql("INSERT INTO records VALUES('b','second'),('a','first')");
    let checkpoint: LiveImportCheckpoint | undefined;
    const coordinator = new LiveMigrationCoordinator({load: async () => checkpoint, save: async value => {checkpoint = structuredClone(value);}, source: h.source, target: h.target});
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    await expect(sql('/* cannot renumber tracked rows */ VACUUM')).rejects.toThrow(/VACUUM|rowid|renumber/i);
    await sql("UPDATE records SET code='c',value='updated' WHERE code='a'");
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    expect((await coordinator.verify(MIGRATION)).status).toBe('verified');
    const copied = await h.call('target', facet => facet.testSql('SELECT code,value FROM records ORDER BY code'));
    expect(copied).toEqual([{code: 'b', value: 'second'}, {code: 'c', value: 'updated'}]);
    await h.source('track-stop', {}, {migrationId: MIGRATION});
    // The native DO runtime itself also refuses VACUUM in its implicit write
    // transaction. Once tracking stops, that native error reaches the customer.
    await expect(sql('VACUUM')).rejects.toThrow(/cannot VACUUM from within a transaction/i);
  });

  it('refuses nullable noninteger primary keys before any tracking state exists', async () => {
    const h = liveHarness();
    await h.exec({sql: 'CREATE TABLE records(code TEXT PRIMARY KEY,value TEXT)'}, {sql: "INSERT INTO records VALUES(NULL,'nullable')"});
    await expect(h.start()).rejects.toThrow(/primary key|NOT NULL|stable/i);
    expect(await h.exec({sql: "SELECT name FROM sqlite_master WHERE name GLOB '__chiridion_*'"})).toEqual([]);
  });

  it('preserves empty AUTOINCREMENT high-water marks including values larger than 2^53', async () => {
    const h = liveHarness();
    await h.exec(
      {sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT)'},
      {sql: "INSERT INTO items(id,value) VALUES(5000,'deleted')"},
      {sql: 'DELETE FROM items'},
      {sql: 'CREATE TABLE large_counter(id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT)'},
      {sql: "INSERT INTO large_counter(value) VALUES('deleted')"},
      {sql: 'DELETE FROM large_counter'},
      {sql: "UPDATE sqlite_sequence SET seq=CAST('9007199254740993' AS INTEGER) WHERE name='large_counter'"},
    );
    let checkpoint: LiveImportCheckpoint | undefined;
    const coordinator = new LiveMigrationCoordinator({load: async () => checkpoint, save: async value => {checkpoint = structuredClone(value);}, source: h.source, target: h.target});
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    expect((await coordinator.verify(MIGRATION)).status).toBe('verified');
    expect(await h.call('target', facet => facet.testSql("INSERT INTO items(value) VALUES('next') RETURNING id"))).toEqual([{id: 5001}]);
    expect(await h.call('target', facet => facet.testSql("SELECT CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name='large_counter'"))).toEqual([{seq: '9007199254740993'}]);
    expect(await h.call('target', facet => facet.testSql("INSERT INTO large_counter(value) VALUES('next') RETURNING CAST(id AS TEXT) AS id"))).toEqual([{id: '9007199254740994'}]);
  });

  it('reports that this workerd runtime denies user_version instead of inventing a copied value', async () => {
    const h = liveHarness();
    await expect(h.exec({sql: 'PRAGMA user_version=42'})).rejects.toThrow(/SQLITE_AUTH|not authorized/i);
    const status = await h.start();
    expect(status.userVersionSupported).toBe(false);
    expect(status.userVersionUnavailable).toBe('SQLITE_AUTH');
    expect(status.userVersion).toBeUndefined();
  });

  it('preserves typeless SQLite value types and ArrayBuffer versus typed-array KV values', async () => {
    const h = liveHarness();
    await h.exec(
      {sql: 'CREATE TABLE values_test(id INTEGER PRIMARY KEY,value)'},
      {sql: "INSERT INTO values_test VALUES(1,CAST(1 AS REAL)),(2,CAST(1 AS INTEGER)),(3,'1'),(4,X'0102'),(5,NULL)"},
    );
    await h.raw(new Request('https://synthetic.invalid/kv-types'));
    let checkpoint: LiveImportCheckpoint | undefined;
    const coordinator = new LiveMigrationCoordinator({load: async () => checkpoint, save: async value => {checkpoint = structuredClone(value);}, source: h.source, target: h.target});
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    expect((await coordinator.verify(MIGRATION)).status).toBe('verified');
    const sourceTypes = await h.exec({sql: 'SELECT id,typeof(value) AS kind,quote(value) AS value FROM values_test ORDER BY id'});
    expect(await h.call('target', facet => facet.testSql('SELECT id,typeof(value) AS kind,quote(value) AS value FROM values_test ORDER BY id'))).toEqual(sourceTypes);
    expect(await h.call('target', facet => facet.testKvTypes('types'))).toEqual({arrayBuffer: true, bufferBytes: [1, 2], uint8: true, viewBytes: [3, 4], nan: true, infinity: true, negativeZero: true});
  });

  it('retains actual key spelling and counts for collated WITHOUT ROWID primary keys', async () => {
    const h = liveHarness();
    await h.exec(
      {sql: 'CREATE TABLE settings(k TEXT COLLATE NOCASE PRIMARY KEY,value TEXT) WITHOUT ROWID'},
      {sql: "INSERT INTO settings VALUES('a','before')"},
    );
    let checkpoint: LiveImportCheckpoint | undefined;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint,
      save: async value => {checkpoint = structuredClone(value);},
      source: h.source,
      target: h.target,
    });
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    await h.exec({sql: "UPDATE settings SET k='A',value='after' WHERE k='a'"});
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    const page = await h.source<LiveSnapshotPage>('snapshot-page', {table: 'settings'});
    expect(page.rows[0].key).toEqual([{type: 'text', value: 'A'}]);
    const scan = await h.target('scan', {table: checkpoint!.source.tables[0]});
    expect(scan.pageDigest).toBe(page.pageDigest);
    expect((await coordinator.verify(MIGRATION)).status).toBe('verified');
  });

  it('enforces a five-second fence bound and holds new requests until unfence', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY)' });
    await h.start();
    expect((await h.control('fence', {}, { migrationId: MIGRATION, ttlMs: 5001 })).status).toBe(400);
    const before = Date.now();
    const fenced = await h.fence();
    expect(fenced.fenceUntil).toBeLessThanOrEqual(Date.now() + 5000);
    expect(fenced.fenceUntil).toBeGreaterThanOrEqual(before + 5000);
    let completed = false;
    const response = h.raw(new Request('https://synthetic.invalid/plain')).then(value => {completed = true; return value;});
    const rpc = h.call('source', facet => facet.rpc('waited'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(completed).toBe(false);
    await h.unfence();
    expect((await response).status).toBe(201);
    expect(await rpc).toMatchObject({value: 'waited'});
  });

  it('expires an abandoned fence without an operator request or alarm', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY)' });
    await h.start();
    await h.fence(20);
    await new Promise(resolve => setTimeout(resolve, 35));
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(201);
  });

  it('drains an admitted write-A await write-B operation before fencing and holds later fetches', async () => {
    const h = liveHarness(`
      import {DurableObject} from 'cloudflare:workers';
      export class Store extends DurableObject {
        fetch() {return new Response('ready');}
        async delayedWrite(delayMs) {
          const retainedPut = this.ctx.storage.kv.put.bind(this.ctx.storage.kv);
          retainedPut('write-a', true);
          await new Promise(resolve => setTimeout(resolve, delayMs));
          retainedPut('write-b', true);
        }
      }
      export default {fetch(){return new Response('default');}};
    `);
    await h.start();
    const outcome = h.call('source', facet => facet.delayedWrite(150));
    await new Promise(resolve => setTimeout(resolve, 20));
    const began = Date.now();
    await h.fence();
    expect(Date.now() - began).toBeGreaterThanOrEqual(70);
    await expect(outcome).resolves.toBeUndefined();
    const kv = await h.source<{entries: Array<{key: string}>}>('kv-page');
    expect(kv.entries.some(entry => entry.key === 'write-a')).toBe(true);
    expect(kv.entries.some(entry => entry.key === 'write-b')).toBe(true);
    let completed = false;
    const queued = h.raw(new Request('https://synthetic.invalid/plain')).then(response => {completed = true; return response;});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(completed).toBe(false);
    await h.unfence();
    expect(await (await queued).text()).toBe('ready');
  });

  it('abandons a timed-out drain without interrupting an admitted write or leaving admission closed', async () => {
    const h = liveHarness(`
      import {DurableObject} from 'cloudflare:workers';
      export class Store extends DurableObject {
        fetch() {return new Response('ready');}
        async delayedWrite(delayMs) {
          this.ctx.storage.kv.put('a', true);
          await new Promise(resolve => setTimeout(resolve, delayMs));
          this.ctx.storage.kv.put('b', true);
        }
      }
      export default {fetch() {return new Response('default');}};
    `);
    await h.start();
    const running = h.call('source', facet => facet.delayedWrite(150));
    await new Promise(resolve => setTimeout(resolve, 20));
    await expect(h.source('fence', {}, {migrationId: MIGRATION, ttlMs: 1000, drainTimeoutMs: 10})).rejects.toThrow(/drain|timeout/i);
    expect((await h.source<LiveStatus>('status')).fenceUntil).toBe(0);
    expect(await (await h.raw(new Request('https://synthetic.invalid/plain'))).text()).toBe('ready');
    await running;
    const kv = await h.source<{entries: Array<{key: string}>}>('kv-page');
    expect(kv.entries.map(entry => entry.key)).toEqual(['a', 'b']);
  });

  it('drains ctx.waitUntil writes after their fetch response has completed', async () => {
    const h = liveHarness(`
      import {DurableObject} from 'cloudflare:workers';
      export class Store extends DurableObject {
        fetch() {
          this.ctx.waitUntil((async () => {
            this.ctx.storage.kv.put('background-a', true);
            await new Promise(resolve => setTimeout(resolve, 150));
            this.ctx.storage.kv.put('background-b', true);
          })());
          return new Response('background started');
        }
      }
      export default {fetch() {return new Response('default');}};
    `);
    await h.start();
    const began = Date.now();
    expect(await (await h.raw(new Request('https://synthetic.invalid/background'))).text()).toBe('background started');
    expect(Date.now() - began).toBeLessThan(100);
    const fenceBegan = Date.now();
    await h.fence();
    expect(Date.now() - fenceBegan).toBeGreaterThanOrEqual(50);
    const copied = await h.source<{entries: Array<{key: string; value: unknown}>}>('kv-page');
    expect(copied.entries).toEqual([{key: 'background-a', value: true}, {key: 'background-b', value: true}]);
    await h.unfence();
  });

  it('releases an abandoned prepared transfer only after the authority confirms WfP ownership', async () => {
    const h = liveHarness(undefined, { authority: true });
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY)' });
    await h.start();
    await h.fence(100);
    await h.source('prepare-transfer', {}, { migrationId: MIGRATION });
    await h.setAuthority('unavailable');
    await new Promise(resolve => setTimeout(resolve, 130));
    let fetchDone = false;
    let rpcDone = false;
    const pendingWrite = h.raw(new Request('https://synthetic.invalid/kv', {method: 'POST', body: JSON.stringify({key: 'blocked-write', value: true})})).then(response => {fetchDone = true; return response;});
    const pendingRpc = h.call('source', facet => facet.rpc('wait-for-owner')).then(value => {rpcDone = true; return value;});
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(fetchDone).toBe(false);
    expect(rpcDone).toBe(false);
    expect((await h.source<{entries: unknown[]}>('kv-page')).entries).toEqual([]);
    await h.setAuthority('wfp');
    expect((await pendingWrite).status).toBe(200);
    expect(await pendingRpc).toMatchObject({value: 'wait-for-owner'});
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(201);
    expect((await h.source<LiveStatus>('status')).committed).toBe(false);
    expect((await h.source<{entries: Array<{key: string; value: unknown}>}>('kv-page')).entries).toEqual([{key: 'blocked-write', value: true}]);
    await h.exec({ sql: 'INSERT INTO items VALUES(1)' });
  });

  it('persists committed ownership across restarts and never constructs or writes the WfP customer again', async () => {
    const h = liveHarness(`
      import { DurableObject } from 'cloudflare:workers';
      export class Store extends DurableObject {
        #marker = 'private-receiver';
        constructor(ctx, env) {
          super(ctx, env);
          ctx.storage.kv.put('constructor-count', (ctx.storage.kv.get('constructor-count') || 0) + 1);
        }
        fetch() { return new Response(this.#marker, {status:201}); }
        rpc() { this.ctx.storage.kv.put('rpc-write', true); return this.#marker; }
        alarm() { this.ctx.storage.kv.put('alarm-write', true); }
        testAlarm() { return this.alarm(); }
      }
      export default {fetch() { return new Response('default'); }};
    `, { authority: true });
    expect(await (await h.raw(new Request('https://synthetic.invalid/plain'))).text()).toBe('private-receiver');
    expect(await h.call('source', facet => facet.rpc('before'))).toBe('private-receiver');
    await h.start();
    await h.fence();
    await h.source('prepare-transfer', {}, { migrationId: MIGRATION });
    await h.setAuthority('dynamic');
    await h.source('commit', {}, { migrationId: MIGRATION });
    await h.restartSource();
    const response = await h.raw(new Request('https://synthetic.invalid/plain'));
    expect(response.status).toBe(202);
    expect(response.headers.get('x-synthetic-owner')).toBe('dynamic');
    expect(await response.text()).toBe('dynamic:/plain');
    expect(await h.call('source', facet => facet.rpc('after'))).toBe('dynamic:rpc');
    expect(await h.call('source', facet => facet.testAlarm())).toBe('dynamic:testAlarm');
    expect(await h.call('source', facet => facet.invokeWrapperAlarmForTest())).toBeUndefined();
    const status = await h.source<LiveStatus>('status');
    expect(status.committed).toBe(true);
    const kv = await h.source<{entries: Array<{key: string; value: unknown}>}>('kv-page');
    expect(kv.entries.find(entry => entry.key === 'constructor-count')?.value).toBe(1);
    expect(kv.entries.some(entry => entry.key === 'alarm-write')).toBe(false);
    const authority = await h.authorityState() as {requests: Array<{path: string; body: JsonResult; headers: Array<[string, string]>}>};
    expect(authority.requests.some(request => request.path.endsWith('/live-forward'))).toBe(true);
    for (const request of authority.requests) {
      const headers = new Headers(request.headers);
      const stamp = Number(headers.get('x-chiridion-migration-ts'));
      expect(request.body).toMatchObject({dispatchScriptName: APP_ID, className: 'Store', objectId: 'name:global', migrationId: MIGRATION});
      expect(headers.get('x-chiridion-migration-sig')).toBe(await signMigrationRequest(SECRET, `${request.path}:${await sha256HexString(JSON.stringify(request.body))}`, stamp));
    }
    await h.setAuthority('unavailable');
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(503);
    await expect(h.call('source', facet => facet.rpc('unavailable'))).rejects.toThrow();
    expect((await h.control('unfence', {}, { migrationId: MIGRATION })).status).toBe(409);
    expect((await h.control('track-stop', {}, { migrationId: MIGRATION })).status).toBe(409);
  });

  it('forwards a class-field RPC after cold pending and committed restarts without reconstructing the source', async () => {
    const h = liveHarness(`
      import {DurableObject} from 'cloudflare:workers';
      export class Store extends DurableObject {
        constructor(ctx, env) {super(ctx, env); ctx.storage.kv.put('constructors',(ctx.storage.kv.get('constructors') || 0) + 1);}
        fieldRpc = (value) => {this.ctx.storage.kv.put('last-field-rpc',value); return 'source:' + value;};
        fetch() {return new Response('source');}
      }
      export default {fetch() {return new Response('default');}};
    `, {authority: true});
    expect(await h.call('source', facet => facet.fieldRpc('initial'))).toBe('source:initial');
    await h.start();
    await h.fence();
    await h.source('prepare-transfer', {}, {migrationId: MIGRATION});
    await h.restartSource();
    let completed = false;
    const waiting = h.call('source', facet => facet.fieldRpc('pending')).then(value => {completed = true; return value;});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(completed).toBe(false);
    await h.setAuthority('dynamic');
    await h.source('commit', {}, {migrationId: MIGRATION});
    expect(await waiting).toBe('dynamic:fieldRpc');
    await h.restartSource();
    expect(await h.call('source', facet => facet.fieldRpc('committed'))).toBe('dynamic:fieldRpc');
    const original = await h.source<{entries: Array<{key: string; value: unknown}>}>('kv-page');
    expect(original.entries.find(entry => entry.key === 'constructors')?.value).toBe(1);
    expect(original.entries.find(entry => entry.key === 'last-field-rpc')?.value).toBe('initial');
  });

  it('recovers a committed flip when the operator crashes before writing the local source marker', async () => {
    const h = liveHarness(undefined, { authority: true });
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY)' });
    await h.start();
    await h.fence(100);
    await h.source('prepare-transfer', {}, { migrationId: MIGRATION });
    await h.setAuthority('dynamic');
    await h.restartSource();
    await new Promise(resolve => setTimeout(resolve, 130));
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(202);
    expect((await h.source<LiveStatus>('status')).committed).toBe(true);
    expect(await h.call('source', facet => facet.testAlarm())).toBe('dynamic:testAlarm');
    expect((await h.control('track-stop', {}, { migrationId: MIGRATION })).status).toBe(409);
  });

  it('keeps another object and the customer default handler on WfP during a per-object transfer', async () => {
    const h = liveHarness(undefined, {authority: true});
    await h.exec({sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)'});
    await h.execOther({sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)'}, {sql: "INSERT INTO items VALUES(1,'other-before')"});
    await h.start();
    await h.fence();
    const heldSourceRequest = h.raw(new Request('https://synthetic.invalid/plain'));
    expect((await h.raw(new Request('https://synthetic.invalid/plain'), 'source-other')).status).toBe(201);
    await h.execOther({sql: "UPDATE items SET value='other-during-fence' WHERE id=1"});
    expect(await h.call('source-other', facet => facet.testAlarm())).toBe(1);
    await h.source('prepare-transfer', {}, {migrationId: MIGRATION});
    await h.setAuthority('dynamic');
    await h.source('commit', {}, {migrationId: MIGRATION});
    expect((await heldSourceRequest).status).toBe(202);
    await h.execOther({sql: "INSERT INTO items VALUES(2,'other-after-transfer')"});
    expect(await h.execOther({sql: 'SELECT value FROM items ORDER BY id'})).toEqual([
      {value: 'other-during-fence'}, {value: 'other-after-transfer'},
    ]);
    expect(await h.call('source-other', facet => facet.testAlarm())).toBe(2);
    expect(await h.call('source-other', facet => facet.rpc('still-wfp'))).toMatchObject({value: 'still-wfp'});
    const defaultResponse = await h.sourceWorker().getEntrypoint().fetch(new Request('https://synthetic.invalid/plain'));
    expect(await defaultResponse.json()).toMatchObject({marker: 'customer-default', path: '/plain'});
  });

  it('exports KV during live copy and verifies typed values independently at the target', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY)' });
    // User values that resemble transport tags must remain ordinary objects.
    await h.raw(new Request('https://synthetic.invalid/kv-special'));
    const status = await h.start();
    await h.target('schema', { schema: status.schema });
    expect((await h.control('kv-page')).status).toBe(200);
    await h.fence();
    const kv = await h.source<{ entries: unknown[]; pageDigest: string }>('kv-page');
    expect((await h.target('kv', { entries: kv.entries })).pageDigest).toBe(kv.pageDigest);
    expect((await h.target('counts', { tables: status.tables })).kvCount).toBe(1);
    await h.unfence();
  });

  it('copies bulk KV outside the fence and replays synchronous and legacy KV updates and deletes', async () => {
    const h = liveHarness();
    await h.exec({sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY)'});
    const put = (key: string, value: unknown, legacy = false) => h.raw(new Request(`https://synthetic.invalid/${legacy ? 'legacy-kv' : 'kv'}`, {method: 'POST', body: JSON.stringify({key, value})}));
    await put('large', 'x'.repeat(256 * 1024));
    await put('update-me', 'before');
    await put('delete-me', 'before');
    let checkpoint: LiveImportCheckpoint | undefined;
    let changed = false;
    let fenced = false;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint, save: async value => {checkpoint = structuredClone(value);}, target: h.target,
      source: async <T,>(action: string, query?: Record<string, string>, body?: JsonResult) => {
        if (fenced && action === 'kv-page') throw new Error('Bulk KV scan inside fence');
        const result = await h.source<T>(action, query, body);
        if (action === 'fence') fenced = true;
        if (action === 'unfence') fenced = false;
        if (action === 'kv-page' && !changed) {
          changed = true;
          await put('update-me', 'during-copy', true);
          await h.raw(new Request('https://synthetic.invalid/legacy-kv', {method: 'POST', body: JSON.stringify({key: 'delete-me', remove: true})}));
        }
        return result;
      },
    });
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    expect(changed).toBe(true);
    await put('final-tail', 'after-copy');
    expect((await coordinator.verify(MIGRATION)).status).toBe('verified');
    expect(await h.call('target', facet => facet.testKvGet('large'))).toBe('x'.repeat(256 * 1024));
    expect(await h.call('target', facet => facet.testKvGet('update-me'))).toBe('during-copy');
    expect(await h.call('target', facet => facet.testKvGet('delete-me'))).toBeUndefined();
    expect(await h.call('target', facet => facet.testKvGet('final-tail'))).toBe('after-copy');
  });

  it('refuses an excessive pending KV tail before fencing or committing', async () => {
    const h = liveHarness();
    const put = (key: string) => h.raw(new Request('https://synthetic.invalid/kv', {
      method: 'POST', body: JSON.stringify({key, value: 'x'.repeat(8192)}),
    }));
    await put('measured-copy');
    let checkpoint: LiveImportCheckpoint | undefined;
    let fenceCalled = false;
    let flipCalled = false;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint, save: async value => {checkpoint = structuredClone(value);},
      source: async <T,>(action: string, query?: Record<string, string>, body?: JsonResult): Promise<T> => {
        if (action === 'fence') fenceCalled = true;
        return h.source<T>(action, query, body);
      },
      target: async <T,>(action: string, body: JsonResult): Promise<T> => {
        const result = await h.target<T>(action, body);
        // Measure an actually slow destination copy, then ask whether a
        // similarly sized pending value can fit a much shorter fence.
        if (action === 'kv') await new Promise(resolve => setTimeout(resolve, 100));
        return result;
      },
    });
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    await put('pending-tail');
    await expect(coordinator.verify(MIGRATION, {
      fenceMs: 100,
      onVerified: async () => {flipCalled = true; return {committed: true};},
    })).rejects.toThrow(/KV change tail exceeds the fence budget/);
    expect(fenceCalled).toBe(false);
    expect(flipCalled).toBe(false);
    expect((await h.source<LiveStatus>('status')).fenceUntil).toBe(0);
    expect((await put('still-writable')).status).toBe(200);
  });

  it('rejects stale tracking sessions instead of silently restarting an imported shard', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY)' });
    const first = await h.start();
    expect((await h.start()).migrationId).toBe(first.migrationId);
    const response = await h.control('track-start', {}, { migrationId: 'another-session', force: true });
    expect(response.status).toBe(409);
    await h.source('track-stop', {}, { migrationId: MIGRATION });
    expect((await h.control('track-start', {}, { migrationId: 'fresh-session', force: true })).status).toBe(200);
  });

  it('retries a lost tracking-start response without discarding live source data', async () => {
    const h = liveHarness();
    await h.exec({sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)'}, {sql: "INSERT INTO items VALUES(1,'kept')"});
    let checkpoint: LiveImportCheckpoint | undefined;
    let loseResponse = true;
    let schemaWrites = 0;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint, save: async value => {checkpoint = structuredClone(value);},
      source: async <T,>(action: string, query?: Record<string, string>, body?: JsonResult) => {
        const response = await h.source<T>(action, query, body);
        if (action === 'track-start' && loseResponse) {loseResponse = false; throw new Error('Synthetic lost start response');}
        return response;
      },
      target: async <T,>(action: string, body: JsonResult) => {
        if (action === 'schema') schemaWrites++;
        return h.target<T>(action, body);
      },
    });
    await expect(coordinator.start(MIGRATION, true)).rejects.toThrow('Synthetic lost start response');
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    expect(schemaWrites).toBe(1);
    expect(await h.call('target', facet => facet.testSql('SELECT * FROM items'))).toEqual([{id: 1, value: 'kept'}]);
  });

  it('retries lost completed responses without recopying or recommitting the same generation', async () => {
    const h = liveHarness(undefined, {authority: true});
    await h.exec({sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)'}, {sql: "INSERT INTO items VALUES(1,'kept')"});
    let checkpoint: LiveImportCheckpoint | undefined;
    let schemaWrites = 0;
    let commits = 0;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint, save: async value => {checkpoint = structuredClone(value);}, source: h.source,
      target: async <T,>(action: string, body: JsonResult) => {if (action === 'schema') schemaWrites++; return h.target<T>(action, body);},
    });
    await coordinator.start(MIGRATION, true);
    await coordinator.step(MIGRATION);
    const copied = checkpoint!.rowsCopied;
    expect((await coordinator.start(MIGRATION, true)).rowsCopied).toBe(copied);
    await coordinator.verify(MIGRATION, {onVerified: async () => {
      commits++;
      await h.source('prepare-transfer', {}, {migrationId: MIGRATION});
      await h.setAuthority('dynamic');
      await h.source('commit', {}, {migrationId: MIGRATION});
      return {committed: true};
    }}); // The client deliberately discards this completed response.
    expect((await coordinator.start(MIGRATION, true)).status).toBe('committed');
    expect((await coordinator.step(MIGRATION)).status).toBe('committed');
    expect((await coordinator.verify(MIGRATION)).status).toBe('committed');
    expect(schemaWrites).toBe(1);
    expect(commits).toBe(1);
    expect(await h.call('target', facet => facet.testSql('SELECT * FROM items'))).toEqual([{id: 1, value: 'kept'}]);
  });

  it('catches REPLACE deletion when recursive triggers are off', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT)' },
      { sql: 'CREATE UNIQUE INDEX item_value_unique ON items(value COLLATE NOCASE)' },
      { sql: "INSERT INTO items VALUES (1,'CONFLICT'),(2,'keep')" });
    const status = await h.start();
    await h.target('schema', { schema: status.schema });
    const page = await h.source<LiveSnapshotPage>('snapshot-page', { table: 'items' });
    await h.target('rows', { table: status.tables[0], rows: page.rows });
    await h.exec({ sql: 'PRAGMA recursive_triggers=OFF' }, { sql: "INSERT OR REPLACE INTO items VALUES(3,'conflict')" });
    const changes = await h.source<LiveChangesPage>('changes');
    expect(changes.changes.some(c => c.row === null && c.key[0].value === '1')).toBe(true);
    expect((await h.target('changes', { tables: status.tables, changes: changes.changes })).pageDigest).toBe(changes.pageDigest);
    expect((await h.target('counts', { tables: status.tables })).tableCounts).toEqual({ items: 2 });
  });

  it('rejects a modified signed body and leaves the source writable', async () => {
    const h = liveHarness();
    const url = new URL(`${PREFIX}track-start`, 'https://synthetic.invalid');
    url.searchParams.set('dispatchScriptName', APP_ID);
    const stamp = Date.now();
    const signature = await signMigrationRequest(SECRET, `${url.pathname}${url.search}:${await sha256HexString(JSON.stringify({migrationId: 'signed', force: true}))}`, stamp);
    const response = await h.raw(new Request(url, {
      method: 'POST', headers: { 'x-chiridion-migration-ts': String(stamp), 'x-chiridion-migration-sig': signature },
      body: JSON.stringify({ migrationId: 'changed', force: true }),
    }));
    expect(response.status).toBe(403);
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(201);
  });

  it('does not accept another app target even with a valid shared-key signature', async () => {
    const h = liveHarness();
    expect((await h.control('status', { dispatchScriptName: 'another-app--test' })).status).toBe(403);
  });

  it('unfences and never commits after a final-drain digest mismatch', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)' }, { sql: "INSERT INTO items VALUES(1,'before')" });
    let checkpoint: LiveImportCheckpoint | undefined;
    let tamper = false;
    let flipCalled = false;
    const calls: string[] = [];
    const source = async <T,>(action: string, query?: Record<string, string>, body?: JsonResult): Promise<T> => {
      calls.push(action);
      return h.source<T>(action, query, body);
    };
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint,
      save: async value => { checkpoint = structuredClone(value); },
      source,
      target: async <T,>(action: string, body: JsonResult): Promise<T> => {
        const value = await h.target<JsonResult>(action, body);
        return (tamper && action === 'changes' ? { ...value, pageDigest: 'deliberately-corrupt' } : value) as T;
      },
    });
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION, { pageSize: 1 })).status).toBe('caught_up');
    await h.exec({ sql: "UPDATE items SET value='after' WHERE id=1" });
    tamper = true;
    await expect(coordinator.verify(MIGRATION, {onVerified: async () => { flipCalled = true; return {committed: true}; }})).rejects.toThrow(/digest mismatch/);
    expect((await coordinator.status(MIGRATION)).status).toBe('failed');
    expect(calls.at(-1)).toBe('unfence');
    expect(calls).not.toContain('commit');
    expect(flipCalled).toBe(false);
    expect((await h.source<LiveStatus>('status')).committed).toBe(false);
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(201);
  });

  it('detects same-count destination corruption after successful page receipts', async () => {
    const h = liveHarness();
    await h.exec({ sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)' }, { sql: "INSERT INTO items VALUES(1,'source-truth')" });
    let checkpoint: LiveImportCheckpoint | undefined;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint,
      save: async value => { checkpoint = structuredClone(value); },
      source: h.source,
      target: h.target,
    });
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    const table = checkpoint!.source.tables[0];
    const page = await h.source<LiveSnapshotPage>('snapshot-page', { table: table.name });
    const changed = structuredClone(page.rows);
    changed[0].values[1] = 'corrupted-after-receipt';
    await h.target('rows', { table, rows: changed });
    await expect(coordinator.verify(MIGRATION)).rejects.toThrow(/digest|parity|mismatch/i);
    expect((await h.source<LiveStatus>('status')).fenceUntil).toBe(0);
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(201);
  });

  it('verifies touched pages before fencing and checks only the final changed rows while fenced', async () => {
    const h = liveHarness();
    await h.exec(
      { sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)' },
      { sql: "INSERT INTO items VALUES(1,'a'),(2,'b'),(3,'c'),(4,'d'),(5,'e'),(6,'f')" },
      { sql: 'CREATE TABLE settings(scope TEXT,k BLOB,value TEXT,PRIMARY KEY(scope,k)) WITHOUT ROWID' },
      { sql: "INSERT INTO settings VALUES('a',X'00FF','original')" },
    );
    let checkpoint: LiveImportCheckpoint | undefined;
    let inFence = false;
    let copiedFirstPage = false;
    let pageVerifications = 0;
    let fencedChangeReads = 0;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint,
      save: async value => { checkpoint = structuredClone(value); },
      source: async <T,>(action: string, query?: Record<string, string>, body?: JsonResult): Promise<T> => {
        if (inFence && (action === 'snapshot-page' || action === 'verify-pages')) {
          throw new Error('A page scan must never run under the final fence');
        }
        if (action === 'verify-pages') pageVerifications++;
        if (inFence && action === 'changes') fencedChangeReads++;
        const response = await h.source<T>(action, query, body);
        if (action === 'fence') inFence = true;
        if (action === 'unfence') inFence = false;
        if (!copiedFirstPage && action === 'snapshot-page' && query?.table === 'items') {
          copiedFirstPage = true;
          // These writes occur after the source page was read and before it is
          // imported, including a new key behind the already-copied cursor.
          await h.exec(
            { sql: "UPDATE items SET value='updated-during-copy' WHERE id=1" },
            { sql: 'DELETE FROM items WHERE id=2' },
            { sql: "INSERT INTO items VALUES(0,'inserted-behind-cursor')" },
            { sql: "UPDATE items SET value='ahead-of-cursor' WHERE id=5" },
            { sql: "UPDATE settings SET scope='z',value='changed-key' WHERE scope='a'" },
          );
        }
        return response;
      },
      target: async <T,>(action: string, body: JsonResult): Promise<T> => {
        if (inFence && (action === 'scan' || action === 'verify-pages')) {
          throw new Error('Destination page scan must never run under the final fence');
        }
        return h.target<T>(action, body);
      },
    });
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION, {pageSize: 2})).status).toBe('caught_up');
    expect(pageVerifications).toBeGreaterThan(0);
    const verifiedSeq = checkpoint!.afterSeq;
    // Only this small tail needs verification under the fence.
    await h.exec(
      { sql: "UPDATE items SET value='final-tail' WHERE id=3" },
      { sql: 'DELETE FROM items WHERE id=4' },
      { sql: "INSERT INTO items VALUES(9,'final-insert')" },
    );
    const result = await coordinator.verify(MIGRATION);
    expect(result.status).toBe('verified');
    expect(result.afterSeq).toBeGreaterThan(verifiedSeq);
    expect(fencedChangeReads).toBeGreaterThan(0);
    expect(result.verificationRowsScanned).toBeLessThanOrEqual(10);
    expect((await h.target('counts', {tables: checkpoint!.source.tables})).tableCounts).toEqual({items: 6, settings: 1});
    expect((await h.source<LiveStatus>('status')).fenceUntil).toBe(0);
  });

  it('hands ownership over only after verification and keeps a committed source fenced', async () => {
    const h = liveHarness(undefined, {authority: true});
    await h.exec({sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY,value TEXT)'}, {sql: "INSERT INTO items VALUES(1,'source')"});
    let checkpoint: LiveImportCheckpoint | undefined;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint,
      save: async value => { checkpoint = structuredClone(value); },
      source: h.source,
      target: h.target,
    });
    await coordinator.start(MIGRATION, true);
    expect((await coordinator.step(MIGRATION)).status).toBe('caught_up');
    const result = await coordinator.verify(MIGRATION, {onVerified: async (_verified, deadline) => {
      const status = await h.source<LiveStatus>('status');
      expect(status.fenceUntil).toBeGreaterThan(Date.now());
      expect(deadline).toBeGreaterThan(Date.now());
      expect(status.committed).toBe(false);
      await h.source('prepare-transfer', {}, {migrationId: MIGRATION});
      await h.setAuthority('dynamic');
      await h.source('commit', {}, {migrationId: MIGRATION});
      return {committed: true};
    }});
    expect(result.status).toBe('committed');
    expect((await h.source<LiveStatus>('status')).committed).toBe(true);
    expect((await h.raw(new Request('https://synthetic.invalid/plain'))).status).toBe(202);
  });

  it('drains a real native alarm and preserves its self-rescheduling chain across ownership transfer', async () => {
    const native = (env as unknown as {LIVE_MIGRATION_NATIVE_ALARMS: Fetcher}).LIVE_MIGRATION_NATIVE_ALARMS;
    const authority = (env as unknown as {LIVE_MIGRATION_TEST_AUTHORITY: Fetcher}).LIVE_MIGRATION_TEST_AUTHORITY;
    const object = `native-alarm-${crypto.randomUUID()}`;
    const migrationId = `native-${crypto.randomUUID()}`;
    const source = async <T,>(action: string, query: Record<string, string> = {}, body?: JsonResult): Promise<T> => {
      const url = new URL(`${PREFIX}${action}`, 'https://native-alarm.invalid');
      Object.entries({dispatchScriptName: NATIVE_ALARM_APP, className: 'Store', objectId: `name:${object}`, object, ...query}).forEach(([key, value]) => url.searchParams.set(key, value));
      if (!body) url.searchParams.set('migrationId', migrationId);
      const text = body ? JSON.stringify(body) : '';
      const stamp = Date.now();
      const response = await native.fetch(new Request(url, {
        method: body ? 'POST' : 'GET', body: body ? text : undefined,
        headers: {'Content-Type': 'application/json', 'x-chiridion-migration-ts': String(stamp), 'x-chiridion-migration-sig': await signMigrationRequest(NATIVE_ALARM_SECRET, `${url.pathname}${url.search}:${await sha256HexString(text)}`, stamp)},
      }));
      const value = await response.json();
      if (!response.ok) throw new Error(`Native source ${action}: ${JSON.stringify(value)}`);
      return value as T;
    };
    const target = async <T,>(action: string, body: JsonResult): Promise<T> => {
      const response = await native.fetch(new Request(`https://native-alarm.invalid/target/__live_import/${action}?object=${object}`, {method: 'POST', body: JSON.stringify(body)}));
      const value = await response.json();
      if (!response.ok) throw new Error(`Native target ${action}: ${JSON.stringify(value)}`);
      return value as T;
    };
    type AlarmState = {count: number; running: boolean; alarmMs: number | null; events: Array<{seq: number; owner: string}>};
    const state = async (side: 'source' | 'target') => {
      const response = await native.fetch(`https://native-alarm.invalid/${side === 'target' ? 'target/' : ''}state?object=${object}`);
      return response.json() as Promise<AlarmState>;
    };
    await authority.fetch(`https://synthetic-authority.invalid/set?harness=${NATIVE_ALARM_AUTHORITY_SCOPE}`, {method: 'POST', body: JSON.stringify({ownership: 'wfp'})});
    // Construct the source before the importer asks for its schema.
    expect((await state('source')).count).toBe(0);
    let checkpoint: LiveImportCheckpoint | undefined;
    const coordinator = new LiveMigrationCoordinator({load: async () => checkpoint, save: async value => {checkpoint = structuredClone(value);}, source, target});
    await coordinator.start(migrationId, true);
    expect((await coordinator.step(migrationId)).status).toBe('caught_up');
    await native.fetch(`https://native-alarm.invalid/arm?object=${object}`, {method: 'POST', body: JSON.stringify({delayMs: 10, limit: 4, failAt: 2})});
    const startDeadline = Date.now() + 2500;
    let executing = await state('source');
    while ((!executing.running || executing.count !== 1) && Date.now() < startDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
      executing = await state('source');
    }
    expect(executing.running && executing.count === 1, 'The native runtime must have delivered the second alarm').toBe(true);
    const fenceStarted = Date.now();
    let scheduledAtTransfer: number | null = null;
    const verified = await coordinator.verify(migrationId, {onVerified: async (ready, deadline) => {
      scheduledAtTransfer = ready.source.alarmMs;
      expect(scheduledAtTransfer).not.toBeNull();
      expect(scheduledAtTransfer!).toBeLessThanOrEqual(Date.now());
      expect(deadline).toBeGreaterThan(Date.now());
      await source('prepare-transfer', {}, {migrationId});
      await authority.fetch(`https://synthetic-authority.invalid/set?harness=${NATIVE_ALARM_AUTHORITY_SCOPE}`, {method: 'POST', body: JSON.stringify({ownership: 'dynamic'})});
      await source('commit', {}, {migrationId});
      const activated = await native.fetch(`https://native-alarm.invalid/target/activate?object=${object}`, {method: 'POST', body: JSON.stringify({alarmMs: scheduledAtTransfer})});
      expect(activated.ok).toBe(true);
      return {committed: true};
    }});
    expect(verified.status).toBe('committed');
    expect(Date.now() - fenceStarted).toBeGreaterThanOrEqual(50);
    const chainDeadline = Date.now() + 3000;
    let destination = await state('target');
    while (destination.count < 4 && Date.now() < chainDeadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
      destination = await state('target');
    }
    expect(destination.count).toBe(4);
    expect(destination.events.map(event => event.owner)).toEqual(['wfp', 'dynamic', 'dynamic', 'dynamic']);
    expect(destination.alarmMs).toBeNull();
    const original = await source<LiveSnapshotPage>('snapshot-page', {table: 'events'});
    expect(original.rows).toHaveLength(1);
    const originalKv = await source<{entries: Array<{key: string; value: unknown}>}>('kv-page');
    expect(originalKv.entries.find(entry => entry.key === 'count')?.value).toBe(1);
  });

  it('collects every benchmark batch result for an independent insert/delete count oracle', async () => {
    const h = liveHarness();
    await h.exec({sql: 'CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT, payload BLOB)'});
    const results = await h.execBatch(
      {sql: "INSERT INTO items VALUES(1,'first',NULL) RETURNING 'insert' AS op"},
      {sql: "INSERT INTO items VALUES(2,'second',NULL) RETURNING 'insert' AS op"},
      {sql: "DELETE FROM items WHERE id=1 RETURNING 'delete' AS op"},
      {sql: "DELETE FROM items WHERE id=999 RETURNING 'delete' AS op"},
      {sql: "UPDATE items SET value='updated' WHERE id=2 RETURNING 'update' AS op"},
    );
    expect(results).toEqual([{op:'insert'},{op:'insert'},{op:'delete'},{op:'update'}]);
    expect(await h.exec({sql: 'SELECT id,value FROM items'})).toEqual([{id:2,value:'updated'}]);
  });

  // Run separately from correctness checks: LIVE_MIGRATION_BENCHMARK=1 bun run
  // test:workers -- dispatcher-live-migration -t 'synthetic throughput'.
  it.runIf(benchmarkEnv.LIVE_MIGRATION_BENCHMARK === '1')('writes a local benchmark reporter smoke artifact', async () => {
    const reporter = benchmarkEnv.LIVE_MIGRATION_BENCHMARK_REPORTER;
    expect(reporter, 'The local benchmark reporter binding is required').toBeDefined();
    const response = await reporter!.fetch('https://local-benchmark.invalid/smoke', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ smoke: true }),
    });
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ ok: true, file: '/tmp/zdm-benchmark-reporter-smoke.json' });
  });

  it.runIf(benchmarkEnv.LIVE_MIGRATION_BENCHMARK === '1')('reports synthetic throughput for 500k rows', async () => {
    // Prove the local output path works before allocating or seeding the dataset.
    const reporter = benchmarkEnv.LIVE_MIGRATION_BENCHMARK_REPORTER;
    expect(reporter, 'The local benchmark reporter binding is required').toBeDefined();
    const smokeResponse = await reporter!.fetch('https://local-benchmark.invalid/smoke', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ smoke: true }),
    });
    expect(smokeResponse.ok).toBe(true);
    expect(await smokeResponse.json()).toEqual({ ok: true, file: '/tmp/zdm-benchmark-reporter-smoke.json' });
    const h = liveHarness(undefined, {authority: true});
    const count = Number(benchmarkEnv.LIVE_MIGRATION_BENCHMARK_ROWS ?? '500000');
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(500_000);
    const seeded = await h.raw(new Request('https://synthetic.invalid/seed', {
      method: 'POST', body: JSON.stringify({ count, width: 256 }),
    }));
    expect(seeded.status).toBe(200);
    const seed = await seeded.json();
    let checkpoint: LiveImportCheckpoint | undefined;
    let writesDuringCopy = 0;
    let insertedDuringCopy = 0;
    let updatedDuringCopy = 0;
    let deletedDuringCopy = 0;
    let kvWritesDuringCopy = 0;
    let snapshotPages = 0;
    let receiptPageReads = 0;
    let inFence = false;
    let fencedPageReads = 0;
    let fencedChangeReads = 0;
    let fencedBulkKvReads = 0;
    let stopWrites = false;
    let writerStartedAt = 0;
    let writerStoppedAt = 0;
    let writerError: string | undefined;
    let writer: Promise<void> | undefined;
    let maxWriteBatch = 0;
    let copiedMs = 0;
    let bulkFinishedAt: number | undefined;
    let verificationElapsedMs = 0;
    let ownershipMs = 0;
    let verificationError: string | undefined;
    const progressSamples: Array<{elapsedMs: number; status: string; rowsCopied: number; backlog: number}> = [];
    const finalTailWrites = 50;
    let finalTailNetRows = 0;
    const coordinator = new LiveMigrationCoordinator({
      load: async () => checkpoint,
      save: async value => { checkpoint = structuredClone(value); },
      source: async <T,>(action: string, query?: Record<string, string>, body?: JsonResult): Promise<T> => {
        if (inFence && (action === 'snapshot-page' || action === 'verify-pages')) fencedPageReads++;
        if (inFence && action === 'changes') fencedChangeReads++;
        if (inFence && action === 'kv-page') fencedBulkKvReads++;
        if (action === 'verify-pages') receiptPageReads++;
        if (action === 'fence') {stopWrites = true; writerStoppedAt = Date.now();}
        const response = await h.source<T>(action, query, body);
        if (action === 'fence') inFence = true;
        if (action === 'unfence') inFence = false;
        if (action === 'snapshot-page') {
          const page = response as LiveSnapshotPage;
          if (page.rows.length) snapshotPages++;
          if (page.done && query?.table === checkpoint?.source.tables.at(-1)?.name) bulkFinishedAt ??= Date.now();
        }
        return response;
      },
      target: async <T,>(action: string, body: JsonResult): Promise<T> => {
        if (inFence && (action === 'scan' || action === 'verify-pages')) fencedPageReads++;
        return h.target<T>(action, body);
      },
    });
    const began = Date.now();
    const ownership = ownershipBucket();
    try {
      await coordinator.start(MIGRATION, true);
      writerStartedAt = Date.now();
      writer = (async () => {
        let number = 0;
        while (!stopWrites) {
          const due = writerStartedAt + (number + 1) * 50;
          await new Promise(resolve => setTimeout(resolve, Math.max(0, due - Date.now())));
          if (stopWrites) break;
          // One request per row was transport-bound to ~3 writes/s. Catch up
          // the wall-clock schedule in one transaction without dropping ticks.
          const previous = number;
          const through = Math.max(number + 1, Math.floor((Date.now() - writerStartedAt) / 50));
          const batch: SqlStatement[] = [];
          while (number < through) {
            number++;
            const id = 1 + (number * 7919) % Math.min(count, count - 20);
            if (number % 4 === 1 || number % 4 === 2) batch.push({sql: "INSERT INTO items(id,value,payload) VALUES(?,?,zeroblob(256)) RETURNING 'insert' AS op", params: [count + number, `concurrent-insert-${number}`]});
            else if (number % 4 === 3) batch.push({sql: "UPDATE items SET value=? WHERE id=? RETURNING 'update' AS op", params: [`concurrent-update-${number}`, id]});
            else batch.push({sql: "DELETE FROM items WHERE id=? RETURNING 'delete' AS op", params: [id]});
          }
          const rows = await h.execBatch(...batch);
          insertedDuringCopy += rows.filter(row => row.op === 'insert').length;
          updatedDuringCopy += rows.filter(row => row.op === 'update').length;
          deletedDuringCopy += rows.filter(row => row.op === 'delete').length;
          writesDuringCopy += batch.length;
          maxWriteBatch = Math.max(maxWriteBatch, batch.length);
          for (let tick = Math.floor(previous / 10) + 1; tick <= Math.floor(number / 10); tick++) {
            await h.raw(new Request('https://synthetic.invalid/legacy-kv', {method: 'POST', body: JSON.stringify({key: 'live-counter', value: tick * 10})}));
            kvWritesDuringCopy++;
          }
        }
      })().catch(error => {writerError = error instanceof Error ? error.message : String(error); stopWrites = true;});
      const copyDeadline = began + 180_000;
      let result;
      do {
        result = await coordinator.step(MIGRATION, {budgetMs: 20_000, pageSize: 10_000});
        progressSamples.push({elapsedMs: Date.now() - began, status: result.status, rowsCopied: result.rowsCopied, backlog: result.backlog});
        if (checkpoint!.tableIndex === checkpoint!.source.tables.length) bulkFinishedAt ??= Date.now();
        if (Date.now() > copyDeadline) throw new Error('Did not converge at 20 SQL writes/sec within 180 seconds');
      } while (result.status !== 'caught_up');
      copiedMs = Date.now() - began;
      const tail: SqlStatement[] = [];
      for (let n = 1; n <= 30; n++) tail.push({sql: 'UPDATE items SET value=? WHERE id=?', params: [`final-tail-${n}`, n]});
      for (let n = 0; n < 10; n++) tail.push({sql: "DELETE FROM items WHERE id=? RETURNING 'delete' AS op", params: [count - n]});
      for (let n = 1; n <= 10; n++) tail.push({sql: 'INSERT INTO items(id,value,payload) VALUES(?,?,zeroblob(256))', params: [count + 1_000_000 + n, `final-insert-${n}`]});
      const tailResults = await h.execBatch(...tail);
      finalTailNetRows = 10 - tailResults.filter(row => row.op === 'delete').length;
      const verificationStarted = Date.now();
      const verified = await coordinator.verify(MIGRATION, {onVerified: async (ready, deadline) => {
          const started = Date.now();
          const identity = {className: 'Store', objectId: 'name:global'};
          await prepareLiveOwnership(ownership.bucket, APP_ID, {
            runtime_mode: 'wfp', bundle_r2_key: 'synthetic-benchmark.json', org_id: 'synthetic', is_public: true,
          }, {...identity, migrationId: MIGRATION, hexId: ready.source.hexId ?? '1'.repeat(64), expiresAt: deadline});
          await h.source('prepare-transfer', {}, {migrationId: MIGRATION});
          expect((await commitLiveOwnership(ownership.bucket, APP_ID, identity, MIGRATION)).ownership).toBe('dynamic');
          await h.setAuthority('dynamic');
          await h.source('commit', {}, {migrationId: MIGRATION});
          ownershipMs = Date.now() - started;
          return {committed: true};
        }});
      verificationElapsedMs = Date.now() - verificationStarted;
      expect(verified.status).toBe('committed');
    } catch (error) {
      verificationError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!stopWrites) {stopWrites = true; writerStoppedAt = Date.now();}
      await writer;
    }
    const finalProgress = await coordinator.status(MIGRATION);
    const sourceOwnership = await h.source<LiveStatus>('status', {counts: '1'});
    const metrics = {
      rows: count, payloadBytesPerRow: 256, seed, copiedMs,
      rowsPerSecond: Math.round(finalProgress.rowsCopied * 1000 / copiedMs),
      targetSqlWritesPerSecond: 20, workload: '10 append inserts/s + 5 random updates/s + 5 random deletes/s, plus 2 KV writes/s',
      snapshotPages, receiptPageReads, writesDuringCopy, insertedDuringCopy, updatedDuringCopy, deletedDuringCopy, kvWritesDuringCopy, finalTailWrites,
      expectedFinalRows: count + insertedDuringCopy - deletedDuringCopy + finalTailNetRows,
      finalRows: sourceOwnership.tableCounts?.items,
      copyWritesPerSecond: writesDuringCopy * 1000 / Math.max(1, writerStoppedAt - writerStartedAt), writerError,
      maxWriteBatch,
      bulkSnapshotMs: bulkFinishedAt ? bulkFinishedAt - began : null,
      catchupMs: bulkFinishedAt ? copiedMs - (bulkFinishedAt - began) : null,
      progressSamples, converged: finalProgress.status === 'committed', rowsCopied: finalProgress.rowsCopied,
      fenceMs: finalProgress.fenceDurationMs, drainDurationMs: finalProgress.drainDurationMs, verificationElapsedMs, ownershipMs,
      verificationRowsScanned: finalProgress.verificationRowsScanned,
      verificationScanMs: finalProgress.verificationScanMs,
      fencedPageReads, fencedChangeReads, fencedBulkKvReads,
      kvBytes: finalProgress.kvBytes, verificationError,
      scope: 'local workerd SQL + typed JSON + SHA256 + receipts + concurrent writes + final-tail verification + synthetic R2 CAS and ownership acknowledgement; excludes WAN and real R2 latency',
    };
    const response = await reporter!.fetch('https://local-benchmark.invalid/metrics', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metrics),
    });
    expect(response.ok).toBe(true);
    console.log('LIVE_MIGRATION_SYNTHETIC_BENCHMARK', JSON.stringify(metrics));
    expect(verificationError).toBeUndefined();
    expect(writerError).toBeUndefined();
    expect(metrics.copyWritesPerSecond).toBeGreaterThanOrEqual(19);
    expect(finalProgress.rowsCopied).toBeGreaterThan(0);
    expect(sourceOwnership.committed).toBe(true);
    expect(sourceOwnership.tableCounts?.items).toBe(count + insertedDuringCopy - deletedDuringCopy + finalTailNetRows);
    expect(fencedPageReads).toBe(0);
    expect(fencedBulkKvReads).toBe(0);
    expect(finalProgress.fenceDurationMs).toBeLessThan(2000);
  }, 300_000);
});
