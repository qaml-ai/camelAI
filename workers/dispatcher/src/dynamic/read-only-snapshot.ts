/** SQL-only observation. Nothing here initializes a customer class or writes storage. */
export interface SnapshotSchemaTable { name: string; sql: string }
export interface SnapshotSqlResult { columns: string[]; rows: unknown[][] }
export interface ReadOnlySqlSnapshot {
  version: 1;
  scope: 'declared-sql-columns';
  tables: Array<{ name: string; rowCount: number; contentSha256: string; schemaSha256: string }>;
  /** SQL cannot observe DO KV or alarms. Never use this receipt alone as a cutover permit. */
  excludes: ['durable-object-kv', 'alarms', 'hidden-rowids'];
}

export const SNAPSHOT_SCHEMA_SQL = "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' AND (name NOT GLOB 'sqlite_*' OR name = 'sqlite_sequence') ORDER BY name";

/** Capture before importing customer code. Changed intrinsics refuse observation;
 * never execute a replacement callback in order to diagnose that replacement. */
export function createReadOnlySnapshotGuard(): () => void {
  const getDescriptor = Object.getOwnPropertyDescriptor;
  const getPrototype = Object.getPrototypeOf;
  const keys = Reflect.ownKeys;
  const hasOwn = Object.prototype.hasOwnProperty;
  const apply = Reflect.apply;
  const same = Object.is;
  const SafeError = Error;
  if (!crypto || typeof crypto.subtle !== 'object') return () => { throw new SafeError('SNAPSHOT_INTRINSICS_UNAVAILABLE'); };
  const root = globalThis;
  const globalKeys = ['Array', 'Map', 'Number', 'String', 'Uint8Array', 'TextEncoder', 'JSON', 'crypto', 'Error', 'RegExp', 'Symbol', 'Promise'];
  const globalDescriptors = globalKeys.map((key) => getDescriptor(root, key));
  const owners = [Array, Array.prototype, Map, Map.prototype, Number, Number.prototype, String, String.prototype,
    Uint8Array, Uint8Array.prototype, getPrototype(Uint8Array.prototype), TextEncoder, TextEncoder.prototype,
    JSON, Error, Error.prototype, RegExp, RegExp.prototype, Symbol, Promise, Promise.prototype, Object.prototype,
    crypto, getPrototype(crypto), crypto.subtle, getPrototype(crypto.subtle), getPrototype([][Symbol.iterator]())];
  const originals = owners.map((owner) => ({
    prototype: getPrototype(owner),
    properties: keys(owner).map((key) => ({ key, descriptor: getDescriptor(owner, key)! })),
  }));
  const sameDescriptor = (a: PropertyDescriptor | undefined, b: PropertyDescriptor | undefined) => {
    if (!a || !b) return a === b;
    // A descriptor's missing property must not fall through to a poisoned Object.prototype.
    const fields = ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'] as const;
    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i]!;
      const aOwn = apply(hasOwn, a, [field]);
      const bOwn = apply(hasOwn, b, [field]);
      if (aOwn !== bOwn || (aOwn && !same(a[field], b[field]))) return false;
    }
    return true;
  };
  return () => {
    for (let i = 0; i < globalKeys.length; i += 1) {
      if (!sameDescriptor(globalDescriptors[i], getDescriptor(root, globalKeys[i]!))) throw new SafeError('SNAPSHOT_INTRINSICS_CHANGED_GLOBAL_' + i);
    }
    for (let i = 0; i < owners.length; i += 1) {
      const owner = owners[i]!;
      const original = originals[i]!;
      if (getPrototype(owner) !== original.prototype || keys(owner).length !== original.properties.length) throw new SafeError('SNAPSHOT_INTRINSICS_CHANGED_SHAPE_' + i);
      for (let j = 0; j < original.properties.length; j += 1) {
        const property = original.properties[j]!;
        if (!sameDescriptor(property.descriptor, getDescriptor(owner, property.key))) throw new SafeError('SNAPSHOT_INTRINSICS_CHANGED_PROPERTY_' + i + '_' + j);
      }
    }
  };
}

/** Descriptor-only constructor eligibility check; no getters or tenant code run. */
export function createReadOnlyPrototypeGuard(prototype: object): () => boolean {
  const getDescriptor = Object.getOwnPropertyDescriptor;
  const getPrototype = Object.getPrototypeOf;
  const ownKeys = Reflect.ownKeys;
  const hasOwn = Object.prototype.hasOwnProperty;
  const apply = Reflect.apply;
  const same = Object.is;
  const objectPrototype = Object.prototype;
  const chain: Array<{ owner: object; parent: object | null; properties: Array<{ key: PropertyKey; descriptor: PropertyDescriptor }> }> = [];
  for (let owner: object | null = prototype; owner && owner !== objectPrototype; owner = getPrototype(owner)) {
    chain.push({ owner, parent: getPrototype(owner), properties: ownKeys(owner).map((key) => ({ key, descriptor: getDescriptor(owner, key)! })) });
  }
  const fields = ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'];
  return () => {
    for (let i = 0; i < chain.length; i += 1) {
      const entry = chain[i]!;
      if (getPrototype(entry.owner) !== entry.parent || ownKeys(entry.owner).length !== entry.properties.length) return false;
      for (let j = 0; j < entry.properties.length; j += 1) {
        const property = entry.properties[j]!;
        const current = getDescriptor(entry.owner, property.key);
        if (!current) return false;
        for (let k = 0; k < fields.length; k += 1) {
          const field = fields[k]! as keyof PropertyDescriptor;
          const beforeOwn = apply(hasOwn, property.descriptor, [field]);
          const afterOwn = apply(hasOwn, current, [field]);
          if (beforeOwn !== afterOwn || (beforeOwn && !same(property.descriptor[field], current[field]))) return false;
        }
      }
    }
    return true;
  };
}

/** Capture descriptors from an existing ordinary SQL call without reading its
 * cursor or issuing another statement. A snapshot cannot bootstrap this state. */
export function createReadOnlyCursorObserver(assertPrimordials: () => void) {
  const apply = Reflect.apply;
  const getDescriptor = Object.getOwnPropertyDescriptor;
  const getPrototype = Object.getPrototypeOf;
  const hasOwn = Object.prototype.hasOwnProperty;
  const objectPrototype = Object.prototype;
  const SafeError = Error;
  let operations: { next: (...args: unknown[]) => unknown; columns: (...args: unknown[]) => unknown } | undefined;
  const descriptor = (value: object, key: string): PropertyDescriptor | undefined => {
    for (let owner: object | null = value; owner && owner !== objectPrototype; owner = getPrototype(owner)) {
      const found = getDescriptor(owner, key);
      if (found) return found;
    }
    return undefined;
  };
  return {
    capture(cursor: object): void {
      if (operations) return;
      try {
        assertPrimordials();
        const next = descriptor(cursor, 'next');
        const columns = descriptor(cursor, 'columnNames');
        if (next && apply(hasOwn, next, ['value']) && typeof next.value === 'function' &&
            columns && apply(hasOwn, columns, ['get']) && typeof columns.get === 'function') {
          operations = { next: next.value, columns: columns.get };
        }
      } catch {
        // Failed observation must not change the ordinary SQL operation.
      }
    },
    read(nativeExec: (...args: unknown[]) => unknown, sql: object, query: string, maxBytes: number): SnapshotSqlResult {
      assertPrimordials();
      if (!operations) throw new SafeError('SNAPSHOT_CURSOR_UNAVAILABLE');
      const cursor = apply(nativeExec, sql, [query]);
      const columns = apply(operations.columns, cursor, []) as string[];
      const rows: unknown[][] = [];
      const encoder = new TextEncoder();
      let bytes = 0;
      for (;;) {
        const item = apply(operations.next, cursor, []) as IteratorResult<Record<string, unknown>>;
        if (item.done) break;
        const row: unknown[] = [];
        for (const column of columns) {
          const cell = getDescriptor(item.value, column);
          if (!cell || !apply(hasOwn, cell, ['value'])) throw new SafeError('SNAPSHOT_CURSOR_INVALID');
          row.push(cell.value);
        }
        bytes += encoder.encode(JSON.stringify(row)).byteLength;
        if (bytes > maxBytes) throw new SafeError('SNAPSHOT_BYTE_LIMIT');
        rows.push(row);
      }
      return { columns, rows };
    },
  };
}
/** One native SQLite statement captures schema, counts and all values at the same instant. */
export function readOnlySnapshotQuery(schema: SnapshotSchemaTable[], columns: string[][]): string {
  const ident = (s: string) => '"' + s.replace(/"/g, '""') + '"';
  const literal = (s: string) => "'" + s.replace(/'/g, "''") + "'";
  // workerd sets SQLITE_LIMIT_COMPOUND_SELECT to 5:
  // https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c++
  const maxCompoundTerms = 5;
  if (schema.length !== columns.length) throw new Error('SNAPSHOT_SCHEMA_INVALID');
  const parts = ["SELECT 'schema' AS kind, name AS table_name, sql AS value FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' AND (name NOT GLOB 'sqlite_*' OR name = 'sqlite_sequence')"];
  for (let i = 0; i < schema.length; i += 1) {
    const table = schema[i]!;
    if (!columns[i]?.length) throw new Error('SNAPSHOT_COLUMNS_INVALID');
    const cells = columns[i]!.flatMap((column) => {
      const c = ident(column);
      // Numbers cross JSON as text, preserving SQLite's full signed 64-bit integer range.
      // Hex also preserves NULs and exact UTF-8 text bytes. Type tags distinguish all values.
      return [`typeof(${c})`, `CASE typeof(${c}) WHEN 'null' THEN NULL WHEN 'text' THEN hex(CAST(${c} AS BLOB)) WHEN 'blob' THEN hex(${c}) WHEN 'real' THEN printf('%!.26g', ${c}) ELSE CAST(${c} AS TEXT) END`];
    });
    // SQLite functions accept at most 32 arguments on this platform. Nest wide
    // rows without omitting columns; each chunk is JSON rather than quoted text.
    const chunks: string[] = [];
    for (let offset = 0; offset < cells.length; offset += 32) chunks.push(`json_array(${cells.slice(offset, offset + 32).join(', ')})`);
    const encoded = chunks.length === 1 ? chunks[0]! : `json_array(${chunks.join(', ')})`;
    // Keep each table's count and rows inside a subquery, below workerd's
    // per-compound SELECT limit even when the statement is small.
    parts.push(`SELECT * FROM (SELECT 'count', ${literal(table.name)}, CAST(COUNT(*) AS TEXT) FROM ${ident(table.name)} UNION ALL SELECT 'row', ${literal(table.name)}, ${encoded} FROM ${ident(table.name)})`);
  }
  // Larger schemas need another nesting level. This is still one native SQL
  // statement: no table is observed in a separate transaction or omitted.
  while (parts.length > maxCompoundTerms) {
    const groups: string[] = [];
    for (let offset = 0; offset < parts.length; offset += maxCompoundTerms) groups.push(`SELECT * FROM (${parts.slice(offset, offset + maxCompoundTerms).join(' UNION ALL ')})`);
    parts.splice(0, parts.length, ...groups);
  }
  const query = parts.join(' UNION ALL ');
  // The platform's maximum SQL statement length is 100 KB.
  if (new TextEncoder().encode(query).byteLength > 100_000) throw new Error('SNAPSHOT_SQL_LIMIT');
  return query;
}

/** Hash only after the synchronous SQL read has completed. No tenant data is returned. */
export async function finishReadOnlySqlSnapshot(
  schema: SnapshotSchemaTable[], result: SnapshotSqlResult, maxBytes: number, assertPrimordials: () => void = () => {},
): Promise<ReadOnlySqlSnapshot> {
  assertPrimordials();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('SNAPSHOT_BUDGET_INVALID');
  if (result.columns.join(',') !== 'kind,table_name,value') throw new Error('SNAPSHOT_RESULT_INVALID');
  const encode = new TextEncoder();
  const actualSchema: SnapshotSchemaTable[] = [];
  const counts = new Map<string, number>();
  const rows = new Map<string, string[]>(schema.map((table) => [table.name, []]));
  let bytes = 0;
  for (const row of result.rows) {
    const [kind, name, value] = row;
    if (row.length !== 3 || typeof name !== 'string' || typeof value !== 'string') throw new Error('SNAPSHOT_RESULT_INVALID');
    bytes += encode.encode(value).byteLength;
    if (bytes > maxBytes) throw new Error('SNAPSHOT_BYTE_LIMIT');
    if (kind === 'schema') actualSchema.push({ name, sql: value });
    else if (kind === 'count') {
      const count = Number(value);
      if (!rows.has(name) || counts.has(name) || !Number.isSafeInteger(count) || count < 0) throw new Error('SNAPSHOT_COUNT_INVALID');
      counts.set(name, count);
    } else if (kind === 'row' && rows.has(name)) rows.get(name)!.push(value);
    else throw new Error('SNAPSHOT_RESULT_INVALID');
  }
  const byName = (a: SnapshotSchemaTable, b: SnapshotSchemaTable) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  if (JSON.stringify([...schema].sort(byName)) !== JSON.stringify(actualSchema.sort(byName))) throw new Error('SNAPSHOT_SCHEMA_CHANGED');
  const hash = async (text: string) => {
    const digest = await crypto.subtle.digest('SHA-256', encode.encode(text));
    assertPrimordials();
    return Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('');
  };
  const tables: ReadOnlySqlSnapshot['tables'] = [];
  for (const table of [...schema].sort(byName)) {
    const values = rows.get(table.name)!;
    if (counts.get(table.name) !== values.length) throw new Error('SNAPSHOT_TRUNCATED');
    values.sort();
    const contentSha256 = await hash(JSON.stringify(values));
    assertPrimordials();
    const schemaSha256 = await hash(table.sql);
    assertPrimordials();
    tables.push({ name: table.name, rowCount: values.length, contentSha256, schemaSha256 });
  }
  return { version: 1, scope: 'declared-sql-columns', tables, excludes: ['durable-object-kv', 'alarms', 'hidden-rowids'] };
}

export function compareReadOnlySqlSnapshots(source: ReadOnlySqlSnapshot, destination: ReadOnlySqlSnapshot): { matches: boolean; tables: Array<{ name: string; sourceRows: number | null; destinationRows: number | null; matches: boolean }> } {
  const names = [...new Set([...source.tables, ...destination.tables].map((t) => t.name))].sort();
  const tables = names.map((name) => {
    const a = source.tables.find((t) => t.name === name);
    const b = destination.tables.find((t) => t.name === name);
    return { name, sourceRows: a?.rowCount ?? null, destinationRows: b?.rowCount ?? null, matches: Boolean(a && b && a.rowCount === b.rowCount && a.contentSha256 === b.contentSha256 && a.schemaSha256 === b.schemaSha256) };
  });
  return { matches: tables.every((t) => t.matches), tables };
}
