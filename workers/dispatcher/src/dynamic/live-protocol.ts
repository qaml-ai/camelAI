/** Wire contract for the opt-in live WfP migration. Never used by the frozen shim. */
import { signMigrationRequest } from './migration-protocol';

/** Never embed the platform-wide signing key in an isolate running tenant code. */
export function deriveLiveSourceSecret(masterSecret: string, dispatchScriptName: string): Promise<string> {
  return signMigrationRequest(masterSecret, `live-source:${dispatchScriptName}`, 0);
}

export interface LiveKeyCell {
  type: 'integer' | 'real' | 'text' | 'blob' | 'null';
  value: string | number | null;
}
export interface LiveRow { key: LiveKeyCell[]; types?: Array<'null' | 'integer' | 'real' | 'text' | 'blob'>; values: unknown[]; physicalRowid?: string }
export interface LiveTable {
  name: string;
  columns: string[];
  keyColumns: string[];
  /** SQLite collations in key order; required for stable receipt range membership. */
  keyCollations?: string[];
  hasRowid: boolean;
  rowidAlias?: string;
  physicalRowidAlias?: string;
  sql: string;
}
export interface LiveSchemaObject { type: 'table' | 'index' | 'trigger' | 'view'; name: string; tblName: string; sql: string }
export interface LiveStatus {
  ok: true;
  migrationId: string;
  hexId?: string;
  schemaFingerprint: string;
  schema: LiveSchemaObject[];
  tables: LiveTable[];
  latestSeq: number;
  alarmMs: number | null;
  pendingAlarmMs?: number | null;
  userVersion?: number;
  userVersionSupported?: boolean;
  userVersionUnavailable?: 'SQLITE_AUTH';
  latestKvSeq?: number;
  sqliteSequence: Array<{ name: string; seq: number | string }>;
  fenceUntil: number;
  committed: boolean;
  tableCounts?: Record<string, number>;
  kvCount?: number;
  kvBytes?: number;
}
export interface LiveSnapshotPage {
  ok: true;
  table: string;
  rows: LiveRow[];
  nextCursor: LiveKeyCell[] | null;
  done: boolean;
  pageDigest: string;
  latestSeq: number;
}
export interface LiveChange { seq: number; table: string; key: LiveKeyCell[]; row: LiveRow | null }
export interface LiveChangesPage { ok: true; changes: LiveChange[]; nextSeq: number; latestSeq: number; done: boolean; pageDigest: string }
export const LIVE_PREFIX = '/__chiridion_live/';
export const LIVE_MAX_FENCE_MS = 5_000;

/** A fixed key range, independently read back after copy and after relevant changes. */
export interface LivePageReceipt {
  id: string;
  table: string;
  lower: LiveKeyCell[] | null;
  upper: LiveKeyCell[] | null;
  pageDigest: string;
  verifiedSeq: number;
}
export interface LivePageVerification extends LiveChangesPage {
  receipts: Array<{ id: string; pageDigest: string; rowCount: number; lower: LiveKeyCell[] | null; upper: LiveKeyCell[] | null; nextCursor: LiveKeyCell[] | null; done: boolean }>;
}
export interface LiveKvChange { seq: number; key: string; deleted: boolean; value?: unknown }
export interface LiveKvChangesPage { ok: true; changes: LiveKvChange[]; nextSeq: number; latestSeq: number; done: boolean; pageDigest: string }
