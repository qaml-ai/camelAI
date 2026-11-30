import { describe, expect, it, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  canFlip,
  isImportDone,
  isUnaddressable,
  enterpriseScriptOptIn,
  mapLimit,
  resolveInstance,
  scanBundleSource,
  postImport,
  main,
  executeApp,
  planApp,
  summarizeInstances,
  verifyCompletion,
  type AppPlan,
  type Ctx,
  type PendingInstance,
  type CompletionStatus,
  type InstanceResolution,
  type ImportOutcome,
} from '../scripts/complete-lazy-migrations';
import { refreshLazyShim } from '../scripts/lib/refresh-lazy-shim';
import { verifyMigrationSignature, MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER } from '../workers/dispatcher/src/dynamic/migration-protocol';

vi.mock('../scripts/lib/refresh-lazy-shim', async (importOriginal) => ({
  ...await importOriginal<typeof import('../scripts/lib/refresh-lazy-shim')>(),
  refreshLazyShim: vi.fn(async () => 'already_current'),
}));
beforeEach(() => vi.clearAllMocks());

const HEX = 'a'.repeat(64);
const noName = scanBundleSource('env.DO.get(env.DO.newUniqueId())');
const CHECKED_BINDINGS = { FIRST: 'ns-a', SECOND: 'ns-b' };
const BINDING_FINGERPRINT = createHash('sha256')
  .update(JSON.stringify(Object.entries(CHECKED_BINDINGS).sort(([left], [right]) => left.localeCompare(right))))
  .digest('hex');

function unaddressableOutcome(hexId = HEX): ImportOutcome {
  return {
    ok: false, status: 'unaddressable', errorCode: 'WFP_HEX_UNADDRESSABLE',
    retryable: false, phase: 'routing', sourceHttpStatus: 400, shimVersion: 4,
    unaddressableEvidence: {
      kind: 'namespace_id_rejected',
      hexHash: createHash('sha256').update(hexId.toLowerCase()).digest('hex'),
      bindingsChecked: 2,
      bindingFingerprint: BINDING_FINGERPRINT,
    },
  };
}

function unaddressableResponse(hexId = HEX): Response {
  return Response.json({
    ok: false, errorCode: 'WFP_HEX_UNADDRESSABLE', retryable: false, phase: 'routing',
    shimVersion: 4, unaddressableEvidence: unaddressableOutcome(hexId).unaddressableEvidence,
    errorName: 'TypeError', error: 'private-upstream-message',
  }, { status: 502, headers: { 'X-Chiridion-Shim-Source-Status': '400' } });
}

describe('scanBundleSource', () => {
  it('detects static and dynamic idFromName', () => {
    const s = scanBundleSource(`ns.idFromName("room"); ns.getByName(userId); ns.idFromName('x')`);
    expect(s.usesIdFromName).toBe(true);
    expect(s.dynamicNames).toBe(true);
    expect(s.staticNames).toEqual(['name:room', 'name:x']);
  });
  it('reports no names for unique-id apps', () => {
    expect(noName).toEqual({ usesIdFromName: false, staticNames: [], dynamicNames: false });
  });
});

describe('resolveInstance', () => {
  it('prefers the alias target', () => {
    expect(resolveInstance(HEX, 'name:a', noName, new Map())).toEqual({ kind: 'aliased', objectId: 'name:a' });
  });
  it('uses hex only when the app never calls idFromName', () => {
    expect(resolveInstance(HEX, null, noName, new Map())).toEqual({ kind: 'hex', objectId: HEX });
  });
  it('uses coordinated pending-by-hex imports for unknown dynamic names', () => {
    const scan = scanBundleSource('ns.idFromName(id)');
    expect(resolveInstance(HEX, null, scan, new Map())).toEqual({
      kind: 'hex_pending', objectId: HEX, reason: 'app uses dynamic idFromName; instance name unknown',
    });
  });
  it('also imports instances not reached by known static names', () => {
    expect(resolveInstance(HEX, null, scanBundleSource('ns.idFromName("static")'), new Map())).toEqual({
      kind: 'hex_pending', objectId: HEX, reason: 'instance not reachable through its static names',
    });
    expect(resolveInstance(HEX, null, noName, new Map([[HEX, 'name:static']]))).toEqual({
      kind: 'aliased', objectId: 'name:static',
    });
  });
});

describe('canFlip', () => {
  const ok = { ok: true, status: 'migrated' };
  const hex: InstanceResolution = { kind: 'hex', objectId: HEX };
  it('never flips a dynamic app', () => {
    expect(canFlip({ runtimeMode: 'dynamic', instances: [] }).flip).toBe(false);
  });
  it('flips when all done, including zero instances', () => {
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [] }).flip).toBe(true);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex, outcome: ok }] }).flip).toBe(true);
  });
  it('does not flip on unresolved, failed, in_progress or not-run instances', () => {
    const un: InstanceResolution = { kind: 'unresolved', reason: 'x' };
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: un }] }).flip).toBe(false);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex, outcome: { ok: false, error: 'e' } }] }).flip).toBe(false);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex, outcome: { ok: true, status: 'in_progress' } }] }).flip).toBe(false);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex }] }).flip).toBe(false);
  });
  it('treats already_migrated and empty as done', () => {
    expect(isImportDone({ ok: true, status: 'already_migrated' })).toBe(true);
    expect(isImportDone({ ok: true, status: 'empty' })).toBe(true);
  });
  it('excludes only proven unaddressable listed hexes without calling them migrated', () => {
    const outcome = unaddressableOutcome();
    expect(isImportDone(outcome)).toBe(false);
    expect(isUnaddressable(outcome, HEX)).toBe(true);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [
      { resolution: hex, hexId: HEX, outcome },
      { resolution: hex, hexId: 'b'.repeat(64), outcome: ok },
    ] }).flip).toBe(true);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex, outcome }] }).flip).toBe(false);
  });
  it.each([
    ['old identity error', { errorCode: 'WFP_IDENTITY_INVALID' }],
    ['shim not ready', { errorCode: 'IMPORT_SHIM_NOT_READY' }],
    ['class mismatch', { errorCode: 'WFP_HEX_CLASS_MISMATCH' }],
    ['old shim', { shimVersion: 3 }],
    ['wrong phase', { phase: 'freeze' }],
    ['no source status', { sourceHttpStatus: undefined }],
    ['server failure', { sourceHttpStatus: 503 }],
    ['retryable rejection', { retryable: true }],
    ['no evidence', { unaddressableEvidence: undefined }],
    ['wrong hex proof', { unaddressableEvidence: unaddressableOutcome('b'.repeat(64)).unaddressableEvidence }],
    ['no bindings checked', { unaddressableEvidence: { ...unaddressableOutcome().unaddressableEvidence!, bindingsChecked: 0 } }],
    ['no binding fingerprint', { unaddressableEvidence: { ...unaddressableOutcome().unaddressableEvidence!, bindingFingerprint: '' } }],
  ])('keeps %s blocking completion', (_label, override) => {
    const outcome = { ...unaddressableOutcome(), ...override } as ImportOutcome;
    expect(isUnaddressable(outcome, HEX)).toBe(false);
    expect(canFlip({ runtimeMode: 'dynamic_migrating', instances: [{ resolution: hex, hexId: HEX, outcome }] }).flip).toBe(false);
  });
});

describe('mapLimit', () => {
  it('bounds concurrency', async () => {
    let live = 0;
    let peak = 0;
    await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5));
      live -= 1;
    });
    expect(peak).toBe(3);
  });
});

import { isExcludedApp } from '../scripts/complete-lazy-migrations';
describe('isExcludedApp', () => {
  it('excludes the held SECLOCK app, enterprise orgs and enterprise tier', () => {
    expect(isExcludedApp('freight-analyzer--gmie6a', {})).toBe(true);
    expect(isExcludedApp('x--gmie6a', {})).toBe(true);
    expect(isExcludedApp('x--zzzzzz', { quota_tier: 'enterprise' })).toBe(true);
    expect(isExcludedApp('x--zzzzzz', { quota_tier: 'pro' })).toBe(false);
  });
  it('allows only the exact opted-in enterprise script, including protected slugs', () => {
    const selected = 'accounts-by-state--gmie6a';
    expect(isExcludedApp(selected, { quota_tier: 'enterprise' }, selected)).toBe(false);
    expect(isExcludedApp('po-ack-validator--gmie6a', { quota_tier: 'enterprise' }, selected)).toBe(true);
    expect(isExcludedApp('x--zzzzzz', { quota_tier: 'pro' }, selected)).toBe(true);
    expect(isExcludedApp('bq-agent--rubicon9-c7c', {}, 'bq-agent--rubicon9-c7c')).toBe(false);
    expect(isExcludedApp('x--other-enterprise', { quota_tier: 'ENTERPRISE' }, 'x--other-enterprise')).toBe(false);
  });
  it('never opts in the held freight analyzer, even with an exact match', () => {
    expect(isExcludedApp('freight-analyzer--gmie6a', {}, 'freight-analyzer--gmie6a')).toBe(true);
  });
  it('keeps the existing internal-team opt-in separate from protected customer orgs', () => {
    vi.stubEnv('COMPLETE_INTERNAL_TEAM_ORGS', '1');
    try {
      expect(isExcludedApp('x--camelai-team-d9e', { quota_tier: 'enterprise' })).toBe(false);
      expect(isExcludedApp('x--gmie6a', { quota_tier: 'enterprise' })).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('enterpriseScriptOptIn', () => {
  const selected = 'accounts-by-state--gmie6a';
  it('requires both the environment and the exact selected script', () => {
    expect(enterpriseScriptOptIn({ all: false, script: selected }, '')).toBeUndefined();
    expect(enterpriseScriptOptIn({ all: false, script: selected }, selected)).toBe(selected);
  });
  it.each([
    { all: true },
    { all: true, script: selected },
    { all: false },
    { all: false, script: 'po-ack-validator--gmie6a' },
    { all: false, script: `${selected} ` },
  ])('refuses broad or mismatched selection %j', (opts) => {
    expect(() => enterpriseScriptOptIn(opts, selected)).toThrow('exactly matching --script');
  });
});

const script = 'test--acme';
const shard = { dispatchScriptName: script, className: 'Counter', objectId: HEX, orgId: 'org-test' };
function completedStatus(hexId = HEX): CompletionStatus {
  return {
    ok: true, hexRoutingVersion: 1, state: { status: 'migrated', legacyHexId: hexId }, checkpoint: null,
    verification: {
      startedAt: 1, completedAt: 2,
      source: { tableCounts: { counter: 3 }, kvCount: 2, sqliteSequence: [{ name: 'counter', seq: 9 }], autoIncrementTables: ['counter'], alarmMs: 100 },
      target: { tableCounts: { counter: 3 }, kvCount: 2, sqliteSequence: [{ name: 'counter', seq: 9 }], integrityOk: true, alarmMs: 101 },
    },
  };
}
function context(fetcher: typeof fetch, extras: Partial<Ctx> = {}): Ctx {
  return { env: 'staging', apiToken: 'test-api-token', hmacSecret: 'test-signing-secret', fetcher, log: vi.fn(), ...extras };
}
function pending(hexId: string, resolution: InstanceResolution): PendingInstance {
  return { className: 'Counter', namespaceId: 'ns-test', hexId, resolution, bytes: null, estimatedRowsWritten: null };
}
function appPlan(instances: PendingInstance[]): AppPlan {
  return { script, orgId: shard.orgId, classes: ['Counter'], instances, scan: scanBundleSource('ns.idFromName(id)'), summary: summarizeInstances(instances) };
}

function unaddressableExecution(options: {
  probeResponse?: (call: number, hexId: string) => Response;
  reviewStatus?: number;
  settingsMismatch?: boolean;
} = {}) {
  const rejectedHex = 'b'.repeat(64);
  const plan = appPlan([
    pending(HEX, { kind: 'aliased', objectId: 'name:static' }),
    pending(rejectedHex, { kind: 'hex_pending', objectId: rejectedHex, reason: 'unknown name' }),
  ]);
  const events: string[] = [];
  const reviews: Array<{ key: string; body: Record<string, unknown> }> = [];
  let probes = 0;
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname.endsWith('/status')) {
      return Response.json(completedStatus(url.searchParams.get('objectId') === rejectedHex ? rejectedHex : HEX));
    }
    if (url.pathname.endsWith('/import')) {
      const body = JSON.parse(init!.body as string);
      if (body.objectId === rejectedHex) return Response.json({
        ok: false, errorCode: 'WFP_IDENTITY_INVALID', phase: 'routing', retryable: false,
      }, { status: 500 });
      return Response.json({ ok: true, status: 'migrated', hexId: HEX });
    }
    if (url.pathname.endsWith('/shim-read')) {
      events.push('probe');
      expect(url.searchParams.get('op')).toBe('resolve-id');
      expect(url.searchParams.get('objectId')).toBe(rejectedHex);
      return options.probeResponse?.(++probes, rejectedHex) ?? unaddressableResponse(rejectedHex);
    }
    if (url.pathname.endsWith(`/scripts/${script}/settings`)) {
      events.push('settings');
      return Response.json({ result: { bindings: [
        { type: 'durable_object_namespace', name: 'FIRST', namespace_id: options.settingsMismatch ? 'ns-changed' : CHECKED_BINDINGS.FIRST },
        { type: 'durable_object_namespace', name: 'SECOND', namespace_id: CHECKED_BINDINGS.SECOND },
      ] } });
    }
    if (url.pathname.includes('/storage/kv/')) {
      if (init?.method === 'PUT') {
        const key = decodeURIComponent(url.pathname.split('/values/')[1]!);
        if (key.startsWith('dynamic-do-unaddressable:')) {
          events.push('review');
          reviews.push({ key, body: JSON.parse(init.body as string) });
          return new Response(null, { status: options.reviewStatus ?? 200 });
        }
        events.push('registry_flip');
        return new Response(null, { status: 200 });
      }
      return Response.json({ runtime_mode: 'dynamic_migrating' });
    }
    if (url.pathname.includes('/r2/')) {
      return init?.method === 'PUT'
        ? new Response(null, { status: 200 })
        : Response.json({ runtime_mode: 'dynamic_migrating' });
    }
    throw new Error(`Unexpected synthetic request ${url.pathname}`);
  });
  return { plan, rejectedHex, events, reviews, fetcher, ctx: context(fetcher as typeof fetch) };
}

describe('completion verification', () => {
  it('checks durable counts, integrity, sequences and restored alarm without inspecting later live state', () => {
    expect(verifyCompletion(completedStatus(), false)).toBe('verified');
    const bad = completedStatus();
    bad.verification!.target.sqliteSequence[0]!.seq = 8;
    expect(() => verifyCompletion(bad, false)).toThrow('sqlite_sequence');
    bad.verification!.target.sqliteSequence[0]!.seq = 9;
    bad.verification!.target.integrityOk = false;
    expect(() => verifyCompletion(bad, false)).toThrow('verification receipt');
    const badAlarm = completedStatus();
    badAlarm.verification!.target.alarmMs = null;
    expect(() => verifyCompletion(badAlarm, false)).toThrow('alarm');
  });
  it('preserves legacy terminal imports, accepts verified empty markers and rejects native or incomplete state', () => {
    const legacy = completedStatus();
    legacy.verification = null;
    expect(verifyCompletion(legacy, true)).toBe('legacy_terminal');
    expect(() => verifyCompletion(legacy, false)).toThrow('no verification receipt');
    legacy.state!.status = 'empty';
    expect(verifyCompletion(legacy, false)).toBe('verified');
    legacy.state!.status = 'native';
    expect(() => verifyCompletion(legacy, true)).toThrow('not durably complete');
  });
  it('allows an untouched AUTOINCREMENT table with no sequence on either side and rejects target-only rows', () => {
    const status = completedStatus();
    status.verification!.source.sqliteSequence = [];
    status.verification!.target.sqliteSequence = [];
    expect(verifyCompletion(status, false)).toBe('verified');
    status.verification!.target.sqliteSequence = [{ name: 'counter', seq: 1 }];
    expect(() => verifyCompletion(status, false)).toThrow('sqlite_sequence');
  });
});

describe('postImport', () => {
  it('preflights hex capability, resumes bounded calls without force, and verifies terminal state', async () => {
    const calls: Array<{ url: URL; init?: RequestInit }> = [];
    let imports = 0;
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      calls.push({ url, init });
      if (url.pathname.endsWith('/status')) return Response.json(completedStatus());
      return Response.json({ ok: true, status: ++imports === 1 ? 'in_progress' : 'migrated', hexId: HEX });
    });
    expect(await postImport(context(fetcher as typeof fetch), { ...shard, pendingByHex: true })).toEqual({
      ok: true, status: 'migrated', hexId: HEX, verification: 'verified',
    });
    const posts = calls.filter((c) => c.init?.method === 'POST');
    expect(posts.map((c) => JSON.parse(c.init!.body as string))).toEqual([
      { ...shard, pendingByHex: true, resume: false, budgetMs: 20_000 },
      { ...shard, pendingByHex: true, resume: true, budgetMs: 20_000 },
    ]);
    for (const call of calls) {
      const headers = new Headers(call.init?.headers);
      const target = call.url.pathname.endsWith('/status') ? `status:${script}:Counter:${HEX}` : '/__chiridion_migrate/import';
      expect(await verifyMigrationSignature('test-signing-secret', target, headers.get(MIGRATION_SIG_HEADER), headers.get(MIGRATION_TS_HEADER))).toBe(true);
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    }
  });
  it('fails before import on old dispatcher capability and never logs an upstream error body', async () => {
    const old = vi.fn(async () => Response.json({ ...completedStatus(), hexRoutingVersion: undefined }));
    expect(await postImport(context(old as typeof fetch), { ...shard, pendingByHex: true })).toMatchObject({ ok: false });
    expect(old).toHaveBeenCalledTimes(1);
    const failed = vi.fn(async () => Response.json({ ok: false, error: 'secret-marker' }, { status: 500 }));
    const result = await postImport(context(failed as typeof fetch), shard);
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ errorCode: 'IMPORT_UNKNOWN', retryable: true, phase: 'import', httpStatus: 500 });
    expect(JSON.stringify(result)).not.toContain('secret-marker');
  });
  it('preserves canonical failure metadata while replacing an untrusted upstream message', async () => {
    const fetcher = vi.fn(async () => Response.json({
      ok: false, error: 'secret-marker', errorCode: 'IMPORT_SHIM_NOT_READY',
      retryable: false, phase: 'freeze', retryAfterSeconds: 7,
    }, { status: 503 }));
    const result = await postImport(context(fetcher as typeof fetch), shard);
    expect(result).toMatchObject({
      ok: false, errorCode: 'IMPORT_SHIM_NOT_READY', retryable: true,
      phase: 'freeze', httpStatus: 503, retryAfterSeconds: 7,
    });
    expect(JSON.stringify(result)).not.toContain('secret-marker');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each([
    ['TypeError', 'TypeError'],
    ['private-error-class', 'UnknownError'],
  ])('logs the sanitized freeze body and preserves safe metadata for %s', async (upstreamName, expectedName) => {
    const fetcher = vi.fn(async () => Response.json({
      ok: false, error: 'private-upstream-error', errorCode: 'WFP_FREEZE_STORAGE_FAILED',
      errorName: upstreamName, phase: 'storage', sourceHttpStatus: 503,
      responseKind: 'coded_json', shimVersion: 3, privateField: 'private-top-level-field',
      sourceBody: {
        ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED', reason: 'private-upstream-reason',
        errorName: upstreamName, phase: 'storage', retryable: false, shimVersion: 3,
        privateField: 'private-nested-field', stack: 'private-stack',
      },
    }, { status: 503 }));
    const ctx = context(fetcher as typeof fetch);
    const result = await postImport(ctx, shard);
    expect(result).toMatchObject({
      ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED', retryable: true,
      errorName: expectedName, phase: 'storage', httpStatus: 503, sourceHttpStatus: 503,
      responseKind: 'coded_json', shimVersion: 3,
      sourceBody: {
        ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED', retryable: true,
        reason: 'The legacy freeze marker could not be saved.',
        errorName: expectedName, phase: 'storage', shimVersion: 3,
      },
    });
    expect(ctx.log).toHaveBeenCalledWith({
      event: 'import_error_body', script: shard.dispatchScriptName,
      className: shard.className, objectId: shard.objectId, httpStatus: 503, body: result,
    });
    expect(JSON.stringify(result)).not.toContain('private-');
    expect(JSON.stringify(vi.mocked(ctx.log).mock.calls)).not.toContain('private-');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('classifies legacy conflict messages without retaining raw response data', async () => {
    const fetcher = vi.fn(async () => Response.json({
      ok: false, error: 'Cannot replace an active hex destination with existing named state',
      supervisorKey: 'secret-marker',
    }, { status: 500 }));
    const result = await postImport(context(fetcher as typeof fetch), shard);
    expect(result).toMatchObject({ ok: false, errorCode: 'LEGACY_ACTIVE_STATE_CONFLICT', httpStatus: 500 });
    expect(result.error).not.toBe('Cannot replace an active hex destination with existing named state');
    expect(JSON.stringify(result)).not.toContain('secret-marker');
  });
  it('cancels oversized bodies without reading the remainder or waiting for producer cancellation', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new TextEncoder().encode('secret-marker'.padEnd(8 * 1024 + 1, 'x')));
    });
    const response = new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), { status: 500 });
    const text = vi.spyOn(response, 'text');
    const result = await postImport(context(vi.fn(async () => response) as typeof fetch), shard);
    expect(result).toMatchObject({
      ok: false, errorCode: 'IMPORT_RESPONSE_TOO_LARGE', phase: 'response', httpStatus: 500,
    });
    expect(pull).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(text).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('secret-marker');
  });
  it.each([
    { body: '<html>secret-marker</html>', code: 'IMPORT_MALFORMED_RESPONSE' },
    { body: `"${'é'.repeat(5000)}"`, code: 'IMPORT_RESPONSE_TOO_LARGE' },
  ])('safely reports malformed or byte-oversized import replies ($code)', async ({ body, code }) => {
    const result = await postImport(context(vi.fn(async () => new Response(body, { status: 500 })) as typeof fetch), shard);
    expect(result).toMatchObject({ ok: false, errorCode: code, phase: 'response', httpStatus: 500 });
    expect(JSON.stringify(result)).not.toContain('secret-marker');
  });
  it('accepts valid 200 OK JSON import replies larger than 8 KiB up to 512 KiB', async () => {
    const largeOkBody = JSON.stringify({
      ok: true,
      status: 'migrated',
      hexId: HEX,
      padding: 'x'.repeat(24 * 1024),
    });
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) =>
      init?.method === 'POST'
        ? new Response(largeOkBody, { status: 200, headers: { 'Content-Type': 'application/json' } })
        : Response.json(completedStatus()),
    );
    const result = await postImport(context(fetcher as typeof fetch), shard);
    expect(result).toMatchObject({ ok: true, status: 'migrated', hexId: HEX, verification: 'verified' });
  });
  it('rejects 200 OK JSON import replies exceeding 512 KiB', async () => {
    const oversizedOkBody = JSON.stringify({
      ok: true,
      status: 'migrated',
      hexId: HEX,
      padding: 'x'.repeat(512 * 1024 + 1024),
    });
    const result = await postImport(
      context(vi.fn(async () => new Response(oversizedOkBody, { status: 200 })) as typeof fetch),
      shard,
    );
    expect(result).toMatchObject({ ok: false, errorCode: 'IMPORT_RESPONSE_TOO_LARGE', phase: 'response', httpStatus: 200 });
  });
  it('reports transport failures with a safe resumable error', async () => {
    const fetcher = vi.fn(async () => { throw new Error('secret-marker'); });
    const result = await postImport(context(fetcher as typeof fetch), shard);
    expect(result).toMatchObject({ ok: false, errorCode: 'IMPORT_NETWORK_ERROR', retryable: true, phase: 'transport' });
    expect(JSON.stringify(result)).not.toContain('secret-marker');
  });
  it('does not import again when an already-migrated legacy shard lacks a receipt', async () => {
    const legacy = completedStatus();
    legacy.verification = null;
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => Response.json(init?.method === 'POST'
      ? { ok: true, status: 'already_migrated', hexId: HEX } : legacy));
    expect(await postImport(context(fetcher as typeof fetch), shard)).toMatchObject({ ok: true, verification: 'legacy_terminal' });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });
});

describe('planning and execution', () => {
  it('dry planning only reads and reports partial byte coverage and source-row costs explicitly', async () => {
    const second = 'b'.repeat(64);
    const calls: Array<{ url: URL; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      calls.push({ url, init });
      if (url.pathname.endsWith('/objects')) return Response.json({ result: [{ id: HEX, storageSizeBytes: 123 }, { id: second }] });
      if (url.pathname.includes('/storage/kv/')) return new Response(null, { status: 404 });
      if (url.pathname.endsWith('/status')) return Response.json(completedStatus());
      if (url.searchParams.get('op') === 'resolve-id') return Response.json({ ok: true, hexId: url.searchParams.get('objectId') });
      if (url.searchParams.get('op') === 'verify-counts') return Response.json({ ok: true, tableCounts: { items: 10 }, kvCount: 2 });
      throw new Error('Unexpected test request');
    });
    const plan = await planApp(context(fetcher as typeof fetch, { estimateRows: true }), script, {}, [{ id: 'ns-test', script, class: 'Counter' }]);
    expect(plan.summary).toMatchObject({
      instances: 2, hexImportable: 2, resolvable: 0, bytes: null, knownBytes: 123, instancesWithBytes: 1,
      estimatedRowsWritten: 24, estimatedRowsWrittenCostUsd: 24 / 1_000_000,
    });
    expect(plan.readiness).toEqual({ dispatcher: true, shimResolveId: true });
    expect(calls.every((call) => !call.init?.method || call.init.method === 'GET')).toBe(true);
    expect(refreshLazyShim).not.toHaveBeenCalled();
  });
  it('keeps estimates unknown when source counts are not available', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => new URL(String(input)).pathname.endsWith('/objects')
      ? Response.json({ result: [{ id: HEX }] }) : new Response(null, { status: 404 }));
    const plan = await planApp(context(fetcher as typeof fetch, { estimateRows: true, hmacSecret: '' }), script, {}, [{ id: 'ns-test', script, class: 'Counter' }]);
    expect(plan.summary).toMatchObject({ estimatedRowsWritten: null, estimatedRowsWrittenCostUsd: null, bytes: null });
    expect(plan.instances[0]!.estimateError).toContain('MIGRATION_HMAC_SECRET');
  });
  it('flips mixed named, hex and hex-pending instances only after all imports and durable rechecks', async () => {
    const b = 'b'.repeat(64);
    const c = 'c'.repeat(64);
    const plan = appPlan([
      pending(HEX, { kind: 'aliased', objectId: 'name:static' }),
      pending(b, { kind: 'hex', objectId: b }),
      pending(c, { kind: 'hex_pending', objectId: c, reason: 'unknown' }),
    ]);
    const events: string[] = [];
    const imports: Record<string, unknown>[] = [];
    const identities = new Map([['name:static', HEX], [b, b], [c, c]]);
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith('/status')) {
        events.push('status');
        return Response.json(completedStatus(identities.get(url.searchParams.get('objectId')!) ?? HEX));
      }
      if (url.pathname.endsWith('/import')) {
        const body = JSON.parse(init!.body as string);
        imports.push(body);
        events.push('import');
        return Response.json({ ok: true, status: 'migrated', hexId: identities.get(body.objectId) });
      }
      if (url.pathname.endsWith('/hex-routing.json')) { events.push('marker'); return new Response(null, { status: 200 }); }
      if (url.pathname.includes('/r2/')) return Response.json({ runtime_mode: 'dynamic_migrating' });
      if (init?.method === 'PUT') { events.push('flip'); return new Response(null, { status: 200 }); }
      return Response.json({ runtime_mode: 'dynamic_migrating' });
    });
    await executeApp(context(fetcher as typeof fetch), plan, { runtime_mode: 'dynamic_migrating' }, 3);
    expect(plan.result).toEqual({ flipped: true, reason: 'all_instances_migrated' });
    expect(imports).toHaveLength(3);
    expect(imports.find((i) => i.objectId === c)).toMatchObject({ pendingByHex: true, resume: false });
    expect(events.indexOf('marker')).toBeLessThan(events.indexOf('import'));
    expect(events.lastIndexOf('status')).toBeLessThan(events.indexOf('flip'));
    expect(refreshLazyShim).toHaveBeenCalledOnce();
  });
  it('revalidates unaddressable evidence and saves operator review before flipping a mixed app', async () => {
    const { plan, ctx, rejectedHex, fetcher, events, reviews } = unaddressableExecution();
    await executeApp(ctx, plan, { runtime_mode: 'dynamic_migrating' }, 1);
    expect(plan.result).toEqual({ flipped: true, reason: 'all_addressable_instances_migrated' });
    expect(plan.instances[0]!.outcome).toMatchObject({ ok: true, status: 'migrated' });
    expect(plan.instances[1]!.outcome).toMatchObject({
      ok: false, status: 'unaddressable', errorCode: 'WFP_HEX_UNADDRESSABLE',
      retryable: false, sourceHttpStatus: 400, shimVersion: 4,
      unaddressableEvidence: unaddressableOutcome(rejectedHex).unaddressableEvidence,
    });
    expect(events.filter((event) => event === 'probe')).toHaveLength(2);
    expect(events.lastIndexOf('probe')).toBeLessThan(events.indexOf('review'));
    expect(events.lastIndexOf('probe')).toBeLessThan(events.indexOf('settings'));
    expect(events.indexOf('settings')).toBeLessThan(events.indexOf('review'));
    expect(events.indexOf('review')).toBeLessThan(events.indexOf('registry_flip'));
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      key: expect.stringMatching(new RegExp(`^dynamic-do-unaddressable:${script}:Counter:ns-test:${rejectedHex}:`)),
      body: {
        status: 'unaddressable', reviewRequired: true, script, className: 'Counter',
        namespaceId: 'ns-test', hexId: rejectedHex, recordedAt: expect.any(String),
        evidence: expect.objectContaining({ errorCode: 'WFP_HEX_UNADDRESSABLE', status: 'unaddressable' }),
        checkedBindings: CHECKED_BINDINGS,
      },
    });
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    expect(JSON.stringify(plan)).not.toContain('private-upstream-message');
    expect(JSON.stringify(reviews)).not.toContain('private-upstream-message');
    expect(JSON.stringify(vi.mocked(ctx.log).mock.calls)).not.toContain('private-upstream-message');
    for (const [input, init] of fetcher.mock.calls) {
      const url = new URL(String(input));
      if (!url.pathname.endsWith('/shim-read')) continue;
      const headers = new Headers(init?.headers);
      expect(await verifyMigrationSignature(
        'test-signing-secret', `resolve-id:${script}:Counter:${rejectedHex}`,
        headers.get(MIGRATION_SIG_HEADER), headers.get(MIGRATION_TS_HEADER),
      )).toBe(true);
    }
  });
  it('retains prior review records when completion is retried', async () => {
    const { plan, ctx, reviews } = unaddressableExecution();
    await executeApp(ctx, plan, { runtime_mode: 'dynamic_migrating' }, 1);
    const firstReview = JSON.stringify(reviews[0]);
    await executeApp(ctx, plan, { runtime_mode: 'dynamic_migrating' }, 1);
    expect(reviews).toHaveLength(2);
    expect(reviews[0]!.key).not.toBe(reviews[1]!.key);
    expect(JSON.stringify(reviews[0])).toBe(firstReview);
    expect(reviews.every(({ body }) => body.reviewRequired === true)).toBe(true);
  });
  it.each(['addressable', 'changed_binding'])(
    'refuses the flip when final unaddressable revalidation becomes %s', async (change) => {
      const { plan, ctx, events, reviews } = unaddressableExecution({
        probeResponse: (call, hexId) => {
          if (call === 1) return unaddressableResponse(hexId);
          if (change === 'addressable') return Response.json({ ok: true, hexId });
          const changed = unaddressableOutcome(hexId);
          changed.unaddressableEvidence!.bindingFingerprint = 'd'.repeat(64);
          return Response.json(changed, { status: 400 });
        },
      });
      await expect(executeApp(ctx, plan, { runtime_mode: 'dynamic_migrating' }, 1)).rejects.toThrow(/unaddressable|evidence|binding/i);
      expect(plan.result?.flipped).not.toBe(true);
      expect(events).not.toContain('registry_flip');
      expect(reviews).toHaveLength(0);
    },
  );
  it('does not flip if the operator review record cannot be retained', async () => {
    const { plan, ctx, events, reviews } = unaddressableExecution({ reviewStatus: 500 });
    await expect(executeApp(ctx, plan, { runtime_mode: 'dynamic_migrating' }, 1)).rejects.toThrow(/KV PUT|review/i);
    expect(events.filter((event) => event === 'probe')).toHaveLength(2);
    expect(reviews).toHaveLength(1);
    expect(events).not.toContain('registry_flip');
    expect(plan.result?.flipped).not.toBe(true);
  });
  it('does not retain a review or flip when current WfP bindings differ from the shim proof', async () => {
    const { plan, ctx, events, reviews } = unaddressableExecution({ settingsMismatch: true });
    await expect(executeApp(ctx, plan, { runtime_mode: 'dynamic_migrating' }, 1)).rejects.toThrow(/binding|fingerprint/i);
    expect(events).toContain('settings');
    expect(reviews).toHaveLength(0);
    expect(events).not.toContain('registry_flip');
    expect(plan.result?.flipped).not.toBe(true);
  });
  it.each([
    ['legacy invalid identity', { ok: false, errorCode: 'WFP_IDENTITY_INVALID', phase: 'routing', retryable: false }, 400],
    ['shim not ready', { ok: false, errorCode: 'IMPORT_SHIM_NOT_READY', phase: 'freeze', retryable: true }, 503],
    ['reachable other class', { ok: false, errorCode: 'WFP_HEX_CLASS_MISMATCH', phase: 'routing', retryable: false }, 400],
  ])('keeps %s blocking even after a failed import', async (_label, body, status) => {
    const { plan, ctx, events, reviews } = unaddressableExecution({
      probeResponse: () => Response.json(body, { status }),
    });
    await executeApp(ctx, plan, { runtime_mode: 'dynamic_migrating' }, 1);
    expect(plan.result?.flipped).toBe(false);
    expect(plan.instances[1]!.outcome?.status).not.toBe('unaddressable');
    expect(events).not.toContain('registry_flip');
    expect(reviews).toHaveLength(0);
  });
  it('does not refresh source, write a marker or flip against an old dispatcher', async () => {
    const plan = appPlan([]);
    const fetcher = vi.fn(async (input: string | URL | Request) => Response.json(String(input).includes('/storage/kv/')
      ? { runtime_mode: 'dynamic_migrating' } : { ...completedStatus(), hexRoutingVersion: undefined }));
    await expect(executeApp(context(fetcher as typeof fetch), plan, { runtime_mode: 'dynamic_migrating' }, 1)).rejects.toThrow('hex routing support');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(refreshLazyShim).not.toHaveBeenCalled();
  });
  it('rejects a stale name alias whose completed source is a different listed hex ID', async () => {
    const plan = appPlan([pending(HEX, { kind: 'aliased', objectId: 'name:static' })]);
    const writes: string[] = [];
    const wrongHex = 'b'.repeat(64);
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method) writes.push(url.pathname);
      if (url.pathname.endsWith('/status')) return Response.json(completedStatus(wrongHex));
      if (url.pathname.endsWith('/import')) return Response.json({ ok: true, status: 'already_migrated', hexId: wrongHex });
      return Response.json({ runtime_mode: 'dynamic_migrating' });
    });
    await executeApp(context(fetcher as typeof fetch), plan, { runtime_mode: 'dynamic_migrating' }, 1);
    expect(plan.result?.flipped).toBe(false);
    expect(plan.instances[0]!.outcome).toMatchObject({ ok: false, errorCode: 'IMPORT_ROUTING_GUARD', phase: 'verify' });
    expect(writes.some((url) => url.includes('/storage/kv/'))).toBe(false);
  });
  it('retains safe per-instance import errors in the app report and console event without flipping', async () => {
    const plan = appPlan([pending(HEX, { kind: 'aliased', objectId: 'name:static' })]);
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/status')) return Response.json(completedStatus());
      if (url.pathname.endsWith('/import')) return Response.json({
        ok: false, error: 'secret-marker', errorCode: 'IMPORT_SHIM_NOT_READY',
        phase: 'freeze', retryAfterSeconds: 5,
      }, { status: 503 });
      return Response.json({ runtime_mode: 'dynamic_migrating' });
    });
    const ctx = context(fetcher as typeof fetch);
    await executeApp(ctx, plan, { runtime_mode: 'dynamic_migrating' }, 1);
    expect(plan.result?.flipped).toBe(false);
    expect(plan.instances[0]!.outcome).toMatchObject({
      ok: false, errorCode: 'IMPORT_SHIM_NOT_READY', retryable: true,
      phase: 'freeze', httpStatus: 503, retryAfterSeconds: 5,
    });
    expect(ctx.log).toHaveBeenCalledWith(expect.objectContaining({
      event: 'import', errorCode: 'IMPORT_SHIM_NOT_READY', phase: 'freeze', httpStatus: 503,
    }));
    expect(JSON.stringify(plan)).not.toContain('secret-marker');
    expect(JSON.stringify(vi.mocked(ctx.log).mock.calls)).not.toContain('secret-marker');
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PUT' && String(init.body).includes('"runtime_mode":"dynamic"'))).toBe(false);
  });
  it('rejects a changed source identity in the final status before writing the registry', async () => {
    const plan = appPlan([pending(HEX, { kind: 'aliased', objectId: 'name:static' })]);
    let imported = false;
    let afterImportReads = 0;
    const writes: string[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method) writes.push(url.pathname);
      if (url.pathname.endsWith('/status')) {
        if (imported) afterImportReads += 1;
        return Response.json(completedStatus(afterImportReads > 1 ? 'b'.repeat(64) : HEX));
      }
      if (url.pathname.endsWith('/import')) {
        imported = true;
        return Response.json({ ok: true, status: 'migrated', hexId: HEX });
      }
      return Response.json({ runtime_mode: 'dynamic_migrating' });
    });
    await expect(executeApp(context(fetcher as typeof fetch), plan, { runtime_mode: 'dynamic_migrating' }, 1)).rejects.toThrow('different WfP hex ID');
    expect(writes.some((url) => url.includes('/storage/kv/'))).toBe(false);
  });
  it.each([{ runtime_mode: 'wfp' }, { runtime_mode: 'dynamic_migrating', quota_tier: 'enterprise' }])(
    'reports no flip when the final registry changes to %j', async (changed) => {
      const plan = appPlan([pending(HEX, { kind: 'aliased', objectId: 'name:static' })]);
      let registryReads = 0;
      const writes: string[] = [];
      const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (init?.method) writes.push(url.pathname);
        if (url.pathname.endsWith('/status')) return Response.json(completedStatus());
        if (url.pathname.endsWith('/import')) return Response.json({ ok: true, status: 'migrated', hexId: HEX });
        if (url.pathname.includes('/storage/kv/') && !init?.method) {
          return Response.json(++registryReads === 1 ? { runtime_mode: 'dynamic_migrating' } : changed);
        }
        return Response.json({ runtime_mode: 'dynamic_migrating' });
      });
      await executeApp(context(fetcher as typeof fetch), plan, { runtime_mode: 'dynamic_migrating' }, 1);
      expect(plan.result).toEqual({ flipped: false, reason: 'registry_changed_or_excluded' });
      expect(writes.some((url) => url.includes('/storage/kv/'))).toBe(false);
    },
  );
  it('skips newly excluded enterprise apps before refreshing or publishing routing state', async () => {
    const plan = appPlan([]);
    const fetcher = vi.fn(async () => Response.json({ runtime_mode: 'dynamic_migrating', quota_tier: 'enterprise' }));
    await executeApp(context(fetcher as typeof fetch), plan, { runtime_mode: 'dynamic_migrating' }, 1);
    expect(plan.result).toEqual({ flipped: false, reason: 'registry_changed_or_excluded' });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(refreshLazyShim).not.toHaveBeenCalled();
  });
  it('rechecks the exact enterprise authorization before source changes and the final registry flip', async () => {
    const selected = 'accounts-by-state--gmie6a';
    const plan = { ...appPlan([]), script: selected };
    const registry = { runtime_mode: 'dynamic_migrating', quota_tier: 'enterprise' };
    const writes: string[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === 'PUT') writes.push(url.pathname);
      if (url.pathname.endsWith('/status')) return Response.json(completedStatus());
      return Response.json(registry);
    });
    await executeApp(context(fetcher as typeof fetch, { enterpriseScript: selected }), plan, registry, 1);
    expect(plan.result?.flipped).toBe(true);
    expect(refreshLazyShim).toHaveBeenCalledWith(expect.objectContaining({ script: selected }));
    expect(writes.filter((url) => url.includes('/storage/kv/'))).toEqual([
      expect.stringContaining(encodeURIComponent(`script:${selected}`)),
    ]);
  });
  it.each([
    ['all', script, false],
    ['selected protected enterprise', 'accounts-by-state--gmie6a', true],
    ['selected enterprise tier', 'dashboard--other-org', true],
  ] as const)('runs the %s dry-run CLI with only GET requests and local report writes', async (_label, selected, enterprise) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-complete-cli-'));
    const oldArgv = process.argv;
    const oldExitCode = process.exitCode;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const methods: string[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      methods.push(init?.method ?? 'GET');
      if (url.pathname.endsWith('/keys')) return Response.json({ result: [{ name: `script:${selected}` }] });
      if (url.pathname.includes('/values/script')) {
        expect(url.pathname).toContain(encodeURIComponent(`script:${selected}`));
        return Response.json({ runtime_mode: 'dynamic_migrating', org_id: 'org-test', ...(enterprise ? { quota_tier: 'enterprise' } : {}) });
      }
      if (url.pathname.includes('/storage/kv/')) return new Response(null, { status: 404 });
      if (url.pathname.endsWith('/namespaces')) return Response.json({ result: [
        { id: 'ns-test', class: 'Counter', script: selected, dispatch_namespace: 'chiridion-platform' },
      ], result_info: { per_page: 100, total_count: 1 } });
      if (url.pathname.endsWith('/objects')) return Response.json({ result: [{ id: HEX }] });
      if (url.pathname.endsWith('/status')) return Response.json(completedStatus());
      if (url.searchParams.get('op') === 'resolve-id') return Response.json({ ok: true, hexId: HEX });
      if (url.searchParams.get('op') === 'verify-counts') return Response.json({ ok: true, tableCounts: { items: 8 }, kvCount: 2 });
      throw new Error('Unexpected dry-run test request');
    });
    try {
      vi.stubEnv('CF_API_TOKEN', 'test-token');
      vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
      vi.stubEnv('MIGRATION_HMAC_SECRET', 'test-secret');
      vi.stubEnv('COMPLETE_ENTERPRISE_SCRIPT', enterprise ? selected : '');
      vi.stubGlobal('fetch', fetcher);
      process.argv = ['bun', 'scripts/complete-lazy-migrations.ts', '--env', 'prod', ...(enterprise ? ['--script', selected] : ['--all']), '--dry-run',
        '--out', path.join(dir, 'plan.json'), '--log-file', path.join(dir, 'plan.jsonl')];
      await main();
      expect(methods.every((method) => method === 'GET')).toBe(true);
      expect(refreshLazyShim).not.toHaveBeenCalled();
      const output = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
      expect(output).toHaveLength(1);
      expect(output[0].script).toBe(selected);
      expect(output[0].summary).toMatchObject({ instances: 1, hexImportable: 1, estimatedRowsWritten: 10 });
      if (enterprise) expect(fetcher.mock.calls.some(([input]) => new URL(String(input)).pathname.endsWith('/keys'))).toBe(false);
    } finally {
      process.argv = oldArgv;
      process.exitCode = oldExitCode;
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      consoleLog.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each([
    { selection: ['--all'] },
    { selection: ['--script', 'po-ack-validator--gmie6a'] },
    { selection: ['--all', '--script', 'accounts-by-state--gmie6a'] },
  ])('rejects an invalid enterprise opt-in before any network request: %j', async ({ selection }) => {
    const oldArgv = process.argv;
    const fetcher = vi.fn();
    try {
      vi.stubEnv('COMPLETE_ENTERPRISE_SCRIPT', 'accounts-by-state--gmie6a');
      vi.stubGlobal('fetch', fetcher);
      process.argv = ['bun', 'scripts/complete-lazy-migrations.ts', ...selection, '--dry-run'];
      await expect(main()).rejects.toThrow('exactly matching --script');
      expect(fetcher).not.toHaveBeenCalled();
      expect(refreshLazyShim).not.toHaveBeenCalled();
    } finally {
      process.argv = oldArgv;
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
