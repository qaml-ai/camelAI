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
