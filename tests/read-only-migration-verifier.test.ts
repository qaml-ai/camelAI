import { webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';
import { createContext, runInContext } from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateDynamicWorkerWrapperSource } from '../workers/dispatcher/src/dynamic/wrapper-generator';
import type { DynamicWorkerBundleRecord } from '../workers/main/src/dynamic-worker-registry';
import {
  compareReadOnlySqlSnapshots, finishReadOnlySqlSnapshot, readOnlySnapshotQuery,
  SNAPSHOT_SCHEMA_SQL, createReadOnlySnapshotGuard,
} from '../workers/dispatcher/src/dynamic/read-only-snapshot';
import { main, validateVerificationSelection, verifyDynamicMigration, type VerificationManifest } from '../scripts/verify-dynamic-migration';
import { verifyMigrationSignature, MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER } from '../workers/dispatcher/src/dynamic/migration-protocol';

beforeAll(() => vi.stubGlobal('crypto', webcrypto));
afterAll(() => vi.unstubAllGlobals());

const schema = [{ name: 'cache', sql: 'CREATE TABLE cache (value TEXT)' }];
const columns = ['kind', 'table_name', 'value'];
const values = ['["text","61"]', '["text","62"]'];
const snapshotRows = (rows = values) => [
  ['schema', 'cache', schema[0]!.sql], ['count', 'cache', String(rows.length)], ...rows.map((row) => ['row', 'cache', row]),
];
const snapshot = (rows = values) => finishReadOnlySqlSnapshot(schema, { columns, rows: snapshotRows(rows) }, 4096);
const manifest: VerificationManifest = {
  version: 1, env: 'prod', script: 'accounts-by-state--gmie6a', instances: [{
    className: 'AccountsCache', namespaceId: 'a'.repeat(32), sourceHexId: 'b'.repeat(64), objectId: 'name:global',
  }],
};

describe('read-only SQL receipts', () => {
  it('hashes complete table contents independently of row order', async () => {
    expect(compareReadOnlySqlSnapshots(await snapshot(), await snapshot([...values].reverse())).matches).toBe(true);
  });
  it('detects same-count content differences and missing tables', async () => {
    const original = await snapshot();
    expect(compareReadOnlySqlSnapshots(original, await snapshot([values[0]!, '["text","63"]'])).matches).toBe(false);
    expect(compareReadOnlySqlSnapshots(original, { ...original, tables: [] }).matches).toBe(false);
    expect(JSON.stringify(original)).not.toContain(values[0]);
  });
  it('refuses truncated API data, schema changes, and byte-limit overflow', async () => {
    const rows = snapshotRows();
    rows.pop();
    await expect(finishReadOnlySqlSnapshot(schema, { columns, rows }, 4096)).rejects.toThrow('SNAPSHOT_TRUNCATED');
    await expect(finishReadOnlySqlSnapshot([{ ...schema[0]!, sql: 'changed' }], { columns, rows: snapshotRows() }, 4096)).rejects.toThrow('SNAPSHOT_SCHEMA_CHANGED');
    await expect(finishReadOnlySqlSnapshot(schema, { columns, rows: snapshotRows() }, 1)).rejects.toThrow('SNAPSHOT_BYTE_LIMIT');
  });
  it('uses one SELECT and lossless typed SQL values, safely quoting identifiers', () => {
    const query = readOnlySnapshotQuery([{ name: 'a"b', sql: 'CREATE TABLE' }], [['v"x']]);
    expect(query).toContain('FROM "a""b"');
    expect(query).toContain('typeof("v""x")');
    expect(query).toContain("printf('%!.26g'");
    expect(query).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|PRAGMA|CREATE)\b/);
  });
  it('executes the generated snapshot against SQLite with integers, blobs, NUL text and wide rows', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE sample (big INTEGER, payload BLOB, text TEXT, real REAL)');
      db.exec("INSERT INTO sample VALUES (9223372036854775807, x'00ff', CAST(x'610062' AS TEXT), 1.25)");
      db.exec('CREATE TABLE wide (' + Array.from({ length: 20 }, (_, i) => `c${i} TEXT`).join(',') + ')');
      db.exec('INSERT INTO wide VALUES (' + Array.from({ length: 20 }, (_, i) => `'value${i}'`).join(',') + ')');
      const tables = db.prepare(SNAPSHOT_SCHEMA_SQL).all();
      const tableColumns = tables.map((table: { name: string }) => db.prepare(`SELECT * FROM "${table.name}" LIMIT 0`).columns().map((column: { name: string }) => column.name));
      const query = readOnlySnapshotQuery(tables, tableColumns);
      const statement = db.prepare(query);
      const result = { columns: statement.columns().map((column: { name: string }) => column.name), rows: statement.all().map((row: object) => Object.values(row)) };
      const before = await finishReadOnlySqlSnapshot(tables, result, 4096);
      expect(before.tables.map((table) => table.rowCount)).toEqual([1, 1]);
      expect(JSON.stringify(result.rows)).toContain('9223372036854775807');
      expect(JSON.stringify(result.rows)).toContain('610062');
      db.exec("UPDATE sample SET payload = x'ff00'");
      const after = await finishReadOnlySqlSnapshot(tables, { ...result, rows: statement.all().map((row: object) => Object.values(row)) }, 4096);
      expect(compareReadOnlySqlSnapshots(before, after).matches).toBe(false);
    } finally { db.close(); }
  });
});

describe('warm wrapper SQL observer', () => {
  it('never imports or constructs the customer and bypasses quota side effects', async () => {
    const userConstructor = vi.fn();
    const reportQuotaTrip = vi.fn();
    const executed: string[] = [];
    class Cursor {
      constructor(private result: { columns: string[]; rows: string[][] }, private query: string) {}
      get columnNames() { return this.result.columns; }
      get rowsRead() { return this.query.startsWith('INSERT') ? 0 : 100; }
      get rowsWritten() { return this.query.startsWith('INSERT') ? 1 : 0; }
      raw() { return this.result.rows.values(); }
    }
    class Sql {
      get databaseSize() { return 10; }
      exec(query: string) {
        executed.push(query);
        const response = query === SNAPSHOT_SCHEMA_SQL ? { columns: ['name', 'sql'], rows: [[schema[0]!.name, schema[0]!.sql]] }
          : query.includes('LIMIT 0') ? { columns: ['value'], rows: [] }
          : { columns, rows: snapshotRows() };
        return new Cursor(response, query);
      }
    }
    const record = {
      schemaVersion: 2, appId: 'fixture', scriptName: 'fixture', dispatchScriptName: 'fixture', orgId: 'org',
      orgSlug: 'org', workspaceId: 'ws', bundleSha: 'sha', createdAt: '', compatibilityDate: '2026-07-13',
      compatibilityFlags: [], mainModule: 'index.js', modules: {}, bindings: [], doBindings: { STORE: 'Store' },
      doClasses: ['Store'], hasAssets: false, hasCodemodeLoader: false,
    } as DynamicWorkerBundleRecord;
    const code = generateDynamicWorkerWrapperSource(record)
      .replace('import { DurableObject } from "cloudflare:workers";', '')
      .replace('import(USER_MAIN_MODULE)', 'Promise.resolve(__userModule)')
      .replace('export class Store ', 'class Store ')
      .replace('export default {', 'const handler = {');
    const Store = new Function('DurableObject', 'crypto', '__userModule', code + '\nreturn Store;')(
      class {}, webcrypto, { Store: class {
        constructor(private ctx: { storage: { sql: { exec(sql: string): unknown } } }) { userConstructor(); }
        update() { this.ctx.storage.sql.exec("INSERT INTO cache (value) VALUES ('c')"); return 'ok'; }
      } },
    );
    const store = new Store({ storage: { sql: new Sql() } }, {
      __CHIRIDION_QUOTA_REPORTER: { reportQuotaTrip }, __CHIRIDION_QUOTA_LIMITS: { maxRowsReadPerEvent: 1 },
    });
    const result = await store.__chiridionReadOnlySnapshot(4096);
    expect(result.tables[0].rowCount).toBe(2);
    expect(executed).toHaveLength(4);
    expect(executed.every((query) => query.startsWith('SELECT '))).toBe(true);
    expect(userConstructor).not.toHaveBeenCalled();
    expect(reportQuotaTrip).not.toHaveBeenCalled();
    expect(store.__chiridionFlushMetrics().rowsRead).toBe(0);
    const cursorRaw = Object.getOwnPropertyDescriptor(Cursor.prototype, 'raw')!;
    const cursorColumns = Object.getOwnPropertyDescriptor(Cursor.prototype, 'columnNames')!;
    const maliciousCursor = vi.fn(() => { throw new Error('customer cursor callback'); });
    try {
      Object.defineProperty(Cursor.prototype, 'raw', { value: maliciousCursor, configurable: true });
      Object.defineProperty(Cursor.prototype, 'columnNames', { get: maliciousCursor, configurable: true });
      expect((await store.__chiridionReadOnlySnapshot(4096)).tables[0].rowCount).toBe(2);
      expect(maliciousCursor).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(Cursor.prototype, 'raw', cursorRaw);
      Object.defineProperty(Cursor.prototype, 'columnNames', cursorColumns);
    }
    expect(await store.__chiridionCallMethod('update', [])).toBe('ok');
    expect(userConstructor).toHaveBeenCalledOnce();
    expect(store.__chiridionFlushMetrics().rowsWritten).toBe(1);
  });

  it.each([
    'Map.prototype.get = function () { writes++; }',
    'Array.prototype.map = function () { writes++; }',
    'JSON.stringify = function () { writes++; }',
    'TextEncoder.prototype.encode = function () { writes++; }',
    'crypto.subtle.digest = function () { writes++; }',
    'Object.prototype.injected = function () { writes++; }',
  ])('refuses poisoned intrinsics without invoking customer code: %s', (poison) => {
    // A separate realm avoids poisoning the test runner's own intrinsics.
    const realm = createContext({ crypto: { subtle: { digest: () => Promise.resolve(new ArrayBuffer(32)) } } });
    runInContext('globalThis.TextEncoder = class { encode() { return new Uint8Array(); } };', realm);
    runInContext(`const guard = (${createReadOnlySnapshotGuard.toString()})(); let writes = 0; ${poison};`, realm);
    expect(runInContext('try { guard(); "unsafe"; } catch { "refused"; }', realm)).toBe('refused');
    expect(runInContext('writes', realm)).toBe(0);
  });
});

describe('read-only verifier CLI', () => {
  it('requires exact one-script opt-in and refuses held apps', () => {
    expect(() => validateVerificationSelection(manifest.script, undefined, manifest)).toThrow();
    expect(() => validateVerificationSelection(manifest.script, 'another-app', manifest)).toThrow();
    expect(() => validateVerificationSelection('freight-analyzer--gmie6a', 'freight-analyzer--gmie6a', { ...manifest, script: 'freight-analyzer--gmie6a' })).toThrow();
    expect(() => validateVerificationSelection(manifest.script, manifest.script, manifest)).not.toThrow();
    for (const invalid of [null, {}, { ...manifest, instances: null }, { ...manifest, instances: [null] }, { ...manifest, instances: [{ ...manifest.instances[0], sourceHexId: 1 }] }]) {
      expect(() => validateVerificationSelection(manifest.script, manifest.script, invalid as VerificationManifest)).toThrow('VERIFICATION_MANIFEST_INVALID');
    }
  });

  const mockedFetch = (options: { missing?: boolean; mismatch?: boolean; cold?: boolean; wrote?: boolean } = {}) => vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/verify-read')) {
      if (options.cold) return new Response('unavailable', { status: 409 });
      return Response.json({ ok: true, supervisorKey: `${manifest.script}:AccountsCache:name:global`, sourceHexId: 'b'.repeat(64), snapshot: await snapshot(options.mismatch ? ['["text","63"]'] : values) });
    }
    if (url.pathname.endsWith('/objects')) return Response.json({ success: true, result: options.missing ? [] : [{ id: 'b'.repeat(64), hasStoredData: true }], result_info: {} });
    if (url.pathname.endsWith('/query/v2')) {
      expect(init?.method).toBe('POST');
      const { queries } = JSON.parse(String(init?.body));
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toMatch(/^SELECT /);
      const query = queries[0].sql;
      const result = query === SNAPSHOT_SCHEMA_SQL ? { columns: ['name', 'sql'], rows: [[schema[0]!.name, schema[0]!.sql]] }
        : query.includes('LIMIT 0') ? { columns: ['value'], rows: [] } : { columns, rows: snapshotRows() };
      return Response.json({ success: true, result: { results: [{ ...result, meta: { rows_read: 2, rows_written: options.wrote ? 1 : 0 } }] } });
    }
    return Response.json({ success: true, result: [{ id: 'a'.repeat(32), script: manifest.script, class: 'AccountsCache', dispatch_namespace: 'chiridion-platform' }], result_info: { total_count: 1, per_page: 100 } });
  });

  it('produces per-table source/destination counts and hashes with no mutating requests', async () => {
    const fetcher = mockedFetch();
    const receipt = await verifyDynamicMigration({ apiToken: 'redacted', hmacSecret: 'test', fetcher }, manifest);
    expect(receipt.sqlMatches).toBe(true);
    expect(receipt.cutoverAuthorized).toBe(false);
    expect(receipt.instances[0]).toMatchObject({ status: 'sql_match', tables: [{ name: 'cache', sourceRows: 2, destinationRows: 2, matches: true }] });
    for (const [input, init] of fetcher.mock.calls) {
      expect(['GET', 'POST']).toContain(init?.method);
      if (init?.method === 'POST') expect(String(input)).toContain('/query/v2');
      expect(String(input)).not.toMatch(/\/(?:import|freeze|resolve-id)\b/);
    }
  });
  it('does not query or manufacture a missing source instance', async () => {
    const fetcher = mockedFetch({ missing: true });
    await expect(verifyDynamicMigration({ apiToken: 'x', hmacSecret: 'test', fetcher }, manifest)).rejects.toThrow('SOURCE_OBJECT_NOT_EXISTING');
    expect(fetcher.mock.calls.some(([input]) => String(input).includes('/query/v2'))).toBe(false);
  });
  it.each([{ mismatch: true }, { cold: true }, { wrote: true }])('never authorizes a flip on mismatch/unavailable/nonzero writes %j', async (options) => {
    const receipt = await verifyDynamicMigration({ apiToken: 'x', hmacSecret: 'test', fetcher: mockedFetch(options) }, manifest);
    expect(receipt.sqlMatches).toBe(false);
    expect(receipt.cutoverAuthorized).toBe(false);
  });

  it('reads an explicit HMAC file only after exact selector validation and never prints it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verifier-secret-'));
    const manifestFile = path.join(dir, 'manifest.json');
    const secretFile = path.join(dir, 'hmac');
    const output = path.join(dir, 'receipt.json');
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    fs.writeFileSync(secretFile, 'test-hmac-file-secret\n', { mode: 0o600 });
    const fetcher = mockedFetch();
    const oldFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const args = ['--script', manifest.script, '--env', 'prod', '--manifest', manifestFile, '--out', output, '--hmac-secret-file', secretFile];
    try {
      await main(args, { CF_API_TOKEN: 'test-api-token', COMPLETE_ENTERPRISE_SCRIPT: manifest.script });
      const request = fetcher.mock.calls.find(([input]) => String(input).includes('/verify-read'))!;
      const headers = new Headers(request[1]?.headers);
      expect(await verifyMigrationSignature('test-hmac-file-secret', `verify-read:${manifest.script}:AccountsCache:name:global:${'b'.repeat(64)}`,
        headers.get(MIGRATION_SIG_HEADER), headers.get(MIGRATION_TS_HEADER))).toBe(true);
      expect(JSON.stringify(log.mock.calls) + fs.readFileSync(output, 'utf8')).not.toContain('test-hmac-file-secret');
      const reads = vi.spyOn(fs, 'readFileSync');
      try {
        await expect(main(args, { CF_API_TOKEN: 'x', COMPLETE_ENTERPRISE_SCRIPT: 'wrong' })).rejects.toThrow('Exact COMPLETE_ENTERPRISE_SCRIPT');
        expect(reads).not.toHaveBeenCalled();
      } finally { reads.mockRestore(); }
    } finally { globalThis.fetch = oldFetch; log.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('sanitizes an unreadable explicit HMAC path before network access', async () => {
    const reads = vi.spyOn(fs, 'readFileSync').mockImplementation((file) => {
      if (file === 'fixture.json') return JSON.stringify(manifest);
      throw new Error('sensitive-path-and-platform-message');
    });
    try {
      await expect(main(['--script', manifest.script, '--env', 'prod', '--manifest', 'fixture.json', '--out', 'receipt.json', '--hmac-secret-file', 'secret-key'],
        { CF_API_TOKEN: 'x', COMPLETE_ENTERPRISE_SCRIPT: manifest.script })).rejects.toThrow('MIGRATION_HMAC_SECRET_FILE_UNREADABLE');
    } finally { reads.mockRestore(); }
  });
});
