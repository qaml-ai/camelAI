import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRevocablePublicResponse } from '../../dispatcher/src/revocable-response';

const recheckMs = 10;
const revoked = 'App is no longer public';

describe('revocable public responses', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }));
  afterEach(() => vi.useRealTimers());

  it('aborts a streaming response and cancels production after revocation', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const canceled = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) { source = controller; },
      cancel: canceled,
    }));
    const check = vi.fn(async () => false);
    const reader = makeRevocablePublicResponse(response, check, { recheckMs }).body!.getReader();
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
    const response = new Response(new ReadableStream({ start(c) { source = c; } }));
    const decision = Promise.withResolvers<boolean>();
    const reader = makeRevocablePublicResponse(response, () => decision.promise, { recheckMs }).body!.getReader();
    await vi.advanceTimersByTimeAsync(recheckMs);
    source.enqueue(new Uint8Array([42]));
    const read = reader.read();
    const ended = expect(read).rejects.toThrow(revoked);
    await new Promise(resolve => setTimeout(resolve, 0));
    decision.resolve(false);
    await ended;
  });

  it('interrupts an idle native body with a declared length', async () => {
    const upstream = new IdentityTransformStream();
    const writer = upstream.writable.getWriter();
    const response = makeRevocablePublicResponse(new Response(upstream.readable, {
      headers: { 'Content-Length': '2' },
    }), async () => false, { recheckMs });
    const reader = response.body!.getReader();
    const first = writer.write(new Uint8Array([1]));
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    await first;
    const ended = expect(reader.read()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(recheckMs);
    await ended;
    await expect(writer.write(new Uint8Array([2]))).rejects.toThrow();
  });

  it('preserves Content-Length and clears the recheck timer on normal completion', async () => {
    const check = vi.fn(async () => true);
    const response = makeRevocablePublicResponse(new Response('hello', { status: 201, statusText: 'Created',
      headers: { 'Content-Length': '5' },
    }), check, { recheckMs });
    expect(response.status).toBe(201);
    expect(response.statusText).toBe('Created');
    expect(response.headers.get('Content-Length')).toBe('5');
    expect(await response.text()).toBe('hello');
    await vi.advanceTimersByTimeAsync(2 * recheckMs);
    expect(check).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  function sockets(stillPublic: () => Promise<boolean>, now = Date.now) {
    const { 0: upstream, 1: app } = new WebSocketPair();
    app.accept();
    const response = makeRevocablePublicResponse(new Response(null, {
      status: 101, webSocket: upstream, headers: { 'X-App': 'upgraded' },
    }), stillPublic, { recheckMs, now });
    expect(response.headers.get('X-App')).toBe('upgraded');
    const client = response.webSocket!;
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
