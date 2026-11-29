import {
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
  signMigrationRequest,
} from '../../workers/dispatcher/src/dynamic/migration-protocol.ts';

export interface MigrationShard {
  dispatchScriptName: string;
  className: string;
  objectId: string;
  orgId: string;
}

type Sequence = Array<{ name: string; seq: number }>;
export interface MigrationVerification {
  startedAt: number;
  completedAt: number;
  source: {
    tableCounts: Record<string, number>;
    kvCount: number;
    sqliteSequence: Sequence;
    autoIncrementTables: string[];
    alarmMs: number | null;
  };
  target: {
    tableCounts: Record<string, number>;
    kvCount: number;
    sqliteSequence: Sequence;
    integrityOk: boolean;
    alarmMs: number | null;
  };
}

interface MigrationStatus {
  ok: boolean;
  verificationVersion?: number;
  alarmHoldVersion?: number;
  alarmHeld?: boolean;
  state: { status: string; migratedAt?: string } | null;
  checkpoint: { startedAt: number } | null;
  alarmMs: number | null;
  verification?: MigrationVerification | null;
}

interface ImportResult {
  ok: boolean;
  status: string;
  progress?: {
    tableIndex: number;
    totalTables: number;
    currentTable: string | null;
    rowsCopied: number;
    totalRows: number;
  };
}

interface RunOptions {
  origin: string;
  secret: string;
  shards: MigrationShard[];
  fresh: boolean;
  maxMinutes: number;
  /** Shared across import, verification and post-cutover probe. */
  deadline?: number;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

class RetryableError extends Error {
  constructor(message: string, readonly retryAfterMs = 0) { super(message); }
}

function retryAfterMs(value: string | null, now: number): number {
  if (!value) return 0;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(value) - now) || 0;
}

function controls(options: Pick<RunOptions, 'fetch' | 'now' | 'sleep' | 'log' | 'deadline' | 'maxMinutes'>) {
  const now = options.now ?? Date.now;
  const deadline = options.deadline ?? now() + options.maxMinutes * 60_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const remaining = () => {
    const ms = deadline - now();
    if (ms <= 0) throw new Error('Migration time budget exhausted');
    return ms;
  };
  return {
    now, remaining, fetch: options.fetch ?? globalThis.fetch, log: options.log ?? console.log,
    async backoff(attempt: number, requestedMs = 0) {
      const delay = Math.max(requestedMs, Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5)));
      const available = remaining();
      if (delay >= available) throw new Error('Migration time budget exhausted during retry backoff');
      // Keep waits short enough to remain responsive even for a long Retry-After.
      for (let left = delay; left > 0;) {
        const chunk = Math.min(left, 30_000);
        await sleep(chunk);
        left -= chunk;
        remaining();
      }
    },
  };
}

/** No raw response/error text: an upstream error must never echo migration credentials into logs. */
async function requestJson<T>(
  ctl: ReturnType<typeof controls>, secret: string, url: URL, target: string, body?: unknown,
): Promise<T> {
  const ts = ctl.now();
  const sig = await signMigrationRequest(secret, target, ts);
  const signal = AbortSignal.timeout(Math.max(1, Math.min(60_000, ctl.remaining())));
  let response: Response;
  let text: string;
  try {
    response = await ctl.fetch(url.toString(), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        [MIGRATION_TS_HEADER]: String(ts),
        [MIGRATION_SIG_HEADER]: sig,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
      redirect: 'error',
    });
    text = await response.text();
  } catch {
    throw new RetryableError(`Network failure at ${url.pathname}`);
  }
  if (!response.ok) {
    const message = `HTTP ${response.status} at ${url.pathname}`;
    // The dispatcher uses 500 both for transient faults and explicit data/configuration failures.
    // Inspect only for classification; never print a response that might echo credentials.
    if (/Migration parity mismatch|finalize\/integrity_check failed|sqlite_sequence|constraint failed|no such table|syntax error|required for migration|not configured|Missing migration identity|Fresh migration refused|Migration cancelled before cutover/i.test(text)) {
      throw new Error(`${message}: non-retryable migration data/configuration failure`);
    }
    if (response.status >= 500 || response.status === 429 || response.status === 408) {
      throw new RetryableError(message, retryAfterMs(response.headers.get('Retry-After'), ctl.now()));
    }
    throw new Error(message);
  }
  let parsed: T & { ok?: boolean };
  try { parsed = JSON.parse(text) as T & { ok?: boolean }; }
  catch { throw new Error(`Invalid JSON at ${url.pathname}`); }
  if (!parsed || parsed.ok !== true) throw new Error(`Non-success response at ${url.pathname}`);
  return parsed;
}

/** Capability check used before installing the WfP shim; this performs reads only. */
export async function checkMigrationVerificationSupport(options: RunOptions): Promise<void> {
  const ctl = controls(options);
  if (!options.secret) throw new Error('MIGRATION_HMAC_SECRET (or TOKEN_SIGNING_SECRET) is required');
  for (const shard of options.shards) {
    const url = new URL('/__chiridion_migrate/status', options.origin);
    for (const key of ['dispatchScriptName', 'className', 'objectId'] as const) url.searchParams.set(key, shard[key]);
    for (let attempt = 0;; attempt += 1) {
      try {
        const status = await requestJson<MigrationStatus>(ctl, options.secret, url,
          `status:${shard.dispatchScriptName}:${shard.className}:${shard.objectId}`);
        if (status.verificationVersion !== 1 || status.alarmHoldVersion !== 1) {
          throw new Error('Dispatcher lacks migration verification support; deploy it before migrating');
        }
        break;
      } catch (error) {
        if (!(error instanceof RetryableError)) throw error;
        ctl.log(`Verification preflight retry: ${error.message}`);
        await ctl.backoff(attempt, error.retryAfterMs);
      }
    }
  }
}

/** Release alarms only after routing is live; cancel the holds when restoring WfP on abort. */
export async function finishMigrationAlarmHolds(options: RunOptions, action: 'release' | 'cancel'): Promise<void> {
  const ctl = controls(options);
  for (const shard of options.shards) {
    const url = new URL('/__chiridion_migrate/alarm-hold', options.origin);
    for (const key of ['dispatchScriptName', 'className', 'objectId'] as const) url.searchParams.set(key, shard[key]);
    // Cleanup is idempotent. Its errors remain explicit so an operator can retry an interrupted handoff.
    for (let attempt = 0;; attempt += 1) {
      try {
        await requestJson(ctl, options.secret, url,
          `alarm-hold:${shard.dispatchScriptName}:${shard.className}:${shard.objectId}`, { action });
        break;
      } catch (error) {
        if (!(error instanceof RetryableError)) throw error;
        await ctl.backoff(attempt, error.retryAfterMs);
      }
    }
  }
}

/** Validate durable completion evidence. Missing fields fail closed (including older dispatchers). */
export function verifyMigrationStatus(status: MigrationStatus, log: (line: string) => void): void {
  const receipt = status.verification;
  if (status.verificationVersion !== 1 || !receipt) {
    throw new Error('Dispatcher lacks migration verification evidence; deploy verification support before retrying');
  }
  if (!['migrated', 'empty'].includes(status.state?.status ?? '') || status.checkpoint !== null) {
    throw new Error('Shard is not durably complete');
  }
  const { source, target } = receipt;
  if (!source || !target || !source.tableCounts || !target.tableCounts ||
      !Array.isArray(source.sqliteSequence) || !Array.isArray(target.sqliteSequence) ||
      !Array.isArray(source.autoIncrementTables) || !Number.isFinite(receipt.startedAt) ||
      !Number.isFinite(receipt.completedAt) || receipt.completedAt < receipt.startedAt) {
    throw new Error('Incomplete migration verification evidence');
  }
  const problems: string[] = [];
  log('TABLE | FROZEN | COPIED | RESULT');
  const tables = new Set([...Object.keys(source.tableCounts), ...Object.keys(target.tableCounts)]);
  for (const table of tables) {
    const expected = source.tableCounts[table];
    const actual = target.tableCounts[table];
    const ok = Number.isSafeInteger(expected) && expected! >= 0 && expected === actual;
    log(`${table} | ${expected ?? '?'} | ${actual ?? '?'} | ${ok ? 'OK' : 'FAIL'}`);
    if (!ok) problems.push(`table count mismatch: ${table}`);
  }
  if (!Number.isSafeInteger(source.kvCount) || source.kvCount < 0 || source.kvCount !== target.kvCount) {
    problems.push('KV count mismatch');
  }
  if (target.integrityOk !== true) problems.push('integrity check failed');
  const sourceSeq = new Map(source.sqliteSequence.map((entry) => [entry.name, entry.seq]));
  const targetSeq = new Map(target.sqliteSequence.map((entry) => [entry.name, entry.seq]));
  if (sourceSeq.size !== source.sqliteSequence.length || targetSeq.size !== target.sqliteSequence.length) {
    problems.push('duplicate sqlite_sequence entries');
  }
  for (const table of new Set([...source.autoIncrementTables, ...sourceSeq.keys(), ...targetSeq.keys()])) {
    const expected = sourceSeq.get(table);
    const actual = targetSeq.get(table);
    if (!Number.isSafeInteger(expected) || expected! < 0 || expected !== actual) {
      problems.push(`sqlite_sequence mismatch or missing entry: ${table}`);
    }
  }
  if (source.alarmMs !== null) {
    // Past-due alarms are deliberately rescheduled; compare the recorded restore time and live alarm.
    if (status.alarmHeld !== true || !Number.isFinite(source.alarmMs) || !Number.isFinite(target.alarmMs) ||
        target.alarmMs! < source.alarmMs || status.alarmMs !== target.alarmMs) {
      problems.push('source alarm was not restored or is no longer scheduled');
    }
  } else if (target.alarmMs !== null || status.alarmMs !== null) {
    problems.push('unexpected target alarm');
  }
  log(`KV ${target.kvCount}/${source.kvCount}; integrity ${target.integrityOk === true ? 'OK' : 'FAIL'}; ` +
    `sequences ${targetSeq.size}/${source.autoIncrementTables.length}; alarm ${status.alarmMs ?? 'none'}`);
  if (problems.length) throw new Error(`Verification failed: ${problems.join('; ')}`);
}

/** All shards verify before returning: the caller owns the WfP restore and cutover boundary. */
export async function importAndVerifyShards(options: RunOptions): Promise<ImportResult[]> {
  const ctl = controls(options);
  const statuses = new Map<MigrationShard, MigrationStatus>();
  const statusUrl = (shard: MigrationShard) => {
    const url = new URL('/__chiridion_migrate/status', options.origin);
    for (const key of ['dispatchScriptName', 'className', 'objectId'] as const) url.searchParams.set(key, shard[key]);
    return url;
  };
  const readStatus = async (shard: MigrationShard): Promise<MigrationStatus> => {
    for (let attempt = 0;; attempt += 1) {
      try {
        return await requestJson<MigrationStatus>(ctl, options.secret, statusUrl(shard),
          `status:${shard.dispatchScriptName}:${shard.className}:${shard.objectId}`);
      } catch (error) {
        if (!(error instanceof RetryableError)) throw error;
        ctl.log(`${shard.className}:${shard.objectId} status retry: ${error.message}`);
        await ctl.backoff(attempt, error.retryAfterMs);
      }
    }
  };
  // Check every shard first so an older dispatcher is rejected before starting an import.
  for (const shard of options.shards) {
    const status = await readStatus(shard);
    if (status.verificationVersion !== 1 || status.alarmHoldVersion !== 1) {
      throw new Error('Dispatcher lacks migration verification support; deploy it before migrating');
    }
    statuses.set(shard, status);
  }
  const results: ImportResult[] = [];
  const generations = new Map<MigrationShard, number>();
  for (const shard of options.shards) {
    const baseline = statuses.get(shard)!;
    const previousStarts = new Set([baseline.checkpoint?.startedAt, baseline.verification?.startedAt]);
    const provesFresh = (status: MigrationStatus) => {
      const start = status.checkpoint?.startedAt ?? status.verification?.startedAt;
      if (!Number.isFinite(start) || previousStarts.has(start)) return false;
      generations.set(shard, start!);
      return true;
    };
    let first = true;
    let freshProved = !options.fresh;
    let attempt = 0;
    for (;;) {
      let result: ImportResult;
      const force = first && options.fresh;
      first = false; // Never send force twice, even if the response is lost.
      try {
        result = await requestJson<ImportResult>(ctl, options.secret,
          new URL('/__chiridion_migrate/import', options.origin), '/__chiridion_migrate/import',
          { ...shard, budgetMs: 20_000, holdAlarmUntilCutover: true, ...(force ? { force: true } : {}) });
      } catch (error) {
        if (!(error instanceof RetryableError)) throw error;
        if (force) {
          // Without an acknowledged forced call, even a changed checkpoint might belong to
          // an older in-flight import. There is no request-generation token in this protocol.
          throw new Error('Forced import was not acknowledged; refusing an ambiguous stale resume. Re-run with --fresh.');
        }
        ctl.log(`${shard.className}:${shard.objectId} import retry: ${error.message}`);
        await ctl.backoff(attempt++, error.retryAfterMs);
        continue;
      }
      attempt = 0;
      const p = result.progress;
      ctl.log(`${shard.className}:${shard.objectId} ${result.status}` + (p
        ? ` table ${Math.min(p.tableIndex + 1, p.totalTables)}/${p.totalTables} ${p.currentTable ?? ''}` +
          ` rows ${p.rowsCopied}/${p.totalRows}` : ''));
      if (!freshProved) {
        freshProved = provesFresh(await readStatus(shard));
        if (!freshProved) throw new Error('Forced import reused an old checkpoint; refusing cutover');
      }
      if (result.status === 'in_progress' || result.status === 'partial') continue;
      if (!['migrated', 'empty', 'already_migrated'].includes(result.status)) {
        throw new Error(`Unexpected import status: ${String(result.status).slice(0, 80)}`);
      }
      const status = await readStatus(shard);
      if (options.fresh && status.verification?.startedAt !== generations.get(shard)) {
        throw new Error('Migration generation changed before verification; refusing cutover');
      }
      ctl.log(`VERIFY ${shard.className}:${shard.objectId}`);
      verifyMigrationStatus(status, ctl.log);
      results.push(result);
      break;
    }
  }
  // Recheck early shards immediately before cutover, including their live alarms.
  for (const shard of options.shards) {
    const status = await readStatus(shard);
    if (options.fresh && status.verification?.startedAt !== generations.get(shard)) {
      throw new Error('Migration generation changed before cutover');
    }
    ctl.log(`VERIFY before cutover ${shard.className}:${shard.objectId}`);
    verifyMigrationStatus(status, ctl.log);
  }
  ctl.remaining();
  ctl.log(`VERIFIED ${results.length}/${options.shards.length} shards; cutover permitted`);
  return results;
}

export async function pollMigratedApp(
  url: string, options: Pick<RunOptions, 'maxMinutes' | 'deadline' | 'fetch' | 'now' | 'sleep' | 'log'>,
): Promise<{ status: number; latencyMs: number }> {
  const ctl = controls(options);
  for (let attempt = 0;; attempt += 1) {
    const started = ctl.now();
    let response: Response;
    try {
      response = await ctl.fetch(url, { signal: AbortSignal.timeout(Math.max(1, Math.min(30_000, ctl.remaining()))), redirect: 'manual' });
    } catch {
      ctl.log('APP network failure; retrying');
      await ctl.backoff(attempt);
      continue;
    }
    const latencyMs = ctl.now() - started;
    ctl.log(`APP HTTP ${response.status} ${latencyMs}ms ${url}`);
    await response.body?.cancel();
    if (response.status < 500) return { status: response.status, latencyMs };
    await ctl.backoff(attempt, retryAfterMs(response.headers.get('Retry-After'), ctl.now()));
  }
}
