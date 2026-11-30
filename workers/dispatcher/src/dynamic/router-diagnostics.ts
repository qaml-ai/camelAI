import { createHash } from 'node:crypto';
import { rpcErrorMetadata, type RpcPhaseObserver } from '../../../main/src/rpc-result';
import { normalizeImportError } from './import-errors';

// Node/V8 exposes Error.stack through an intrinsic accessor, including after an
// assignment. Only that captured getter may run; tenant-defined accessors may not.
const nativeErrorStackGetter = Object.getOwnPropertyDescriptor(new Error(), 'stack')?.get;

interface DiagnosticIdentity {
  dispatchScriptName: string;
  className: string;
  objectId: string;
}

export interface RouterDiagnosticContext {
  traceId: string;
  startedAt: number;
}

export interface RouterDiagnostic {
  context: RouterDiagnosticContext;
  phase: RpcPhaseObserver;
  error(phase: string, error: unknown): void;
}

/** Temporary incident scope. No new binding, persistent state, or background work. */
function isDiagnosticApp(app: string): boolean {
  return app === 'telegram-loop-bot--hypcaq' || app === 'spinback--j7ao5f';
}

export function diagnosticId(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

export function diagnosticObjectKind(id: string): string {
  if (/^[0-9a-f]{64}$/i.test(id)) return 'hex';
  if (id.startsWith('name:')) return 'name';
  if (id.startsWith('unique:')) return 'unique';
  return 'bare';
}

/** Never enumerate/read tenant object properties, which may themselves be RPCs. */
export function diagnosticResultKind(value: unknown): string {
  if (value === null) return 'null';
  try {
    if (value instanceof ReadableStream) return 'readable_stream';
    if (value instanceof WritableStream) return 'writable_stream';
    if (value instanceof Response) return 'response';
    if (value instanceof Request) return 'request';
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return 'bytes';
  } catch { /* A proxy can reject prototype inspection; keep diagnostics inert. */ }
  return typeof value === 'function' ? 'callable_capability' : typeof value;
}

/** Only known source basenames and numeric locations survive; never stack text. */
function importStackLocations(error: unknown): string | undefined {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'stack');
    const stack = descriptor && 'value' in descriptor ? descriptor.value :
      nativeErrorStackGetter && descriptor?.get === nativeErrorStackGetter ? nativeErrorStackGetter.call(error) : undefined;
    if (typeof stack !== 'string') return undefined;
    const locations: string[] = [];
    for (const line of stack.slice(0, 8192).split('\n').slice(0, 32)) {
      if (!/^\s*at\s/.test(line)) continue;
      const match = /(?:^|[/ (])((?:supervisor-do|export-shim|importer-facet|router-diagnostics|import-errors|entrypoints|bundle-store|hex-routing|migration-protocol|rpc-result|index)\.(?:ts|js)|TenantObjectSupervisorDO\.js):(\d{1,9}):(\d{1,9})(?:\)?\s*)$/.exec(line);
      if (!match) continue;
      locations.push(`${match[1]}:${match[2]}:${match[3]}`);
      if (locations.length === 8) break;
    }
    return locations.length > 0 ? locations.join('\n') : undefined;
  } catch { return undefined; }
}

export function createRouterDiagnostic(
  identity: DiagnosticIdentity,
  component: string,
  parent?: RouterDiagnosticContext,
): RouterDiagnostic | undefined {
  const importDiagnostic = component === 'dispatcher.import' || component === 'supervisor.import';
  if (!importDiagnostic && !isDiagnosticApp(identity.dispatchScriptName)) return undefined;
  try {
    const startedAt = Date.now();
    const context = parent && /^[0-9a-f-]{36}$/i.test(parent.traceId) && Number.isFinite(parent.startedAt)
      ? { traceId: parent.traceId, startedAt: parent.startedAt }
      : { traceId: crypto.randomUUID(), startedAt };
    const common = {
      event: 'tenant_router_diagnostic', version: 1, component,
      traceId: context.traceId, spanId: crypto.randomUUID(),
      appHash: diagnosticId(identity.dispatchScriptName),
      classHash: diagnosticId(identity.className),
      objectHash: diagnosticId(identity.objectId), objectKind: diagnosticObjectKind(identity.objectId),
    };
    const emit = (level: 'log' | 'error', phase: string, fields?: Record<string, string | number | boolean | null | undefined>) => {
      try {
        console[level]('tenant_router_diagnostic', {
          ...fields, ...common, phase,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          traceElapsedMs: Math.max(0, Date.now() - context.startedAt),
        });
      } catch { /* Diagnostics must never alter the request outcome. */ }
    };
    return {
      context,
      phase: (phase, fields) => emit('log', phase, fields),
      error: (phase, error) => {
        try {
          if (!importDiagnostic) {
            emit('error', phase, { exception: true, valueType: typeof error, ...rpcErrorMetadata(error) });
            return;
          }
          const normalized = normalizeImportError(error);
          emit('error', phase, {
            exception: true, valueType: typeof error,
            errorName: normalized.errorName ?? rpcErrorMetadata(error).errorName,
            errorCode: normalized.errorCode, retryable: normalized.retryable,
            sourceHttpStatus: normalized.sourceHttpStatus,
            shimVersion: normalized.shimVersion, responseKind: normalized.responseKind,
            errorMessage: normalized.error, errorPhase: normalized.phase,
            errorStack: importStackLocations(error),
          });
        } catch { /* Do not inspect an uncooperative thrown value further. */ }
      },
    };
  } catch {
    return undefined;
  }
}
