import { afterEach, describe, expect, it, vi } from 'vitest';
import DispatcherEntrypoint, {
  SelfhostAppRunner,
  SelfhostDoRouter,
  dynamicWorkerWrapperSource,
  type SelfhostDoRouterProps,
} from '../src/index';
import { HEX_ROUTE_KEY } from '../src/dynamic/hex-routing';
import {
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
} from '../src/dynamic/migration-protocol';
import { OutboundGate, type OutboundGateProps } from '../src/dynamic/outbound-gate';
import { DynamicAIVirtualBinding } from '../src/dynamic/service-proxies';
import { generateDynamicWorkerWrapperSource } from '../src/dynamic/wrapper-generator';
import {
  TenantObjectSupervisorDO,
  type SupervisorIdentity,
} from '../src/dynamic/supervisor-do';
import {
  selfhostWorkerKey,
  type SelfhostWorkerRecord,
} from '../../main/src/selfhost-worker-registry';
import { toBrokeredFailure } from '../../main/src/rpc-result';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

function makeMemoryStorage() {
  const store = new Map<string, unknown>();
  let alarmAt: number | null = null;
  return {
    store,
    getAlarmValue: () => alarmAt,
    storage: {
      kv: {
        get: <T,>(key: string) => store.get(key) as T | undefined,
        put: <T,>(key: string, value: T) => { store.set(key, value); },
        delete: (key: string) => store.delete(key),
      },
      get: async <T,>(key: string) => store.get(key) as T | undefined,
      put: async <T,>(key: string, value: T) => { store.set(key, value); },
      delete: async (key: string) => store.delete(key),
      getAlarm: async () => alarmAt,
      setAlarm: async (time: number) => { alarmAt = time; },
      deleteAlarm: async () => { alarmAt = null; },
    },
  };
}

function makeSupervisor(storage: unknown, env: Record<string, unknown>): TenantObjectSupervisorDO {
  return Object.create(TenantObjectSupervisorDO.prototype, {
    ctx: { value: { storage, waitUntil: vi.fn() } },
    env: { value: env },
    identityCache: { value: null, writable: true },
    quotaCache: { value: null, writable: true },
    conflictEpoch: { value: 0, writable: true },
    conflictResolving: { value: false, writable: true },
  }) as TenantObjectSupervisorDO;
}

function makeSelfhostRecord(overrides: Partial<SelfhostWorkerRecord> = {}): SelfhostWorkerRecord {
  return {
    schemaVersion: 1,
    appId: 'app-one--org1',
    scriptName: 'app-one',
    dispatchScriptName: 'app-one--org1',
    orgId: 'org-1',
    orgSlug: 'org1',
    workspaceId: 'ws-1',
    version: 'v1',
    createdAt: '2026-11-29T00:00:00Z',
    compatibilityDate: '2026-06-09',
    compatibilityFlags: ['nodejs_compat'],
    mainModule: 'index.js',
    modules: {
      'index.js': {
        name: 'index.js',
        type: 'js',
        content: 'export default { fetch() { return new Response("ok"); } };',
      },
    },
    bindings: [
      { type: 'durable_object_namespace', name: 'COUNTER', class_name: 'Counter' },
    ],
    ...overrides,
  };
}

describe('Bug 1: supervisor conflict resolution rejects empty and colliding bare candidates', () => {
  it('resolveLegacyConflictName skips bare candidates for empty, hex, name:, and unique: names', async () => {
    const cases = [
      { name: 'name:', expectedIds: ['name:'] },
      { name: `name:${HEX_B}`, expectedIds: [`name:${HEX_B}`] },
      { name: 'name:name:other', expectedIds: ['name:name:other'] },
      { name: 'name:unique:123', expectedIds: ['name:unique:123'] },
      { name: 'name:room', expectedIds: ['name:room', 'room'] },
    ];

    for (const { name, expectedIds } of cases) {
      const queried: string[] = [];
      const mem = makeMemoryStorage();
      const supervisor = makeSupervisor(mem.storage, {
        TENANT_DO_SUPERVISOR: {
          idFromName: (key: string) => key,
          get: () => ({
            readLegacyConflictMetadata: async (target: SupervisorIdentity) => {
              queried.push(target.objectId);
              return { objectId: target.objectId, hasMainFacet: false, alarmAt: null, legacyHexId: HEX_A };
            },
            [Symbol.dispose]: () => {},
          }),
        },
        DISPATCHER: {
          get: () => ({
            fetch: async () => Response.json({ hexId: HEX_A }),
          }),
        },
        MIGRATION_HMAC_SECRET: 'test-hmac',
      });

      vi.spyOn(supervisor, 'readLegacyConflictMetadata').mockImplementation(async (target) => {
        queried.push(target.objectId);
        return {
          objectId: target.objectId,
          supervisorKey: target.supervisorKey,
          status: 'none',
          hasMainFacet: false,
          tableCounts: {},
          kvCount: 0,
          alarmAt: null,
          legacyHexId: HEX_A,
        } as Awaited<ReturnType<TenantObjectSupervisorDO['readLegacyConflictMetadata']>>;
      });

      const identity: SupervisorIdentity = {
        supervisorKey: `app--org:Store:${name}`,
        dispatchScriptName: 'app--org',
        className: 'Store',
        objectId: name,
      };
      const result = await supervisor.resolveLegacyConflictName(identity, name);
      expect(result.hexId).toBe(HEX_A);
      expect(queried).toEqual(expectedIds);
    }
  });

  it('inspectLegacyConflict omits empty and colliding bare candidates', async () => {
    const queried: string[] = [];
    const mem = makeMemoryStorage();
    const supervisor = makeSupervisor(mem.storage, {
      TENANT_DO_SUPERVISOR: {
        idFromName: (key: string) => key,
        get: () => ({
          readLegacyConflictMetadata: async (target: SupervisorIdentity) => {
            queried.push(target.objectId);
            return { objectId: target.objectId, hasMainFacet: false, alarmAt: null };
          },
          [Symbol.dispose]: () => {},
        }),
      },
    });
    vi.spyOn(supervisor, 'readLegacyConflictMetadata').mockImplementation(async (target) => {
      queried.push(target.objectId);
      return {
        objectId: target.objectId,
        supervisorKey: target.supervisorKey,
        status: 'none',
        hasMainFacet: false,
        tableCounts: {},
        kvCount: 0,
        alarmAt: null,
      } as Awaited<ReturnType<TenantObjectSupervisorDO['readLegacyConflictMetadata']>>;
    });

    const hexIdentity: SupervisorIdentity = {
      supervisorKey: `app--org:Store:${HEX_A}`,
      dispatchScriptName: 'app--org',
      className: 'Store',
      objectId: HEX_A,
    };

    for (const trickyName of ['name:', `name:${HEX_B}`, 'name:name:other', 'name:unique:xyz']) {
      queried.length = 0;
      await supervisor.inspectLegacyConflict(hexIdentity, trickyName);
      expect(queried.sort()).toEqual([HEX_A, trickyName].sort());
    }
  });
});

describe('Bug 2: cold supervisor alarm ownership check loads identity before checking destination', () => {
  it('allows setFacetAlarm and deleteFacetAlarm on a cold named owner', async () => {
    const mem = makeMemoryStorage();
    const identity: SupervisorIdentity = {
      supervisorKey: 'app--org:Store:name:room',
      dispatchScriptName: 'app--org',
      className: 'Store',
      objectId: 'name:room',
    };
    mem.store.set('__chiridion_meta:identity', identity);
    mem.store.set('__chiridion_meta:legacy_route', { hexId: HEX_A, objectId: 'name:room' });

    const peerReadLegacyRoute = vi.fn(async () => ({ objectId: 'name:room', claimedName: 'name:room' }));
    const supervisor = makeSupervisor(mem.storage, {
      TENANT_DO_SUPERVISOR: {
        idFromName: (key: string) => key,
        get: () => ({
          readLegacyRoute: peerReadLegacyRoute,
          [Symbol.dispose]: () => {},
        }),
      },
    });

    const targetTime = Date.now() + 60_000;
    await supervisor.setFacetAlarm(targetTime);
    expect(mem.getAlarmValue()).toBeGreaterThanOrEqual(targetTime);
    expect(peerReadLegacyRoute).toHaveBeenCalledTimes(1);

    await supervisor.deleteFacetAlarm();
    expect(mem.getAlarmValue()).toBeNull();
    expect(peerReadLegacyRoute).toHaveBeenCalledTimes(2);
  });

  it('rejects setFacetAlarm and deleteFacetAlarm on a cold hex shard whose route moved away', async () => {
    const mem = makeMemoryStorage();
    const identity: SupervisorIdentity = {
      supervisorKey: `app--org:Store:${HEX_A}`,
      dispatchScriptName: 'app--org',
      className: 'Store',
      objectId: HEX_A,
    };
    mem.store.set('__chiridion_meta:identity', identity);
    mem.store.set(HEX_ROUTE_KEY, { objectId: 'name:room', claimedName: 'name:room', served: true });

    const supervisor = makeSupervisor(mem.storage, {});

    await expect(supervisor.setFacetAlarm(Date.now() + 60_000)).rejects.toMatchObject({
      code: 'DYNAMIC_MIGRATION_PENDING',
    });
    expect(mem.getAlarmValue()).toBeNull();

    await expect(supervisor.deleteFacetAlarm()).rejects.toMatchObject({
      code: 'DYNAMIC_MIGRATION_PENDING',
    });
  });
});

describe('Bug 3: self-host DO bridge isolation, className validation, and OutboundGate', () => {
  it('rejects invalid className in dynamicWorkerWrapperSource and embeds no secrets or HTTP loopback', () => {
    for (const bad of ['Counter {} export const pwn = 1; class X', 'default', '123Bad']) {
      expect(() =>
        dynamicWorkerWrapperSource(
          makeSelfhostRecord({
            bindings: [{ type: 'durable_object_namespace', name: 'DO', class_name: bad }],
          }),
        ),
      ).toThrow(/Invalid Durable Object class name/);
    }

    const source = dynamicWorkerWrapperSource(makeSelfhostRecord());
    expect(source).not.toContain('SELFHOST_DO_BRIDGE_SECRET');
    expect(source).not.toContain('__selfhost_do/fetch');
    expect(source).not.toContain('__SELFHOST_DO_DISPATCH');
    expect(source).not.toContain('__SELFHOST_APP_ID');
    expect(source).not.toContain('x-camelai-selfhost-do-bridge');
    expect(source).toContain('fetchObject');
    expect(source).toContain('rpcObject');
  });

  it('SelfhostAppRunner attaches OutboundGate and host-bound SelfhostDoRouter, and blocks HTTP facet smuggling', async () => {
    const record = makeSelfhostRecord();
    let capturedCode: Record<string, unknown> | undefined;
    const outboundGateSpy = vi.fn((opts: { props: Record<string, unknown> }) => ({
      kind: 'outbound-gate',
      props: opts.props,
      fetch: vi.fn(),
    }));
    const doRouterSpy = vi.fn((opts: { props: SelfhostDoRouterProps }) => ({
      kind: 'selfhost-do-router',
      props: opts.props,
    }));
    const entrypointFetch = vi.fn(async (req: Request) => new Response(`reached:${new URL(req.url).pathname}`));
    const facetGet = vi.fn();

    const runner: SelfhostAppRunner = Object.create(SelfhostAppRunner.prototype, {
      ctx: {
        value: {
          exports: {
            OutboundGate: outboundGateSpy,
            SelfhostDoRouter: doRouterSpy,
          },
          facets: { get: facetGet },
        },
      },
      env: {
        value: {
          TOKEN_SIGNING_SECRET: 'super-secret-signing-key',
          APP_KV: {
            get: async (key: string) => (key === selfhostWorkerKey(record.appId) ? JSON.stringify(record) : null),
          },
          SELFHOST_WORKER_LOADER: {
            get: (_id: string, build: () => Record<string, unknown>) => {
              capturedCode = build();
              return {
                getEntrypoint: () => ({ fetch: entrypointFetch }),
                getDurableObjectClass: vi.fn(),
              };
            },
          },
        },
      },
    });

    const resp = await runner.fetch(
      new Request('https://app-one--org1.apps.example.test/hello', {
        headers: { 'x-camelai-selfhost-app-id': record.appId },
      }),
    );
    expect(resp.status).toBe(200);
    expect(await resp.text()).toBe('reached:/hello');
    expect(outboundGateSpy).toHaveBeenCalledWith({
      props: { dispatchScriptName: record.dispatchScriptName, orgId: record.orgId },
    });
    expect(doRouterSpy).toHaveBeenCalledWith({
      props: { appId: record.appId, classNames: ['Counter'] },
    });
    expect(capturedCode?.globalOutbound).toMatchObject({ kind: 'outbound-gate' });
    expect(JSON.stringify(capturedCode)).not.toContain('super-secret-signing-key');
    const capturedEnv = capturedCode?.env as Record<string, unknown> | undefined;
    expect(capturedEnv?.__SELFHOST_DO_DISPATCH).toBeUndefined();
    expect(capturedEnv?.__SELFHOST_APP_ID).toBeUndefined();

    // HTTP request to /__selfhost_do/facet is NOT routed to ctx.facets
    const smuggle = await runner.fetch(
      new Request('https://app-one--org1.apps.example.test/__selfhost_do/facet?className=Counter&id=name:main', {
        headers: { 'x-camelai-selfhost-app-id': record.appId },
      }),
    );
    expect(await smuggle.text()).toBe('reached:/__selfhost_do/facet');
    expect(facetGet).not.toHaveBeenCalled();

    // Missing header with ?appId= query param is rejected
    const missingHeader = await runner.fetch(
      new Request(`https://app-one--org1.apps.example.test/hello?appId=${record.appId}`),
    );
    expect(missingHeader.status).toBe(400);
  });

  it('SelfhostDoRouter pins appId from immutable props and rejects unbound classes and internal methods', async () => {
    const fetchFacet = vi.fn(async () => new Response('facet-ok'));
    const disposeCall = vi.fn();
    const rpcFacet = vi.fn(() =>
      Object.defineProperty(Promise.resolve({ count: 7 }), Symbol.dispose, { value: disposeCall }),
    );
    const idFromName = vi.fn((name: string) => name);

    const router: SelfhostDoRouter = Object.create(SelfhostDoRouter.prototype, {
      ctx: {
        value: {
          props: { appId: 'tenant-a--org1', classNames: ['Counter'] } satisfies SelfhostDoRouterProps,
          waitUntil: vi.fn(),
        },
      },
      env: {
        value: {
          SELFHOST_APP_RUNNER: {
            idFromName,
            get: () => ({ fetchFacet, rpcFacet }),
          },
        },
      },
    });

    const res = await router.fetchObject('Counter', 'name:main', new Request('https://example.test/ping'));
    expect(await res.text()).toBe('facet-ok');
    expect(idFromName).toHaveBeenCalledWith('tenant-a--org1');
    expect(fetchFacet).toHaveBeenCalledWith('tenant-a--org1', 'Counter', 'name:main', expect.any(Request));

    await expect(router.rpcObject('Counter', 'name:main', 'increment', ['main'])).resolves.toEqual({ count: 7 });
    expect(disposeCall).toHaveBeenCalledTimes(1);

    const forbidden = await router.fetchObject('SecretDO', 'name:main', new Request('https://example.test/'));
    expect(forbidden.status).toBe(403);
    await expect(router.rpcObject('SecretDO', 'name:main', 'read', [])).rejects.toThrow(/not bound/);
    await expect(router.rpcObject('Counter;evil', 'name:main', 'read', [])).rejects.toThrow(
      /Invalid Durable Object class name/,
    );

    for (const badMethod of ['fetch', 'constructor', 'getUserInstance', 'callUserMethod', '__proto__']) {
      await expect(router.rpcObject('Counter', 'name:main', badMethod, [])).rejects.toThrow(
        /Invalid Durable Object RPC method/,
      );
    }
  });

  it('SelfhostDoRouter and SelfhostAppRunner prototypes expose no private helper methods over RPC', () => {
    expect(Object.getOwnPropertyNames(SelfhostDoRouter.prototype).sort()).toEqual([
      'constructor',
      'fetchObject',
      'rpcObject',
    ]);
    expect(Object.getOwnPropertyNames(SelfhostAppRunner.prototype).sort()).toEqual([
      'constructor',
      'fetch',
      'fetchFacet',
      'rpcFacet',
    ]);
    expect('getRunner' in SelfhostDoRouter.prototype).toBe(false);
    expect('getAppId' in SelfhostDoRouter.prototype).toBe(false);
    expect('assertAllowedClass' in SelfhostDoRouter.prototype).toBe(false);
    expect('loadRecord' in SelfhostAppRunner.prototype).toBe(false);
    expect('loadWorker' in SelfhostAppRunner.prototype).toBe(false);
    expect('fetchStaticAsset' in SelfhostAppRunner.prototype).toBe(false);
  });

  it('DispatcherEntrypoint always returns 404 for /__selfhost_do/fetch even with TOKEN_SIGNING_SECRET', async () => {
    const dispatcher: DispatcherEntrypoint = Object.create(DispatcherEntrypoint.prototype, {
      ctx: { value: { waitUntil: vi.fn() } },
      env: { value: { TOKEN_SIGNING_SECRET: 'top-secret' } },
    });
    const resp = await dispatcher.fetch(
      new Request('https://dispatcher.invalid/__selfhost_do/fetch?appId=victim&className=Counter&id=name:main', {
        headers: { 'x-camelai-selfhost-do-bridge': 'top-secret' },
      }),
    );
    expect(resp.status).toBe(404);
  });
});

describe('Bug 4: BrokeredServiceProxy disposes call pipeline for DTOs, brokered failures, and settled streams', () => {
  function makeProxy(invoke: (...args: unknown[]) => Promise<unknown>) {
    const tasks: Promise<unknown>[] = [];
    const receiver = {
      env: { MAIN_APP_BROKER: { invoke } },
      ctx: {
        props: { orgId: 'org-1', workspaceId: 'ws-1' },
        waitUntil: (task: Promise<unknown>) => { tasks.push(task); },
      },
      serviceName: 'AIVirtualBinding',
      callBroker: Reflect.get(DynamicAIVirtualBinding.prototype, 'callBroker'),
    } as unknown as DynamicAIVirtualBinding;
    return {
      run: DynamicAIVirtualBinding.prototype.run.bind(receiver),
      drain: () => Promise.allSettled(tasks),
    };
  }

  function disposablePromise<T>(promise: Promise<T>) {
    const dispose = vi.fn();
    return {
      call: Object.defineProperty(promise, Symbol.dispose, { value: dispose }),
      dispose,
    };
  }

  it('disposes the call pipeline on normal DTO success', async () => {
    const { call, dispose } = disposablePromise(Promise.resolve({ ok: true, answer: 42 }));
    const { run } = makeProxy(() => call);
    await expect(run('model', {})).resolves.toEqual({ ok: true, answer: 42 });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes both reply and call pipeline on BrokeredFailure', async () => {
    const replyDispose = vi.fn();
    const failure = Object.defineProperty(
      toBrokeredFailure(Object.assign(new Error('credits exhausted'), { status: 402 })),
      Symbol.dispose,
      { value: replyDispose },
    );
    const { call, dispose } = disposablePromise(Promise.resolve(failure));
    const { run } = makeProxy(() => call);
    await expect(run('model', {})).rejects.toMatchObject({
      message: 'credits exhausted',
      status: 402,
    });
    expect(replyDispose).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes the call pipeline when a forwarded stream finishes', async () => {
    const { call, dispose } = disposablePromise(Promise.resolve(new Response('hello stream').body!));
    const { run, drain } = makeProxy(() => call);
    const stream = (await run('model', {})) as ReadableStream;
    expect(stream).toBeInstanceOf(ReadableStream);
    expect(dispose).not.toHaveBeenCalled();
    await expect(new Response(stream).text()).resolves.toBe('hello stream');
    await drain();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe('Bug 6: OutboundGate strips chiridion migration signature and timestamp headers', () => {
  it('strips x-chiridion-migration-sig, x-chiridion-migration-ts, and x-camelai-selfhost-do-bridge', async () => {
    const seenHeaders: Headers[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        seenHeaders.push(new Headers((input as Request).headers));
        return new Response('ok');
      }),
    );

    const gate: OutboundGate = Object.create(OutboundGate.prototype, {
      ctx: { value: { props: { dispatchScriptName: 'app--org', orgId: 'org-1' } satisfies OutboundGateProps } },
      env: { value: {} },
      requestCount: { value: 0, writable: true },
    });

    const resp = await gate.fetch(
      new Request('https://example.com/hook', {
        headers: {
          [MIGRATION_SIG_HEADER]: 'sig-secret',
          [MIGRATION_TS_HEADER]: '1234567890',
          'x-camelai-selfhost-do-bridge': 'bridge-secret',
          'x-custom-keep': 'yes',
        },
      }),
    );
    expect(resp.status).toBe(200);
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0]!.has(MIGRATION_SIG_HEADER)).toBe(false);
    expect(seenHeaders[0]!.has(MIGRATION_TS_HEADER)).toBe(false);
    expect(seenHeaders[0]!.has('x-camelai-selfhost-do-bridge')).toBe(false);
    expect(seenHeaders[0]!.get('x-custom-keep')).toBe('yes');
  });
});

describe('Bug 7: wrapper isolates __CHIRIDION_* env keys and snapshots __CHIRIDION_QUOTA_LIMITS immutably', () => {
  it('hides __CHIRIDION_* from tenantEnv and ignores post-construction mutations to env.__CHIRIDION_QUOTA_LIMITS', () => {
    const src = generateDynamicWorkerWrapperSource({
      schemaVersion: 2,
      appId: 'quota-test--org1',
      scriptName: 'quota-test',
      dispatchScriptName: 'quota-test--org1',
      orgId: 'org-1',
      orgSlug: 'org1',
      workspaceId: 'ws-1',
      bundleSha: 'v1',
      createdAt: '2026-11-30T00:00:00Z',
      compatibilityDate: '2026-06-09',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'index.js',
      modules: {},
      bindings: [],
      doBindings: { STORE: 'Store' },
      doClasses: ['Store'],
      hasAssets: false,
      hasCodemodeLoader: false,
    });
    const executable = src
      .replace(/^import\s+.*$/gm, '')
      .replace(/^export\s+class\s+/gm, 'class ')
      .replace(/^export\s+default\s+[\s\S]*$/m, '');
    class FakeDurableObject {
      constructor(public ctx: unknown, public env: unknown) {}
    }
    const { ChiridionMeteredDurableObject } = new Function(
      'DurableObject',
      `"use strict";\n${executable}\nreturn { ChiridionMeteredDurableObject };`,
    )(FakeDurableObject) as {
      ChiridionMeteredDurableObject: new (ctx: unknown, env: unknown) => {
        __tenantEnv: Record<string, unknown>;
      };
    };

    class FakeSqlStorage {
      constructor(private _dbSize: number) {}
      get databaseSize() {
        return this._dbSize;
      }
      exec() {
        return {
          columnNames: ['ok'],
          rowsRead: 1,
          rowsWritten: 5,
          next: () => ({ done: true, value: undefined }),
          toArray: () => [],
          one: () => ({ ok: 1 }),
          raw: () => [][Symbol.iterator](),
          [Symbol.iterator]: () => [][Symbol.iterator](),
        };
      }
    }

    const liveLimits = {
      maxDbSizeBytes: 500,
      maxRowsWrittenPerEvent: 8,
      maxRowsReadPerEvent: 50,
      maxRowsWrittenPerDay: 50,
      maxRowsReadPerDay: 50,
    };
    const sql = new FakeSqlStorage(900);
    const doInstance = new ChiridionMeteredDurableObject(
      { storage: { sql } },
      {
        PUBLIC_VAR: 'hello',
        __CHIRIDION_APP_ID: 'quota-test--org1',
        __CHIRIDION_DO_BINDINGS: { STORE: 'Store' },
        __CHIRIDION_DO_ROUTER: { fetchObject: vi.fn(), rpcObject: vi.fn() },
        __CHIRIDION_QUOTA_LIMITS: liveLimits,
        __CHIRIDION_ENFORCED_QUOTA_LIMITS: liveLimits,
      },
    );

    expect(Object.getPrototypeOf(doInstance.__tenantEnv)).toBeNull();
    expect(doInstance.__tenantEnv.__CHIRIDION_QUOTA_LIMITS).toBeUndefined();
    expect(doInstance.__tenantEnv.__CHIRIDION_DO_ROUTER).toBeUndefined();
    expect(doInstance.__tenantEnv.PUBLIC_VAR).toBe('hello');
    expect(doInstance.__tenantEnv.STORE).toBeDefined();

    // Mutate live limits to zero after construction — quotas must remain enforced
    liveLimits.maxDbSizeBytes = 0;
    liveLimits.maxRowsWrittenPerEvent = 0;
    expect(() => sql.exec()).toThrow(/plan's database storage limit/);
  });
});
