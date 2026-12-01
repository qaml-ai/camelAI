#!/usr/bin/env node
/**
 * Resumable WfP -> Dynamic Workers Migration CLI (Cohorts A, B, and C).
 *
 * Enterprise & VIP Zero-Disruption Safeguards:
 * - By default, every org in PROTECTED_ENTERPRISE_ORG_SLUGS is PROTECTED and SKIPPED unless explicitly
 *   opted in via `--include-enterprise` or `--script <exact-dispatch-name>`.
 * - When an Enterprise org IS migrated, it automatically receives `quota_tier: "enterprise"`
 *   (protected from tier quota enforcement).
 * - Migration rollback execution is disabled: latest writes cannot be proven
 *   from eventually consistent metadata, and there is no lossless reverse sync.
 *
 * Usage:
 *   npx tsx scripts/migrate-dynamic-workers.ts --cohort a --dry-run
 *   npx tsx scripts/migrate-dynamic-workers.ts --cohort a --script hello--acme85 --env staging
 *   bun scripts/migrate-dynamic-workers.ts --cohort b --script counter--acme85 --singleton-ids name:default --fresh --max-minutes 90
 *   bun scripts/migrate-dynamic-workers.ts --rollback counter--acme85 --dry-run
 *
 * Cohort B requires the dispatcher's verificationVersion=1 and alarmHoldVersion=1
 * status capabilities before installing the shim. --fresh forces exactly the first
 * request per shard; an unacknowledged forced request aborts rather than risking an
 * old checkpoint. The shared import/verification/cutover probe budget defaults to
 * --max-minutes 90. --dry-run for cohort B is entirely offline.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as esbuild from 'esbuild';
import {
  orgBillingToQuotaTier,
  dynamicBundleObjectKey,
  extractHasAssetsBinding,
  extractHasCodemodeLoaderBinding,
  extractLocalDoBindings,
  type AppQuotaTier,
  type DynamicWorkerBundleRecord,
  type DynamicWorkerModule,
} from '../workers/main/src/dynamic-worker-registry';
import { hydrateMigratedBindings } from '../workers/main/src/dynamic-migration-bindings';
import { buildWfpExportShimSource } from '../workers/dispatcher/src/dynamic/export-shim';
import { importAndVerifyShards, pollMigratedApp, checkMigrationVerificationSupport, finishMigrationAlarmHolds } from './lib/cohort-b-migration';
import { assertRollbackSelection } from './lib/migration-rollback';
import {
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
  signMigrationRequest,
} from '../workers/dispatcher/src/dynamic/migration-protocol';

/**
 * Protected Enterprise org slugs.
 * Never touched by batch migration waves unless `--include-enterprise` is explicitly passed.
 */
export const PROTECTED_ENTERPRISE_ORG_SLUGS = new Set([
  'gmie6a',
  'seclock',
  'qn5nuk',
  'brandrankai-bc3',
  'rubicon9-c7c',
  'rubicon9-e75',
  'r17qk2',
  'sanjay-05a',
  '6itpbw',
]);

interface CliOptions {
  env: 'staging' | 'prod';
  cohort?: 'a' | 'b' | 'c';
  script?: string;
  scriptsFile?: string;
  orgSlug?: string;
  rollback?: string;
  singletonIds: string[];
  singletonIdsExplicit: boolean;
  fresh: boolean;
  maxMinutes: number;
  dryRun: boolean;
  includeEnterprise: boolean;
  skipMigrated: boolean;
  limit: number;
  concurrency: number;
  logFile: string;
  r2BucketOverrides: Record<string, string>;
}

export const ENV_CONFIG = {
  staging: {
    accountId: '85bbd288051330fb51ee1c86031a299b',
    dispatchNamespace: 'chiridion-platform-staging',
    appKvId: 'e894eb2caf1641ad8870da994b992fce',
    appDbId: 'f73a764a-e6e2-4813-aa5c-6058b0212c51',
    r2Bucket: 'chiridion-sandbox',
    dispatcherOrigin: 'https://chiridion-dispatcher-staging.miguel-85b.workers.dev',
    dispatcherService: 'chiridion-dispatcher-staging',
  },
  prod: {
    accountId: '85bbd288051330fb51ee1c86031a299b',
    dispatchNamespace: 'chiridion-platform',
    appKvId: '0ee80299e67c4c7fa0c1ad618b7e7a9c',
    appDbId: 'd4e6f5ca-08ec-4920-a4da-5651336beb79',
    r2Bucket: 'chiridion-sandbox',
    dispatcherOrigin: 'https://custom-domains.camelai.app',
    dispatcherService: 'chiridion-dispatcher',
  },
} as const;

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    env: 'staging',
    singletonIds: ['name:default'],
    singletonIdsExplicit: false,
    fresh: false,
    maxMinutes: 90,
    dryRun: false,
    includeEnterprise: false,
    skipMigrated: true,
    limit: 20,
    concurrency: 1,
    logFile: path.resolve('migration-progress.jsonl'),
    r2BucketOverrides: {},
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--env' && argv[i + 1]) {
      opts.env = argv[++i] === 'prod' ? 'prod' : 'staging';
    } else if (arg === '--cohort' && argv[i + 1]) {
      const c = argv[++i]!.toLowerCase();
      if (c === 'a' || c === 'b' || c === 'c') opts.cohort = c;
    } else if (arg === '--script' && argv[i + 1]) {
      opts.script = argv[++i]!;
    } else if (arg === '--scripts-file' && argv[i + 1]) {
      opts.scriptsFile = path.resolve(argv[++i]!);
    } else if (arg === '--org-slug' && argv[i + 1]) {
      opts.orgSlug = argv[++i]!;
    } else if (arg === '--rollback' && argv[i + 1]) {
      opts.rollback = argv[++i]!;
    } else if (arg === '--singleton-ids' && argv[i + 1]) {
      opts.singletonIds = argv[++i]!.split(',').map((s) => s.trim()).filter(Boolean);
      opts.singletonIdsExplicit = true;
      if (!opts.singletonIds.length) throw new Error('--singleton-ids requires at least one object ID');
    } else if (arg === '--fresh') {
      opts.fresh = true;
    } else if (arg === '--max-minutes') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--max-minutes must be a positive number');
      opts.maxMinutes = value;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--include-enterprise') {
      opts.includeEnterprise = true;
    } else if (arg === '--no-skip-migrated') {
      opts.skipMigrated = false;
    } else if (arg === '--limit' && argv[i + 1]) {
      opts.limit = Math.max(1, Number(argv[++i]!) || 20);
    } else if (arg === '--concurrency' && argv[i + 1]) {
      opts.concurrency = Math.max(1, Math.min(16, Number(argv[++i]!) || 1));
    } else if (arg === '--log-file' && argv[i + 1]) {
      opts.logFile = path.resolve(argv[++i]!);
    } else if (arg === '--r2-bucket' && argv[i + 1]) {
      const pair = argv[++i]!;
      const eq = pair.indexOf('=');
      if (eq > 0) opts.r2BucketOverrides[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return opts;
}

export function cohortBDryRunPlan(opts: CliOptions) {
  return {
    status: 'dry_run_ready', cohort: 'b', env: opts.env, script: opts.script ?? null,
    singletonIds: opts.singletonIds, fresh: opts.fresh, budgetMs: 20_000,
    maxMinutes: opts.maxMinutes, writes: false,
    steps: [
      'Read WfP settings and all shard statuses; require dispatcher verification support.',
      'Back up WfP and store the bundle; install the export shim.',
      opts.fresh ? 'Send force:true on the first import per shard; prove a new freeze.' : 'Continue existing shard checkpoints.',
      'Repeat 20000ms imports without force or resume; retry transient failures within the shared deadline.',
      'Read status for every shard; verify frozen counts, actual integrity, sqlite_sequence and live restored alarm.',
      'On failure restore WfP and exit non-zero; cut over R2 + KV only after all shards verify.',
      'Release restored alarm holds after cutover, then poll the app URL for a non-5xx status and latency.',
    ],
  };
}

function printRollback(opts: CliOptions, dispatchScriptName: string) {
  console.log(`Rollback: bun scripts/migrate-dynamic-workers.ts --env ${opts.env} --rollback ${dispatchScriptName}`);
  console.log('Rollback is disabled: current publication cannot be proven from eventually consistent KV, and no reverse sync or write fence is available. Keep current routing and both copies intact.');
}

export function extractOrgSlugFromDispatchName(dispatchScriptName: string): string {
  const idx = dispatchScriptName.indexOf('--');
  return idx >= 0 ? dispatchScriptName.slice(idx + 2) : '';
}

export function isProtectedEnterpriseScript(dispatchScriptName: string): boolean {
  const orgSlug = extractOrgSlugFromDispatchName(dispatchScriptName);
  return PROTECTED_ENTERPRISE_ORG_SLUGS.has(orgSlug);
}

export function migrationQuotaTier(
  dispatchScriptName: string,
  billing: { billing_plan: string | null; billing_status: string | null } | null,
  registryQuotaTier?: string,
): AppQuotaTier {
  if (isProtectedEnterpriseScript(dispatchScriptName)) return 'enterprise';
  return orgBillingToQuotaTier(billing?.billing_plan ?? registryQuotaTier, billing?.billing_status);
}

let lastApiCallAt = 0;
const MIN_API_INTERVAL_MS = 280; // ~3.5 req/s keeps us cleanly under Cloudflare's 1,200 req/5min limit.

async function fetchWithRetry(url: string, init: RequestInit = {}, maxAttempts = 6): Promise<Response> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const now = Date.now();
    const waitMs = Math.max(0, lastApiCallAt + MIN_API_INTERVAL_MS - now);
    lastApiCallAt = now + waitMs;
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

    const resp = await fetch(url, init);
    if (resp.status !== 429 && resp.status < 500) return resp;
    if (attempt === maxAttempts) return resp;
    const retryAfterSec = Number(resp.headers.get('retry-after') || '0');
    const backoffMs =
      Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(60_000, retryAfterSec * 1000)
        : Math.min(30_000, 1500 * 2 ** (attempt - 1));
    await resp.text().catch(() => {});
    await new Promise((r) => setTimeout(r, backoffMs));
  }
  throw new Error(`fetchWithRetry exhausted for ${url}`);
}

async function cfFetch<T>(
  apiToken: string,
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${apiToken}`);
  const resp = await fetchWithRetry(url, {
    ...init,
    headers,
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Cloudflare API ${init.method ?? 'GET'} ${url} failed (${resp.status}): ${text.slice(0, 300)}`);
  }
  const parsed = JSON.parse(text) as { success?: boolean; result?: T; errors?: unknown[] };
  if (parsed.success === false) {
    throw new Error(`Cloudflare API error: ${JSON.stringify(parsed.errors)}`);
  }
  return (parsed.result ?? parsed) as T;
}

export async function kvGet(apiToken: string, accountId: string, kvId: string, key: string): Promise<string | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${kvId}/values/${encodeURIComponent(key)}`;
  const resp = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${apiToken}` } });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`KV GET ${key} failed (${resp.status})`);
  return resp.text();
}

async function kvPut(apiToken: string, accountId: string, kvId: string, key: string, value: string): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${kvId}/values/${encodeURIComponent(key)}`;
  const resp = await fetchWithRetry(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'text/plain; charset=utf-8' },
    body: value,
  });
  if (!resp.ok) throw new Error(`KV PUT ${key} failed (${resp.status}): ${await resp.text()}`);
}

export async function r2GetJson<T>(
  apiToken: string,
  accountId: string,
  bucket: string,
  key: string,
  _strict = true,
): Promise<T | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`;
  const resp = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${apiToken}` } });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`R2 preflight read failed (HTTP ${resp.status})`);
  return (await resp.json()) as T;
}

interface AppDbMetadataRow {
  org_id: string;
  workspace_id: string;
  project_id: string | null;
  created_by: string | null;
  artifact_cache_key: string | null;
  billing_plan: string | null;
  billing_status: string | null;
}

async function queryAppDbMetadata(
  apiToken: string,
  accountId: string,
  dbId: string,
  orgId: string,
  scriptName: string,
): Promise<AppDbMetadataRow | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`;
  const resp = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sql: `
        SELECT a.org_id, a.workspace_id, a.project_id, a.created_by,
               g.artifact_cache_key AS artifact_cache_key,
               o.billing_plan, o.billing_status
        FROM apps a
        LEFT JOIN orgs o ON o.id = a.org_id
        LEFT JOIN app_usage_guard_state g ON g.org_id = a.org_id AND g.script_name = a.script_name
        WHERE a.org_id = ? AND a.script_name = ?
        LIMIT 1
      `,
      params: [orgId, scriptName],
    }),
  });
  if (!resp.ok) return null;
  const data = (await resp.json()) as { result?: Array<{ results?: AppDbMetadataRow[] }> };
  return data.result?.[0]?.results?.[0] ?? null;
}

async function resolveVirtualStorageFallbackBindings(input: {
  apiToken: string;
  accountId: string;
  r2Bucket: string;
  dispatcherOrigin: string;
  migrationHmacSecret: string;
  orgId: string;
  workspaceId: string;
  projectId: string | null;
  dispatchScriptName: string;
  missingBindings: string[];
}): Promise<Array<Record<string, unknown>> | null> {
  const {
    apiToken,
    accountId,
    r2Bucket,
    dispatcherOrigin,
    migrationHmacSecret,
    orgId,
    workspaceId,
    projectId,
    dispatchScriptName,
    missingBindings,
  } = input;

  // 1. Check R2 deploy-artifacts/{orgId}/{workspaceId}/{projectId}/{dispatchScriptName}/*.json
  if (orgId && workspaceId) {
    const projSeg = projectId ? encodeURIComponent(projectId) : 'default';
    const prefix = `deploy-artifacts/${orgId}/${workspaceId}/${projSeg}/${dispatchScriptName}/`;
    const listResp = await fetchWithRetry(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${r2Bucket}/objects?prefix=${encodeURIComponent(prefix)}&per_page=100`,
      { headers: { Authorization: `Bearer ${apiToken}` } },
    ).catch(() => null);
    if (listResp?.ok) {
      const listJson = (await listResp.json()) as { result?: Array<{ key: string; last_modified?: string }> };
      const jsons = (listJson.result ?? [])
        .filter((o) => o.key.endsWith('.json'))
        .sort((a, b) => String(b.last_modified ?? '').localeCompare(String(a.last_modified ?? '')));
      if (jsons.length > 0) {
        const rec = await r2GetJson<{ metadata?: { bindings?: Array<Record<string, unknown>> } }>(
          apiToken,
          accountId,
          r2Bucket,
          jsons[0]!.key,
        );
        if (rec?.metadata?.bindings?.length) {
          return rec.metadata.bindings;
        }
      }
    }
  }

  // 2. Read authoritative wrangler.jsonc / wrangler.json / wrangler.toml from WorkspaceFilesystemDO
  const synthetic: Array<Record<string, unknown>> = [];
  if (projectId && migrationHmacSecret) {
    const ts = Date.now();
    const sig = await signMigrationRequest(
      migrationHmacSecret,
      `project-wrangler:${projectId}`,
      ts,
    );
    const resp = await fetchWithRetry(
      `${dispatcherOrigin}/__chiridion_migrate/project-wrangler-bindings?projectId=${encodeURIComponent(projectId)}`,
      {
        headers: {
          [MIGRATION_TS_HEADER]: String(ts),
          [MIGRATION_SIG_HEADER]: sig,
        },
      },
    ).catch(() => null);
    if (resp?.ok) {
      const parsed = (await resp.json()) as {
        r2Buckets?: Array<{ binding: string; bucket_name: string }>;
        kvNamespaces?: Array<{ binding: string; id: string }>;
      };
      for (const b of parsed.r2Buckets ?? []) {
        synthetic.push({ type: 'r2_bucket', name: b.binding, bucket_name: b.bucket_name });
      }
      for (const k of parsed.kvNamespaces ?? []) {
        synthetic.push({ type: 'kv_namespace', name: k.binding, namespace_id: k.id });
      }
    }
  }

  // 3. If all still-missing bindings are R2VirtualBucket AND the workspace has ZERO existing R2 objects
  // under `user-data/{workspaceId}/`, using `bucket_name = bindingName` (cf-api-proxy default) has zero data risk.
  const resolvedNames = new Set(synthetic.map((b) => String(b.name)));
  const remainingMissing = missingBindings.filter((m) => !resolvedNames.has(m.split(':')[0] ?? ''));
  if (
    workspaceId &&
    remainingMissing.length > 0 &&
    remainingMissing.every((m) => m.endsWith(':R2VirtualBucket'))
  ) {
    const udResp = await fetchWithRetry(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${r2Bucket}/objects?prefix=${encodeURIComponent(`user-data/${workspaceId}/`)}&per_page=1`,
      { headers: { Authorization: `Bearer ${apiToken}` } },
    ).catch(() => null);
    if (udResp?.ok) {
      const udJson = (await udResp.json()) as { result?: Array<{ key: string }> };
      if ((udJson.result ?? []).length === 0) {
        for (const m of remainingMissing) {
          const bindingName = m.split(':')[0]!;
          synthetic.push({ type: 'r2_bucket', name: bindingName, bucket_name: bindingName });
        }
      }
    }
  }

  return synthetic.length > 0 ? synthetic : null;
}

async function r2PutJson(
  apiToken: string,
  accountId: string,
  bucket: string,
  key: string,
  payload: unknown,
): Promise<void> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`;
  const resp = await fetchWithRetry(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) throw new Error(`R2 PUT ${key} failed (${resp.status}): ${await resp.text()}`);
}

export async function fetchWfpScriptContent(
  apiToken: string,
  accountId: string,
  namespace: string,
  scriptName: string,
): Promise<{ mainModule: string; modules: Record<string, DynamicWorkerModule> }> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/dispatch/namespaces/${namespace}/scripts/${encodeURIComponent(scriptName)}/content`;
  const resp = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${apiToken}` } });
  if (!resp.ok) throw new Error(`GET script content failed (${resp.status})`);
  const mainModule = resp.headers.get('cf-entrypoint') || 'index.js';
  const contentType = resp.headers.get('content-type') || '';

  const modules: Record<string, DynamicWorkerModule> = {};
  const textExtRe = /\.(?:html?|txt|css|svg|md|markdown|sql|xml|csv|yaml|yml)$/i;
  if (contentType.includes('multipart/form-data')) {
    const form = await resp.formData();
    for (const [rawName, value] of form.entries()) {
      const name = rawName.replace(/^\.\//, '');
      if (typeof value === 'string') {
        if (textExtRe.test(name)) {
          modules[name] = { name, type: 'text', content: value };
        } else if (/\.json$/i.test(name)) {
          modules[name] = { name, type: 'json', content: value };
        } else {
          modules[name] = { name, type: 'js', content: value };
        }
      } else {
        const buf = new Uint8Array(await value.arrayBuffer());
        const partType = value.type.toLowerCase();
        if (partType.includes('wasm') || name.endsWith('.wasm')) {
          modules[name] = { name, type: 'wasm', content: Buffer.from(buf).toString('base64') };
        } else if (partType.includes('json') || name.endsWith('.json')) {
          modules[name] = { name, type: 'json', content: Buffer.from(buf).toString('utf8') };
        } else if (textExtRe.test(name) || (partType.startsWith('text/') && !name.endsWith('.js') && !name.endsWith('.mjs'))) {
          modules[name] = { name, type: 'text', content: Buffer.from(buf).toString('utf8') };
        } else if (partType.includes('octet-stream')) {
          modules[name] = { name, type: 'data', content: Buffer.from(buf).toString('base64') };
        } else {
          modules[name] = { name, type: 'js', content: Buffer.from(buf).toString('utf8') };
        }
      }
    }
  } else {
    const text = await resp.text();
    const cleanMain = mainModule.replace(/^\.\//, '');
    modules[cleanMain] = { name: cleanMain, type: 'js', content: text };
  }
  return { mainModule, modules };
}

async function uploadWfpExportShim(input: {
  apiToken: string;
  accountId: string;
  namespace: string;
  dispatchScriptName: string;
  doBindings: Record<string, string>;
  secretNames?: string[];
  hmacSecret: string;
  discoveryWebhookUrl?: string;
}): Promise<void> {
  const bindings = Object.entries(input.doBindings).map(([name, class_name]) => ({
    type: 'durable_object_namespace',
    name,
    class_name,
  }));
  const extraClassNames = new Set<string>();
  const url = `https://api.cloudflare.com/client/v4/accounts/${input.accountId}/workers/dispatch/namespaces/${input.namespace}/scripts/${encodeURIComponent(input.dispatchScriptName)}`;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const shimSource = buildWfpExportShimSource({
      classNames: [...Object.values(input.doBindings), ...extraClassNames],
      bindingMap: input.doBindings,
      secretNames: input.secretNames,
      hmacSecret: input.hmacSecret,
      discoveryWebhookUrl: input.discoveryWebhookUrl,
    });
    const form = new FormData();
    form.append(
      'metadata',
      new Blob(
        [
          JSON.stringify({
            main_module: 'export-shim.js',
            compatibility_date: '2026-07-13',
            compatibility_flags: ['nodejs_compat'],
            bindings,
            keep_bindings: ['secret_text', 'secret_key'],
            keep_assets: true,
          }),
        ],
        { type: 'application/json' },
      ),
    );
    form.append(
      'export-shim.js',
      new Blob([shimSource], { type: 'application/javascript+module' }),
      'export-shim.js',
    );

    const putResp = await fetchWithRetry(url, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${input.apiToken}` },
      body: form,
    });
    if (putResp.ok) return;
    const errText = await putResp.text();
    // Auto-export legacy unreferenced DO classes still tracked by Cloudflare DO metadata (error 10064).
    const missingClasses = [...errText.matchAll(/does not export class '([^']+)'/g)].map((m) => m[1]!);
    if (errText.includes('10064') && missingClasses.length > 0 && attempt < 4) {
      let added = false;
      for (const cls of missingClasses) {
        if (!extraClassNames.has(cls)) {
          extraClassNames.add(cls);
          added = true;
        }
      }
      if (added) continue;
    }
    throw new Error(`Upload WfP export shim failed (${putResp.status}): ${errText}`);
  }
}

async function restoreWfpScriptFromBundle(input: {
  apiToken: string;
  accountId: string;
  namespace: string;
  dispatchScriptName: string;
  bundle: DynamicWorkerBundleRecord;
}): Promise<void> {
  const form = new FormData();
  const metadata = {
    main_module: input.bundle.mainModule,
    compatibility_date: input.bundle.compatibilityDate || '2026-07-13',
    compatibility_flags: input.bundle.compatibilityFlags || ['nodejs_compat'],
    bindings: input.bundle.bindings.filter(
      (b) => b.type !== 'secret_text' && b.type !== 'secret_key',
    ),
    keep_bindings: ['secret_text', 'secret_key'],
    keep_assets: true,
  };
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  for (const [name, mod] of Object.entries(input.bundle.modules)) {
    let mime = 'application/javascript+module';
    let body: string | Uint8Array<ArrayBuffer> = mod.content;
    if (mod.type === 'wasm') {
      mime = 'application/wasm';
      body = Buffer.from(mod.content, 'base64');
    } else if (mod.type === 'data') {
      mime = 'application/octet-stream';
      body = Buffer.from(mod.content, 'base64');
    } else if (mod.type === 'json') {
      mime = 'application/json';
    } else if (mod.type === 'text') {
      mime = 'text/plain';
    }
    form.append(name, new Blob([body], { type: mime }), name);
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${input.accountId}/workers/dispatch/namespaces/${input.namespace}/scripts/${encodeURIComponent(input.dispatchScriptName)}`;
  const putResp = await fetchWithRetry(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${input.apiToken}` },
    body: form,
  });
  if (!putResp.ok) {
    throw new Error(`Restore WfP script failed (${putResp.status}): ${await putResp.text()}`);
  }
}

function detectStaticSingletonIds(modules: Record<string, DynamicWorkerModule>): {
  isStaticSingleton: boolean;
  singletonIds: string[];
  dynamicCalls: string[];
} {
  const jsSource = Object.values(modules)
    .filter((m) => m.type === 'js')
    .map((m) => m.content)
    .join('\n');
  const staticNames = new Set<string>();
  const dynamicCalls: string[] = [];

  for (const m of jsSource.matchAll(/\.(?:idFromName|getByName)\(\s*([^)]+?)\s*\)/g)) {
    const arg = m[1]!.trim();
    const lit = arg.match(/^["']([^"'\\]{1,64})["']$/);
    if (lit) staticNames.add(`name:${lit[1]}`);
    else dynamicCalls.push(`idFromName(${arg.slice(0, 40)})`);
  }
  if (/\.newUniqueId\s*\(/.test(jsSource)) {
    dynamicCalls.push('newUniqueId()');
  }
  if (/\.idFromString\s*\(/.test(jsSource)) {
    dynamicCalls.push('idFromString(...)');
  }

  return {
    isStaticSingleton: dynamicCalls.length === 0 && staticNames.size > 0 && staticNames.size <= 4,
    singletonIds: [...staticNames],
    dynamicCalls,
  };
}

export async function legacyLiveGuard(origin: string, secret: string, app: string,
  action: 'check' | 'acquire' | 'release', token?: string, fetcher: typeof fetch = fetch): Promise<string | undefined> {
  if (!secret) throw new Error('MIGRATION_HMAC_SECRET is required to exclude live migration before legacy mutation');
  const endpoint = '/__chiridion_migrate/live';
  const body = JSON.stringify({ dispatchScriptName: app, className: '__guard', objectId: 'app', migrationId: 'legacy',
    action: `mutation-${action}`, mutationToken: token, mutationKind: 'legacy-migration' });
  const timestamp = Date.now();
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const response = await fetcher(`${origin}${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', [MIGRATION_TS_HEADER]: String(timestamp),
      [MIGRATION_SIG_HEADER]: await signMigrationRequest(secret, `${endpoint}:${hash}`, timestamp) },
    body, signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Live migration guard refused ${app} (HTTP ${response.status})`);
  const result = await response.json() as { ok?: boolean; token?: string };
  if (!result.ok || (action === 'acquire' && !result.token)) throw new Error('Invalid live migration guard response');
  return result.token;
}

async function migrateSingleScript(
  opts: CliOptions,
  apiToken: string,
  migrationHmacSecret: string,
  dispatchScriptName: string,
): Promise<Record<string, unknown>> {
  const cfg = ENV_CONFIG[opts.env];

  if (!opts.includeEnterprise && !opts.script && isProtectedEnterpriseScript(dispatchScriptName)) {
    return { dispatchScriptName, status: 'skipped', reason: 'protected_enterprise_org' };
  }

  const registryKey = `script:${dispatchScriptName}`;
  const rawRegistry = await kvGet(apiToken, cfg.accountId, cfg.appKvId, registryKey);
  if (!rawRegistry) {
    return { dispatchScriptName, status: 'skipped', reason: 'missing_kv_registry' };
  }
  const registry = JSON.parse(rawRegistry) as Record<string, unknown>;
  if (opts.cohort === 'b' && registry.runtime_mode && registry.runtime_mode !== 'wfp') {
    throw new Error('Cohort B requires WfP to be authoritative; refusing to overwrite a live Dynamic app');
  }
  if (
    opts.skipMigrated &&
    !opts.script &&
    (registry.runtime_mode === 'dynamic' ||
      registry.runtime_mode === 'dynamic_migrating' ||
      registry.runtime_mode === 'hybrid_migrating')
  ) {
    return { dispatchScriptName, status: 'skipped', reason: 'already_migrated', runtime_mode: registry.runtime_mode };
  }

  const settings = await cfFetch<{
    bindings?: Array<Record<string, unknown>>;
    compatibility_date?: string;
    compatibility_flags?: string[];
  }>(
    apiToken,
    `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/workers/dispatch/namespaces/${cfg.dispatchNamespace}/scripts/${encodeURIComponent(dispatchScriptName)}/settings`,
  );
  const bindings = settings.bindings ?? [];
  const doBindings = extractLocalDoBindings(bindings);
  const doClasses = [...new Set(Object.values(doBindings))];
  const hasAssets = extractHasAssetsBinding(bindings);
  const hasCodemodeLoader = extractHasCodemodeLoaderBinding(bindings);

  if (opts.cohort === 'a' && doClasses.length > 0) {
    return { dispatchScriptName, status: 'skipped', reason: 'has_durable_objects', doClasses };
  }
  if ((opts.cohort === 'b' || opts.cohort === 'c') && doClasses.length === 0) {
    return { dispatchScriptName, status: 'skipped', reason: 'no_durable_objects' };
  }

  // Verify R2/KV asset mirror exists before cutting over an asset-bearing app.
  if (hasAssets) {
    const assetsManifest = await kvGet(
      apiToken,
      cfg.accountId,
      cfg.appKvId,
      `selfhost:assets:${dispatchScriptName}`,
    );
    if (!assetsManifest) {
      return { dispatchScriptName, status: 'skipped', reason: 'missing_r2_kv_assets_mirror' };
    }
  }

  const orgSlug = extractOrgSlugFromDispatchName(dispatchScriptName);
  const scriptName = dispatchScriptName.slice(0, Math.max(0, dispatchScriptName.indexOf('--')));
  const orgId = String(registry.org_id ?? '');

  // Look up authoritative org/workspace/billing state/artifact_cache_key from APP_DB
  // so R2VirtualBucket, KVVirtualNamespace, ConnectionsService, DataProxyService,
  // AIVirtualBinding, CamelAiService, AnalysisAppService, and WarehouseService get
  // 100% exact tenant `props` (Cloudflare /settings strips `props` from service bindings!).
  const appDbRow = orgId
    ? await queryAppDbMetadata(apiToken, cfg.accountId, cfg.appDbId, orgId, scriptName)
    : null;
  const workspaceId = appDbRow?.workspace_id ?? '';
  const artifactRecord = appDbRow?.artifact_cache_key
    ? await r2GetJson<{ metadata?: { bindings?: Array<Record<string, unknown>> } }>(
        apiToken,
        cfg.accountId,
        cfg.r2Bucket,
        appDbRow.artifact_cache_key,
      )
    : null;

  const overrideBindings = Object.entries(opts.r2BucketOverrides).map(([name, bucket_name]) => ({
    type: 'r2_bucket',
    name,
    bucket_name,
  }));
  let hydratedResult = hydrateMigratedBindings({
    dispatchScriptName,
    orgId,
    workspaceId,
    userId: appDbRow?.created_by ?? undefined,
    liveSettingsBindings: bindings,
    artifactCacheBindings: [
      ...(artifactRecord?.metadata?.bindings ?? []),
      ...overrideBindings,
    ],
  });
  if (!hydratedResult.ok && hydratedResult.reason === 'unverified_virtual_storage_props') {
    const fallbackBindings = await resolveVirtualStorageFallbackBindings({
      apiToken,
      accountId: cfg.accountId,
      r2Bucket: cfg.r2Bucket,
      dispatcherOrigin: cfg.dispatcherOrigin,
      migrationHmacSecret,
      orgId,
      workspaceId,
      projectId: appDbRow?.project_id ?? null,
      dispatchScriptName,
      missingBindings: hydratedResult.missingBindings,
    });
    if (fallbackBindings) {
      hydratedResult = hydrateMigratedBindings({
        dispatchScriptName,
        orgId,
        workspaceId,
        userId: appDbRow?.created_by ?? undefined,
        liveSettingsBindings: bindings,
        artifactCacheBindings: [
          ...(artifactRecord?.metadata?.bindings ?? []),
          ...fallbackBindings,
        ],
      });
    }
  }
  if (!hydratedResult.ok) {
    return {
      dispatchScriptName,
      status: 'skipped',
      reason: hydratedResult.reason,
      missingBindings: hydratedResult.missingBindings,
    };
  }
  const hydratedBindings = hydratedResult.bindings;

  const quotaTier = migrationQuotaTier(dispatchScriptName, appDbRow, registry.quota_tier as string | undefined);

  if (opts.dryRun) {
    return {
      dispatchScriptName,
      status: 'dry_run_ready',
      cohort: opts.cohort,
      doClasses,
      hasAssets,
      hasCodemodeLoader,
      quotaTier,
      bindingPropsSource: hydratedResult.source,
      workspaceId,
    };
  }

  // 1. Fetch WfP bundle & write immutable DynamicWorkerBundleRecord to R2 + backup
  const { mainModule, modules } = await fetchWfpScriptContent(
    apiToken,
    cfg.accountId,
    cfg.dispatchNamespace,
    dispatchScriptName,
  );
  if (mainModule === 'export-shim.js' || 'export-shim.js' in modules) {
    return { dispatchScriptName, status: 'skipped', reason: 'already_export_shim' };
  }

  const originalModules = { ...modules };

  // Prune unreferenced JS modules (e.g. leftover 4MB+ index.js when mainModule is __camelai_entry.js -> worker.js)
  if (Object.keys(modules).length > 1) {
    const reachable = new Set<string>();
    const queue = [mainModule.replace(/^\.\//, '')];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (reachable.has(cur) || !modules[cur]) continue;
      reachable.add(cur);
      const content = modules[cur]!.content;
      const curDir = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : '';
      for (const m of content.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
        const rel = m[1]!;
        const resolved = path.posix.normalize(curDir ? `${curDir}/${rel}` : rel).replace(/^\.\//, '');
        if (modules[resolved]) queue.push(resolved);
      }
    }
    if (reachable.size > 0 && reachable.size < Object.keys(modules).length) {
      for (const key of Object.keys(modules)) {
        if (!reachable.has(key) && modules[key]?.type === 'js') {
          delete modules[key];
        }
      }
    }
  }

  let totalBundleBytes = Object.values(modules).reduce((sum, m) => sum + m.content.length, 0);
  if (totalBundleBytes > 9_500_000) {
    // Replace huge browser-only Plotly chunks (e.g. react-plotly-*.js, plotly.min-*.js)
    // that are only referenced via dynamic `import(...)` inside React client handlers
    // and can never execute during Cloudflare Workers SSR. Real browser client assets
    // in R2 remain completely untouched.
    const allOtherSource = (excludeName: string) =>
      Object.entries(modules)
        .filter(([k, m]) => k !== excludeName && m.type === 'js')
        .map(([, m]) => m.content)
        .join('\n');
    for (const [modName, mod] of Object.entries(modules)) {
      if (
        mod.type === 'js' &&
        mod.content.length > 2_000_000 &&
        /(?:^|\/)(?:react-plotly|plotly(?:\.min)?)-[^/]+\.js$/i.test(modName)
      ) {
        const base = path.posix.basename(modName);
        const otherSrc = allOtherSource(modName);
        const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const hasStaticImport = new RegExp(`\\bfrom\\s+["'][^"']*${escapedBase}["']`).test(otherSrc);
        if (!hasStaticImport) {
          const stub = /react-plotly/i.test(base)
            ? 'export default function PlotlySsrStub() { return null; }\n'
            : 'export default {};\n';
          modules[modName] = { ...mod, content: stub };
        }
      }
    }
    totalBundleBytes = Object.values(modules).reduce((sum, m) => sum + m.content.length, 0);
  }
  if (totalBundleBytes > 9_500_000) {
    // Minify large unminified JS bundles with esbuild (preserves all ESM export names & DO classes).
    for (const [modName, mod] of Object.entries(modules)) {
      if (mod.type === 'js' && mod.content.length > 100_000) {
        try {
          const minified = await esbuild.transform(mod.content, {
            minify: true,
            loader: 'js',
            format: 'esm',
            keepNames: true,
            legalComments: 'none',
          });
          if (minified.code.length < mod.content.length) {
            modules[modName] = { ...mod, content: minified.code };
          }
        } catch {
          // Leave module untouched if transform fails.
        }
      }
    }
    totalBundleBytes = Object.values(modules).reduce((sum, m) => sum + m.content.length, 0);
  }
  if (totalBundleBytes > 9_500_000) {
    return {
      dispatchScriptName,
      status: 'skipped',
      reason: 'bundle_exceeds_dynamic_limit',
      totalBundleBytes,
    };
  }

  let effectiveSingletonIds = opts.singletonIds;
  if (doClasses.length > 0 && opts.cohort === 'b') {
    const detected = detectStaticSingletonIds(modules);
    if (!opts.script && !detected.isStaticSingleton) {
      return {
        dispatchScriptName,
        status: 'skipped',
        reason: 'dynamic_do_ids_cohort_c',
        dynamicCalls: detected.dynamicCalls.slice(0, 4),
        staticNames: detected.singletonIds,
      };
    }
    if (!opts.singletonIdsExplicit && detected.isStaticSingleton && detected.singletonIds.length > 0) {
      effectiveSingletonIds = detected.singletonIds;
    }
  }

  const bundleSha = crypto
    .createHash('sha256')
    .update(JSON.stringify({ mainModule, bindings: hydratedBindings, modules }))
    .digest('hex')
    .slice(0, 16);
  const bundleR2Key = dynamicBundleObjectKey(dispatchScriptName, bundleSha);

  const bundleRecord: DynamicWorkerBundleRecord = {
    schemaVersion: 2,
    appId: dispatchScriptName,
    scriptName,
    dispatchScriptName,
    orgId,
    orgSlug,
    workspaceId,
    bundleSha,
    createdAt: new Date().toISOString(),
    compatibilityDate: settings.compatibility_date || '2026-07-13',
    compatibilityFlags: settings.compatibility_flags ?? ['nodejs_compat'],
    mainModule,
    modules,
    bindings: hydratedBindings,
    doBindings,
    doClasses,
    hasAssets,
    hasCodemodeLoader,
  };

  const cohortDeadline = Date.now() + opts.maxMinutes * 60_000;
  const cohortShards = doClasses.flatMap((className) => effectiveSingletonIds.map((objectId) => ({
    dispatchScriptName, className, objectId, orgId,
  })));
  if (opts.cohort === 'b') {
    printRollback(opts, dispatchScriptName);
    const pointer = await r2GetJson<{ runtime_mode?: string }>(apiToken, cfg.accountId, cfg.r2Bucket,
      `dynamic-bundles/${encodeURIComponent(dispatchScriptName)}/latest.json`, true);
    if (pointer?.runtime_mode && pointer.runtime_mode !== 'wfp') {
      throw new Error('Existing Dynamic cutover pointer must be rolled back before a fresh cohort B import');
    }
    // Older /status handlers cannot verify a completed import. Refuse before installing the shim.
    await checkMigrationVerificationSupport({
      origin: cfg.dispatcherOrigin, secret: migrationHmacSecret, shards: cohortShards,
      fresh: opts.fresh, maxMinutes: opts.maxMinutes, deadline: cohortDeadline,
    });
  }

  // Acquire only after all read-only eligibility checks. On an ambiguous failed
  // mutation leave the durable exclusion in place for explicit recovery.
  const mutationToken = await legacyLiveGuard(cfg.dispatcherOrigin, migrationHmacSecret, dispatchScriptName, 'acquire');
  await r2PutJson(apiToken, cfg.accountId, cfg.r2Bucket, `wfp-backups/${dispatchScriptName}.json`, {
    backedUpAt: new Date().toISOString(),
    settings,
    mainModule,
    modules: originalModules,
  });
  await r2PutJson(apiToken, cfg.accountId, cfg.r2Bucket, bundleR2Key, bundleRecord);

  // 2. For DO cohorts (B & C) or secret-bearing WfP apps, swap WfP to zero-migration
  //    Export Shim, extract AES-GCM encrypted secrets edge-to-edge, & run DO import.
  const secretNames = bindings
    .filter((b) => b.type === 'secret_text' && typeof b.name === 'string')
    .map((b) => String(b.name));
  let importedShards: unknown[] = [];
  let exportedSecrets: { secretCount: number; secretNames: string[] } | null = null;
  const targetMode = doClasses.length > 0 && opts.cohort === 'c' ? 'dynamic_migrating' : 'dynamic';
  if (doClasses.length > 0 || secretNames.length > 0) {
    if (!migrationHmacSecret) {
      throw new Error('MIGRATION_HMAC_SECRET (or TOKEN_SIGNING_SECRET) is required for DO/secret migrations');
    }
    await uploadWfpExportShim({
      apiToken,
      accountId: cfg.accountId,
      namespace: cfg.dispatchNamespace,
      dispatchScriptName,
      doBindings,
      secretNames,
      hmacSecret: migrationHmacSecret,
      discoveryWebhookUrl:
        doClasses.length > 0 && opts.cohort === 'c'
          ? `${cfg.dispatcherOrigin}/__chiridion_migrate/alarm-discovered?appId=${encodeURIComponent(dispatchScriptName)}`
          : undefined,
    });

    if (secretNames.length > 0) {
      try {
        let lastErr = '';
        for (let attempt = 0; attempt < 4; attempt += 1) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 2_000 * attempt));
          const ts = Date.now();
          const sig = await signMigrationRequest(
            migrationHmacSecret,
            `export-secrets:${dispatchScriptName}`,
            ts,
          );
          const secResp = await fetch(`${cfg.dispatcherOrigin}/__chiridion_migrate/export-secrets`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              [MIGRATION_TS_HEADER]: String(ts),
              [MIGRATION_SIG_HEADER]: sig,
            },
            body: JSON.stringify({ dispatchScriptName }),
          });
          if (secResp.ok) {
            const secJson = (await secResp.json()) as {
              ok: boolean;
              secretCount: number;
              secretNames: string[];
            };
            if (secJson.ok && secJson.secretCount > 0) {
              exportedSecrets = {
                secretCount: secJson.secretCount,
                secretNames: secJson.secretNames,
              };
              break;
            }
            lastErr = `export-secrets returned 0 secrets for ${dispatchScriptName}`;
          } else {
            lastErr = `export-secrets HTTP ${secResp.status}: ${(await secResp.text()).slice(0, 200)}`;
          }
        }
        if (!exportedSecrets) {
          throw new Error(lastErr || `Failed to export secrets for ${dispatchScriptName}`);
        }
      } catch (secErr) {
        await restoreWfpScriptFromBundle({
          apiToken,
          accountId: cfg.accountId,
          namespace: cfg.dispatchNamespace,
          dispatchScriptName,
          bundle: bundleRecord,
        }).catch(() => {});
        throw secErr;
      }
    }

    if (doClasses.length > 0 && opts.cohort === 'c') {
      // Flip KV & latest.json immediately so live traffic routes straight into
      // TenantObjectSupervisorDO's single-flight migration queue (which retries
      // /__migrate/freeze while WfP recycles) with zero 503s.
    }

    if (doClasses.length > 0 && opts.cohort === 'b') {
      try {
        // Allow warm WfP isolates to reload the shim before the fresh freeze.
        await new Promise((r) => setTimeout(r, 15_000));
        importedShards = await importAndVerifyShards({
          origin: cfg.dispatcherOrigin, secret: migrationHmacSecret, shards: cohortShards,
          fresh: opts.fresh, maxMinutes: opts.maxMinutes, deadline: cohortDeadline,
        });
      } catch (importErr) {
        // Auto-restore original WfP script immediately so no app is ever left stranded on 503.
        try {
          await restoreWfpScriptFromBundle({
            apiToken, accountId: cfg.accountId, namespace: cfg.dispatchNamespace,
            dispatchScriptName, bundle: { ...bundleRecord, modules: originalModules },
          });
          console.error('ABORT: WfP restored; no cutover performed. Re-run with --fresh after investigating.');
          console.error('Check the WfP alarm schedule if its source alarm expired while the export shim was installed.');
        } catch {
          throw new Error('ABORT: import/verification failed AND WfP restore failed; manual restoration required', { cause: importErr });
        }
        try {
          await finishMigrationAlarmHolds({
            origin: cfg.dispatcherOrigin, secret: migrationHmacSecret, shards: cohortShards,
            fresh: opts.fresh, maxMinutes: opts.maxMinutes,
          }, 'cancel');
        } catch {
          console.error('ALARM cleanup failed: WfP is restored but Dynamic alarm holds need cancellation.');
        }
        throw importErr;
      }
    }
  }

  // 3. Strongly-consistent R2 cutover pointer + Atomic KV cutover
  const nextRegistry = {
    ...registry,
    runtime_mode: targetMode,
    bundle_r2_key: bundleR2Key,
    bundle_sha: bundleSha,
    quota_tier: quotaTier,
    do_classes: doClasses,
    has_assets: hasAssets,
    migrated_at: new Date().toISOString(),
    ...(opts.cohort === 'b' ? { migration_shards: cohortShards.map(({ className, objectId }) => ({ className, objectId })) } : {}),
  };
  try {
    await r2PutJson(
      apiToken,
      cfg.accountId,
      cfg.r2Bucket,
      `dynamic-bundles/${encodeURIComponent(dispatchScriptName)}/latest.json`,
      nextRegistry,
    );
    await kvPut(apiToken, cfg.accountId, cfg.appKvId, registryKey, JSON.stringify(nextRegistry));
  } catch (error) {
    if (opts.cohort === 'b') {
      console.error('CUTOVER incomplete: Dynamic traffic may already be active. Inspect routing before manual rollback.');
    }
    throw error;
  }

  let appProbe: { status: number; latencyMs: number } | undefined;
  if (opts.cohort === 'b') {
    console.log('CUTOVER complete (R2 + KV); polling app. Automatic rollback is disabled after cutover.');
    const appUrl = opts.env === 'prod'
      ? `https://${scriptName}-${orgSlug}.camelai.app/`
      : `https://${scriptName}-${orgSlug}.staging.camelai.app/`;
    try {
      await finishMigrationAlarmHolds({
        origin: cfg.dispatcherOrigin, secret: migrationHmacSecret, shards: cohortShards,
        fresh: opts.fresh, maxMinutes: opts.maxMinutes, deadline: cohortDeadline,
      }, 'release');
      appProbe = await pollMigratedApp(appUrl, { maxMinutes: opts.maxMinutes, deadline: cohortDeadline });
    } catch (error) {
      console.error('POST-CUTOVER probe failed: the app remains on Dynamic. Inspect before using the printed rollback command.');
      throw error;
    }
    console.log(`SUCCESS: ${dispatchScriptName} verified, cut over, and responding HTTP ${appProbe.status}`);
  }

  await legacyLiveGuard(cfg.dispatcherOrigin, migrationHmacSecret, dispatchScriptName, 'release', mutationToken);
  return {
    dispatchScriptName,
    status: 'migrated',
    runtime_mode: targetMode,
    bundle_r2_key: bundleR2Key,
    quota_tier: quotaTier,
    importedShards,
    ...(appProbe ? { appProbe } : {}),
    ...(exportedSecrets ? { exportedSecrets } : {}),
  };
}

export async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.rollback) {
    assertRollbackSelection(opts.rollback, opts.script, isProtectedEnterpriseScript(opts.rollback));
    if (opts.cohort || opts.scriptsFile || opts.orgSlug) throw new Error('--rollback cannot be combined with batch or cohort selection');
  }
  if (opts.fresh && opts.cohort !== 'b') throw new Error('--fresh requires --cohort b');
  if (opts.cohort === 'b' && opts.script === 'freight-analyzer--gmie6a' && !opts.fresh) {
    throw new Error('freight-analyzer--gmie6a has stale checkpoints; --fresh is required');
  }
  // An offline plan: no credentials, network, KV/R2, or local progress-log writes.
  if (opts.dryRun && opts.cohort === 'b') {
    console.log(JSON.stringify(cohortBDryRunPlan(opts), null, 2));
    if (opts.script) printRollback(opts, opts.script);
    return;
  }
  if (opts.dryRun && opts.rollback) {
    console.log(JSON.stringify({ status: 'offline_plan', action: 'rollback', script: opts.rollback, writes: false,
      disabled: true, eligible: false, requirement: 'Execution is disabled: eventual KV cannot prove the latest publication, and no reverse sync or write fence is available' }));
    printRollback(opts, opts.rollback);
    return;
  }
  if (opts.rollback) {
    throw new Error('ROLLBACK_DISABLED: eventual KV cannot prove the latest publication, and no reverse sync or write fence is available. Keep current routing and both copies intact; no reads or changes made');
  }
  const apiToken = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '';
  const migrationHmacSecret = process.env.MIGRATION_HMAC_SECRET || process.env.TOKEN_SIGNING_SECRET || '';
  if (!apiToken) {
    console.error('Error: CLOUDFLARE_API_TOKEN or CF_API_TOKEN is required.');
    process.exit(1);
  }
  const cfg = ENV_CONFIG[opts.env];


  if (!opts.cohort) {
    console.error('Error: --cohort a|b|c (or --rollback <name>) is required.');
    process.exit(1);
  }

  let targets: string[];
  if (opts.script) {
    targets = [opts.script];
  } else if (opts.scriptsFile) {
    targets = fs
      .readFileSync(opts.scriptsFile, 'utf8')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s && s.includes('--'))
      .filter((s) => !opts.orgSlug || extractOrgSlugFromDispatchName(s) === opts.orgSlug)
      .filter((s) => opts.includeEnterprise || !isProtectedEnterpriseScript(s));
  } else {
    const allScripts: Array<{ id: string; migration_tag?: string | null; modified_on?: string }> = [];
    let cursor = '';
    while (true) {
      const url = `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/workers/dispatch/namespaces/${cfg.dispatchNamespace}/scripts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
      const resp = await fetch(url, { headers: { Authorization: `Bearer ${apiToken}` } });
      if (!resp.ok) throw new Error(`List WfP scripts failed (${resp.status}): ${await resp.text()}`);
      const parsed = (await resp.json()) as {
        result?: Array<{ id: string; migration_tag?: string | null; modified_on?: string }>;
        result_info?: { cursor?: string };
      };
      const batch = parsed.result ?? [];
      allScripts.push(...batch);
      const next = parsed.result_info?.cursor ?? '';
      if (!next || next === cursor || batch.length === 0) break;
      cursor = next;
    }
    // Sort newest-first so active modern apps with R2/KV asset mirrors migrate first.
    allScripts.sort((a, b) => String(b.modified_on ?? '').localeCompare(String(a.modified_on ?? '')));
    targets = allScripts
      .filter((s) => s.id.includes('--'))
      .filter((s) => !opts.orgSlug || extractOrgSlugFromDispatchName(s.id) === opts.orgSlug)
      .filter((s) => (opts.cohort === 'a' ? !s.migration_tag : Boolean(s.migration_tag)))
      .filter((s) => opts.includeEnterprise || !isProtectedEnterpriseScript(s.id))
      .map((s) => s.id);
  }

  let matchedCount = 0;
  let nextIdx = 0;
  const workerCount = opts.script ? 1 : opts.concurrency;
  const runWorker = async () => {
    while (true) {
      if (!opts.script && matchedCount >= opts.limit) return;
      const idx = nextIdx++;
      if (idx >= targets.length) return;
      const script = targets[idx]!;
      try {
        const outcome = await migrateSingleScript(opts, apiToken, migrationHmacSecret, script);
        if (opts.script && opts.cohort === 'b' && outcome.status !== 'migrated' && outcome.status !== 'dry_run_ready') {
          process.exitCode = 1;
        }
        if (outcome.status === 'migrated' || outcome.status === 'dry_run_ready') {
          matchedCount += 1;
        }
        const line = JSON.stringify({ ts: new Date().toISOString(), ...outcome });
        console.log(line);
        fs.appendFileSync(opts.logFile, `${line}\n`);
      } catch (error) {
        process.exitCode = 1;
        const line = JSON.stringify({
          ts: new Date().toISOString(),
          dispatchScriptName: script,
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
        console.error(line);
        fs.appendFileSync(opts.logFile, `${line}\n`);
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
