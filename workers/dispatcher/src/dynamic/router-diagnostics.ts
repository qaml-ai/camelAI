import { createHash } from 'node:crypto';
import { rpcErrorMetadata, type RpcPhaseObserver } from '../../../main/src/rpc-result';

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

function redactErrorText(text: string, identity: DiagnosticIdentity): string {
  const ids = [
    `${identity.dispatchScriptName}:${identity.className}:${identity.objectId}`,
    identity.dispatchScriptName, identity.className, identity.objectId,
    ...(identity.objectId.startsWith('name:') ? [identity.objectId.slice(5)] : []),
  ].filter(Boolean).sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const id of ids) {
    for (const spelling of new Set([id, encodeURIComponent(id)])) {
      redacted = redacted.split(spelling).join(`[id:${diagnosticId(id)}]`);
    }
  }
  return redacted
    // Shim/import failures can append a source response body. Keep the failure
    // and stack frame, but never copy that body into diagnostic logs.
    .replace(/(failed \([^\n]*?\):)[\s\S]*/g, '$1 [source body omitted]')
    .replace(/Importer rows failed for [^:\n]+:[\s\S]*/gi, 'Importer rows failed for [table omitted]: [source body omitted]')
    .replace(/(Importer (?:schema replay|KV page|finalize\/integrity_check) failed:)[\s\S]*/gi, '$1 [source body omitted]')
    .replace(/(Migration verification failed[^:\n]*:)[\s\S]*/gi, '$1 [details omitted]')
    .replace(/(Migration parity mismatch[^\n]*?): sourceCounts=[\s\S]*/gi, '$1: [counts omitted]')
    .replace(/\btable=[\s\S]*?(?= cursor=-?\d+:)/g, 'table=[omitted]')
    .replace(/\btable=[^\s,;]+/g, 'table=[omitted]')
    .replace(/\b[0-9a-f]{64}\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, (id) => `[id:${diagnosticId(id)}]`)
    .replace(/https?:\/\/[^\s)]+/g, '[url omitted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(token|secret|password|authorization|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
}

export function createRouterDiagnostic(
  identity: DiagnosticIdentity,
  component: string,
  parent?: RouterDiagnosticContext,
): RouterDiagnostic | undefined {
  if (!isDiagnosticApp(identity.dispatchScriptName)) return undefined;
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
          if (component !== 'dispatcher.import') {
            emit('error', phase, { exception: true, valueType: typeof error, ...rpcErrorMetadata(error) });
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          const errorMessage = error instanceof SyntaxError || (error instanceof Error && error.name === 'SyntaxError')
            ? 'SyntaxError: response JSON parse failed [source body omitted]'
            : redactErrorText(message, identity);
          const stack = error instanceof Error ? error.stack : undefined;
          // Sanitize the entire (possibly multiline) message separately from
          // actual frames, so a response body cannot escape onto a second line.
          const messageAt = message && stack ? stack.indexOf(message) : -1;
          const errorStack = stack && messageAt >= 0
            ? redactErrorText(stack.slice(0, messageAt), identity) + errorMessage +
              redactErrorText(stack.slice(messageAt + message.length), identity)
            : stack ? redactErrorText(stack, identity) : undefined;
          emit('error', phase, { errorMessage, errorStack });
        } catch { /* Do not inspect an uncooperative thrown value further. */ }
      },
    };
  } catch {
    return undefined;
  }
}
