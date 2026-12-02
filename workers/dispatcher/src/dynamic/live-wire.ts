/** Narrow JSON transport for authenticated WfP object bridges. Unsupported
 * capabilities fail before dispatch; secrets never enter customer arguments. */
export interface LiveWireRequest {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  body: string | null;
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
function unbase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}

export function encodeLiveValue(value: unknown): unknown {
  if (value === undefined) return { __t: 'undefined' };
  if (value === null) return value;
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) return { __t: 'num', v: Object.is(value, -0) ? '-0' : String(value) };
  if (typeof value === 'bigint') return { __t: 'bi', v: String(value) };
  if (value instanceof ArrayBuffer) return { __t: 'ab', b64: base64(new Uint8Array(value)) };
  if (value instanceof Uint8Array) return { __t: 'u8', b64: base64(value) };
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error('Unsupported live RPC Date');
    return { __t: 'date', ms: value.getTime() };
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i)) throw new Error('Unsupported sparse live RPC array');
    return value.map(encodeLiveValue);
  }
  if (typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('Unsupported live RPC capability');
    return { __t: 'obj', v: Object.entries(value).map(([key, item]) => [key, encodeLiveValue(item)]) };
  }
  if (typeof value === 'function' || typeof value === 'symbol') throw new Error('Unsupported live RPC capability');
  return value;
}
export function decodeLiveValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decodeLiveValue);
  const wire = value as { __t?: string; v?: unknown; b64?: string; ms?: number };
  switch (wire.__t) {
    case 'undefined': return undefined;
    case 'num': return wire.v === '-0' ? -0 : Number(wire.v);
    case 'bi': return BigInt(String(wire.v));
    case 'date': return new Date(wire.ms!);
    case 'ab': return unbase64(wire.b64!).buffer;
    case 'u8': return unbase64(wire.b64!);
    case 'obj': return Object.fromEntries((wire.v as Array<[string, unknown]>).map(([key, item]) => [key, decodeLiveValue(item)]));
    default: throw new Error('Invalid live RPC wire value');
  }
}
/** Error responses are not guaranteed to contain JSON (e.g. binding failure). */
export async function decodeLiveRpcResponse(response: Response): Promise<unknown> {
  type Reply = { ok: boolean; value?: unknown; error?: string; name?: string };
  const fail = (reply: Reply | null): never => {
    const error = new Error(reply?.error || `Live WfP RPC failed (HTTP ${response.status})`);
    error.name = reply?.name || 'Error';
    throw error;
  };
  if (!response.ok) return fail(await response.json<Reply>().catch(() => null));
  const reply = await response.json<Reply>();
  if (!reply.ok) return fail(reply);
  return decodeLiveValue(reply.value);
}
export async function encodeLiveRequest(request: Request): Promise<LiveWireRequest> {
  return {
    url: request.url, method: request.method, headers: [...request.headers],
    body: request.body ? base64(new Uint8Array(await request.arrayBuffer())) : null,
  };
}
export function decodeLiveRequest(request: LiveWireRequest): Request {
  return new Request(request.url, {
    method: request.method, headers: request.headers,
    ...(request.body !== null ? { body: unbase64(request.body) } : {}),
  });
}
