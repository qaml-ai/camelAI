import { describe, expect, it, vi } from 'vitest';
import { TenantDoRouter } from '../../dispatcher/src/dynamic/entrypoints';
import { tenantSupervisorKey, TenantObjectSupervisorDO, type SupervisorIdentity } from '../../dispatcher/src/dynamic/supervisor-do';

const appId = 'persisted-address--acme';
const className = 'Store';
const hexId = 'a'.repeat(64);
const namedId = 'name:room';
const bareId = 'room';
const routeKey = '__chiridion_meta:legacy_route';
const coordinatorKey = '__chiridion_meta:hex_route';

function identity(objectId: string, appInstanceId?: string): SupervisorIdentity {
  return { objectId, dispatchScriptName: appId, className, appInstanceId, supervisorKey: tenantSupervisorKey(appId, className, objectId, appInstanceId) };
}

function cluster(
  records: Record<string, Record<string, unknown>>,
  options: { appInstanceId?: string; marker?: boolean; rowsWritten?: number; sourceFetch?: (request: Request) => Promise<Response> } = {},
) {
  const nodes = new Map<string, TenantObjectSupervisorDO>();
  const stores = new Map<string, Map<string, unknown>>();
  const fetched: string[] = [];
  const called: string[] = [];
  const alarmed: string[] = [];
  const setAlarm = vi.fn();
  const deleteAlarm = vi.fn();
  const sourceFetch = vi.fn(options.sourceFetch ?? (async () => Response.json({ ok: true, hexId })));
  const markerRead = vi.fn(async (_key: string) => options.marker ? {} : null);
  const kvPut = vi.fn((id: string, key: string, value: unknown) => stores.get(id)!.set(key, value));
  const namespace: { idFromName(key: string): string; get(key: string): TenantObjectSupervisorDO } = {
    idFromName: (key: string) => key,
    get: (key: string) => {
      const objectId = key.slice(identity('', options.appInstanceId).supervisorKey.length);
      let node = nodes.get(objectId);
      if (!node) {
        const store = new Map<string, unknown>(Object.entries(records[objectId] ?? {}));
        store.set('__chiridion_meta:identity', identity(objectId, options.appInstanceId));
        stores.set(objectId, store);
        const ctx = {
          waitUntil: () => {},
          storage: {
            kv: {
              get: (key: string) => store.get(key),
              put: (key: string, value: unknown) => { kvPut(objectId, key, value); },
            },
            get: async (key: string) => store.get(key),
            put: async (key: string, value: unknown) => { store.set(key, value); },
            setAlarm,
            deleteAlarm,
          },
        };
        node = Object.create(TenantObjectSupervisorDO.prototype, {
          ctx: { value: ctx },
          env: { value: {
            TENANT_DO_SUPERVISOR: namespace,
            APP_KV: { get: async () => null },
            R2_BUCKET: { get: markerRead },
            DISPATCHER: { get: () => ({ fetch: sourceFetch }) },
            MIGRATION_HMAC_SECRET: 'read-only-lookup-secret',
          } },
          resolveAppAndBundle: { value: async (_identity: SupervisorIdentity, run: (app: unknown) => unknown) => run({
            accessInfo: { org_id: 'org-1', runtime_mode: 'wfp' }, bundleMeta: {}, quotaTier: 'exempt',
          }) },
          withMainFacet: { value: async (
            _identity: unknown, _access: unknown, _bundle: unknown, _tier: unknown, _quota: unknown,
            run: (facet: unknown) => unknown,
          ) => run({
            fetch: async () => { fetched.push(objectId); return Response.json({ objectId }); },
            __chiridionCallMethod: async () => { called.push(objectId); return { objectId }; },
            __chiridionRunAlarm: async () => { alarmed.push(objectId); },
            __chiridionFlushMetrics: async () => ({ rowsRead: 0, rowsWritten: options.rowsWritten ?? 0, dbSizeBytes: 0, trips: 0 }),
          }) },
        }) as TenantObjectSupervisorDO;
        nodes.set(objectId, node);
      }
      return node;
    },
  };
  return {
    node: (id: string) => namespace.get(identity(id, options.appInstanceId).supervisorKey),
    fetched, called, alarmed, stores, setAlarm, deleteAlarm, sourceFetch, markerRead, kvPut, namespace,
  };
}

function request(objectId: string): Request {
  return new Request('https://app.example/room', { headers: {
    'x-chiridion-app-id': appId, 'x-chiridion-do-class': className,
    'x-chiridion-do-id': objectId, 'x-chiridion-supervisor-key': identity(objectId).supervisorKey,
  } });
}

describe('persisted Dynamic Worker facet addresses', () => {
  it('follows named metadata and the resolved coordinator winner without rewriting routes', async () => {
    const records = {
      [namedId]: { [routeKey]: { objectId: namedId, hexId } },
      [hexId]: { [coordinatorKey]: { objectId: bareId, claimedName: namedId, revision: 2 } },
      [bareId]: { [routeKey]: { objectId: bareId, hexId } },
    };
    const c = cluster(records);
    expect(await (await c.node(namedId).fetch(request(namedId))).json()).toEqual({ objectId: bareId });
    await expect(c.node(namedId).rpcCall(identity(namedId), 'read', [])).resolves.toEqual({ objectId: bareId });
    expect(c.fetched).toEqual([bareId]);
    expect(c.called).toEqual([bareId]);
    for (const [id, routes] of Object.entries(records)) {
      for (const [key, value] of Object.entries(routes)) expect(c.stores.get(id)?.get(key)).toEqual(value);
    }
  });

  it('keeps direct hex addresses on their persisted Dynamic Worker destination', async () => {
    const c = cluster({ [hexId]: { [coordinatorKey]: { objectId: bareId } } });
    await expect(c.node(hexId).rpcCall(identity(hexId), 'read', [])).resolves.toEqual({ objectId: bareId });
    expect(c.called).toEqual([bareId]);
  });

  it('does not wake or rearm a displaced source alarm', async () => {
    const c = cluster({ [namedId]: { [routeKey]: { objectId: bareId, hexId } }, [hexId]: { [coordinatorKey]: { objectId: bareId } } });
    await c.node(namedId).alarm();
    expect(c.alarmed).toEqual([]);
    await expect(c.node(namedId).setFacetAlarm(Date.now() + 1000)).rejects.toThrow('address has moved');
    await expect(c.node(namedId).deleteFacetAlarm()).rejects.toThrow('address has moved');
    expect(c.setAlarm).not.toHaveBeenCalled();
    expect(c.deleteAlarm).not.toHaveBeenCalled();
    await c.node(bareId).alarm();
    expect(c.alarmed).toEqual([bareId]);
  });

  it('refuses a persisted address cycle before any tenant handler runs', async () => {
    const c = cluster({ first: { [routeKey]: { objectId: 'second' } }, second: { [routeKey]: { objectId: 'first' } } });
    await expect(c.node('first').fetch(request('first'))).rejects.toThrow('address cycle');
    await expect(c.node('first').rpcCall(identity('first'), 'read', [])).rejects.toThrow('address cycle');
    expect(c.fetched).toEqual([]);
    expect(c.called).toEqual([]);
  });

  it('resolves an unseen historical name through the read-only shim and serves only its completed Dynamic Worker facet', async () => {
    const c = cluster({
      [hexId]: { [coordinatorKey]: { objectId: bareId } },
      [bareId]: { '__chiridion_meta:migration': { status: 'migrated', legacyHexId: hexId } },
    }, { marker: true });
    await expect(c.node(namedId).rpcCall(identity(namedId), 'read', [])).resolves.toEqual({ objectId: bareId });
    expect(c.called).toEqual([bareId]);
    expect(c.sourceFetch).toHaveBeenCalledOnce();
    const lookup = c.sourceFetch.mock.calls[0]![0];
    const url = new URL(lookup.url);
    expect(lookup.method).toBe('GET');
    expect(url.pathname).toBe('/__migrate/resolve-id');
    expect(url.searchParams.get('className')).toBe(className);
    expect(url.searchParams.get('objectId')).toBe(namedId);
    const timestamp = lookup.headers.get('x-chiridion-migration-ts');
    const signature = lookup.headers.get('x-chiridion-migration-sig')!;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('read-only-lookup-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const bytes = Uint8Array.from(signature.match(/../g)!, (pair) => parseInt(pair, 16));
    expect(await crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(`${timestamp}:/__migrate/resolve-id`))).toBe(true);
    expect(c.stores.get(namedId)?.has(routeKey)).toBe(false);
    expect(c.stores.get(namedId)?.has('__chiridion_meta:migration')).toBe(false);
  });

  it('retries a transient marker read failure before serving the completed facet', async () => {
    const c = cluster({ [hexId]: { '__chiridion_meta:migration': { status: 'migrated' } } }, { marker: true });
    c.markerRead.mockRejectedValueOnce(new Error('get: We encountered an internal error. Please try again. (10001)'));

    await expect(c.node(namedId).rpcCall(identity(namedId), 'read', [])).resolves.toEqual({ objectId: hexId });
    const markerKey = `dynamic-bundles/${appId}/hex-routing.json`;
    expect(c.markerRead.mock.calls).toEqual([[markerKey], [markerKey]]);
    expect(c.sourceFetch).toHaveBeenCalledOnce();
    expect(c.called).toEqual([hexId]);
  });

  it('writes the served flag once and throttles activity writes on the serving facet', async () => {
    const c = cluster({ [namedId]: { [routeKey]: { objectId: hexId } } }, { rowsWritten: 1 });
    const servedKey = '__chiridion_meta:tenant_served';
    const activityKey = '__chiridion_meta:tenant_activity';
    const first = Date.UTC(2026, 11, 5, 12);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(first);
    try {
      expect((await c.node(namedId).fetch(request(namedId))).status).toBe(200);
      expect(c.stores.get(hexId)?.get(activityKey)).toEqual({ lastTenantServedAt: first, lastTenantWriteAt: first });
      const firstWrites = c.kvPut.mock.calls.length;

      clock.mockReturnValue(first + 59_999);
      await expect(c.node(namedId).rpcCall(identity(namedId), 'read', [])).resolves.toEqual({ objectId: hexId });
      expect(c.kvPut).toHaveBeenCalledTimes(firstWrites);

      clock.mockReturnValue(first + 60_000);
      await c.node(hexId).alarm();
      expect(c.alarmed).toEqual([hexId]);
      expect(c.stores.get(hexId)?.get(activityKey)).toEqual({
        lastTenantServedAt: first + 60_000, lastTenantWriteAt: first + 60_000,
      });
      expect(c.kvPut.mock.calls.filter(([, key]) => key === servedKey)).toEqual([[hexId, servedKey, true]]);
      expect(c.stores.get(namedId)?.has(activityKey)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['unavailable', 'malformed', 'incomplete'])('refuses %s name lookup without booting an empty facet', async (failure) => {
    const c = cluster({}, {
      marker: true,
      sourceFetch: async () => failure === 'unavailable'
        ? new Response('unavailable', { status: 503 })
        : Response.json({ ok: true, hexId: failure === 'malformed' ? 'invalid' : hexId }),
    });
    await expect(c.node(namedId).rpcCall(identity(namedId), 'read', [])).rejects.toThrow(/name lookup|no completed/);
    expect(c.called).toEqual([]);
    expect(c.fetched).toEqual([]);
  });

  it('does not query the source namespace for a new Dynamic Worker app', async () => {
    const c = cluster({});
    await expect(c.node(namedId).rpcCall(identity(namedId), 'read', [])).resolves.toEqual({ objectId: namedId });
    expect(c.sourceFetch).not.toHaveBeenCalled();
  });

  it('keeps a replacement on its own named facet without reading import markers or resolving the historical name', async () => {
    const appInstanceId = 'replacement';
    const c = cluster({}, { marker: true, appInstanceId });
    await expect(c.node(namedId).rpcCall(identity(namedId, appInstanceId), 'read', [])).resolves.toEqual({ objectId: namedId });
    expect(c.markerRead).not.toHaveBeenCalled();
    expect(c.sourceFetch).not.toHaveBeenCalled();
  });

  it('keeps a native named facet local on a marked app without consulting the source', async () => {
    const c = cluster({ [namedId]: { '__chiridion_meta:migration': { status: 'native' } } }, { marker: true });
    expect(await (await c.node(namedId).fetch(request(namedId))).json()).toEqual({ objectId: namedId });
    await expect(c.node(namedId).rpcCall(identity(namedId), 'read', [])).resolves.toEqual({ objectId: namedId });
    await c.node(namedId).alarm();
    expect(c.fetched).toEqual([namedId]);
    expect(c.called).toEqual([namedId]);
    expect(c.alarmed).toEqual([namedId]);
    expect(c.sourceFetch).not.toHaveBeenCalled();
  });

  it.each([
    { '__chiridion_meta:migration': { status: 'in_progress' } },
    { '__chiridion_meta:migration': { status: 'migrated' }, '__chiridion_migration_checkpoint': { tableIndex: 1 } },
  ])('refuses partial direct and named-target facets without running HTTP, RPC or alarms', async (partial) => {
    const c = cluster({ [hexId]: partial, [namedId]: { [routeKey]: { objectId: hexId } } });
    for (const id of [hexId, namedId]) {
      await expect(c.node(id).fetch(request(id))).rejects.toThrow('import is incomplete');
      await expect(c.node(id).rpcCall(identity(id), 'read', [])).rejects.toThrow('import is incomplete');
    }
    await expect(c.node(hexId).alarm()).rejects.toThrow('import is incomplete');
    expect(c.node(hexId).hasPersistedFacetState()).toBe(false);
    expect(c.fetched).toEqual([]);
    expect(c.called).toEqual([]);
    expect(c.alarmed).toEqual([]);
  });

  it('normalizes uppercase direct hex callers onto the original lowercase facet', async () => {
    const upper = hexId.toUpperCase();
    const c = cluster({ [hexId]: { '__chiridion_meta:migration': { status: 'migrated' } } });
    expect(await (await c.node(upper).fetch(request(upper))).json()).toEqual({ objectId: hexId });
    await expect(c.node(upper).rpcCall(identity(upper), 'read', [])).resolves.toEqual({ objectId: hexId });
    expect(c.fetched).toEqual([hexId]);
    expect(c.called).toEqual([hexId]);
  });

  it.each([
    { alias: null, appInstanceId: undefined },
    { alias: bareId, appInstanceId: undefined },
    { alias: bareId, appInstanceId: 'replacement' },
  ])('normalizes router hex ids and consults legacy aliases only for their owner (alias=$alias, instance=$appInstanceId)', async ({ alias, appInstanceId }) => {
    const c = cluster({}, { appInstanceId });
    const get = vi.fn(async () => alias);
    const router = Object.create(TenantDoRouter.prototype, {
      ctx: { value: { props: { dispatchScriptName: appId, orgId: 'org-1', appInstanceId, classNames: [className] }, waitUntil() {} } },
      env: { value: { APP_KV: { get }, TENANT_DO_SUPERVISOR: c.namespace } },
    }) as TenantDoRouter;
    const destination = appInstanceId ? hexId : alias ?? hexId;
    await expect(router.rpcObject(appId, className, hexId.toUpperCase(), 'read', [])).resolves.toEqual({ objectId: destination });
    if (appInstanceId) expect(get).not.toHaveBeenCalled();
    else expect(get).toHaveBeenCalledWith(`do_alias:${appId}:${className}:${hexId}`);
    expect(c.called).toEqual([destination]);
  });

});
