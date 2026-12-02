#!/usr/bin/env bun
/**
 * Complete pending lazy Durable Object migrations for `dynamic_migrating` apps.
 *
 * For every `dynamic_migrating` registry entry it enumerates the DO instances that still hold
 * state in the legacy Workers-for-Platforms script (Cloudflare DO namespace objects API), asks the
 * dispatcher to run the lazy migration for each one through the signed
 * `/__chiridion_migrate/import` endpoint (no user traffic involved; budgeted + resumable), and when
 * every instance is accounted for flips the registry entry to `dynamic`.
 *
 * Safety invariants:
 *  - Only `dynamic_migrating` entries are ever touched; `dynamic` apps are skipped untouched.
 *  - Protected/enterprise apps require matching --script and COMPLETE_ENTERPRISE_SCRIPT;
 *    that opt-in cannot run with --all, and freight-analyzer--gmie6a always stays excluded.
 *  - Unknown names import through the dispatcher's coordinated pending-by-hex path. The hex
 *    supervisor owns the data; later name resolution adopts that destination without copying rows.
 *  - An app flips only when EVERY addressable instance has a terminal import and durable status.
 *    A v4 namespace rejection proof is rechecked and durably recorded before excluding an ID.
 *    Missing receipts on pre-existing terminal imports are reported, never force-reimported.
 *  - Idempotent and resumable: `/import` returns `already_migrated` for finished shards.
 *
 * Usage:
 *   # CF_API_TOKEN and MIGRATION_HMAC_SECRET are loaded in the operator's environment.
 *   # HMAC is optional for dry-run discovery; include it for read-only counts/readiness probes.
 *   bun scripts/complete-lazy-migrations.ts --env prod --all --dry-run --out /tmp/hex-plan.json --log-file /tmp/hex-plan.jsonl
 *   bun scripts/complete-lazy-migrations.ts --env prod --all --limit 5 --concurrency 1 --out /tmp/hex-canary.json --log-file /tmp/hex-canary.jsonl
 *   bun scripts/complete-lazy-migrations.ts --env prod --all --concurrency 3 --out /tmp/hex-all.json --log-file /tmp/hex-all.jsonl
 *
 * Real runs first refresh the installed WfP export shim and persist the R2 hex-routing marker.
 * Keep both (and the source namespaces) after the flip so as-yet-unseen names can still adopt.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import path from 'node:path';
import { dynamicCutoverPointerKey, dynamicDoAliasKey, dynamicDoHexRoutingKey } from '../workers/main/src/dynamic-worker-registry';
import {
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
  signMigrationRequest,
  verifySqliteSequenceParity,
} from '../workers/dispatcher/src/dynamic/migration-protocol';
import type { MigrationVerification } from '../workers/dispatcher/src/dynamic/supervisor-do';
import { READ_ONLY_MIGRATION_DISPATCHER_ORIGINS } from '../workers/dispatcher/src/dynamic/read-only-verification-auth';
import { normalizeImportError, safeUnaddressableEvidence, type UnaddressableEvidence, type ImportErrorEnvelope } from '../workers/dispatcher/src/dynamic/import-errors';
import { refreshLazyShim, ShimRefreshError } from './lib/refresh-lazy-shim';

const ACCOUNT_ID = '85bbd288051330fb51ee1c86031a299b';
export const ENV_CONFIG = {
  staging: {
    dispatchNamespace: 'chiridion-platform-staging',
    appKvId: 'e894eb2caf1641ad8870da994b992fce',
    r2Bucket: 'chiridion-sandbox',
    dispatcherOrigin: 'https://chiridion-dispatcher-staging.miguel-85b.workers.dev',
  },
  prod: {
    dispatchNamespace: 'chiridion-platform',
    appKvId: '0ee80299e67c4c7fa0c1ad618b7e7a9c',
    r2Bucket: 'chiridion-sandbox',
    dispatcherOrigin: 'https://custom-domains.camelai.app',
  },
} as const;

const HEX_ID_RE = /^[0-9a-f]{64}$/i;
const IMPORT_BUDGET_MS = 20_000;
const MAX_IMPORT_ROUNDS = 40;
const MAX_IMPORT_RESPONSE_BYTES = 512 * 1024;
const MAX_IMPORT_ERROR_RESPONSE_BYTES = 8 * 1024;

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------

export interface BundleSourceScan {
  usesIdFromName: boolean;
  /** Literal names passed to idFromName/getByName, in `name:<x>` identity form. */
  staticNames: string[];
  /** True when some idFromName/getByName argument is not a short string literal. */
  dynamicNames: boolean;
}

export function scanBundleSource(jsSource: string): BundleSourceScan {
  const staticNames = new Set<string>();
  let dynamicNames = false;
  let usesIdFromName = false;
  for (const m of jsSource.matchAll(/\.(?:idFromName|getByName)\(\s*([^)]+?)\s*\)/g)) {
    usesIdFromName = true;
    const lit = m[1]!.trim().match(/^["']([^"'\\]{1,64})["']$/);
    if (lit) staticNames.add(`name:${lit[1]}`);
    else dynamicNames = true;
  }
  return { usesIdFromName, staticNames: [...staticNames], dynamicNames };
}

export type InstanceResolution =
  | { kind: 'aliased'; objectId: string }
  | { kind: 'hex'; objectId: string }
  | { kind: 'hex_pending'; objectId: string; reason: string }
  | { kind: 'unresolved'; reason: string };

/**
 * Decide which supervisor identity live traffic uses for a legacy DO hex id.
 * `aliasTarget` is the canonical id from the hex->name alias KV record, if any.
 */
export function resolveInstance(
  hexId: string,
  aliasTarget: string | null,
  scan: BundleSourceScan,
  nameHexes: ReadonlyMap<string, string>,
): InstanceResolution {
  if (aliasTarget) return { kind: 'aliased', objectId: aliasTarget };
  // A static name whose shim-reported hex matched this instance (learned in a prior probe).
  const named = nameHexes.get(hexId);
  if (named) return { kind: 'aliased', objectId: named };
  if (scan.usesIdFromName) {
    return {
      kind: 'hex_pending',
      objectId: hexId,
      reason: scan.dynamicNames
        ? 'app uses dynamic idFromName; instance name unknown'
        : 'instance not reachable through its static names',
    };
  }
  return { kind: 'hex', objectId: hexId };
}

export interface ImportOutcome {
  ok: boolean;
  status?: string;
  hexId?: string;
  error?: string;
  errorCode?: ImportErrorEnvelope['errorCode'];
  retryable?: boolean;
  phase?: ImportErrorEnvelope['phase'];
  retryAfterSeconds?: number;
  httpStatus?: number;
  verification?: 'verified' | 'legacy_terminal';
  shimVersion?: number;
  sourceHttpStatus?: number;
  unaddressableEvidence?: UnaddressableEvidence;
}

export function isImportDone(o: ImportOutcome): boolean {
  return o.ok && (o.status === 'migrated' || o.status === 'empty' || o.status === 'already_migrated');
}

/** Never treat an omitted source as a successful import or trust a generic routing error. */
export function isUnaddressable(outcome: ImportOutcome, hexId: string): boolean {
  const proof = safeUnaddressableEvidence(outcome.unaddressableEvidence);
  return HEX_ID_RE.test(hexId) && !outcome.ok && outcome.status === 'unaddressable' &&
    outcome.errorCode === 'WFP_HEX_UNADDRESSABLE' && outcome.retryable === false &&
    outcome.phase === 'routing' && outcome.sourceHttpStatus === 400 && outcome.shimVersion === 4 &&
    proof?.hexHash === createHash('sha256').update(hexId.toLowerCase()).digest('hex');
}

/** Decide whether an app can be flipped to `dynamic`. */
export function canFlip(input: {
  runtimeMode: string | undefined;
  instances: Array<{ resolution: InstanceResolution; outcome?: ImportOutcome; hexId?: string }>;
}): { flip: boolean; reason: string } {
  if (input.runtimeMode !== 'dynamic_migrating') return { flip: false, reason: 'not_dynamic_migrating' };
  for (const i of input.instances) {
    if (i.outcome && i.hexId && isUnaddressable(i.outcome, i.hexId)) continue;
    if (i.resolution.kind === 'unresolved') return { flip: false, reason: `unresolved: ${i.resolution.reason}` };
    if (!i.outcome || !isImportDone(i.outcome)) {
      return { flip: false, reason: `import_incomplete: ${i.outcome?.error ?? i.outcome?.status ?? 'not run'}` };
    }
  }
  return { flip: true, reason: input.instances.some((i) => i.outcome?.status === 'unaddressable')
    ? 'all_addressable_instances_migrated' : 'all_instances_migrated' };
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = Array.from<R>({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

type Fetcher = typeof fetch;

export interface Ctx {
  env: keyof typeof ENV_CONFIG;
  apiToken: string;
  hmacSecret: string;
  fetcher: Fetcher;
  log: (entry: Record<string, unknown>) => void;
  estimateRows?: boolean;
  /** Validated exact --script / COMPLETE_ENTERPRISE_SCRIPT pair, never a broad bypass. */
  enterpriseScript?: string;
}

async function cf<T>(ctx: Ctx, url: string, init: RequestInit = {}, attempts = 5): Promise<T> {
  for (let a = 1; ; a += 1) {
    const resp = await ctx.fetcher(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${ctx.apiToken}` },
    });
    if ((resp.status === 429 || resp.status >= 500) && a < attempts) {
      await resp.text().catch(() => {});
      await new Promise((r) => setTimeout(r, Math.min(20_000, 1000 * 2 ** a)));
      continue;
    }
    const text = await resp.text();
    if (!resp.ok) throw new Error(`CF API ${init.method ?? 'GET'} ${new URL(url).pathname} -> ${resp.status}`);
    return JSON.parse(text) as T;
  }
}

const kvUrl = (env: Ctx['env'], key?: string) =>
  `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/storage/kv/namespaces/${ENV_CONFIG[env].appKvId}/${
    key === undefined ? 'keys' : `values/${encodeURIComponent(key)}`
  }`;

export async function kvGetText(ctx: Ctx, key: string): Promise<string | null> {
  const resp = await ctx.fetcher(kvUrl(ctx.env, key), { headers: { Authorization: `Bearer ${ctx.apiToken}` } });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`KV GET ${key} -> ${resp.status}`);
  return resp.text();
}

export async function listKvKeys(ctx: Ctx, prefix: string): Promise<string[]> {
  const names: string[] = [];
  const cursors = new Set<string>();
  let cursor = '';
  do {
    const query = new URLSearchParams({ prefix, limit: '1000', ...(cursor ? { cursor } : {}) });
    const page = await cf<{ result: Array<{ name: string }>; result_info?: { cursor?: string }; success?: boolean }>(ctx, `${kvUrl(ctx.env)}?${query}`);
    if (page.success === false || !Array.isArray(page.result) || page.result.some((key) => !key?.name?.startsWith(prefix))) {
      throw new Error('Invalid KV key inventory');
    }
    names.push(...page.result.map((key) => key.name));
    cursor = page.result_info?.cursor ?? '';
    if (typeof cursor !== 'string' || (cursor && cursors.has(cursor))) throw new Error('Invalid KV key inventory cursor');
    cursors.add(cursor);
  } while (cursor);
  return names;
}

async function kvPutText(ctx: Ctx, key: string, value: string): Promise<void> {
  const resp = await ctx.fetcher(kvUrl(ctx.env, key), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${ctx.apiToken}`, 'Content-Type': 'text/plain; charset=utf-8' },
    body: value,
  });
  if (!resp.ok) throw new Error(`KV PUT ${key} -> ${resp.status}`);
}

// Keep in sync with PROTECTED_ENTERPRISE_ORG_SLUGS in migrate-dynamic-workers.ts (not imported:
// that module pulls in esbuild).
const PROTECTED_ORG_SLUGS = new Set([
  'gmie6a', 'seclock', 'qn5nuk', 'brandrankai-bc3', 'rubicon9-c7c', 'rubicon9-e75', 'r17qk2', 'sanjay-05a', '6itpbw',
]);
const isProtectedEnterpriseScript = (script: string) => {
  const i = script.indexOf('--');
  return i >= 0 && PROTECTED_ORG_SLUGS.has(script.slice(i + 2));
};

// camelAI's own team workspaces. They sit on the enterprise tier but hold no customer data, so
// an operator may opt them in with COMPLETE_INTERNAL_TEAM_ORGS=1. Customer apps require the
// separate exact-script opt-in below, and held apps stay excluded regardless.
export const INTERNAL_TEAM_ORG_SLUGS = new Set([
  'camelai-team-d9e', 'ms-workspace-b3c', 'illianas-workspace-9bf', 'isabellas-workspace-613',
]);
const orgSlugOf = (script: string) => {
  const i = script.indexOf('--');
  return i >= 0 ? script.slice(i + 2) : '';
};

/** An enterprise opt-in authorizes only its exact script; explicitly held apps remain excluded. */
export function isExcludedApp(script: string, registry: Record<string, any>, enterpriseScript?: string): boolean {
  if (script === 'freight-analyzer--gmie6a') return true;
  if (enterpriseScript) return script !== enterpriseScript;
  if (isProtectedEnterpriseScript(script)) return true;
  if (String(registry.quota_tier ?? '').toLowerCase() !== 'enterprise') return false;
  const internalOptIn = process.env.COMPLETE_INTERNAL_TEAM_ORGS === '1';
  return !(internalOptIn && INTERNAL_TEAM_ORG_SLUGS.has(orgSlugOf(script)));
}

async function listMigratingScripts(ctx: Ctx, selectedScript?: string): Promise<Array<{ script: string; registry: Record<string, any> }>> {
  const keys: string[] = [];
  let cursor = '';
  if (selectedScript) keys.push(`script:${selectedScript}`);
  while (!selectedScript) {
    const page = await cf<{ result: Array<{ name: string }>; result_info?: { cursor?: string } }>(
      ctx,
      `${kvUrl(ctx.env)}?prefix=script:&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    keys.push(...page.result.map((k) => k.name));
    cursor = page.result_info?.cursor ?? '';
    if (!cursor) break;
  }
  const found: Array<{ script: string; registry: Record<string, any> }> = [];
  await mapLimit(keys, 8, async (key) => {
    const raw = await kvGetText(ctx, key);
    if (!raw) return;
    const registry = JSON.parse(raw) as Record<string, any>;
    if (isExcludedApp(key.slice('script:'.length), registry, ctx.enterpriseScript)) {
      if (selectedScript) throw new Error('Selected app is excluded; enterprise apps require matching --script and COMPLETE_ENTERPRISE_SCRIPT (held apps cannot be opted in)');
      return;
    }
    if (registry.runtime_mode === 'dynamic_migrating') found.push({ script: key.slice('script:'.length), registry });
  });
  return found.sort((a, b) => a.script.localeCompare(b.script));
}

export interface DoNamespace {
  id: string;
  script: string;
  class: string;
  dispatch_namespace?: string;
}

export async function listDoNamespaces(ctx: Ctx): Promise<Map<string, DoNamespace[]>> {
  const byScript = new Map<string, DoNamespace[]>();
  for (let page = 1; ; page += 1) {
    const r = await cf<{ result: DoNamespace[]; result_info: { total_count: number; per_page: number }; success?: boolean }>(
      ctx,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/durable_objects/namespaces?per_page=100&page=${page}`,
    );
    if (r.success === false || !Array.isArray(r.result) || !Number.isSafeInteger(r.result_info?.total_count) ||
        !Number.isSafeInteger(r.result_info?.per_page) || r.result_info.per_page <= 0) throw new Error('Invalid DO namespace inventory');
    for (const ns of r.result) {
      if (ns.dispatch_namespace !== ENV_CONFIG[ctx.env].dispatchNamespace) continue;
      const list = byScript.get(ns.script) ?? [];
      list.push(ns);
      byScript.set(ns.script, list);
    }
    if (page * r.result_info.per_page >= r.result_info.total_count) break;
  }
  return byScript;
}

interface NamespaceObject {
  id: string;
  hasStoredData?: boolean;
  // The public objects API currently guarantees only id/hasStoredData. Preserve optional
  // byte metadata when returned, and report unknown rather than inventing a size otherwise.
  storageSizeBytes?: number;
  databaseSize?: number;
}

export async function listObjects(ctx: Ctx, namespaceId: string): Promise<NamespaceObject[]> {
  const out: NamespaceObject[] = [];
  const cursors = new Set<string>();
  let cursor = '';
  do {
    const r = await cf<{ result: NamespaceObject[]; result_info?: { cursor?: string }; success?: boolean }>(
      ctx,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/durable_objects/namespaces/${namespaceId}/objects?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    if (r.success === false || !Array.isArray(r.result)) throw new Error('Invalid DO object inventory');
    out.push(...r.result);
    cursor = r.result_info?.cursor ?? '';
    if (typeof cursor !== 'string' || (cursor && cursors.has(cursor))) throw new Error('Invalid DO object inventory cursor');
    cursors.add(cursor);
  } while (cursor);
  return out;
}

async function loadBundleScan(ctx: Ctx, registry: Record<string, any>): Promise<BundleSourceScan | null> {
  const key = typeof registry.bundle_r2_key === 'string' ? registry.bundle_r2_key : '';
  if (!key) return null;
  const resp = await ctx.fetcher(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/r2/buckets/${ENV_CONFIG[ctx.env].r2Bucket}/objects/${key.split('/').map(encodeURIComponent).join('/')}`,
    { headers: { Authorization: `Bearer ${ctx.apiToken}` } },
  );
  if (!resp.ok) return null;
  const bundle = (await resp.json()) as { modules?: Record<string, { type: string; content: string }> };
  const source = Object.values(bundle.modules ?? {})
    .filter((m) => m.type === 'js')
    .map((m) => m.content)
    .join('\n');
  return scanBundleSource(source);
}

interface ShardIdentity {
  dispatchScriptName: string;
  className: string;
  objectId: string;
}

export interface CompletionStatus {
  ok: boolean;
  hexRoutingVersion?: number;
  state: { status: string; legacyHexId?: string } | null;
  checkpoint: { totalRows: number; streamedKvCount: number; databaseSize: number } | null;
  verification?: MigrationVerification | null;
}

export async function readShard<T>(ctx: Ctx, shard: ShardIdentity, op: 'status' | 'accept-destination-status' | 'verify-counts' | 'resolve-id'): Promise<T> {
  const endpoint = op === 'status' || op === 'accept-destination-status' ? 'status' : 'shim-read';
  const origin = op === 'accept-destination-status' ? READ_ONLY_MIGRATION_DISPATCHER_ORIGINS[ctx.env] : ENV_CONFIG[ctx.env].dispatcherOrigin;
  const url = new URL(`/__chiridion_migrate/${endpoint}`, origin);
  for (const key of ['dispatchScriptName', 'className', 'objectId'] as const) url.searchParams.set(key, shard[key]);
  if (op === 'accept-destination-status') url.searchParams.set('view', 'accept-destination');
  if (endpoint === 'shim-read') url.searchParams.set('op', op);
  const ts = Date.now();
  const sig = await signMigrationRequest(ctx.hmacSecret, `${op}:${shard.dispatchScriptName}:${shard.className}:${shard.objectId}`, ts);
  const response = await ctx.fetcher(url.toString(), {
    headers: { [MIGRATION_TS_HEADER]: String(ts), [MIGRATION_SIG_HEADER]: sig },
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`${endpoint} HTTP ${response.status}`);
  const json = await response.json() as T & { ok?: boolean };
  if (!json?.ok) throw new Error(`${endpoint} returned non-success`);
  return json;
}

/** Probe the raw enumerated ID, not an alias. resolve-id never constructs a DO stub. */
async function probeUnaddressable(ctx: Ctx, script: string, inst: PendingInstance): Promise<ImportOutcome | null> {
  const url = new URL('/__chiridion_migrate/shim-read', ENV_CONFIG[ctx.env].dispatcherOrigin);
  url.searchParams.set('dispatchScriptName', script);
  url.searchParams.set('className', inst.className);
  url.searchParams.set('objectId', inst.hexId);
  url.searchParams.set('op', 'resolve-id');
  try {
    const ts = Date.now();
    const sig = await signMigrationRequest(ctx.hmacSecret, `resolve-id:${script}:${inst.className}:${inst.hexId}`, ts);
    const response = await ctx.fetcher(url.toString(), {
      headers: { [MIGRATION_TS_HEADER]: String(ts), [MIGRATION_SIG_HEADER]: sig },
      signal: AbortSignal.timeout(30_000), redirect: 'error',
    });
    const parsed = await readImportResponse(response);
    if (response.ok || 'errorCode' in parsed) return null;
    const sourceStatus = Number(response.headers.get('x-chiridion-shim-source-status') || response.status);
    const failure = normalizeImportError(parsed.value, { httpStatus: sourceStatus });
    const outcome: ImportOutcome = { ...failure, status: 'unaddressable', sourceHttpStatus: sourceStatus };
    return isUnaddressable(outcome, inst.hexId) ? outcome : null;
  } catch { return null; }
}

/** Corroborate the shim's candidate set against current control-plane metadata. */
async function verifyAddressabilityBindings(ctx: Ctx, script: string, outcome: ImportOutcome): Promise<Record<string, string>> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/dispatch/namespaces/${encodeURIComponent(ENV_CONFIG[ctx.env].dispatchNamespace)}/scripts/${encodeURIComponent(script)}/settings`;
  const response = await ctx.fetcher(url, { headers: { Authorization: `Bearer ${ctx.apiToken}` }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('Current namespace bindings could not be verified before cutover');
  const payload = await response.json() as { success?: boolean; result?: { bindings?: Array<Record<string, unknown>> } };
  if (payload.success === false || !Array.isArray(payload.result?.bindings)) throw new Error('Current namespace binding metadata is incomplete');
  const bindings: Record<string, string> = Object.create(null);
  for (const binding of payload.result.bindings) {
    if (binding.type !== 'durable_object_namespace') continue;
    if (typeof binding.name !== 'string') throw new Error('Current namespace binding metadata is incomplete');
    bindings[binding.name] = typeof binding.namespace_id === 'string' ? binding.namespace_id : '';
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(Object.entries(bindings)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex');
  if (fingerprint !== outcome.unaddressableEvidence?.bindingFingerprint ||
      Object.keys(bindings).length !== outcome.unaddressableEvidence?.bindingsChecked) {
    throw new Error('Unaddressable proof does not cover the current namespace bindings');
  }
  return bindings;
}

async function recordUnaddressable(ctx: Ctx, script: string, inst: PendingInstance, checkedBindings: Record<string, string>): Promise<void> {
  // Append a separate record per observation. A rerun never overwrites prior evidence.
  const recordedAt = new Date().toISOString();
  const key = `dynamic-do-unaddressable:${script}:${inst.className}:${inst.namespaceId}:${inst.hexId}:${recordedAt}:${crypto.randomUUID()}`;
  await kvPutText(ctx, key, JSON.stringify({
    status: 'unaddressable', reviewRequired: true, script, className: inst.className,
    namespaceId: inst.namespaceId, hexId: inst.hexId, evidence: inst.outcome, checkedBindings, recordedAt,
  }));
  ctx.log({ event: 'unaddressable_review', script, className: inst.className, hex: inst.hexId, namespaceId: inst.namespaceId, reviewKey: key });
}

/** Check the durable import receipt, not live user state: an adopted app may already be writing. */
export function verifyCompletion(status: CompletionStatus, allowLegacy: boolean): 'verified' | 'legacy_terminal' {
  if (!['migrated', 'empty'].includes(status.state?.status ?? '') || status.checkpoint !== null) {
    throw new Error('Import is not durably complete');
  }
  const receipt = status.verification;
  if (!receipt) {
    if (status.state?.status === 'empty') return 'verified';
    if (allowLegacy) return 'legacy_terminal';
    throw new Error('New import has no verification receipt');
  }
  const { source, target } = receipt;
  if (!source || !target || !Number.isFinite(receipt.startedAt) || !Number.isFinite(receipt.completedAt) ||
      receipt.completedAt < receipt.startedAt || target.integrityOk !== true) {
    throw new Error('Invalid import verification receipt');
  }
  const tables = new Set([...Object.keys(source.tableCounts), ...Object.keys(target.tableCounts)]);
  for (const table of tables) {
    const count = source.tableCounts[table];
    if (!Number.isSafeInteger(count) || count! < 0 || count !== target.tableCounts[table]) {
      throw new Error('Import table count mismatch');
    }
  }
  if (!Number.isSafeInteger(source.kvCount) || source.kvCount < 0 || source.kvCount !== target.kvCount) {
    throw new Error('Import KV count mismatch');
  }
  const sequenceCheck = verifySqliteSequenceParity(
    source.autoIncrementTables,
    source.sqliteSequence,
    target.sqliteSequence,
  );
  if (!sequenceCheck.ok) {
    throw new Error(
      sequenceCheck.reason === 'duplicate'
        ? 'Duplicate import sqlite_sequence entry'
        : 'Import sqlite_sequence mismatch',
    );
  }
  if (source.alarmMs === null ? target.alarmMs !== null :
    !Number.isFinite(source.alarmMs) || !Number.isFinite(target.alarmMs) || target.alarmMs! < source.alarmMs) {
    throw new Error('Import alarm was not restored');
  }
  return 'verified';
}

function importFailure(value: unknown, phase: ImportErrorEnvelope['phase'], httpStatus?: number): ImportOutcome {
  return {
    ...normalizeImportError(value, { phase, httpStatus }),
    ...(httpStatus === undefined ? {} : { httpStatus }),
  };
}

/** Do not retain or print arbitrary upstream bodies, including oversized error pages. */
async function readImportResponse(response: Response): Promise<
  { value: unknown } | { errorCode: 'IMPORT_RESPONSE_TOO_LARGE' | 'IMPORT_MALFORMED_RESPONSE' | 'IMPORT_NETWORK_ERROR' }
> {
  const maxBytes = response.status === 200 ? MAX_IMPORT_RESPONSE_BYTES : MAX_IMPORT_ERROR_RESPONSE_BYTES;
  const reader = response.body?.getReader();
  if (!reader) return { errorCode: 'IMPORT_MALFORMED_RESPONSE' };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        // Cancellation may itself wait on an untrusted producer; do not await it.
        void reader.cancel().catch(() => {});
        return { errorCode: 'IMPORT_RESPONSE_TOO_LARGE' };
      }
      chunks.push(chunk.value);
    }
  } catch {
    return { errorCode: 'IMPORT_NETWORK_ERROR' };
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { value: JSON.parse(new TextDecoder().decode(joined)) };
  } catch {
    return { errorCode: 'IMPORT_MALFORMED_RESPONSE' };
  }
}

export async function postImport(
  ctx: Ctx,
  body: ShardIdentity & { orgId: string; pendingByHex?: boolean },
): Promise<ImportOutcome> {
  // Fail before sending a mutation to a dispatcher which predates coordinated hex imports.
  if (body.pendingByHex) {
    try {
      const status = await readShard<CompletionStatus>(ctx, body, 'status');
      if (status.hexRoutingVersion !== 1) return importFailure({ errorCode: 'IMPORT_CONFIGURATION_ERROR' }, 'status');
    } catch (error) {
      return importFailure(error, 'status');
    }
  }
  let resume = false;
  for (let round = 0; round < MAX_IMPORT_ROUNDS; round += 1) {
    const ts = Date.now();
    const sig = await signMigrationRequest(ctx.hmacSecret, '/__chiridion_migrate/import', ts);
    let resp: Response;
    try {
      resp = await ctx.fetcher(`${ENV_CONFIG[ctx.env].dispatcherOrigin}/__chiridion_migrate/import`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [MIGRATION_TS_HEADER]: String(ts),
          [MIGRATION_SIG_HEADER]: sig,
        },
        body: JSON.stringify({ ...body, resume, budgetMs: IMPORT_BUDGET_MS }),
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
      });
    } catch {
      return importFailure({ errorCode: 'IMPORT_NETWORK_ERROR' }, 'transport');
    }
    const parsed = await readImportResponse(resp);
    if ('errorCode' in parsed) return importFailure(parsed, 'response', resp.status);
    const json = parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)
      ? parsed.value as Record<string, unknown> : null;
    if (!resp.ok || json?.ok !== true) {
      // The shared classifier only emits allowlisted codes and fixed safe messages.
      const failure = importFailure(json, 'import', resp.status);
      ctx.log({ event: 'import_error_body', script: body.dispatchScriptName,
        className: body.className, objectId: body.objectId, httpStatus: resp.status,
        body: failure });
      return failure;
    }
    if (json.status === 'in_progress') {
      resume = true;
      continue;
    }
    if (typeof json.status !== 'string' || !isImportDone({ ok: true, status: json.status })) {
      return importFailure({ errorCode: 'IMPORT_MALFORMED_RESPONSE' }, 'response', resp.status);
    }
    try {
      const status = await readShard<CompletionStatus>(ctx, body, 'status');
      if (body.pendingByHex && status.state?.legacyHexId !== body.objectId) {
        return importFailure({ errorCode: 'IMPORT_ROUTING_GUARD' }, 'verify', resp.status);
      }
      const verification = verifyCompletion(status, json.status === 'already_migrated');
      return { ok: true, status: json.status, hexId: typeof json.hexId === 'string' ? json.hexId : status.state?.legacyHexId, verification };
    } catch {
      return importFailure({ errorCode: 'IMPORT_INTEGRITY_ERROR' }, 'verify', resp.status);
    }
  }
  return importFailure({ errorCode: 'IMPORT_TIMEOUT' }, 'import');
}

function r2ObjectUrl(ctx: Ctx, key: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/r2/buckets/${ENV_CONFIG[ctx.env].r2Bucket}/objects/${encodeURIComponent(key)}`;
}

export async function readR2Object(ctx: Ctx, key: string): Promise<string | null> {
  const response = await ctx.fetcher(r2ObjectUrl(ctx, key), { headers: { Authorization: `Bearer ${ctx.apiToken}` } });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`R2 GET ${key} -> ${response.status}`);
  return response.text();
}

export async function flipToDynamic(ctx: Ctx, script: string, expected?: {
  registryRaw: string; pointerRaw: string | null; evidenceExpiresAt: number;
}): Promise<boolean> {
  const key = `script:${script}`;
  // Re-read right before the write: never overwrite an entry that changed under us.
  const raw = await kvGetText(ctx, key);
  if (!raw) throw new Error('registry vanished');
  if (expected && raw !== expected.registryRaw) throw new Error('Registry changed before cutover');
  const registry = JSON.parse(raw) as Record<string, any>;
  if (registry.runtime_mode !== 'dynamic_migrating' || isExcludedApp(script, registry, ctx.enterpriseScript)) return false;
  registry.runtime_mode = 'dynamic';
  const r2Key = dynamicCutoverPointerKey(script);
  const r2Url = r2ObjectUrl(ctx, r2Key);
  const pointerRaw = expected ? await readR2Object(ctx, r2Key) : await ctx.fetcher(r2Url, {
    headers: { Authorization: `Bearer ${ctx.apiToken}` },
  }).then((response) => response.ok ? response.text() : null);
  if (expected && pointerRaw !== expected.pointerRaw) throw new Error('R2 cutover pointer changed before cutover');
  if (expected && Date.now() > expected.evidenceExpiresAt) throw new Error('Receipt expired before cutover');
  if (pointerRaw !== null) {
    const pointer = JSON.parse(pointerRaw) as Record<string, any>;
    if (pointer.runtime_mode === 'dynamic_migrating') {
      const put = await ctx.fetcher(r2Url, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ctx.apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pointer, runtime_mode: 'dynamic' }),
      });
      if (!put.ok) throw new Error(`R2 pointer PUT -> ${put.status}`);
    }
  }
  if (expected && await kvGetText(ctx, key) !== raw) throw new Error('Registry changed during cutover');
  if (expected && Date.now() > expected.evidenceExpiresAt) throw new Error('Receipt expired before the registry update');
  await kvPutText(ctx, key, JSON.stringify(registry));
  return true;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface PendingInstance {
  className: string;
  namespaceId: string;
  hexId: string;
  resolution: InstanceResolution;
  outcome?: ImportOutcome;
  bytes: number | null;
  estimatedRowsWritten: number | null;
  estimateError?: string;
}

export interface AppPlan {
  script: string;
  orgId: string;
  classes: string[];
  instances: PendingInstance[];
  scan: BundleSourceScan | null;
  summary: ReturnType<typeof summarizeInstances>;
  readiness?: { dispatcher: boolean; shimResolveId: boolean; error?: string };
  result?: { flipped: boolean; reason: string };
}

/** Base import writes only; indexes, FTS rebuilds, metadata, checkpoints and retries add writes. */
export function summarizeInstances(instances: PendingInstance[]) {
  const knownBytes = instances.filter((i) => i.bytes !== null);
  const knownRows = instances.filter((i) => i.estimatedRowsWritten !== null);
  return {
    instances: instances.length,
    resolvable: instances.filter((i) => i.resolution.kind === 'aliased' || i.resolution.kind === 'hex').length,
    hexImportable: instances.filter((i) => i.resolution.kind === 'hex_pending').length,
    unresolved: instances.filter((i) => i.resolution.kind === 'unresolved').length,
    unaddressable: instances.filter((i) => i.outcome && isUnaddressable(i.outcome, i.hexId)).length,
    bytes: knownBytes.length === instances.length ? knownBytes.reduce((n, i) => n + i.bytes!, 0) : null,
    knownBytes: knownBytes.reduce((n, i) => n + i.bytes!, 0),
    instancesWithBytes: knownBytes.length,
    estimatedRowsWritten: knownRows.length === instances.length ? knownRows.reduce((n, i) => n + i.estimatedRowsWritten!, 0) : null,
    knownEstimatedRowsWritten: knownRows.reduce((n, i) => n + i.estimatedRowsWritten!, 0),
    instancesWithRowEstimates: knownRows.length,
    // https://developers.cloudflare.com/durable-objects/platform/pricing/: $1/million rows.
    estimatedRowsWrittenCostUsd: knownRows.length === instances.length
      ? knownRows.reduce((n, i) => n + i.estimatedRowsWritten!, 0) / 1_000_000 : null,
    estimateBasis: 'One write per source SQL/KV row at $1/million; excludes indexes, FTS rebuilds, schema, metadata, checkpoints, retries and included allowance. Not a bill or upper bound.',
  };
}

export async function planApp(
  ctx: Ctx,
  script: string,
  registry: Record<string, any>,
  namespaces: DoNamespace[],
): Promise<AppPlan> {
  const scan = (await loadBundleScan(ctx, registry)) ?? { usesIdFromName: true, staticNames: [], dynamicNames: true };
  const instances: PendingInstance[] = [];
  for (const ns of namespaces) {
    const objects = await listObjects(ctx, ns.id);
    for (const o of objects) {
      if (o.hasStoredData === false) continue;
      const alias = await kvGetText(ctx, dynamicDoAliasKey(script, ns.class, o.id));
      const rawBytes = o.storageSizeBytes ?? o.databaseSize;
      const instance: PendingInstance = {
        className: ns.class,
        namespaceId: ns.id,
        hexId: o.id,
        resolution: HEX_ID_RE.test(o.id) ? resolveInstance(o.id, alias, scan, new Map())
          : { kind: 'unresolved', reason: 'Namespace API returned an invalid hex ID' },
        bytes: typeof rawBytes === 'number' && Number.isSafeInteger(rawBytes) && rawBytes >= 0 ? rawBytes : null,
        estimatedRowsWritten: null,
      };
      if (ctx.estimateRows && ctx.hmacSecret) {
        try {
          const counts = await readShard<{ ok: boolean; tableCounts: Record<string, number>; kvCount: number }>(ctx,
            { dispatchScriptName: script, className: ns.class, objectId: o.id }, 'verify-counts');
          const values = [...Object.values(counts.tableCounts), counts.kvCount];
          if (values.some((value) => !Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid row counts');
          instance.estimatedRowsWritten = values.reduce((a, b) => a + b, 0);
        } catch {
          instance.estimateError = 'Read-only source counts unavailable';
        }
      } else {
        instance.estimateError = ctx.estimateRows ? 'MIGRATION_HMAC_SECRET required for read-only source row counts' : 'Row estimation only runs during dry run';
      }
      instances.push(instance);
    }
  }
  const plan: AppPlan = {
    script,
    orgId: String(registry.org_id ?? ''),
    classes: namespaces.map((n) => n.class),
    instances,
    scan,
    summary: summarizeInstances(instances),
  };
  if (ctx.estimateRows && ctx.hmacSecret && instances.length > 0) {
    const first = instances[0]!;
    const shard = { dispatchScriptName: script, className: first.className, objectId: first.hexId };
    plan.readiness = { dispatcher: false, shimResolveId: false };
    try {
      const status = await readShard<CompletionStatus>(ctx, shard, 'status');
      plan.readiness.dispatcher = status.hexRoutingVersion === 1;
      const resolved = await readShard<{ ok: boolean; hexId: string }>(ctx, shard, 'resolve-id');
      plan.readiness.shimResolveId = resolved.hexId === first.hexId;
    } catch {
      plan.readiness.error = 'Dispatcher or shim read-only readiness probe unavailable';
    }
  }
  return plan;
}

export async function executeApp(ctx: Ctx, plan: AppPlan, registry: Record<string, any>, concurrency: number): Promise<void> {
  // Recheck discovery before changing the source shim or publishing any routing marker.
  const currentRaw = await kvGetText(ctx, `script:${plan.script}`);
  if (!currentRaw) throw new Error('registry vanished');
  const current = JSON.parse(currentRaw) as Record<string, any>;
  if (current.runtime_mode !== 'dynamic_migrating' || isExcludedApp(plan.script, current, ctx.enterpriseScript)) {
    plan.result = { flipped: false, reason: 'registry_changed_or_excluded' };
    return;
  }
  const probe = plan.instances[0];
  const capability = await readShard<CompletionStatus>(ctx, {
    dispatchScriptName: plan.script,
    className: probe?.className ?? plan.classes[0] ?? '__hex_routing_probe',
    objectId: probe?.hexId ?? '0'.repeat(64),
  }, 'status');
  if (capability.hexRoutingVersion !== 1) {
    throw new Error('Dispatcher lacks hex routing support; deploy the coordinated routing implementation first');
  }
  // Check all unknown names before starting any imports; a pre-upgrade dispatcher cannot
  // safely coordinate the name identity with its pending-by-hex destination.
  for (const inst of plan.instances.filter((i) => i.resolution.kind === 'hex_pending')) {
    const status = await readShard<CompletionStatus>(ctx,
      { dispatchScriptName: plan.script, className: inst.className, objectId: inst.hexId }, 'status');
    if (status.hexRoutingVersion !== 1) {
      throw new Error('Dispatcher lacks hex routing support; deploy the coordinated routing implementation first');
    }
  }
  // The source shim must resolve names without enumerating rows. Upgrade it in place before
  // publishing the durable marker; this also handles apps with no currently listed instances.
  const shim = await refreshLazyShim({
    apiToken: ctx.apiToken, hmacSecret: ctx.hmacSecret, accountId: ACCOUNT_ID, namespace: ENV_CONFIG[ctx.env].dispatchNamespace,
    script: plan.script, fetcher: ctx.fetcher,
    discoveryWebhookUrl: `${ENV_CONFIG[ctx.env].dispatcherOrigin}/__chiridion_migrate/alarm-discovered?appId=${encodeURIComponent(plan.script)}`,
  });
  ctx.log({ event: 'shim_ready', script: plan.script, status: shim, verified: 'installed_source_only' });
  const markerKey = dynamicDoHexRoutingKey(plan.script);
  const markerResponse = await ctx.fetcher(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/r2/buckets/${ENV_CONFIG[ctx.env].r2Bucket}/objects/${markerKey.split('/').map(encodeURIComponent).join('/')}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ctx.apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1 }),
    },
  );
  if (!markerResponse.ok) throw new Error(`Hex routing marker PUT -> ${markerResponse.status}`);
  await markerResponse.body?.cancel();
  await mapLimit(
    plan.instances.filter((i) => i.resolution.kind !== 'unresolved' && !i.outcome),
    concurrency,
    async (inst) => {
      const objectId = (inst.resolution as { objectId: string }).objectId;
      inst.outcome = await postImport(ctx, {
        dispatchScriptName: plan.script,
        className: inst.className,
        objectId,
        orgId: plan.orgId,
        ...(HEX_ID_RE.test(objectId) ? { pendingByHex: true } : {}),
      });
      // A stale KV alias must never let a different, already-migrated source satisfy this ID.
      if (inst.outcome.ok && inst.outcome.hexId?.toLowerCase() !== inst.hexId.toLowerCase()) {
        inst.outcome = importFailure({ errorCode: 'IMPORT_ROUTING_GUARD' }, 'verify');
      }
      if (!isImportDone(inst.outcome)) {
        const unaddressable = await probeUnaddressable(ctx, plan.script, inst);
        if (unaddressable) inst.outcome = unaddressable;
      }
      ctx.log({ event: 'import', script: plan.script, className: inst.className, objectId, hex: inst.hexId, ...inst.outcome });
    },
  );
  const verdict = canFlip({ runtimeMode: registry.runtime_mode, instances: plan.instances });
  if (verdict.flip) {
    // Recheck durable destinations immediately before the registry write. Completion receipts
    // describe the import; tenant writes/alarms after adoption legitimately change live data.
    for (const inst of plan.instances) {
      if (inst.outcome && isUnaddressable(inst.outcome, inst.hexId)) {
        const rechecked = await probeUnaddressable(ctx, plan.script, inst);
        if (!rechecked || rechecked.unaddressableEvidence?.bindingFingerprint !== inst.outcome.unaddressableEvidence?.bindingFingerprint) {
          throw new Error('Unaddressable source proof changed before cutover');
        }
        inst.outcome = rechecked;
        const checkedBindings = await verifyAddressabilityBindings(ctx, plan.script, rechecked);
        await recordUnaddressable(ctx, plan.script, inst, checkedBindings);
        continue;
      }
      const status = await readShard<CompletionStatus>(ctx, {
        dispatchScriptName: plan.script, className: inst.className,
        objectId: (inst.resolution as { objectId: string }).objectId,
      }, 'status');
      if (status.state?.legacyHexId?.toLowerCase() !== inst.hexId.toLowerCase()) {
        throw new Error('Migration status belongs to a different WfP hex ID');
      }
      verifyCompletion(status, inst.outcome?.verification === 'legacy_terminal');
    }
    if (!await flipToDynamic(ctx, plan.script)) {
      plan.result = { flipped: false, reason: 'registry_changed_or_excluded' };
      ctx.log({ event: 'app_done', script: plan.script, ...plan.result });
      return;
    }
  }
  plan.result = { flipped: verdict.flip, reason: verdict.reason };
  ctx.log({ event: 'app_done', script: plan.script, ...plan.result });
}

interface Opts {
  env: keyof typeof ENV_CONFIG;
  script?: string;
  all: boolean;
  dryRun: boolean;
  concurrency: number;
  out: string;
  logFile: string;
  limit: number;
}

export function parseArgs(argv: string[]): Opts {
  const o: Opts = {
    env: 'staging',
    all: false,
    dryRun: false,
    concurrency: 3,
    out: path.resolve('pending.json'),
    logFile: path.resolve('complete-lazy-migrations.jsonl'),
    limit: Infinity,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === '--env') o.env = argv[++i] === 'prod' ? 'prod' : 'staging';
    else if (a === '--script') o.script = argv[++i];
    else if (a === '--all') o.all = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--concurrency') o.concurrency = Math.max(1, Math.min(3, Number(argv[++i]) || 1));
    else if (a === '--out') o.out = path.resolve(argv[++i]!);
    else if (a === '--log-file') o.logFile = path.resolve(argv[++i]!);
    else if (a === '--limit') o.limit = Math.max(1, Number(argv[++i]) || 1);
  }
  return o;
}

/** Validate before credentials, network requests or report writes, including for dry runs. */
export function enterpriseScriptOptIn(opts: Pick<Opts, 'script' | 'all'>, value = process.env.COMPLETE_ENTERPRISE_SCRIPT): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (opts.all || !opts.script || value !== opts.script) {
    throw new Error('COMPLETE_ENTERPRISE_SCRIPT requires exactly matching --script and cannot be used with --all');
  }
  return value;
}

export async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.all && !opts.script) throw new Error('pass --all or --script <dispatchScriptName>');
  const enterpriseScript = enterpriseScriptOptIn(opts);
  const apiToken = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '';
  const hmacSecret = process.env.MIGRATION_HMAC_SECRET || '';
  if (!apiToken) throw new Error('CF_API_TOKEN required');
  if (!opts.dryRun && !hmacSecret) throw new Error('MIGRATION_HMAC_SECRET required for a real run (use --dry-run without it)');
  const ctx: Ctx = {
    env: opts.env,
    apiToken,
    hmacSecret,
    fetcher: fetch,
    log: (entry) => {
      const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
      console.log(line);
      fs.appendFileSync(opts.logFile, `${line}\n`);
    },
    estimateRows: opts.dryRun,
    enterpriseScript,
  };

  let apps = await listMigratingScripts(ctx, opts.script);
  const namespaces = await listDoNamespaces(ctx);
  apps = apps.slice(0, opts.limit);
  ctx.log({ event: 'start', env: opts.env, dryRun: opts.dryRun, apps: apps.length });

  const plans: AppPlan[] = [];
  let appErrors = 0;
  for (const { script, registry } of apps) {
    try {
      const plan = await planApp(ctx, script, registry, namespaces.get(script) ?? []);
      plans.push(plan);
      ctx.log({ event: 'app_plan', script, ...plan.summary, ...(plan.readiness ? { readiness: plan.readiness } : {}) });
      if (!opts.dryRun) {
        await executeApp(ctx, plan, registry, opts.concurrency);
      }
    } catch (error) {
      // Leave the app dynamic_migrating (still serving) and move on.
      appErrors += 1;
      ctx.log({ event: 'app_error', script, error: error instanceof Error ? error.message : String(error),
        ...(error instanceof ShimRefreshError ? { errorCode: error.errorCode } : {}) });
    }
    if (opts.dryRun || plans.length % 10 === 0) fs.writeFileSync(opts.out, JSON.stringify(plans, null, 2));
  }
  fs.writeFileSync(opts.out, JSON.stringify(plans, null, 2));
  const instances = plans.flatMap((p) => p.instances);
  ctx.log({
    event: 'summary',
    apps: plans.length,
    appsNoInstances: plans.filter((p) => p.instances.length === 0).length,
    instances: instances.length,
    resolvable: instances.filter((i) => i.resolution.kind === 'aliased' || i.resolution.kind === 'hex').length,
    hexImportable: instances.filter((i) => i.resolution.kind === 'hex_pending').length,
    unresolved: instances.filter((i) => i.resolution.kind === 'unresolved').length,
    unaddressable: instances.filter((i) => i.outcome && isUnaddressable(i.outcome, i.hexId)).length,
    flipped: plans.filter((p) => p.result?.flipped).length,
    errors: appErrors,
  });
  if (appErrors || (!opts.dryRun && plans.some((p) => !p.result?.flipped))) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
