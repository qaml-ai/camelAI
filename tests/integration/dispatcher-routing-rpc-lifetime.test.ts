import { afterEach, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { Log, LogLevel, Miniflare } from 'miniflare';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { dynamicDoAliasKey, dynamicDoHexRoutingKey } from '../../workers/main/src/dynamic-worker-registry';
import { MIGRATION_PENDING_MESSAGE, MIGRATION_RETRY_AFTER_SECONDS } from '../../workers/dispatcher/src/dynamic/migration-protocol';
import { WFP_EXPORT_SHIM_VERSION } from '../../workers/dispatcher/src/dynamic/export-shim';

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
    super(ctx, { ...env, DISPATCHER: { get() { return env.SHIM; } }, USER_APP_LOADER: {} });
  }
  async rpcCall(identity, method, args, options) {
    if (options?.errorsAsValues && (method === 'failure-capability' || method === 'failure-stream')) {
      const resource = method === 'failure-capability' ? new Capability()
        : new ReadableStream({ start(controller) { controller.close(); } });
      return { ok: false, error: {
        __brokerFailure: true, name: 'Error', message: 'synthetic detached failure',
        fields: { code: 'MIGRATION_PENDING', status: 503, resource },
      } };
    }
    return super.rpcCall(identity, method, args, options);
  }
  async resolveAppAndBundle(identity, run) {
    const accessInfo = JSON.parse(await this.env.APP_KV.get('script:' + identity.dispatchScriptName));
    return run({ accessInfo, registryRuntimeMode: accessInfo.runtime_mode, bundleMeta: {}, quotaTier: 'free' });
  }
  async withMainFacet(identity, accessInfo, bundleMeta, quotaTier, quotaState, run) {
    return run({
      __chiridionCallMethod: (method, args) => this.env.TENANT.call(method, args),
      __chiridionFlushMetrics: async () => ({ rowsRead: 0, rowsWritten: 0, dbSizeBytes: 0, trips: 0 }),
    });
  }
  async seed(key, value) { this.ctx.storage.kv.put(key, value); }
}
export default { fetch() { return new Response('fixture'); } };
`;

const shimSource = `
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/__migrate/resolve-id') {
      return env.REFRESHED ? Response.json({ ok: true, hexId: env.HEX }) : new Response('Unknown migration path', { status: 404 });
    }
    if (path === '/__migrate/verify-counts') return Response.json({ ok: true, hexId: env.HEX, tableCounts: {}, kvCount: 0, alarmMs: null, frozen: true });
    if (path === '/__migrate/freeze') {
      if (env.FREEZE_FAILURE) return Response.json({
        ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED', errorName: 'TypeError',
        reason: 'The source freeze marker could not be stored.',
        phase: 'storage', retryable: true, shimVersion: env.SHIM_VERSION,
      }, { status: 503, headers: {
        'x-chiridion-shim-version': String(env.SHIM_VERSION),
        'x-chiridion-shim-error-code': 'WFP_FREEZE_STORAGE_FAILED',
        'x-chiridion-shim-phase': 'storage',
        'x-chiridion-shim-error-name': 'TypeError',
      } });
      return Response.json({ ok: true, hexId: env.HEX, databaseSize: 0, alarmMs: null, kvCount: 0, tables: [], schema: [], sqliteSequence: [] });
    }
    return new Response('Unexpected shim request', { status: 500 });
  }
};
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
    const identity = { dispatchScriptName: env.APP, className: env.CLASS, objectId: id, supervisorKey: key, runtimeMode: env.MODE };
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
      call = q.get('surface') === 'route' ? stub.readLegacyRoute()
        : q.get('surface') === 'metadata' ? stub.readLegacyConflictMetadata(identity)
        : q.get('surface') === 'import' ? stub.migrateFromWfpShim(identity, { pendingByHex: true })
        : q.get('surface') === 'import-envelope' ? stub.migrateFromWfpShimResult(identity, { pendingByHex: true })
        : q.get('surface') === 'direct'
        ? stub.rpcCall(identity, method, args)
        : env.ROUTER.rpcObject(env.APP, env.CLASS, id, method, args);
      result = await call;
      let value = result;
      if (result instanceof ReadableStream) value = await new Response(result).text();
      else if (method === 'capability') value = await result.ping();
      else if (method === 'boxed') value = await result.capability.ping();
      return Response.json({ ok: true, value });
    } catch (error) {
      // Match the real edge-dispatch adapter's exact-message migration handling.
      if (q.get('surface') === 'http' && error instanceof Error && error.message === ${JSON.stringify(MIGRATION_PENDING_MESSAGE)}) {
        return new Response(error.message, { status: 503, headers: { 'Retry-After': '${MIGRATION_RETRY_AFTER_SECONDS}' } });
      }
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
      // Optional frozen baseline used to prove the regression before a fix.
      if (process.env.HEX_ROUTING_BASELINE === '1') {
        builder.onLoad({ filter: /(?:entrypoints|supervisor-do|hex-routing|rpc-result)\.ts$/ }, (args) => ({
          contents: execFileSync('git', ['show', 'c42a174d4:' + path.relative(root, args.path)], { cwd: root, encoding: 'utf8' }),
          loader: 'ts', resolveDir: path.dirname(args.path),
        }));
      }
      builder.onResolve({ filter: /^virtual:db-query-runner-source$/ }, () => ({ path: 'runner', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export default ""', loader: 'js' }));
    } }],
  }).then((result) => result.outputFiles![0]!.text);
  return appSource;
}

async function fixture(refreshed: boolean, marker: boolean, alias?: string, testApp = app, freezeFailure = false) {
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
        bindings: { APP: testApp, CLASS: className, MODE: 'dynamic_migrating' },
        serviceBindings: { ROUTER: { name: 'app', entrypoint: 'TenantDoRouter', props: { dispatchScriptName: testApp, orgId: 'org-1', runtimeMode: 'dynamic_migrating' } } },
        durableObjects: { SUPERVISOR: { className: 'Supervisor', scriptName: 'app', useSQLite: true } } },
      { name: 'app', modules: true, script: await bundledApp(), compatibilityDate: '2026-07-13', compatibilityFlags: ['nodejs_compat'],
        bindings: { MIGRATION_HMAC_SECRET: 'synthetic-secret' }, kvNamespaces: ['APP_KV'], r2Buckets: ['R2_BUCKET'],
        serviceBindings: { SHIM: 'shim', TENANT: { name: 'app', entrypoint: 'Tenant' } },
        durableObjects: { TENANT_DO_SUPERVISOR: { className: 'Supervisor', useSQLite: true } } },
      { name: 'shim', modules: true, script: shimSource, compatibilityDate: '2026-07-13', bindings: {
        REFRESHED: refreshed, HEX: hex, FREEZE_FAILURE: freezeFailure, SHIM_VERSION: WFP_EXPORT_SHIM_VERSION,
      } },
    ],
  });
  instances.push(mf);
  const kv = await mf.getKVNamespace('APP_KV', 'app');
  await kv.put('script:' + testApp, JSON.stringify({ org_id: 'org-1', is_public: true, runtime_mode: 'dynamic_migrating' }));
  if (alias) await kv.put(dynamicDoAliasKey(testApp, className, hex), alias);
  if (marker) {
    const r2 = await mf.getR2Bucket('R2_BUCKET', 'app');
    await r2.put(dynamicDoHexRoutingKey(testApp), JSON.stringify({ version: 1 }));
  }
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
        if (surface === 'http') return { status: response.status, retryAfter: response.headers.get('Retry-After'), message: await response.text() };
        return { status: response.status, ...await response.json() as { ok: boolean; value?: unknown; message?: string } };
      })()]);
    } finally { clearTimeout(timer); }
  };
  const seed = (id: string, key: string, value: unknown) => mf.dispatchFetch('http://fixture/?' + new URLSearchParams({ surface: 'seed', id }), {
    method: 'POST', body: JSON.stringify({ key, value }), headers: { 'Content-Type': 'application/json' },
  });
  return { request, seed, log, runtimeOutput };
}

afterEach(async () => { await Promise.all(instances.splice(0).map((mf) => mf.dispose())); });

describe('real RPC migration routing lifetime', () => {
  it('returns typed source failures as data over real DO RPC without losing source metadata', async () => {
    const f = await fixture(true, true, undefined, app, true);
    expect(await f.request('import-envelope', hex)).toMatchObject({
      status: 200, ok: true, value: {
        ok: false, errorCode: 'WFP_FREEZE_STORAGE_FAILED', errorName: 'TypeError',
        phase: 'storage', retryable: true, sourceHttpStatus: 503,
      },
    });
    expect(f.runtimeOutput.join('')).not.toMatch(/code had hung/i);
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('elects a retained alias through a reentrant RPC claim without hanging the waiting name', async () => {
    const bareName = 'global-reset-20261123';
    const namedId = 'name:' + bareName;
    const f = await fixture(true, true, bareName, 'telegram-loop-bot--hypcaq');
    for (const [id, lastTenantWriteAt] of [[hex, 10], [namedId, 20], [bareName, 30]] as const) {
      expect((await f.seed(id, '__chiridion_meta:migration', { status: 'migrated', legacyHexId: hex })).status).toBe(200);
      expect((await f.seed(id, '__chiridion_meta:tenant_served', true)).status).toBe(200);
      expect((await f.seed(id, '__chiridion_meta:tenant_activity', { lastTenantWriteAt })).status).toBe(200);
    }

    // The named supervisor is waiting on hex.claimLegacyName while the hex
    // coordinator calls back into that same supervisor to read/fence metadata.
    expect(await f.request('router', namedId)).toMatchObject({ status: 200, ok: true, value: { value: 'read-ok' } });
    expect(await f.request('route', hex)).toMatchObject({
      status: 200, ok: true, value: {
        objectId: bareName,
        conflict: { winnerId: bareName, reason: 'latest_observed_write', retainedIds: expect.arrayContaining([hex, namedId]) },
      },
    });
    for (const [id, lastTenantWriteAt] of [[hex, 10], [namedId, 20], [bareName, 30]] as const) {
      expect(await f.request('metadata', id)).toMatchObject({
        status: 200, ok: true, value: { objectId: id, migrationStatus: 'migrated', lastTenantWriteAt },
      });
      expect(await f.request('router', id)).toMatchObject({ status: 200, ok: true, value: { value: 'read-ok' } });
    }
    expect(f.runtimeOutput.join('')).not.toMatch(/code had hung/i);
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('restores 503 Retry-After when an unrefreshed shim prevents the RPC migration gate', async () => {
    const f = await fixture(false, true, undefined, 'spinback--j7ao5f');
    expect(await f.request('http', 'name:waiting-for-migration')).toMatchObject({
      status: 503,
      retryAfter: String(MIGRATION_RETRY_AFTER_SECONDS),
      message: MIGRATION_PENDING_MESSAGE,
    });
    expect(f.runtimeOutput.join('')).not.toContain('code had hung');
  });

  it('delivers error envelopes containing capabilities and streams after upstream disposal', async () => {
    const f = await fixture(false, false, undefined, 'spinback--j7ao5f');
    for (const method of ['failure-capability', 'failure-stream']) {
      const result = await f.request('router', 'name:failure-envelope', method);
      expect(result).toMatchObject({
        status: 500, ok: false, name: 'Error', message: expect.stringContaining('synthetic detached failure'),
        hasResource: false,
      });
    }
    await vi.waitFor(() => expect(f.runtimeOutput.join('')).toContain('envelope.unwrap.error'));
    expect(f.runtimeOutput.join('')).toContain('dispose.reply.after');
    expect(f.runtimeOutput.join('')).toContain('dispose.call.after');
    expect(f.runtimeOutput.join('')).not.toContain('code had hung');
  });

  it.each(['spinback--j7ao5f', 'telegram-loop-bot--hypcaq'])('keeps diagnostics active without changing RPC values for %s', async (testApp) => {
    const f = await fixture(false, false, undefined, testApp);
    expect(await f.request('router', 'name:private-instance', 'boxed')).toMatchObject({ status: 200, ok: true, value: 'capability-ok' });
    expect(await f.request('router', 'name:private-instance', 'stream')).toMatchObject({ status: 200, ok: true, value: 'stream-ok' });
    await vi.waitFor(() => expect(f.runtimeOutput.join('')).toContain('rpc.finally.after'));
    const output = f.runtimeOutput.join('');
    for (const phase of ['alias.lookup.before', 'rpc.enter', 'routing.decision', 'lazy.before', 'facet.call.after', 'envelope.unwrap.after', 'rpc.capability', 'stream.return']) {
      expect(output).toContain(phase);
    }
    expect(output).not.toContain('code had hung');
  });

  it.each([false, true])('keeps dynamic names working with refreshed=%s through router and direct supervisor RPC', async (refreshed) => {
    const f = await fixture(refreshed, false);
    for (const surface of ['direct', 'router']) {
      expect(await f.request(surface, 'name:dynamic-room')).toMatchObject({ status: 200, ok: true, value: { value: 'read-ok' } });
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it.each([false, true])('retains a legacy bare-name alias with refreshed=%s', async (refreshed) => {
    const f = await fixture(refreshed, false, 'global-reset-20261123');
    await f.seed('global-reset-20261123', '__chiridion_meta:migration', { status: 'migrated', legacyHexId: hex });
    const imported = await f.request('import', hex);
    expect(imported, JSON.stringify(imported)).toMatchObject({ status: 200, ok: true, value: { status: 'already_migrated', hexId: hex } });
    for (const surface of ['direct', 'router']) {
      expect(await f.request(surface, 'global-reset-20261123')).toMatchObject({ status: 200, ok: true, value: { value: 'read-ok' } });
    }
    expect(await f.request('router', hex)).toMatchObject({ status: 200, ok: true });
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('settles rejected routing and tenant calls without hanging the router', async () => {
    const f = await fixture(true, true);
    expect(await f.request('router', 'name:first')).toMatchObject({ status: 200 });
    for (const surface of ['direct', 'router']) {
      for (const argument of ['', 'capability', 'stream']) {
        const conflict = await f.request(surface, 'name:conflicting', 'read', argument);
        expect(conflict, JSON.stringify(conflict)).toMatchObject({ status: 500, ok: false });
        expect(conflict.message).toMatch(/another name|migration/i);
        const tenant = await f.request(surface, 'name:first', 'reject', argument);
        expect(tenant, JSON.stringify(tenant)).toMatchObject({ status: 500, ok: false });
        expect(tenant.message).toContain('synthetic tenant rejection');
      }
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('fails a marked app with an unrefreshed shim promptly through both RPC surfaces', async () => {
    const f = await fixture(false, true);
    for (const surface of ['direct', 'router']) {
      for (const argument of ['', 'capability', 'stream']) {
        const result = await f.request(surface, 'name:missing-resolver', 'read', argument);
        expect(result, JSON.stringify(result)).toMatchObject({ status: 500, ok: false });
        expect(result.message).toMatch(/migration|HTTP 404/i);
      }
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('preserves callable RpcTargets and stream ownership across both RPC surfaces', async () => {
    const f = await fixture(true, true);
    for (const surface of ['direct', 'router']) {
      for (const [method, value] of [['capability', 'capability-ok'], ['boxed', 'capability-ok'], ['stream', 'stream-ok']]) {
        expect(await f.request(surface, 'name:room', method)).toMatchObject({ status: 200, ok: true, value });
      }
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });

  it('preserves tenant data that resembles a broker failure across both RPC surfaces', async () => {
    const f = await fixture(true, true);
    for (const surface of ['direct', 'router']) {
      expect(await f.request(surface, 'name:room', 'sentinel')).toEqual({
        status: 200,
        ok: true,
        value: { __brokerFailure: true, name: 'user-value', message: 'still-data' },
      });
    }
    expect(f.log.messages.join('\n')).not.toMatch(/code had hung/i);
  });
});
