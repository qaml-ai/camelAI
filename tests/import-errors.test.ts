import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { normalizeImportError, readWfpShimFailure, wfpShimErrorFromHeaders, type ImportErrorCode } from '../workers/dispatcher/src/dynamic/import-errors';

describe('import failure envelopes', () => {
  it.each<[string, ImportErrorCode, boolean]>([
    ['R2 GET failed: private-bundle', 'IMPORT_R2_READ_FAILED', true],
    ['Worker bundle not found: private-bundle', 'IMPORT_BUNDLE_NOT_FOUND', false],
    ['WfP export shim /__migrate/freeze failed (HTTP 502, script=private-app): private-body', 'IMPORT_SHIM_HTTP_ERROR', true],
    ['WfP export shim /__migrate/freeze failed (HTTP 429)', 'IMPORT_RATE_LIMITED', true],
    ['WfP export shim /__migrate/freeze failed (HTTP 403)', 'IMPORT_ACCESS_DENIED', false],
    ['WfP export shim /__migrate/freeze failed (HTTP 404)', 'IMPORT_SHIM_NOT_READY', true],
    ['WfP DO isolate for private-app returned non-shim response', 'IMPORT_SHIM_NOT_READY', true],
    ['Handler does not export a fetch', 'IMPORT_SHIM_NOT_READY', true],
    ['Legacy routing coordination timed out', 'IMPORT_TIMEOUT', true],
    ['fetch failed: private-host', 'IMPORT_NETWORK_ERROR', true],
    ['Connection reset by peer: private-host', 'IMPORT_NETWORK_ERROR', true],
    ['Worker exceeded memory limit: private-app', 'IMPORT_RUNTIME_RESET', true],
    ['Durable Object reset because of private-reason', 'IMPORT_RUNTIME_RESET', true],
    ['The script will never generate a response: code had hung', 'IMPORT_RUNTIME_RESET', true],
    ['Missing MIGRATION_HMAC_SECRET for WfP shard migration', 'IMPORT_CONFIGURATION_ERROR', false],
    ['USER_APP_LOADER binding is required for migration import', 'IMPORT_CONFIGURATION_ERROR', false],
    ['Hex completion requires TENANT_DO_SUPERVISOR', 'IMPORT_CONFIGURATION_ERROR', false],
    ['Dispatcher lacks hex routing support; deploy first', 'IMPORT_CONFIGURATION_ERROR', false],
    ['Missing supervisor identity for migration', 'IMPORT_ROUTING_GUARD', false],
    ['Migration status belongs to a different WfP hex ID', 'IMPORT_ROUTING_GUARD', false],
    ['WfP hex id has already been adopted by another name', 'LEGACY_NAME_CONFLICT', false],
    ['Cannot replace an existing named destination with different named state', 'LEGACY_NAMED_STATE_CONFLICT', false],
    ['Cannot replace an active hex destination with existing named state', 'LEGACY_ACTIVE_STATE_CONFLICT', false],
    ['Migration refused: destination has already admitted Dynamic tenant work', 'IMPORT_DESTINATION_ACTIVE', false],
    ['Invalid durable legacy hex route', 'LEGACY_ROUTE_INVALID', false],
    ['Legacy routing cycle detected', 'LEGACY_ROUTING_CYCLE', false],
    ['WfP name resolution returned an invalid hex id', 'LEGACY_RESOLUTION_INVALID', false],
    ['Importer schema replay failed: private-schema', 'IMPORT_SCHEMA_ERROR', false],
    ['Importer rows failed for private-table: private-body', 'IMPORT_SQL_ERROR', false],
    ['Importer row import failed', 'IMPORT_SQL_ERROR', false],
    ['SQLITE_CONSTRAINT: private-table', 'IMPORT_SQL_ERROR', false],
    ['UNIQUE constraint failed: private-table.private-column', 'IMPORT_SQL_ERROR', false],
    ['Importer KV page failed: private-key', 'IMPORT_STORAGE_ERROR', true],
    ['Importer finalize/integrity_check failed: private-body', 'IMPORT_INTEGRITY_ERROR', false],
    ['Page SHA-256 parity mismatch for private-table', 'IMPORT_INTEGRITY_ERROR', false],
    ['Migration sqlite_sequence mismatch for private-app', 'IMPORT_INTEGRITY_ERROR', false],
    ['SQLite sequence verification failed', 'IMPORT_INTEGRITY_ERROR', false],
    ['Import table count mismatch: private-table', 'IMPORT_INTEGRITY_ERROR', false],
    ['Import alarm was not restored', 'IMPORT_INTEGRITY_ERROR', false],
    ['New import has no verification receipt', 'IMPORT_INTEGRITY_ERROR', false],
    ['Import is not durably complete', 'IMPORT_INTEGRITY_ERROR', false],
    ['Invalid import checkpoint: private-cursor', 'IMPORT_CHECKPOINT_ERROR', false],
    ['Migration cancelled before cutover', 'IMPORT_CANCELED', true],
    ['Response body too large: private-body', 'IMPORT_RESPONSE_TOO_LARGE', false],
    ['Unexpected token private-body is not valid JSON', 'IMPORT_MALFORMED_RESPONSE', false],
    ['Fresh migration refused: another import is in progress', 'DYNAMIC_MIGRATION_PENDING', true],
    ['Durable Object quota exceeded (private-reason)', 'DYNAMIC_QUOTA_EXCEEDED', false],
    ['private-unknown-failure', 'IMPORT_UNKNOWN', false],
  ])('classifies %s without retaining source text', (message, errorCode, retryable) => {
    const result = normalizeImportError(new Error(message));
    expect(result).toMatchObject({ ok: false, errorCode, retryable });
    expect(JSON.stringify(result)).not.toContain('private-');
    expect(Object.keys(result).sort()).toEqual(
      ['ok', 'error', 'errorCode', 'retryable', 'phase', ...(retryable ? ['retryAfterSeconds'] : [])].sort(),
    );
    expect(structuredClone(result)).toEqual(result);
  });

  it.each<[number, ImportErrorCode, boolean]>([
    [400, 'IMPORT_INVALID_REQUEST', false],
    [401, 'IMPORT_ACCESS_DENIED', false],
    [403, 'IMPORT_ACCESS_DENIED', false],
    [404, 'IMPORT_INVALID_REQUEST', false],
    [405, 'IMPORT_INVALID_REQUEST', false],
    [408, 'IMPORT_TIMEOUT', true],
    [413, 'IMPORT_RESPONSE_TOO_LARGE', false],
    [429, 'IMPORT_RATE_LIMITED', true],
    [500, 'IMPORT_UNKNOWN', true],
    [504, 'IMPORT_TIMEOUT', true],
  ])('classifies HTTP %i with a canonical message', (httpStatus, errorCode, retryable) => {
    expect(normalizeImportError({ error: 'private-body' }, { httpStatus })).toMatchObject({ errorCode, retryable });
  });

  it('preserves only bounded namespace rejection evidence through error envelopes', async () => {
    const evidence = { kind: 'namespace_id_rejected', hexHash: 'a'.repeat(64),
      bindingsChecked: 2, bindingFingerprint: 'b'.repeat(64), privateData: 'private-body' };
    const source = { ok: false, errorCode: 'WFP_HEX_UNADDRESSABLE', phase: 'routing',
      shimVersion: 4, errorName: 'TypeError', unaddressableEvidence: evidence };
    const error = await readWfpShimFailure(Response.json(source, { status: 400 }));
    const normalized = normalizeImportError(error);
    expect(normalized).toMatchObject({ errorCode: 'WFP_HEX_UNADDRESSABLE', retryable: false,
      phase: 'routing', sourceHttpStatus: 400, shimVersion: 4,
      unaddressableEvidence: { kind: 'namespace_id_rejected', hexHash: 'a'.repeat(64),
        bindingsChecked: 2, bindingFingerprint: 'b'.repeat(64) } });
    expect(JSON.stringify(normalized)).not.toContain('private-');
    expect(normalizeImportError(normalized)).toEqual(normalized);
    expect(normalizeImportError({ ...source, unaddressableEvidence: { ...evidence, bindingsChecked: 0 } })
      .unaddressableEvidence).toBeUndefined();
  });

  it('reads foreign-realm Error and inherited data names', () => {
    const foreignError = runInNewContext('new TypeError("fetch failed: private-host")');
    expect(foreignError).not.toBeInstanceOf(Error);
    expect(normalizeImportError(foreignError).errorCode).toBe('IMPORT_NETWORK_ERROR');
    const timeout = Object.create({ name: 'TimeoutError' });
    expect(normalizeImportError(timeout).errorCode).toBe('IMPORT_TIMEOUT');
  });

  it('never invokes accessors, coercion, cause, or attached capabilities', () => {
    const getter = vi.fn(() => { throw new Error('must not run'); });
    const coercion = vi.fn(() => { throw new Error('must not run'); });
    const value = Object.create({ get name() { return getter(); } });
    for (const key of ['message', 'error', 'errorCode', 'code', 'phase', 'status', 'httpStatus', 'retryAfterSeconds', 'retryAfter', 'cause', 'stack']) {
      Object.defineProperty(value, key, { get: getter });
    }
    value.toString = coercion;
    value[Symbol.toPrimitive] = coercion;
    value.stream = new ReadableStream();
    expect(normalizeImportError(value)).toMatchObject({ errorCode: 'IMPORT_UNKNOWN' });
    expect(getter).not.toHaveBeenCalled();
    expect(coercion).not.toHaveBeenCalled();
  });

  it('handles revoked proxies and primitive thrown values without throwing', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const value of [proxy, undefined, null, 42, true, Symbol('private'), () => 'private']) {
      expect(normalizeImportError(value)).toMatchObject({ errorCode: 'IMPORT_UNKNOWN' });
    }
  });

  it('preserves allowlisted structured codes and replaces all source text', () => {
    const result = normalizeImportError({
      ok: false, errorCode: 'LEGACY_ACTIVE_STATE_CONFLICT', error: 'private-body', message: 'fetch failed',
      phase: 'routing', retryable: true, retryAfterSeconds: 30, cause: new ReadableStream(),
    }, { phase: 'import', httpStatus: 502 });
    expect(result).toEqual({
      ok: false, errorCode: 'LEGACY_ACTIVE_STATE_CONFLICT', error: 'Multiple active destinations contain state.',
      phase: 'routing', retryable: false,
    });
    expect(normalizeImportError(result)).toEqual(result);
  });

  it('rejects unknown codes and phases while preserving safe fallback context', () => {
    expect(normalizeImportError({ errorCode: '__proto__', code: 'PRIVATE_CODE', phase: 'private-phase', error: 'private-body' }, { phase: 'r2_read' }))
      .toMatchObject({ errorCode: 'IMPORT_R2_READ_FAILED', phase: 'r2_read' });
    expect(normalizeImportError(new Error('private-body'), { phase: 'private-phase' }))
      .toMatchObject({ errorCode: 'IMPORT_UNKNOWN', phase: 'unknown' });
    expect(normalizeImportError(new SyntaxError('private-body'), { phase: 'freeze' }))
      .toMatchObject({ errorCode: 'IMPORT_SHIM_NOT_READY', phase: 'freeze' });
    expect(normalizeImportError({ error: 'private-body' }, { phase: 'freeze', httpStatus: 404 }))
      .toMatchObject({ errorCode: 'IMPORT_SHIM_NOT_READY', phase: 'freeze' });
  });

  it.each<[unknown, number]>([
    [undefined, 2], [NaN, 2], [Infinity, 2], [-5, 2], [0, 2], ['30', 2], [0.1, 1], [2.1, 3], [5000, 3600],
  ])('bounds retry-after %s', (retryAfterSeconds, expected) => {
    expect(normalizeImportError({ errorCode: 'IMPORT_TIMEOUT', retryAfterSeconds }).retryAfterSeconds).toBe(expected);
  });

  it('supports legacy code/retryAfter data without retaining raw metadata', () => {
    expect(normalizeImportError({ code: 'DYNAMIC_MIGRATION_PENDING', retryAfter: 5, phase: 'routing', stack: 'private-stack' }))
      .toEqual({
        ok: false, error: 'The legacy migration is still in progress.', errorCode: 'DYNAMIC_MIGRATION_PENDING',
        retryable: true, phase: 'routing', retryAfterSeconds: 5,
      });
  });

  it('does not re-read a proxy code after validating its first value', () => {
    let reads = 0;
    const value = new Proxy({}, {
      getOwnPropertyDescriptor(_target, key) {
        if (key === 'code') return { configurable: true, value: ++reads === 1 ? 'IMPORT_TIMEOUT' : {} };
      },
    });
    expect(normalizeImportError(value).errorCode).toBe('IMPORT_TIMEOUT');
    expect(reads).toBe(1);
  });

  it.each<[string, string]>([
    ['freeze', 'freeze'], ['schema', 'schema'], ['rows', 'rows'], ['export-sql', 'rows'],
    ['kv-page', 'kv'], ['export-kv', 'kv'], ['verify-counts', 'verify'], ['verify', 'verify'], ['unfreeze', 'cutover'],
  ])('infers the source phase for /__migrate/%s despite a generic import fallback', (path, phase) => {
    const result = normalizeImportError(new Error(`WfP export shim /__migrate/${path} failed (HTTP 500): private-body`), { phase: 'import' });
    expect(result).toMatchObject({ errorCode: 'IMPORT_SHIM_HTTP_ERROR', phase });
  });

  it('uses classified source phases before generic import but keeps explicit phases', () => {
    expect(normalizeImportError(new Error('Worker bundle not found: private'), { phase: 'import' }).phase).toBe('bundle');
    expect(normalizeImportError(new Error('SQLite sequence verification failed'), { phase: 'import' }).phase).toBe('verify');
    expect(normalizeImportError(new Error('Importer row import failed'), { phase: 'import' }).phase).toBe('rows');
    expect(normalizeImportError(new Error('Importer row import failed'), { phase: 'checkpoint' }).phase).toBe('checkpoint');
    const unknown = normalizeImportError({ error: 'private' }, { httpStatus: 500, phase: 'import' });
    expect(unknown).toMatchObject({ errorCode: 'IMPORT_UNKNOWN', retryable: true, phase: 'import' });
    expect(normalizeImportError(unknown)).toEqual(unknown);
  });

  it.each([401, 403])('keeps source shim HTTP%i ahead of the outer import HTTP500', (status) => {
    const value = new Error(`WfP export shim /__migrate/verify-counts failed (HTTP ${status}, script=private-app): private-body`);
    const result = normalizeImportError(value, { httpStatus: 500, phase: 'import' });
    expect(result).toMatchObject({ errorCode: 'IMPORT_ACCESS_DENIED', retryable: false, phase: 'verify' });
    expect(result.retryAfterSeconds).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('private-');
  });

  it('preserves source HTTP classification in verification and structured codes before status', () => {
    const error = 'WfP export shim /__migrate/verify failed (HTTP 500): private-body';
    expect(normalizeImportError(new Error(error), { httpStatus: 500, phase: 'verify' }))
      .toMatchObject({ errorCode: 'IMPORT_SHIM_HTTP_ERROR', retryable: true, phase: 'verify' });
    expect(normalizeImportError({ error, errorCode: 'IMPORT_DESTINATION_ACTIVE' }, { httpStatus: 500, phase: 'import' }))
      .toMatchObject({ errorCode: 'IMPORT_DESTINATION_ACTIVE', retryable: false });
  });

  it.each<[string, string, string, ImportErrorCode, boolean]>([
    ['WFP_SHIM_HTTP', 'WfP export shim /__migrate/freeze failed (HTTP 403): private-body', 'import', 'IMPORT_ACCESS_DENIED', false],
    ['WFP_SHIM_HTTP', 'WfP export shim /__migrate/verify failed (HTTP 503): private-body', 'import', 'IMPORT_SHIM_HTTP_ERROR', true],
    ['MIGRATION_IMPORTER_FAILED', 'Importer schema replay failed: private-body', 'import', 'IMPORT_SCHEMA_ERROR', false],
    ['MIGRATION_IMPORTER_FAILED', 'Importer row import failed: private-body', 'import', 'IMPORT_SQL_ERROR', false],
    ['RPC_SYNTAX_ERROR', 'private-body', 'freeze', 'IMPORT_SHIM_NOT_READY', true],
  ])('refines legacy RPC bucket %s from source metadata', (code, message, phase, errorCode, retryable) => {
    const result = normalizeImportError({ code, message, ...(code === 'RPC_SYNTAX_ERROR' ? { name: 'SyntaxError' } : {}) }, { httpStatus: 500, phase });
    expect(result).toMatchObject({ errorCode, retryable });
    expect(JSON.stringify(result)).not.toContain('private-');
  });

  it.each<[string, string, boolean]>([
    ['WFP_AUTH_MISSING', 'auth', false],
    ['WFP_AUTH_TIMESTAMP_INVALID', 'auth', false],
    ['WFP_AUTH_TIMESTAMP_EXPIRED', 'auth', true],
    ['WFP_AUTH_SIGNATURE_MISMATCH', 'auth', false],
    ['WFP_BINDING_NOT_FOUND', 'routing', false],
    ['WFP_IDENTITY_INVALID', 'routing', false],
    ['WFP_DO_NOT_READY', 'freeze', true],
    ['WFP_DO_UNVERSIONED_RESPONSE', 'freeze', true],
    ['WFP_FREEZE_IDENTITY_MISMATCH', 'routing', false],
    ['WFP_DO_MEMORY_LIMIT', 'freeze', true],
    ['WFP_DO_RUNTIME_RESET', 'freeze', true],
    ['WFP_FREEZE_STORAGE_FAILED', 'storage', true],
    ['WFP_FREEZE_SCHEMA_FAILED', 'schema', false],
    ['WFP_FREEZE_KV_FAILED', 'kv', true],
    ['WFP_FREEZE_ALARM_FAILED', 'alarm', true],
    ['WFP_FREEZE_PAYLOAD_INVALID', 'freeze', false],
    ['WFP_SHIM_INTERNAL', 'freeze', true],
    ['WFP_MAINTENANCE', 'routing', true],
  ])('preserves versioned shim error %s without trusting source text', (code, phase, retryable) => {
    const error = wfpShimErrorFromHeaders(new Headers({
      'x-chiridion-shim-version': '2',
      'x-chiridion-shim-error-code': code,
      'x-chiridion-shim-phase': phase,
      'x-chiridion-shim-error-reason': 'private-tenant-data',
    }), 503);
    expect(error).toBeInstanceOf(Error);
    expect(normalizeImportError(error, { httpStatus: 500 })).toMatchObject({ errorCode: code, phase, retryable });
    expect(error).toMatchObject({ code, sourceHttpStatus: 503 });
    expect(JSON.stringify(error)).not.toContain('private-tenant-data');
  });

  it('ignores unversioned or unknown shim header codes and invalid phase text', () => {
    expect(wfpShimErrorFromHeaders(new Headers({ 'x-chiridion-shim-error-code': 'WFP_AUTH_MISSING' }), 503)).toBeUndefined();
    expect(wfpShimErrorFromHeaders(new Headers({
      'x-chiridion-shim-version': '2', 'x-chiridion-shim-error-code': 'private-tenant-code',
    }), 503)).toBeUndefined();
    const error = wfpShimErrorFromHeaders(new Headers({
      'x-chiridion-shim-version': '2', 'x-chiridion-shim-error-code': 'WFP_AUTH_MISSING',
      'x-chiridion-shim-phase': 'private-tenant-phase',
    }), 503);
    expect(normalizeImportError(error)).toMatchObject({ errorCode: 'WFP_AUTH_MISSING', phase: 'auth' });
    expect(JSON.stringify(error)).not.toContain('private-tenant');
  });

});

describe('bounded WfP failure response diagnostics', () => {
  it('reads a coded JSON failure without relying on response headers', async () => {
    const error = await readWfpShimFailure(Response.json({
      ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED', errorName: 'TypeError',
      phase: 'storage', retryable: false, shimVersion: 3,
      reason: 'private-source-reason', stack: 'private-stack', tenantValue: 'private-value',
    }, { status: 503 }));
    const failure = normalizeImportError(error, { httpStatus: 500 });
    expect(failure).toMatchObject({
      errorCode: 'WFP_FREEZE_STORAGE_FAILED', errorName: 'TypeError', phase: 'storage',
      sourceHttpStatus: 503, shimVersion: 3, responseKind: 'coded_json', retryable: true,
      sourceBody: {
        ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED', errorName: 'TypeError',
        reason: 'The legacy freeze marker could not be saved.', phase: 'storage',
        retryable: true, shimVersion: 3,
      },
    });
    expect(JSON.stringify(failure)).not.toContain('private-');
    expect(normalizeImportError(failure)).toEqual(failure);
    expect(structuredClone(failure)).toEqual(failure);
  });

  it('retains version-3 header metadata with an empty body', async () => {
    const error = await readWfpShimFailure(new Response(null, { status: 503, headers: {
      'x-chiridion-shim-version': '3',
      'x-chiridion-shim-error-code': 'WFP_DO_INITIALIZATION_FAILED',
      'x-chiridion-shim-phase': 'transport',
      'x-chiridion-shim-error-name': 'RangeError',
    } }));
    expect(normalizeImportError(error)).toMatchObject({
      errorCode: 'WFP_DO_INITIALIZATION_FAILED', errorName: 'RangeError',
      sourceHttpStatus: 503, shimVersion: 3, responseKind: 'empty',
    });
  });

  it('classifies a bare 503 without retaining the source text', async () => {
    const error = await readWfpShimFailure(new Response('private-tenant-maintenance', { status: 503 }));
    const failure = normalizeImportError(error);
    expect(failure).toMatchObject({
      errorCode: 'WFP_DO_HTTP_ERROR', errorName: 'UnknownError',
      sourceHttpStatus: 503, responseKind: 'non_json', retryable: true,
    });
    expect(failure.sourceBody).toBeUndefined();
    expect(JSON.stringify(failure)).not.toContain('private-');
  });

  it.each([404, 405])('distinguishes an unready legacy handler returning HTTP %i', async (status) => {
    const failure = normalizeImportError(await readWfpShimFailure(new Response('old-handler-private-body', { status })));
    expect(failure).toMatchObject({ errorCode: 'WFP_DO_NOT_READY', sourceHttpStatus: status, responseKind: 'non_json' });
    expect(JSON.stringify(failure)).not.toContain('private-body');
  });

  it('replaces custom error names and removes unrecognized JSON fields', async () => {
    const failure = normalizeImportError(await readWfpShimFailure(Response.json({
      ok: false, errorCode: 'WFP_SHIM_INTERNAL', errorName: 'PrivateTenantErrorName',
      reason: 'private-tenant-text', phase: 'private-phase', shimVersion: 3,
      credential: 'private-credential', cause: { nested: 'private-cause' },
    }, { status: 500 })));
    expect(failure).toMatchObject({
      errorCode: 'WFP_SHIM_INTERNAL', errorName: 'UnknownError', responseKind: 'coded_json',
      sourceBody: { errorName: 'UnknownError', phase: 'freeze', reason: 'The legacy export shim encountered an internal failure.' },
    });
    expect(JSON.stringify(failure)).not.toMatch(/private-|PrivateTenant/);
    expect(normalizeImportError(failure)).toEqual(failure);
  });

  it('keeps trusted header diagnostics when a JSON body has an unknown code', async () => {
    const error = await readWfpShimFailure(Response.json({
      ok: false, errorCode: 'private-code', reason: 'private-body',
    }, { status: 503, headers: {
      'x-chiridion-shim-version': '3',
      'x-chiridion-shim-error-code': 'WFP_DO_MEMORY_LIMIT',
      'x-chiridion-shim-error-name': 'Error',
    } }));
    const failure = normalizeImportError(error);
    expect(failure).toMatchObject({ errorCode: 'WFP_DO_MEMORY_LIMIT', responseKind: 'unrecognized_json', shimVersion: 3 });
    expect(failure.sourceBody).toBeUndefined();
    expect(JSON.stringify(failure)).not.toContain('private-');
  });

  it('cancels oversized failure bodies without waiting for the producer cancellation', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(4097)); },
      cancel,
    });
    const failure = normalizeImportError(await readWfpShimFailure(new Response(body, { status: 503 })));
    expect(failure).toMatchObject({ errorCode: 'WFP_DO_HTTP_ERROR', responseKind: 'too_large' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('stops reading an endless error stream at the byte limit', async () => {
    let pulls = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulls += 1; controller.enqueue(new Uint8Array(1024)); },
      cancel,
    });
    const failure = normalizeImportError(await readWfpShimFailure(new Response(body, { status: 503 })));
    expect(failure.responseKind).toBe('too_large');
    expect(cancel).toHaveBeenCalledOnce();
    expect(pulls).toBeLessThan(10);
  });

  it('times out a stalled error stream and never waits for its cancellation', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const body = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}), cancel });
      const result = readWfpShimFailure(new Response(body, { status: 503 }));
      await vi.advanceTimersByTimeAsync(1001);
      expect(normalizeImportError(await result)).toMatchObject({ errorCode: 'WFP_DO_HTTP_ERROR', responseKind: 'timeout' });
      expect(cancel).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('classifies read errors without exposing the stream error', async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('private-reader-error')); } });
    const failure = normalizeImportError(await readWfpShimFailure(new Response(body, { status: 503 })));
    expect(failure).toMatchObject({ errorCode: 'WFP_DO_HTTP_ERROR', responseKind: 'read_error' });
    expect(JSON.stringify(failure)).not.toContain('private-reader-error');
  });

  it('does not invoke getters on source diagnostics when normalizing repeatedly', () => {
    const getter = vi.fn(() => { throw new Error('private-getter'); });
    const sourceBody = { ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED' };
    for (const key of ['reason', 'phase', 'errorName', 'shimVersion', 'stack', 'cause']) {
      Object.defineProperty(sourceBody, key, { get: getter });
    }
    const input = { errorCode: 'WFP_FREEZE_STORAGE_FAILED', sourceBody };
    for (const key of ['errorName', 'sourceHttpStatus', 'shimVersion', 'responseKind']) {
      Object.defineProperty(input, key, { get: getter });
    }
    const failure = normalizeImportError(input);
    expect(normalizeImportError(failure)).toEqual(failure);
    expect(getter).not.toHaveBeenCalled();
    expect(JSON.stringify(failure)).not.toContain('private-getter');
  });
});
