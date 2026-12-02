import { sha256HexString } from './migration-protocol';
import type { LiveKeyCell, LiveRow, LiveTable, LivePageReceipt, LivePageVerification } from './live-protocol';

interface SourceStatus {
  migrationId: string;
  schemaFingerprint: string;
  schema: Array<{ type: string; name: string; sql: string }>;
  tables: LiveTable[];
  latestSeq: number;
  hexId?: string;
  alarmMs: number | null;
  sqliteSequence: Array<{ name: string; seq: number | string }>;
  fenceUntil?: number;
  tableCounts?: Record<string, number>;
  kvCount?: number;
  kvBytes?: number;
  latestKvSeq?: number;
  userVersion?: number;
}
interface SnapshotPage { rows: LiveRow[]; nextCursor: LiveKeyCell[] | null; done: boolean; pageDigest: string; latestSeq: number }
interface Change { seq: number; table: string; key: LiveKeyCell[]; row: LiveRow | null }
interface ChangesPage { changes: Change[]; nextSeq: number; latestSeq: number; done: boolean; pageDigest: string }
interface KvPage { entries: Array<{ key: string; value: unknown }>; nextAfterKey: string | null; done: boolean; latestSeq: number; pageDigest: string }
interface KvChange { seq: number; key: string; deleted: boolean; value?: unknown }
interface KvChangesPage { changes: KvChange[]; nextSeq: number; latestSeq: number; done: boolean; pageDigest: string }
interface ReceiptChunk { id: string; pageDigest: string; rowCount: number; nextCursor: LiveKeyCell[] | null; done: boolean; lower: LiveKeyCell[] | null; upper: LiveKeyCell[] | null }
interface ReceiptPage extends ChangesPage { receipts: ReceiptChunk[] }
interface ReceiptCursor { id: string; after: LiveKeyCell[] | null; digest: string }

export interface LiveImportCheckpoint {
  migrationId: string;
  source: SourceStatus;
  phase: 'copying' | 'catching_up' | 'caught_up' | 'verified' | 'committed' | 'failed' | 'aborted';
  tableIndex: number;
  after: LiveKeyCell[] | null;
  afterSeq: number;
  latestSeq: number;
  rowsCopied: number;
  changesApplied: number;
  startedAt: number;
  updatedAt: number;
  /** Hash chains of source pages independently read back from the destination. Not a whole-table scan. */
  tableDigests: Record<string, string>;
  receipts: LivePageReceipt[];
  verifiedSeq: number;
  countsReady: boolean;
  kvBulkDone: boolean;
  kvAfterKey: string | null;
  afterKvSeq: number;
  latestKvSeq: number;
  kvChangesApplied: number;
  kvCopyMs: number;
  kvCopyBytes: number;
  kvCopyKeys: number;
  kvTailEstimatedMs?: number;
  receiptVerification?: ReceiptCursor[];
  needsResume?: boolean;
  error?: string;
  verifiedAt?: number;
  fenceDurationMs?: number;
  drainDurationMs?: number;
  verificationRowsScanned?: number;
  verificationScanMs?: number;
  kvCount?: number;
  kvBytes?: number;
}

/** IO is injected so the same state machine runs in the supervisor and synthetic tests. */
export interface LiveImportIO {
  load(): Promise<LiveImportCheckpoint | undefined>;
  save(checkpoint: LiveImportCheckpoint): Promise<void>;
  source<T>(action: string, query?: Record<string, string>, body?: Record<string, unknown>): Promise<T>;
  target<T>(action: string, body: Record<string, unknown>): Promise<T>;
  now?(): number;
}

export interface LiveImportProgress {
  migrationId: string;
  status: LiveImportCheckpoint['phase'];
  tableIndex: number;
  totalTables: number;
  rowsCopied: number;
  changesApplied: number;
  afterSeq: number;
  latestSeq: number;
  backlog: number;
  elapsedMs: number;
  rowsPerSecond: number;
  tableDigests: Record<string, string>;
  fenceDurationMs?: number;
  drainDurationMs?: number;
  verificationRowsScanned?: number;
  verificationScanMs?: number;
  kvCount?: number;
  kvBytes?: number;
  error?: string;
  kvChangesApplied?: number;
  kvBacklog?: number;
  kvTailEstimatedMs?: number;
}

/** Live copying never changes routing. Cutover needs a separate durable ownership protocol. */
export class LiveMigrationCoordinator {
  constructor(private readonly io: LiveImportIO) {}
  private now(): number { return this.io.now?.() ?? Date.now(); }
  private async required(migrationId: string): Promise<LiveImportCheckpoint> {
    const cp = await this.io.load();
    if (!cp || cp.migrationId !== migrationId) throw new Error('Missing or stale live migration generation');
    if (cp.phase === 'failed' || cp.phase === 'aborted') throw new Error(`Live migration ${cp.phase}; start a new generation with force`);
    return cp;
  }
  private progress(cp: LiveImportCheckpoint): LiveImportProgress {
    const elapsedMs = Math.max(0, this.now() - cp.startedAt);
    return {
      migrationId: cp.migrationId, status: cp.phase, tableIndex: cp.tableIndex,
      totalTables: cp.source.tables.length, rowsCopied: cp.rowsCopied, changesApplied: cp.changesApplied,
      afterSeq: cp.afterSeq, latestSeq: cp.latestSeq, backlog: Math.max(0, cp.latestSeq - cp.afterSeq),
      elapsedMs, rowsPerSecond: elapsedMs ? Math.round(cp.rowsCopied * 1000 / elapsedMs) : 0,
      tableDigests: cp.tableDigests, fenceDurationMs: cp.fenceDurationMs, drainDurationMs: cp.drainDurationMs,
      verificationRowsScanned: cp.verificationRowsScanned, verificationScanMs: cp.verificationScanMs,
      kvCount: cp.kvCount, kvBytes: cp.kvBytes, error: cp.error,
      kvChangesApplied: cp.kvChangesApplied, kvBacklog: Math.max(0, cp.latestKvSeq - cp.afterKvSeq), kvTailEstimatedMs: cp.kvTailEstimatedMs,
    };
  }
  private async sourceStatus(cp: LiveImportCheckpoint, counts = false): Promise<SourceStatus> {
    const status = await this.io.source<SourceStatus>('status', {
      migrationId: cp.migrationId, ...(counts ? { counts: '1' } : {}),
    });
    if (status.migrationId !== cp.migrationId || status.schemaFingerprint !== cp.source.schemaFingerprint) {
      throw new Error('Source schema or migration generation changed during live copy');
    }
    cp.latestSeq = status.latestSeq;
    return status;
  }
  private async compare(sourceDigest: string, destinationDigest: string): Promise<void> {
    if (!sourceDigest || destinationDigest !== sourceDigest) throw new Error('Live migration page digest mismatch');
  }
  private async receipt(cp: LiveImportCheckpoint, table: string, pageDigest: string): Promise<void> {
    cp.tableDigests[table] = await sha256HexString(`${cp.tableDigests[table] ?? 'live-v1'}:${pageDigest}`);
  }
  private integrityFailure(message: string): boolean {
    return /digest|count mismatch|schema|invalid|unknown|unsupported|constraint|forbidden|403/i.test(message);
  }
  private async fail(cp: LiveImportCheckpoint, error: unknown): Promise<never> {
    cp.phase = 'failed'; cp.error = error instanceof Error ? error.message : String(error); cp.updatedAt = this.now();
    await this.io.save(cp);
    throw error;
  }
  async start(migrationId: string, force: boolean): Promise<LiveImportProgress> {
    if (!force || !migrationId) throw new Error('A fresh live migration requires force:true and migrationId');
    const old = await this.io.load();
    if (old?.migrationId === migrationId) return this.progress(old);
    const started = await this.io.source<SourceStatus>('track-start', {}, { migrationId, force: true });
    if (started.migrationId !== migrationId) throw new Error('Invalid live source handshake');
    const source = await this.io.source<SourceStatus>('status', { migrationId, counts: '1' });
    if (source.migrationId !== migrationId || !source.schemaFingerprint) throw new Error('Invalid live source handshake');
    await this.io.target('schema', { schema: source.schema });
    const cp: LiveImportCheckpoint = {
      migrationId, source, phase: 'copying', tableIndex: 0, after: null, afterSeq: 0,
      latestSeq: source.latestSeq, rowsCopied: 0, changesApplied: 0,
      startedAt: this.now(), updatedAt: this.now(), tableDigests: {}, receipts: [], verifiedSeq: 0, countsReady: false,
      kvBulkDone: false, kvAfterKey: null, afterKvSeq: 0, latestKvSeq: source.latestKvSeq ?? 0, kvChangesApplied: 0, kvCopyMs: 0, kvCopyBytes: 0, kvCopyKeys: 0,
    };
    await this.io.save(cp);
    return this.progress(cp);
  }
  async status(migrationId: string): Promise<LiveImportProgress> {
    const cp = await this.io.load();
    if (!cp || cp.migrationId !== migrationId) throw new Error('Missing or stale live migration generation');
    return this.progress(cp);
  }
  private async applyChanges(cp: LiveImportCheckpoint, page: ChangesPage, fenced = false): Promise<boolean> {
    if (!Number.isSafeInteger(page.nextSeq) || !Number.isSafeInteger(page.latestSeq) ||
      page.nextSeq < cp.afterSeq || page.latestSeq < page.nextSeq ||
      (page.changes.length > 0 && page.changes[page.changes.length - 1].seq !== page.nextSeq) ||
      page.changes.some((c, i) => !Number.isSafeInteger(c.seq) || c.seq <= cp.afterSeq || (i > 0 && c.seq <= page.changes[i - 1].seq))) {
      throw new Error('Invalid live change sequence');
    }
    if (page.changes.length) {
      const result = await this.io.target<{ pageDigest: string }>('changes', { tables: cp.source.tables, changes: page.changes, fenced });
      const expected = await sha256HexString(JSON.stringify(page.changes));
      await this.compare(expected, page.pageDigest); await this.compare(expected, result.pageDigest);
      for (const table of new Set(page.changes.map(c => c.table))) {
        await this.receipt(cp, table, await sha256HexString(JSON.stringify(page.changes.filter(c => c.table === table))));
      }
    } else if (page.nextSeq !== cp.afterSeq) throw new Error('Source skipped live changes');
    cp.afterSeq = page.nextSeq; cp.latestSeq = page.latestSeq; cp.changesApplied += page.changes.length;
    return page.done && cp.afterSeq === cp.latestSeq;
  }
  private async replay(cp: LiveImportCheckpoint, limit: number, fenced = false): Promise<boolean> {
    return this.applyChanges(cp, await this.io.source<ChangesPage>('changes', {
      migrationId: cp.migrationId, afterSeq: String(cp.afterSeq), limit: String(limit),
    }), fenced);
  }
  private async replayKv(cp: LiveImportCheckpoint, limit = 256): Promise<boolean> {
    const began = this.now();
    const page = await this.io.source<KvChangesPage>('kv-changes', {
      migrationId: cp.migrationId, afterSeq: String(cp.afterKvSeq), limit: String(limit),
    });
    if (!Number.isSafeInteger(page.nextSeq) || !Number.isSafeInteger(page.latestSeq) || page.nextSeq < cp.afterKvSeq || page.nextSeq > page.latestSeq ||
      page.changes.some((c, i) => !Number.isSafeInteger(c.seq) || c.seq <= cp.afterKvSeq || (i > 0 && c.seq <= page.changes[i - 1].seq)) ||
      (page.changes.length ? page.changes.at(-1)!.seq !== page.nextSeq : page.nextSeq !== cp.afterKvSeq)) throw new Error('Invalid live KV sequence');
    const expected = await sha256HexString(JSON.stringify(page.changes));
    await this.compare(expected, page.pageDigest);
    if (page.changes.length) {
      const result = await this.io.target<{pageDigest: string}>('kv-changes', {changes: page.changes});
      await this.compare(expected, result.pageDigest);
      cp.kvCopyMs += Math.max(1, this.now() - began);
      cp.kvCopyKeys += page.changes.length;
      cp.kvCopyBytes += new TextEncoder().encode(JSON.stringify(page.changes)).byteLength;
    }
    cp.afterKvSeq = page.nextSeq; cp.latestKvSeq = page.latestSeq; cp.kvChangesApplied += page.changes.length;
    return page.done && cp.afterKvSeq === cp.latestKvSeq;
  }
  /** Each bounded range check includes its source change tail from the same
   * snapshot. Continuous writers therefore cannot force a quiescence retry. */
  private async verifyDirtyPages(cp: LiveImportCheckpoint, deadline = this.now() + 20_000): Promise<boolean> {
    if (!cp.receiptVerification) {
      const {dirty} = await this.io.target<{dirty: string[]}>('receipt-status', {});
      cp.receiptVerification = dirty.map(id => ({id, after: null, digest: 'live-range-v2'}));
    }
    while (cp.receiptVerification.length) {
      const pending: ReceiptCursor[] = cp.receiptVerification.slice(0, 8);
      const pages: Array<LivePageReceipt & {after: LiveKeyCell[] | null}> = pending.map(item => {
        const receipt = cp.receipts.find(r => r.id === item.id);
        if (!receipt) throw new Error('Unknown dirty live page receipt');
        return {...receipt, after: item.after};
      });
      const expected: ReceiptPage = await this.io.source<ReceiptPage>('verify-pages', {}, {
        migrationId: cp.migrationId, afterSeq: cp.afterSeq, pages, limit: 1024,
      });
      if (!await this.applyChanges(cp, expected)) {
        if (this.now() >= deadline) return false;
        continue;
      }
      if (expected.receipts.length > pages.length || new Set(expected.receipts.map(r => r.id)).size !== expected.receipts.length) throw new Error('Invalid live receipt chunks');
      if (!expected.receipts.length) {
        if (!expected.changes.length) throw new Error('Live receipt verification made no progress');
        if (this.now() >= deadline) return false;
        continue;
      }
      const exactRanges = expected.receipts.map(chunk => {
        const original = pages.find(page => page.id === chunk.id);
        if (!original) throw new Error('Unexpected live receipt chunk');
        return {...original, lower: chunk.lower, upper: chunk.upper};
      });
      const actual = await this.io.target<LivePageVerification>('verify-pages', {tables: cp.source.tables, pages: exactRanges});
      for (const chunk of expected.receipts) {
        const result = actual.receipts.find(r => r.id === chunk.id);
        if (!result || result.rowCount !== chunk.rowCount) throw new Error('Live migration page receipt count mismatch');
        await this.compare(chunk.pageDigest, result.pageDigest);
        const item = cp.receiptVerification.find(r => r.id === chunk.id)!;
        item.digest = await sha256HexString(item.digest + ':' + chunk.pageDigest);
        if (chunk.done) {
          const receipt = cp.receipts.find(r => r.id === chunk.id)!;
          receipt.pageDigest = item.digest; receipt.verifiedSeq = cp.afterSeq;
          await this.io.target('receipt-verified', {receipts: [receipt]});
          cp.receiptVerification = cp.receiptVerification.filter(r => r.id !== chunk.id);
        } else {
          if (!chunk.nextCursor || JSON.stringify(chunk.nextCursor) === JSON.stringify(item.after)) throw new Error('Live receipt cursor did not advance');
          item.after = chunk.nextCursor;
        }
      }
      if (this.now() >= deadline && cp.receiptVerification.length) return false;
    }
    // Changes applied after an earlier chunk was checked were independently
    // read back. Clear their derived dirty flags, retaining unverified raw writes.
    const {externalDirty} = await this.io.target<{externalDirty: string[]}>('receipt-verified', {receipts: [], clearSourceDirty: true});
    if (externalDirty.length) {
      cp.receiptVerification = externalDirty.map(id => ({id, after: null, digest: 'live-range-v2'}));
      return false;
    }
    cp.receiptVerification = undefined; cp.verifiedSeq = cp.afterSeq;
    return true;
  }
  async step(migrationId: string, options: { budgetMs?: number; pageSize?: number } = {}): Promise<LiveImportProgress> {
    const cp = await this.required(migrationId);
    if (cp.phase === 'committed') return this.progress(cp);
    if (cp.phase === 'verified') {
      // A rehearsal releases the source and leaves customer triggers installed
      // on the destination. Reopen its existing copy before accepting new
      // changes; the same generation and receipts remain valid.
      cp.phase = 'catching_up'; cp.needsResume = true; cp.countsReady = false;
    }
    const deadline = this.now() + Math.min(20_000, Math.max(1, options.budgetMs ?? 10_000));
    const limit = Math.min(10_000, Math.max(1, Math.trunc(options.pageSize ?? 5_000)));
    try {
      if (cp.needsResume) {
        await this.io.target('resume', {schema: cp.source.schema, tables: cp.source.tables, receipts: cp.receipts});
        cp.needsResume = false; cp.error = undefined; cp.receiptVerification = undefined;
      }
      await this.sourceStatus(cp);
      do {
        if (cp.tableIndex < cp.source.tables.length) {
          const table = cp.source.tables[cp.tableIndex];
          const page: SnapshotPage = await this.io.source<SnapshotPage>('snapshot-page', {
            migrationId, table: table.name, limit: String(limit), ...(cp.after ? { after: JSON.stringify(cp.after) } : {}),
          });
          const receipt: LivePageReceipt = {
            id: String(cp.receipts.length), table: table.name,
            lower: cp.after, upper: page.done ? null : page.nextCursor,
            pageDigest: page.pageDigest, verifiedSeq: page.latestSeq,
          };
          // Even an empty table needs a receipt spanning its complete key space.
          const result = await this.io.target<{ pageDigest: string }>('rows', { table, rows: page.rows, receipt });
          const expected = await sha256HexString(JSON.stringify(page.rows));
          await this.compare(expected, page.pageDigest); await this.compare(expected, result.pageDigest);
          await this.receipt(cp, table.name, expected);
          cp.receipts.push(receipt);
          if (!page.done && (!page.nextCursor || JSON.stringify(cp.after) === JSON.stringify(page.nextCursor))) {
            throw new Error('Live snapshot cursor did not advance');
          }
          cp.rowsCopied += page.rows.length; cp.after = page.nextCursor;
          if (page.done) { cp.tableIndex++; cp.after = null; }
          cp.phase = cp.tableIndex === cp.source.tables.length ? 'catching_up' : 'copying';
        } else if (!cp.kvBulkDone) {
          const began = this.now();
          const page = await this.io.source<KvPage>('kv-page', {migrationId, limit: '256', ...(cp.kvAfterKey ? {afterKey: cp.kvAfterKey} : {})});
          const result = await this.io.target<{pageDigest: string}>('kv', {entries: page.entries});
          const expected = await sha256HexString(JSON.stringify(page.entries));
          await this.compare(expected, page.pageDigest); await this.compare(expected, result.pageDigest);
          cp.kvCopyMs += Math.max(1, this.now() - began); cp.kvCopyKeys += page.entries.length; cp.kvCopyBytes += new TextEncoder().encode(JSON.stringify(page.entries)).byteLength;
          cp.latestKvSeq = page.latestSeq;
          if (!page.done && (!page.nextAfterKey || page.nextAfterKey === cp.kvAfterKey)) throw new Error('Live KV cursor did not advance');
          cp.kvAfterKey = page.nextAfterKey; cp.kvBulkDone = page.done;
          cp.phase = 'catching_up';
        } else {
          const replayed = await this.replay(cp, limit);
          const kvCaughtUp = await this.replayKv(cp);
          const caughtUp = replayed && kvCaughtUp && await this.verifyDirtyPages(cp, deadline);
          cp.phase = caughtUp ? 'caught_up' : 'catching_up';
          if (caughtUp) {
            // Secondary indexes can scan all rows. Build them while WfP serves.
            await this.io.target('prepare', { schema: cp.source.schema });
            await this.io.target('counts-cache', { tables: cp.source.tables });
            cp.countsReady = true;
            // Advance source cardinality accounting before fencing too, so its
            // final count validation only visits the final change tail.
            const accounted = await this.sourceStatus(cp, true);
            cp.kvCount = accounted.kvCount; cp.kvBytes = accounted.kvBytes;
            cp.latestKvSeq = accounted.latestKvSeq ?? cp.latestKvSeq;
          }
        }
        cp.updatedAt = this.now(); await this.io.save(cp);
        if (cp.phase === 'caught_up') break;
      } while (this.now() < deadline);
      return this.progress(cp);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.integrityFailure(message)) return await this.fail(cp, error);
      cp.error = message; cp.needsResume = true; cp.updatedAt = this.now();
      await this.io.save(cp); throw error;
    }
  }
  /** Page receipts cover unchanged rows; the fence verifies only the final change tail. */
  async verify(migrationId: string, options: {
    fenceMs?: number;
    onVerified?: (checkpoint: LiveImportCheckpoint, deadline: number) => Promise<{ committed: true }>;
  } = {}): Promise<LiveImportProgress> {
    let cp = await this.required(migrationId);
    if (cp.phase === 'committed' || (cp.phase === 'verified' && !options.onVerified)) return this.progress(cp);
    if (cp.phase === 'verified') {
      // Switching after a successful rehearsal must include writes made since
      // its fence was released, rather than treating the rehearsal as a commit.
      const resumed = await this.step(migrationId);
      if (resumed.status !== 'caught_up') return resumed;
      cp = await this.required(migrationId);
    }
    if (cp.phase !== 'caught_up' || !cp.countsReady) throw new Error('Catch up before fenced verification');
    // Privileged destination writes also invalidate receipts. Resolve these
    // before the lease starts; no page or whole-table scan is allowed inside it.
    if (!await this.verifyDirtyPages(cp)) throw new Error('Source advanced; catch up before fenced verification');
    // Receipt bookkeeping is retained for crash recovery. The fenced path
    // bypasses it and reads only the new change tail.
    const ttlMs = Math.min(5_000, Math.max(1, options.fenceMs ?? 5_000));
    const tail = await this.io.source<{pendingCount: number; pendingBytes: number; latestSeq: number}>('kv-tail-stats', {migrationId, afterSeq: String(cp.afterKvSeq)});
    // Do not turn a short setup burst into a fictitious sustained workload:
    // projecting over one lease needs at least one lease of observation. The
    // source admission gate drains before starting that lease, so this is a
    // conservative allowance for writes arriving before the gate closes.
    const elapsed = Math.max(ttlMs, this.now() - cp.startedAt);
    const mutationsPerMs = Math.max(0, tail.latestSeq - (cp.source.latestKvSeq ?? 0)) / elapsed;
    const allowanceKeys = mutationsPerMs * ttlMs;
    const meanBytes = cp.kvCount ? (cp.kvBytes ?? 0) / cp.kvCount : 0;
    const projectedKeys = tail.pendingCount + allowanceKeys;
    const projectedBytes = tail.pendingBytes + allowanceKeys * meanBytes;
    cp.kvTailEstimatedMs = Math.max(
      projectedKeys ? projectedKeys * cp.kvCopyMs / Math.max(1, cp.kvCopyKeys) : 0,
      projectedBytes ? projectedBytes * cp.kvCopyMs / Math.max(1, cp.kvCopyBytes) : 0,
    );
    if (cp.kvTailEstimatedMs > ttlMs / 4) {
      cp.updatedAt = this.now(); await this.io.save(cp);
      throw new Error('Projected KV change tail exceeds the fence budget; catch up before switching');
    }
    await this.io.target('retire-receipts', {});
    const began = this.now();
    let fenceBegan: number | undefined;
    let fenceAttempted = false;
    let committed = false;
    const changesBefore = cp.changesApplied;
    try {
      fenceAttempted = true;
      const fence = await this.io.source<{ fenceUntil: number; fenceStartedAt?: number }>('fence', {}, { migrationId, ttlMs });
      const deadline = fence.fenceUntil;
      fenceBegan = fence.fenceStartedAt ?? deadline - ttlMs;
      cp.drainDurationMs = Math.max(0, fenceBegan - began);
      const checkTime = () => { if (!Number.isFinite(deadline) || this.now() >= deadline) throw new Error('Live verification fence expired; source remains authoritative'); };
      checkTime();
      while (!await this.replay(cp, 5_000, true)) checkTime();
      cp.verificationRowsScanned = cp.changesApplied - changesBefore;
      cp.verificationScanMs = this.now() - fenceBegan;
      checkTime();
      while (!await this.replayKv(cp)) checkTime();
      checkTime();
      const target = await this.io.target<{ tableCounts: Record<string, number>; kvCount: number }>('counts-cached', {});
      checkTime();
      const after = await this.sourceStatus(cp, true); checkTime();
      if (!after.fenceUntil || after.fenceUntil < deadline) throw new Error('Live verification fence expired; source remains authoritative');
      if (!after.tableCounts || after.latestSeq !== cp.afterSeq ||
        cp.source.tables.some(t => target.tableCounts[t.name] !== after.tableCounts?.[t.name]) ||
        (after.latestKvSeq !== undefined && after.latestKvSeq !== cp.afterKvSeq) ||
        (after.kvCount !== undefined && after.kvCount !== target.kvCount)) {
        throw new Error('Live migration final count mismatch');
      }
      // Trigger DDL and sequence metadata are bounded by schema size, never rows.
      await this.io.target('finalize', { schema: cp.source.schema, sqliteSequence: after.sqliteSequence, userVersion: after.userVersion });
      checkTime();
      cp.source = after;
      cp.verifiedSeq = cp.afterSeq;
      cp.phase = 'verified'; cp.verifiedAt = this.now();
      cp.kvCount = target.kvCount; cp.kvBytes = after.kvBytes;
      if (options.onVerified) { committed = (await options.onVerified(cp, deadline)).committed; cp.phase = 'committed'; }
      cp.fenceDurationMs = this.now() - fenceBegan; cp.updatedAt = this.now();
      return this.progress(cp);
    } catch (error) {
      cp.fenceDurationMs = fenceBegan === undefined ? 0 : this.now() - fenceBegan;
      if (fenceBegan === undefined) cp.drainDurationMs = this.now() - began;
      cp.error = error instanceof Error ? error.message : String(error);
      const integrityFailure = this.integrityFailure(cp.error);
      cp.phase = integrityFailure ? 'failed' : 'catching_up';
      cp.needsResume = !integrityFailure; cp.updatedAt = this.now();
      throw error;
    } finally {
      // Source unfence reconciles durable ownership before reopening writes if
      // a callback failed after the routing commit but before acknowledgement.
      try {
        if (fenceAttempted && !committed) await this.io.source('unfence', {}, { migrationId });
      } finally {
        // The checkpoint includes all page receipts. Persist it only after the
        // source has reopened or durable ownership has committed.
        await this.io.save(cp);
      }
    }
  }
  async abort(migrationId: string): Promise<LiveImportProgress> {
    const cp = await this.io.load();
    if (!cp || cp.migrationId !== migrationId) throw new Error('Missing or stale live migration generation');
    await this.io.source('track-stop', {}, { migrationId });
    cp.phase = 'aborted'; cp.updatedAt = this.now(); await this.io.save(cp);
    return this.progress(cp);
  }
}
