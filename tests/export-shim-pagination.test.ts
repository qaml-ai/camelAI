import { createHash, createHmac, webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { describe, expect, it } from 'vitest';
import { buildWfpExportShimSource } from '../workers/dispatcher/src/dynamic/export-shim';

interface SourceRow { id: number; value: string }
interface Page {
  rows: Array<{ rowid: number | null; values: [number, string] }>;
  nextCursor: number | null;
  done: boolean;
  pageDigest: string;
}

function exporter(rows: SourceRow[], hasRowid = true) {
  const queries: string[] = [];
  const storage = {
    sql: {
      databaseSize: 1,
      exec(query: string, ...params: Array<string | number>) {
        queries.push(query);
        if (query.startsWith('SELECT name FROM sqlite_master')) {
          return { toArray: () => [{ name: 'items' }] };
        }
        if (query.startsWith('PRAGMA table_info')) {
          return { toArray: () => [{ name: 'id' }, { name: 'value' }] };
        }
        if (query.startsWith('SELECT rowid FROM')) {
          if (!hasRowid) throw new Error('no such column: rowid');
          return { toArray: () => [] };
        }
        const selected = hasRowid
          ? rows.filter((row) => row.id > Number(params[0])).slice(0, Number(params[1]))
          : rows.slice(Number(params[1]), Number(params[1]) + Number(params[0]));
        return {
          *raw() {
            for (const row of selected) {
              yield hasRowid ? [row.id, row.id, row.value] : [row.id, row.value];
            }
          },
        };
      },
    },
  };
  class TestDurableObject {
    constructor(public ctx: { storage: typeof storage }) {}
  }
  const source = buildWfpExportShimSource({ classNames: [], bindingMap: {}, hmacSecret: 'test-secret' })
    .replace('import { DurableObject } from "cloudflare:workers";', '')
    .replace('export default {', 'const defaultExport = {');
  const factory = new Function('DurableObject', 'crypto', 'TextEncoder', `${source}\nreturn ChiridionExportShimDO;`) as (
    base: typeof TestDurableObject,
    crypto: { subtle: typeof webcrypto.subtle },
    encoder: typeof TextEncoder,
  ) => new (ctx: { storage: typeof storage }) => { fetch(request: Request): Promise<Response> };
  const Shim = factory(TestDurableObject, { subtle: webcrypto.subtle }, TextEncoder);
  const shim = new Shim({ storage });
  return {
    queries,
    async page(params: Record<string, string> = {}): Promise<Page> {
      const path = '/__migrate/export-sql';
      const ts = Date.now();
      const sig = createHmac('sha256', 'test-secret').update(`${ts}:${path}`).digest('hex');
      const search = new URLSearchParams({ table: 'items', ...params });
      const response = await shim.fetch(new Request(`https://shim.test${path}?${search}`, {
        headers: { 'x-chiridion-migration-ts': String(ts), 'x-chiridion-migration-sig': sig },
      }));
      expect(response.status).toBe(200);
      return response.json() as Promise<Page>;
    },
  };
}

describe('generated WfP shim SQL pagination', () => {
  it('preserves the legacy 1000-row limit without the optional byte budget', async () => {
    const shim = exporter(Array.from({ length: 12_000 }, (_, i) => ({ id: i + 1, value: 'small' })));
    const first = await shim.page({ limit: '10000' });
    expect(first.rows).toHaveLength(1000);
    expect(first.nextCursor).toBe(1000);
    expect(first.done).toBe(false);
  });

  it('exports up to 10000 rows with the opt-in budget using a rowid keyset', async () => {
    const shim = exporter(Array.from({ length: 12_000 }, (_, i) => ({ id: i * 3 - 99, value: 'small' })));
    const first = await shim.page({ limit: '100000', maxBytes: String(4 * 1024 * 1024) });
    expect(first.rows).toHaveLength(10_000);
    expect(first.nextCursor).toBe(first.rows.at(-1)!.rowid);
    const last = await shim.page({ limit: '10000', maxBytes: String(4 * 1024 * 1024), afterRowid: String(first.nextCursor) });
    expect(last.rows).toHaveLength(2000);
    expect(last.done).toBe(true);
    expect([...first.rows, ...last.rows].map((row) => row.values[0])).toEqual(
      Array.from({ length: 12_000 }, (_, i) => i * 3 - 99),
    );
    expect(shim.queries.filter((query) => query.includes('ORDER BY rowid'))).toHaveLength(2);
    expect(shim.queries.some((query) => query.includes('OFFSET'))).toBe(false);
    expect(first.pageDigest).toBe(createHash('sha256').update(JSON.stringify(first.rows)).digest('hex'));
  });

  it('bounds UTF-8 bytes at 4 MiB and resumes at the last included row', async () => {
    const source = Array.from({ length: 1100 }, (_, i) => ({ id: i + 1, value: '😀'.repeat(1024) }));
    const shim = exporter(source);
    const first = await shim.page({ limit: '10000', maxBytes: '999999999' });
    expect(first.rows.length).toBeLessThan(source.length);
    const bytes = new TextEncoder().encode(JSON.stringify(first.rows)).byteLength;
    expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(bytes).toBeGreaterThan(4 * 1024 * 1024 - 8192);
    const second = await shim.page({ limit: '10000', maxBytes: String(4 * 1024 * 1024), afterRowid: String(first.nextCursor) });
    expect(second.done).toBe(true);
    expect([...first.rows, ...second.rows].map((row) => row.values[0])).toEqual(source.map((row) => row.id));
  });

  it('keeps the legacy byte allowance as the floor for smaller requested budgets', async () => {
    const shim = exporter(Array.from({ length: 4 }, (_, i) => ({ id: i + 1, value: 'x'.repeat(300_000) })));
    const first = await shim.page({ limit: '10000', maxBytes: '1' });
    expect(first.rows).toHaveLength(2);
    expect(new TextEncoder().encode(JSON.stringify(first.rows)).byteLength).toBeLessThanOrEqual(768 * 1024);
    expect(first.nextCursor).toBe(2);
    expect(first.done).toBe(false);
  });

  it('makes progress on an individually oversized row', async () => {
    const shim = exporter([{ id: 1, value: 'x'.repeat(1024 * 1024) }, { id: 2, value: 'next' }]);
    const first = await shim.page({ limit: '10000', maxBytes: '1' });
    expect(first.rows).toHaveLength(1);
    expect(first.nextCursor).toBe(1);
    expect(first.done).toBe(false);
    const last = await shim.page({ limit: '10000', maxBytes: '1', afterRowid: '1' });
    expect(last.rows[0].values).toEqual([2, 'next']);
    expect(last.done).toBe(true);
  });

  it('keeps WITHOUT ROWID tables on their legacy offset pagination', async () => {
    const shim = exporter(Array.from({ length: 1200 }, (_, i) => ({ id: i + 1, value: 'small' })), false);
    const first = await shim.page({ limit: '10000', maxBytes: String(4 * 1024 * 1024) });
    expect(first.rows).toHaveLength(1000);
    expect(first.nextCursor).toBe(1000);
    const last = await shim.page({ limit: '10000', maxBytes: String(4 * 1024 * 1024), afterRowid: '1000' });
    expect(last.rows).toHaveLength(200);
    expect(last.done).toBe(true);
    expect(first.rows.every((row) => row.rowid === null)).toBe(true);
  });
});
