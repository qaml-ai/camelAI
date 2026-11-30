/** Safe, data-only import failures shared by the dispatcher and operator tools. */
const ERROR_DEFINITIONS = {
  IMPORT_R2_READ_FAILED: ['Import storage could not be read.', true, 'bundle'],
  IMPORT_BUNDLE_NOT_FOUND: ['The import worker bundle is unavailable.', false, 'bundle'],
  IMPORT_SHIM_HTTP_ERROR: ['The legacy export service returned an error.', true, 'freeze'],
  IMPORT_SHIM_NOT_READY: ['The legacy export service is not ready.', true, 'freeze'],
  IMPORT_TIMEOUT: ['The import operation timed out.', true, 'transport'],
  IMPORT_NETWORK_ERROR: ['The import service could not be reached.', true, 'transport'],
  IMPORT_RUNTIME_RESET: ['The import runtime was interrupted.', true, 'import'],
  IMPORT_CONFIGURATION_ERROR: ['The import service configuration is incomplete.', false, 'import'],
  IMPORT_ROUTING_GUARD: ['The import identity or route could not be validated.', false, 'routing'],
  IMPORT_DESTINATION_ACTIVE: ['The destination has already served tenant work.', false, 'routing'],
  IMPORT_SCHEMA_ERROR: ['The import schema could not be applied.', false, 'schema'],
  IMPORT_SQL_ERROR: ['The import database operation failed.', false, 'rows'],
  IMPORT_STORAGE_ERROR: ['The import storage operation failed.', true, 'storage'],
  IMPORT_INTEGRITY_ERROR: ['Import verification failed.', false, 'verify'],
  IMPORT_CHECKPOINT_ERROR: ['The import checkpoint could not be read or saved.', false, 'checkpoint'],
  IMPORT_CANCELED: ['The import was canceled before cutover.', true, 'cutover'],
  IMPORT_RESPONSE_TOO_LARGE: ['The import response exceeded the supported size.', false, 'response'],
  IMPORT_MALFORMED_RESPONSE: ['The import service returned an invalid response.', false, 'response'],
  IMPORT_ACCESS_DENIED: ['The import service refused authorization.', false, 'transport'],
  IMPORT_INVALID_REQUEST: ['The import request was rejected.', false, 'import'],
  IMPORT_RATE_LIMITED: ['The import service is temporarily rate limited.', true, 'transport'],
  IMPORT_UNKNOWN: ['The import failed for an unclassified reason.', false, 'unknown'],
  // Older RPC envelopes already expose these codes. Keep them stable, but never
  // forward their message, cause, stack, or attached RPC capabilities.
  DYNAMIC_MIGRATION_PENDING: ['The legacy migration is still in progress.', true, 'routing'],
  LEGACY_ROUTE_INVALID: ['The durable legacy route is invalid.', false, 'routing'],
  LEGACY_NAME_CONFLICT: ['The legacy object is assigned to another name.', false, 'routing'],
  LEGACY_NAMED_STATE_CONFLICT: ['Multiple named destinations contain state.', false, 'routing'],
  LEGACY_ACTIVE_STATE_CONFLICT: ['Multiple active destinations contain state.', false, 'routing'],
  LEGACY_CONTROL_TIMEOUT: ['Legacy routing coordination timed out.', true, 'routing'],
  LEGACY_ROUTING_CYCLE: ['The legacy route contains a cycle.', false, 'routing'],
  LEGACY_RESOLUTION_INVALID: ['Legacy name resolution returned an invalid identity.', false, 'routing'],
  WFP_SHIM_HTTP: ['The legacy export service returned an error.', true, 'freeze'],
  WFP_SHIM_NOT_READY: ['The legacy export service is not ready.', true, 'freeze'],
  WFP_AUTH_MISSING: ['The legacy export request is missing authentication.', false, 'auth'],
  WFP_AUTH_TIMESTAMP_INVALID: ['The legacy export request timestamp is invalid.', false, 'auth'],
  WFP_AUTH_TIMESTAMP_EXPIRED: ['The legacy export request timestamp is outside the allowed window.', true, 'auth'],
  WFP_AUTH_SIGNATURE_MISMATCH: ['The legacy export signing key does not match.', false, 'auth'],
  WFP_BINDING_NOT_FOUND: ['The legacy export namespace binding is unavailable.', false, 'routing'],
  WFP_IDENTITY_INVALID: ['The legacy export object identity is invalid.', false, 'routing'],
  WFP_HEX_UNADDRESSABLE: ['Every current legacy namespace rejects the listed object ID.', false, 'routing'],
  WFP_HEX_CLASS_MISMATCH: ['The listed object ID belongs to a different current legacy class.', false, 'routing'],
  WFP_DO_NOT_READY: ['The legacy object has not activated the export shim.', true, 'freeze'],
  WFP_DO_UNVERSIONED_RESPONSE: ['The legacy object returned an unversioned migration response.', true, 'freeze'],
  WFP_DO_INITIALIZATION_FAILED: ['The legacy object could not initialize.', true, 'freeze'],
  WFP_DO_HTTP_ERROR: ['The legacy object returned an HTTP failure without a diagnostic code.', true, 'freeze'],
  WFP_SHIM_FETCH_FAILED: ['The legacy export request failed before a response was received.', true, 'transport'],
  WFP_FREEZE_IDENTITY_MISMATCH: ['The legacy freeze response belongs to a different object.', false, 'routing'],
  WFP_DO_MEMORY_LIMIT: ['The legacy object exceeded its memory limit.', true, 'freeze'],
  WFP_DO_RUNTIME_RESET: ['The legacy object runtime was interrupted.', true, 'freeze'],
  WFP_FREEZE_STORAGE_FAILED: ['The legacy freeze marker could not be saved.', true, 'storage'],
  WFP_FREEZE_SCHEMA_FAILED: ['The legacy database schema could not be inspected.', false, 'schema'],
  WFP_FREEZE_KV_FAILED: ['The legacy key count could not be read.', true, 'kv'],
  WFP_FREEZE_ALARM_FAILED: ['The legacy alarm could not be read.', true, 'alarm'],
  WFP_FREEZE_PAYLOAD_INVALID: ['The legacy export shim returned an invalid freeze payload.', false, 'freeze'],
  WFP_SHIM_INTERNAL: ['The legacy export shim encountered an internal failure.', true, 'freeze'],
  WFP_MAINTENANCE: ['The legacy object is serving migration maintenance responses.', true, 'routing'],
  MIGRATION_DESTINATION_ACTIVE: ['The destination has already served tenant work.', false, 'routing'],
  MIGRATION_IMPORTER_FAILED: ['The migration importer failed.', false, 'import'],
  MIGRATION_PARITY_FAILED: ['Import verification failed.', false, 'verify'],
  DYNAMIC_QUOTA_EXCEEDED: ['The destination storage quota was exceeded.', false, 'storage'],
  CHIRIDION_QUOTA_EXCEEDED: ['The destination storage quota was exceeded.', false, 'storage'],
  RPC_SYNTAX_ERROR: ['The import service returned an invalid response.', false, 'response'],
} as const;

export type ImportErrorCode = keyof typeof ERROR_DEFINITIONS;

const PHASES = [
  'unknown', 'import', 'auth', 'routing', 'bundle', 'r2_read', 'storage', 'freeze',
  'schema', 'rows', 'kv', 'finalize', 'verify', 'checkpoint', 'alarm',
  'cutover', 'transport', 'response', 'status',
] as const;
export type ImportErrorPhase = typeof PHASES[number];

export interface ImportErrorEnvelope {
  ok: false;
  error: string;
  errorCode: ImportErrorCode;
  retryable: boolean;
  phase: ImportErrorPhase;
  retryAfterSeconds?: number;
  errorName?: string;
  sourceHttpStatus?: number;
  shimVersion?: number;
  responseKind?: string;
  /** A sanitized copy of the source JSON, never its arbitrary text or fields. */
  sourceBody?: SafeShimFailureBody;
  unaddressableEvidence?: UnaddressableEvidence;
}

export interface UnaddressableEvidence {
  kind: 'namespace_id_rejected';
  hexHash: string;
  bindingsChecked: number;
  bindingFingerprint: string;
}

/** Only fixed protocol fields survive; never evaluate remote getters. */
export function safeUnaddressableEvidence(value: unknown): UnaddressableEvidence | undefined {
  const hexHash = dataProperty(value, 'hexHash');
  const bindingFingerprint = dataProperty(value, 'bindingFingerprint');
  const bindingsChecked = dataProperty(value, 'bindingsChecked');
  if (dataProperty(value, 'kind') !== 'namespace_id_rejected' ||
      typeof hexHash !== 'string' || !/^[0-9a-f]{64}$/.test(hexHash) ||
      typeof bindingFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(bindingFingerprint) ||
      typeof bindingsChecked !== 'number' || !Number.isSafeInteger(bindingsChecked) || bindingsChecked < 1) return undefined;
  return { kind: 'namespace_id_rejected', hexHash, bindingFingerprint, bindingsChecked };
}

interface SafeShimFailureBody {
  ok: false;
  errorCode: ImportErrorCode;
  reason: string;
  errorName: string;
  phase: ImportErrorPhase;
  retryable: boolean;
  shimVersion?: number;
  sourceHttpStatus?: number;
  unaddressableEvidence?: UnaddressableEvidence;
}

export function safeImportErrorName(value: unknown): string {
  return typeof value === 'string' && ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
    'URIError', 'EvalError', 'AggregateError', 'DOMException', 'AbortError', 'TimeoutError', 'DataCloneError',
    'QuotaExceededError', 'UnknownError'].includes(value) ? value : 'UnknownError';
}

const RESPONSE_KINDS = ['coded_json', 'empty', 'non_json', 'unrecognized_json', 'too_large', 'timeout', 'read_error', 'transport_error'] as const;

function safeVersion(value: unknown): number | undefined {
  const version = typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value;
  return typeof version === 'number' && Number.isInteger(version) && version > 0 && version <= 999 ? version : undefined;
}

function safeShimBody(value: unknown): SafeShimFailureBody | undefined {
  const code = dataProperty(value, 'errorCode');
  if (dataProperty(value, 'ok') !== false || !validCode(code) || !code.startsWith('WFP_')) return undefined;
  const [reason, retryable, defaultPhase] = ERROR_DEFINITIONS[code];
  const phase = dataProperty(value, 'phase');
  const shimVersion = safeVersion(dataProperty(value, 'shimVersion'));
  const sourceHttpStatus = statusCode(dataProperty(value, 'sourceHttpStatus'));
  const unaddressableEvidence = code === 'WFP_HEX_UNADDRESSABLE'
    ? safeUnaddressableEvidence(dataProperty(value, 'unaddressableEvidence')) : undefined;
  return { ok: false, errorCode: code, reason, retryable,
    errorName: safeImportErrorName(dataProperty(value, 'errorName')),
    phase: validPhase(phase) ? phase : defaultPhase,
    ...(shimVersion === undefined ? {} : { shimVersion }),
    ...(sourceHttpStatus === undefined ? {} : { sourceHttpStatus }),
    ...(unaddressableEvidence ? { unaddressableEvidence } : {}),
  };
}

/** Error names may be inherited in another realm; never evaluate accessors. */
function dataProperty(value: unknown, key: string): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined;
  try {
    let object: object | null = value as object;
    for (let depth = 0; object !== null && depth < 5; depth += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (descriptor) return 'value' in descriptor ? descriptor.value : undefined;
      object = Object.getPrototypeOf(object);
    }
  } catch { /* Revoked proxies and RPC capabilities are not error metadata. */ }
  return undefined;
}

function text(value: unknown, limit = 8192): string {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function validCode(value: unknown): value is ImportErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_DEFINITIONS, value);
}

function validPhase(value: unknown): value is ImportErrorPhase {
  return typeof value === 'string' && (PHASES as readonly string[]).includes(value);
}

function statusCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function inferredPhase(message: string): ImportErrorPhase | undefined {
  const sourcePath = /\/__migrate\/([a-z-]+)(?:\b|[/?])/i.exec(message)?.[1]?.toLowerCase();
  if (sourcePath === 'freeze') return 'freeze';
  if (sourcePath === 'schema') return 'schema';
  if (sourcePath === 'rows' || sourcePath === 'export-sql') return 'rows';
  if (sourcePath === 'kv-page' || sourcePath === 'export-kv') return 'kv';
  if (sourcePath === 'verify-counts' || sourcePath === 'verify') return 'verify';
  if (sourcePath === 'unfreeze') return 'cutover';
  if (/importer schema/i.test(message)) return 'schema';
  if (/importer (?:rows|row import)/i.test(message)) return 'rows';
  if (/importer kv/i.test(message)) return 'kv';
  if (/importer finalize/i.test(message)) return 'finalize';
  return undefined;
}

function classify(name: string, message: string, phase: ImportErrorPhase | undefined, status: number | undefined): ImportErrorCode {
  if (/migration is still in progress|another import is in progress/i.test(message)) return 'DYNAMIC_MIGRATION_PENDING';
  if (/worker bundle not found|missing (?:worker )?bundle/i.test(message) || name === 'WorkerBundleNotFoundError') return 'IMPORT_BUNDLE_NOT_FOUND';
  if (/destination has already (?:admitted|served)/i.test(message)) return 'IMPORT_DESTINATION_ACTIVE';
  if (/cannot replace an active hex destination/i.test(message)) return 'LEGACY_ACTIVE_STATE_CONFLICT';
  if (/cannot replace an existing named destination/i.test(message)) return 'LEGACY_NAMED_STATE_CONFLICT';
  if (/already been adopted by another name/i.test(message)) return 'LEGACY_NAME_CONFLICT';
  if (/legacy routing cycle/i.test(message)) return 'LEGACY_ROUTING_CYCLE';
  if (/invalid durable legacy hex route/i.test(message)) return 'LEGACY_ROUTE_INVALID';
  if (/name resolution returned an invalid hex/i.test(message)) return 'LEGACY_RESOLUTION_INVALID';
  if (/checkpoint/i.test(message)) return 'IMPORT_CHECKPOINT_ERROR';
  if (/parity|integrity[_ ]?(?:check|ok)?|digest.*mismatch|sqlite[ _-]sequence.*(?:mismatch|verification|failed)|verification (?:failed|receipt)|(?:table|kv|row).*count mismatch|alarm (?:was not|not) restored|not durably complete/i.test(message)) return 'IMPORT_INTEGRITY_ERROR';
  if (/migration cancel(?:ed|led) before cutover/i.test(message)) return 'IMPORT_CANCELED';
  if (/memory limit|out of memory|isolate.*(?:reset|evict)|(?:durable object|runtime).*reset|exceeded.*memory|code had hung/i.test(message)) return 'IMPORT_RUNTIME_RESET';
  if (/timed? ?out|timeout|deadline (?:exceeded|expired)/i.test(message) || name === 'TimeoutError' || status === 408 || status === 504) return 'IMPORT_TIMEOUT';
  if (/non-shim response|handler does not export a fetch|^WfP export shim freeze failed$/i.test(message) ||
      ((status === 404 || status === 405) && (phase === 'freeze' || /wfp export shim/i.test(message)))) return 'IMPORT_SHIM_NOT_READY';
  if (/response.*(?:too large|size.*exceed)|body.*(?:too large|size.*exceed)/i.test(message) || status === 413) return 'IMPORT_RESPONSE_TOO_LARGE';
  if (/unexpected token|not valid json|invalid json|malformed response|unexpected end of json/i.test(message) || name === 'SyntaxError') {
    return phase === 'freeze' ? 'IMPORT_SHIM_NOT_READY' : 'IMPORT_MALFORMED_RESPONSE';
  }
  if (/missing.*(?:binding|secret)|binding.*(?:required|not configured)|requires (?:TENANT_DO_SUPERVISOR|USER_APP_LOADER)|lacks hex routing support|hex completion never permits force/i.test(message)) return 'IMPORT_CONFIGURATION_ERROR';
  if (/missing.*(?:supervisor )?identity|identity mismatch|different wfp hex|another wfp hex|expected.*(?:identity|hex)|requires.*(?:identity|hex|name)|legacy route|conflict (?:metadata|candidate|hold|resolution)|name claim/i.test(message)) return 'IMPORT_ROUTING_GUARD';
  if (/importer schema replay failed|schema.*(?:replay|apply|invalid)|(?:ddl|create table).*failed/i.test(message)) return 'IMPORT_SCHEMA_ERROR';
  if (/importer (?:rows|row import) failed|sqlite|sql(?:ite)?_error|sql(?:ite)?_constraint|foreign key constraint|unique constraint|not null constraint|no such (?:table|column)|syntax error|database.*(?:malformed|locked)|too many sql variables/i.test(message)) return 'IMPORT_SQL_ERROR';
  if (/importer kv page failed/i.test(message)) return 'IMPORT_STORAGE_ERROR';
  if (/\br2(?:_bucket|bucket|\b).*\b(?:get|read|error|failed)|\b(?:get|read).*\br2\b/i.test(message) || name === 'R2Error' || phase === 'r2_read') return 'IMPORT_R2_READ_FAILED';
  if (/quota exceeded/i.test(message)) return 'DYNAMIC_QUOTA_EXCEEDED';
  if (status === 401 || status === 403) return 'IMPORT_ACCESS_DENIED';
  if (status === 429) return 'IMPORT_RATE_LIMITED';
  if (/wfp export shim.*failed.*http/i.test(message)) return 'IMPORT_SHIM_HTTP_ERROR';
  if (/network|fetch failed|failed to fetch|connection (?:reset|closed|refused)|disconnected|econnreset|enotfound|socket|dns/i.test(message)) return 'IMPORT_NETWORK_ERROR';
  if (name === 'AbortError') return 'IMPORT_CANCELED';
  if (phase === 'checkpoint') return 'IMPORT_CHECKPOINT_ERROR';
  if (phase === 'bundle') return 'IMPORT_R2_READ_FAILED';
  if (phase === 'schema') return 'IMPORT_SCHEMA_ERROR';
  if (phase === 'rows') return 'IMPORT_SQL_ERROR';
  if (phase === 'storage' || phase === 'kv' || phase === 'alarm') return 'IMPORT_STORAGE_ERROR';
  if (phase === 'verify' || phase === 'finalize') return 'IMPORT_INTEGRITY_ERROR';
  if (status !== undefined && status >= 500) return 'IMPORT_UNKNOWN';
  if (status !== undefined && status >= 400) return 'IMPORT_INVALID_REQUEST';
  return 'IMPORT_UNKNOWN';
}

/**
 * Inspect only bounded scalar metadata. Every returned string is ours: no
 * source response body, tenant identifier, stack, cause, or capability escapes.
 */
export function normalizeImportError(
  value: unknown,
  options?: { httpStatus?: number; phase?: string },
): ImportErrorEnvelope {
  const suppliedPhase = dataProperty(value, 'phase');
  const fallbackPhase = dataProperty(options, 'phase');
  const name = text(dataProperty(value, 'name'), 128);
  const message = typeof value === 'string' ? text(value) : text(dataProperty(value, 'message')) || text(dataProperty(value, 'error'));
  const specific = (phase: unknown): phase is ImportErrorPhase => validPhase(phase) && phase !== 'import' && phase !== 'unknown';
  const explicitPhase = specific(suppliedPhase) ? suppliedPhase : specific(fallbackPhase) ? fallbackPhase : undefined;
  const sourcePhase = inferredPhase(message);
  const genericPhase = validPhase(suppliedPhase) ? suppliedPhase : validPhase(fallbackPhase) ? fallbackPhase : undefined;
  const phase = explicitPhase ?? sourcePhase ?? genericPhase;
  const embeddedStatus = /\bHTTP\s+(\d{3})\b/i.exec(message)?.[1];
  // The /import wrapper reports 500 for source failures too. Preserve the
  // trusted shim error prefix's original status (especially 401/403), rather
  // than turning an authorization failure into a retryable server failure.
  const shimStatus = /^WfP export shim [^\n]*?failed\s*\(HTTP\s+(\d{3})\b/i.exec(message)?.[1];
  const status = (shimStatus ? statusCode(Number(shimStatus)) : undefined) ??
    statusCode(dataProperty(options, 'httpStatus')) ?? statusCode(dataProperty(value, 'httpStatus')) ??
    statusCode(dataProperty(value, 'status')) ?? (embeddedStatus ? statusCode(Number(embeddedStatus)) : undefined);
  const suppliedCode = dataProperty(value, 'errorCode');
  const code = dataProperty(value, 'code');
  const knownCode = validCode(suppliedCode) ? suppliedCode : validCode(code) ? code : undefined;
  const classified = classify(name, message, phase, status);
  // Older RPC hops infer these broad buckets before the import route sees the
  // failure. Retain specific conflict/guard codes, but recover the source
  // distinction when the original scalar message or phase still supplies it.
  const broadLegacyCode = knownCode === 'WFP_SHIM_HTTP' || knownCode === 'MIGRATION_IMPORTER_FAILED' || knownCode === 'RPC_SYNTAX_ERROR';
  const refined = classified !== 'IMPORT_UNKNOWN' ? classified : knownCode === 'RPC_SYNTAX_ERROR' ? 'IMPORT_MALFORMED_RESPONSE' : undefined;
  const errorCode = broadLegacyCode && refined ? refined : knownCode ?? classified;
  const [error, defaultRetryable, defaultPhase] = ERROR_DEFINITIONS[errorCode];
  // An unknown server failure can safely be retried by the resumable importer.
  // Preserve that classification when another hop normalizes our envelope.
  const retryable = defaultRetryable || (errorCode === 'IMPORT_UNKNOWN' &&
    ((status !== undefined && status >= 500) || (suppliedCode === 'IMPORT_UNKNOWN' && dataProperty(value, 'retryable') === true)));
  const envelope: ImportErrorEnvelope = {
    ok: false, error, errorCode, retryable,
    phase: explicitPhase ?? sourcePhase ?? (defaultPhase === 'unknown' ? genericPhase ?? defaultPhase : defaultPhase),
  };
  if (retryable) {
    const suppliedRetry = dataProperty(value, 'retryAfterSeconds') ?? dataProperty(value, 'retryAfter');
    envelope.retryAfterSeconds = typeof suppliedRetry === 'number' && Number.isFinite(suppliedRetry) && suppliedRetry > 0
      ? Math.max(1, Math.min(3600, Math.ceil(suppliedRetry))) : 2;
  }
  const errorName = dataProperty(value, 'errorName');
  if (errorName !== undefined) envelope.errorName = safeImportErrorName(errorName);
  const sourceHttpStatus = statusCode(dataProperty(value, 'sourceHttpStatus'));
  if (sourceHttpStatus !== undefined) envelope.sourceHttpStatus = sourceHttpStatus;
  const shimVersion = safeVersion(dataProperty(value, 'shimVersion'));
  if (shimVersion !== undefined) envelope.shimVersion = shimVersion;
  const responseKind = dataProperty(value, 'responseKind');
  if (RESPONSE_KINDS.some((kind) => kind === responseKind)) envelope.responseKind = responseKind as string;
  const sourceBody = safeShimBody(dataProperty(value, 'sourceBody'));
  if (sourceBody) envelope.sourceBody = sourceBody;
  if (errorCode === 'WFP_HEX_UNADDRESSABLE') {
    const proof = safeUnaddressableEvidence(dataProperty(value, 'unaddressableEvidence')) ?? sourceBody?.unaddressableEvidence;
    if (proof) envelope.unaddressableEvidence = proof;
  }
  return envelope;
}


const WFP_RESPONSE_ERROR_CODES = [
  'WFP_AUTH_MISSING', 'WFP_AUTH_TIMESTAMP_INVALID', 'WFP_AUTH_TIMESTAMP_EXPIRED',
  'WFP_AUTH_SIGNATURE_MISMATCH', 'WFP_BINDING_NOT_FOUND', 'WFP_IDENTITY_INVALID',
  'WFP_HEX_UNADDRESSABLE', 'WFP_HEX_CLASS_MISMATCH',
  'WFP_DO_NOT_READY', 'WFP_DO_UNVERSIONED_RESPONSE', 'WFP_FREEZE_IDENTITY_MISMATCH', 'WFP_DO_MEMORY_LIMIT', 'WFP_DO_RUNTIME_RESET',
  'WFP_DO_INITIALIZATION_FAILED', 'WFP_DO_HTTP_ERROR', 'WFP_SHIM_FETCH_FAILED',
  'WFP_FREEZE_STORAGE_FAILED', 'WFP_FREEZE_SCHEMA_FAILED', 'WFP_FREEZE_KV_FAILED',
  'WFP_FREEZE_ALARM_FAILED', 'WFP_FREEZE_PAYLOAD_INVALID', 'WFP_SHIM_INTERNAL', 'WFP_MAINTENANCE',
] as const;
export type WfpResponseErrorCode = typeof WFP_RESPONSE_ERROR_CODES[number];

/** Snapshot only our bounded, allowlisted scalars before crossing another RPC hop. */
export function wfpShimError(code: WfpResponseErrorCode, phase?: string, httpStatus?: number, details?: {
  errorName?: unknown; shimVersion?: unknown; responseKind?: unknown; sourceBody?: unknown;
}): Error {
  const failure = normalizeImportError({ errorCode: code, phase, ...details });
  return Object.assign(new Error(failure.error), {
    code, ...failure,
    errorName: safeImportErrorName(details?.errorName),
    ...(httpStatus === undefined ? {} : { sourceHttpStatus: httpStatus }),
  });
}

export function isWfpShimVersion(value: string | null): boolean {
  return value === '2' || value === '3' || value === '4';
}

/** Never read a tenant error page to extract metadata. Older shims have no headers. */
export function wfpShimErrorFromHeaders(headers: Headers, httpStatus: number): Error | undefined {
  if (!isWfpShimVersion(headers.get('x-chiridion-shim-version'))) return undefined;
  const code = headers.get('x-chiridion-shim-error-code');
  if (!WFP_RESPONSE_ERROR_CODES.some((candidate) => candidate === code)) return undefined;
  const phase = headers.get('x-chiridion-shim-phase');
  return wfpShimError(code as WfpResponseErrorCode, validPhase(phase) ? phase : undefined, httpStatus, {
    errorName: headers.get('x-chiridion-shim-error-name'), shimVersion: headers.get('x-chiridion-shim-version'),
  });
}

/** Read at most 4 KiB / one second; a tenant's error stream cannot hold an import open. */
export async function readWfpShimFailure(response: Response): Promise<Error> {
  const headerError = wfpShimErrorFromHeaders(response.headers, response.status);
  let responseKind: typeof RESPONSE_KINDS[number] = 'empty';
  let sourceBody: SafeShimFailureBody | undefined;
  const reader = response.body?.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (reader) {
    try {
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      const read = async () => {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 4096) return 'too_large' as const;
          chunks.push(chunk.value);
        }
        if (bytes === 0) return 'empty' as const;
        const joined = new Uint8Array(bytes);
        let offset = 0;
        for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
        try {
          sourceBody = safeShimBody(JSON.parse(new TextDecoder().decode(joined)));
          return sourceBody ? 'coded_json' as const : 'unrecognized_json' as const;
        } catch { return 'non_json' as const; }
      };
      responseKind = await Promise.race([read(), new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), 1000);
      })]);
    } catch { responseKind = 'read_error'; }
    finally {
      clearTimeout(timer);
      // Never await cancellation of a remote/erroring producer.
      void reader.cancel().catch(() => {});
    }
  }
  if (sourceBody && WFP_RESPONSE_ERROR_CODES.some((code) => code === sourceBody!.errorCode)) {
    return wfpShimError(sourceBody.errorCode as WfpResponseErrorCode, sourceBody.phase, response.status, {
      errorName: sourceBody.errorName, shimVersion: sourceBody.shimVersion, responseKind, sourceBody,
    });
  }
  if (headerError) return Object.assign(headerError, { responseKind });
  const code = response.status === 404 || response.status === 405 ? 'WFP_DO_NOT_READY'
    : response.status === 503 ? 'WFP_DO_HTTP_ERROR' : 'WFP_DO_UNVERSIONED_RESPONSE';
  return wfpShimError(code, 'freeze', response.status, {
    responseKind, shimVersion: response.headers.get('x-chiridion-shim-version'),
  });
}
