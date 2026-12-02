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

export { finishReadOnlySqlSnapshot, readOnlySnapshotQuery } from './read-only-snapshot-helpers';

export function compareReadOnlySqlSnapshots(source: ReadOnlySqlSnapshot, destination: ReadOnlySqlSnapshot): { matches: boolean; tables: Array<{ name: string; sourceRows: number | null; destinationRows: number | null; matches: boolean }> } {
  const names = [...new Set([...source.tables, ...destination.tables].map((t) => t.name))].sort();
  const tables = names.map((name) => {
    const a = source.tables.find((t) => t.name === name);
    const b = destination.tables.find((t) => t.name === name);
    return { name, sourceRows: a?.rowCount ?? null, destinationRows: b?.rowCount ?? null, matches: Boolean(a && b && a.rowCount === b.rowCount && a.contentSha256 === b.contentSha256 && a.schemaSha256 === b.schemaSha256) };
  });
  return { matches: tables.every((t) => t.matches), tables };
}
