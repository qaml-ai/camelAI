import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import { finishMigrationAlarmHolds, importAndVerifyShards, pollMigratedApp } from '../scripts/lib/cohort-b-migration';
import * as cohortMigration from '../scripts/lib/cohort-b-migration';
import { cohortBDryRunPlan, main, migrationQuotaTier, parseArgs } from '../scripts/migrate-dynamic-workers';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, verifyMigrationSignature } from '../workers/dispatcher/src/dynamic/migration-protocol';

// These operator tests never build a bundle; avoid loading native esbuild inside jsdom.
vi.mock('esbuild', () => ({ transform: vi.fn() }));
beforeEach(() => vi.stubGlobal('crypto', webcrypto));

const shard = {
  dispatchScriptName: 'freight-analyzer--gmie6a',
  className: 'FreightDO',
  objectId: 'name:global',
  orgId: 'org-test',
};
const epoch = 1_800_000_000_000;

describe('migration quota tier', () => {
  it.each(['free', 'starter', 'pro', null])('protects enterprise billing status with plan %s', (billing_plan) => {
    expect(migrationQuotaTier('app--ordinary', { billing_plan, billing_status: 'enterprise' }, 'free')).toBe('enterprise');
  });

  it('protects the enterprise plan and the explicit protected org list', () => {
    expect(migrationQuotaTier('app--ordinary', { billing_plan: 'enterprise', billing_status: 'active' })).toBe('enterprise');
    expect(migrationQuotaTier('app--seclock', { billing_plan: 'free', billing_status: 'active' }, 'free')).toBe('enterprise');
  });

  it('uses the current billing plan for ordinary paid organizations', () => {
    expect(migrationQuotaTier('app--ordinary', { billing_plan: 'pro', billing_status: 'active' }, 'free')).toBe('pro');
  });
});

function verifiedStatus() {
  return {
    ok: true,
    supervisorKey: `${shard.dispatchScriptName}:${shard.className}:${shard.objectId}`,
    verificationVersion: 1,
    alarmHeld: true,
    alarmHoldVersion: 1,
    state: { status: 'migrated', migratedAt: new Date(epoch).toISOString() },
    checkpoint: null,
    alarmMs: null as number | null,
    verification: {
      startedAt: epoch,
      completedAt: epoch + 1,
      source: {
        tableCounts: { items: 2 } as Record<string, number>,
        kvCount: 0,
        sqliteSequence: [{ name: 'items', seq: 9 }],
        autoIncrementTables: ['items'],
        alarmMs: null as number | null,
      },
      target: {
        tableCounts: { items: 2 } as Record<string, number>,
        kvCount: 0,
        sqliteSequence: [{ name: 'items', seq: 9 }],
        integrityOk: true,
        alarmMs: null as number | null,
      },
    },
  };
}

const progress = (status = 'in_progress') => ({
  ok: true,
  status,
  progress: { tableIndex: 0, totalTables: 1, currentTable: 'items', rowsCopied: 1, totalRows: 2 },
});
const migrated = { ok: true, status: 'migrated', tableCounts: { items: 2 }, kvCount: 0 };

type ImportReply = Response | Error | Record<string, unknown>;

function harness({
  replies = [migrated],
  finalStatus = verifiedStatus(),
  freshCheckpoint = true,
  verificationVersion = 1,
  onFinalStatus,
}: {
  replies?: ImportReply[];
  finalStatus?: ReturnType<typeof verifiedStatus>;
  freshCheckpoint?: boolean;
  verificationVersion?: number;
  onFinalStatus?: (status: ReturnType<typeof verifiedStatus>, read: number) => void;
} = {}) {
  let clock = epoch;
  const states = new Map<string, { imports: number; done: boolean }>();
  let finalReads = 0;
  const calls: Array<{ url: URL; init?: RequestInit; body?: Record<string, unknown> }> = [];
  const sleep = vi.fn(async (ms: number) => { clock += ms; });
  const log = vi.fn();
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const className = String(body?.className ?? url.searchParams.get('className'));
    const state = states.get(className) ?? { imports: 0, done: false };
    states.set(className, state);
    calls.push({ url, init, body });
    if (url.pathname.endsWith('/status')) {
      if (state.done) {
        onFinalStatus?.(finalStatus, ++finalReads);
        return Response.json({ ...finalStatus, supervisorKey: `${shard.dispatchScriptName}:${className}:${shard.objectId}` });
      }
      return Response.json({
        ok: true,
        supervisorKey: `${shard.dispatchScriptName}:${className}:${shard.objectId}`,
        verificationVersion,
        alarmHoldVersion: 1,
        state: { status: 'in_progress' },
        checkpoint: {
          startedAt: state.imports > 0 && freshCheckpoint ? epoch : epoch - 100_000,
          tableIndex: 0, totalTables: 1, currentTable: 'items',
          rowsCopied: state.imports ? 1 : 0, totalRows: 2,
        },
        alarmMs: null,
        verification: null,
      });
    }
    if (!url.pathname.endsWith('/import')) throw new Error(`Unexpected endpoint ${url.pathname}`);
    const reply = replies[Math.min(state.imports++, replies.length - 1)]!;
    if (reply instanceof Error) throw reply;
    if (reply instanceof Response) return reply.clone();
    state.done = ['migrated', 'already_migrated', 'empty'].includes(String(reply.status));
    return Response.json(reply);
  });
  const run = (overrides: Partial<Parameters<typeof importAndVerifyShards>[0]> = {}) => importAndVerifyShards({
    origin: 'https://migration.example',
    secret: 'test-only-secret',
    shards: [shard],
    fresh: true,
    maxMinutes: 90,
    fetch: fetchMock as typeof fetch,
    now: () => clock,
    sleep,
    log,
    ...overrides,
  });
  return { run, calls, sleep, log, fetchMock };
}

describe('cohort B budgeted migration', () => {
  it('forces only the first import per shard, follows every partial page, and verifies before proceeding', async () => {
    const h = harness({ replies: [progress(), progress('partial'), migrated] });
    await expect(h.run()).resolves.toHaveLength(1);
    const requests = h.calls.filter(({ body }) => body);
    expect(requests).toHaveLength(3);
    expect(requests.map(({ body }) => body?.force)).toEqual([true, undefined, undefined]);
    for (const { body } of requests) {
      expect(body).toMatchObject({ ...shard, budgetMs: 20_000, holdAlarmUntilCutover: true });
      if (body) expect(body).not.toHaveProperty('resume');
    }
    expect(h.calls[0]?.url.pathname).toMatch(/\/status$/);
    expect(h.calls.at(-1)?.url.pathname).toMatch(/\/status$/);
    expect(h.log.mock.calls.flat().join('\n')).toContain('1/2');
    expect(h.sleep).not.toHaveBeenCalled(); // Healthy chunks continue immediately; only failures back off.
  });

  it('restarts fresh for each shard, including an already_migrated reply after our forced import', async () => {
    const h = harness({ replies: [progress(), { ok: true, status: 'already_migrated' }] });
    await expect(h.run({ shards: [shard, { ...shard, className: 'AuthDO' }] })).resolves.toHaveLength(2);
    const bodies = h.calls.flatMap(({ body }) => body ? [body] : []);
    expect(bodies.filter((body) => body.force === true).map((body) => body.className)).toEqual(['FreightDO', 'AuthDO']);
    expect(bodies.every((body) => !('resume' in body))).toBe(true);
  });

  it('never forces a normal resumable import', async () => {
    const h = harness();
    await h.run({ fresh: false });
    expect(h.calls.flatMap(({ body }) => body ? [body] : []).every((body) => !('force' in body) && !('resume' in body))).toBe(true);
  });

  it('retries a 503 after fresh progress and respects Retry-After without forcing again', async () => {
    const h = harness({ replies: [progress(), new Response('retry', { status: 503, headers: { 'Retry-After': '7' } }), migrated] });
    await h.run();
    expect(h.sleep.mock.calls.some(([ms]) => ms >= 7_000)).toBe(true);
    expect(h.calls.filter(({ body }) => body?.force === true)).toHaveLength(1);
    expect(h.calls.filter(({ body }) => body)).toHaveLength(3);
  });

  it('retries a transport error after the fresh checkpoint was acknowledged', async () => {
    const h = harness({ replies: [progress(), new TypeError('fetch failed'), migrated] });
    await h.run();
    expect(h.sleep).toHaveBeenCalled();
    expect(h.calls.filter(({ body }) => body)).toHaveLength(3);
  });

  it('does not retry a nonretryable parity failure or expose echoed credentials', async () => {
    const h = harness({ replies: [progress(), new Response('Migration parity mismatch: test-only-secret', { status: 500 })] });
    await expect(h.run()).rejects.toThrow(/non-retryable/);
    expect(h.calls.filter(({ body }) => body)).toHaveLength(2);
    expect(h.log.mock.calls.flat().join('\n')).not.toContain('test-only-secret');
    expect(h.sleep).not.toHaveBeenCalled();
  });

  it('signs each request over the exact import path or status shard identity', async () => {
    const h = harness({ replies: [progress(), migrated] });
    await h.run();
    for (const { url, init, body } of h.calls) {
      const headers = new Headers(init?.headers);
      const target = body ? '/__chiridion_migrate/import'
        : `status:${url.searchParams.get('dispatchScriptName')}:${url.searchParams.get('className')}:${url.searchParams.get('objectId')}`;
      expect(await verifyMigrationSignature('test-only-secret', target,
        headers.get(MIGRATION_SIG_HEADER), headers.get(MIGRATION_TS_HEADER), Number(headers.get(MIGRATION_TS_HEADER)))).toBe(true);
      if (body) expect(body).not.toHaveProperty('resume');
    }
  });

  it.each([400, 401, 403])('stops immediately on HTTP %s', async (status) => {
    const h = harness({ replies: [new Response('refused', { status })] });
    await expect(h.run()).rejects.toThrow();
    expect(h.calls.filter(({ body }) => body)).toHaveLength(1);
  });

  it('stops a transient retry loop within the total time budget', async () => {
    const h = harness({ replies: [progress(), new Response('retry', { status: 503, headers: { 'Retry-After': '100' } })] });
    await expect(h.run({ maxMinutes: 0.001 })).rejects.toThrow();
    expect(h.calls.filter(({ body }) => body).length).toBeLessThan(5);
  });

  it('rejects a forced call that only joined the old in-flight checkpoint', async () => {
    const h = harness({ replies: [progress()], freshCheckpoint: false });
    await expect(h.run({ maxMinutes: 0.001 })).rejects.toThrow();
    expect(h.calls.filter(({ body }) => body)).toHaveLength(1);
  });

  it('does not continue an ambiguous forced network failure against an old checkpoint', async () => {
    const h = harness({ replies: [new TypeError('fetch failed')], freshCheckpoint: false });
    await expect(h.run({ maxMinutes: 0.001 })).rejects.toThrow();
    expect(h.calls.filter(({ body }) => body)).toHaveLength(1);
  });

  it('aborts an unacknowledged forced request even if another import advances the checkpoint', async () => {
    const h = harness({ replies: [new TypeError('fetch failed')], freshCheckpoint: true });
    await expect(h.run()).rejects.toThrow(/not acknowledged/);
    expect(h.calls.filter(({ body }) => body)).toHaveLength(1);
    expect(h.sleep).not.toHaveBeenCalled();
  });

  it('requires verification support before issuing any import', async () => {
    const h = harness({ verificationVersion: 0 });
    await expect(h.run()).rejects.toThrow();
    expect(h.calls.filter(({ body }) => body)).toHaveLength(0);
  });
});

describe('cohort B verification gate', () => {
  const cases: Array<[string, (status: ReturnType<typeof verifiedStatus>) => void]> = [
    ['missing table', (s) => { delete s.verification.target.tableCounts.items; }],
    ['wrong table count', (s) => { s.verification.target.tableCounts.items = 1; }],
    ['extra table', (s) => { s.verification.target.tableCounts.stale = 1; }],
    ['wrong KV count', (s) => { s.verification.target.kvCount = 1; }],
    ['failed integrity check', (s) => { s.verification.target.integrityOk = false; }],
    ['missing AUTOINCREMENT sequence', (s) => { s.verification.target.sqliteSequence = []; }],
    ['wrong AUTOINCREMENT sequence', (s) => { s.verification.target.sqliteSequence[0]!.seq = 8; }],
    ['missing frozen sequence', (s) => { s.verification.source.sqliteSequence = []; }],
    ['missing restored alarm', (s) => { s.verification.source.alarmMs = epoch + 60_000; }],
    ['consumed live alarm', (s) => { s.verification.source.alarmMs = epoch + 60_000; s.verification.target.alarmMs = epoch + 60_000; }],
    ['released alarm hold', (s) => { s.verification.source.alarmMs = epoch + 60_000; s.verification.target.alarmMs = epoch + 60_000; s.alarmMs = epoch + 60_000; s.alarmHeld = false; }],
  ];

  it.each(cases)('rejects %s and never starts the next shard', async (_name, mutate) => {
    const status = verifiedStatus();
    mutate(status);
    const h = harness({ finalStatus: status });
    await expect(h.run({ shards: [shard, { ...shard, className: 'AuthDO' }] })).rejects.toThrow();
    expect(h.calls.filter(({ body }) => body)).toHaveLength(1);
  });

  it('accepts an alarm restored to the live supervisor', async () => {
    const status = verifiedStatus();
    status.verification.source.alarmMs = epoch + 60_000;
    status.verification.target.alarmMs = epoch + 60_000;
    status.alarmMs = epoch + 60_000;
    const h = harness({ finalStatus: status });
    await expect(h.run()).resolves.toHaveLength(1);
  });

  it('rejects a different generation discovered in the final pre-cutover recheck', async () => {
    const h = harness({
      replies: [progress(), migrated],
      onFinalStatus(status, read) {
        if (read === 2) status.verification.startedAt += 1;
      },
    });
    await expect(h.run()).rejects.toThrow(/generation/i);
  });
});

describe('cohort B CLI controls', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('parses --fresh and uses a 90 minute default', () => {
    expect(parseArgs(['--cohort', 'b', '--fresh'])).toMatchObject({ cohort: 'b', fresh: true, maxMinutes: 90 });
    expect(parseArgs(['--max-minutes', '12.5'])).toMatchObject({ maxMinutes: 12.5 });
  });

  it.each(['0', '-1', 'NaN', 'Infinity', ''])('rejects invalid --max-minutes %j', (value) => {
    expect(() => parseArgs(['--max-minutes', value])).toThrow();
  });

  it('prints an explicit no-write plan for a fresh dry run', () => {
    const opts = parseArgs(['--env', 'prod', '--cohort', 'b', '--script', shard.dispatchScriptName, '--singleton-ids', 'name:global', '--fresh', '--dry-run']);
    expect(cohortBDryRunPlan(opts)).toMatchObject({
      status: 'dry_run_ready', cohort: 'b', env: 'prod', script: shard.dispatchScriptName,
      singletonIds: ['name:global'], fresh: true, budgetMs: 20_000, maxMinutes: 90, writes: false,
    });
    expect(cohortBDryRunPlan(opts).steps.length).toBeGreaterThan(0);
  });

  it('executes a fresh dry run without credentials, fetches, or progress-file writes', async () => {
    const argv = process.argv;
    const fetchMock = vi.fn(() => { throw new Error('Dry run attempted a network call'); });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('CF_API_TOKEN', '');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
    vi.stubEnv('MIGRATION_HMAC_SECRET', '');
    vi.stubEnv('TOKEN_SIGNING_SECRET', '');
    const append = vi.spyOn(fs, 'appendFileSync');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      process.argv = ['bun', 'scripts/migrate-dynamic-workers.ts', '--env', 'prod', '--cohort', 'b', '--script', shard.dispatchScriptName, '--singleton-ids', 'name:global', '--fresh', '--dry-run'];
      await main();
    } finally {
      process.argv = argv;
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join('\n')).toContain('dry_run_ready');
  });

  it('requires --fresh for FreightDO before making any request', async () => {
    const argv = process.argv;
    const fetchMock = vi.fn(() => { throw new Error('Missing --fresh must fail before network'); });
    vi.stubGlobal('fetch', fetchMock);
    try {
      process.argv = ['bun', 'scripts/migrate-dynamic-workers.ts', '--env', 'prod', '--cohort', 'b', '--script', shard.dispatchScriptName, '--singleton-ids', 'name:global'];
      await expect(main()).rejects.toThrow(/--fresh/);
    } finally {
      process.argv = argv;
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['dynamic', 'dynamic_migrating'])('refuses a fresh import from a %s registry before any writes', async (runtimeMode) => {
    const argv = process.argv;
    const exitCode = process.exitCode;
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({ runtime_mode: runtimeMode }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-only-api-token');
    vi.stubEnv('MIGRATION_HMAC_SECRET', 'test-only-secret');
    vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.argv = ['bun', 'scripts/migrate-dynamic-workers.ts', '--env', 'prod', '--cohort', 'b', '--script', shard.dispatchScriptName, '--fresh'];
      await main();
      expect(process.exitCode).toBe(1);
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.every((call) => !call[1] || call[1].method === undefined || call[1].method === 'GET')).toBe(true);
    expect(error.mock.calls.flat().join('\n')).toContain('WfP to be authoritative');
  });

  it('exits non-zero when an explicit cohort B target is missing its registry', async () => {
    const argv = process.argv;
    const exitCode = process.exitCode;
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response('', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-only-api-token');
    vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.argv = ['bun', 'scripts/migrate-dynamic-workers.ts', '--env', 'prod', '--cohort', 'b', '--script', shard.dispatchScriptName, '--fresh'];
      await main();
      expect(process.exitCode).toBe(1);
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.every((call) => !call[1]?.method || call[1].method === 'GET')).toBe(true);
  });

  it('restores the original WfP script on a verification failure without writing a cutover pointer or registry', async () => {
    const argv = process.argv;
    const exitCode = process.exitCode;
    const nativeSetImmediate = setImmediate;
    vi.useFakeTimers();
    const calls: Array<{ url: URL; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      calls.push({ url, init });
      const decodedPath = decodeURIComponent(url.pathname);
      if (decodedPath.includes('/storage/kv/') && (!init?.method || init.method === 'GET')) {
        return Response.json({ runtime_mode: 'wfp', org_id: '' });
      }
      if (decodedPath.endsWith('/settings')) {
        return Response.json({ success: true, result: { bindings: [{ type: 'durable_object_namespace', name: 'STORE', class_name: 'FreightDO' }] } });
      }
      if (decodedPath.endsWith('/content')) return new Response('export class FreightDO {}; export default {};');
      if (decodedPath.endsWith('/latest.json') && (!init?.method || init.method === 'GET')) return new Response('', { status: 404 });
      if (decodedPath.endsWith('/__chiridion_migrate/live')) return Response.json({ ok: true, token: 'synthetic-legacy-mutation' });
      if (init?.method === 'PUT') return Response.json({ success: true });
      throw new Error(`Unexpected test request ${init?.method ?? 'GET'} ${decodedPath}`);
    }));
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-only-api-token');
    vi.stubEnv('MIGRATION_HMAC_SECRET', 'test-only-secret');
    vi.spyOn(cohortMigration, 'checkMigrationVerificationSupport').mockResolvedValue(undefined);
    const alarmHolds = vi.spyOn(cohortMigration, 'finishMigrationAlarmHolds').mockResolvedValue(undefined);
    const imported = vi.spyOn(cohortMigration, 'importAndVerifyShards').mockRejectedValue(new Error('Verification failed: table count mismatch'));
    vi.spyOn(fs, 'appendFileSync').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.argv = ['bun', 'scripts/migrate-dynamic-workers.ts', '--env', 'prod', '--cohort', 'b', '--script', shard.dispatchScriptName, '--singleton-ids', 'name:global', '--fresh'];
      let completed = false;
      const running = main().finally(() => { completed = true; });
      // The guard signs with native WebCrypto. One timer drain can finish while
      // signing is still on the native event loop, before later throttle/sleep
      // timers exist. Alternate both queues until the operation has completed.
      for (let turn = 0; turn < 1_000 && !completed; turn += 1) {
        await vi.runAllTimersAsync();
        await new Promise<void>((resolve) => nativeSetImmediate(resolve));
      }
      expect(completed).toBe(true);
      await running;
      expect(process.exitCode).toBe(1);
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
    }
    expect(imported).toHaveBeenCalledTimes(1);
    expect(alarmHolds).toHaveBeenCalledWith(expect.any(Object), 'cancel');
    const uploads = calls.filter(({ url, init }) => init?.method === 'PUT' && url.pathname.includes('/workers/dispatch/'));
    expect(uploads).toHaveLength(2);
    expect((uploads[0]!.init!.body as FormData).has('export-shim.js')).toBe(true);
    expect((uploads[1]!.init!.body as FormData).has('index.js')).toBe(true);
    expect((uploads[1]!.init!.body as FormData).has('export-shim.js')).toBe(false);
    expect(calls.filter(({ url, init }) => init?.method === 'PUT' && decodeURIComponent(url.pathname).endsWith('/latest.json'))).toHaveLength(0);
    expect(calls.filter(({ url, init }) => init?.method === 'PUT' && url.pathname.includes('/storage/kv/'))).toHaveLength(0);
    expect(error.mock.calls.flat().join('\n')).toContain('WfP restored; no cutover performed');
  });
});

describe('post-cutover app probe', () => {
  it('retries a 503 and accepts a non-5xx response, printing HTTP status and latency', async () => {
    let clock = epoch;
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      clock += 25;
      return new Response('', { status: ++calls === 1 ? 503 : 302 });
    });
    const log = vi.fn();
    const result = await pollMigratedApp('https://migration.example/', {
      maxMinutes: 1,
      fetch: fetchMock as typeof fetch,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      log,
    });
    expect(result).toEqual({ status: 302, latencyMs: 25 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.flat().join('\n')).toMatch(/503.*25ms/);
    expect(log.mock.calls.flat().join('\n')).toMatch(/302.*25ms/);
  });
});

describe('migration alarm holds', () => {
  it.each(['release', 'cancel'] as const)('signs the %s action for the exact shard', async (action) => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({ ok: true }));
    await finishMigrationAlarmHolds({
      origin: 'https://migration.example', secret: 'test-only-secret', shards: [shard], fresh: true,
      maxMinutes: 1, fetch: fetchMock as typeof fetch, now: () => epoch, log: vi.fn(),
    }, action);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0]!;
    const url = new URL(input instanceof Request ? input.url : input.toString());
    expect(url.pathname).toBe('/__chiridion_migrate/alarm-hold');
    expect(url.searchParams.get('dispatchScriptName')).toBe(shard.dispatchScriptName);
    expect(url.searchParams.get('className')).toBe(shard.className);
    expect(url.searchParams.get('objectId')).toBe(shard.objectId);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ action });
    const headers = new Headers(init?.headers);
    expect(await verifyMigrationSignature('test-only-secret',
      `alarm-hold:${shard.dispatchScriptName}:${shard.className}:${shard.objectId}`,
      headers.get(MIGRATION_SIG_HEADER), headers.get(MIGRATION_TS_HEADER), epoch)).toBe(true);
  });
});
