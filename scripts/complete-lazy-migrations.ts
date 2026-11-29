#!/usr/bin/env bun
/**
 * Force-complete pending lazy Durable Object migrations for `dynamic_migrating` apps.
 *
 * For every `dynamic_migrating` registry entry it enumerates the DO instances that still hold
 * state in the legacy Workers-for-Platforms script (Cloudflare DO namespace objects API), asks the
 * dispatcher to run the lazy migration for each one through the signed
 * `/__chiridion_migrate/import` endpoint (no user traffic involved; budgeted + resumable), and when
 * every instance is accounted for flips the registry entry to `dynamic`.
 *
 * Safety invariants:
 *  - Only `dynamic_migrating` entries are ever touched; `dynamic` apps are skipped untouched.
 *  - An app is flipped only when EVERY listed instance is resolvable to the supervisor identity live
 *    traffic would use (alias -> name, statically named singleton, or hex id for apps that never
 *    call idFromName) and every import returned migrated/empty/already_migrated. Anything else
 *    leaves the app `dynamic_migrating` (which keeps serving and keeps lazily migrating).
 *  - Idempotent and resumable: `/import` returns `already_migrated` for finished shards.
 *
 * Usage:
 *   bun scripts/complete-lazy-migrations.ts --env prod --all --dry-run [--out pending.json]
 *   MIGRATION_HMAC_SECRET=... bun scripts/complete-lazy-migrations.ts --env prod --script <name>
 */
import fs from 'node:fs';

import path from 'node:path';
import { dynamicDoAliasKey } from '../workers/main/src/dynamic-worker-registry';
import {
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
  signMigrationRequest,
} from '../workers/dispatcher/src/dynamic/migration-protocol';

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
      kind: 'unresolved',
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
}

export function isImportDone(o: ImportOutcome): boolean {
  return o.ok && (o.status === 'migrated' || o.status === 'empty' || o.status === 'already_migrated');
}

/** Decide whether an app can be flipped to `dynamic`. */
export function canFlip(input: {
  runtimeMode: string | undefined;
  instances: Array<{ resolution: InstanceResolution; outcome?: ImportOutcome }>;
}): { flip: boolean; reason: string } {
  if (input.runtimeMode !== 'dynamic_migrating') return { flip: false, reason: 'not_dynamic_migrating' };
  for (const i of input.instances) {
    if (i.resolution.kind === 'unresolved') return { flip: false, reason: `unresolved: ${i.resolution.reason}` };
    if (!i.outcome || !isImportDone(i.outcome)) {
      return { flip: false, reason: `import_incomplete: ${i.outcome?.error ?? i.outcome?.status ?? 'not run'}` };
    }
  }
  return { flip: true, reason: 'all_instances_migrated' };
}

/** Run `fn` over `items` with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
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
    if (!resp.ok) throw new Error(`CF API ${init.method ?? 'GET'} ${url} -> ${resp.status}: ${text.slice(0, 200)}`);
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

async function kvPutText(ctx: Ctx, key: string, value: string): Promise<void> {
  const resp = await ctx.fetcher(kvUrl(ctx.env, key), {
    method: 'PUT',
    headers: { Authorization: `Bearer ${ctx.apiToken}`, 'Content-Type': 'text/plain; charset=utf-8' },
    body: value,
  });
  if (!resp.ok) throw new Error(`KV PUT ${key} -> ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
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

/** Enterprise apps (and explicitly held ones) are never touched by this tool. */
export function isExcludedApp(script: string, registry: Record<string, any>): boolean {
  return (
    script === 'freight-analyzer--gmie6a' ||
    isProtectedEnterpriseScript(script) ||
    String(registry.quota_tier ?? '').toLowerCase() === 'enterprise'
  );
}

async function listMigratingScripts(ctx: Ctx): Promise<Array<{ script: string; registry: Record<string, any> }>> {
  const keys: string[] = [];
  let cursor = '';
  while (true) {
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
    if (isExcludedApp(key.slice('script:'.length), registry)) return;
    if (registry.runtime_mode === 'dynamic_migrating') found.push({ script: key.slice('script:'.length), registry });
  });
  return found.sort((a, b) => a.script.localeCompare(b.script));
}

interface DoNamespace {
  id: string;
  script: string;
  class: string;
  dispatch_namespace?: string;
}

async function listDoNamespaces(ctx: Ctx): Promise<Map<string, DoNamespace[]>> {
  const byScript = new Map<string, DoNamespace[]>();
  for (let page = 1; ; page += 1) {
    const r = await cf<{ result: DoNamespace[]; result_info: { total_count: number; per_page: number } }>(
      ctx,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/durable_objects/namespaces?per_page=100&page=${page}`,
    );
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

async function listObjects(ctx: Ctx, namespaceId: string): Promise<Array<{ id: string; hasStoredData?: boolean }>> {
  const out: Array<{ id: string; hasStoredData?: boolean }> = [];
  let cursor = '';
  while (true) {
    const r = await cf<{ result: Array<{ id: string; hasStoredData?: boolean }>; result_info?: { cursor?: string } }>(
      ctx,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/durable_objects/namespaces/${namespaceId}/objects?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    out.push(...r.result);
    cursor = r.result_info?.cursor ?? '';
    if (!cursor || r.result.length === 0) break;
  }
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

export async function postImport(
  ctx: Ctx,
  body: { dispatchScriptName: string; className: string; objectId: string; orgId: string },
): Promise<ImportOutcome> {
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
      });
    } catch (e) {
      return { ok: false, error: `fetch failed: ${e instanceof Error ? e.message : String(e)}` };
    }
    const text = await resp.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON */
    }
    if (!resp.ok || !json?.ok) {
      return { ok: false, error: `HTTP ${resp.status}: ${(json?.error ?? text).toString().slice(0, 240)}` };
    }
    if (json.status === 'in_progress') {
      resume = true;
      continue;
    }
    return { ok: true, status: json.status, hexId: json.hexId };
  }
  return { ok: false, error: 'import still in_progress after max rounds' };
}

async function flipToDynamic(ctx: Ctx, script: string): Promise<void> {
  const cfg = ENV_CONFIG[ctx.env];
  const key = `script:${script}`;
  // Re-read right before the write: never overwrite an entry that changed under us.
  const raw = await kvGetText(ctx, key);
  if (!raw) throw new Error('registry vanished');
  const registry = JSON.parse(raw) as Record<string, any>;
  if (registry.runtime_mode !== 'dynamic_migrating') return;
  registry.runtime_mode = 'dynamic';
  const r2Key = `dynamic-bundles/${encodeURIComponent(script)}/latest.json`;
  const r2Url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/r2/buckets/${cfg.r2Bucket}/objects/${encodeURIComponent(r2Key)}`;
  const pointerResp = await ctx.fetcher(r2Url, { headers: { Authorization: `Bearer ${ctx.apiToken}` } });
  if (pointerResp.ok) {
    const pointer = (await pointerResp.json()) as Record<string, any>;
    if (pointer.runtime_mode === 'dynamic_migrating') {
      const put = await ctx.fetcher(r2Url, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ctx.apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...pointer, runtime_mode: 'dynamic' }),
      });
      if (!put.ok) throw new Error(`R2 pointer PUT -> ${put.status}`);
    }
  }
  await kvPutText(ctx, key, JSON.stringify(registry));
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
}

export interface AppPlan {
  script: string;
  orgId: string;
  classes: string[];
  instances: PendingInstance[];
  scan: BundleSourceScan | null;
  result?: { flipped: boolean; reason: string };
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
    // Static names: ask the dispatcher which hex they map to is only possible via import, so
    // static-name instances are resolved at run time; here they stay unresolved unless aliased.
    for (const o of objects) {
      if (o.hasStoredData === false) continue;
      const alias = await kvGetText(ctx, dynamicDoAliasKey(script, ns.class, o.id));
      instances.push({
        className: ns.class,
        namespaceId: ns.id,
        hexId: o.id,
        resolution: resolveInstance(o.id, alias, scan, new Map()),
      });
    }
  }
  return {
    script,
    orgId: String(registry.org_id ?? ''),
    classes: namespaces.map((n) => n.class),
    instances,
    scan,
  };
}

export async function executeApp(ctx: Ctx, plan: AppPlan, registry: Record<string, any>, concurrency: number): Promise<void> {
  // Phase 1: static singleton names. Importing `name:<x>` reveals its hexId; that resolves the
  // matching listed instance (and writes the hex->name alias in the supervisor).
  const nameHexes = new Map<string, string>();
  const scan = plan.scan;
  if (scan?.usesIdFromName && scan.staticNames.length > 0) {
    for (const className of plan.classes) {
      for (const objectId of scan.staticNames) {
        const outcome = await postImport(ctx, { dispatchScriptName: plan.script, className, objectId, orgId: plan.orgId });
        ctx.log({ event: 'import', script: plan.script, className, objectId, ...outcome });
        if (outcome.ok && outcome.hexId) {
          const inst = plan.instances.find((i) => i.className === className && i.hexId === outcome.hexId);
          if (inst) {
            inst.resolution = { kind: 'aliased', objectId };
            inst.outcome = outcome;
          }
          nameHexes.set(outcome.hexId, objectId);
        }
      }
    }
  }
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
      });
      ctx.log({ event: 'import', script: plan.script, className: inst.className, objectId, hex: inst.hexId, ...inst.outcome });
    },
  );
  const verdict = canFlip({ runtimeMode: registry.runtime_mode, instances: plan.instances });
  if (verdict.flip) {
    await flipToDynamic(ctx, plan.script);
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.all && !opts.script) throw new Error('pass --all or --script <dispatchScriptName>');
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
  };

  let apps = await listMigratingScripts(ctx);
  if (opts.script) apps = apps.filter((a) => a.script === opts.script);
  const namespaces = await listDoNamespaces(ctx);
  apps = apps.slice(0, opts.limit);
  ctx.log({ event: 'start', env: opts.env, dryRun: opts.dryRun, apps: apps.length });

  const plans: AppPlan[] = [];
  for (const { script, registry } of apps) {
    try {
      const plan = await planApp(ctx, script, registry, namespaces.get(script) ?? []);
      plans.push(plan);
      if (!opts.dryRun) {
        await executeApp(ctx, plan, registry, opts.concurrency);
      }
    } catch (error) {
      // Leave the app dynamic_migrating (still serving) and move on.
      ctx.log({ event: 'app_error', script, error: error instanceof Error ? error.message : String(error) });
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
    resolvable: instances.filter((i) => i.resolution.kind !== 'unresolved').length,
    unresolved: instances.filter((i) => i.resolution.kind === 'unresolved').length,
    flipped: plans.filter((p) => p.result?.flipped).length,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
