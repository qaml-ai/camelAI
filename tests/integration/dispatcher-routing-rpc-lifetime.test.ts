import { afterEach, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { Log, LogLevel, Miniflare } from 'miniflare';
import path from 'node:path';
import { dynamicDoAliasKey } from '../../workers/main/src/dynamic-worker-registry';

const app = 'rpc-routing-repro--fixture';
const className = 'Store';
const hex = 'a'.repeat(64);
const root = path.resolve(process.cwd());
const instances: Miniflare[] = [];

// The actual router and supervisor cross real workerd RPC boundaries. Only the
// tenant facet loader and registry/bundle lookup are replaced with tiny local
// services, so no account, build image, or external provider is involved.
const entrySource = `
import { WorkerEntrypoint, RpcTarget } from 'cloudflare:workers';
import { TenantDoRouter } from './workers/dispatcher/src/dynamic/entrypoints';
import { TenantObjectSupervisorDO } from './workers/dispatcher/src/dynamic/supervisor-do';
export { TenantDoRouter };
class Capability extends RpcTarget { ping() { return 'capability-ok'; } }
export class Tenant extends WorkerEntrypoint {
  async isImportedObjectAbsent(appId, className, hexId) {
    return appId === 'imported--fixture' && className === 'Store' && hexId === 'b'.repeat(64);
  }
  async call(method) {
    if (method === 'reject') throw new Error('synthetic tenant rejection');
    if (method === 'sentinel') return { __brokerFailure: true, name: 'user-value', message: 'still-data' };
    if (method === 'capability') return new Capability();
    if (method === 'boxed') return { capability: new Capability() };
    if (method === 'stream') {
      const { readable, writable } = new TransformStream();
      this.ctx.waitUntil((async () => {
        const writer = writable.getWriter();
        await writer.write(new TextEncoder().encode('stream-ok'));
        await writer.close();
      })());
      return readable;
    }
    return { value: 'read-ok' };
  }
}
export class Supervisor extends TenantObjectSupervisorDO {
  constructor(ctx, env) {
    super(ctx, {
      ...env, USER_APP_LOADER: {}, MAIN_APP_BROKER: env.TENANT,
      DO_RPC_CAPABILITY_KEY: 'fixture-capability', MIGRATION_HMAC_SECRET: 'fixture-lookup',
      DISPATCHER: { get: () => ({ fetch: async request => {
        const url = new URL(request.url);
        if (url.pathname !== '/__migrate/resolve-id') throw new Error('Unexpected source request');
        const id = url.searchParams.get('objectId');
        return Response.json({ ok: true, hexId: (id === 'name:new' ? 'b' : 'a').repeat(64) });
      } }) },
    });
  }
  async rpcCall(identity, method, args, options) {
    if (options?.errorsAsValues && (method === 'failure-capability' || method === 'failure-stream')) {
      const resource = method === 'failure-capability' ? new Capability()
        : new ReadableStream({ start(controller) { controller.close(); } });
      return { ok: false, error: {
        __brokerFailure: true, name: 'Error', message: 'synthetic detached failure',
        fields: { code: 'SYNTHETIC_FAILURE', status: 503, resource },
      } };
    }
    return super.rpcCall(identity, method, args, options);
  }
  async resolveAppAndBundle(identity, run) {
    const accessInfo = JSON.parse(await this.env.APP_KV.get('script:' + identity.dispatchScriptName));
    return run({ accessInfo, bundleMeta: {}, quotaTier: 'free' });
  }
  async withMainFacet(identity, accessInfo, bundleMeta, quotaTier, quotaState, run) {
    return run({
      fetch: async () => new Response('facet:' + identity.objectId),
      __chiridionCallMethod: (method, args) => method === 'identity'
        ? { objectId: identity.objectId }
        : this.env.TENANT.call(method, args),
      __chiridionFlushMetrics: async () => ({ rowsRead: 0, rowsWritten: 0, dbSizeBytes: 0, trips: 0 }),
    });
  }
  async seed(key, value) { this.ctx.storage.kv.put(key, value); }
}
export default { fetch() { return new Response('fixture'); } };
`;

const callerSource = `
import { RpcTarget } from 'cloudflare:workers';
class InputCapability extends RpcTarget { ping() { return 'input-capability-ok'; } }
function dispose(resource) { try { resource?.[Symbol.dispose]?.(); } catch {} }
export default {
  async fetch(request, env) {
    const q = new URL(request.url).searchParams;
    const id = q.get('id');
    const method = q.get('method') || 'read';
    const key = env.APP + ':' + env.CLASS + ':' + id;
    const identity = { dispatchScriptName: env.APP, className: env.CLASS, objectId: id, supervisorKey: key };
    const stub = env.SUPERVISOR.get(env.SUPERVISOR.idFromName(key));
    let call, result;
    const argument = q.get('argument');
    const input = argument === 'capability' ? new InputCapability()
      : argument === 'stream' ? new Blob(['input-stream-ok']).stream() : undefined;
    const args = input ? [input] : [];
    try {
      if (q.get('surface') === 'seed') {
        const body = await request.json();
        await stub.seed(body.key, body.value);
        return Response.json({ ok: true });
      }
      call = q.get('surface') === 'fetch'
        ? stub.fetch(new Request('https://app.example/room', { headers: {
          'x-chiridion-app-id': env.APP, 'x-chiridion-do-class': env.CLASS,
          'x-chiridion-do-id': id, 'x-chiridion-supervisor-key': key,
        } }))
        : q.get('surface') === 'direct'
        ? stub.rpcCall(identity, method, args)
        : env.ROUTER.rpcObject(env.APP, env.CLASS, id, method, args);
      result = await call;
      let value = result;
      if (result instanceof Response) value = await result.text();
      else if (result instanceof ReadableStream) value = await new Response(result).text();
      else if (method === 'capability') value = await result.ping();
      else if (method === 'boxed') value = await result.capability.ping();
      return Response.json({ ok: true, value });
    } catch (error) {
      return Response.json({ ok: false, message: error.message, name: error.name,
        code: error.code, hasResource: Object.hasOwn(error, 'resource') }, { status: 500 });
    } finally {
      dispose(result?.capability); dispose(result); dispose(call); dispose(stub); dispose(input);
      if (input instanceof ReadableStream && !input.locked) void input.cancel().catch(() => {});
    }
  }
};
`;

class CapturedLog extends Log {
  readonly messages: string[] = [];
  constructor() { super(LogLevel.ERROR); }
  protected log(message: string): void { this.messages.push(message); }
}

let appSource: Promise<string> | undefined;
async function bundledApp(): Promise<string> {
  appSource ??= build({
    stdin: { contents: entrySource, resolveDir: root, sourcefile: 'routing-rpc-fixture.ts', loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['cloudflare:*', 'node:*'],
    plugins: [{ name: 'local-rpc-fixture', setup(builder) {
      builder.onResolve({ filter: /^virtual:db-query-runner-source$/ }, () => ({ path: 'runner', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export default ""', loader: 'js' }));
    } }],
  }).then((result) => result.outputFiles![0]!.text);
  return appSource;
}

async function fixture(alias?: string, testApp = app) {
  const log = new CapturedLog();
  const runtimeOutput: string[] = [];
  const mf = new Miniflare({
    log,
    handleRuntimeStdio(stdout: NodeJS.ReadableStream, stderr: NodeJS.ReadableStream) {
      stdout.on('data', (chunk: unknown) => runtimeOutput.push(String(chunk)));
      stderr.on('data', (chunk: unknown) => runtimeOutput.push(String(chunk)));
    },
    workers: [
      { name: 'caller', modules: true, script: callerSource, compatibilityDate: '2026-07-13',
        bindings: { APP: testApp, CLASS: className },
        serviceBindings: { ROUTER: { name: 'app', entrypoint: 'TenantDoRouter', props: { dispatchScriptName: testApp, orgId: 'org-1' } } },
        durableObjects: { SUPERVISOR: { className: 'Supervisor', scriptName: 'app', useSQLite: true } } },
      { name: 'app', modules: true, script: await bundledApp(), compatibilityDate: '2026-07-13', compatibilityFlags: ['nodejs_compat'],
        kvNamespaces: ['APP_KV'], r2Buckets: ['R2_BUCKET'],
        serviceBindings: { TENANT: { name: 'app', entrypoint: 'Tenant' } },
        durableObjects: { TENANT_DO_SUPERVISOR: { className: 'Supervisor', useSQLite: true } } },
    ],
  });
  instances.push(mf);
  const kv = await mf.getKVNamespace('APP_KV', 'app');
  await kv.put('script:' + testApp, JSON.stringify({ org_id: 'org-1', is_public: true, runtime_mode: 'dynamic' }));
  if (alias) await kv.put(dynamicDoAliasKey(testApp, className, hex), alias);
  const request = async (surface: string, id: string, method = 'read', argument = '') => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error('RPC exceeded 3-second deadline');
        controller.abort(error);
        reject(error);
      }, 3_000);
    });
    try {
      return await Promise.race([deadline, (async () => {
        const response = await mf.dispatchFetch('http://fixture/?' + new URLSearchParams({ surface, id, method, argument }), { signal: controller.signal });
        return { status: response.status, ...await response.json() as { ok: boolean; value?: unknown; message?: string } };
      })()]);
    } finally { clearTimeout(timer); }
  };
  const seed = (id: string, key: string, value: unknown) => mf.dispatchFetch('http://fixture/?' + new URLSearchParams({ surface: 'seed', id }), {
    method: 'POST', body: JSON.stringify({ key, value }), headers: { 'Content-Type': 'application/json' },
  });
  return { request, seed, log, runtimeOutput, mf };
}

afterEach(async () => { await Promise.all(instances.splice(0).map((mf) => mf.dispose())); });

describe('real Dynamic Worker RPC routing lifetime', () => {
  it('opens a proven unused name only on its own supervisor and refuses unmigrated source data', async () => {
    const f = await fixture(undefined, 'imported--fixture');
    const bucket = await f.mf.getR2Bucket('R2_BUCKET', 'app');
    await bucket.put('dynamic-bundles/imported--fixture/hex-routing.json', '{"version":1}');
    expect(await f.request('router', 'name:old')).toMatchObject({ status: 500, message: expect.stringContaining('no completed') });
    expect(await f.request('fetch', 'name:new')).toMatchObject({ status: 200, value: 'facet:name:new' });
    expect(await f.request('router', 'name:new', 'identity')).toMatchObject({ status: 200, value: { objectId: 'name:new' } });
    expect(f.runtimeOutput.join('')).not.toMatch(/code had hung/i);
  });

  it('delivers error envelopes containing capabilities and streams after upstream disposal', async () => {
    const f = await fixture();
    for (const method of ['failure-capability', 'failure-stream']) {
      const result = await f.request('router', 'name:failure-envelope', method);
      expect(result).toMatchObject({
        status: 500, ok: false, name: 'Error', message: expect.stringContaining('synthetic detached failure'),
        hasResource: false,
      });
    }
    const output = f.runtimeOutput.join('');
    expect(output).not.toContain('tenant_router_diagnostic');
    expect(output).not.toMatch(/code had hung/i);
  });

  it('keeps dynamic names working through router and direct supervisor RPC', async () => {
    const f = await fixture();
    for (const surface of ['direct', 'router']) {
      expect(await f.request(surface, 'name:dynamic-room')).toMatchObject({ status: 200, ok: true, value: { value: 'read-ok' } });
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('retains lookup compatibility for completed-import aliases', async () => {
    const f = await fixture('global-reset-20261123');
    for (const surface of ['direct', 'router']) {
      expect(await f.request(surface, 'global-reset-20261123')).toMatchObject({ status: 200, ok: true, value: { value: 'read-ok' } });
    }
    expect(await f.request('router', hex, 'identity')).toMatchObject({
      status: 200, ok: true, value: { objectId: 'global-reset-20261123' },
    });
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('settles rejected tenant calls without hanging or consuming the next request', async () => {
    const f = await fixture();
    for (const surface of ['direct', 'router']) {
      for (const argument of ['', 'capability', 'stream']) {
        const tenant = await f.request(surface, 'name:first', 'reject', argument);
        expect(tenant, JSON.stringify(tenant)).toMatchObject({ status: 500, ok: false });
        expect(tenant.message).toContain('synthetic tenant rejection');
        expect(await f.request(surface, 'name:first')).toMatchObject({ status: 200, ok: true });
      }
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('preserves callable RpcTargets and stream ownership across both RPC surfaces', async () => {
    const f = await fixture();
    for (const surface of ['direct', 'router']) {
      for (const [method, value] of [['capability', 'capability-ok'], ['boxed', 'capability-ok'], ['stream', 'stream-ok']]) {
        expect(await f.request(surface, 'name:room', method)).toMatchObject({ status: 200, ok: true, value });
      }
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('preserves tenant data that resembles a broker failure across both RPC surfaces', async () => {
    const f = await fixture();
    for (const surface of ['direct', 'router']) {
      expect(await f.request(surface, 'name:room', 'sentinel')).toEqual({
        status: 200,
        ok: true,
        value: { __brokerFailure: true, name: 'user-value', message: 'still-data' },
      });
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });
  it('serves persisted coordinator destinations through real HTTP and RPC boundaries', async () => {
    const f = await fixture();
    const name = 'name:retained-room';
    const winner = 'retained-room';
    await f.seed(name, '__chiridion_meta:legacy_route', { objectId: name, hexId: hex });
    await f.seed(hex, '__chiridion_meta:hex_route', { objectId: winner, claimedName: name });
    await f.seed(winner, '__chiridion_meta:legacy_route', { objectId: winner, hexId: hex });
    for (const surface of ['direct', 'router']) {
      expect(await f.request(surface, name, 'identity')).toMatchObject({ status: 200, ok: true, value: { objectId: winner } });
      expect(await f.request(surface, name, 'boxed')).toMatchObject({ status: 200, ok: true, value: 'capability-ok' });
      expect(await f.request(surface, name, 'stream')).toMatchObject({ status: 200, ok: true, value: 'stream-ok' });
    }
    expect(await f.request('fetch', name)).toMatchObject({ status: 200, ok: true, value: 'facet:' + winner });
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

});
