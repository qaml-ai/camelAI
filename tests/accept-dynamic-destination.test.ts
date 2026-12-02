import { webcrypto } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  acceptDynamicDestination,
  parseAcceptDestinationArgs,
  validateDestinationReceipt,
} from '../scripts/accept-dynamic-destination';
import { ENV_CONFIG, type Ctx } from '../scripts/complete-lazy-migrations';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, verifyMigrationSignature } from '../workers/dispatcher/src/dynamic/migration-protocol';
import { READ_ONLY_MIGRATION_DISPATCHER_ORIGINS } from '../workers/dispatcher/src/dynamic/read-only-verification-auth';
import { dynamicBundleObjectKey, dynamicCutoverPointerKey, dynamicDoAliasKey, dynamicDoHexRoutingKey } from '../workers/main/src/dynamic-worker-registry';

beforeAll(() => vi.stubGlobal('crypto', webcrypto));
afterAll(() => vi.unstubAllGlobals());

const SCRIPT = 'dyn-verifier-fixture--verifyv2';
const NAMESPACE = 'a'.repeat(32);
const HEX = 'b'.repeat(64);
const CLASS = 'AccountsCache';
const OBJECT = 'name:global';
const NOW = Date.parse('2026-12-02T22:00:00.000Z');
const HOUR = 60 * 60_000;
const SELECTION = { env: 'staging', script: SCRIPT } as const;
const ARGS = ['--env', SELECTION.env, '--script', SCRIPT, '--accept-destination', '--receipt', '/tmp/receipt.json'];

function snapshot(contentSha256: string) {
  return {
    version: 1,
    scope: 'declared-sql-columns',
    excludes: ['durable-object-kv', 'alarms', 'hidden-rowids'],
    tables: [{ name: 'cache', rowCount: 2, schemaSha256: 'c'.repeat(64), contentSha256 }],
  };
}

function makeReceipt(observedAt = new Date(NOW - HOUR).toISOString()) {
  return {
    ...SELECTION,
    version: 1,
    observedAt,
    sourceReadOnly: true,
    snapshotReadOnly: true,
    destinationStartup: 'normal-request-path',
    sqlMatches: false,
    cutoverAuthorized: false,
    instances: [{
      className: CLASS,
      namespaceId: NAMESPACE,
      sourceHexId: HEX,
      objectId: OBJECT,
      status: 'mismatch',
      sourceStable: true,
      source: snapshot('d'.repeat(64)),
      destination: snapshot('e'.repeat(64)),
      tables: [{ name: 'cache', sourceRows: 2, destinationRows: 2, matches: false }],
    }],
  };
}

describe('accept destination CLI selection', () => {
  it('defaults to a dry run and requires an explicit execute switch', () => {
    expect(parseAcceptDestinationArgs(ARGS, SCRIPT)).toMatchObject({ ...SELECTION, execute: false, receiptPath: '/tmp/receipt.json' });
    expect(parseAcceptDestinationArgs([...ARGS, '--execute', '--hmac-secret-file', '/tmp/hmac'], SCRIPT)).toMatchObject({
      ...SELECTION, execute: true, receiptPath: '/tmp/receipt.json', hmacSecretFile: '/tmp/hmac',
    });
  });

  it.each([
    ['missing operator opt-in', ARGS, ''],
    ['mismatching operator opt-in', ARGS, 'different-app'],
    ['missing exact script', ARGS.slice(0, 2).concat(ARGS.slice(4)), SCRIPT],
    ['missing explicit acceptance', ARGS.filter((arg) => arg !== '--accept-destination'), SCRIPT],
    ['missing receipt path', ARGS.slice(0, -1), SCRIPT],
    ['duplicate script', [...ARGS, '--script', SCRIPT], SCRIPT],
    ['unknown environment', ['--env', 'production', ...ARGS.slice(2)], SCRIPT],
    ['bulk selection', [...ARGS, '--all'], SCRIPT],
    ['contradictory execution flags', [...ARGS, '--dry-run', '--execute'], SCRIPT],
    ['unrecognized switch', [...ARGS, '--excute'], SCRIPT],
  ] as const)('refuses %s', (_label, argv, optIn) => {
    expect(() => parseAcceptDestinationArgs([...argv], optIn)).toThrow();
  });
});

describe('destination acceptance receipt', () => {
  it('accepts matching schemas with differing content hashes or row counts', () => {
    const receipt = makeReceipt();
    expect(validateDestinationReceipt(receipt, SELECTION, NOW)).toMatchObject(SELECTION);
    receipt.instances[0]!.destination.tables[0]!.rowCount = 3;
    receipt.instances[0]!.tables[0]!.destinationRows = 3;
    expect(validateDestinationReceipt(receipt, SELECTION, NOW)).toMatchObject(SELECTION);
  });

  it.each([
    ['unparseable', 'yesterday'],
    ['stale', new Date(NOW - 6 * HOUR - 1).toISOString()],
    ['future', new Date(NOW + HOUR).toISOString()],
  ])('refuses a %s observation time', (_label, observedAt) => {
    expect(() => validateDestinationReceipt(makeReceipt(observedAt), SELECTION, NOW)).toThrow();
  });

  it('binds the receipt to the exact environment and script', () => {
    const receipt = makeReceipt();
    expect(() => validateDestinationReceipt({ ...receipt, script: 'another--verifyv2' }, SELECTION, NOW)).toThrow();
    expect(() => validateDestinationReceipt({ ...receipt, env: 'prod' }, SELECTION, NOW)).toThrow();
  });

  it.each([
    ['missing verification', (receipt: ReturnType<typeof makeReceipt>) => ({ ...receipt, instances: [] })],
    ['an observation that permits source writes', (receipt: ReturnType<typeof makeReceipt>) => ({ ...receipt, sourceReadOnly: false })],
    ['an observation that permits destination snapshot writes', (receipt: ReturnType<typeof makeReceipt>) => ({ ...receipt, snapshotReadOnly: false })],
    ['a nonstandard destination startup', (receipt: ReturnType<typeof makeReceipt>) => ({ ...receipt, destinationStartup: 'probe-factory' })],
    ['a self-authorizing receipt', (receipt: ReturnType<typeof makeReceipt>) => ({ ...receipt, cutoverAuthorized: true })],
    ['unverifiable destination', (receipt: ReturnType<typeof makeReceipt>) => { receipt.instances[0]!.status = 'unverifiable'; }],
    ['unstable source snapshot', (receipt: ReturnType<typeof makeReceipt>) => { receipt.instances[0]!.sourceStable = false; }],
    ['different schema digest', (receipt: ReturnType<typeof makeReceipt>) => { receipt.instances[0]!.destination.tables[0]!.schemaSha256 = 'f'.repeat(64); }],
    ['invalid matching schema digests', (receipt: ReturnType<typeof makeReceipt>) => {
      receipt.instances[0]!.source.tables[0]!.schemaSha256 = 'invalid';
      receipt.instances[0]!.destination.tables[0]!.schemaSha256 = 'invalid';
    }],
    ['missing destination table', (receipt: ReturnType<typeof makeReceipt>) => { receipt.instances[0]!.destination.tables.length = 0; }],
    ['negative destination row count', (receipt: ReturnType<typeof makeReceipt>) => { receipt.instances[0]!.destination.tables[0]!.rowCount = -1; }],
    ['empty destination', (receipt: ReturnType<typeof makeReceipt>) => {
      receipt.instances[0]!.destination.tables[0]!.rowCount = 0;
      receipt.instances[0]!.tables[0]!.destinationRows = 0;
    }],
    ['only SQLite sequence bookkeeping', (receipt: ReturnType<typeof makeReceipt>) => {
      const item = receipt.instances[0]!;
      item.source.tables[0]!.name = 'sqlite_sequence';
      item.destination.tables[0]!.name = 'sqlite_sequence';
      item.tables[0]!.name = 'sqlite_sequence';
    }],
    ['duplicate source instance', (receipt: ReturnType<typeof makeReceipt>) => { receipt.instances.push(structuredClone(receipt.instances[0]!)); }],
  ] as const)('refuses %s', (_label, change) => {
    const receipt = makeReceipt();
    const changed = change(receipt) ?? receipt;
    expect(() => validateDestinationReceipt(changed, SELECTION, NOW)).toThrow();
  });
});

const ALIAS = dynamicDoAliasKey(SCRIPT, CLASS, HEX);
const POINTER = dynamicCutoverPointerKey(SCRIPT);
const MARKER = dynamicDoHexRoutingKey(SCRIPT);
const REGISTRY_KEY = `script:${SCRIPT}`;
const BUNDLE_SHA = 'b'.repeat(64);
const HMAC = 'fixture-hmac-secret';
const EMPTY_SOURCE_HEX = 'f'.repeat(64);
const REGISTRY = {
  runtime_mode: 'dynamic_migrating',
  do_classes: [CLASS],
  bundle_r2_key: dynamicBundleObjectKey(SCRIPT, BUNDLE_SHA),
  bundle_sha: BUNDLE_SHA,
  quota_tier: 'enterprise',
  is_public: true,
  org_id: 'fixture-org',
  org_slug: 'verifyv2',
  env_version: 2,
};

function fakeCloudflare(options: {
  changeStatus?: (objectId: string, status: Record<string, unknown>) => Record<string, unknown>;
  extraSource?: { id: string; hasStoredData: boolean };
  alias?: string;
  markerExists?: boolean;
  pointer?: Record<string, unknown>;
  pointerReadError?: number;
  pointerWriteError?: number;
  changeRegistry?: (reads: number) => Record<string, unknown>;
  optIn?: string;
} = {}) {
  const writes: Array<{ key: string; value: unknown }> = [];
  const methods: string[] = [];
  const statusReads: string[] = [];
  let registryReads = 0;
  let registry = REGISTRY;
  let pointer = options.pointer;
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const pathname = decodeURIComponent(url.pathname);
    const method = init?.method ?? 'GET';
    methods.push(method);
    if (pathname === '/__chiridion_migrate/status' && method === 'GET') {
      expect(url.origin).toBe(READ_ONLY_MIGRATION_DISPATCHER_ORIGINS.staging);
      expect(url.searchParams.get('view')).toBe('accept-destination');
      expect(url.searchParams.get('dispatchScriptName')).toBe(SCRIPT);
      expect(url.searchParams.get('className')).toBe(CLASS);
      const headers = new Headers(init?.headers);
      const objectId = url.searchParams.get('objectId')!;
      expect(await verifyMigrationSignature(HMAC, `accept-destination-status:${SCRIPT}:${CLASS}:${objectId}`,
        headers.get(MIGRATION_SIG_HEADER), headers.get(MIGRATION_TS_HEADER))).toBe(true);
      statusReads.push(objectId);
      const status = {
        ok: true,
        supervisorKey: `${SCRIPT}:${CLASS}:${objectId}`,
        acceptDestinationVersion: 1,
        state: objectId === OBJECT ? { status: 'migrated', legacyHexId: HEX } : null,
        tenantServed: objectId === OBJECT,
        hasCheckpoint: false,
        importInProgress: false,
        conflictHold: false,
        routeInProgress: false,
        alarmHeld: false,
        legacyRoute: null,
        hexRoute: null,
      };
      return Response.json(options.changeStatus?.(objectId, status) ?? status);
    }
    if (pathname.endsWith('/workers/durable_objects/namespaces') && method === 'GET') {
      return Response.json({ success: true, result: [{
        id: NAMESPACE, script: SCRIPT, class: CLASS, dispatch_namespace: ENV_CONFIG.staging.dispatchNamespace,
      }], result_info: { total_count: 1, per_page: 100 } });
    }
    if (pathname.endsWith(`/workers/durable_objects/namespaces/${NAMESPACE}/objects`) && method === 'GET') {
      if (url.searchParams.get('cursor') === 'remaining') {
        return Response.json({ success: true, result: [options.extraSource], result_info: {} });
      }
      return Response.json({ success: true, result: [{ id: HEX, hasStoredData: true }],
        result_info: options.extraSource ? { cursor: 'remaining' } : {} });
    }
    if (pathname.includes('/storage/kv/') && pathname.endsWith('/keys') && method === 'GET') {
      expect(url.searchParams.get('prefix')).toBe(`do_alias:${SCRIPT}:`);
      return Response.json({ success: true, result: [{ name: ALIAS }], result_info: {} });
    }
    if (pathname.endsWith(`/values/${ALIAS}`) && method === 'GET') {
      return new Response(options.alias ?? OBJECT);
    }
    if (pathname.endsWith(`/values/${REGISTRY_KEY}`)) {
      if (method === 'GET') return Response.json(options.changeRegistry?.(++registryReads) ?? registry);
      if (method === 'PUT') {
        registry = JSON.parse(init!.body as string) as typeof REGISTRY;
        writes.push({ key: REGISTRY_KEY, value: registry });
        return new Response(null);
      }
    }
    if (pathname.endsWith(`/objects/${MARKER}`) && method === 'GET') {
      return new Response(null, { status: options.markerExists ? 200 : 404 });
    }
    if (pathname.endsWith(`/objects/${POINTER}`)) {
      if (method === 'GET') {
        if (options.pointerReadError) return new Response(null, { status: options.pointerReadError });
        return pointer ? Response.json(pointer, { headers: { ETag: '"fixture-etag"' } }) : new Response(null, { status: 404 });
      }
      if (method === 'PUT') {
        const value = JSON.parse(init!.body as string) as Record<string, unknown>;
        writes.push({ key: POINTER, value });
        if (options.pointerWriteError) return new Response(null, { status: options.pointerWriteError });
        pointer = value;
        return new Response(null);
      }
    }
    throw new Error(`Unexpected request ${method} ${pathname}`);
  });
  const ctx: Ctx = {
    env: SELECTION.env,
    apiToken: 'fixture-token',
    hmacSecret: HMAC,
    enterpriseScript: options.optIn ?? SCRIPT,
    fetcher: fetcher as typeof fetch,
    log: vi.fn(),
  };
  return { ctx, writes, methods, statusReads };
}

function freshReceipt() {
  return makeReceipt(new Date(Date.now() - 1_000).toISOString());
}

describe('accepting an already serving Dynamic destination', () => {
  it('checks the destination, bare name and legacy hex with read-only calls in a dry run', async () => {
    const { ctx, methods, statusReads, writes } = fakeCloudflare();
    const plan = await acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), false);
    expect(plan).toMatchObject({
      action: 'dry_run',
      flipped: false,
      runtimeMode: { from: 'dynamic_migrating', to: 'dynamic' },
      r2Pointer: { key: POINTER, action: 'absent' },
      instances: [{ objectId: OBJECT, sqlMatches: false, tables: [{ name: 'cache', sourceRows: 2, destinationRows: 2, matches: false }] }],
    });
    expect(new Set(statusReads)).toEqual(new Set([OBJECT, 'global', HEX]));
    expect(new Set(methods)).toEqual(new Set(['GET']));
    expect(writes).toEqual([]);
  });

  it('uses only the existing KV registry record when the R2 pointer is absent', async () => {
    const { ctx, methods, writes } = fakeCloudflare();
    await acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true);
    expect(new Set(methods)).toEqual(new Set(['GET', 'PUT']));
    expect(writes).toEqual([{ key: REGISTRY_KEY, value: { ...REGISTRY, runtime_mode: 'dynamic' } }]);
  });

  it('preserves registry and pointer fields and publishes an existing pointer first', async () => {
    const pointer = { ...REGISTRY, source: 'fixture' };
    const { ctx, writes } = fakeCloudflare({ pointer });
    await acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true);
    expect(writes).toEqual([
      { key: POINTER, value: { ...pointer, runtime_mode: 'dynamic' } },
      { key: REGISTRY_KEY, value: { ...REGISTRY, runtime_mode: 'dynamic' } },
    ]);
  });

  it('resumes from a matching pointer already published as Dynamic', async () => {
    const { ctx, writes } = fakeCloudflare({ pointer: { ...REGISTRY, runtime_mode: 'dynamic' } });
    await acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true);
    expect(writes).toEqual([{ key: REGISTRY_KEY, value: { ...REGISTRY, runtime_mode: 'dynamic' } }]);
  });

  it('accepts a settled hex route whose served owner is the verified destination', async () => {
    const { ctx, writes } = fakeCloudflare({
      changeStatus: (objectId, status) => {
        if (objectId === HEX) return { ...status, hexRoute: { objectId: OBJECT, claimedName: OBJECT, served: true } };
        if (objectId === OBJECT) return { ...status, legacyRoute: { objectId: OBJECT, hexId: HEX } };
        return status;
      },
    });
    await acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true);
    expect(writes).toEqual([{ key: REGISTRY_KEY, value: { ...REGISTRY, runtime_mode: 'dynamic' } }]);
  });

  it('rechecks physical status on execute after a successful dry run', async () => {
    let checkpointAppeared = false;
    const { ctx, writes } = fakeCloudflare({
      changeStatus: (objectId, status) => objectId === OBJECT ? { ...status, hasCheckpoint: checkpointAppeared } : status,
    });
    const receipt = freshReceipt();
    await expect(acceptDynamicDestination(ctx, SCRIPT, receipt, false)).resolves.toMatchObject({ flipped: false });
    checkpointAppeared = true;
    await expect(acceptDynamicDestination(ctx, SCRIPT, receipt, true)).rejects.toThrow('checkpoint');
    expect(writes).toEqual([]);
  });

  it('refuses a receipt that expires during preflight before publishing', async () => {
    let now = NOW;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { ctx, writes } = fakeCloudflare({ changeStatus: (_id, status) => { now = NOW + 2_000; return status; } });
    const receipt = makeReceipt(new Date(NOW - 6 * HOUR + 1_000).toISOString());
    try {
      await expect(acceptDynamicDestination(ctx, SCRIPT, receipt, true)).rejects.toThrow('last 6 hours');
      expect(writes).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['old status endpoint', OBJECT, { acceptDestinationVersion: undefined }],
    ['wrong supervisor identity', OBJECT, { supervisorKey: 'other-app' }],
    ['no tenant work admitted', OBJECT, { tenantServed: false }],
    ['wrong legacy identity', OBJECT, { state: { status: 'migrated', legacyHexId: 'f'.repeat(64) } }],
    ['in-progress migration state', OBJECT, { state: { status: 'in_progress', legacyHexId: HEX } }],
    ['destination checkpoint', OBJECT, { hasCheckpoint: true }],
    ['in-flight import on the legacy identity', HEX, { importInProgress: true }],
    ['conflict hold on an older bare-name identity', 'global', { conflictHold: true }],
    ['pending legacy routing on the hex coordinator', HEX, { routeInProgress: true }],
    ['pending legacy hex claim', HEX, { hexRoute: { objectId: OBJECT, served: false } }],
    ['destination alarm hold', OBJECT, { alarmHeld: true }],
  ] as const)('refuses %s before any write', async (_label, targetId, patch) => {
    const { ctx, writes } = fakeCloudflare({
      changeStatus: (objectId, status) => objectId === targetId ? { ...status, ...patch } : status,
    });
    await expect(acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true)).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  it.each([
    ['a nonmatching alias', { alias: 'name:other' }],
    ['an extra stored source on the next inventory page', { extraSource: { id: EMPTY_SOURCE_HEX, hasStoredData: true } }],
    ['a retained hex-routing marker', { markerExists: true }],
    ['an unavailable R2 pointer read', { pointerReadError: 503 }],
    ['a pointer that identifies a different deployment', { pointer: { ...REGISTRY, bundle_r2_key: 'different-bundle' } }],
    ['a changed registry', { changeRegistry: (reads: number) => reads === 1 ? REGISTRY : { ...REGISTRY, env_version: 3 } }],
  ] as const)('refuses %s before any write', async (_label, options) => {
    const { ctx, writes } = fakeCloudflare(options);
    await expect(acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true)).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  it('refuses before network calls without the exact matching opt-in', async () => {
    const { ctx, methods } = fakeCloudflare({ optIn: 'other-app' });
    await expect(acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true)).rejects.toThrow();
    expect(methods).toEqual([]);
  });

  it('checks empty source objects for pending destination work even though they have no receipt', async () => {
    const { ctx, statusReads, writes } = fakeCloudflare({
      extraSource: { id: EMPTY_SOURCE_HEX, hasStoredData: false },
      changeStatus: (objectId, status) => objectId === EMPTY_SOURCE_HEX ? { ...status, hasCheckpoint: true } : status,
    });
    await expect(acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true)).rejects.toThrow('checkpoint');
    expect(statusReads).toContain(EMPTY_SOURCE_HEX);
    expect(writes).toEqual([]);
  });

  it('does not update KV if the existing R2 pointer fails to publish', async () => {
    const { ctx, writes } = fakeCloudflare({ pointer: REGISTRY, pointerWriteError: 503 });
    await expect(acceptDynamicDestination(ctx, SCRIPT, freshReceipt(), true)).rejects.toThrow();
    expect(writes.map(({ key }) => key)).toEqual([POINTER]);
  });
});
