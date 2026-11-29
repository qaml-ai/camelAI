export interface RpcStreamForwardScope {
  waitUntil(promise: Promise<unknown>): void;
}

export type RpcPhaseObserver = (
  phase: string,
  fields?: Record<string, string | number | boolean | null | undefined>,
) => void;

function observeRpc(observe: RpcPhaseObserver | undefined, phase: string, fields?: Parameters<RpcPhaseObserver>[1]): void {
  try { observe?.(phase, fields); } catch { /* Logging must never affect RPC ownership. */ }
}

/** Release a call pipeline or stub without replacing the original failure. */
export function disposeRpcResource(resource: unknown, observe?: RpcPhaseObserver, label = 'resource'): void {
  observeRpc(observe, `dispose.${label}.before`);
  try {
    if ((typeof resource === 'object' && resource !== null) || typeof resource === 'function') {
      (resource as Partial<Disposable>)[Symbol.dispose]?.();
    }
  } catch {
    observeRpc(observe, `dispose.${label}.caught`);
  }
  observeRpc(observe, `dispose.${label}.after`);
}

/**
 * Await an RPC call and always release its pipeline, on success AND failure.
 * A call whose reply is a primitive or an already-copied DTO leaves its
 * JsRpcPromise pipeline open until the invocation ends; when the invocation
 * then ends by throwing (e.g. a credit refusal) the runtime reports the
 * still-pinned pipeline as "code had hung". Disposing after settle removes it.
 */
export async function awaitRpc<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } finally {
    disposeRpcResource(call);
  }
}

/**
 * Re-home a ReadableStream received over RPC onto this invocation before it is
 * returned over RPC again.
 *
 * Handing an RPC-received stream straight back as an RPC result leaves this
 * invocation with no work of its own: the bytes flow between the two remote
 * peers, so once the reply is sent the runtime sees no pending I/O and cancels
 * the invocation as hung ("Worker's code had hung and would never generate a
 * response"), which kills the stream for the caller. Pumping the stream through
 * a local IdentityTransformStream under `waitUntil` makes the forwarding an
 * explicit, tracked task that lives exactly as long as the stream does.
 *
 * `onSettled` runs once the pump finishes (closed, cancelled or errored) so the
 * caller can release the upstream stub that still backs the source stream.
 */
export function forwardRpcStream(
  scope: RpcStreamForwardScope,
  stream: ReadableStream,
  onSettled?: (error: unknown | null) => void,
  observe?: RpcPhaseObserver,
): ReadableStream {
  observeRpc(observe, 'stream.pump.before');
  const { readable, writable } = new IdentityTransformStream();
  scope.waitUntil(
    stream.pipeTo(writable).then(
      () => {
        observeRpc(observe, 'stream.pump.closed');
        return onSettled?.(null);
      },
      (error: unknown) => {
        observeRpc(observe, 'stream.pump.failed');
        return onSettled?.(error ?? new Error('stream pump failed'));
      },
    ),
  );
  observeRpc(observe, 'stream.return');
  return readable;
}

/** Copy a data-only RPC reply and release its upstream result pipeline. */
export function materializeRpcResult<T>(result: T, observe?: RpcPhaseObserver): T {
  observeRpc(observe, 'materialize.before', { valueType: typeof result });
  if (
    result === null || typeof result !== 'object' ||
    result instanceof ReadableStream || result instanceof WritableStream ||
    result instanceof Request || result instanceof Response ||
    result instanceof ArrayBuffer || ArrayBuffer.isView(result)
  ) {
    observeRpc(observe, 'materialize.passthrough');
    return result;
  }

  const dispose = (result as Partial<Disposable>)[Symbol.dispose];
  if (typeof dispose !== 'function') {
    observeRpc(observe, 'materialize.no_disposer');
    return result;
  }

  let release = true;
  try {
    observeRpc(observe, 'materialize.clone.before');
    const copy = structuredClone(result);
    observeRpc(observe, 'materialize.clone.after');
    return copy;
  } catch (error) {
    // RPC can carry live capabilities (like a stream nested in an object)
    // that structuredClone cannot copy. Forward their ownership with the reply.
    if (error instanceof DOMException && error.name === 'DataCloneError') {
      release = false;
      observeRpc(observe, 'materialize.capability.return');
      return result;
    }
    throw error;
  } finally {
    if (release) {
      observeRpc(observe, 'dispose.result.before');
      dispose.call(result);
      observeRpc(observe, 'dispose.result.after');
    }
  }
}

/** Release data-only call pipelines; transfer live capabilities with the reply. */
export async function forwardRpcResult<T, R = T>(
  scope: RpcStreamForwardScope,
  call: Promise<T>,
  unwrap?: (reply: T) => R,
  observe?: RpcPhaseObserver,
): Promise<R> {
  let release = true;
  let reply: unknown;
  let raw: unknown;
  const releaseCall = () => {
    if (reply !== raw) disposeRpcResource(reply, observe, 'reply');
    disposeRpcResource(call, observe, 'call');
  };
  try {
    observeRpc(observe, 'rpc.await.before');
    reply = await call;
    observeRpc(observe, 'rpc.await.after', { valueType: typeof reply });
    observeRpc(observe, 'envelope.unwrap.before', { enabled: Boolean(unwrap) });
    try {
      raw = unwrap ? unwrap(reply as T) : reply;
    } catch (error) {
      // Snapshot only local scalar data BEFORE finally releases the envelope.
      // A remote rejection may otherwise retain capabilities owned by that reply.
      const detached = brokeredFailureToError(toBrokeredFailure(error));
      observeRpc(observe, 'envelope.unwrap.error', rpcErrorMetadata(detached));
      throw detached;
    }
    observeRpc(observe, 'envelope.unwrap.after', { valueType: typeof raw });
    if (raw instanceof ReadableStream) {
      release = false;
      observeRpc(observe, 'rpc.stream.return');
      return forwardRpcStream(scope, raw, releaseCall, observe) as R;
    }
    // With an envelope the disposer belongs to the outer reply, not necessarily
    // to its nested value. Clone-test that value before releasing its owner.
    let result: unknown;
    if (reply !== raw && typeof (reply as Partial<Disposable> | null)?.[Symbol.dispose] === 'function') {
      try {
        observeRpc(observe, 'envelope.clone.before');
        result = structuredClone(raw);
        observeRpc(observe, 'envelope.clone.after');
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'DataCloneError') throw error;
        release = false;
        observeRpc(observe, 'rpc.capability.return', { reason: 'envelope_noncloneable' });
        return raw as R;
      }
    } else {
      result = materializeRpcResult(raw, observe);
    }
    // A non-cloneable result owns live RPC stubs (possibly nested). Their caller
    // must retain ownership until it finishes using them, just like a stream.
    if (result === raw && raw !== null &&
        (typeof raw === 'object' || typeof raw === 'function') &&
        (typeof (raw as Partial<Disposable>)[Symbol.dispose] === 'function' ||
          raw instanceof Request || raw instanceof Response || raw instanceof WritableStream)) {
      release = false;
      observeRpc(observe, 'rpc.capability.retain', { reason: 'live_result' });
    }
    observeRpc(observe, 'rpc.result.return', { release, valueType: typeof result });
    return result as R;
  } catch (error) {
    const detached = brokeredFailureToError(toBrokeredFailure(error));
    observeRpc(observe, 'rpc.forward.error', rpcErrorMetadata(detached));
    throw detached;
  } finally {
    observeRpc(observe, 'rpc.finally.before', { release });
    if (release) releaseCall();
    observeRpc(observe, 'rpc.finally.after', { release });
  }
}

/**
 * A brokered failure carried as a plain RETURN value instead of a rejection.
 *
 * Production telemetry shows every rejected `DynamicServiceBroker.invoke` (and
 * only those; DTO and stream returns never do) is reported by the runtime as
 * "Worker's code had hung" once the caller releases the call: the callee
 * invocation outlives its own rejection until the dispatcher drops the
 * pipeline, then is cancelled. Returning the failure as data lets the
 * invocation end normally; the dispatcher rethrows it locally.
 */
export interface BrokeredFailure {
  __brokerFailure: true;
  name: string;
  message: string;
  /** Shallow own enumerable primitive fields of the original error (code, status...). */
  fields?: Record<string, string | number | boolean | null>;
}

export interface BrokerInvokeOptions {
  /** Return failures as a BrokeredFailure value instead of rejecting. */
  errorsAsValues?: boolean;
}

/** All user values are wrapped so they cannot collide with the error marker. */
export type RpcOutcome = { ok: true; value: unknown } | { ok: false; error: BrokeredFailure };

export function unwrapRpcOutcome(reply: unknown): unknown {
  const outcome = reply as RpcOutcome;
  if (outcome.ok) return outcome.value;
  throw brokeredFailureToError(outcome.error);
}

export function toBrokeredFailure(error: unknown): BrokeredFailure {
  const failure: BrokeredFailure = {
    __brokerFailure: true,
    name: errorName(error),
    message: stringData(error, 'message') ??
      (typeof error === 'string' ? error : 'RPC operation failed'),
  };
  const fields = scalarErrorFields(error);
  if (Object.keys(fields).length > 0) failure.fields = fields;
  return failure;
}

export function isBrokeredFailure(value: unknown): value is BrokeredFailure {
  return typeof value === 'object' && value !== null &&
    (value as { __brokerFailure?: unknown }).__brokerFailure === true;
}

export function brokeredFailureToError(failure: BrokeredFailure): Error {
  const error = new Error(stringData(failure, 'message') ?? 'RPC operation failed');
  error.name = stringData(failure, 'name') ?? 'Error';
  const fields = scalarErrorFields(ownData(failure, 'fields'));
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(error, key, { value, enumerable: true, configurable: true, writable: true });
  }
  if (!Object.hasOwn(error, 'code')) {
    Object.defineProperty(error, 'code', { value: rpcErrorMetadata(error).errorCode, enumerable: true, configurable: true, writable: true });
  }
  return error;
}

/** Read data descriptors only: never call a getter on an RPC error/capability. */
function ownData(value: unknown, key: string): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
}

function stringData(value: unknown, key: string): string | undefined {
  const data = ownData(value, key);
  return typeof data === 'string' ? data : undefined;
}

function errorName(value: unknown): string {
  const ownName = stringData(value, 'name');
  if (ownName !== undefined) return ownName;
  try { return stringData(Object.getPrototypeOf(value), 'name') ?? 'Error'; } catch { return 'Error'; }
}

function scalarErrorFields(value: unknown): Record<string, string | number | boolean | null> {
  // Workerd RPC requires an ordinary object prototype on transferred records.
  const fields: Record<string, string | number | boolean | null> = {};
  if (typeof value !== 'object' || value === null) return fields;
  try {
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!descriptor.enumerable || !('value' in descriptor) ||
          ['name', 'message', 'stack', 'cause', 'then', '__proto__', 'prototype', 'constructor'].includes(key)) continue;
      const data = descriptor.value;
      if (data === null || typeof data === 'string' || typeof data === 'boolean' ||
          (typeof data === 'number' && Number.isFinite(data))) fields[key] = data;
    }
  } catch { /* An unreadable remote object contributes no fields. */ }
  return fields;
}

/** Fixed diagnostic categories; neither custom error names nor tenant text are logged. */
export function rpcErrorMetadata(error: unknown): { errorName: string; errorCode: string } {
  const name = errorName(error);
  const safeName = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'EvalError',
    'DOMException', 'AbortError', 'TimeoutError', 'DataCloneError', 'QuotaExceededError'].includes(name) ? name : 'CustomError';
  const message = stringData(error, 'message') ?? '';
  let errorCode = 'RPC_FAILURE';
  if (ownData(error, 'code') === 'DYNAMIC_MIGRATION_PENDING') errorCode = 'DYNAMIC_MIGRATION_PENDING';
  else if (message === 'Invalid durable legacy hex route') errorCode = 'LEGACY_ROUTE_INVALID';
  else if (message === 'WfP hex id has already been adopted by another name') errorCode = 'LEGACY_NAME_CONFLICT';
  else if (message === 'Cannot replace an existing named destination with different named state') errorCode = 'LEGACY_NAMED_STATE_CONFLICT';
  else if (message === 'Cannot replace an active hex destination with existing named state') errorCode = 'LEGACY_ACTIVE_STATE_CONFLICT';
  else if (message === 'Legacy routing coordination timed out') errorCode = 'LEGACY_CONTROL_TIMEOUT';
  else if (message === 'Legacy routing cycle detected') errorCode = 'LEGACY_ROUTING_CYCLE';
  else if (message === 'WfP name resolution returned an invalid hex id') errorCode = 'LEGACY_RESOLUTION_INVALID';
  else if (message.startsWith('WfP export shim ') && message.includes('failed (HTTP')) errorCode = 'WFP_SHIM_HTTP';
  else if (message.includes('returned non-shim response')) errorCode = 'WFP_SHIM_NOT_READY';
  else if (message.startsWith('Migration refused: destination has already admitted')) errorCode = 'MIGRATION_DESTINATION_ACTIVE';
  else if (message.startsWith('Importer ')) errorCode = 'MIGRATION_IMPORTER_FAILED';
  else if (message.startsWith('Migration parity mismatch') || message.startsWith('Page SHA-256 parity mismatch')) errorCode = 'MIGRATION_PARITY_FAILED';
  else if (message.startsWith('Durable Object quota exceeded')) errorCode = 'DYNAMIC_QUOTA_EXCEEDED';
  else if (safeName === 'SyntaxError') errorCode = 'RPC_SYNTAX_ERROR';
  return { errorName: safeName, errorCode };
}
