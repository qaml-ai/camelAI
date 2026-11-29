import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { MIGRATION_IMPORTER_FACET_SOURCE } from '../workers/dispatcher/src/dynamic/importer-facet';

const headerName = 'x-chiridion-router-diagnostic';
const tableName = 'private_table_name';
const context = {
  traceId: '01234567-89ab-4def-8123-0123456789ab',
  startedAt: Date.now(),
  appHash: 'a'.repeat(24),
  classHash: 'b'.repeat(24),
  objectHash: 'c'.repeat(24),
};
const schema = { schema: [{ type: 'table', name: tableName, sql: `CREATE TABLE ${tableName} (id INTEGER, value TEXT)` }] };
const rows = Array.from({ length: 35 }, (_, index) => ({
  rowid: index + 1,
  values: [index + 1, `private_row_value_${index}`],
}));

type DiagnosticLog = (event: string, record: Record<string, unknown>) => void;

function importer(log = vi.fn<DiagnosticLog>()) {
  const queries: string[] = [];
  const inserted = new Map<number, unknown[]>();
  const transaction = vi.fn((run: () => void) => run());
  const storage = {
    transactionSync: transaction,
    sql: {
      exec(query: string, ...params: unknown[]) {
        queries.push(query);
        if (query.startsWith('INSERT OR REPLACE')) {
          for (let offset = 0; offset < params.length; offset += 3) {
            inserted.set(Number(params[offset]), params.slice(offset + 1, offset + 3));
          }
        }
        return {
          *raw() {
            if (!query.startsWith('SELECT rowid AS')) return;
            for (const [id, values] of [...inserted].sort(([a], [b]) => a - b)) {
              if (id >= Number(params[0]) && id <= Number(params[1])) yield [id, ...values];
            }
          },
        };
      },
    },
  };
  class TestDurableObject {
    constructor(public ctx: { storage: typeof storage }) {}
  }
  const source = MIGRATION_IMPORTER_FACET_SOURCE
    .replace('import { DurableObject } from "cloudflare:workers";', '')
    .replace('export class ChiridionMigrationImporterDO', 'class ChiridionMigrationImporterDO')
    .replace(/\nexport default [\s\S]*$/, '');
  const factory = new Function('DurableObject', 'crypto', 'TextEncoder', 'console',
    `${source}\nreturn ChiridionMigrationImporterDO;`) as (
    base: typeof TestDurableObject,
    crypto: { subtle: typeof webcrypto.subtle; randomUUID: typeof randomUUID },
    encoder: typeof TextEncoder,
    console: { log: typeof log },
  ) => new (ctx: { storage: typeof storage }) => { fetch(request: Request): Promise<Response> };
  const Importer = factory(TestDurableObject, { subtle: webcrypto.subtle, randomUUID }, TextEncoder, { log });
  const instance = new Importer({ storage });
  return {
    log, queries, transaction,
    async call(path: string, body: unknown, header?: string) {
      return instance.fetch(new Request(`https://importer.test${path}?private=request-value`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(header === undefined ? {} : { [headerName]: header }) },
        body: JSON.stringify(body),
      }));
    },
  };
}

describe('generated importer diagnostic header', () => {
  it.each([
    undefined,
    'not-json',
    JSON.stringify({ ...context, appHash: 'raw-app-identity' }),
    JSON.stringify({ ...context, traceId: 'invalid-trace' }),
  ])('keeps absent or invalid context silent (%s)', async (header) => {
    const fixture = importer();
    const response = await fixture.call('/__import/schema', schema, header);
    expect(await response.json()).toEqual({ ok: true, tablesCreated: 1 });
    expect(fixture.log).not.toHaveBeenCalled();
  });

  it('logs only hashes and phases around schema and batched rows without changing the import', async () => {
    const fixture = importer();
    const header = JSON.stringify(context);
    expect(await (await fixture.call('/__import/schema', schema, header)).json())
      .toEqual({ ok: true, tablesCreated: 1 });
    const result = await fixture.call('/__import/rows', {
      table: tableName, columns: ['id', 'value'], hasRowid: true, rows,
    }, header);
    expect(await result.json()).toEqual({
      ok: true, inserted: rows.length,
      pageDigest: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
    });
    expect(fixture.queries.filter((query) => query.startsWith('INSERT OR REPLACE'))).toHaveLength(2);
    expect(fixture.transaction).toHaveBeenCalledTimes(2);
    const records = fixture.log.mock.calls.map(([, record]) => record as Record<string, unknown>);
    expect(records.map((record) => record.phase)).toEqual([
      'enter', 'schema.json.before', 'schema.json.after', 'schema.transaction.before', 'schema.return',
      'enter', 'rows.json.before', 'rows.json.after', 'rows.transaction.before', 'rows.batches.after',
      'rows.readback.before', 'rows.readback.after', 'rows.transaction.after', 'rows.digest.before', 'rows.return',
    ]);
    for (const record of records) {
      expect(record).toMatchObject({
        event: 'tenant_router_diagnostic', component: 'importer.fetch',
        traceId: context.traceId, appHash: context.appHash, classHash: context.classHash,
        objectHash: context.objectHash, elapsedMs: expect.any(Number),
      });
    }
    expect(records.find((record) => record.phase === 'rows.transaction.before'))
      .toMatchObject({ rows: 35, rowsPerStatement: 33, statements: 2 });
    const printed = JSON.stringify(fixture.log.mock.calls);
    for (const privateValue of [tableName, 'CREATE TABLE', 'private_row_value_', 'request-value', '/__import/']) {
      expect(printed).not.toContain(privateValue);
    }
  });

  it('preserves batched import output when the diagnostic logger throws', async () => {
    const fixture = importer(vi.fn<DiagnosticLog>(() => { throw new Error('logger failed'); }));
    const result = await fixture.call('/__import/rows', {
      table: tableName, columns: ['id', 'value'], hasRowid: true, rows,
    }, JSON.stringify(context));
    expect(await result.json()).toEqual({
      ok: true, inserted: rows.length,
      pageDigest: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
    });
    expect(fixture.queries.filter((query) => query.startsWith('INSERT OR REPLACE'))).toHaveLength(2);
    expect(fixture.log).toHaveBeenCalled();
  });
});
