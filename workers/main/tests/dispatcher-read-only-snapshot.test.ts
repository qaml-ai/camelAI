import { afterEach, describe, expect, it, vi } from 'vitest';
import { TenantObjectSupervisorDO } from '../../dispatcher/src/dynamic/supervisor-do';
import { TenantDoRouter } from '../../dispatcher/src/dynamic/entrypoints';
import DispatcherEntrypoint from '../../dispatcher/src/index';
import { deriveReadOnlySnapshotCapability, readOnlyVerificationScope, type ReadOnlyVerificationIdentity } from '../../dispatcher/src/dynamic/read-only-verification-auth';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, signMigrationRequest } from '../../dispatcher/src/dynamic/migration-protocol';

const secret = 'synthetic-read-only-key';
const expected = { dispatchScriptName: 'accounts-by-state--gmie6a', className: 'AccountsCache', objectId: 'name:global', sourceHexId: 'b'.repeat(64) };
const identity = { dispatchScriptName: expected.dispatchScriptName, className: expected.className, objectId: expected.objectId,
  supervisorKey: `${expected.dispatchScriptName}:${expected.className}:${expected.objectId}` };
const snapshot = { version: 1, scope: 'declared-sql-columns', tables: [], excludes: ['durable-object-kv', 'alarms', 'hidden-rowids'] };

function setup({ cold = false, missing = false, wrongHex = false, checkpoint = false, oldWrapper = false, missingBundle = false } = {}) {
  const data = new Map<string, unknown>([
    ['__chiridion_meta:identity', identity],
    ['__chiridion_meta:migration', { status: 'migrated', legacyHexId: wrongHex ? 'c'.repeat(64) : expected.sourceHexId }],
  ]);
  if (missing) data.delete('__chiridion_meta:identity');
  if (checkpoint) data.set('__chiridion_migration_checkpoint', { phase: 'copy' });
  const forbidden = vi.fn(() => { throw new Error('Unexpected initialization, mutation, or app code'); });
  const constructor = vi.fn();
  const snapshotRpc = vi.fn(async () => snapshot);
  const getFacet = vi.fn(forbidden);
  const app = { accessInfo: { runtime_mode: 'dynamic_migrating', org_id: 'org' },
    bundleMeta: { bundleR2Key: 'dynamic/app/existing-bundle', bundleSha: 'existing-sha' }, quotaTier: 'enterprise' };
  const quotaState = { dayBucket: 1, rowsRead: 0, rowsWritten: 0 };
  const resolveAppAndBundle = vi.fn(async (_identity, run, onMissing) => missingBundle ? onMissing() : run(app));
  const loadQuotaState = vi.fn(async () => quotaState);
  let started = !cold;
  const withMainFacet = vi.fn(async (_identity, _accessInfo, _bundleMeta, _quotaTier, _quotaState, run) => {
    if (!started) { constructor(); started = true; }
    return run(oldWrapper ? {} : { __chiridionReadOnlySnapshot: snapshotRpc });
  });
  const owner = vi.fn(async () => undefined as string | undefined);
  const supervisor = Object.create(TenantObjectSupervisorDO.prototype, {
    ctx: { value: {
      waitUntil: forbidden,
      storage: { kv: { get: (key: string) => data.get(key), put: forbidden, delete: forbidden },
        put: forbidden, delete: forbidden, setAlarm: forbidden, deleteAlarm: forbidden },
      facets: { get: getFacet, abort: forbidden, delete: forbidden },
    } },
    env: { value: { MIGRATION_HMAC_SECRET: secret, USER_APP_LOADER: { get: forbidden } } },
    ensureIdentity: { value: forbidden }, resolveLegacyRoute: { value: forbidden },
    ensureLazyMigrated: { value: forbidden }, migrateFromWfpShim: { value: forbidden },
    resolveAppAndBundle: { value: resolveAppAndBundle }, loadQuotaState: { value: loadQuotaState },
    withMainFacet: { value: withMainFacet },
    currentLegacyDestination: { value: owner },
  }) as TenantObjectSupervisorDO;
  return { supervisor, forbidden, constructor, getFacet, data, snapshotRpc, owner, app, quotaState,
    resolveAppAndBundle, loadQuotaState, withMainFacet };
}

describe('read-only destination observation with ordinary startup', () => {
  it('reads a terminal destination using the ordinary bundle, quota, and facet factory', async () => {
    const fixture = setup();
    expect(await fixture.supervisor.getReadOnlySqlSnapshot(expected)).toMatchObject({ snapshot, sourceHexId: expected.sourceHexId });
    expect(fixture.snapshotRpc).toHaveBeenCalledWith(await deriveReadOnlySnapshotCapability(secret, expected.dispatchScriptName), 4 * 1024 * 1024);
    expect(fixture.resolveAppAndBundle).toHaveBeenCalledWith(identity, expect.any(Function), expect.any(Function));
    expect(fixture.loadQuotaState).toHaveBeenCalledOnce();
    expect(fixture.withMainFacet).toHaveBeenCalledWith(identity, fixture.app.accessInfo, fixture.app.bundleMeta,
      fixture.app.quotaTier, fixture.quotaState, expect.any(Function));
    expect(fixture.getFacet).not.toHaveBeenCalled();
    expect(fixture.forbidden).not.toHaveBeenCalled();
    expect(fixture.constructor).not.toHaveBeenCalled();
    expect(fixture.owner).toHaveBeenCalledTimes(2);
  });
  it('allows one ordinary cold destination startup and reuses it for subsequent snapshots', async () => {
    const fixture = setup({ cold: true });
    expect(await fixture.supervisor.getReadOnlySqlSnapshot(expected)).toMatchObject({ snapshot });
    expect(await fixture.supervisor.getReadOnlySqlSnapshot(expected)).toMatchObject({ snapshot });
    expect(fixture.constructor).toHaveBeenCalledOnce();
    expect(fixture.withMainFacet).toHaveBeenCalledTimes(2);
    expect(fixture.getFacet).not.toHaveBeenCalled();
    expect(fixture.forbidden).not.toHaveBeenCalled();
  });
  it.each([{ missing: true }, { wrongHex: true }, { checkpoint: true }])('refuses incomplete/mismatched metadata before facet lookup %j', async (options) => {
    const fixture = setup(options);
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow('READ_ONLY_DESTINATION_NOT_VERIFIABLE');
    expect(fixture.getFacet).not.toHaveBeenCalled();
    expect(fixture.resolveAppAndBundle).not.toHaveBeenCalled();
    expect(fixture.withMainFacet).not.toHaveBeenCalled();
    expect(fixture.forbidden).not.toHaveBeenCalled();
  });
  it('refuses an older warm wrapper without aborting or reinitializing it', async () => {
    const fixture = setup({ oldWrapper: true });
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow();
    expect(fixture.forbidden).not.toHaveBeenCalled();
  });
  it('refuses a missing destination bundle before the ordinary facet factory', async () => {
    const fixture = setup({ missingBundle: true });
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow('READ_ONLY_DESTINATION_NOT_VERIFIABLE');
    expect(fixture.withMainFacet).not.toHaveBeenCalled();
    expect(fixture.forbidden).not.toHaveBeenCalled();
  });
  it('rejects a superseded physical copy and a conflict hold before SQL', async () => {
    const fixture = setup();
    fixture.owner.mockResolvedValue('name:other');
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow('READ_ONLY_DESTINATION_NOT_VERIFIABLE');
    expect(fixture.snapshotRpc).not.toHaveBeenCalled();
    fixture.owner.mockResolvedValue(undefined);
    fixture.data.set('__chiridion_meta:conflict_hold', { expiresAt: 1 });
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow('READ_ONLY_DESTINATION_NOT_VERIFIABLE');
    expect(fixture.snapshotRpc).not.toHaveBeenCalled();
  });
  it.each(['owner', 'metadata'])('rejects %s changing while the SQL hash is computed', async (changed) => {
    const fixture = setup();
    fixture.snapshotRpc.mockImplementation(async () => {
      if (changed === 'owner') fixture.owner.mockResolvedValue('name:other');
      else fixture.data.set('__chiridion_meta:migration', { status: 'migrated', legacyHexId: 'c'.repeat(64) });
      return snapshot;
    });
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow('READ_ONLY_DESTINATION_NOT_VERIFIABLE');
    expect(fixture.forbidden).not.toHaveBeenCalled();
  });
  it('rejects reserved operator RPC through the generic supervisor path before initialization', async () => {
    const fixture = setup();
    await expect(fixture.supervisor.rpcCall(identity, '__chiridionReadOnlySnapshot', ['attacker']))
      .rejects.toThrow('Disallowed Durable Object RPC method');
    expect(fixture.forbidden).not.toHaveBeenCalled();
    expect(fixture.snapshotRpc).not.toHaveBeenCalled();
  });
  it('retains the public router reserved-method rejection', async () => {
    const get = vi.fn(() => { throw new Error('Public route must not acquire a supervisor'); });
    const router = Object.create(TenantDoRouter.prototype, {
      ctx: { value: { props: { dispatchScriptName: expected.dispatchScriptName, classNames: [expected.className] } } },
      env: { value: { TENANT_DO_SUPERVISOR: { get } } },
    }) as TenantDoRouter;
    await expect(router.rpcObject(expected.dispatchScriptName, expected.className, expected.objectId,
      '__chiridionReadOnlySnapshot', ['attacker'])).rejects.toThrow('Disallowed Durable Object RPC method');
    expect(get).not.toHaveBeenCalled();
  });
});

describe('physical destination acceptance status', () => {
  it('reads local blocker and forwarding records without forwarding or opening the facet', () => {
    const fixture = setup({ checkpoint: true });
    const legacyRoute = { objectId: 'name:other', hexId: expected.sourceHexId };
    const hexRoute = { objectId: 'name:other', claimedName: 'name:other', served: false };
    fixture.data.set('__chiridion_meta:legacy_route', legacyRoute);
    fixture.data.set('__chiridion_meta:hex_route', hexRoute);
    fixture.data.set('__chiridion_meta:tenant_served', true);
    fixture.data.set('__chiridion_meta:conflict_hold', { expiresAt: Date.now() + 1000 });
    fixture.data.set('__chiridion_migration_alarm_hold', { sourceAlarmMs: Date.now() });
    Object.defineProperties(fixture.supervisor, {
      migrationInFlight: { value: Promise.resolve() },
      conflictResolving: { value: false },
      routeInFlight: { value: Promise.resolve(legacyRoute) },
    });

    expect(fixture.supervisor.getAcceptDestinationStatus()).toEqual({
      acceptDestinationVersion: 1,
      state: { status: 'migrated', legacyHexId: expected.sourceHexId },
      tenantServed: true,
      hasCheckpoint: true,
      conflictHold: true,
      importInProgress: true,
      routeInProgress: true,
      alarmHeld: true,
      legacyRoute,
      hexRoute,
    });
    expect(fixture.owner).not.toHaveBeenCalled();
    expect(fixture.resolveAppAndBundle).not.toHaveBeenCalled();
    expect(fixture.getFacet).not.toHaveBeenCalled();
    expect(fixture.forbidden).not.toHaveBeenCalled();
  });

  it('requires a signature scoped to the physical status view and exact target', async () => {
    const getAcceptDestinationStatus = vi.fn(async () => ({ acceptDestinationVersion: 1, tenantServed: true }));
    const getMigrationStatus = vi.fn(async () => ({ verificationVersion: 1 }));
    const get = vi.fn(() => ({ getAcceptDestinationStatus, getMigrationStatus }));
    const dispatcher = new DispatcherEntrypoint({ waitUntil: vi.fn() } as unknown as ExecutionContext, {
      MIGRATION_HMAC_SECRET: secret,
      TENANT_DO_SUPERVISOR: { idFromName: (key: string) => key, get },
    } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1]);

    const request = async (view: string | undefined, scope: string, objectId = expected.objectId) => {
      const url = new URL('https://operator.invalid/__chiridion_migrate/status');
      url.searchParams.set('dispatchScriptName', expected.dispatchScriptName);
      url.searchParams.set('className', expected.className);
      url.searchParams.set('objectId', objectId);
      if (view) url.searchParams.set('view', view);
      const timestamp = Date.now();
      return new Request(url, { headers: {
        [MIGRATION_TS_HEADER]: String(timestamp),
        [MIGRATION_SIG_HEADER]: await signMigrationRequest(secret, `${scope}:${identity.supervisorKey}`, timestamp),
      } });
    };
    expect((await dispatcher.fetch(await request('accept-destination', 'status'))).status).toBe(403);
    expect((await dispatcher.fetch(await request(undefined, 'accept-destination-status'))).status).toBe(403);
    expect((await dispatcher.fetch(await request('accept-destination', 'accept-destination-status', 'name:other'))).status).toBe(403);
    expect(get).not.toHaveBeenCalled();

    const response = await dispatcher.fetch(await request('accept-destination', 'accept-destination-status'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, supervisorKey: identity.supervisorKey, acceptDestinationVersion: 1, tenantServed: true });
    expect(get).toHaveBeenCalledExactlyOnceWith(identity.supervisorKey);
    expect(getAcceptDestinationStatus).toHaveBeenCalledOnce();
    expect(getMigrationStatus).not.toHaveBeenCalled();

    const ordinaryStatus = await dispatcher.fetch(await request(undefined, 'status'));
    expect(ordinaryStatus.status).toBe(200);
    expect(await ordinaryStatus.json()).toEqual({ ok: true, supervisorKey: identity.supervisorKey, verificationVersion: 1 });
    expect(getMigrationStatus).toHaveBeenCalledOnce();
    expect(getAcceptDestinationStatus).toHaveBeenCalledOnce();
  });

  it('limits the staging verification key to the designated fixture and physical view', async () => {
    const get = vi.fn(() => ({ getAcceptDestinationStatus: () => ({ acceptDestinationVersion: 1 }) }));
    const stagingKey = 'synthetic-staging-verification-key';
    const dispatcher = new DispatcherEntrypoint({ waitUntil: vi.fn() } as unknown as ExecutionContext, {
      READ_ONLY_VERIFICATION_STAGING: true,
      STAGING_READ_ONLY_VERIFICATION_HMAC_SECRET: stagingKey,
      MIGRATION_HMAC_SECRET: secret,
      TENANT_DO_SUPERVISOR: { idFromName: (key: string) => key, get },
    } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1]);
    const fixture = 'dyn-verifier-fixture--verifyv2';
    const request = async (script: string, key: string, physical = true) => {
      const url = new URL('https://operator.invalid/__chiridion_migrate/status');
      url.searchParams.set('dispatchScriptName', script);
      url.searchParams.set('className', expected.className);
      url.searchParams.set('objectId', expected.objectId);
      if (physical) url.searchParams.set('view', 'accept-destination');
      const timestamp = Date.now();
      const scope = `${physical ? 'accept-destination-status' : 'status'}:${script}:${expected.className}:${expected.objectId}`;
      return new Request(url, { headers: {
        [MIGRATION_TS_HEADER]: String(timestamp),
        [MIGRATION_SIG_HEADER]: await signMigrationRequest(key, scope, timestamp),
      } });
    };
    expect((await dispatcher.fetch(await request(fixture, secret))).status).toBe(403);
    expect((await dispatcher.fetch(await request(fixture, stagingKey, false))).status).toBe(403);
    expect((await dispatcher.fetch(await request(expected.dispatchScriptName, stagingKey))).status).toBe(403);
    expect(get).not.toHaveBeenCalled();
    expect((await dispatcher.fetch(await request(fixture, stagingKey))).status).toBe(200);
    expect(get).toHaveBeenCalledOnce();
  });
});

async function signedRequest(target: ReadOnlyVerificationIdentity = expected, timestamp = Date.now(), key = secret): Promise<Request> {
  const url = new URL('https://operator.invalid/__chiridion_migrate/verify-read');
  for (const [key, value] of Object.entries(target)) url.searchParams.set(key, value);
  return new Request(url, { headers: {
    [MIGRATION_TS_HEADER]: String(timestamp),
    [MIGRATION_SIG_HEADER]: await signMigrationRequest(key, readOnlyVerificationScope(target), timestamp),
  } });
}

describe('operator-only snapshot endpoint', () => {
  afterEach(() => vi.restoreAllMocks());
  function endpoint() {
    const dispose = vi.fn();
    const getReadOnlySqlSnapshot = vi.fn(async () => ({ snapshot, supervisorKey: identity.supervisorKey,
      sourceHexId: expected.sourceHexId, startedAt: 'start', completedAt: 'end' }));
    const get = vi.fn(() => ({ getReadOnlySqlSnapshot, [Symbol.dispose]: dispose }));
    const env = { MIGRATION_HMAC_SECRET: secret, TENANT_DO_SUPERVISOR: { idFromName: (name: string) => name, get } };
    const handle = (request: Request, options: object = {}) => new DispatcherEntrypoint(
      { waitUntil: vi.fn() } as unknown as ExecutionContext,
      { ...env, ...options } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1],
    ).fetch(request);
    return { handle, get, getReadOnlySqlSnapshot, dispose };
  }
  it('accepts exact signed identity and returns an uncached snapshot, including signing-key fallback', async () => {
    const fixture = endpoint();
    const response = await fixture.handle(await signedRequest(), { MIGRATION_HMAC_SECRET: ' ', TOKEN_SIGNING_SECRET: secret });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ ok: true, snapshot });
    expect(fixture.getReadOnlySqlSnapshot).toHaveBeenCalledWith(expected);
    expect(fixture.dispose).toHaveBeenCalledOnce();
  });
  it('requires the staging-only key and fixture when staging verification is configured', async () => {
    const fixture = endpoint();
    const target = { ...expected, dispatchScriptName: 'dyn-verifier-fixture--verifyv2' };
    const stagingKey = 'synthetic-staging-only-verification-key';
    const staging = { READ_ONLY_VERIFICATION_STAGING: true, STAGING_READ_ONLY_VERIFICATION_HMAC_SECRET: stagingKey };
    expect((await fixture.handle(await signedRequest(target))).status).toBe(409);
    expect((await fixture.handle(await signedRequest(target), staging)).status).toBe(403);
    expect((await fixture.handle(await signedRequest(expected, Date.now(), stagingKey), staging)).status).toBe(409);
    expect(fixture.get).not.toHaveBeenCalled();
    expect((await fixture.handle(await signedRequest(target, Date.now(), stagingKey), staging)).status).toBe(200);
    expect(fixture.getReadOnlySqlSnapshot).toHaveBeenCalledExactlyOnceWith(target);
  });
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])('intercepts %s before any public app or supervisor call', async (method) => {
    const fixture = endpoint();
    const response = await fixture.handle(new Request('https://customer.camelai.app/__chiridion_migrate/verify-read', { method }));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(fixture.get).not.toHaveBeenCalled();
  });
  it.each(['dispatchScriptName', 'className', 'objectId', 'sourceHexId'] as const)('rejects a signed request altered in %s', async (field) => {
    const fixture = endpoint();
    const original = await signedRequest();
    const url = new URL(original.url);
    url.searchParams.set(field, field === 'sourceHexId' ? 'c'.repeat(64) : 'different');
    if (field === 'dispatchScriptName') url.searchParams.set(field, 'po-ack-validator--gmie6a');
    const response = await fixture.handle(new Request(url, original));
    expect(response.status).toBe(403);
    expect(fixture.get).not.toHaveBeenCalled();
  });
  it('rejects expired credentials and unsigned requests before supervisor lookup', async () => {
    const fixture = endpoint();
    expect((await fixture.handle(await signedRequest(expected, Date.now() - 10 * 60_000))).status).toBe(403);
    const signed = await signedRequest();
    expect((await fixture.handle(new Request(signed.url))).status).toBe(403);
    expect(fixture.get).not.toHaveBeenCalled();
  });
  it('rejects caller flags, duplicate fields, and non-opted apps', async () => {
    const fixture = endpoint();
    const signed = await signedRequest();
    const url = new URL(signed.url);
    url.searchParams.set('loadFacet', 'true');
    expect((await fixture.handle(new Request(url, signed))).status).toBe(400);
    url.searchParams.delete('loadFacet');
    url.searchParams.append('objectId', expected.objectId);
    expect((await fixture.handle(new Request(url, signed))).status).toBe(400);
    expect((await fixture.handle(await signedRequest({ ...expected, dispatchScriptName: 'other--tenant' }))).status).toBe(409);
    expect(fixture.get).not.toHaveBeenCalled();
  });
  it('reports unavailable destinations without exposing or logging their error', async () => {
    const fixture = endpoint();
    fixture.getReadOnlySqlSnapshot.mockRejectedValue(new Error(secret));
    const log = vi.spyOn(console, 'log');
    const error = vi.spyOn(console, 'error');
    const response = await fixture.handle(await signedRequest());
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain(secret);
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(fixture.dispose).toHaveBeenCalledOnce();
  });
});
