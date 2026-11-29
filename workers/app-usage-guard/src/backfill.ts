import { ensureUsageGuardSchema } from "../../main/src/usage-guard-state.js";

const REGISTRY_PREFIX = "script:";
const KV_PAGE_SIZE = 1000;
const INSERT_CHUNK = 50;
/** Pages of the KV registry one run may walk (bounds KV list ops and D1 writes per run). */
export const BACKFILL_MAX_PAGES_PER_RUN = 3;
/** After a full pass, rescan this often (deploys register new apps themselves; this only catches stragglers). */
export const BACKFILL_RESCAN_MS = 24 * 60 * 60 * 1000;

export interface BackfillResult {
  scanned: number;
  registered: number;
  skipped: number;
  complete: boolean;
}

interface RegistryRecord {
  org_id?: unknown;
  org_slug?: unknown;
  usage_guard_status?: unknown;
  usage_guard_eligible_version?: unknown;
  usage_guard_eligible_at?: unknown;
  runtime_mode?: unknown;
}

/** `{script}--{org-slug}` is the dispatch name; the guard's app id is `{orgId}:{script}`. */
function scriptNameFor(dispatchScriptName: string, orgSlug: unknown): string | null {
  if (typeof orgSlug !== "string" || !orgSlug) return null;
  const suffix = `--${orgSlug}`;
  return dispatchScriptName.endsWith(suffix) && dispatchScriptName.length > suffix.length
    ? dispatchScriptName.slice(0, -suffix.length)
    : null;
}

/**
 * markUsageGuardEligible only runs at deploy, so apps not redeployed since the
 * guard shipped were never tracked. This walks the KV registry (resumable
 * cursor, a few pages per run) and registers every app missing from
 * app_usage_guard_state. INSERT OR IGNORE keeps it idempotent: a row written
 * by a concurrent deploy, or a previous run, always wins.
 *
 * The registry carries neither the live script version nor the workspace id, so
 * a backfilled row uses the registry's recorded eligible version when it has one
 * and `backfill:<mode>` otherwise (quarantine accepts the live version for
 * those), with eligible_at 0 so every window counts.
 */
export async function backfillGuardState(env: { APP_DB: D1Database; APP_KV: KVNamespace }, now: number): Promise<BackfillResult> {
  await ensureUsageGuardSchema(env.APP_DB);
  const progress = await env.APP_DB.prepare("SELECT cursor, completed_at FROM app_usage_guard_backfill WHERE id = 1")
    .first<{ cursor: string | null; completed_at: number | null }>();
  if (progress?.completed_at && !progress.cursor && now - progress.completed_at < BACKFILL_RESCAN_MS) {
    return { scanned: 0, registered: 0, skipped: 0, complete: true };
  }
  let cursor = progress?.cursor ?? undefined;
  let scanned = 0;
  let registered = 0;
  let skipped = 0;
  let complete = false;
  for (let page = 0; page < BACKFILL_MAX_PAGES_PER_RUN; page += 1) {
    const listed = await env.APP_KV.list({ prefix: REGISTRY_PREFIX, limit: KV_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    const inserts: D1PreparedStatement[] = [];
    for (const key of listed.keys) {
      scanned += 1;
      const dispatchScriptName = key.name.slice(REGISTRY_PREFIX.length);
      let record: RegistryRecord | null = null;
      try {
        const stored = await env.APP_KV.get(key.name);
        record = stored ? JSON.parse(stored) as RegistryRecord : null;
      } catch {
        record = null;
      }
      const scriptName = record ? scriptNameFor(dispatchScriptName, record.org_slug) : null;
      if (!record || typeof record.org_id !== "string" || !record.org_id || !scriptName) {
        skipped += 1;
        continue;
      }
      const version = typeof record.usage_guard_eligible_version === "string" && record.usage_guard_eligible_version
        ? record.usage_guard_eligible_version
        : `backfill:${typeof record.runtime_mode === "string" ? record.runtime_mode : "wfp"}`;
      const eligibleAt = typeof record.usage_guard_eligible_at === "number" ? record.usage_guard_eligible_at : 0;
      inserts.push(env.APP_DB.prepare(`
        INSERT OR IGNORE INTO app_usage_guard_state (
          app_id, dispatch_script_name, org_id, workspace_id, script_name, status,
          eligible_script_version, eligible_at, consecutive_over_limit,
          quarantine_attempts, updated_at
        ) VALUES (?, ?, ?, '', ?, ?, ?, ?, 0, 0, ?)
      `).bind(
        `${record.org_id}:${scriptName}`,
        dispatchScriptName,
        record.org_id,
        scriptName,
        record.usage_guard_status === "exempt" ? "exempt" : "active",
        version,
        eligibleAt,
        now,
      ));
    }
    for (let i = 0; i < inserts.length; i += INSERT_CHUNK) {
      const results = await env.APP_DB.batch(inserts.slice(i, i + INSERT_CHUNK));
      for (const result of results) registered += result.meta.changes ?? 0;
    }
    cursor = listed.list_complete ? undefined : (listed as { cursor?: string }).cursor;
    if (listed.list_complete) {
      complete = true;
      break;
    }
  }
  await env.APP_DB.prepare(`
    INSERT INTO app_usage_guard_backfill (id, cursor, completed_at) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor, completed_at = excluded.completed_at
  `).bind(cursor ?? null, complete ? now : null).run();
  return { scanned, registered, skipped, complete };
}
