import {
  acquireUsageGuardOperationLease,
  ensureUsageGuardSchema,
  releaseUsageGuardOperationLease,
  type UsageGuardStatus,
} from "../../main/src/usage-guard-state.js";
import { resolveUsageGuardQuotaTier } from "./quota-tier.js";
import {
  emitAppUsageMetric,
  isProtectedQuotaApp,
  orgQuotaOverride,
  PROTECTED_CEILING_FACTOR,
  type AppTierQuotaEnv,
} from "../../dispatcher/src/dynamic/quota-policy.js";
import type { AppQuotaTier } from "../../main/src/dynamic-worker-registry.js";
import { evaluateUsage, estimatedSqliteCostUsd, USAGE_GUARD_POLICY_VERSION, type UsageWindow } from "./policy.js";
import { isDynamicRuntimeMode } from "../../main/src/dynamic-worker-registry.js";
import { backfillGuardState } from "./backfill.js";
import { quarantineDispatchScript } from "./quarantine.js";
import {
  createNamespaceOwnerResolver,
  d1NamespaceOwnerStore,
  mergeUsageSources,
  queryAppUsageAnalyticsEngine,
  queryDurableObjectRows,
  type NamespaceOwnerResolver,
} from "./telemetry.js";

interface Env extends Pick<AppTierQuotaEnv, "APP_QUOTA_PROTECTED_ORG_SLUGS" | "APP_QUOTA_ORG_OVERRIDES"> {
  /** Owner-visible app logs (WorkerLogsDO in chiridion-app): the suspension notice is written there. */
  WORKER_LOGS?: DurableObjectNamespace;
  /** Same dataset the dispatcher meters into: guard suspensions become enforced quota_trip records (dashboard alert + metrics). */
  APP_USAGE_AE?: AnalyticsEngineDataset;
  APP_DB: D1Database;
  APP_KV: KVNamespace;
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
  CF_DISPATCH_NAMESPACE: string;
  USAGE_GUARD_MODE?: string;
  /** Analytics Engine dataset the dispatcher meters per-app rows into (default chiridion_app_usage_prod). */
  APP_USAGE_AE_DATASET?: string;
  USAGE_GUARD_INGESTION_LAG_MINUTES?: string;
}

interface GuardStateRow {
  app_id: string;
  dispatch_script_name: string;
  org_id: string;
  workspace_id: string;
  script_name: string;
  status: UsageGuardStatus;
  eligible_script_version: string;
  eligible_at: number;
  probation_until: number | null;
  consecutive_over_limit: number;
  artifact_cache_key: string | null;
  reason_code: string | null;
  decision_json: string | null;
  quarantine_attempts: number;
  next_retry_at: number | null;
}

const WINDOWS = [15, 60, 1440] as const;
const LEASE_NAME = "usage-guard-cron";
const RETENTION_MS = 45 * 24 * 60 * 60 * 1000;
const MAX_QUARANTINE_ATTEMPTS = 3;

function guardMode(env: Env): "observe" | "warn" | "enforce" {
  const value = env.USAGE_GUARD_MODE?.trim().toLowerCase();
  return value === "enforce" || value === "warn" ? value : "observe";
}

async function acquireLease(db: D1Database, holder: string, now: number): Promise<boolean> {
  const result = await db.prepare(`
    INSERT INTO app_usage_guard_leases (name, holder, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
    WHERE app_usage_guard_leases.expires_at < ?
  `).bind(LEASE_NAME, holder, now + 4 * 60 * 1000, now).run();
  return (result.meta.changes ?? 0) > 0;
}

async function releaseLease(db: D1Database, holder: string): Promise<void> {
  await db.prepare("DELETE FROM app_usage_guard_leases WHERE name = ? AND holder = ?").bind(LEASE_NAME, holder).run();
}

async function appendEvent(db: D1Database, appId: string, eventType: string, details: unknown, now: number): Promise<void> {
  await db.prepare(`
    INSERT INTO app_usage_guard_events (id, app_id, event_type, details_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(crypto.randomUUID(), appId, eventType, JSON.stringify(details), now).run();
}

async function updateRegistry(env: Env, state: GuardStateRow, status: UsageGuardStatus, reason: string | null): Promise<void> {
  const key = `script:${state.dispatch_script_name}`;
  const stored = await env.APP_KV.get(key);
  if (!stored) throw new Error(`App registry entry is missing for ${state.dispatch_script_name}`);
  const parsed = JSON.parse(stored) as Record<string, unknown>;
  await env.APP_KV.put(key, JSON.stringify({
    ...parsed,
    usage_guard_status: status,
    usage_guard_reason: reason,
  }));
}

async function isDynamicApp(env: Env, state: GuardStateRow): Promise<boolean> {
  const stored = await env.APP_KV.get(`script:${state.dispatch_script_name}`);
  if (!stored) return false;
  return isDynamicRuntimeMode((JSON.parse(stored) as { runtime_mode?: string }).runtime_mode);
}

async function updateRegistryBestEffort(
  env: Env,
  state: GuardStateRow,
  status: UsageGuardStatus,
  reason: string | null,
  now: number,
): Promise<void> {
  try {
    await updateRegistry(env, state, status, reason);
  } catch (error) {
    await appendEvent(env.APP_DB, state.app_id, "quarantine_registry_update_failed", {
      status,
      error: error instanceof Error ? error.message : String(error),
    }, now);
  }
}

// After a claim loses to an operator exemption, undo the claim's "suspending"
// registry entry so the dispatcher serves the app again. (A redeploy that wins
// the race rewrites the registry itself.)
async function mirrorExemptionToRegistry(env: Env, state: GuardStateRow, now: number): Promise<void> {
  const current = await env.APP_DB.prepare("SELECT status, reason_code FROM app_usage_guard_state WHERE app_id = ?")
    .bind(state.app_id)
    .first<{ status: UsageGuardStatus; reason_code: string | null }>();
  if (current?.status === "exempt") await updateRegistryBestEffort(env, state, "exempt", current.reason_code, now);
}

async function setState(input: {
  db: D1Database;
  appId: string;
  status: UsageGuardStatus;
  streak: number;
  reason?: string | null;
  decision?: unknown;
  eligibleVersion: string;
  now: number;
}): Promise<void> {
  // Operators can mark an app exempt while a run is in flight; leave it be.
  const result = await input.db.prepare(`
    UPDATE app_usage_guard_state
    SET status = ?, consecutive_over_limit = ?, reason_code = ?, decision_json = ?, updated_at = ?
    WHERE app_id = ? AND eligible_script_version = ? AND status != 'exempt'
  `).bind(
    input.status,
    input.streak,
    input.reason ?? null,
    input.decision === undefined ? null : JSON.stringify(input.decision),
    input.now,
    input.appId,
    input.eligibleVersion,
  ).run();
  if ((result.meta.changes ?? 0) === 0) {
    await appendEvent(input.db, input.appId, "state_update_skipped_stale", { status: input.status, reason: input.reason ?? null }, input.now);
  }
}

async function suspendApp(env: Env, state: GuardStateRow, reason: string, decision: unknown, now: number): Promise<void> {
  const operationLeaseHolder = crypto.randomUUID();
  if (!(await acquireUsageGuardOperationLease({
    db: env.APP_DB,
    appId: state.app_id,
    holder: operationLeaseHolder,
    now,
  }))) {
    await appendEvent(env.APP_DB, state.app_id, "enforcement_deferred_deploy_in_progress", { reason, decision }, now);
    return;
  }
  try {
    const attempt = state.quarantine_attempts + 1;
    const claim = await env.APP_DB.prepare(`
      UPDATE app_usage_guard_state
      SET status = 'suspending', consecutive_over_limit = ?, reason_code = ?,
          decision_json = ?, quarantine_attempts = ?, next_retry_at = NULL, updated_at = ?
      WHERE app_id = ? AND eligible_script_version = ? AND status != 'exempt'
    `).bind(
      state.consecutive_over_limit,
      reason,
      JSON.stringify(decision),
      attempt,
      now,
      state.app_id,
      state.eligible_script_version,
    ).run();
    if ((claim.meta.changes ?? 0) !== 1) {
      await appendEvent(env.APP_DB, state.app_id, "enforcement_deferred_stale_claim", { reason, decision }, now);
      return;
    }
    await updateRegistryBestEffort(env, state, "suspending", reason, now);
    try {
      // Last check before touching the live script: an operator may have
      // exempted the app since the claim.
      const claimed = await env.APP_DB.prepare(`
        SELECT 1 FROM app_usage_guard_state WHERE app_id = ? AND eligible_script_version = ? AND status = 'suspending'
      `).bind(state.app_id, state.eligible_script_version).first();
      if (!claimed) {
        await appendEvent(env.APP_DB, state.app_id, "enforcement_deferred_stale_claim", { reason, decision }, now);
        await mirrorExemptionToRegistry(env, state, now);
        return;
      }
      // A Dynamic Workers app has no dispatch-namespace script to replace: it runs
      // as a facet of the dispatcher's supervisor DO, which refuses HTTP, RPC and
      // alarms for an app whose registry record says suspended. The registry write
      // below is the whole enforcement.
      const dynamic = await isDynamicApp(env, state);
      const quarantineVersion = dynamic
        ? `dynamic:${state.eligible_script_version}`
        : await quarantineDispatchScript({
          accountId: env.CF_ACCOUNT_ID,
          dispatchNamespace: env.CF_DISPATCH_NAMESPACE,
          scriptName: state.dispatch_script_name,
          apiToken: env.CF_API_TOKEN,
          expectedVersion: state.eligible_script_version,
        });
      const suspended = await env.APP_DB.prepare(`
        UPDATE app_usage_guard_state
        SET status = 'suspended', suspended_at = ?, quarantine_version = ?,
            quarantine_attempts = 0, next_retry_at = NULL, updated_at = ?
        WHERE app_id = ? AND eligible_script_version = ? AND status != 'exempt'
      `).bind(now, quarantineVersion, now, state.app_id, state.eligible_script_version).run();
      if ((suspended.meta.changes ?? 0) === 0) {
        // Exempted (or redeployed) while the quarantine was being installed. The
        // live script is quarantined; a redeploy restores it.
        await appendEvent(env.APP_DB, state.app_id, "quarantine_superseded", { reason, decision, quarantineVersion }, now);
        await mirrorExemptionToRegistry(env, state, now);
        return;
      }
      if (dynamic) {
        // Nothing else enforces a dynamic suspension, so unlike the best-effort
        // mirror for WfP apps a failed write must fail the attempt (retried).
        await updateRegistry(env, state, "suspended", reason);
      } else {
        await updateRegistryBestEffort(env, state, "suspended", reason, now);
      }
      try {
        await appendEvent(env.APP_DB, state.app_id, "suspended", { reason, decision, quarantineVersion }, now);
      } catch (error) {
        console.error("Failed to append usage guard suspension event", error);
      }
      await noticeSuspension(env, state, reason, decision, now);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const retryDelay = Math.min(30 * 60_000, 60_000 * 2 ** Math.min(attempt - 1, 5));
      const failed = await env.APP_DB.prepare(`
        UPDATE app_usage_guard_state
        SET status = 'error', reason_code = ?, decision_json = ?,
            quarantine_attempts = ?, next_retry_at = ?, updated_at = ?
        WHERE app_id = ? AND eligible_script_version = ? AND status != 'exempt'
      `).bind(
        reason,
        JSON.stringify({ decision, error: errorMessage }),
        attempt,
        now + retryDelay,
        now,
        state.app_id,
        state.eligible_script_version,
      ).run();
      if ((failed.meta.changes ?? 0) === 0) {
        await appendEvent(env.APP_DB, state.app_id, "quarantine_superseded", { reason, decision, error: errorMessage }, now);
        await mirrorExemptionToRegistry(env, state, now);
        return;
      }
      await updateRegistryBestEffort(env, state, "error", reason, now);
      await appendEvent(env.APP_DB, state.app_id, "quarantine_failed", {
        reason,
        attempt,
        retryAt: now + retryDelay,
        escalated: attempt >= MAX_QUARANTINE_ATTEMPTS,
        error: errorMessage,
      }, now);
    }
  } finally {
    await releaseUsageGuardOperationLease({ db: env.APP_DB, appId: state.app_id, holder: operationLeaseHolder });
  }
}

/** Owner-facing explanation of a usage guard suspension. */
export function suspensionNotice(reason: string, decision: unknown): string {
  const window = (decision as { window?: { windowMinutes?: number; estimatedCostUsd?: number; rowsRead?: number; rowsWritten?: number } } | null)?.window;
  const span = window?.windowMinutes === 1440 ? "24 hours" : window?.windowMinutes === 60 ? "hour" : "15 minutes";
  const usage = window
    ? ` In the last ${span} it read ${Math.round(window.rowsRead ?? 0).toLocaleString("en-US")} and wrote ${Math.round(window.rowsWritten ?? 0).toLocaleString("en-US")} database rows (about $${(window.estimatedCostUsd ?? 0).toFixed(2)} of database usage).`
    : "";
  const severity = reason === "catastrophic_sqlite_usage" ? "far above" : "above";
  return `[camelAI limit] This app was paused because its database usage was ${severity} its plan's safety limit.${usage} Its data is kept. Redeploy the app to resume it (it then runs on a one-hour probation), and reduce how often it reads or writes; upgrade the plan in Settings > Organization > Billing for higher limits.`;
}

async function noticeSuspension(env: Env, state: GuardStateRow, reason: string, decision: unknown, now: number): Promise<void> {
  const window = (decision as { window?: { estimatedCostUsd?: number } } | null)?.window;
  // The dashboard alert compares this record's tier with the app's current tier, so use the real one.
  let quotaTier: AppQuotaTier = "free";
  try {
    const raw = await env.APP_KV.get(`script:${state.dispatch_script_name}`);
    if (raw) quotaTier = resolveUsageGuardQuotaTier((JSON.parse(raw) as { quota_tier?: string }).quota_tier);
  } catch {}
  console.warn("[usage-guard] app_limit_enforced", {
    event: "app_limit_enforced", app: state.dispatch_script_name, limit: "usage_guard", reason,
  });
  emitAppUsageMetric(env.APP_USAGE_AE, {
    dispatchScriptName: state.dispatch_script_name,
    orgId: state.org_id,
    eventKind: "quota_trip",
    quotaMode: "enforced",
    quotaTier,
    scope: "app",
    reason: "usage_guard",
    quotaObserved: window?.estimatedCostUsd ?? 0,
  });
  if (!env.WORKER_LOGS) return;
  try {
    const stub = env.WORKER_LOGS.get(env.WORKER_LOGS.idFromName(state.dispatch_script_name)) as unknown as {
      ingestLogs(events: Array<{ timestamp: number; level: string; message: string | null; exception: string | null; scriptVersion: string | null }>): Promise<void>;
    };
    await stub.ingestLogs([{ timestamp: now, level: "error", message: suspensionNotice(reason, decision), exception: null, scriptVersion: null }]);
  } catch (error) {
    console.error("[usage-guard] failed to write the suspension notice to the app logs", {
      app: state.dispatch_script_name, error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function storeEvaluations(db: D1Database, appId: string, windows: UsageWindow[], now: number): Promise<void> {
  const nonZeroWindows = windows.filter((window) => window.rowsRead > 0 || window.rowsWritten > 0);
  if (nonZeroWindows.length === 0) return;
  await db.batch(nonZeroWindows.map((window) => db.prepare(`
    INSERT OR REPLACE INTO app_usage_guard_evaluations (
      app_id, window_minutes, window_end, rows_read, rows_written,
      estimated_cost_usd, query_run_id, policy_version, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    appId,
    window.windowMinutes,
    window.windowEnd,
    window.rowsRead,
    window.rowsWritten,
    window.estimatedCostUsd,
    window.runId,
    USAGE_GUARD_POLICY_VERSION,
    now,
  )));
}

/** Test seams for a run. */
export interface RunUsageGuardDeps {
  sleep?: (ms: number) => Promise<void>;
  resolver?: NamespaceOwnerResolver;
}

/**
 * Quota tier per script from the `script:` registry records, the same
 * `quota_tier` field the dispatcher reads. One bulk KV read per run (100 keys
 * per call), never per app per request. Missing/unparseable/unknown -> free.
 */
export async function resolveQuotaTiers(kv: KVNamespace, scriptNames: string[], policyEnv: GuardPolicyEnv = {}): Promise<Map<string, AppQuotaTier>> {
  const policies = await resolveGuardPolicies(kv, scriptNames, policyEnv);
  return new Map([...policies].map(([name, policy]) => [name, policy.tier]));
}

type GuardPolicyEnv = Pick<AppTierQuotaEnv, "APP_QUOTA_PROTECTED_ORG_SLUGS" | "APP_QUOTA_ORG_OVERRIDES">;

export interface GuardTierPolicy {
  tier: AppQuotaTier;
  /** Threshold multiplier: PROTECTED_CEILING_FACTOR for protected orgs, N for an `Nx` org override, else 1. */
  factor: number;
  protectedOrg: boolean;
}

/**
 * Tier and threshold multiplier per script. Protected orgs are no longer exempt:
 * they get a ceiling of PROTECTED_CEILING_FACTOR x their tier's thresholds. An
 * `exempt` org override is the only way to skip the guard entirely.
 */
export async function resolveGuardPolicies(kv: KVNamespace, scriptNames: string[], policyEnv: GuardPolicyEnv = {}): Promise<Map<string, GuardTierPolicy>> {
  const policies = new Map<string, GuardTierPolicy>();
  for (let i = 0; i < scriptNames.length; i += 100) {
    const chunk = scriptNames.slice(i, i + 100);
    const records = await kv.get(chunk.map((name) => `script:${name}`), "text");
    for (const name of chunk) {
      const raw = records.get(`script:${name}`);
      let tier: string | undefined;
      let orgSlug: string | undefined;
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { quota_tier?: string; org_slug?: string };
          tier = parsed.quota_tier;
          orgSlug = parsed.org_slug;
        } catch {
          console.error("[usage-guard] unparseable registry record; treating as free tier", { app: name });
        }
      }
      const resolved = resolveUsageGuardQuotaTier(tier);
      const override = orgQuotaOverride(policyEnv, name, orgSlug);
      const protectedOrg = isProtectedQuotaApp(policyEnv, name, orgSlug);
      if (override?.kind === "exempt") {
        policies.set(name, { tier: "exempt", factor: 1, protectedOrg });
        continue;
      }
      const multiplier = override?.kind === "multiplier" ? override.factor : 1;
      // A registry "exempt" tier on a protected app still gets the ceiling, on the Enterprise base.
      const baseTier: AppQuotaTier = protectedOrg && resolved === "exempt" ? "enterprise" : resolved;
      policies.set(name, {
        tier: baseTier,
        factor: (protectedOrg ? PROTECTED_CEILING_FACTOR : 1) * multiplier,
        protectedOrg,
      });
    }
  }
  return policies;
}

/** One app's outcome this run, for the run summary. */
interface AppDecisionLine {
  app: string;
  tier: AppQuotaTier;
  action: "none" | "warn" | "suspend";
  status: string;
  reason: string | null;
  cost15: number;
  cost60: number;
  cost1440: number;
  rowsRead1440: number;
  rowsWritten1440: number;
}

function decisionLine(state: GuardStateRow, tier: AppQuotaTier, windows: UsageWindow[], action: AppDecisionLine["action"], reason: string | null): AppDecisionLine {
  const byWindow = (minutes: number) => windows.find((window) => window.windowMinutes === minutes);
  return {
    app: state.dispatch_script_name,
    tier,
    action,
    status: state.status,
    reason,
    cost15: byWindow(15)?.estimatedCostUsd ?? 0,
    cost60: byWindow(60)?.estimatedCostUsd ?? 0,
    cost1440: byWindow(1440)?.estimatedCostUsd ?? 0,
    rowsRead1440: byWindow(1440)?.rowsRead ?? 0,
    rowsWritten1440: byWindow(1440)?.rowsWritten ?? 0,
  };
}

export async function runUsageGuard(env: Env, now = Date.now(), deps: RunUsageGuardDeps = {}): Promise<void> {
  await ensureUsageGuardSchema(env.APP_DB);
  const holder = crypto.randomUUID();
  if (!(await acquireLease(env.APP_DB, holder, now))) {
    console.log("[usage-guard] run skipped: another run holds the lease");
    return;
  }
  const startedAt = Date.now();
  // Every decision this run makes, logged as one summary at the end: the guard
  // used to log only on error, so "enforce" that never suspended anything was
  // indistinguishable from "nothing to suspend".
  const decisions: AppDecisionLine[] = [];
  let suspendCalls = 0;
  let retriedQuarantines = 0;
  try {
    await env.APP_DB.batch([
      env.APP_DB.prepare("DELETE FROM app_usage_guard_evaluations WHERE created_at < ?").bind(now - RETENTION_MS),
      env.APP_DB.prepare("DELETE FROM app_usage_guard_events WHERE created_at < ?").bind(now - RETENTION_MS),
    ]);
    // Lazy, bounded, idempotent: registers apps the deploy hook never saw. A
    // failure is loud but must not stop the evaluation of already-tracked apps.
    let backfill: Awaited<ReturnType<typeof backfillGuardState>> | { error: string } = { scanned: 0, registered: 0, skipped: 0, complete: false };
    try {
      backfill = await backfillGuardState(env, now);
    } catch (error) {
      backfill = { error: error instanceof Error ? error.message : String(error) };
      console.error("[usage-guard] eligibility backfill failed", backfill);
    }
    const statesResult = await env.APP_DB.prepare(`
      SELECT app_id, dispatch_script_name, org_id, workspace_id, script_name, status,
             eligible_script_version, eligible_at, probation_until,
             consecutive_over_limit, artifact_cache_key, reason_code, decision_json,
             quarantine_attempts, next_retry_at
      FROM app_usage_guard_state
      WHERE eligible_script_version IS NOT NULL AND status != 'exempt'
    `).all<GuardStateRow>();
    const mode = guardMode(env);

    for (const state of statesResult.results) {
      if (
        mode === "enforce" &&
        (state.status === "suspending" || state.status === "error") &&
        (state.next_retry_at ?? 0) <= now
      ) {
        let priorDecision: unknown = {};
        try {
          priorDecision = state.decision_json ? JSON.parse(state.decision_json) : {};
        } catch {}
        retriedQuarantines += 1;
        await suspendApp(env, state, state.reason_code ?? "quarantine_retry", priorDecision, now);
      }
    }

    const lagMinutes = Math.max(1, Number.parseInt(env.USAGE_GUARD_INGESTION_LAG_MINUTES ?? "5", 10) || 5);
    const windowEnd = Math.floor((now - lagMinutes * 60_000) / 60_000) * 60_000;
    // One resolver for the whole run: the three windows share its lookups
    // (bounded, retried, persisted in D1), see telemetry.ts.
    const resolver = deps.resolver ?? createNamespaceOwnerResolver({
      accountId: env.CF_ACCOUNT_ID,
      apiToken: env.CF_API_TOKEN,
      store: d1NamespaceOwnerStore(env.APP_DB),
      sleep: deps.sleep,
    });
    const queryResults = await Promise.all(WINDOWS.map(async (windowMinutes) => ({
      windowMinutes,
      from: windowEnd - windowMinutes * 60_000,
      // Dynamic Workers apps are invisible to the per-namespace billing analytics
      // (their rows land on the dispatcher's namespace); the dispatcher's own
      // Analytics Engine meter is the second source.
      aeUsage: await queryAppUsageAnalyticsEngine({
        accountId: env.CF_ACCOUNT_ID,
        apiToken: env.CF_API_TOKEN,
        dataset: env.APP_USAGE_AE_DATASET,
        from: windowEnd - windowMinutes * 60_000,
        to: windowEnd,
      }).then((usage) => new Map(usage.map((entry) => [entry.scriptName, entry]))),
      result: await queryDurableObjectRows({
        accountId: env.CF_ACCOUNT_ID,
        apiToken: env.CF_API_TOKEN,
        from: windowEnd - windowMinutes * 60_000,
        to: windowEnd,
        resolver,
      }).then((result) => ({
        ...result,
        usageByScript: new Map(result.usage.map((usage) => [usage.scriptName, usage])),
      })),
    })));
    const unresolvedNamespaces = [...new Set(queryResults.flatMap((query) => query.result.unresolvedNamespaces))].sort();
    if (unresolvedNamespaces.length > 0) {
      // Their rows are missing from this run's usage. Loud, but not fatal: the
      // apps that did resolve are still evaluated below.
      console.error("[usage-guard] namespace owners unresolved this run; their usage is not attributed", {
        count: unresolvedNamespaces.length,
        namespaceIds: unresolvedNamespaces.slice(0, 20),
        lookups: resolver.stats.lookups,
        rateLimited: resolver.stats.rateLimited,
      });
    }

    const quotaPolicies = await resolveGuardPolicies(env.APP_KV, statesResult.results.map((state) => state.dispatch_script_name), env);
    const sourceCounts = { durableObjects: 0, analyticsEngine: 0, both: 0 };
    for (const state of statesResult.results) {
      if (state.status === "suspended") continue;
      if (state.status === "suspending" || state.status === "error") {
        continue;
      }
      const windows: UsageWindow[] = [];
      for (const query of queryResults) {
        if (state.eligible_at > query.from) continue;
        // Analytics are per namespace, not per version; eligible_at above keeps
        // windows from reaching back before the eligible deployment.
        const doUsage = query.result.usageByScript.get(state.dispatch_script_name);
        const aeUsage = query.aeUsage.get(state.dispatch_script_name);
        if (query.windowMinutes === 1440) {
          if (doUsage) sourceCounts.durableObjects += 1;
          if (aeUsage) sourceCounts.analyticsEngine += 1;
          if (doUsage && aeUsage) sourceCounts.both += 1;
        }
        const usage = mergeUsageSources(doUsage, aeUsage, state.dispatch_script_name);
        windows.push({
          ...usage,
          windowMinutes: query.windowMinutes,
          estimatedCostUsd: estimatedSqliteCostUsd(usage),
          runId: query.result.runId,
          windowEnd,
        });
      }
      await storeEvaluations(env.APP_DB, state.app_id, windows, now);
      const policy = quotaPolicies.get(state.dispatch_script_name) ?? { tier: "free" as AppQuotaTier, factor: 1, protectedOrg: false };
      const tier = policy.tier;
      const decision = evaluateUsage(windows, tier, policy.factor);
      const probation = state.status === "probation" && (state.probation_until ?? 0) > now;
      decisions.push(decisionLine(state, tier, windows, decision.action, decision.action === "none" ? null : decision.reason));

      if (decision.action === "none") {
        if (state.consecutive_over_limit > 0 || (state.status === "probation" && !probation) || state.status === "warned") {
          await setState({ db: env.APP_DB, appId: state.app_id, status: probation ? "probation" : "active", streak: 0, eligibleVersion: state.eligible_script_version, now });
        }
        continue;
      }

      await appendEvent(env.APP_DB, state.app_id, `${mode}_${decision.action}_candidate`, decision, now);
      console.warn("[usage-guard] decision", { mode, ...decisions[decisions.length - 1], streak: state.consecutive_over_limit });
      if (mode === "observe") continue;
      if (decision.action === "warn") {
        await setState({ db: env.APP_DB, appId: state.app_id, status: probation ? "probation" : "warned", streak: 0, reason: decision.reason, decision, eligibleVersion: state.eligible_script_version, now });
        continue;
      }

      const nextStreak = state.consecutive_over_limit + 1;
      const shouldSuspend = mode === "enforce" && (decision.catastrophic || probation || nextStreak >= 2);
      if (!shouldSuspend) {
        await setState({ db: env.APP_DB, appId: state.app_id, status: probation ? "probation" : "warned", streak: nextStreak, reason: decision.reason, decision, eligibleVersion: state.eligible_script_version, now });
        continue;
      }
      suspendCalls += 1;
      await suspendApp(env, { ...state, consecutive_over_limit: nextStreak }, decision.reason, decision, now);
    }

    const counts = { none: 0, warn: 0, suspend: 0 };
    const tierCounts: Record<string, number> = {};
    for (const line of decisions) {
      counts[line.action] += 1;
      tierCounts[line.tier] = (tierCounts[line.tier] ?? 0) + 1;
    }
    const top = [...decisions].sort((a, b) => b.cost1440 - a.cost1440).slice(0, 5)
      .map((line) => ({ app: line.app, tier: line.tier, action: line.action, cost1440: Number(line.cost1440.toFixed(4)), rowsRead1440: line.rowsRead1440 }));
    console.log("[usage-guard] run", JSON.stringify({
      mode,
      trackedApps: statesResult.results.length,
      evaluated: decisions.length,
      decisions: counts,
      tiers: tierCounts,
      suspendCalls,
      retriedQuarantines,
      sources: {
        ...sourceCounts,
        durableObjectApps: queryResults.find((query) => query.windowMinutes === 1440)?.result.usage.length ?? 0,
        analyticsEngineApps: queryResults.find((query) => query.windowMinutes === 1440)?.aeUsage.size ?? 0,
      },
      backfill,
      unresolvedNamespaces: unresolvedNamespaces.length,
      lookups: resolver.stats.lookups,
      rateLimited: resolver.stats.rateLimited,
      windowEnd: new Date(windowEnd).toISOString(),
      durationMs: Date.now() - startedAt,
      top,
    }));
  } finally {
    await releaseLease(env.APP_DB, holder);
  }
}

export default {
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const now = Date.now();
    await ensureUsageGuardSchema(env.APP_DB);
    await env.APP_DB.prepare(`
      INSERT INTO app_usage_guard_health (id, last_attempt_at)
      VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at
    `).bind(now).run();
    try {
      await runUsageGuard(env, now);
      await env.APP_DB.prepare(`
        UPDATE app_usage_guard_health SET last_success_at = ?, last_error = NULL WHERE id = 1
      `).bind(Date.now()).run();
    } catch (error) {
      await env.APP_DB.prepare(`
        UPDATE app_usage_guard_health SET last_error = ? WHERE id = 1
      `).bind(error instanceof Error ? error.message : String(error)).run();
      throw error;
    }
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      await ensureUsageGuardSchema(env.APP_DB);
      const health = await env.APP_DB.prepare(`
        SELECT last_attempt_at, last_success_at, last_error FROM app_usage_guard_health WHERE id = 1
      `).first<{ last_attempt_at: number | null; last_success_at: number | null; last_error: string | null }>();
      const failures = await env.APP_DB.prepare(`
        SELECT COUNT(*) AS count FROM app_usage_guard_state WHERE status IN ('suspending', 'error')
      `).first<{ count: number }>();
      const lastSuccessAt = health?.last_success_at ?? null;
      const ok = lastSuccessAt !== null && Date.now() - lastSuccessAt <= 20 * 60_000 && (failures?.count ?? 0) === 0;
      return Response.json(
        {
          ok,
          mode: guardMode(env),
          policyVersion: USAGE_GUARD_POLICY_VERSION,
          lastAttemptAt: health?.last_attempt_at ?? null,
          lastSuccessAt,
          lastError: health?.last_error ?? null,
          incompleteQuarantines: failures?.count ?? 0,
        },
        { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
      );
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
