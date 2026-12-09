import {
  APP_PUBLIC_ACCESS_LIVE_CONNECTION_MAX_MS,
  APP_PUBLIC_ACCESS_STREAM_RECHECK_MS,
} from '../../main/src/app-public-access';

const revokedReason = 'App is no longer public';

export function makeRevocablePublicResponse(
  response: Response,
  stillPublic: () => Promise<boolean>,
  {
    recheckMs = APP_PUBLIC_ACCESS_STREAM_RECHECK_MS,
    maxLifetimeMs = APP_PUBLIC_ACCESS_LIVE_CONNECTION_MAX_MS,
    now = Date.now,
    method,
  }: { recheckMs?: number; maxLifetimeMs?: number; now?: () => number; method?: string } = {},
): Response {
  const { status, statusText, headers } = response;
  const upstream = status === 101 ? response.webSocket : null;
  const mediaType = headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (!upstream && (method === 'HEAD' || status === 206 || !response.body || mediaType !== 'text/event-stream')) {
    return response;
  }

  let lastConfirmed = now();
  let pending: Promise<void> | undefined;
  let stopped = false;
  let revoke: () => void;
  let reconnect: () => void;
  const timer = setInterval(check, recheckMs);
  const lifetime = setTimeout(() => reconnect(), maxLifetimeMs);
  function stop() {
    stopped = true;
    clearInterval(timer);
    clearTimeout(lifetime);
  }
  function check(): Promise<void> {
    pending ??= (async () => {
      const started = now();
      try {
        if (await stillPublic()) {
          lastConfirmed = started;
          return;
        }
      } catch { /* Failed rechecks revoke public access. */ }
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

  const source = response.body!.getReader();
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  function finish(error?: unknown) {
    if (stopped) return;
    stop();
    // Cancel the source even if the next read or visibility check is still pending.
    void source.cancel(error).catch(() => {});
    void (error === undefined ? writer.close() : writer.abort(error)).catch(() => {});
  }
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
  // A reconnect can end this response before the upstream's declared length.
  const streamHeaders = new Headers(headers);
  streamHeaders.delete('Content-Length');
  return new Response(stream.readable, { status, statusText, headers: streamHeaders });
}
