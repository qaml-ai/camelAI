import { describe, expect, it, vi } from 'vitest';
import { CodemodeLoaderProxy, type CodemodeWorkerSpec } from '../../dispatcher/src/dynamic/entrypoints';

const spec: CodemodeWorkerSpec = {
  compatibilityDate: '2026-07-13',
  mainModule: 'index.js',
  modules: { 'index.js': 'export default {}' },
};

function setup(entrypoint: Record<string, unknown>, appInstanceId?: string) {
  const tasks: Promise<unknown>[] = [];
  const disposeEntrypoint = vi.fn();
  const disposeWorker = vi.fn();
  const ep = Object.defineProperty({ ...entrypoint }, Symbol.dispose, { value: disposeEntrypoint });
  const worker = Object.defineProperty({ getEntrypoint: vi.fn(() => ep) }, Symbol.dispose, { value: disposeWorker });
  const get = vi.fn(() => worker);
  const proxy: CodemodeLoaderProxy = Object.create(CodemodeLoaderProxy.prototype, {
    ctx: { value: { props: { dispatchScriptName: 'app--acme', orgId: 'org-1', appInstanceId }, waitUntil: (task: Promise<unknown>) => { tasks.push(task); } } },
    env: { value: { USER_APP_LOADER: { get } } },
  });
  const settled = async () => { await Promise.allSettled(tasks.splice(0)); };
  return { proxy, get, disposeEntrypoint, disposeWorker, tasks, settled };
}

it.each([
  { instance: 'instance-1', expected: 'cm:app--acme@instance-1:named' },
  { instance: undefined, expected: 'cm:app--acme:named' },
])('uses $expected for a named nested worker', async ({ instance, expected }) => {
  const { proxy, get } = setup({ evaluate: () => 42 }, instance);
  await proxy.invokeEntrypoint('named', spec, undefined, 'evaluate', []);
  expect(get).toHaveBeenCalledExactlyOnceWith(expected, expect.any(Function));
});

describe('CodemodeLoaderProxy result lifetime', () => {
  it('copies a data result and releases the nested stubs right away', async () => {
    const data = Object.defineProperty({ rows: [1, 2] }, Symbol.dispose, { value: vi.fn() });
    const { proxy, disposeEntrypoint, disposeWorker, tasks } = setup({ evaluate: vi.fn(async () => data) });

    const result = await proxy.invokeEntrypoint('run-1', spec, undefined, 'evaluate', ['1 + 1']);

    expect(result).toEqual({ rows: [1, 2] });
    expect(result).not.toBe(data);
    expect(disposeEntrypoint).toHaveBeenCalledTimes(1);
    expect(disposeWorker).toHaveBeenCalledTimes(1);
    expect(tasks).toHaveLength(0);
  });

  it('releases the nested stubs when the method throws', async () => {
    const { proxy, disposeEntrypoint, disposeWorker } = setup({ evaluate: vi.fn(async () => { throw new Error('boom'); }) });
    await expect(proxy.invokeEntrypoint('run-1', spec, undefined, 'evaluate', [])).rejects.toThrow('boom');
    expect(disposeEntrypoint).toHaveBeenCalledTimes(1);
    expect(disposeWorker).toHaveBeenCalledTimes(1);
  });

  it('pumps a streamed result locally and keeps the nested stubs until the pump settles', async () => {
    const stream = new Response('streamed result').body!;
    const { proxy, disposeEntrypoint, disposeWorker, tasks, settled } = setup({ evaluate: vi.fn(async () => stream) });

    const result = await proxy.invokeEntrypoint('run-1', spec, undefined, 'evaluate', []);

    expect(result).toBeInstanceOf(ReadableStream);
    expect(result).not.toBe(stream);
    expect(tasks).toHaveLength(1);
    expect(disposeEntrypoint).not.toHaveBeenCalled();
    expect(disposeWorker).not.toHaveBeenCalled();

    await expect(new Response(result as ReadableStream).text()).resolves.toBe('streamed result');
    await settled();
    expect(disposeEntrypoint).toHaveBeenCalledTimes(1);
    expect(disposeWorker).toHaveBeenCalledTimes(1);
  });

  it('pumps a Response returned from a method and releases the stubs once its body settles', async () => {
    const upstream = new Response('method response', { status: 202 });
    const upstreamBody = upstream.body!;
    const { proxy, disposeEntrypoint, disposeWorker, tasks, settled } = setup({ evaluate: vi.fn(async () => upstream) });

    const result = await proxy.invokeEntrypoint('run-1', spec, undefined, 'evaluate', []) as Response;

    expect(result).toBeInstanceOf(Response);
    expect(result.status).toBe(202);
    expect(result.body).not.toBe(upstreamBody);
    expect(tasks).toHaveLength(1);
    expect(disposeEntrypoint).not.toHaveBeenCalled();
    expect(disposeWorker).not.toHaveBeenCalled();

    await expect(result.text()).resolves.toBe('method response');
    await settled();
    expect(disposeEntrypoint).toHaveBeenCalledTimes(1);
    expect(disposeWorker).toHaveBeenCalledTimes(1);
  });

  it('releases the stubs right away for a body-less Response and for a non-stream disposable result', async () => {
    const noBody = setup({ evaluate: vi.fn(async () => new Response(null, { status: 204 })) });
    const response = await noBody.proxy.invokeEntrypoint('run-1', spec, undefined, 'evaluate', []) as Response;
    expect(response.status).toBe(204);
    expect(noBody.tasks).toHaveLength(0);
    expect(noBody.disposeEntrypoint).toHaveBeenCalledTimes(1);
    expect(noBody.disposeWorker).toHaveBeenCalledTimes(1);

    const stream = new Response('nested').body!;
    const live = Object.defineProperty({ stream }, Symbol.dispose, { value: vi.fn() });
    const nested = setup({ evaluate: vi.fn(async () => live) });
    expect(await nested.proxy.invokeEntrypoint('run-1', spec, undefined, 'evaluate', [])).toBe(live);
    expect(nested.disposeEntrypoint).toHaveBeenCalledTimes(1);
    expect(nested.disposeWorker).toHaveBeenCalledTimes(1);
  });

  it('keeps the stubs alive for a WebSocket response', async () => {
    const pair = new WebSocketPair();
    const upstream = new Response(null, { status: 101, webSocket: pair[0] });
    const { proxy, disposeEntrypoint, disposeWorker } = setup({ fetch: vi.fn(async () => upstream) });
    const response = await proxy.fetchEntrypoint(null, spec, undefined, new Request('https://codemode.internal/ws'));
    expect(response).toBe(upstream);
    expect(disposeEntrypoint).not.toHaveBeenCalled();
    expect(disposeWorker).not.toHaveBeenCalled();
  });

  it('pumps a fetched response body locally and releases the stubs once it is consumed', async () => {
    const upstream = new Response('fetched body', { status: 201, headers: { 'X-Test': 'kept' } });
    const upstreamBody = upstream.body!;
    const { proxy, disposeEntrypoint, disposeWorker, settled } = setup({ fetch: vi.fn(async () => upstream) });

    const response = await proxy.fetchEntrypoint(null, spec, undefined, new Request('https://codemode.internal/run'));

    expect(response.status).toBe(201);
    expect(response.headers.get('x-test')).toBe('kept');
    expect(response.body).not.toBe(upstreamBody);
    expect(disposeWorker).not.toHaveBeenCalled();
    await expect(response.text()).resolves.toBe('fetched body');
    await settled();
    expect(disposeEntrypoint).toHaveBeenCalledTimes(1);
    expect(disposeWorker).toHaveBeenCalledTimes(1);
  });

  it('releases the stubs immediately for a body-less response', async () => {
    const { proxy, disposeEntrypoint, disposeWorker, tasks } = setup({ fetch: vi.fn(async () => new Response(null, { status: 204 })) });
    const response = await proxy.fetchEntrypoint(null, spec, undefined, new Request('https://codemode.internal/run'));
    expect(response.status).toBe(204);
    expect(tasks).toHaveLength(0);
    expect(disposeEntrypoint).toHaveBeenCalledTimes(1);
    expect(disposeWorker).toHaveBeenCalledTimes(1);
  });
});
