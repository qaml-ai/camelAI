const HEARTBEAT_MS = 25 * 1000;
const STREAM_STALL_MS = 30 * 1000;
const REAUTHORIZE_MS = 60 * 1000;
const encoder = new TextEncoder();

function watchAuthorization(reauthorize: () => Promise<boolean>, revoke: () => void) {
  let checking = false;
  return setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (!(await reauthorize())) revoke();
    } catch {
      revoke();
    } finally {
      checking = false;
    }
  }, REAUTHORIZE_MS);
}

/** Keep the public SSE response alive without keeping WorkspaceDO awake. */
export async function bridgeWorkspaceStatusStream(
  stub: Pick<DurableObjectStub, 'fetch'>,
  signal: AbortSignal,
  reauthorize: () => Promise<boolean>,
): Promise<Response> {
  const upstream = await stub.fetch('https://workspace/status/stream?transport=socket', {
    headers: { Upgrade: 'websocket' },
  });
  const socket = upstream.webSocket;
  // An active DO can keep the previous code during a deferred/gradual update.
  // That version ignores Upgrade and serves its existing SSE response.
  const legacyBody = upstream.status === 200 && upstream.headers.get('content-type')?.startsWith('text/event-stream')
    ? upstream.body : null;
  if (!legacyBody && (upstream.status !== 101 || !socket)) {
    await upstream.body?.cancel();
    throw new Error('Workspace status WebSocket upgrade failed');
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const legacyReader = legacyBody?.getReader();
  let ended = false;
  let pending = 0;
  let pendingSince = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const finish = (error?: unknown) => {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    clearInterval(recheck);
    signal.removeEventListener('abort', abort);
    void (error ? writer.abort(error) : writer.close()).catch(() => {});
    void legacyReader?.cancel().catch(() => {});
    try { socket?.close(1000, 'Status stream closed'); } catch {}
  };
  const abort = () => finish(signal.reason);
  const recheck = watchAuthorization(reauthorize, () => finish(new Error('Workspace status authorization ended')));
  const write = (frame: string) => {
    if (ended) return;
    pending += 1;
    if (pending === 1) pendingSince = Date.now();
    // The DO queues the snapshot before accepting subsequent status writes.
    // Writer ordering preserves that snapshot-before-incremental contract.
    void writer.write(encoder.encode(frame)).then(() => {
      pending -= 1;
      if (pending === 0) pendingSince = 0;
    }, finish);
  };

  if (legacyReader) {
    // Cancel the reader explicitly on revocation, even if its next read is idle.
    void (async () => {
      while (!ended) {
        const { done, value } = await legacyReader.read();
        if (done || ended) break;
        await writer.write(value);
      }
    })().then(() => finish(), finish);
  } else if (socket) {
    socket.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string') return finish(new Error('Invalid workspace status frame'));
      write(data);
    });
    socket.addEventListener('close', () => finish());
    socket.addEventListener('error', () => finish(new Error('Workspace status WebSocket failed')));
    socket.accept();

    heartbeat = setInterval(() => {
      if (pending > 0 && Date.now() - pendingSince >= STREAM_STALL_MS) {
        finish(new Error('Workspace status subscriber stopped reading'));
      } else if (pending === 0) {
        // This never sends a message to the DO, so an idle sidebar can hibernate.
        write(':hb\n\n');
      }
    }, HEARTBEAT_MS);
  }
  void writer.closed.catch(finish);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();

  return new Response(readable, {
    headers: legacyBody ? upstream.headers : {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
