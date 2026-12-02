import { webcrypto } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateDynamicWorkerWrapperSource } from '../workers/dispatcher/src/dynamic/wrapper-generator';
import { SNAPSHOT_SCHEMA_SQL } from '../workers/dispatcher/src/dynamic/read-only-snapshot';
import type { DynamicWorkerBundleRecord } from '../workers/main/src/dynamic-worker-registry';

beforeAll(() => vi.stubGlobal('crypto', webcrypto));
afterAll(() => vi.unstubAllGlobals());

const capability = 'private-operator-capability';
const record: DynamicWorkerBundleRecord = {
  schemaVersion: 2, appId: 'fixture', scriptName: 'fixture', dispatchScriptName: 'fixture--org',
  orgId: 'org', orgSlug: 'org', workspaceId: 'ws', bundleSha: 'sha', createdAt: '',
  compatibilityDate: '2026-07-13', compatibilityFlags: [], mainModule: 'customer.mjs',
  modules: {}, bindings: [], doBindings: { STORE: 'Store' }, doClasses: ['Store'],
  hasAssets: false, hasCodemodeLoader: false,
};

function fixture(secret: string = capability) {
  const queries: string[] = [];
  const constructor = vi.fn();
  const cursorRead = vi.fn();
  let customerEnv: Record<string, unknown> | undefined;
  class Cursor {
    private index = 0;
    constructor(private columns: string[], private rows: unknown[][]) {}
    get columnNames() { return this.columns; }
    get rowsRead() { return this.index; }
    get rowsWritten() { return 0; }
    next() {
      cursorRead();
      if (this.index >= this.rows.length) return { done: true, value: undefined };
      const row = this.rows[this.index++]!;
      return { done: false, value: Object.fromEntries(this.columns.map((name, i) => [name, row[i]])) };
    }
    [Symbol.iterator]() { return this; }
  }
  class Sql {
    get databaseSize() { return 4096; }
    exec(query: string) {
      queries.push(query);
      if (query === 'SELECT 1') return new Cursor(['1'], [[1]]);
      if (query === 'SELECT ordinary') return new Cursor([], []);
      if (query === SNAPSHOT_SCHEMA_SQL) return new Cursor(['name', 'sql'], [['items', 'CREATE TABLE items(value TEXT)']]);
      if (query.includes('LIMIT 0')) return new Cursor(['value'], []);
      return new Cursor(['kind', 'table_name', 'value'], [
        ['schema', 'items', 'CREATE TABLE items(value TEXT)'], ['count', 'items', '2'],
        ['row', 'items', '["text","61"]'], ['row', 'items', '["text","62"]'],
      ]);
    }
  }
  const source = generateDynamicWorkerWrapperSource(record, { readOnlyCapability: secret })
    .replace('import { DurableObject } from "cloudflare:workers";', '')
    .replace('import(USER_MAIN_MODULE)', 'Promise.resolve(__customer)')
    .replace('export class Store ', 'class Store ')
    .replace('export default {', 'const handler = {');
  const Store = new Function('DurableObject', 'crypto', '__customer', source + '\nreturn Store;')(
    class {}, webcrypto, { Store: class {
      extra = 'customer-field';
      alarms = 0;
      constructor(_ctx: unknown, env: Record<string, unknown>) { constructor(); customerEnv = env; }
      read() { return true; }
      fetch() { return new Response(this.extra); }
      alarm() { this.alarms += 1; return this.alarms; }
    } },
  );
  const sql = new Sql();
  const store = new Store({ storage: { sql } }, {});
  return { store, sql, queries, constructor, cursorRead, Cursor, customerEnv: () => customerEnv };
}

describe('opt-in read-only wrapper', () => {
  it('keeps default and empty-capability generation identical and adds no default RPC', () => {
    const original = generateDynamicWorkerWrapperSource(record);
    expect(generateDynamicWorkerWrapperSource(record, { readOnlyCapability: '' })).toBe(original);
    expect(original).not.toContain('__chiridionReadOnlySnapshot');
    expect(original).not.toContain('readOnlyCursorObserver');
    expect(generateDynamicWorkerWrapperSource(record, { readOnlyCapability: capability })).toContain('__chiridionReadOnlySnapshot');
  });

  it('captures a native cursor with one unmetered startup SELECT and observes before constructing customer code', async () => {
    const f = fixture();
    expect(f.queries).toEqual(['SELECT 1']);
    expect(f.cursorRead).not.toHaveBeenCalled();
    await expect(f.store.__chiridionReadOnlySnapshot('wrong', 4096)).rejects.toThrow('SNAPSHOT_AUTH_REQUIRED');
    expect(f.queries).toEqual(['SELECT 1']);
    expect((await f.store.__chiridionReadOnlySnapshot(capability, 4096)).tables).toMatchObject([{ name: 'items', rowCount: 2 }]);
    expect(f.store.__chiridionFlushMetrics()).toMatchObject({ rowsRead: 0, rowsWritten: 0 });
    expect(f.constructor).not.toHaveBeenCalled();
    const ordinary = fixture('');
    expect(ordinary.store.__chiridionReadOnlySnapshot).toBeUndefined();
    expect(ordinary.queries).toEqual([]);
  });

  it('captures descriptors before the first ordinary cursor escapes and bypasses later poisoned methods and metering', async () => {
    const f = fixture();
    f.sql.exec('SELECT ordinary');
    expect(f.queries).toEqual(['SELECT 1', 'SELECT ordinary']);
    const next = Object.getOwnPropertyDescriptor(f.Cursor.prototype, 'next')!;
    const columnNames = Object.getOwnPropertyDescriptor(f.Cursor.prototype, 'columnNames')!;
    const malicious = vi.fn(() => { throw new Error('tenant cursor callback'); });
    try {
      Object.defineProperty(f.Cursor.prototype, 'next', { configurable: true, value: malicious });
      Object.defineProperty(f.Cursor.prototype, 'columnNames', { configurable: true, get: malicious });
      const snapshot = await f.store.__chiridionReadOnlySnapshot(capability, 4096);
      expect(snapshot.tables).toMatchObject([{ name: 'items', rowCount: 2 }]);
      expect(malicious).not.toHaveBeenCalled();
      expect(f.queries).toHaveLength(5);
      expect(f.queries.every((query) => query.startsWith('SELECT '))).toBe(true);
      expect(f.store.__chiridionFlushMetrics()).toMatchObject({ rowsRead: 0, rowsWritten: 0 });
      expect(f.constructor).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(f.Cursor.prototype, 'next', next);
      Object.defineProperty(f.Cursor.prototype, 'columnNames', columnNames);
    }
  });

  it('hides the capability from customer env and does not forward the wrapper RPC through ordinary customer methods', async () => {
    const f = fixture();
    expect(await f.store.__chiridionCallMethod('read', [])).toBe(true);
    expect(JSON.stringify(f.customerEnv())).not.toContain(capability);
    expect(f.store.constructor.toString()).not.toContain(capability);
    expect(Object.getPrototypeOf(f.store.constructor).toString()).not.toContain(capability);
    expect(f.store.__chiridionReadOnlySnapshot.toString()).not.toContain(capability);
    await expect(f.store.__chiridionCallMethod('__chiridionReadOnlySnapshot', [capability, 4096])).rejects.toThrow('Durable Object method not found');
    expect(f.queries).toEqual(['SELECT 1']);
  });

  it('locks the observer prototypes and prevents internal receiver shadows without freezing existing fields', async () => {
    const f = fixture();
    const parent = Object.getPrototypeOf(f.store.constructor).prototype;
    const malicious = vi.fn();
    for (const target of [parent, f.store.constructor.prototype]) {
      expect(() => Object.defineProperty(target, '__chiridionReadOnlySnapshot', { value: malicious })).toThrow();
    }
    expect(Object.getOwnPropertyDescriptor(parent, '__getUserInstance')?.writable).toBe(true);
    expect(Object.getOwnPropertyDescriptor(f.store, '__chiridionReadOnlySnapshot')).toBeUndefined();
    expect(Object.isExtensible(f.store)).toBe(false);
    expect(Object.isFrozen(f.store)).toBe(false);
    expect(() => Object.defineProperty(f.store, '__chiridionReadOnlySnapshot', { value: malicious })).toThrow();
    expect(() => Object.setPrototypeOf(f.store, { __chiridionReadOnlySnapshot: malicious })).toThrow();
    f.sql.exec('SELECT ordinary');
    expect((await f.store.__chiridionReadOnlySnapshot(capability, 4096)).tables[0].rowCount).toBe(2);
    expect(malicious).not.toHaveBeenCalled();
  });

  it('preserves ordinary fetch, RPC, alarm and metric behavior in the opted wrapper', async () => {
    const f = fixture();
    expect(await f.store.__chiridionCallMethod('read', [])).toBe(true);
    expect(await (await f.store.fetch(new Request('https://fixture.invalid'))).text()).toBe('customer-field');
    expect(await f.store.__chiridionRunAlarm()).toBe(1);
    expect(await f.store.__chiridionRunAlarm()).toBe(2);
    expect(f.constructor).toHaveBeenCalledOnce();
    f.store.__totalDeltaRead = 7;
    f.store.__totalDeltaWritten = 3;
    expect(f.store.__chiridionFlushMetrics()).toMatchObject({ rowsRead: 7, rowsWritten: 3 });
    expect(f.store.__chiridionFlushMetrics()).toMatchObject({ rowsRead: 0, rowsWritten: 0 });
  });
});
