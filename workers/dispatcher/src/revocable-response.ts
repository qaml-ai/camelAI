import { APP_PUBLIC_ACCESS_STREAM_RECHECK_MS } from '../../main/src/app-public-access';

const revokedReason = 'App is no longer public';

export function makeRevocablePublicResponse(
  response: Response,
  stillPublic: () => Promise<boolean>,
  { recheckMs = APP_PUBLIC_ACCESS_STREAM_RECHECK_MS, now = Date.now }: { recheckMs?: number; now?: () => number } = {},
): Response {
  const upstream = response.webSocket;
  if (!upstream && (!response.body || response.status === 101)) return response;

  let lastConfirmed = now();
  let pending: Promise<void> | undefined;
  let stopped = false;
  function stop() {
    stopped = true;
    clearInterval(timer);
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

  let revoke: () => void;
  const timer = setInterval(check, recheckMs);
  const { status, statusText, headers } = response;
  if (upstream) {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    upstream.accept();
    function close(code: number, reason: string) {
      if (stopped) return;
      stop();
      for (const socket of [server, upstream!]) {
        // Reserved close codes can be reported by the runtime but cannot be sent.
        if (code === 1005) socket.close();
        else socket.close(code === 1006 || code === 1015 ? 1011 : code, reason);
      }
    }
    revoke = () => close(1008, revokedReason);
    const fail = () => close(1011, 'WebSocket relay failed');
    for (const socket of [server, upstream]) {
      socket.binaryType = 'arraybuffer';
      socket.addEventListener('close', event => close(event.code, event.reason));
      socket.addEventListener('error', fail);
    }
    function relay(from: WebSocket, to: WebSocket) {
      let messages = Promise.resolve();
      from.addEventListener('message', event => {
        messages = messages.then(async () => {
          if (stopped) return;
          const confirmation = dueCheck();
          if (confirmation) await confirmation;
          if (!stopped) to.send(event.data);
        }).catch(fail);
      });
    }
    relay(server, upstream);
    relay(upstream, server);
    return new Response(null, { status: 101, statusText, headers, webSocket: client });
  }

  const length = headers.get('Content-Length');
  const stream = length !== null && /^\d+$/.test(length) && Number.isSafeInteger(Number(length))
    ? new FixedLengthStream(Number(length)) : new TransformStream();
  const controller = new AbortController();
  // In workerd a pipe to a native transform can stay blocked on its source
  // after abort(). Keep a writer so revocation also interrupts an idle body.
  const writer = stream.writable.getWriter();
  const writable = new WritableStream<Uint8Array>({
    start(sink) {
      void writer.closed.catch(error => { sink.error(error); stop(); });
      revoke = () => {
        stop();
        const error = new Error(revokedReason);
        controller.abort(error);
        sink.error(error);
        void writer.abort(error).catch(() => {});
      };
    },
    async write(chunk) {
      // Hold new bytes while a slow recheck is pending at the end of a grant.
      const confirmation = dueCheck();
      if (confirmation) await confirmation;
      if (!stopped) await writer.write(chunk);
    },
    close() { return writer.close(); },
    abort(error) { return writer.abort(error); },
  });
  void response.body!.pipeTo(writable, { signal: controller.signal }).then(stop, stop);
  return new Response(stream.readable, { status, statusText, headers });
}
