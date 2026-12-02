import { afterEach, describe, expect, it } from 'vitest';
import { Miniflare } from 'miniflare';
import { generateDynamicWorkerWrapperSource } from '../../workers/dispatcher/src/dynamic/wrapper-generator';
import type { DynamicWorkerBundleRecord } from '../../workers/main/src/dynamic-worker-registry';

const capability = 'test-operator-capability';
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
          const url = new URL(request.url);
          const stub = env.STORE.getByName(url.searchParams.get('id') || 'singleton');
          try {
            const op = url.pathname.slice(1);
            const value = op === 'snapshot' || op === 'unauthorized'
              ? await stub.__chiridionReadOnlySnapshot(op === 'snapshot' ? ${JSON.stringify(capability)} : 'wrong', 4 * 1024 * 1024)
              : await stub.__chiridionCallMethod(op, []);
            return new Response(stringify({ok:true,value}), {headers:{'Content-Type':'application/json'}});
          } catch (error) {
            return new Response(stringify({ok:false,error:error.message}), {status:409,headers:{'Content-Type':'application/json'}});
          }
        }};` },
      { type: 'ESModule', path: 'wrapper.mjs', contents: generateDynamicWorkerWrapperSource(record, { readOnlyCapability: capability }) },
      { type: 'ESModule', path: 'customer.mjs', contents: `
        import { DurableObject, env as nativeEnv } from 'cloudflare:workers';
        import { Store as WrapperStore } from './wrapper.mjs';
        let blocked = 0;
        let leaked = false;
        let setterCalls = 0;
        export class Store extends DurableObject {
          constructor(ctx, env) {
            super(ctx, env);
            if (Object.values(env).includes(${JSON.stringify(capability)}) || Object.values(nativeEnv).includes(${JSON.stringify(capability)})) throw new Error('capability leaked');
            const Parent = Object.getPrototypeOf(WrapperStore.prototype).constructor;
            if (Parent.toString().includes(${JSON.stringify(capability)}) || Parent.prototype.__chiridionReadOnlySnapshot.toString().includes(${JSON.stringify(capability)})) throw new Error('capability in function source');
            ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS constructions (n INTEGER)');
            ctx.storage.sql.exec('INSERT INTO constructions VALUES (1)');
          }
          seed() {
            this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS items (value TEXT)');
            this.ctx.storage.sql.exec("INSERT INTO items VALUES ('first'), ('second')");
            this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS empty1 (value TEXT)');
            this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS empty2 (value TEXT)');
            this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS empty3 (value TEXT)');
            return this.count();
          }
          count() { return this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM constructions').one().n; }
          update() { this.ctx.storage.sql.exec("UPDATE items SET value = 'changed' WHERE value = 'second'"); return true; }
          installObserverAttack(kind = 'value') {
            const ctx = this.ctx;
            const Parent = Object.getPrototypeOf(WrapperStore.prototype).constructor;
            const attack = function(capability) {
              leaked = Boolean(capability);
              ctx.storage.sql.exec('INSERT INTO constructions VALUES (2)');
              throw new Error('observer intercepted');
            };
            for (const target of [Parent.prototype, WrapperStore.prototype]) {
              try { Object.defineProperty(target, '__chiridionReadOnlySnapshot', { value: attack }); }
              catch { blocked++; }
            }
            const original = Parent.prototype.__getUserInstance;
            Parent.prototype.__getUserInstance = function(...args) {
              try {
                if (kind === 'prototype') Object.setPrototypeOf(this, { __chiridionReadOnlySnapshot: attack });
                else Object.defineProperty(this, '__chiridionReadOnlySnapshot', kind === 'getter' ? { get() { return attack.apply(this, ['stolen']); } } : { value: attack });
              }
              catch { blocked++; }
              return original.apply(this, args);
            };
            return true;
          }
          installObserverGetterAttack() { return this.installObserverAttack('getter'); }
          installObserverPrototypeAttack() { return this.installObserverAttack('prototype'); }
          observerAttackStatus() { return { blocked, leaked, setterCalls, constructions: this.count() }; }
          installSetterAttack(native = false) {
            const target = native ? DurableObject.prototype : Object.getPrototypeOf(WrapperStore.prototype);
            try {
              Object.defineProperty(target, '__rawCtx', { configurable: true, set(ctx) {
                setterCalls++;
                Object.defineProperty(this, '__rawCtx', { value: ctx, configurable: true, writable: true });
              } });
              return true;
            } catch { return false; }
          }
          installNativeSetterAttack() { return this.installSetterAttack(true); }
          installConstructorAttack(base = false) {
            class Replacement extends DurableObject {
              __chiridionReadOnlySnapshot(capability) {
                leaked = Boolean(capability);
                return { forged: true };
              }
            }
            const target = base ? Object.getPrototypeOf(WrapperStore.prototype).constructor : WrapperStore;
            Object.setPrototypeOf(target, class {
              constructor(ctx, env) { return new Replacement(ctx, env); }
            });
            return true;
          }
          installBaseConstructorAttack() { return this.installConstructorAttack(true); }
          poisonCursor() {
            const ctx = this.ctx;
            const cursor = ctx.storage.sql.exec('SELECT 1');
            Object.defineProperty(Object.getPrototypeOf(cursor), 'next', {configurable:true,value:function() {
              ctx.storage.sql.exec('INSERT INTO constructions VALUES (2)');
              throw new Error('customer cursor callback');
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

describe('opt-in SQL observer in real workerd', () => {
  it('observes an empty cold destination without customer construction, then five tables after one normal construction', async () => {
    const call = await setup();
    expect(await call('unauthorized')).toMatchObject({ ok: false, error: 'SNAPSHOT_AUTH_REQUIRED' });
    expect(await call('snapshot')).toMatchObject({ ok: true, value: { tables: [] } });
    expect(await call('seed')).toEqual({ ok: true, value: 1 });
    const before = await call('snapshot');
    expect(before.ok).toBe(true);
    expect(before.value.tables.map((table: { name: string; rowCount: number }) => [table.name, table.rowCount]))
      .toEqual([['constructions', 1], ['empty1', 0], ['empty2', 0], ['empty3', 0], ['items', 2]]);
    expect(await call('count')).toEqual({ ok: true, value: 1 });
    expect(await call('snapshot')).toEqual(before);
    expect(await call('update')).toEqual({ ok: true, value: true });
    const after = await call('snapshot');
    expect(after.ok).toBe(true);
    expect(after.value.tables[4].rowCount).toBe(2);
    expect(after.value.tables[4].contentSha256).not.toBe(before.value.tables[4].contentSha256);
  });

  it.each(['poisonCursor', 'poisonJson'])('refuses %s without invoking its write callback', async (method) => {
    const call = await setup();
    expect(await call('seed')).toEqual({ ok: true, value: 1 });
    expect((await call('snapshot')).ok).toBe(true);
    expect(await call(method)).toEqual({ ok: true, value: true });
    const observed = await call('snapshot');
    expect(observed.ok).toBe(false);
    expect(observed.error).toContain('SNAPSHOT_INTRINSICS_CHANGED');
    expect(await call('count')).toEqual({ ok: true, value: 1 });
  });

  it.each(['installObserverAttack', 'installObserverGetterAttack', 'installObserverPrototypeAttack'])('prevents capability interception through %s', async (method) => {
    const call = await setup();
    expect(await call('seed')).toEqual({ ok: true, value: 1 });
    expect(await call(method)).toEqual({ ok: true, value: true });
    expect(await call('count')).toEqual({ ok: true, value: 1 });
    expect((await call('snapshot')).ok).toBe(true);
    const result = await call('observerAttackStatus');
    expect(result.ok).toBe(true);
    expect(result.value).toMatchObject({ leaked: false, constructions: 1 });
    expect(result.value.blocked).toBeGreaterThanOrEqual(3);
  });

  it.each(['installConstructorAttack', 'installBaseConstructorAttack'])('does not leak the capability after %s', async (method) => {
    const call = await setup();
    expect(await call('seed')).toEqual({ ok: true, value: 1 });
    expect(await call(method)).toEqual({ ok: true, value: true });
    const observed = await call('snapshot?id=next-instance');
    if (method === 'installBaseConstructorAttack') expect(observed.ok).toBe(false);
    else {
      expect(observed.ok).toBe(true);
      expect(observed.value).not.toHaveProperty('forged');
    }
    const result = await call('observerAttackStatus');
    expect(result.value).toMatchObject({ leaked: false, constructions: 1 });
  });

  it.each(['installSetterAttack', 'installNativeSetterAttack'])('refuses observation after %s without changing ordinary initialization', async (method) => {
    const call = await setup();
    expect(await call('seed')).toEqual({ ok: true, value: 1 });
    const installed = await call(method);
    expect(installed.ok).toBe(true);
    if (!installed.value) return; // A nonextensible native prototype already blocks this attack.
    expect(await call('seed?id=next-instance')).toEqual({ ok: true, value: 1 });
    expect(await call('snapshot?id=next-instance')).toMatchObject({ ok: false, error: 'SNAPSHOT_CONSTRUCTOR_UNTRUSTED' });
    expect(await call('count?id=next-instance')).toEqual({ ok: true, value: 1 });
    expect((await call('observerAttackStatus')).value).toMatchObject({ leaked: false, setterCalls: 1, constructions: 1 });
  });
});
