import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_DOWNLOAD_RECHECK_MS, makeRevocablePublicResponse, makeRevocableResponse } from '../../dispatcher/src/revocable-response';

const recheckMs = 10;
const sseHeaders = { 'Content-Type': 'Text/Event-Stream; charset=utf-8' };
const revoked = 'App is no longer public';

describe('revocable public responses', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('wraps SSE and aborts its source on revocation', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const canceled = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) { source = controller; },
      cancel: canceled,
    }), { headers: sseHeaders });
    const check = vi.fn(async () => false);
    const wrapped = makeRevocablePublicResponse(response, check, { recheckMs });
    expect(wrapped).not.toBe(response);
    const reader = wrapped.body!.getReader();
    source.enqueue(new Uint8Array([1]));
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    const ended = expect(reader.read()).rejects.toThrow(revoked);
    await vi.advanceTimersByTimeAsync(recheckMs);
    expect(check).toHaveBeenCalledOnce();
    await ended;
    expect(canceled).toHaveBeenCalledOnce();
    expect(() => source.enqueue(new Uint8Array([2]))).toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds new bytes while a recheck is pending', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream({ start(c) { source = c; } }), { headers: sseHeaders });
    const decision = Promise.withResolvers<boolean>();
    const reader = makeRevocablePublicResponse(response, () => decision.promise, { recheckMs }).body!.getReader();
    await vi.advanceTimersByTimeAsync(recheckMs);
    source.enqueue(new Uint8Array([42]));
    const read = reader.read();
    const ended = expect(read).rejects.toThrow(revoked);
    await vi.advanceTimersByTimeAsync(0);
    decision.resolve(false);
    await ended;
  });

  it('relays a gzip download byte-for-byte under the lease, leaving its length to the runtime', async () => {
    const compressed = await new Response(new Blob(['a'.repeat(4096)]).stream().pipeThrough(new CompressionStream('gzip'))).bytes();
    const response = new Response(compressed, {
      headers: {
        'Content-Encoding': 'gzip', 'Content-Length': String(compressed.byteLength), ETag: '"v1"',
        'Content-Digest': 'sha-256=:abc=:', 'Repr-Digest': 'sha-256=:def=:',
      },
      encodeBody: 'manual',
    });
    const result = makeRevocablePublicResponse(response, async () => true);
    expect(result).not.toBe(response);
    expect(result.headers.get('Content-Encoding')).toBe('gzip');
    // The runtime encodes what it is given, so the encoded length is its to set,
    // digests of the encoded bytes go, and the ETag is weak so no resume splices encodings.
    expect(result.headers.get('Content-Length')).toBeNull();
    expect(result.headers.has('Content-Digest')).toBe(false);
    expect(result.headers.get('Repr-Digest')).toBe('sha-256=:def=:');
    expect(result.headers.get('ETag')).toBe('W/"v1"');
    expect(await result.bytes()).toEqual(compressed);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a strong ETag and digests on a body it relays unencoded', async () => {
    const response = new Response('plain', { headers: { 'Content-Length': '5', ETag: '"v1"', 'Content-Digest': 'sha-256=:x=:' } });
    const result = makeRevocablePublicResponse(response, async () => true);
    expect(result.headers.get('ETag')).toBe('"v1"');
    expect(result.headers.get('Content-Digest')).toBe('sha-256=:x=:');
    expect(await result.text()).toBe('plain');
  });

  it.each([
    ['GET', 204], ['HEAD', 200], ['GET', 304],
  ] as const)('passes through %s status %i untouched', (method, status) => {
    const response = new Response(status === 204 || status === 304 ? null : 'bytes', { status, headers: sseHeaders });
    expect(makeRevocablePublicResponse(response, async () => false, { method })).toBe(response);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([200, 206])('keeps a %i body\'s declared length and its bytes, and truncates it on revocation', async status => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const headers = new Headers({ 'Content-Length': '8' });
    if (status === 206) headers.set('Content-Range', 'bytes 0-7/64');
    const response = new Response(new ReadableStream({ start(c) { source = c; }, cancel }), { status, headers });
    const check = vi.fn(async () => true);
    const wrapped = makeRevocablePublicResponse(response, check, { recheckMs });
    expect(wrapped.status).toBe(status);
    expect(wrapped.headers.get('Content-Length')).toBe('8');
    expect(wrapped.headers.get('Content-Range')).toBe(status === 206 ? 'bytes 0-7/64' : null);
    const reader = wrapped.body!.getReader();
    source.enqueue(new Uint8Array([1, 2, 3, 4]));
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3, 4]));
    // The app declared eight bytes but keeps producing them slowly; access ends meanwhile.
    check.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(APP_DOWNLOAD_RECHECK_MS);
    await expect(reader.read()).rejects.toThrow(revoked);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('delivers a complete declared-length body unchanged and stops its timers', async () => {
    const bytes = new Uint8Array(64 * 1024).map((_, i) => i % 251);
    const response = new Response(bytes, { headers: { 'Content-Length': String(bytes.byteLength) } });
    const wrapped = makeRevocablePublicResponse(response, async () => true, { recheckMs });
    expect(new Uint8Array(await wrapped.arrayBuffer())).toEqual(bytes);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['application/octet-stream', 'text/event-stream'])('passes a compressed %s range through untouched', async contentType => {
    // Relaying reads (decodes) a body, and a slice of a gzip stream is not decodable on its own.
    const gzipSlice = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x99, 0x42, 0x07, 0x13]);
    const response = new Response(gzipSlice, { status: 206, encodeBody: 'manual', headers: {
      'Content-Encoding': 'gzip', 'Content-Length': '8', 'Content-Range': 'bytes 100-107/900', 'Content-Type': contentType,
    } });
    expect(makeRevocablePublicResponse(response, async () => false, { recheckMs })).toBe(response);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a long media range open for hours while access holds, rechecking once a minute', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream({ start(c) { source = c; } }), {
      status: 206, headers: { 'Content-Length': '2', 'Content-Range': 'bytes 0-1/2', 'Content-Type': 'video/mp4' },
    });
    const check = vi.fn(async () => true);
    const reader = makeRevocablePublicResponse(response, check, { recheckMs, maxLifetimeMs: 1 }).body!.getReader();
    source.enqueue(new Uint8Array([7]));
    expect((await reader.read()).value).toEqual(new Uint8Array([7]));
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    // 180 checks in three hours: a few KV or Cache API operations each, well inside one invocation's budget.
    expect(check).toHaveBeenCalledTimes(180);
    source.enqueue(new Uint8Array([8]));
    source.close();
    expect((await reader.read()).value).toEqual(new Uint8Array([8]));
    expect((await reader.read()).done).toBe(true);
  });

  it.each([
    [200, null], [200, 'invalid'], [206, null],
  ] as const)('aborts a stream of unknown length on revocation, with no lifetime cap (status=%s, length=%s)', async (status, length) => {
    const cancel = vi.fn();
    const headers = new Headers();
    if (length) headers.set('Content-Length', length);
    const response = new Response(new ReadableStream({ cancel }), { status, headers });
    const check = vi.fn(async () => true);
    const wrapped = makeRevocablePublicResponse(response, check, { recheckMs, maxLifetimeMs: 2 });
    expect(wrapped.headers.get('Content-Length')).toBeNull();
    const ended = expect(wrapped.body!.getReader().read()).rejects.toThrow();
    // A download cannot reconnect, so it rechecks at the slower download cadence.
    await vi.advanceTimersByTimeAsync(APP_DOWNLOAD_RECHECK_MS - 1);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    check.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(APP_DOWNLOAD_RECHECK_MS);
    await ended;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('aborts a download when its credential expires, even while rechecks pass', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    const wrapped = makeRevocableResponse(response, async () => true, {
      recheckMs, maxLifetimeMs: 60_000, revokedReason: 'Access to this app ended', expiresAt: Date.now() + 1_000,
    });
    const ended = expect(wrapped.body!.getReader().read()).rejects.toThrow('Access to this app ended');
    await vi.advanceTimersByTimeAsync(1_000);
    await ended;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('ends SSE normally and cancels its source at the lifetime cap', async () => {
    const cancel = vi.fn();
    const source = new ReadableStream({ cancel });
    const decision = Promise.withResolvers<boolean>();
    const response = makeRevocablePublicResponse(new Response(source, { headers: { ...sseHeaders, 'Content-Length': '1000' } }),
      () => decision.promise, { recheckMs, maxLifetimeMs: 25, now: () => 0 });
    expect(response.headers.has('Content-Length')).toBe(false);
    const read = response.body!.getReader().read();
    await vi.advanceTimersByTimeAsync(25);
    expect(cancel).toHaveBeenCalledOnce();
    expect((await read).done).toBe(true);
    decision.resolve(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels the idle SSE source and clears timers when the reader disconnects', async () => {
    const cancel = vi.fn();
    const source = new ReadableStream({ cancel });
    const wrapped = makeRevocablePublicResponse(new Response(source, { headers: sseHeaders }), async () => true);
    await wrapped.body!.cancel('disconnected');
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears both timers when SSE finishes normally', async () => {
    const response = makeRevocablePublicResponse(new Response('data: done\n\n', { headers: sseHeaders }), async () => true);
    expect(await response.text()).toBe('data: done\n\n');
    expect(vi.getTimerCount()).toBe(0);
  });

  function sockets(stillPublic: () => Promise<boolean>, now = Date.now, maxLifetimeMs = 1000) {
    const { 0: upstream, 1: app } = new WebSocketPair();
    app.accept();
    const response = makeRevocablePublicResponse(new Response(null, {
      status: 101, webSocket: upstream, headers: { 'X-App': 'upgraded' },
    }), stillPublic, { recheckMs, maxLifetimeMs, now });
    expect(response.headers.get('X-App')).toBe('upgraded');
    const client = response.webSocket!;
    expect(client).not.toBe(upstream);
    client.accept();
    const closed = Promise.all([client, app].map(socket => new Promise<CloseEvent>(resolve => {
      socket.addEventListener('close', resolve, { once: true });
    })));
    return { app, client, closed };
  }

  it('relays messages in order while public and drops queued client messages on revocation', async () => {
    let clock = 0;
    const decision = Promise.withResolvers<boolean>();
    const check = vi.fn(async () => true);
    const { app, client, closed } = sockets(check, () => clock);
    const received: string[] = [];
    app.addEventListener('message', event => { received.push(event.data as string); app.send(event.data); });
    const echoed = new Promise<void>(resolve => client.addEventListener('message', event => {
      if (event.data === 'second') resolve();
    }));
    clock += recheckMs;
    client.send('first');
    client.send('second');
    await echoed;
    expect(received).toEqual(['first', 'second']);
    expect(check).toHaveBeenCalledOnce();

    clock += recheckMs;
    check.mockReturnValueOnce(decision.promise);
    client.send('third');
    client.send('fourth');
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2), { interval: 1 });
    decision.resolve(false);
    for (const event of await closed) {
      expect(event.code).toBe(1008);
      expect(event.reason).toBe(revoked);
    }
    expect(received).toEqual(['first', 'second']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('closes an idle socket when its recheck fails (throws=%s)', async throws => {
    const { closed } = sockets(async () => {
      if (throws) throw new Error('unavailable');
      return false;
    });
    await vi.advanceTimersByTimeAsync(recheckMs);
    for (const event of await closed) {
      expect(event.code).toBe(1008);
      expect(event.reason).toBe(revoked);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wraps WebSockets and closes both sides with 1012 at the lifetime cap', async () => {
    const { closed } = sockets(async () => true, () => 0, 25);
    await vi.advanceTimersByTimeAsync(25);
    for (const event of await closed) {
      expect(event.code).toBe(1012);
      expect(event.reason).toBe('Reconnect to continue');
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('forwards the last message before the client close after a pending public check', async () => {
    const decision = Promise.withResolvers<boolean>();
    const check = vi.fn(() => decision.promise);
    const { client, app } = sockets(check);
    await vi.advanceTimersByTimeAsync(recheckMs);
    expect(check).toHaveBeenCalledOnce();
    const events: Array<string | number> = [];
    app.addEventListener('message', event => { events.push(String(event.data)); });
    const closed = new Promise<void>(resolve => app.addEventListener('close', event => {
      events.push(event.code);
      resolve();
    }));
    client.send('last');
    client.close(1000, 'finished');
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    decision.resolve(true);
    await closed;
    expect(events).toEqual(['last', 1000]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['client', 'app'] as const)('propagates a normal close from the %s', async side => {
    const pair = sockets(async () => true);
    pair[side].close(1000, 'finished');
    const peer = side === 'client' ? pair.app : pair.client;
    const event = await new Promise<CloseEvent>(resolve => peer.addEventListener('close', resolve, { once: true }));
    expect(event.code).toBe(1000);
    expect(event.reason).toBe('finished');
    expect(vi.getTimerCount()).toBe(0);
  });
});
