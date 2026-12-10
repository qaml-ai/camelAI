import {
  APP_PUBLIC_ACCESS_LIVE_CONNECTION_MAX_MS,
  APP_PUBLIC_ACCESS_STREAM_RECHECK_MS,
} from '../../main/src/app-public-access';

// Bound the rate and duration of private rechecks to the invocation's subrequest budget.
export const APP_PRIVATE_ACCESS_RECHECK_MS = 30_000;
export const APP_PRIVATE_LIVE_CONNECTION_MAX_MS = 30 * 60_000;
export const APP_PRIVATE_ACCESS_RECHECK_TIMEOUT_MS = 10_000;
/**
 * A download cannot reconnect, so one invocation rechecks it for the whole
 * transfer. Once a minute keeps an hours-long transfer inside the
 * per-invocation KV (1,000) and Cache API (1,000) operation budgets.
 */
export const APP_DOWNLOAD_RECHECK_MS = 60_000;

interface LeaseOptions {
  recheckMs: number;
  maxLifetimeMs: number;
  revokedReason: string;
  now?: () => number;
  method?: string;
  /** When access was last confirmed (default: now); the first recheck is due recheckMs after it. */
  confirmedAt?: number;
  /** When the admitting credential expires: live connections reconnect and downloads abort by then. */
  expiresAt?: number;
}

export function makeRevocablePublicResponse(
  response: Response,
  stillPublic: () => Promise<boolean>,
  options: Partial<Omit<LeaseOptions, 'revokedReason'>> = {},
): Response {
  return makeRevocableResponse(response, stillPublic, {
    ...options,
    recheckMs: options.recheckMs ?? APP_PUBLIC_ACCESS_STREAM_RECHECK_MS,
    maxLifetimeMs: options.maxLifetimeMs ?? APP_PUBLIC_ACCESS_LIVE_CONNECTION_MAX_MS,
    revokedReason: 'App is no longer public',
  });
}

export function makeRevocableResponse(
  response: Response,
  stillAuthorized: () => Promise<boolean>,
  { recheckMs, maxLifetimeMs, revokedReason, now = Date.now, method, confirmedAt, expiresAt }: LeaseOptions,
): Response {
  const { status, statusText, headers } = response;
  if (method === 'HEAD' || status === 204 || status === 304) return response;
  const upstream = status === 101 ? response.webSocket : null;
  const eventStream = headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
  // Every other body, with or without a declared length, holds the lease too:
  // an app can declare a total and keep producing bytes long after admission.
  if (!upstream && !response.body) return response;
  const encoding = headers.get('Content-Encoding')?.trim().toLowerCase();
  const encoded = encoding !== undefined && encoding !== '' && encoding !== 'identity';
  // Reading a body back decodes it, and a range of an encoded representation is
  // not decodable on its own: a compressed partial response passes untouched.
  if (!upstream && status === 206 && encoded) return response;

  let lastConfirmed = confirmedAt ?? now();
  let pending: Promise<void> | undefined;
  let stopped = false;
  let revoke: () => void;
  let reconnect: () => void;
  const live = Boolean(upstream) || eventStream;
  if (!live) recheckMs = Math.max(recheckMs, APP_DOWNLOAD_RECHECK_MS);
  const timer = setInterval(check, recheckMs);
  const untilExpiry = expiresAt === undefined ? Infinity : Math.max(0, expiresAt - now());
  const lifetime = live
    ? setTimeout(() => reconnect(), Math.min(maxLifetimeMs, untilExpiry))
    : untilExpiry === Infinity ? undefined : setTimeout(() => revoke(), untilExpiry);
  function stop() {
    stopped = true;
    clearInterval(timer);
    clearTimeout(lifetime);
  }
  function check(): Promise<void> {
    pending ??= (async () => {
      const started = now();
      try {
        if (await stillAuthorized()) {
          lastConfirmed = started;
          return;
        }
      } catch { /* Failed rechecks revoke access. */ }
      if (!stopped) revoke();
    })().finally(() => { pending = undefined; });
    return pending;
  }

  function dueCheck(): Promise<void> | undefined {
    return now() - lastConfirmed >= recheckMs ? check() : pending;
  }

  if (upstream) {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    upstream.accept();
    const close = (code: number, reason: string) => {
      if (stopped) return;
      stop();
      for (const socket of [server, upstream]) {
        // Reserved close codes can be reported by the runtime but cannot be sent.
        if (code === 1005) socket.close();
        else socket.close(code === 1006 || code === 1015 ? 1011 : code, reason);
      }
    };
    revoke = () => close(1008, revokedReason);
    reconnect = () => close(1012, 'Reconnect to continue');
    const fail = () => close(1011, 'WebSocket relay failed');
    function relay(from: WebSocket, to: WebSocket) {
      let messages = Promise.resolve();
      from.binaryType = 'arraybuffer';
      from.addEventListener('message', event => {
        messages = messages.then(async () => {
          if (stopped) return;
          const confirmation = dueCheck();
          if (confirmation) await confirmation;
          if (!stopped) to.send(event.data);
        }).catch(fail);
      });
      from.addEventListener('close', event => {
        messages = messages.then(() => close(event.code, event.reason)).catch(fail);
      });
      from.addEventListener('error', fail);
    }
    relay(server, upstream);
    relay(upstream, server);
    return new Response(null, { status: 101, statusText, headers, webSocket: client });
  }

  // A download keeps its declared length when the bytes it relays are the ones
  // that length counts (no Content-Encoding: the runtime re-encodes what it reads).
  const rawLength = headers.get('Content-Length') ?? '';
  const length = /^\d+$/.test(rawLength) ? Number(rawLength) : NaN;
  const keepLength = !eventStream && !encoded && Number.isSafeInteger(length);
  const source = response.body!.getReader();
  const stream = keepLength ? new FixedLengthStream(length) : new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  function finish(error?: unknown) {
    if (stopped) return;
    stop();
    // Cancel the source even if the next read or visibility check is still pending.
    void source.cancel(error).catch(() => {});
    void (error === undefined ? writer.close() : writer.abort(error)).catch(() => {});
  }
  // Revoking aborts (a declared-length body ends short): a clean end would make
  // a partial download look complete.
  revoke = () => finish(new Error(revokedReason));
  reconnect = () => finish();
  void writer.closed.catch(finish);
  void (async () => {
    while (!stopped) {
      const { value, done } = await source.read();
      if (stopped || done) break;
      const confirmation = dueCheck();
      if (confirmation) await confirmation;
      if (!stopped) await writer.write(value);
    }
    finish();
  })().catch(finish);
  // A reconnect can end an event stream before an upstream's declared length.
  const streamHeaders = new Headers(headers);
  if (!keepLength) streamHeaders.delete('Content-Length');
  if (encoded) {
    // The runtime re-encodes what it relays, so the encoded bytes can differ
    // from the app's: drop digests of those bytes and weaken a strong ETag (as
    // a recompressing CDN does), so no client resumes a range against them.
    for (const name of ['Content-Digest', 'Digest', 'Content-MD5']) streamHeaders.delete(name);
    const etag = streamHeaders.get('ETag');
    if (etag && !/^W\//i.test(etag)) streamHeaders.set('ETag', `W/${etag}`);
  }
  return new Response(stream.readable, { status, statusText, headers: streamHeaders });
}
