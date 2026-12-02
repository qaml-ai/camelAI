#!/usr/bin/env bun
/** SQL parity receipt. Source is strictly read-only; destination may start normally. */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  SNAPSHOT_SCHEMA_SQL, readOnlySnapshotQuery, finishReadOnlySqlSnapshot,
  compareReadOnlySqlSnapshots, type ReadOnlySqlSnapshot, type SnapshotSqlResult,
} from '../workers/dispatcher/src/dynamic/read-only-snapshot';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, signMigrationRequest } from '../workers/dispatcher/src/dynamic/migration-protocol';
import { isReadOnlyVerificationApp, READ_ONLY_VERIFICATION_PATH, readOnlyVerificationScope } from '../workers/dispatcher/src/dynamic/read-only-verification-auth';

const ACCOUNT = '85bbd288051330fb51ee1c86031a299b';
const CONFIG = {
  prod: { namespace: 'chiridion-platform', origin: 'https://custom-domains.camelai.app' },
  staging: { namespace: 'chiridion-platform-staging', origin: 'https://chiridion-dispatcher-staging.miguel-85b.workers.dev' },
} as const;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;

export interface VerificationManifest {
  version: 1;
  env: keyof typeof CONFIG;
  script: string;
  instances: Array<{ className: string; namespaceId: string; sourceHexId: string; objectId: string }>;
}
export interface VerificationContext { apiToken: string; hmacSecret: string; fetcher: typeof fetch }

export function validateVerificationSelection(script: string, optIn: string | undefined, manifest: VerificationManifest): void {
  if (!script || optIn !== script) throw new Error('Exact COMPLETE_ENTERPRISE_SCRIPT and --script required');
  if (!manifest || typeof manifest !== 'object' || manifest.version !== 1 || manifest.script !== script ||
      (manifest.env !== 'prod' && manifest.env !== 'staging') || !Array.isArray(manifest.instances) || !manifest.instances.length) throw new Error('VERIFICATION_MANIFEST_INVALID');
  if (!isReadOnlyVerificationApp(script, manifest.env === 'staging')) throw new Error('VERIFICATION_SCRIPT_NOT_OPTED_IN');
  const seen = new Set<string>();
  for (const item of manifest.instances) {
    if (!item || typeof item !== 'object' || typeof item.className !== 'string' || typeof item.namespaceId !== 'string' ||
        typeof item.sourceHexId !== 'string' || typeof item.objectId !== 'string' ||
        !/^[$A-Z_a-z][$\w]*$/.test(item.className) || !/^[0-9a-f]{32}$/.test(item.namespaceId) ||
        !/^[0-9a-f]{64}$/.test(item.sourceHexId) || !item.objectId || item.objectId.length > 1024) throw new Error('VERIFICATION_MANIFEST_INVALID');
    const key = `${item.namespaceId}:${item.sourceHexId.toLowerCase()}`;
    if (seen.has(key)) throw new Error('VERIFICATION_MANIFEST_DUPLICATE');
    seen.add(key);
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new Error(`READ_HTTP_${response.status}`);
  if (!response.body) throw new Error('READ_RESPONSE_EMPTY');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_SNAPSHOT_BYTES * 4) throw new Error('READ_RESPONSE_TOO_LARGE');
      chunks.push(next.value);
    }
  } catch (error) { await reader.cancel(); throw error; }
  finally { reader.releaseLock(); }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(all)); }
  catch { throw new Error('READ_RESPONSE_INVALID'); }
}

async function cf(ctx: VerificationContext, suffix: string, query?: string, objectId?: string): Promise<Record<string, any>> {
  const body = query === undefined ? undefined : JSON.stringify({ durable_object_id: objectId, queries: [{ sql: query }] });
  const response = await ctx.fetcher(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/durable_objects/namespaces${suffix}`, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${ctx.apiToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body, signal: AbortSignal.timeout(30_000),
  });
  const data = await boundedJson(response) as Record<string, any>;
  if (!data || data.success !== true || data.errors?.length || data.result?.error) throw new Error('CLOUDFLARE_READ_FAILED');
  return data;
}

async function sourceSnapshot(ctx: VerificationContext, instance: VerificationManifest['instances'][number]): Promise<ReadOnlySqlSnapshot> {
  const read = async (query: string): Promise<SnapshotSqlResult> => {
    // Queries are generated internally: never accept SQL from manifests or CLI flags.
    if (!query.startsWith('SELECT ')) throw new Error('READ_QUERY_REJECTED');
    const data = await cf(ctx, `/${instance.namespaceId}/query/v2`, query, instance.sourceHexId);
    const results = data.result?.results;
    if (!Array.isArray(results) || results.length !== 1 || results[0]?.meta?.rows_written !== 0 ||
        !Array.isArray(results[0].columns) || !Array.isArray(results[0].rows)) throw new Error('READ_QUERY_NOT_CONFIRMED');
    return results[0] as SnapshotSqlResult;
  };
  const inventory = await read(SNAPSHOT_SCHEMA_SQL);
  if (inventory.columns.join(',') !== 'name,sql') throw new Error('SNAPSHOT_SCHEMA_INVALID');
  const schema = inventory.rows.map((row) => {
    if (row.length !== 2 || typeof row[0] !== 'string' || typeof row[1] !== 'string') throw new Error('SNAPSHOT_SCHEMA_INVALID');
    return { name: row[0], sql: row[1] };
  });
  const columns: string[][] = [];
  for (const table of schema) {
    const result = await read('SELECT * FROM "' + table.name.replace(/"/g, '""') + '" LIMIT 0');
    columns.push(result.columns);
  }
  return finishReadOnlySqlSnapshot(schema, await read(readOnlySnapshotQuery(schema, columns)), MAX_SNAPSHOT_BYTES);
}

function validatedSnapshot(value: unknown): ReadOnlySqlSnapshot {
  const data = value as ReadOnlySqlSnapshot;
  if (!data || data.version !== 1 || data.scope !== 'declared-sql-columns' || !Array.isArray(data.tables) ||
      JSON.stringify(data.excludes) !== JSON.stringify(['durable-object-kv', 'alarms', 'hidden-rowids'])) throw new Error('DESTINATION_SNAPSHOT_INVALID');
  const names = new Set<string>();
  for (const table of data.tables) {
    if (typeof table.name !== 'string' || names.has(table.name) || !Number.isSafeInteger(table.rowCount) || table.rowCount < 0 ||
        !/^[0-9a-f]{64}$/.test(table.contentSha256) || !/^[0-9a-f]{64}$/.test(table.schemaSha256)) throw new Error('DESTINATION_SNAPSHOT_INVALID');
    names.add(table.name);
  }
  return data;
}

/** Every source id must already occur in the exact script/class namespace. */
async function requireExistingSources(ctx: VerificationContext, manifest: VerificationManifest): Promise<void> {
  const namespaces: Array<{ id: string; script: string; class: string; dispatch_namespace: string }> = [];
  for (let page = 1; ; page += 1) {
    const data = await cf(ctx, `?per_page=100&page=${page}`);
    if (!Array.isArray(data.result) || !data.result_info || !Number.isFinite(data.result_info.total_count) || !(data.result_info.per_page > 0)) throw new Error('NAMESPACE_INVENTORY_INVALID');
    namespaces.push(...data.result);
    if (page * data.result_info.per_page >= data.result_info.total_count) break;
  }
  for (const instance of manifest.instances) {
    if (!namespaces.some((ns) => ns.id === instance.namespaceId && ns.script === manifest.script && ns.class === instance.className && ns.dispatch_namespace === CONFIG[manifest.env].namespace)) throw new Error('SOURCE_NAMESPACE_MISMATCH');
    let found = false;
    let cursor = '';
    const cursors = new Set<string>();
    do {
      const data = await cf(ctx, `/${instance.namespaceId}/objects?limit=1000${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
      if (!Array.isArray(data.result)) throw new Error('SOURCE_INVENTORY_INVALID');
      if (data.result.some((object: { id: string; hasStoredData?: boolean }) => object.id.toLowerCase() === instance.sourceHexId.toLowerCase() && object.hasStoredData === true)) found = true;
      cursor = data.result_info?.cursor ?? '';
      if (cursor && cursors.has(cursor)) throw new Error('SOURCE_INVENTORY_INVALID');
      cursors.add(cursor);
    } while (cursor);
    if (!found) throw new Error('SOURCE_OBJECT_NOT_EXISTING');
  }
}

export async function verifyDynamicMigration(ctx: VerificationContext, manifest: VerificationManifest) {
  validateVerificationSelection(manifest.script, manifest.script, manifest);
  await requireExistingSources(ctx, manifest);
  const instances = [];
  for (const item of manifest.instances) {
    let observedSource: ReadOnlySqlSnapshot | null = null;
    try {
      const sourceBefore = await sourceSnapshot(ctx, item);
      observedSource = sourceBefore;
      const timestamp = Date.now();
      const url = new URL(READ_ONLY_VERIFICATION_PATH, CONFIG[manifest.env].origin);
      const identity = { dispatchScriptName: manifest.script, className: item.className, objectId: item.objectId, sourceHexId: item.sourceHexId };
      for (const [key, value] of Object.entries(identity)) url.searchParams.set(key, value);
      const target = readOnlyVerificationScope(identity);
      const destination = await boundedJson(await ctx.fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000), headers: {
        [MIGRATION_TS_HEADER]: String(timestamp), [MIGRATION_SIG_HEADER]: await signMigrationRequest(ctx.hmacSecret, target, timestamp),
      } })) as Record<string, any>;
      if (destination.ok !== true || destination.sourceHexId !== item.sourceHexId || destination.supervisorKey !== `${manifest.script}:${item.className}:${item.objectId}`) throw new Error('DESTINATION_IDENTITY_MISMATCH');
      const snapshot = validatedSnapshot(destination.snapshot);
      const sourceAfter = await sourceSnapshot(ctx, item);
      const stableSource = compareReadOnlySqlSnapshots(sourceBefore, sourceAfter).matches;
      const parity = compareReadOnlySqlSnapshots(sourceAfter, snapshot);
      instances.push({ ...item, status: stableSource && parity.matches ? 'sql_match' : 'mismatch', sourceStable: stableSource, source: sourceAfter, destination: snapshot, tables: parity.tables });
    } catch (error) {
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'VERIFICATION_UNAVAILABLE';
      instances.push({ ...item, status: 'unverifiable', error: code, source: observedSource });
    }
  }
  return { version: 1, script: manifest.script, env: manifest.env, observedAt: new Date().toISOString(),
    sourceReadOnly: true, destinationStartup: 'normal-request-path' as const,
    snapshotReadOnly: true, sqlMatches: instances.every((item) => item.status === 'sql_match'),
    // Source and destination are separate observation instants; KV/alarms are not inspected.
    cutoverAuthorized: false, instances };
}

export async function main(argv = process.argv.slice(2), environ: Record<string, string | undefined> = process.env): Promise<void> {
  const allowed = new Set(['--script', '--env', '--manifest', '--out', '--hmac-secret-file']);
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]!;
    if (!allowed.has(key) || !argv[i + 1] || args[key] !== undefined) throw new Error('Expected --script, --env, --manifest, --out and optional --hmac-secret-file; no mutation flags are supported');
    args[key] = argv[i + 1]!;
  }
  if (args['--script'] !== environ.COMPLETE_ENTERPRISE_SCRIPT || !args['--script']) throw new Error('Exact COMPLETE_ENTERPRISE_SCRIPT and --script required');
  if (!args['--manifest'] || !args['--out']) throw new Error('--manifest and --out required');
  const manifest = JSON.parse(fs.readFileSync(args['--manifest'], 'utf8')) as VerificationManifest;
  validateVerificationSelection(args['--script'], environ.COMPLETE_ENTERPRISE_SCRIPT, manifest);
  if (args['--env'] !== manifest.env) throw new Error('VERIFICATION_ENV_MISMATCH');
  const apiToken = environ.CF_API_TOKEN || environ.CLOUDFLARE_API_TOKEN || '';
  let hmacSecret = environ.MIGRATION_HMAC_SECRET || '';
  if (args['--hmac-secret-file']) {
    try { hmacSecret = fs.readFileSync(args['--hmac-secret-file'], 'utf8').trim(); }
    catch { throw new Error('MIGRATION_HMAC_SECRET_FILE_UNREADABLE'); }
  }
  if (!apiToken || !hmacSecret) throw new Error('CF_API_TOKEN and MIGRATION_HMAC_SECRET required');
  const receipt = await verifyDynamicMigration({ apiToken, hmacSecret, fetcher: fetch }, manifest);
  fs.writeFileSync(args['--out'], JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ sqlMatches: receipt.sqlMatches, cutoverAuthorized: false, receipt: args['--out'] }));
  if (!receipt.sqlMatches) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'VERIFICATION_FAILED'); process.exitCode = 1; });
}
