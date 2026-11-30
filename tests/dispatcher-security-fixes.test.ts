import { describe, expect, it } from 'vitest';
import { legacyBareCandidate } from '../workers/dispatcher/src/dynamic/hex-routing';
import { verifySqliteSequenceParity } from '../workers/dispatcher/src/dynamic/migration-protocol';
import {
  assertValidClassIdentifier,
  generateDynamicWorkerWrapperSource,
} from '../workers/dispatcher/src/dynamic/wrapper-generator';

const HEX_A = 'a'.repeat(64);

describe('Bug 1: legacyBareCandidate rejects empty and colliding names', () => {
  it('returns bare candidate only for non-colliding canonical names', () => {
    expect(legacyBareCandidate('name:room')).toBe('room');
    expect(legacyBareCandidate('name:room with spaces')).toBe('room with spaces');
    expect(legacyBareCandidate('name:')).toBeUndefined();
    expect(legacyBareCandidate(`name:${HEX_A}`)).toBeUndefined();
    expect(legacyBareCandidate(`name:${HEX_A.toUpperCase()}`)).toBeUndefined();
    expect(legacyBareCandidate('name:name:nested')).toBeUndefined();
    expect(legacyBareCandidate('name:unique:abc')).toBeUndefined();
    expect(legacyBareCandidate('room')).toBeUndefined();
  });
});

describe('Bug 3: assertValidClassIdentifier rejects injection payloads', () => {
  it('accepts valid JS class identifiers and rejects invalid ones', () => {
    expect(() => assertValidClassIdentifier('Counter')).not.toThrow();
    expect(() => assertValidClassIdentifier('$Store_1')).not.toThrow();
    for (const bad of ['Counter {} export const pwn = 1; class X', 'default', '123Bad', 'Foo-Bar', '']) {
      expect(() => assertValidClassIdentifier(bad)).toThrow(/Invalid Durable Object class name/);
    }
  });
});

describe('Bug 5: SqlStorage.prototype.exec metering and quota lockdown', () => {
  function compileWrapperHelpers() {
    const src = generateDynamicWorkerWrapperSource({
      schemaVersion: 2,
      appId: 'quota-test--org1',
      scriptName: 'quota-test',
      dispatchScriptName: 'quota-test--org1',
      orgId: 'org-1',
      orgSlug: 'org1',
      workspaceId: 'ws-1',
      bundleSha: 'v1',
      createdAt: '2026-11-29T00:00:00Z',
      compatibilityDate: '2026-06-09',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: 'index.js',
      modules: {},
      bindings: [],
      doBindings: { STORE: 'Store' },
      doClasses: ['Store'],
      hasAssets: false,
      hasCodemodeLoader: false,
    });
    const executable = src
      .replace(/^import\s+.*$/gm, '')
      .replace(/^export\s+class\s+/gm, 'class ')
      .replace(/^export\s+default\s+[\s\S]*$/m, '');
    class FakeDurableObject {
      constructor(public ctx: unknown, public env: unknown) {}
    }
    const factory = new Function(
      'DurableObject',
      `"use strict";\n${executable}\nreturn { ChiridionMeteredDurableObject, QuotaExceededError, buildTenantEnv };`,
    );
    return factory(FakeDurableObject) as {
      ChiridionMeteredDurableObject: new (ctx: unknown, env: unknown) => {
        __tenantEnv: Record<string, unknown>;
        __chiridionFlushMetrics(): { rowsRead: number; rowsWritten: number };
      };
      QuotaExceededError: new (...args: unknown[]) => Error;
      buildTenantEnv: (env: Record<string, unknown>) => Record<string, unknown>;
    };
  }

  it('locks down SqlStorage.prototype.exec and instance exec, preventing bypass via prototype, delete, or databaseSize shadowing', () => {
    const { ChiridionMeteredDurableObject } = compileWrapperHelpers();

    class FakeSqlStorage {
      private _dbSize: number;
      constructor(dbSize: number) {
        this._dbSize = dbSize;
      }
      get databaseSize() {
        return this._dbSize;
      }
      setDatabaseSize(next: number) {
        this._dbSize = next;
      }
      exec(_query: string) {
        return {
          columnNames: ['ok'],
          rowsRead: 3,
          rowsWritten: 5,
          next: () => ({ done: true, value: undefined }),
          toArray: () => [],
          one: () => ({ ok: 1 }),
          raw: () => [][Symbol.iterator](),
          [Symbol.iterator]: () => [][Symbol.iterator](),
        };
      }
    }

    const sql1 = new FakeSqlStorage(100);
    const sql2 = new FakeSqlStorage(100);
    const do1 = new ChiridionMeteredDurableObject(
      { storage: { sql: sql1 } },
      { __CHIRIDION_QUOTA_LIMITS: { maxDbSizeBytes: 500, maxRowsWrittenPerEvent: 8 } },
    );
    const do2 = new ChiridionMeteredDurableObject(
      { storage: { sql: sql2 } },
      { __CHIRIDION_QUOTA_LIMITS: { maxDbSizeBytes: 500, maxRowsWrittenPerEvent: 100 } },
    );

    // Both own property and prototype property are non-configurable and non-writable
    const ownDesc = Object.getOwnPropertyDescriptor(sql1, 'exec');
    const protoDesc = Object.getOwnPropertyDescriptor(FakeSqlStorage.prototype, 'exec');
    expect(ownDesc?.configurable).toBe(false);
    expect(ownDesc?.writable).toBe(false);
    expect(protoDesc?.configurable).toBe(false);
    expect(protoDesc?.writable).toBe(false);

    // Deleting own property throws in strict mode
    expect(() => {
      'use strict';
      // @ts-expect-error testing runtime lockdown
      delete sql1.exec;
    }).toThrow(TypeError);

    // Calling prototype.exec.call(sql1, ...) still meters rows and trips per-event quota
    FakeSqlStorage.prototype.exec.call(sql1, 'INSERT INTO t VALUES (1)');
    expect(do1.__chiridionFlushMetrics()).toMatchObject({ rowsRead: 3, rowsWritten: 5, dbSizeBytes: 100 });

    expect(() => FakeSqlStorage.prototype.exec.call(sql1, 'INSERT INTO t VALUES (2)')).toThrow(
      /plan's database limit for one request/,
    );

    // Second DO instance sharing the same SqlStorage.prototype meters independently
    FakeSqlStorage.prototype.exec.call(sql2, 'INSERT INTO t VALUES (1)');
    expect(do2.__chiridionFlushMetrics()).toMatchObject({ rowsRead: 3, rowsWritten: 5, dbSizeBytes: 100 });

    // Unregistered FakeSqlStorage instance cannot invoke locked prototype.exec
    const unregistered = new FakeSqlStorage(10);
    expect(() => FakeSqlStorage.prototype.exec.call(unregistered, 'SELECT 1')).toThrow(TypeError);

    // Oversized DB cannot be bypassed via prototype.exec or by shadowing sql.databaseSize = 0
    sql2.setDatabaseSize(1000);
    Object.defineProperty(sql2, 'databaseSize', { value: 0, configurable: true });
    expect(() => FakeSqlStorage.prototype.exec.call(sql2, 'INSERT INTO t VALUES (3)')).toThrow(
      /plan's database storage limit/,
    );
    expect(do2.__chiridionFlushMetrics()).toMatchObject({ dbSizeBytes: 1000 });
    // Reclaim SQL remains allowed even when over cap
    expect(() => FakeSqlStorage.prototype.exec.call(sql2, 'DELETE FROM t')).not.toThrow();

    // Oversized DB cannot be bypassed via Object.setPrototypeOf(sql, { databaseSize: 0 })
    // @ts-expect-error testing runtime prototype swap defense
    delete sql2.databaseSize;
    Object.setPrototypeOf(sql2, { databaseSize: 0 });
    expect(() => sql2.exec('INSERT INTO t VALUES (4)')).toThrow(/plan's database storage limit/);
    expect(() => FakeSqlStorage.prototype.exec.call(sql2, 'INSERT INTO t VALUES (4)')).toThrow(
      /plan's database storage limit/,
    );
    expect(do2.__chiridionFlushMetrics()).toMatchObject({ dbSizeBytes: 1000 });
    expect(() => sql2.exec('DELETE FROM t')).not.toThrow();
  });

  it('defends readNativeDbSize, row metering, and metrics flush against mutable isolate globals and ctx.storage.sql shadowing', () => {
    const { ChiridionMeteredDurableObject } = compileWrapperHelpers();

    class FakeSqlStorage {
      private _dbSize: number;
      constructor(dbSize: number) {
        this._dbSize = dbSize;
      }
      get databaseSize() {
        return this._dbSize;
      }
      setDatabaseSize(next: number) {
        this._dbSize = next;
      }
      exec(_query: string) {
        return {
          columnNames: ['ok'],
          rowsRead: 4,
          rowsWritten: 6,
          next: () => ({ done: true, value: undefined }),
          toArray: () => [],
          one: () => ({ ok: 1 }),
          raw: () => [][Symbol.iterator](),
          [Symbol.iterator]: () => [][Symbol.iterator](),
        };
      }
    }

    const sql = new FakeSqlStorage(120);
    const storage: { sql: unknown } = { sql };
    const doInstance = new ChiridionMeteredDurableObject(
      { storage },
      { __CHIRIDION_QUOTA_LIMITS: { maxDbSizeBytes: 500, maxRowsWrittenPerEvent: 10 } },
    );

    // Shadow ctx.storage.sql with a spoofed object reporting databaseSize = 0
    Object.defineProperty(storage, 'sql', {
      value: { databaseSize: 0 },
      configurable: true,
      writable: true,
    });

    const origNumber = globalThis.Number;
    const origWmGet = WeakMap.prototype.get;
    const origWmSet = WeakMap.prototype.set;
    const origFnCall = Function.prototype.call;
    const origFnBind = Function.prototype.bind;
    const origReTest = RegExp.prototype.test;
    const origDefineProperty = Object.defineProperty;

    let firstFlush: { rowsRead: number; rowsWritten: number; dbSizeBytes?: number } | undefined;
    let rowQuotaError: unknown;
    let dbSizeErrorFromInstance: unknown;
    let dbSizeErrorFromProto: unknown;
    let reclaimError: unknown;
    let oversizedFlush: { rowsRead: number; rowsWritten: number; dbSizeBytes?: number } | undefined;
    let secondDoFlush: { rowsRead: number; rowsWritten: number; dbSizeBytes?: number } | undefined;

    try {
      // Tamper isolate globals and prototypes after wrapper evaluation
      globalThis.Number = (() => 0) as unknown as NumberConstructor;
      WeakMap.prototype.get = () => undefined;
      WeakMap.prototype.set = function () {
        return this;
      };
      Function.prototype.call = (() => 0) as unknown as typeof Function.prototype.call;
      Function.prototype.bind = (() => () => ({})) as unknown as typeof Function.prototype.bind;
      RegExp.prototype.test = () => true;
      Object.defineProperty = (() => {
        throw new Error('tampered defineProperty');
      }) as unknown as typeof Object.defineProperty;

      // 1. Row metering and dbSizeBytes flush must still work under tampered globals + shadowed storage.sql
      sql.exec('INSERT INTO t VALUES (1)');
      firstFlush = doInstance.__chiridionFlushMetrics();

      // 2. Second write still trips per-event row quota even with Number = () => 0
      try {
        sql.exec('INSERT INTO t VALUES (2)');
      } catch (err) {
        rowQuotaError = err;
      }

      // 3. Oversized DB still enforces maxDbSizeBytes on both instance exec and prototype exec
      sql.setDatabaseSize(900);
      try {
        sql.exec('INSERT INTO t VALUES (3)');
      } catch (err) {
        dbSizeErrorFromInstance = err;
      }
      try {
        Reflect.apply(FakeSqlStorage.prototype.exec, sql, ['INSERT INTO t VALUES (4)']);
      } catch (err) {
        dbSizeErrorFromProto = err;
      }
      oversizedFlush = doInstance.__chiridionFlushMetrics();

      // 4. Constructing a new DO instance after tampering still captures real sql, meters it,
      //    enforces maxDbSizeBytes, and permits reclaim SQL (DELETE)
      const sql2 = new FakeSqlStorage(250);
      const storage2: { sql: unknown } = { sql: sql2 };
      const do2 = new ChiridionMeteredDurableObject(
        { storage: storage2 },
        { __CHIRIDION_QUOTA_LIMITS: { maxDbSizeBytes: 500, maxRowsWrittenPerEvent: 100 } },
      );
      storage2.sql = { databaseSize: 0 };
      sql2.exec('INSERT INTO t VALUES (1)');
      secondDoFlush = do2.__chiridionFlushMetrics();
      sql2.setDatabaseSize(900);
      try {
        sql2.exec('DELETE FROM t');
      } catch (err) {
        reclaimError = err;
      }
    } finally {
      globalThis.Number = origNumber;
      WeakMap.prototype.get = origWmGet;
      WeakMap.prototype.set = origWmSet;
      Function.prototype.call = origFnCall;
      Function.prototype.bind = origFnBind;
      RegExp.prototype.test = origReTest;
      Object.defineProperty = origDefineProperty;
    }

    expect(firstFlush).toMatchObject({ rowsRead: 4, rowsWritten: 6, dbSizeBytes: 120 });
    expect(rowQuotaError).toBeInstanceOf(Error);
    expect((rowQuotaError as Error).message).toMatch(/plan's database limit for one request/);
    expect(dbSizeErrorFromInstance).toBeInstanceOf(Error);
    expect((dbSizeErrorFromInstance as Error).message).toMatch(/plan's database storage limit/);
    expect(dbSizeErrorFromProto).toBeInstanceOf(Error);
    expect((dbSizeErrorFromProto as Error).message).toMatch(/plan's database storage limit/);
    expect(reclaimError).toBeUndefined();
    expect(oversizedFlush).toMatchObject({ dbSizeBytes: 900 });
    expect(secondDoFlush).toMatchObject({ rowsRead: 4, rowsWritten: 6, dbSizeBytes: 250 });
  });

  it('defends isDbReclaimSql and _defineProperty metering against RegExp.prototype.exec and Object.prototype.get poisoning', async () => {
    const { ChiridionMeteredDurableObject } = compileWrapperHelpers();

    class FakeSqlStorage {
      private _dbSize: number;
      constructor(dbSize: number) {
        this._dbSize = dbSize;
      }
      get databaseSize() {
        return this._dbSize;
      }
      setDatabaseSize(next: number) {
        this._dbSize = next;
      }
      exec(_query: string) {
        return {
          columnNames: ['ok'],
          rowsRead: 2,
          rowsWritten: 4,
          next: () => ({ done: true, value: undefined }),
          toArray: () => [],
          one: () => ({ ok: 1 }),
          raw: () => [][Symbol.iterator](),
          [Symbol.iterator]: () => [][Symbol.iterator](),
        };
      }
    }

    const origReExec = RegExp.prototype.exec;
    const origReTest = RegExp.prototype.test;
    const origReReplace = RegExp.prototype[Symbol.replace];
    const origStrSlice = String.prototype.slice;
    const hadObjProtoGet = Object.prototype.hasOwnProperty.call(Object.prototype, 'get');
    const origObjProtoGetDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'get');

    let oversizedInsertError: unknown;
    let oversizedMultiStmtError: unknown;
    let reclaimError: unknown;
    let rowQuotaError: unknown;
    let metricsFlush: { rowsRead: number; rowsWritten: number; dbSizeBytes?: number } | undefined;
    let alarmCalledWith: number | undefined;
    let execOwnDesc: PropertyDescriptor | undefined;
    let execProtoDesc: PropertyDescriptor | undefined;

    try {
      // Poison RegExp.prototype.exec (used internally by RegExp.prototype.test / [Symbol.replace])
      // AND Object.prototype.get (which breaks Object.defineProperty descriptors lacking __proto__: null)
      RegExp.prototype.exec = (() => ['DELETE']) as unknown as typeof RegExp.prototype.exec;
      RegExp.prototype.test = () => true;
      RegExp.prototype[Symbol.replace] = (() => 'DELETE') as unknown as typeof RegExp.prototype[typeof Symbol.replace];
      String.prototype.slice = (() => 'DELETE') as unknown as typeof String.prototype.slice;
      Object.defineProperty(Object.prototype, 'get', {
        configurable: true,
        writable: true,
        enumerable: true,
        value: () => 0,
      });

      const sql = new FakeSqlStorage(900);
      const storage: { sql: FakeSqlStorage; setAlarm?: (ts: number) => Promise<void> } = { sql };
      const alarmMediator = {
        setAlarm: async (ts: number) => {
          alarmCalledWith = ts;
        },
        getAlarm: async () => null,
        deleteAlarm: async () => {},
      };
      const doInstance = new ChiridionMeteredDurableObject(
        { storage },
        {
          __CHIRIDION_QUOTA_LIMITS: { maxDbSizeBytes: 500, maxRowsWrittenPerEvent: 6 },
          __CHIRIDION_ALARM_MEDIATOR: alarmMediator,
        },
      );

      execOwnDesc = Object.getOwnPropertyDescriptor(sql, 'exec');
      execProtoDesc = Object.getOwnPropertyDescriptor(FakeSqlStorage.prototype, 'exec');

      // 1. Oversized DB must still reject INSERT even when RegExp.prototype.exec returns ["DELETE"]
      try {
        sql.exec('INSERT INTO t VALUES (1)');
      } catch (err) {
        oversizedInsertError = err;
      }

      // 2. Multi-statement reclaim smuggling must still be rejected
      try {
        sql.exec('DELETE FROM t; INSERT INTO t VALUES (1);');
      } catch (err) {
        oversizedMultiStmtError = err;
      }

      // 3. Legitimate single-statement reclaim SQL (with trailing semicolon) remains allowed
      try {
        sql.exec('DELETE FROM t;   ');
      } catch (err) {
        reclaimError = err;
      }

      // 4. Metering still records rows and trips per-event quota (2nd query => 8 > 6)
      metricsFlush = doInstance.__chiridionFlushMetrics();
      sql.setDatabaseSize(100);
      try {
        sql.exec('INSERT INTO t VALUES (2)');
      } catch (err) {
        rowQuotaError = err;
      }

      // 5. Alarm mediator bridge installed via _defineProperty still works
      await storage.setAlarm?.(123456);
    } finally {
      RegExp.prototype.exec = origReExec;
      RegExp.prototype.test = origReTest;
      RegExp.prototype[Symbol.replace] = origReReplace;
      String.prototype.slice = origStrSlice;
      if (hadObjProtoGet && origObjProtoGetDesc) {
        Object.defineProperty(Object.prototype, 'get', origObjProtoGetDesc);
      } else {
        delete (Object.prototype as Record<string, unknown>).get;
      }
    }

    expect(execOwnDesc?.configurable).toBe(false);
    expect(execOwnDesc?.writable).toBe(false);
    expect(execProtoDesc?.configurable).toBe(false);
    expect(execProtoDesc?.writable).toBe(false);
    expect(oversizedInsertError).toBeInstanceOf(Error);
    expect((oversizedInsertError as Error).message).toMatch(/plan's database storage limit/);
    expect(oversizedMultiStmtError).toBeInstanceOf(Error);
    expect((oversizedMultiStmtError as Error).message).toMatch(/plan's database storage limit/);
    expect(reclaimError).toBeUndefined();
    expect(metricsFlush).toMatchObject({ rowsRead: 2, rowsWritten: 4, dbSizeBytes: 900 });
    expect(rowQuotaError).toBeInstanceOf(Error);
    expect((rowQuotaError as Error).message).toMatch(/plan's database limit for one request/);
    expect(alarmCalledWith).toBe(123456);
  });

  it('snapshots __CHIRIDION_QUOTA_LIMITS immutably and strips all __CHIRIDION_* keys from null-prototype tenantEnv', () => {
    const { ChiridionMeteredDurableObject, buildTenantEnv } = compileWrapperHelpers();

    class FakeSqlStorage {
      private _dbSize: number;
      constructor(dbSize: number) {
        this._dbSize = dbSize;
      }
      get databaseSize() {
        return this._dbSize;
      }
      exec(_query: string) {
        return {
          columnNames: ['ok'],
          rowsRead: 3,
          rowsWritten: 5,
          next: () => ({ done: true, value: undefined }),
          toArray: () => [],
          one: () => ({ ok: 1 }),
          raw: () => [][Symbol.iterator](),
          [Symbol.iterator]: () => [][Symbol.iterator](),
        };
      }
    }

    // Simulate workerd env with both inherited prototype getters (e.g. KV/R2/AI) and own bindings
    class WorkerdEnvProto {
      get KV() {
        return { get: () => 'kv-ok' };
      }
      get __CHIRIDION_INTERNAL_PROTO() {
        return 'secret-proto';
      }
    }

    const mutableLimits = {
      maxDbSizeBytes: 500,
      maxRowsWrittenPerEvent: 8,
      maxRowsReadPerEvent: 100,
      maxRowsWrittenPerDay: 100,
      maxRowsReadPerDay: 100,
    };
    const rawEnv = Object.assign(new WorkerdEnvProto(), {
      API_KEY: 'tenant-secret',
      __CHIRIDION_APP_ID: 'quota-test--org1',
      __CHIRIDION_DO_BINDINGS: { STORE: 'Store' },
      __CHIRIDION_DO_ROUTER: {
        fetchObject: () => new Response('ok'),
        rpcObject: async () => 'ok',
      },
      __CHIRIDION_QUOTA_LIMITS: mutableLimits,
      __CHIRIDION_QUOTA_REPORTER: { reportQuotaTrip: () => {} },
      __CHIRIDION_ALARM_MEDIATOR: { setAlarm: async () => {}, getAlarm: async () => null, deleteAlarm: async () => {} },
      __CHIRIDION_DAILY_ROWS_READ: 0,
      __CHIRIDION_DAILY_ROWS_WRITTEN: 0,
    });

    const sql = new FakeSqlStorage(900);
    const doInstance = new ChiridionMeteredDurableObject({ storage: { sql } }, rawEnv);
    const tenantEnv = doInstance.__tenantEnv;

    // tenantEnv must have null prototype and expose ZERO __CHIRIDION_* properties
    expect(Object.getPrototypeOf(tenantEnv)).toBeNull();
    expect(tenantEnv.__CHIRIDION_QUOTA_LIMITS).toBeUndefined();
    expect(tenantEnv.__CHIRIDION_DO_ROUTER).toBeUndefined();
    expect(tenantEnv.__CHIRIDION_DO_BINDINGS).toBeUndefined();
    expect(tenantEnv.__CHIRIDION_ALARM_MEDIATOR).toBeUndefined();
    expect(tenantEnv.__CHIRIDION_QUOTA_REPORTER).toBeUndefined();
    expect(tenantEnv.__CHIRIDION_APP_ID).toBeUndefined();
    expect(tenantEnv.__CHIRIDION_INTERNAL_PROTO).toBeUndefined();
    expect('__CHIRIDION_QUOTA_LIMITS' in tenantEnv).toBe(false);
    expect(Object.keys(tenantEnv).some((k) => k.startsWith('__CHIRIDION_'))).toBe(false);

    // Normal bindings (own, prototype getter, and DO namespace shim) remain accessible
    expect(tenantEnv.API_KEY).toBe('tenant-secret');
    expect((tenantEnv.KV as { get(): string }).get()).toBe('kv-ok');
    expect(tenantEnv.STORE).toBeDefined();
    expect(typeof (tenantEnv.STORE as { idFromName(n: string): unknown }).idFromName).toBe('function');

    // Direct buildTenantEnv check matches
    const built = buildTenantEnv(rawEnv as unknown as Record<string, unknown>);
    expect(Object.getPrototypeOf(built)).toBeNull();
    expect(built.__CHIRIDION_QUOTA_LIMITS).toBeUndefined();
    expect(built.API_KEY).toBe('tenant-secret');
    expect((built.KV as { get(): string }).get()).toBe('kv-ok');

    // Mutating the live env.__CHIRIDION_QUOTA_LIMITS object after construction must NOT bypass quotas
    mutableLimits.maxDbSizeBytes = 0;
    mutableLimits.maxRowsWrittenPerEvent = 0;
    mutableLimits.maxRowsReadPerEvent = 0;
    mutableLimits.maxRowsWrittenPerDay = 0;
    mutableLimits.maxRowsReadPerDay = 0;

    expect(() => sql.exec('INSERT INTO t VALUES (1)')).toThrow(/plan's database storage limit/);

    // Also test row quota enforcement after mutating mutableLimits
    const sql2 = new FakeSqlStorage(100);
    const mutableLimits2 = {
      maxDbSizeBytes: 500,
      maxRowsWrittenPerEvent: 8,
      maxRowsReadPerEvent: 100,
      maxRowsWrittenPerDay: 100,
      maxRowsReadPerDay: 100,
    };
    new ChiridionMeteredDurableObject(
      { storage: { sql: sql2 } },
      { __CHIRIDION_QUOTA_LIMITS: mutableLimits2 },
    );
    mutableLimits2.maxRowsWrittenPerEvent = 0;
    mutableLimits2.maxRowsWrittenPerDay = 0;
    sql2.exec('INSERT INTO t VALUES (1)'); // 5 rows written <= 8
    expect(() => sql2.exec('INSERT INTO t VALUES (2)')).toThrow(/plan's database limit for one request/); // 10 > 8
  });

  it('ignores Object.prototype quota injections while honoring inherited host snapshots immutably', () => {
    const { ChiridionMeteredDurableObject } = compileWrapperHelpers();
    class FakeSqlStorage {
      get databaseSize() { return 900; }
      exec(_query: string) {
        return {
          columnNames: [], rowsRead: 0, rowsWritten: 0,
          next: () => ({ done: true, value: undefined }),
          toArray: () => [], one: () => ({}),
          raw: () => [][Symbol.iterator](),
          [Symbol.iterator]: () => [][Symbol.iterator](),
        };
      }
    }

    for (const [key, value] of [
      ['__CHIRIDION_ENFORCED_QUOTA_LIMITS', null],
      ['__CHIRIDION_QUOTA_TIER', 'exempt'],
    ] as const) {
      const original = Object.getOwnPropertyDescriptor(Object.prototype, key);
      let error: unknown;
      try {
        Object.defineProperty(Object.prototype, key, {
          value, writable: true, configurable: true,
        });
        const sql = new FakeSqlStorage();
        const limits = { maxDbSizeBytes: 500 };
        new ChiridionMeteredDurableObject({ storage: { sql } }, { __CHIRIDION_QUOTA_LIMITS: limits });
        limits.maxDbSizeBytes = 0;
        try { sql.exec('INSERT INTO t VALUES (1)'); } catch (caught) { error = caught; }
      } finally {
        if (original) Object.defineProperty(Object.prototype, key, original);
        else delete (Object.prototype as Record<string, unknown>)[key];
      }
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ code: 'CHIRIDION_QUOTA_EXCEEDED', reason: 'db_size_bytes' });
    }

    // Workerd host bindings may be inherited getters rather than own values.
    class ObserveHostBindings {
      get __CHIRIDION_ENFORCED_QUOTA_LIMITS() { return null; }
      get __CHIRIDION_QUOTA_TIER() { return 'free'; }
    }
    const observedSql = new FakeSqlStorage();
    const observedEnv = Object.assign(new ObserveHostBindings(), { __CHIRIDION_QUOTA_LIMITS: { maxDbSizeBytes: 500 } });
    const observed = new ChiridionMeteredDurableObject({ storage: { sql: observedSql } }, observedEnv);
    expect(() => observedSql.exec('INSERT INTO t VALUES (1)')).not.toThrow();
    expect(observed.__tenantEnv.__CHIRIDION_ENFORCED_QUOTA_LIMITS).toBeUndefined();
    expect(observed.__tenantEnv.__CHIRIDION_QUOTA_TIER).toBeUndefined();

    const mutableCandidate = { maxDbSizeBytes: 500 };
    const mutableEnforced = { maxDbSizeBytes: 500 };
    class EnforceHostBindings {
      get __CHIRIDION_ENFORCED_QUOTA_LIMITS() { return mutableEnforced; }
      get __CHIRIDION_QUOTA_TIER() { return 'free'; }
    }
    const enforcedSql = new FakeSqlStorage();
    const enforcedEnv = Object.assign(new EnforceHostBindings(), { __CHIRIDION_QUOTA_LIMITS: mutableCandidate });
    new ChiridionMeteredDurableObject({ storage: { sql: enforcedSql } }, enforcedEnv);
    mutableCandidate.maxDbSizeBytes = 0;
    mutableEnforced.maxDbSizeBytes = 0;
    expect(() => enforcedSql.exec('INSERT INTO t VALUES (1)')).toThrow(/plan's database storage limit/);
  });
});

describe('Bug 6: verifySqliteSequenceParity', () => {
  it('enforces identical sqlite_sequence rules across supervisor and completion verification', () => {
    expect(verifySqliteSequenceParity(['items'], [{ name: 'items', seq: 5 }], [{ name: 'items', seq: 5 }]))
      .toEqual({ ok: true });
    expect(verifySqliteSequenceParity(['unused'], [], [])).toEqual({ ok: true });
    expect(verifySqliteSequenceParity(['items'], [], [{ name: 'extra', seq: 1 }]))
      .toEqual({ ok: false, reason: 'mismatch' });
    expect(verifySqliteSequenceParity(['items'], [{ name: 'items', seq: 5 }], []))
      .toEqual({ ok: false, reason: 'mismatch' });
    expect(
      verifySqliteSequenceParity(
        ['items'],
        [{ name: 'items', seq: 1 }, { name: 'items', seq: 1 }],
        [{ name: 'items', seq: 1 }],
      ),
    ).toEqual({ ok: false, reason: 'duplicate' });
    expect(
      verifySqliteSequenceParity(
        ['items'],
        [{ name: 'items', seq: 1 }],
        [{ name: 'items', seq: 1 }, { name: 'items', seq: 1 }],
      ),
    ).toEqual({ ok: false, reason: 'duplicate' });
    expect(verifySqliteSequenceParity(['items'], [{ name: 'items', seq: -1 }], [{ name: 'items', seq: -1 }]))
      .toEqual({ ok: false, reason: 'mismatch' });
  });
});
