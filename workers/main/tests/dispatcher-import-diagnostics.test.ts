import { afterEach, describe, expect, it, vi } from 'vitest';
import DispatcherEntrypoint from '../../dispatcher/src/index';
import { normalizeImportError } from '../../dispatcher/src/dynamic/import-errors';
import {
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
  signMigrationRequest,
} from '../../dispatcher/src/dynamic/migration-protocol';

const appId = 'telegram-loop-bot--hypcaq';
const className = 'TelegramStore';
const objectId = 'global-reset-20261123';
const secret = 'synthetic-import-diagnostic-secret';
const pathname = '/__chiridion_migrate/import';

function fixture(error?: unknown, missingBinding = false) {
  const callDispose = vi.fn();
  const stubDispose = vi.fn();
  const migrate = vi.fn((_identity: unknown, _options?: unknown) => {
    const call = error === undefined
      ? Promise.resolve({ ok: true, value: { status: 'already_migrated' as const, hexId: 'a'.repeat(64) } })
      : Promise.resolve(normalizeImportError(error, { httpStatus: 500 }));
    return Object.assign(call, { [Symbol.dispose]: callDispose });
  });
  const get = vi.fn(() => ({ migrateFromWfpShimResult: migrate, [Symbol.dispose]: stubDispose }));
  const dispatcher = new DispatcherEntrypoint(
    { waitUntil: vi.fn() } as unknown as ExecutionContext,
    {
      MIGRATION_HMAC_SECRET: secret,
      ...(!missingBinding ? { TENANT_DO_SUPERVISOR: { idFromName: (name: string) => name, get } } : {}),
    } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1],
  );
  return { dispatcher, migrate, get, callDispose, stubDispose };
}

async function request(dispatchScriptName = appId, options: { body?: string; signed?: boolean } = {}): Promise<Request> {
  const timestamp = Date.now();
  return new Request(`https://dispatcher.invalid${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [MIGRATION_TS_HEADER]: String(timestamp),
      [MIGRATION_SIG_HEADER]: options.signed === false ? 'invalid' : await signMigrationRequest(secret, pathname, timestamp),
    },
    body: options.body ?? JSON.stringify({ dispatchScriptName, className, objectId, pendingByHex: true }),
  });
}

function captureLogs() {
  return {
    errors: vi.spyOn(console, 'error').mockImplementation(() => {}),
    phases: vi.spyOn(console, 'log').mockImplementation(() => {}),
  };
}

function expectSafeLogs(logs: ReturnType<typeof captureLogs>, forbidden: string[] = []) {
  const all = JSON.stringify([...logs.errors.mock.calls, ...logs.phases.mock.calls]);
  for (const value of [appId, className, objectId, secret, ...forbidden]) expect(all).not.toContain(value);
  return all;
}

afterEach(() => vi.restoreAllMocks());

describe('dispatcher import diagnostic logging', () => {
  it('preserves the native source status and rejection proof on signed read-only probes', async () => {
    const hexId = 'a'.repeat(64);
    const sourceBody = { ok: false, errorCode: 'WFP_HEX_UNADDRESSABLE', phase: 'routing',
      retryable: false, shimVersion: 4, unaddressableEvidence: {
        kind: 'namespace_id_rejected', hexHash: 'b'.repeat(64), bindingsChecked: 2,
        bindingFingerprint: 'c'.repeat(64),
      } };
    const sourceFetch = vi.fn(async () => Response.json(sourceBody, { status: 400 }));
    const dispatcher = new DispatcherEntrypoint({ waitUntil: vi.fn() } as unknown as ExecutionContext,
      { MIGRATION_HMAC_SECRET: secret, DISPATCHER: { get: () => ({ fetch: sourceFetch }) } } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1]);
    const timestamp = Date.now();
    const url = new URL('https://dispatcher.invalid/__chiridion_migrate/shim-read');
    for (const [key, value] of Object.entries({ dispatchScriptName: appId, className, objectId: hexId, op: 'resolve-id' })) url.searchParams.set(key, value);
    const response = await dispatcher.fetch(new Request(url, { headers: {
      [MIGRATION_TS_HEADER]: String(timestamp),
      [MIGRATION_SIG_HEADER]: await signMigrationRequest(secret, `resolve-id:${appId}:${className}:${hexId}`, timestamp),
    } }));
    expect(response.status).toBe(502);
    expect(response.headers.get('x-chiridion-shim-source-status')).toBe('400');
    expect(await response.json()).toEqual(sourceBody);
    expect(sourceFetch).toHaveBeenCalledOnce();
  });

  it('preserves source failure metadata returned as data across the operator RPC boundary', async () => {
    const logs = captureLogs();
    const sourceError = Object.assign(new TypeError('private-source-marker'), {
      errorCode: 'WFP_FREEZE_STORAGE_FAILED',
      phase: 'storage',
      errorName: 'TypeError',
      sourceHttpStatus: 503,
    });
    const { dispatcher, callDispose, stubDispose } = fixture(sourceError);

    const response = await dispatcher.fetch(await request('unrelated--fixture'));
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED', retryable: true,
      phase: 'storage', errorName: 'TypeError', sourceHttpStatus: 503,
    });
    expect(JSON.stringify(body)).not.toContain('private-source-marker');
    expect(logs.errors).toHaveBeenCalledWith('tenant_import_failure', expect.objectContaining({
      errorCode: 'WFP_FREEZE_STORAGE_FAILED', phase: 'storage',
      errorName: 'TypeError', sourceHttpStatus: 503,
    }));
    expectSafeLogs(logs, ['private-source-marker']);
    expect(callDispose).toHaveBeenCalledOnce();
    expect(stubDispose).toHaveBeenCalledOnce();
  });

  it('returns a coded retryable shim error, redacts its body, and disposes call and stub', async () => {
    const supervisorKey = `${appId}:${className}:${objectId}`;
    const error = new Error(`WfP export shim /__migrate/freeze failed (HTTP 503, script=${appId}): tenant-source-marker ${supervisorKey}`);
    error.stack = `${error.name}: ${error.message}\n    at importPending (supervisor-do.ts:1:1)`;
    const logs = captureLogs();
    const { dispatcher, migrate, callDispose, stubDispose } = fixture(error);

    const response = await dispatcher.fetch(await request());

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.json()).toMatchObject({
      ok: false, error: 'The legacy export service returned an error.',
      errorCode: 'IMPORT_SHIM_HTTP_ERROR', retryable: true, phase: 'freeze', retryAfterSeconds: 2,
    });
    expect(logs.errors).toHaveBeenCalledWith('tenant_import_failure', expect.objectContaining({
      component: 'dispatcher.import', errorCode: 'IMPORT_SHIM_HTTP_ERROR', retryable: true,
      phase: 'freeze', elapsedMs: expect.any(Number), appHash: expect.any(String),
    }));
    const diagnostic = logs.errors.mock.calls.flat().find((value) =>
      typeof value === 'object' && value !== null && 'errorMessage' in value) as Record<string, unknown>;
    expect(diagnostic).toMatchObject({
      errorMessage: 'The legacy export service returned an error.',
      errorCode: 'IMPORT_SHIM_HTTP_ERROR',
    });
    expectSafeLogs(logs, ['tenant-source-marker']);
    expect(migrate.mock.calls[0]?.[1]).toMatchObject({
      diagnostic: { traceId: expect.any(String), startedAt: expect.any(Number) },
    });
    expect(callDispose).toHaveBeenCalledOnce();
    expect(stubDispose).toHaveBeenCalledOnce();
  });

  it('logs safe failure codes for every app without arbitrary error text', async () => {
    const logs = captureLogs();
    const { dispatcher, migrate, callDispose, stubDispose } = fixture(new Error('tenant-secret-marker arbitrary refusal'));
    const unrelatedApp = 'unrelated--fixture';

    const response = await dispatcher.fetch(await request(unrelatedApp));

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.json()).toMatchObject({
      ok: false, error: 'The import failed for an unclassified reason.',
      errorCode: 'IMPORT_UNKNOWN', retryable: true, phase: 'unknown', retryAfterSeconds: 2,
    });
    expect(logs.errors).toHaveBeenCalledTimes(2);
    expect(logs.errors).toHaveBeenCalledWith('tenant_import_failure', expect.objectContaining({
      errorCode: 'IMPORT_UNKNOWN', retryable: true, elapsedMs: expect.any(Number),
    }));
    expect(logs.phases).toHaveBeenCalled();
    expectSafeLogs(logs, ['tenant-secret-marker', 'arbitrary refusal', unrelatedApp]);
    expect(migrate.mock.calls[0]?.[1]).toMatchObject({ diagnostic: { traceId: expect.any(String) } });
    expect(callDispose).toHaveBeenCalledOnce();
    expect(stubDispose).toHaveBeenCalledOnce();
  });

  it('keeps sequence verification failures permanent and omits Retry-After', async () => {
    const logs = captureLogs();
    const { dispatcher, callDispose, stubDispose } = fixture(new Error('SQLite sequence verification failed: tenant-source-marker'));

    const response = await dispatcher.fetch(await request('unrelated--fixture'));

    expect(response.status).toBe(500);
    expect(response.headers.has('Retry-After')).toBe(false);
    expect(await response.json()).toMatchObject({
      ok: false, error: 'Import verification failed.', errorCode: 'IMPORT_INTEGRITY_ERROR',
      retryable: false, phase: 'verify',
    });
    expectSafeLogs(logs, ['tenant-source-marker']);
    expect(callDispose).toHaveBeenCalledOnce();
    expect(stubDispose).toHaveBeenCalledOnce();
  });

  it('does not turn source-shim authorization failure into a retryable outer HTTP 500', async () => {
    const logs = captureLogs();
    const { dispatcher, callDispose, stubDispose } = fixture(new Error(
      'WfP export shim /__migrate/freeze failed (HTTP 403, script=unrelated--fixture): tenant-source-marker',
    ));

    const response = await dispatcher.fetch(await request('unrelated--fixture'));

    expect(response.status).toBe(500);
    expect(response.headers.has('Retry-After')).toBe(false);
    expect(await response.json()).toMatchObject({
      errorCode: 'IMPORT_ACCESS_DENIED', retryable: false, phase: 'freeze',
    });
    expectSafeLogs(logs, ['tenant-source-marker', 'unrelated--fixture']);
    expect(callDispose).toHaveBeenCalledOnce();
    expect(stubDispose).toHaveBeenCalledOnce();
  });

  it('bounds schema diagnostics and excludes source response data', async () => {
    const logs = captureLogs();
    const error = new Error(`Importer schema replay failed: ${'tenant-source-marker '.repeat(2000)}`);
    error.stack = `${error.name}: ${error.message}\n    at importSchema (supervisor-do.ts:2:1)`;
    const { dispatcher } = fixture(error);

    const response = await dispatcher.fetch(await request());

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      errorCode: 'IMPORT_SCHEMA_ERROR', error: 'The import schema could not be applied.', retryable: false, phase: 'schema',
    });
    const all = expectSafeLogs(logs, ['tenant-source-marker']);
    expect(all.length).toBeLessThan(5000);
    expect(all).toContain('The import schema could not be applied.');
  });

  it('preserves successful imports and releases both RPC resources without an error log', async () => {
    const logs = captureLogs();
    const { dispatcher, callDispose, stubDispose } = fixture();

    const response = await dispatcher.fetch(await request());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true, supervisorKey: `${appId}:${className}:${objectId}`,
      status: 'already_migrated', hexId: 'a'.repeat(64),
    });
    expect(logs.errors).not.toHaveBeenCalled();
    expect(callDispose).toHaveBeenCalledOnce();
    expect(stubDispose).toHaveBeenCalledOnce();
  });

  it.each([
    { options: { signed: false }, status: 403, code: 'IMPORT_ACCESS_DENIED' },
    { options: { body: '{invalid tenant-source-marker' }, status: 400, code: 'IMPORT_INVALID_REQUEST' },
    { options: { body: JSON.stringify({ dispatchScriptName: appId, className }) }, status: 400, code: 'IMPORT_INVALID_REQUEST' },
  ])('rejects an invalid request before acquiring a supervisor ($code)', async ({ options, status, code }) => {
    const logs = captureLogs();
    const { dispatcher, get, migrate, stubDispose } = fixture();

    const response = await dispatcher.fetch(await request(appId, options));

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ ok: false, errorCode: code, retryable: false });
    expect(get).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
    expect(stubDispose).not.toHaveBeenCalled();
    expectSafeLogs(logs, ['tenant-source-marker']);
  });

  it('reports missing configuration safely without acquiring a supervisor', async () => {
    const logs = captureLogs();
    const { dispatcher, get, migrate } = fixture(undefined, true);

    const response = await dispatcher.fetch(await request());

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      ok: false, error: 'The import service configuration is incomplete.',
      errorCode: 'IMPORT_CONFIGURATION_ERROR', retryable: false, phase: 'import',
    });
    expect(get).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
    expectSafeLogs(logs);
  });

  it('does not let logging failures change a safe import response', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('logger unavailable'); });
    vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('logger unavailable'); });
    const { dispatcher, callDispose, stubDispose } = fixture(new Error('tenant-source-marker'));

    const response = await dispatcher.fetch(await request());

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      ok: false, error: 'The import failed for an unclassified reason.',
      errorCode: 'IMPORT_UNKNOWN', retryable: true, phase: 'unknown', retryAfterSeconds: 2,
    });
    expect(callDispose).toHaveBeenCalledOnce();
    expect(stubDispose).toHaveBeenCalledOnce();
  });
});
