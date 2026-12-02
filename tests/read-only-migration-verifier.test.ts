import { webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  compareReadOnlySqlSnapshots, finishReadOnlySqlSnapshot, readOnlySnapshotQuery,
  SNAPSHOT_SCHEMA_SQL,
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
  it('captures all five PO tables in one statement with workerd\'s five-term compound SELECT limit', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(':memory:');
    // node:sqlite does not expose sqlite3_limit(). Enforce the server's limit
    // at each parenthesis depth, then execute the statement in real SQLite.
    const prepareWithCompoundLimit = (query: string) => {
      const terms = [0];
      for (const token of query.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|\bSELECT\b|[()]/g) ?? []) {
        if (token === '(') terms.push(0);
        else if (token === ')') terms.pop();
        else if (token === 'SELECT') {
          const depth = terms.length - 1;
          terms[depth] = terms[depth]! + 1;
          if (terms[depth]! > 5) throw new Error('too many terms in compound SELECT');
        }
      }
      return db.prepare(query);
    };
    try {
      expect(() => prepareWithCompoundLimit(Array.from({ length: 6 }, (_, i) => `SELECT ${i}`).join(' UNION ALL '))).toThrow('too many terms in compound SELECT');
      db.exec(`
        CREATE TABLE validations (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT);
        CREATE TABLE settings (value TEXT);
        CREATE TABLE rules_history (value TEXT);
        CREATE TABLE regression_cases (value TEXT);
        INSERT INTO validations (value) VALUES ('first'), ('second');
        INSERT INTO settings VALUES ('setting');
        INSERT INTO regression_cases VALUES ('case');
      `);
      const tables = db.prepare(SNAPSHOT_SCHEMA_SQL).all();
      expect(tables.map((table: { name: string }) => table.name)).toEqual(['regression_cases', 'rules_history', 'settings', 'sqlite_sequence', 'validations']);
      const tableColumns = tables.map((table: { name: string }) => db.prepare(`SELECT * FROM "${table.name}" LIMIT 0`).columns().map((column: { name: string }) => column.name));
      const query = readOnlySnapshotQuery(tables, tableColumns);
      const statement = prepareWithCompoundLimit(query);
      const result = { columns: statement.columns().map((column: { name: string }) => column.name), rows: statement.all().map((row: object) => Object.values(row)) };
      const receipt = await finishReadOnlySqlSnapshot(tables, result, 4096);
      expect(receipt.tables.map((table) => [table.name, table.rowCount])).toEqual([
        ['regression_cases', 1], ['rules_history', 0], ['settings', 1], ['sqlite_sequence', 1], ['validations', 2],
      ]);
      const expectedRows = [
        ...tables.map((table: { name: string; sql: string }) => ['schema', table.name, table.sql]),
        ['count', 'regression_cases', '1'], ['row', 'regression_cases', '["text","63617365"]'],
        ['count', 'rules_history', '0'],
        ['count', 'settings', '1'], ['row', 'settings', '["text","73657474696E67"]'],
        ['count', 'sqlite_sequence', '1'], ['row', 'sqlite_sequence', '["text","76616C69646174696F6E73","integer","2"]'],
        ['count', 'validations', '2'], ['row', 'validations', '["integer","1","text","6669727374"]'], ['row', 'validations', '["integer","2","text","7365636F6E64"]'],
      ];
      expect(receipt).toEqual(await finishReadOnlySqlSnapshot(tables, { columns, rows: expectedRows }, 4096));
      const truncated = result.rows.filter((row: unknown[]) => !(row[0] === 'row' && row[1] === 'validations'));
      await expect(finishReadOnlySqlSnapshot(tables, { ...result, rows: truncated }, 4096)).rejects.toThrow('SNAPSHOT_TRUNCATED');

      // Larger schemas also fit without splitting the atomic read.
      for (let i = 0; i < 8; i += 1) db.exec(`CREATE TABLE extra${i} (value TEXT)`);
      const largerSchema = db.prepare(SNAPSHOT_SCHEMA_SQL).all();
      const largerColumns = largerSchema.map((table: { name: string }) => db.prepare(`SELECT * FROM "${table.name}" LIMIT 0`).columns().map((column: { name: string }) => column.name));
      const largerStatement = prepareWithCompoundLimit(readOnlySnapshotQuery(largerSchema, largerColumns));
      const largerReceipt = await finishReadOnlySqlSnapshot(largerSchema, {
        columns: largerStatement.columns().map((column: { name: string }) => column.name),
        rows: largerStatement.all().map((row: object) => Object.values(row)),
      }, 4096);
      expect(largerReceipt.tables).toHaveLength(13);
      expect(largerReceipt.tables.filter((table) => !table.name.startsWith('extra'))).toEqual(receipt.tables);
    } finally { db.close(); }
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
  it.each([
    { env: 'prod', script: 'unrelated--org' },
    { env: 'prod', script: 'dyn-verifier-fixture--verifyv2' },
    { env: 'staging', script: 'accounts-by-state--gmie6a' },
  ] as const)('rejects a script outside the environment allowlist before Cloudflare calls: %j', async (selection) => {
    const fetcher = mockedFetch();
    await expect(verifyDynamicMigration({ apiToken: 'x', hmacSecret: 'test', fetcher }, { ...manifest, ...selection }))
      .rejects.toThrow('VERIFICATION_SCRIPT_NOT_OPTED_IN');
    expect(fetcher).not.toHaveBeenCalled();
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
