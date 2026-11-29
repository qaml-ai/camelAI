export interface RpcStreamForwardScope {
  waitUntil(promise: Promise<unknown>): void;
}

/** Release a call pipeline or stub without replacing the original failure. */
export function disposeRpcResource(resource: unknown): void {
  try {
    if ((typeof resource === 'object' && resource !== null) || typeof resource === 'function') {
      (resource as Partial<Disposable>)[Symbol.dispose]?.();
    }
  } catch {}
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
): ReadableStream {
  const { readable, writable } = new IdentityTransformStream();
  scope.waitUntil(
    stream.pipeTo(writable).then(
      () => onSettled?.(null),
      (error: unknown) => onSettled?.(error ?? new Error('stream pump failed')),
    ),
  );
  return readable;
}

/** Copy a data-only RPC reply and release its upstream result pipeline. */
export function materializeRpcResult<T>(result: T): T {
  if (
    result === null || typeof result !== 'object' ||
    result instanceof ReadableStream || result instanceof WritableStream ||
    result instanceof Request || result instanceof Response ||
    result instanceof ArrayBuffer || ArrayBuffer.isView(result)
  ) {
    return result;
  }

  const dispose = (result as Partial<Disposable>)[Symbol.dispose];
  if (typeof dispose !== 'function') return result;

  let release = true;
  try {
    return structuredClone(result);
  } catch (error) {
    // RPC can carry live capabilities (like a stream nested in an object)
    // that structuredClone cannot copy. Forward their ownership with the reply.
    if (error instanceof DOMException && error.name === 'DataCloneError') {
      release = false;
      return result;
    }
    throw error;
  } finally {
    if (release) dispose.call(result);
  }
}

/** Release data-only call pipelines; transfer live capabilities with the reply. */
export async function forwardRpcResult<T, R = T>(
  scope: RpcStreamForwardScope,
  call: Promise<T>,
  unwrap?: (reply: T) => R,
): Promise<R> {
  let release = true;
  let reply: unknown;
  let raw: unknown;
  const releaseCall = () => {
    if (reply !== raw) disposeRpcResource(reply);
    disposeRpcResource(call);
  };
  try {
    reply = await call;
    raw = unwrap ? unwrap(reply as T) : reply;
    if (raw instanceof ReadableStream) {
      release = false;
      return forwardRpcStream(scope, raw, releaseCall) as R;
    }
    // With an envelope the disposer belongs to the outer reply, not necessarily
    // to its nested value. Clone-test that value before releasing its owner.
    let result: unknown;
    if (reply !== raw && typeof (reply as Partial<Disposable> | null)?.[Symbol.dispose] === 'function') {
      try {
        result = structuredClone(raw);
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'DataCloneError') throw error;
        release = false;
        return raw as R;
      }
    } else {
      result = materializeRpcResult(raw);
    }
    // A non-cloneable result owns live RPC stubs (possibly nested). Their caller
    // must retain ownership until it finishes using them, just like a stream.
    if (result === raw && raw !== null &&
        (typeof raw === 'object' || typeof raw === 'function') &&
        (typeof (raw as Partial<Disposable>)[Symbol.dispose] === 'function' ||
          raw instanceof Request || raw instanceof Response || raw instanceof WritableStream)) {
      release = false;
    }
    return result as R;
  } finally {
    if (release) releaseCall();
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
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
  };
  if (error instanceof Error) {
    const fields: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(error)) {
      if (key === 'name' || key === 'message' || key === 'stack') continue;
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        fields[key] = value as string | number | boolean | null;
      }
    }
    if (Object.keys(fields).length > 0) failure.fields = fields;
  }
  return failure;
}

export function isBrokeredFailure(value: unknown): value is BrokeredFailure {
  return typeof value === 'object' && value !== null &&
    (value as { __brokerFailure?: unknown }).__brokerFailure === true;
}

export function brokeredFailureToError(failure: BrokeredFailure): Error {
  const error = new Error(failure.message);
  error.name = failure.name;
  if (failure.fields) Object.assign(error, failure.fields);
  return error;
}
