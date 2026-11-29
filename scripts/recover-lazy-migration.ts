#!/usr/bin/env bun
/**
 * Recovery for one lazy WfP -> Dynamic Workers import that never finished.
 *
 *   0. Read-only status of the target shard and any --also shards (supervisor marker + checkpoint).
 *   1. Safety export: pages every table of the WfP source shard (export shim, rowid cursor) and its
 *      DO KV to JSONL under ~/lazy-migration-export/<script>/<ts>/, then checks every table's exported row count
 *      against the shim's verify-counts. Any mismatch stops the script before step 2.
 *   2. Budgeted, resumable import loop (POST /__chiridion_migrate/import, budgetMs 20000; resumes the checkpoint)
 *      until status is migrated / empty / already_migrated. A hung call is abandoned after 60 s and retried.
 *   3. GET the app and print status + timing.
 *
 * Never writes to or deletes the source: step 1 uses only the shim's export-sql / export-kv /
 * verify-counts through the dispatcher's signed read-only /__chiridion_migrate/shim-read route
 * (/__migrate/freeze is not reachable through it). Steps 0 and 1 need the dispatcher deployed at or
 * after the commit that added /__chiridion_migrate/shim-read and /__chiridion_migrate/status.
 *
 * Secret: MIGRATION_HMAC_SECRET, else ~/.config/chiridion/migration-hmac-secret (trimmed). It is
 * never printed, logged, or passed on argv.
 *
 * Usage (prod):
 *   bun scripts/recover-lazy-migration.ts --script <dispatchScriptName> --class <Class> --object name:<n> \
 *     --org <orgId> [--also <Class>:<objectId>] [--app-url https://...] [--export-only | --status-only]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
  signMigrationRequest,
} from '../workers/dispatcher/src/dynamic/migration-protocol';

const DISPATCHER_ORIGIN = 'https://custom-domains.camelai.app'; // prod, as in scripts/complete-lazy-migrations.ts
const CALL_TIMEOUT_MS = 60_000;
const IMPORT_BUDGET_MS = 20_000;
const MAX_IMPORT_CALLS = 1_000;
const EXPORT_PAGE_LIMIT = 1_000;
const READ_RETRIES = 3;

const argv = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
function required(name: string): string {
  const v = flag(name)?.trim();
  if (!v) throw new Error(`missing ${name}`);
  return v;
}
const statusOnly = argv.includes('--status-only');
const exportOnly = argv.includes('--export-only');
const DISPATCH_SCRIPT = required('--script');
const ORG_ID = required('--org');
const TARGET = { className: required('--class'), objectId: required('--object') };
const ALSO = argv
  .flatMap((a, i) => (a === '--also' && argv[i + 1] ? [argv[i + 1]!] : []))
  .map((spec) => {
    const at = spec.indexOf(':');
    if (at <= 0) throw new Error(`--also must be <Class>:<objectId>, got ${spec}`);
    return { className: spec.slice(0, at), objectId: spec.slice(at + 1) };
  });
const APP_URL = flag('--app-url');

function loadSecret(): string {
  const fromEnv = process.env.MIGRATION_HMAC_SECRET?.trim();
  if (fromEnv) return fromEnv;
  const file = path.join(os.homedir(), '.config', 'chiridion', 'migration-hmac-secret');
  let value = '';
  try {
    value = fs.readFileSync(file, 'utf8').trim();
  } catch {
    throw new Error(`MIGRATION_HMAC_SECRET is unset and ${file} is not readable`);
  }
  if (!value) throw new Error(`${file} is empty`);
  return value;
}
const SECRET = loadSecret();

function log(...parts: unknown[]): void {
  console.log(`[${new Date().toISOString()}]`, ...parts);
}

class HttpError extends Error {}

async function signedFetch(
  canonicalTarget: string,
  url: string,
  init: { method: 'GET' | 'POST'; body?: unknown },
): Promise<any> {
  const ts = Date.now();
  const sig = await signMigrationRequest(SECRET, canonicalTarget, ts);
  const resp = await fetch(url, {
    method: init.method,
    headers: {
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      [MIGRATION_TS_HEADER]: String(ts),
      [MIGRATION_SIG_HEADER]: sig,
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new HttpError(`HTTP ${resp.status} from ${new URL(url).pathname}: ${text.slice(0, 500)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(`non-JSON 2xx from ${new URL(url).pathname}: ${text.slice(0, 200)}`);
  }
}

/** Retries only timeouts / network failures; any non-2xx fails loudly. */
async function withTimeoutRetry<T>(label: string, fn: () => Promise<T>, retries = READ_RETRIES): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof HttpError || attempt >= retries) throw error;
      log(`${label}: ${(error as Error).name}: ${(error as Error).message}; retrying (${attempt + 1}/${retries})`);
    }
  }
}

function shimRead(op: 'export-sql' | 'export-kv' | 'verify-counts', params: Record<string, string> = {}) {
  const url = new URL(`${DISPATCHER_ORIGIN}/__chiridion_migrate/shim-read`);
  url.searchParams.set('dispatchScriptName', DISPATCH_SCRIPT);
  url.searchParams.set('className', TARGET.className);
  url.searchParams.set('objectId', TARGET.objectId);
  url.searchParams.set('op', op);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const target = `${op}:${DISPATCH_SCRIPT}:${TARGET.className}:${TARGET.objectId}`;
  return withTimeoutRetry(`shim-read ${op}`, () => signedFetch(target, url.toString(), { method: 'GET' }));
}

function status(shard: { className: string; objectId: string }) {
  const url = new URL(`${DISPATCHER_ORIGIN}/__chiridion_migrate/status`);
  url.searchParams.set('dispatchScriptName', DISPATCH_SCRIPT);
  url.searchParams.set('className', shard.className);
  url.searchParams.set('objectId', shard.objectId);
  const target = `status:${DISPATCH_SCRIPT}:${shard.className}:${shard.objectId}`;
  return withTimeoutRetry(`status ${shard.className}`, () => signedFetch(target, url.toString(), { method: 'GET' }));
}

async function printStatus(): Promise<void> {
  for (const shard of [TARGET, ...ALSO]) {
    const s = await status(shard);
    const cp = s.checkpoint;
    log(`STATUS ${shard.className}:${shard.objectId}`, JSON.stringify({
      state: s.state,
      alarmMs: s.alarmMs,
      checkpoint: cp && {
        table: `${cp.tableIndex}/${cp.totalTables} ${cp.currentTable}`,
        cursor: cp.cursor,
        rowsCopied: cp.rowsCopied,
        totalRows: cp.totalRows,
        sqlLimit: cp.sqlLimit,
        inflight: cp.inflight,
        interruptedAt: cp.interruptedAt,
        kvDone: cp.kvDone,
        startedAt: new Date(cp.startedAt).toISOString(),
      },
    }));
  }
}

async function safetyExport(): Promise<void> {
  const dir = path.join(os.homedir(), 'lazy-migration-export', DISPATCH_SCRIPT, new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const counts = await shimRead('verify-counts');
  fs.writeFileSync(path.join(dir, 'verify-counts.json'), JSON.stringify(counts, null, 2));
  const tableCounts = counts.tableCounts as Record<string, number>;
  log(`EXPORT to ${dir}: ${Object.keys(tableCounts).length} tables, kvCount=${counts.kvCount}, frozen=${counts.frozen}`);

  const manifest: Record<string, { rows: number; expected: number; sha256: string; columns?: string[] }> = {};
  const mismatches: string[] = [];
  for (const [table, expected] of Object.entries(tableCounts)) {
    const file = path.join(dir, `${table}.jsonl`);
    const out = fs.openSync(file, 'w');
    const hash = crypto.createHash('sha256');
    let cursor = String(Number.MIN_SAFE_INTEGER);
    let rows = 0;
    let columns: string[] | undefined;
    const startedAt = Date.now();
    try {
      while (true) {
        const page = await shimRead('export-sql', { table, afterRowid: cursor, limit: String(EXPORT_PAGE_LIMIT) });
        if (!page.ok) throw new Error(`export-sql ${table} not ok: ${JSON.stringify(page).slice(0, 300)}`);
        columns ??= page.columns;
        for (const row of page.rows as unknown[]) {
          const line = JSON.stringify(row) + '\n';
          fs.writeSync(out, line);
          hash.update(line);
        }
        rows += page.rows.length;
        if (page.done || page.nextCursor === null || page.nextCursor === undefined) break;
        if (String(page.nextCursor) === cursor) throw new Error(`export-sql ${table}: cursor did not advance at ${cursor}`);
        cursor = String(page.nextCursor);
      }
    } finally {
      fs.closeSync(out);
    }
    manifest[table] = { rows, expected, sha256: hash.digest('hex'), columns };
    const ok = rows === expected;
    log(`  ${ok ? 'OK ' : 'BAD'} ${table}: exported=${rows} shim=${expected} (${Date.now() - startedAt} ms)`);
    if (!ok) mismatches.push(`${table}: exported ${rows} != shim ${expected}`);
  }

  // DO KV (expected 0 for this shard; exported anyway so the copy is complete).
  const kvFile = path.join(dir, '__kv.jsonl');
  const kvOut = fs.openSync(kvFile, 'w');
  let kvRows = 0;
  try {
    let afterKey: string | undefined;
    while (true) {
      const page = await shimRead('export-kv', { ...(afterKey ? { afterKey } : {}), limit: '128' });
      for (const entry of page.entries as unknown[]) fs.writeSync(kvOut, JSON.stringify(entry) + '\n');
      kvRows += page.entries.length;
      if (page.done || !page.nextAfterKey) break;
      afterKey = page.nextAfterKey;
    }
  } finally {
    fs.closeSync(kvOut);
  }
  if (kvRows !== counts.kvCount) mismatches.push(`kv: exported ${kvRows} != shim ${counts.kvCount}`);

  const totalRows = Object.values(manifest).reduce((a, m) => a + m.rows, 0);
  const expectedRows = Object.values(tableCounts).reduce((a, n) => a + n, 0);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ dispatchScript: DISPATCH_SCRIPT, ...TARGET, tables: manifest, kvRows, totalRows, expectedRows }, null, 2));
  log(`EXPORT TOTAL rows=${totalRows} expected=${expectedRows} kv=${kvRows}/${counts.kvCount} dir=${dir}`);
  if (mismatches.length > 0) {
    throw new Error(`Safety export mismatch; NOT importing:\n  ${mismatches.join('\n  ')}`);
  }
}

async function importLoop(): Promise<void> {
  const url = `${DISPATCHER_ORIGIN}/__chiridion_migrate/import`;
  const body = {
    dispatchScriptName: DISPATCH_SCRIPT,
    className: TARGET.className,
    objectId: TARGET.objectId,
    orgId: ORG_ID,
    // NOT resume:true. A stored checkpoint is resumed either way; resume:true would also bypass the
    // already-migrated guard and re-import over the live dynamic data if this is re-run after completion.
    budgetMs: IMPORT_BUDGET_MS,
  };
  for (let call = 1; call <= MAX_IMPORT_CALLS; call += 1) {
    const startedAt = Date.now();
    let result: any;
    try {
      result = await signedFetch('/__chiridion_migrate/import', url, { method: 'POST', body });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      // A call can join an unbudgeted in-flight run (old code) and hang: abandon and retry.
      log(`IMPORT call ${call}: ${(error as Error).name} after ${Date.now() - startedAt} ms; retrying`);
      continue;
    }
    if (!result.ok) throw new Error(`import not ok: ${JSON.stringify(result).slice(0, 500)}`);
    const p = result.progress;
    log(`IMPORT call ${call}: status=${result.status}` + (p
      ? ` rowsCopied=${p.rowsCopied}/${p.totalRows} table=${p.tableIndex}/${p.totalTables} ${p.currentTable}`
      : '') + ` (${Date.now() - startedAt} ms)`);
    if (['migrated', 'empty', 'already_migrated'].includes(result.status)) {
      log('IMPORT FINAL', JSON.stringify({ status: result.status, hexId: result.hexId, tableCounts: result.tableCounts, kvCount: result.kvCount, overallDigest: result.overallDigest }));
      return;
    }
    if (result.status !== 'in_progress') throw new Error(`unexpected import status: ${result.status}`);
  }
  throw new Error(`import still in_progress after ${MAX_IMPORT_CALLS} calls (re-run to resume)`);
}

async function appCheck(): Promise<void> {
  if (!APP_URL) return;
  const startedAt = Date.now();
  try {
    const resp = await fetch(APP_URL, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS), redirect: 'manual' });
    await resp.arrayBuffer();
    log(`APP GET ${APP_URL}: HTTP ${resp.status} in ${Date.now() - startedAt} ms`);
  } catch (error) {
    log(`APP GET ${APP_URL}: ${(error as Error).name}: ${(error as Error).message} after ${Date.now() - startedAt} ms`);
  }
}

async function main(): Promise<void> {
  await printStatus();
  if (statusOnly) return;
  await safetyExport();
  if (exportOnly) return;
  const before = await status(TARGET);
  if (before.state?.status === 'migrated' || before.state?.status === 'empty') {
    if (before.checkpoint) throw new Error('state is terminal but a checkpoint remains; stopping for a human look');
    log(`IMPORT skipped: ${TARGET.className}:${TARGET.objectId} is already ${before.state.status}`);
  } else {
    await importLoop();
  }
  await printStatus();
  await appCheck();
}

main().catch((error) => {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
