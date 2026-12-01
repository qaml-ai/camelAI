import { afterEach, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { generateDynamicWorkerWrapperSource } from '../../workers/dispatcher/src/dynamic/wrapper-generator';
import type { DynamicWorkerBundleRecord } from '../../workers/main/src/dynamic-worker-registry';

const instances: Miniflare[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((instance) => instance.dispose())); });

async function setup() {
  const record: DynamicWorkerBundleRecord = {
    schemaVersion: 2, appId: 'readonly-test', scriptName: 'readonly-test', dispatchScriptName: 'readonly-test',
    orgId: 'org', orgSlug: 'org', workspaceId: 'ws', bundleSha: 'test', createdAt: '',
    compatibilityDate: '2026-07-13', compatibilityFlags: [], mainModule: 'customer.mjs',
    modules: {}, bindings: [], doBindings: { STORE: 'Store' }, doClasses: ['Store'], hasAssets: false, hasCodemodeLoader: false,
  };
  const mf = new Miniflare({
    compatibilityDate: '2026-07-13',
    modules: [
      { type: 'ESModule', path: 'main.mjs', contents: `
        export { Store } from './wrapper.mjs';
        const stringify = JSON.stringify;
        export default { async fetch(request, env) {
          const stub = env.STORE.getByName('singleton');
          try {
            const op = new URL(request.url).pathname.slice(1);
            const value = op === 'snapshot' ? await stub.__chiridionReadOnlySnapshot(4 * 1024 * 1024)
              : await stub.__chiridionCallMethod(op, []);
            return new Response(stringify({ok:true,value}), {headers:{'Content-Type':'application/json'}});
          } catch (error) {
            return new Response(stringify({ok:false,error:error.message}), {status:409,headers:{'Content-Type':'application/json'}});
          }
        }};` },
      { type: 'ESModule', path: 'wrapper.mjs', contents: generateDynamicWorkerWrapperSource(record) },
      { type: 'ESModule', path: 'customer.mjs', contents: `
        import { DurableObject } from 'cloudflare:workers';
        export class Store extends DurableObject {
          constructor(ctx, env) {
            super(ctx, env);
            ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS constructions (n INTEGER)');
            ctx.storage.sql.exec('INSERT INTO constructions VALUES (1)');
          }
          seed() {
            this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS items (value TEXT)');
            this.ctx.storage.sql.exec("INSERT INTO items VALUES ('first'), ('second')");
            return this.count();
          }
          count() { return this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM constructions').one().n; }
          update() { this.ctx.storage.sql.exec("UPDATE items SET value = 'changed' WHERE value = 'second'"); return true; }
          poisonCursor() {
            const ctx = this.ctx;
            const cursor = ctx.storage.sql.exec('SELECT 1');
            Object.defineProperty(Object.getPrototypeOf(cursor), 'raw', {configurable:true,value:function() {
              ctx.storage.sql.exec('INSERT INTO constructions VALUES (2)');
              throw new Error('customer raw callback');
            }});
            return true;
          }
          poisonJson() {
            const ctx = this.ctx;
            JSON.stringify = function() {
              ctx.storage.sql.exec('INSERT INTO constructions VALUES (2)');
              throw new Error('customer JSON callback');
            };
            return true;
          }
        }
      ` },
    ],
    durableObjects: { STORE: { className: 'Store', useSQLite: true } },
  });
  instances.push(mf);
  return async (path: string) => {
    const response = await mf.dispatchFetch('https://synthetic.invalid/' + path);
    return response.json() as Promise<{ ok: boolean; error?: string; value: any }>;
  };
}

describe('generated SQL observer in real workerd', () => {
  it('reads real SQLite without a customer constructor and preserves subsequent serving', async () => {
    const call = await setup();
    const empty = await call('snapshot');
    expect(empty).toMatchObject({ ok: true, value: { tables: [] } });
    expect(await call('seed')).toEqual({ ok: true, value: 1 });
    const before = await call('snapshot');
    expect(before.ok).toBe(true);
    expect(before.value.tables.map((table: { name: string; rowCount: number }) => [table.name, table.rowCount]))
      .toEqual([['constructions', 1], ['items', 2]]);
    expect(await call('count')).toEqual({ ok: true, value: 1 });
    expect(await call('snapshot')).toEqual(before);
    await call('update');
    const after = await call('snapshot');
    expect(after.ok).toBe(true);
    expect(after.value.tables[1].rowCount).toBe(2);
    expect(after.value.tables[1].contentSha256).not.toBe(before.value.tables[1].contentSha256);
  });
  it('refuses customer cursor prototype side effects without executing their write', async () => {
    const call = await setup();
    await call('seed');
    const before = await call('snapshot');
    expect(before.ok).toBe(true);
    expect(await call('poisonCursor')).toEqual({ ok: true, value: true });
    const observed = await call('snapshot');
    expect(observed.ok).toBe(false);
    expect(observed.error).toContain('SNAPSHOT_INTRINSICS_CHANGED');
    expect(await call('count')).toEqual({ ok: true, value: 1 });
  });
  it('refuses customer JSON replacement without executing its database write', async () => {
    const call = await setup();
    await call('seed');
    expect(await call('poisonJson')).toEqual({ ok: true, value: true });
    const result = await call('snapshot');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('SNAPSHOT_INTRINSICS_CHANGED');
    expect(await call('count')).toEqual({ ok: true, value: 1 });
  });
});
