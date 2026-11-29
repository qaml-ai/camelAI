import { afterEach, describe, expect, it, vi } from 'vitest';
import DispatcherEntrypoint from '../../dispatcher/src/index';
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

function fixture(error?: Error) {
  const migrate = vi.fn(async (_identity: unknown, _options?: unknown) => {
    if (error) throw error;
    return { status: 'already_migrated' as const, hexId: 'a'.repeat(64) };
  });
  const dispatcher = new DispatcherEntrypoint(
    { waitUntil: vi.fn() } as unknown as ExecutionContext,
    {
      MIGRATION_HMAC_SECRET: secret,
      TENANT_DO_SUPERVISOR: {
        idFromName: (name: string) => name,
        get: () => ({ migrateFromWfpShim: migrate }),
      },
    } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1],
  );
  return { dispatcher, migrate };
}

async function request(dispatchScriptName = appId): Promise<Request> {
  const timestamp = Date.now();
  return new Request(`https://dispatcher.invalid${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [MIGRATION_TS_HEADER]: String(timestamp),
      [MIGRATION_SIG_HEADER]: await signMigrationRequest(secret, pathname, timestamp),
    },
    body: JSON.stringify({ dispatchScriptName, className, objectId, pendingByHex: true }),
  });
}

afterEach(() => vi.restoreAllMocks());

describe('dispatcher import diagnostic logging', () => {
  it('logs a sanitized error and stack while preserving the existing HTTP 500 body', async () => {
    const supervisorKey = `${appId}:${className}:${objectId}`;
    const error = new Error(`Import failed for ${supervisorKey}: missing pending state`);
    error.stack = `${error.name}: ${error.message}\n    at importPending (supervisor-do.ts:1:1)`;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const phaseLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { dispatcher, migrate } = fixture(error);

    const response = await dispatcher.fetch(await request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ ok: false, supervisorKey, error: error.message });
    const records = logged.mock.calls.flat().filter((value): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null && 'errorMessage' in value);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      errorMessage: expect.stringContaining('missing pending state'),
      errorStack: expect.stringContaining('at importPending'),
      elapsedMs: expect.any(Number),
    });
    const allLogs = JSON.stringify([...logged.mock.calls, ...phaseLog.mock.calls]);
    for (const value of [appId, className, objectId, secret]) expect(allLogs).not.toContain(value);
    expect(migrate.mock.calls[0]?.[1]).toMatchObject({
      diagnostic: { traceId: expect.any(String), startedAt: expect.any(Number) },
    });
  });

  it('leaves unrelated apps outside the diagnostic and preserves their response', async () => {
    const error = new Error('synthetic import refusal');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const phaseLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { dispatcher, migrate } = fixture(error);
    const unrelatedApp = 'unrelated--fixture';

    const response = await dispatcher.fetch(await request(unrelatedApp));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false, supervisorKey: `${unrelatedApp}:${className}:${objectId}`, error: error.message,
    });
    expect(errorLog).not.toHaveBeenCalled();
    expect(phaseLog).not.toHaveBeenCalled();
    expect(migrate.mock.calls[0]?.[1]).not.toHaveProperty('diagnostic');
  });

  it('preserves successful imports and emits no error record', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { dispatcher } = fixture();

    const response = await dispatcher.fetch(await request());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true, supervisorKey: `${appId}:${className}:${objectId}`,
      status: 'already_migrated', hexId: 'a'.repeat(64),
    });
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('does not let logging failures change an import response', async () => {
    const error = new Error('synthetic import refusal');
    vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('logger unavailable'); });
    vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('logger unavailable'); });
    const { dispatcher } = fixture(error);

    const response = await dispatcher.fetch(await request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      ok: false, supervisorKey: `${appId}:${className}:${objectId}`, error: error.message,
    });
  });
});
