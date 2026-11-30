import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRouterDiagnostic,
  diagnosticId,
  diagnosticObjectKind,
  diagnosticResultKind,
} from '../workers/dispatcher/src/dynamic/router-diagnostics';

const identity = {
  dispatchScriptName: 'telegram-loop-bot--hypcaq',
  className: 'TelegramStore',
  objectId: 'name:global-reset-20261123',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('temporary router diagnostics', () => {
  it('logs only the two incident apps and hashes their identities', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const unrelated = createRouterDiagnostic({ ...identity, dispatchScriptName: 'another-app' }, 'router.rpcObject');
    expect(unrelated).toBeUndefined();
    expect(log).not.toHaveBeenCalled();

    for (const dispatchScriptName of ['telegram-loop-bot--hypcaq', 'spinback--j7ao5f']) {
      const diagnostic = createRouterDiagnostic({ ...identity, dispatchScriptName }, 'router.rpcObject');
      expect(diagnostic).toBeDefined();
      diagnostic!.phase('enter');
      expect(log).toHaveBeenLastCalledWith('tenant_router_diagnostic', expect.objectContaining({
        event: 'tenant_router_diagnostic',
        component: 'router.rpcObject',
        appHash: diagnosticId(dispatchScriptName),
        classHash: diagnosticId(identity.className),
        objectHash: diagnosticId(identity.objectId),
        objectKind: 'name',
      }));
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain(identity.dispatchScriptName);
    expect(JSON.stringify(log.mock.calls)).not.toContain(identity.className);
    expect(JSON.stringify(log.mock.calls)).not.toContain(identity.objectId);
  });

  it.each(['dispatcher.import', 'supervisor.import'])('logs %s for every app while preserving hashed identities', (component) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const other = { ...identity, dispatchScriptName: 'another-private-app' };
    const diagnostic = createRouterDiagnostic(other, component);
    expect(diagnostic).toBeDefined();
    diagnostic!.phase('import.enter');
    expect(log).toHaveBeenCalledWith('tenant_router_diagnostic', expect.objectContaining({
      component, phase: 'import.enter', appHash: diagnosticId(other.dispatchScriptName),
    }));
    expect(JSON.stringify(log.mock.calls)).not.toContain(other.dispatchScriptName);
    expect(createRouterDiagnostic(other, 'supervisor.rpcCall')).toBeUndefined();
    expect(createRouterDiagnostic(other, 'importer.fetch')).toBeUndefined();
  });

  it('uses a deterministic SHA-256 prefix and distinct hashes for distinct inputs', () => {
    expect(diagnosticId('abc')).toBe('ba7816bf8f01cfea414140de');
    expect(diagnosticId('abc')).toBe(diagnosticId('abc'));
    expect(diagnosticId('abcd')).not.toBe(diagnosticId('abc'));
    expect(diagnosticId(identity.objectId)).toMatch(/^[a-f0-9]{24}$/);
  });

  it('preserves a shared trace with independent span durations', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(Date, 'now').mockReturnValueOnce(1_100).mockReturnValue(1_125);
    const parent = { traceId: '12345678-1234-1234-1234-123456789abc', startedAt: 1_000 };
    const diagnostic = createRouterDiagnostic(identity, 'supervisor.rpcCall', parent)!;
    diagnostic.phase('rpc.enter');

    expect(diagnostic.context).toEqual(parent);
    expect(diagnostic.context).not.toBe(parent);
    expect(log).toHaveBeenCalledWith('tenant_router_diagnostic', expect.objectContaining({
      traceId: parent.traceId,
      spanId: expect.stringMatching(/^[a-f0-9-]{36}$/),
      elapsedMs: 25,
      traceElapsedMs: 125,
    }));
  });

  it('uses only canonical import error text and safe stack locations', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const otherHex = 'abcdef0123456789'.repeat(4);
    const otherUuid = 'aabbccdd-1122-3344-5566-77889900aabb';
    const supervisorKey = `${identity.dispatchScriptName}:${identity.className}:${identity.objectId}`;
    const diagnostic = createRouterDiagnostic(identity, 'dispatcher.import')!;
    const error = new Error([
      'Import failed', supervisorKey, encodeURIComponent(supervisorKey),
      identity.objectId.slice(5), otherHex, otherUuid,
      'https://source.invalid/path?token=private-url',
      'Bearer bearer-value token=token-value api_key=api-value password:password-value',
    ].join(' '));
    error.stack = `${error.message}\n    at TenantObjectSupervisorDO.runMigration (supervisor-do.ts:1:2)`;
    diagnostic.error('supervisor_call.error', error);

    const record = log.mock.calls[0]![1] as Record<string, unknown>;
    expect(record).toMatchObject({
      errorCode: 'IMPORT_UNKNOWN', retryable: false, errorName: 'Error',
      errorMessage: 'The import failed for an unclassified reason.', errorStack: 'supervisor-do.ts:1:2',
    });
    const serialized = JSON.stringify(record);
    for (const privateValue of [
      supervisorKey, encodeURIComponent(supervisorKey), identity.dispatchScriptName,
      identity.className, identity.objectId, identity.objectId.slice(5), otherHex, otherUuid,
      'private-url', 'bearer-value', 'token-value', 'api-value', 'password-value',
    ]) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(serialized).not.toContain('TenantObjectSupervisorDO.runMigration');
  });

  it.each([
    ['WfP export shim /__migrate/freeze failed (HTTP 500, script=source): ', 'source response'],
    ['Importer schema replay failed: ', 'schema SQL'],
    ['Importer rows failed for private_table: ', 'row response'],
    ['Importer KV page failed: ', 'KV response'],
    ['Importer finalize/integrity_check failed: ', 'integrity response'],
    ['Migration verification failed: ', 'verification details'],
    ['Migration parity mismatch for owner: sourceCounts=', 'count map'],
  ])('omits multiline %s payloads while keeping the failure stack', (prefix) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const diagnostic = createRouterDiagnostic(identity, 'dispatcher.import')!;
    const privatePayload = 'private_table private-row-value\nprivate-second-line';
    const error = new Error(`${prefix}${privatePayload}`);
    error.stack = `Error: ${error.message}\n    at TenantObjectSupervisorDO.runMigration (supervisor-do.ts:1:2)`;
    diagnostic.error('supervisor_call.error', error);

    const record = log.mock.calls[0]![1] as Record<string, unknown>;
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain('private_table');
    expect(serialized).not.toContain('private-row-value');
    expect(serialized).not.toContain('private-second-line');
    expect(record.errorStack).toBe('supervisor-do.ts:1:2');
    expect(record.errorCode).toEqual(expect.stringMatching(/^(?:IMPORT_|LEGACY_|MIGRATION_)/));
    expect(record.retryable).toEqual(expect.any(Boolean));
  });

  it('redacts the whole table name in a page-parity error', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const diagnostic = createRouterDiagnostic(identity, 'dispatcher.import')!;
    diagnostic.error('supervisor_call.error', new Error(
      `Page SHA-256 parity mismatch for ${identity.dispatchScriptName}:${identity.className}:${identity.objectId} ` +
      'table=private table, with punctuation cursor=7: source=0123 target=4567',
    ));
    const serialized = JSON.stringify(log.mock.calls);
    expect(serialized).not.toContain('private');
    expect(serialized).not.toContain('with punctuation');
    expect(serialized).not.toContain('cursor=7');
    expect(log.mock.calls[0]![1]).toMatchObject({
      errorCode: 'IMPORT_INTEGRITY_ERROR', errorMessage: 'Import verification failed.', retryable: false,
    });
  });

  it('records only the category of generic RPC errors without inspecting them', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const inspect = vi.fn(() => { throw new Error('must not inspect tenant error'); });
    const error = Object.defineProperties({}, {
      message: { get: inspect },
      stack: { get: inspect },
      toString: { value: inspect },
    });
    createRouterDiagnostic(identity, 'supervisor.rpcCall')!.error('rpc.error', error);

    expect(inspect).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('tenant_router_diagnostic', expect.objectContaining({
      phase: 'rpc.error', exception: true, valueType: 'object',
    }));
    expect(log.mock.calls[0]![1]).not.toHaveProperty('errorMessage');
    expect(log.mock.calls[0]![1]).not.toHaveProperty('errorStack');
  });

  it('omits response snippets from JSON parser errors but keeps the stack', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new SyntaxError('Unexpected token <, private-response-body is not valid JSON');
    error.stack = `${error.name}: ${error.message}\n    at JSON.parse (<anonymous>)`;
    createRouterDiagnostic(identity, 'dispatcher.import')!.error('supervisor_call.error', error);
    const record = log.mock.calls[0]![1] as Record<string, unknown>;
    expect(record.errorMessage).toBe('The import service returned an invalid response.');
    expect(record.errorCode).toBe('IMPORT_MALFORMED_RESPONSE');
    expect(record.errorName).toBe('SyntaxError');
    expect(record.errorStack).toBeUndefined();
    expect(JSON.stringify(record)).not.toContain('private-response-body');
  });

  it.each(['dispatcher.import', 'supervisor.import'])('classifies retryable %s failures with the source phase', (component) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    createRouterDiagnostic({ ...identity, dispatchScriptName: 'another-private-app' }, component)!.error('import.chunk.error',
      new Error('WfP export shim /__migrate/export-sql failed (HTTP 503, script=private): private-row-value'));
    expect(log.mock.calls[0]![1]).toMatchObject({
      errorCode: 'IMPORT_SHIM_HTTP_ERROR', errorName: 'Error', retryable: true, errorPhase: 'rows',
      errorMessage: 'The legacy export service returned an error.',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });

  it('keeps at most eight allowlisted stack locations and no function names or paths', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error('private-response-body');
    error.stack = [
      error.message,
      '    at privateFunction (/private/tenant-data.js:1:2)',
      ...Array.from({ length: 12 }, (_, i) => `    at privateFunction (/private/supervisor-do.ts:${i + 1}:2)`),
    ].join('\n');
    createRouterDiagnostic(identity, 'supervisor.import')!.error('import.error', error);
    const record = log.mock.calls[0]![1] as { errorStack: string };
    expect(record.errorStack.split('\n')).toEqual(Array.from({ length: 8 }, (_, i) => `supervisor-do.ts:${i + 1}:2`));
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });

  it('never invokes getters or string conversion while classifying import errors', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const inspect = vi.fn(() => { throw new Error('must not inspect tenant error'); });
    const error = Object.defineProperties({}, {
      name: { get: inspect }, message: { get: inspect }, stack: { get: inspect }, toString: { value: inspect },
    });
    createRouterDiagnostic(identity, 'supervisor.import')!.error('import.error', error);
    expect(inspect).not.toHaveBeenCalled();
    expect(log.mock.calls[0]![1]).toMatchObject({
      errorCode: 'IMPORT_UNKNOWN', errorName: 'Error', retryable: false,
      errorMessage: 'The import failed for an unclassified reason.',
    });
  });

  it('never changes the caller outcome when either console method throws', () => {
    vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('log unavailable'); });
    vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('error log unavailable'); });
    const rpcDiagnostic = createRouterDiagnostic(identity, 'supervisor.rpcCall')!;
    const importDiagnostic = createRouterDiagnostic(identity, 'dispatcher.import')!;
    expect(() => rpcDiagnostic.phase('rpc.return')).not.toThrow();
    expect(() => rpcDiagnostic.error('rpc.error', new Error('original failure'))).not.toThrow();
    expect(() => importDiagnostic.error('supervisor_call.error', new Error('original failure'))).not.toThrow();
  });

  it('classifies values without enumerating or reading remote capability getters', () => {
    const get = vi.fn(() => { throw new Error('must not probe remote properties'); });
    const ownKeys = vi.fn(() => { throw new Error('must not enumerate remote properties'); });
    const remote = new Proxy({}, { get, ownKeys });
    const callable = new Proxy(() => {}, { get, ownKeys });
    expect(diagnosticResultKind(remote)).toBe('object');
    expect(diagnosticResultKind(callable)).toBe('callable_capability');
    expect(get).not.toHaveBeenCalled();
    expect(ownKeys).not.toHaveBeenCalled();
    expect(diagnosticResultKind(null)).toBe('null');
    expect(diagnosticResultKind(new Uint8Array([1]))).toBe('bytes');
  });

  it('does not let an uncooperative object change the caller outcome during classification', () => {
    const remote = new Proxy({}, {
      getPrototypeOf() { throw new Error('remote prototype is unavailable'); },
    });
    expect(() => diagnosticResultKind(remote)).not.toThrow();
  });

  it.each([
    ['0'.repeat(64), 'hex'],
    ['name:example', 'name'],
    ['unique:example', 'unique'],
    ['example', 'bare'],
  ])('classifies object identity %s as %s', (objectId, expected) => {
    expect(diagnosticObjectKind(objectId)).toBe(expected);
  });
});
