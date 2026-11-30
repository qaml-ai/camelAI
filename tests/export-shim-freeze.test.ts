import { createHmac, webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { buildWfpExportShimSource, WFP_EXPORT_SHIM_VERSION } from '../workers/dispatcher/src/dynamic/export-shim';

const secret = 'synthetic-freeze-secret';
const hex = 'a'.repeat(64);
const privateMarker = 'tenant-private-marker';
const frozenKey = '__chiridion_migration_frozen';

type Sql = { databaseSize: number; exec(query: string): unknown };
type SourceStub = { fetch(request: Request): Promise<Response> };

function fixture(options: {
  sql?: Sql;
  sqlUnavailable?: boolean | string;
  sqlAccessFailure?: boolean;
  entries?: Array<[string, unknown]>;
  alarmMs?: number | null;
  fail?: 'put' | 'list' | 'alarm';
  stub?: SourceStub;
  rejectId?: boolean;
  getError?: unknown;
} = {}) {
  const entries = new Map(options.entries ?? []);
  const storage = {
    get sql() {
      if (options.sqlAccessFailure) throw new Error(privateMarker);
      if (options.sqlUnavailable) throw new Error(typeof options.sqlUnavailable === 'string' ? options.sqlUnavailable : 'SQL is not enabled for this Durable Object');
      return options.sql;
    },
    put: vi.fn(async (key: string, value: unknown) => {
      if (options.fail === 'put') throw new Error(privateMarker);
      entries.set(key, value);
    }),
    get: vi.fn(async (key: string) => entries.get(key)),
    getAlarm: vi.fn(async () => {
      if (options.fail === 'alarm') throw new Error(privateMarker);
      return options.alarmMs ?? null;
    }),
    list: vi.fn(async ({ startAfter, limit }: { startAfter?: string; limit?: number } = {}) => {
      if (options.fail === 'list') throw new Error(privateMarker);
      return new Map([...entries].sort(([a], [b]) => a.localeCompare(b))
        .filter(([key]) => startAfter === undefined || key > startAfter).slice(0, limit));
    }),
  };
  class TestDurableObject {
    constructor(public ctx: { storage: typeof storage; id: { toString(): string } }) {}
  }
  const source = buildWfpExportShimSource({ classNames: ['Store'], bindingMap: { STORE: 'Store' }, hmacSecret: secret })
    .replace('import { DurableObject } from "cloudflare:workers";', '')
    .replaceAll('export class ', 'class ').replace('export default {', 'const defaultExport = {');
  const factory = new Function('DurableObject', 'crypto', 'TextEncoder', `${source}\nreturn { worker: defaultExport, Store };`) as (
    base: typeof TestDurableObject,
    crypto: { subtle: typeof webcrypto.subtle },
    encoder: typeof TextEncoder,
  ) => {
    worker: { fetch(request: Request, env: unknown): Promise<Response> };
    Store: new (ctx: { storage: typeof storage; id: { toString(): string } }) => SourceStub;
  };
  const { worker, Store } = factory(TestDurableObject, { subtle: webcrypto.subtle }, TextEncoder);
  const shim = new Store({ storage, id: { toString: () => hex } });
  const id = { toString: () => hex };
  const ns = {
    idFromName: vi.fn(() => id),
    idFromString: vi.fn(() => {
      if (options.rejectId) throw new Error(privateMarker);
      return id;
    }),
    get: vi.fn(() => {
      if (options.getError) throw options.getError;
      return options.stub ?? shim;
    }),
  };
  return { worker, shim, storage, entries, ns };
}

function request(options: { auth?: 'missing' | 'expired' | 'invalid' | 'timestamp'; objectId?: string; path?: string } = {}) {
  const path = options.path ?? '/__migrate/freeze';
  const ts = Date.now() - (options.auth === 'expired' ? 120_000 : 0);
  const signature = options.auth === 'invalid' ? '0'.repeat(64)
    : createHmac('sha256', secret).update(`${ts}:${path}`).digest('hex');
  return new Request(`https://shim.invalid${path}?${new URLSearchParams({ className: 'Store', objectId: options.objectId ?? hex })}`, {
    method: 'POST',
    ...(options.auth === 'missing' ? {} : { headers: {
      'x-chiridion-migration-ts': options.auth === 'timestamp' ? 'not-a-timestamp' : String(ts),
      'x-chiridion-migration-sig': signature,
    } }),
  });
}

async function expectFailure(response: Response, code: string, phase?: string, errorName?: string) {
  expect(response.ok).toBe(false);
  const text = await response.text();
  expect(text.length).toBeLessThan(1024);
  expect(text).not.toContain(privateMarker);
  expect(text).not.toContain(secret);
  const body = JSON.parse(text) as Record<string, unknown>;
  expect(body).toMatchObject({ ok: false, errorCode: code, shimVersion: WFP_EXPORT_SHIM_VERSION, retryable: expect.any(Boolean) });
  expect(typeof body.reason).toBe('string');
  expect(String(body.reason).length).toBeLessThanOrEqual(256);
  expect(response.headers.get('x-chiridion-shim-error-code')).toBe(code);
  expect(response.headers.get('x-chiridion-shim-error-name')).toBe(body.errorName);
  expect(body.errorName).toMatch(/^[A-Za-z]{1,32}$/);
  if (errorName) expect(body.errorName).toBe(errorName);
  expect(typeof body.phase).toBe('string');
  expect(response.headers.get('x-chiridion-shim-phase')).toBe(body.phase);
  if (phase) expect(body.phase).toBe(phase);
  return body;
}

describe('generated WfP shim freeze failures', () => {
  it('preserves the maintenance signal used to follow a completed cutover', async () => {
    const { worker } = fixture();
    const response = await worker.fetch(new Request('https://shim.invalid/api/settings'), {});
    expect(response.status).toBe(503);
    expect(response.headers.get('x-chiridion-migrating')).toBe('1');
    await expectFailure(response, 'WFP_MAINTENANCE', 'routing');
  });

  it.each([
    ['missing', 'WFP_AUTH_MISSING'],
    ['expired', 'WFP_AUTH_TIMESTAMP_EXPIRED'],
    ['timestamp', 'WFP_AUTH_TIMESTAMP_INVALID'],
    ['invalid', 'WFP_AUTH_SIGNATURE_MISMATCH'],
  ] as const)('classifies %s authentication before storage access', async (auth, code) => {
    const { shim, storage } = fixture();
    const response = await shim.fetch(request({ auth }));
    expect(response.status).toBe(503);
    await expectFailure(response, code, 'auth');
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.list).not.toHaveBeenCalled();
  });

  it.each([false, true, 'This Durable Object is not backed by SQLite storage'])('freezes KV-only storage with a pending alarm (unsupported SQL getter: %s)', async (sqlUnavailable) => {
    const initial = Array.from({ length: 35 }, (_, index): [string, unknown] => [`key-${String(index).padStart(2, '0')}`, { value: index }]);
    const { shim, storage, entries } = fixture({ sqlUnavailable, entries: initial, alarmMs: 123456 });
    const response = await shim.fetch(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, hexId: hex, databaseSize: 0, alarmMs: 123456, kvCount: 35,
      schema: [], tables: [], sqliteSequence: [],
    });
    expect(entries.get(frozenKey)).toBe(true);
    expect(storage.list.mock.calls.length).toBeGreaterThan(1);
    expect(storage.list.mock.calls.every(([options]) => Number(options?.limit) <= 16)).toBe(true);
  });

  it.each([
    ['put', 'WFP_FREEZE_STORAGE_FAILED'],
    ['list', 'WFP_FREEZE_KV_FAILED'],
    ['alarm', 'WFP_FREEZE_ALARM_FAILED'],
  ] as const)('classifies freeze %s failures without source text', async (fail, code) => {
    const { shim } = fixture({ fail });
    await expectFailure(await shim.fetch(request()), code, fail === 'put' ? 'storage' : fail === 'list' ? 'kv' : 'alarm');
  });

  it('treats the real legacy databaseSize rejection as a KV-only backend', async () => {
    const { shim } = fixture({ sql: {
      get databaseSize(): number { throw new Error('SQL is not enabled for this Durable Object class.'); },
      exec() { throw new Error('must not inspect an unavailable SQL backend'); },
    } });
    const response = await shim.fetch(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ databaseSize: 0, schema: [], tables: [], kvCount: 0 });
  });

  it('classifies SQL schema/count failures without leaking schema names', async () => {
    const { shim } = fixture({ sql: { databaseSize: 10, exec() { throw new Error(privateMarker); } } });
    await expectFailure(await shim.fetch(request()), 'WFP_FREEZE_SCHEMA_FAILED', 'schema');
  });

  it('does not mistake an operational SQL accessor failure for KV-only storage', async () => {
    const { shim } = fixture({ sqlAccessFailure: true });
    await expectFailure(await shim.fetch(request()), 'WFP_FREEZE_SCHEMA_FAILED', 'schema');
  });

  it('does not hide an operational databaseSize failure as empty SQL state', async () => {
    const { shim } = fixture({ sql: {
      get databaseSize(): number { throw new Error(privateMarker); },
      exec() { throw new Error('must not inspect SQL after databaseSize fails'); },
    } });
    await expectFailure(await shim.fetch(request()), 'WFP_FREEZE_SCHEMA_FAILED', 'schema');
  });

  it.each([hex, 'name:legacy-name', 'legacy-name'])('routes %s to a current source instance', async (objectId) => {
    const { worker, ns } = fixture({ alarmMs: 999 });
    const response = await worker.fetch(request({ objectId }), { STORE: ns });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, hexId: hex, alarmMs: 999 });
    if (objectId === hex) expect(ns.idFromString).toHaveBeenCalledWith(hex);
    else expect(ns.idFromName).toHaveBeenCalledWith('legacy-name');
    expect(ns.get).toHaveBeenCalledOnce();
  });

  it('classifies a missing namespace binding', async () => {
    const { worker } = fixture();
    await expectFailure(await worker.fetch(request(), {}), 'WFP_BINDING_NOT_FOUND', 'routing');
  });

  it('classifies an invalid namespace hex without touching a DO', async () => {
    const { worker, ns } = fixture({ rejectId: true });
    await expectFailure(await worker.fetch(request(), { STORE: ns }), 'WFP_IDENTITY_INVALID', 'routing');
    expect(ns.get).not.toHaveBeenCalled();
  });

  it.each([
    ['Handler does not export a fetch method', 'WFP_DO_NOT_READY'],
    ['Worker exceeded memory limit', 'WFP_DO_MEMORY_LIMIT'],
    ['Durable Object reset', 'WFP_DO_RUNTIME_RESET'],
    ['Durable Object constructor threw an exception', 'WFP_DO_INITIALIZATION_FAILED'],
    ['blockConcurrencyWhile failed', 'WFP_DO_INITIALIZATION_FAILED'],
  ])('classifies source transport failure %s', async (message, code) => {
    const { worker, ns } = fixture({ stub: { async fetch() { throw new Error(`${message}: ${privateMarker}`); } } });
    await expectFailure(await worker.fetch(request(), { STORE: ns }), code, 'transport');
  });

  it('distinguishes an old unversioned source response without returning its body', async () => {
    const { worker, ns } = fixture({ stub: { async fetch() { return new Response(privateMarker, { status: 503 }); } } });
    const body = await expectFailure(await worker.fetch(request(), { STORE: ns }), 'WFP_DO_HTTP_ERROR', 'transport', 'UnknownError');
    expect(body.sourceHttpStatus).toBe(503);
  });

  it('returns a structured initialization failure when constructing the source stub throws', async () => {
    const { worker, ns } = fixture({ getError: new TypeError(`DO constructor failed: ${privateMarker}`) });
    await expectFailure(await worker.fetch(request(), { STORE: ns }), 'WFP_DO_INITIALIZATION_FAILED', 'transport', 'TypeError');
  });

  it('keeps a built-in storage error name without returning its private message', async () => {
    const { shim, storage } = fixture();
    storage.put.mockRejectedValueOnce(new RangeError(privateMarker));
    await expectFailure(await shim.fetch(request()), 'WFP_FREEZE_STORAGE_FAILED', 'storage', 'RangeError');
  });

  it.each(['custom', 'accessor'] as const)('does not expose a tenant %s error name', async (kind) => {
    const failure = new Error(privateMarker);
    if (kind === 'custom') Object.defineProperty(failure, 'name', { value: privateMarker });
    else Object.defineProperty(failure, 'name', { get() { throw new Error('must not invoke name getter'); } });
    const { worker, ns } = fixture({ stub: { async fetch() { throw failure; } } });
    await expectFailure(await worker.fetch(request(), { STORE: ns }), 'WFP_SHIM_INTERNAL', 'transport', 'UnknownError');
  });

  it('rebuilds an empty 503 that has current shim headers but no failure body', async () => {
    const { worker, ns } = fixture({ stub: { async fetch() {
      return new Response(null, { status: 503, headers: {
        'x-chiridion-shim-version': String(WFP_EXPORT_SHIM_VERSION),
        'x-chiridion-shim-error-code': 'WFP_FREEZE_STORAGE_FAILED',
        'x-chiridion-shim-error-name': 'TypeError',
        'x-chiridion-shim-phase': 'storage',
      } });
    } } });
    const body = await expectFailure(await worker.fetch(request(), { STORE: ns }), 'WFP_FREEZE_STORAGE_FAILED', 'storage', 'TypeError');
    expect(body.sourceHttpStatus).toBe(503);
  });

  it('wraps an unversioned 404 handler response as not ready', async () => {
    const { worker, ns } = fixture({ stub: { async fetch() { return new Response(privateMarker, { status: 404 }); } } });
    const body = await expectFailure(await worker.fetch(request(), { STORE: ns }), 'WFP_DO_NOT_READY', 'transport');
    expect(body.sourceHttpStatus).toBe(404);
  });
});
