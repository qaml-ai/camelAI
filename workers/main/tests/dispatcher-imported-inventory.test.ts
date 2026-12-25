import { afterEach, describe, expect, it, vi } from 'vitest';
import { mintDoRpcCapability } from '../../../src/lib/do-rpc-capability';
import { createMemoryCache } from '../../../tests/helpers/memory-cache';
import { DynamicServiceBroker } from '../src/dynamic-service-broker';

const appId = 'inventory--acme';
const hexId = 'b'.repeat(64);
const binding = {
  type: 'durable_object_namespace', name: 'STORE', class_name: 'Store',
  namespace_id: 'c'.repeat(32), script_name: appId, dispatch_namespace: 'chiridion-platform',
};
const other = { id: 'd'.repeat(64), hasStoredData: true };

function settings(bindings: unknown[] = [binding]) {
  return Response.json({ success: true, errors: [], result: { bindings } });
}

function page(result: unknown[], cursor?: string) {
  return Response.json({ success: true, errors: [], result, result_info: { count: result.length, cursor } });
}

function broker(registry: Record<string, unknown> = { runtime_mode: 'dynamic' }) {
  const env = {
    CF_ACCOUNT_ID: 'a'.repeat(32), CF_DISPATCH_NAMESPACE: binding.dispatch_namespace,
    CF_API_TOKEN: 'test-token', DO_RPC_CAPABILITY_KEY: 'test-capability-key', TOKEN_SIGNING_SECRET: 'test-platform-cache-secret',
    APP_KV: { get: vi.fn(async (key: string) => key === `script:${appId}` ? JSON.stringify(registry) : null) },
  };
  const receiver = { env } as unknown as DynamicServiceBroker;
  const lookup = DynamicServiceBroker.prototype.isImportedObjectAbsent.bind(receiver);
  const check = async (id = hexId) => lookup(appId, binding.class_name, id,
    await mintDoRpcCapability(env, 'DynamicServiceBroker.isImportedObjectAbsent'));
  const api = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected inventory request'));
  const cache = createMemoryCache();
  vi.stubGlobal('caches', { default: cache });
  return { env, api, check, lookup, cache };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('imported Durable Object inventory', () => {
  it('confirms absence only after reading every page of the source namespace with GET', async () => {
    const { env, api, check, cache } = broker();
    api.mockResolvedValueOnce(settings()).mockResolvedValueOnce(page([other], 'next+/=')).mockResolvedValueOnce(page([]));
    await expect(check()).resolves.toBe(true);
    expect(cache.put).not.toHaveBeenCalled();
    const base = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/workers`;
    const objects = `${base}/durable_objects/namespaces/${binding.namespace_id}/objects`;
    const requests = api.mock.calls.map(([input, init]) => new Request(input, init));
    expect(requests.map(request => request.url)).toEqual([
      `${base}/dispatch/namespaces/${env.CF_DISPATCH_NAMESPACE}/scripts/${appId}/settings`,
      `${objects}?limit=10000`, `${objects}?limit=10000&cursor=next%2B%2F%3D`,
    ]);
    for (const request of requests) {
      expect(request.method).toBe('GET');
      expect(request.redirect).toBe('manual');
      expect(request.headers.get('authorization')).toBe('Bearer test-token');
    }
  });

  it.each([
    { location: 'first page', target: hexId, absent: false, cursors: [null] },
    { location: 'last non-empty page', target: other.id, absent: false, cursors: [null, hexId] },
    { location: 'no page', target: 'f'.repeat(64), absent: true, cursors: [null, hexId, other.id] },
  ])('follows last-ID cursors until a match or an empty page (target on $location)', async ({ target, absent, cursors }) => {
    const { api, check } = broker();
    api.mockResolvedValueOnce(settings())
      .mockResolvedValueOnce(page([{ id: hexId, hasStoredData: true }], hexId))
      .mockResolvedValueOnce(page([other], other.id))
      .mockResolvedValueOnce(page([], ''));

    await expect(check(target)).resolves.toBe(absent);
    const requests = api.mock.calls.slice(1).map(([input, init]) => new Request(input, init));
    expect(requests.map(request => new URL(request.url).searchParams.get('cursor'))).toEqual(cursors);
  });

  it('only reuses a complete signed inventory and refuses a listed ID on a cache hit', async () => {
    const { api, check, cache } = broker();
    api.mockResolvedValueOnce(settings()).mockResolvedValueOnce(page([other]));
    await expect(check()).resolves.toBe(true);
    await expect(check(other.id)).resolves.toBe(false);
    expect(api).toHaveBeenCalledTimes(2);
    const [entry] = cache.entries.values();
    entry.body = new TextEncoder().encode('[]').buffer;
    api.mockResolvedValueOnce(settings()).mockResolvedValueOnce(page([other]));
    await expect(check(other.id)).resolves.toBe(false);
    expect(api).toHaveBeenCalledTimes(4);
  });

  it.each([true, false])('refuses a matching ID on a later page even with hasStoredData=%s', async hasStoredData => {
    const { api, check } = broker();
    api.mockResolvedValueOnce(settings()).mockResolvedValueOnce(page([other], 'next'))
      .mockResolvedValueOnce(page([{ id: hexId, hasStoredData }]));
    await expect(check()).resolves.toBe(false);
  });

  it.each([
    ['unavailable', () => new Response(null, { status: 503 })],
    ['unsuccessful', () => Response.json({ success: false, result: [], result_info: { count: 0 } })],
    ['missing pagination', () => Response.json({ success: true, errors: [], result: [] })],
    ['wrong count', () => Response.json({ success: true, errors: [], result: [], result_info: { count: 1 } })],
    ['missing objects', () => Response.json({ success: true, errors: [], result: [], result_info: { count: 0, total_count: 2 } })],
    ['missing cursor', () => Response.json({ success: true, errors: [], result: [], result_info: { count: 0, total_pages: 3 } })],
    ['invalid ID', () => page([{ id: 'invalid', hasStoredData: true }])],
    ['repeated cursor', () => page([{ ...other, id: 'e'.repeat(64) }], 'next')],
  ] as const)('rejects incomplete inventory evidence (%s)', async (_failure, response) => {
    const { api, check } = broker();
    api.mockResolvedValueOnce(settings()).mockResolvedValueOnce(page([other], 'next')).mockResolvedValueOnce(response());
    await expect(check()).rejects.toThrow();
    expect(api).toHaveBeenCalledTimes(3);
  });

  it.each([
    { bindings: [] },
    { bindings: [{ ...binding, script_name: 'other--acme' }] },
    { bindings: [{ ...binding, dispatch_namespace: 'another' }] },
    { bindings: [{ ...binding, namespace_id: 'invalid' }] },
    { bindings: [binding, { ...binding, class_name: undefined }] },
    { bindings: [binding, { ...binding, name: 'OTHER', namespace_id: 'f'.repeat(32) }] },
  ])('requires a unique local namespace before listing objects ($bindings)', async ({ bindings }) => {
    const { api, check } = broker();
    api.mockResolvedValueOnce(settings(bindings));
    await expect(check()).rejects.toThrow();
    expect(api).toHaveBeenCalledOnce();
  });

  it.each([
    { runtime_mode: 'dynamic_migrating' },
    { runtime_mode: 'dynamic', storage_scope: 'instance', app_instance_id: 'replacement' },
  ])('refuses an ineligible registry entry before calling Cloudflare (%o)', async registry => {
    const { api, check } = broker(registry);
    await expect(check()).rejects.toThrow();
    expect(api).not.toHaveBeenCalled();
  });

  it('checks the method capability before reading registry or namespace metadata', async () => {
    const { env, api, lookup } = broker();
    const wrong = await mintDoRpcCapability(env, 'DynamicServiceBroker.resolveLegacyIntegrationEnvVars');
    await expect(lookup(appId, binding.class_name, hexId, wrong)).rejects.toThrow(/capability/);
    expect(env.APP_KV.get).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });
});
