/**
 * Re-seal every INTEGRATION_* ciphertext an OrgDO (or a legacy WorkspaceDO
 * `integrations` copy) owns under the INTEGRATION_KEY_PRIMARY kid.
 *
 * Runs INSIDE the owning Durable Object, because only the owner can write
 * safely: ciphertext doubles as a CAS token (performIntegrationTokenRefresh's
 * isIntegrationRefreshCurrent, updateWorkspaceIntegrationAuthStatus, the
 * dynamic broker), so every write here is
 *
 *   UPDATE ... SET <col> = <new> WHERE <row> AND <col> = <old>
 *
 * and an integration whose OAuth refresh is in flight is skipped (counted as
 * skipped_inflight) so a reseal never lands while the provider call is
 * pending — that would make the refresh drop the only valid rotated refresh
 * token. The plaintext is re-sealed byte-for-byte; nothing else on the row
 * changes (no updated_at / auth_* / token_expires_at / refresh_failures, no
 * env_version bump, no SSO config_version bump, no user audit event).
 *
 * Results carry counts, kids and row ids only: never plaintext or ciphertext.
 */
import {
  LEGACY_INTEGRATION_KID,
  integrationCiphertextKid,
  integrationKeyPrimary,
  resealCredentials,
  type PreparedIntegrationKeys,
} from "../../../../../src/lib/integration-crypto";

export const INTEGRATION_RESEAL_STORES = [
  "integrations",
  "llm_provider_config",
  "openai_subscription",
  "worker_script_env_vars",
  "sso_config",
  "workspace_integrations",
] as const;

export type IntegrationResealStore = (typeof INTEGRATION_RESEAL_STORES)[number];
export type IntegrationResealCounts = Record<IntegrationResealStore, number>;

export interface IntegrationResealError {
  store: IntegrationResealStore | "workspace_migration";
  /** Row id (integration id, `script:key`, workspace id). Never ciphertext. */
  id: string;
  error: string;
}

export interface IntegrationResealResult {
  dry_run: boolean;
  /** The write kid this pass targets (null: legacy writes, nothing to reseal to). */
  primary: string | null;
  /** Ciphertext objects examined per store (empty blobs excluded). */
  scanned: IntegrationResealCounts;
  /** Unprefixed (legacy-key) objects found per store, before this pass wrote anything. */
  legacy: IntegrationResealCounts;
  /** Objects not on the primary kid, before this pass (with no primary: = legacy). */
  stale: IntegrationResealCounts;
  /** Objects this pass re-sealed (always 0 in a dry run). */
  resealed: IntegrationResealCounts;
  /** Objects still not on the primary kid after this pass (with no primary: legacy). */
  remaining: IntegrationResealCounts;
  /** Count of objects per kid across every store, before this pass. */
  by_kid: Record<string, number>;
  /** Integrations skipped because an OAuth refresh was in flight; the next pass retries. */
  skipped_inflight: number;
  /** CAS lost (the row changed under us); also counted in `remaining` until an audit re-checks. */
  conflicts: number;
  /** Workspaces whose WorkspaceDO integrations were hydrated into this OrgDO first. */
  workspaces_migrated: number;
  /** Dry run only: workspaces whose WorkspaceDO copy has not been hydrated yet. */
  workspaces_unmigrated: number;
  errors: number;
  error_samples: IntegrationResealError[];
}

const MAX_ERROR_SAMPLES = 20;

export function emptyResealCounts(): IntegrationResealCounts {
  return Object.fromEntries(INTEGRATION_RESEAL_STORES.map((store) => [store, 0])) as IntegrationResealCounts;
}

export function newResealResult(dryRun: boolean, keys: PreparedIntegrationKeys): IntegrationResealResult {
  return {
    dry_run: dryRun,
    primary: integrationKeyPrimary(keys),
    scanned: emptyResealCounts(),
    legacy: emptyResealCounts(),
    stale: emptyResealCounts(),
    resealed: emptyResealCounts(),
    remaining: emptyResealCounts(),
    by_kid: {},
    skipped_inflight: 0,
    conflicts: 0,
    workspaces_migrated: 0,
    workspaces_unmigrated: 0,
    errors: 0,
    error_samples: [],
  };
}

export function noteResealError(
  result: IntegrationResealResult,
  store: IntegrationResealError["store"],
  id: string,
  error: unknown,
): void {
  result.errors += 1;
  if (result.error_samples.length < MAX_ERROR_SAMPLES) {
    // Error name + message from our own helpers name kids, never key material.
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    result.error_samples.push({ store, id, error: message.slice(0, 300) });
  }
}

export function sumResealCounts(counts: IntegrationResealCounts): number {
  return INTEGRATION_RESEAL_STORES.reduce((total, store) => total + counts[store], 0);
}

/**
 * Before a real (non-dry) pass: a primary must be configured and present in
 * the ring. Throws IntegrationKeyUnavailableError otherwise.
 */
export function assertResealTarget(keys: PreparedIntegrationKeys): string {
  const primary = integrationKeyPrimary(keys);
  if (!primary) {
    throw new Error("INTEGRATION_KEY_PRIMARY is not set: there is no key to re-seal to (run a dry-run audit instead).");
  }
  return keys.writeKid();
}

/**
 * Re-seal one ciphertext object. `isBlocked` is checked before and after the
 * (async) crypto so a refresh that started meanwhile still wins; `write` must
 * perform the CAS update synchronously and return rows written.
 */
export async function resealOne(input: {
  result: IntegrationResealResult;
  keys: PreparedIntegrationKeys;
  store: IntegrationResealStore;
  id: string;
  blob: string | null | undefined;
  isBlocked?: () => boolean;
  write: (resealed: string) => number;
}): Promise<void> {
  const { result, keys, store, id, blob } = input;
  if (typeof blob !== "string" || blob.length === 0) return;

  let kid: string;
  try {
    kid = integrationCiphertextKid(blob);
  } catch (error) {
    result.scanned[store] += 1;
    result.remaining[store] += 1;
    noteResealError(result, store, id, error);
    return;
  }
  result.scanned[store] += 1;
  result.by_kid[kid] = (result.by_kid[kid] ?? 0) + 1;
  if (kid === LEGACY_INTEGRATION_KID) result.legacy[store] += 1;
  const stale = result.primary ? kid !== result.primary : kid === LEGACY_INTEGRATION_KID;
  if (!stale) return;
  result.stale[store] += 1;

  if (result.dry_run || !result.primary) {
    result.remaining[store] += 1;
    return;
  }
  if (input.isBlocked?.()) {
    result.skipped_inflight += 1;
    result.remaining[store] += 1;
    return;
  }
  let resealed: string | null;
  try {
    resealed = await resealCredentials(blob, keys);
  } catch (error) {
    result.remaining[store] += 1;
    noteResealError(result, store, id, error);
    return;
  }
  if (resealed === null) return;
  if (input.isBlocked?.()) {
    result.skipped_inflight += 1;
    result.remaining[store] += 1;
    return;
  }
  if (input.write(resealed) > 0) {
    result.resealed[store] += 1;
  } else {
    // The row changed (or vanished) since we read it. The newer writer is not
    // guaranteed to have used the primary (an old Worker version mid-rollout,
    // or a rollback that writes an older ciphertext back), so it counts as
    // remaining until an audit proves otherwise.
    result.conflicts += 1;
    result.remaining[store] += 1;
  }
}

/** Re-seal every `integrations` row (soft-deleted ones included: they still hold ciphertext). */
export async function resealIntegrationsTable(input: {
  sql: SqlStorage;
  result: IntegrationResealResult;
  keys: PreparedIntegrationKeys;
  store: "integrations" | "workspace_integrations";
  /** OrgDO rows are keyed by (workspace_id, id); WorkspaceDO rows by id alone. */
  scopedByWorkspace: boolean;
  isRefreshInFlight?: (integrationId: string) => boolean;
}): Promise<void> {
  const { sql, result, keys, store, scopedByWorkspace } = input;
  const rows = sql
    .exec<{ id: string; workspace_id: string | null; credentials_encrypted: string | null }>(
      scopedByWorkspace
        ? "SELECT id, workspace_id, credentials_encrypted FROM integrations ORDER BY id"
        : "SELECT id, NULL AS workspace_id, credentials_encrypted FROM integrations ORDER BY id",
    )
    .toArray();
  for (const row of rows) {
    await resealOne({
      result,
      keys,
      store,
      id: row.id,
      blob: row.credentials_encrypted,
      isBlocked: input.isRefreshInFlight ? () => input.isRefreshInFlight!(row.id) : undefined,
      write: (resealed) =>
        scopedByWorkspace
          ? sql.exec(
              "UPDATE integrations SET credentials_encrypted = ? WHERE workspace_id = ? AND id = ? AND credentials_encrypted = ?",
              resealed,
              row.workspace_id,
              row.id,
              row.credentials_encrypted,
            ).rowsWritten
          : sql.exec(
              "UPDATE integrations SET credentials_encrypted = ? WHERE id = ? AND credentials_encrypted = ?",
              resealed,
              row.id,
              row.credentials_encrypted,
            ).rowsWritten,
    });
  }
}

export function sqlTableExists(sql: SqlStorage, table: string): boolean {
  return (
    sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0
  );
}

export interface OrgResealContext {
  sql: SqlStorage;
  keys: PreparedIntegrationKeys;
  dryRun: boolean;
  ssoConfigKey: string;
  /** Workspace ids this org owns (archived included). */
  workspaceIds: string[];
  isWorkspaceMigrated(workspaceId: string): boolean;
  ensureWorkspaceMigrated(workspaceId: string): Promise<void>;
  isRefreshInFlight(integrationId: string): boolean;
  /** Serialize with the OpenAI subscription refresh (it runs in blockConcurrencyWhile). */
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

/** The whole OrgDO pass: workspace hydration first, then stores A-E. */
export async function resealOrgIntegrationSecrets(context: OrgResealContext): Promise<IntegrationResealResult> {
  const { sql, keys, dryRun } = context;
  const result = newResealResult(dryRun, keys);

  // 1. Hydrate every workspace's legacy WorkspaceDO copy first, or a later
  // lazy hydration would copy old-key blobs back in under new ids.
  for (const workspaceId of context.workspaceIds) {
    if (context.isWorkspaceMigrated(workspaceId)) continue;
    if (dryRun) {
      result.workspaces_unmigrated += 1;
      continue;
    }
    try {
      await context.ensureWorkspaceMigrated(workspaceId);
      result.workspaces_migrated += 1;
    } catch (error) {
      noteResealError(result, "workspace_migration", workspaceId, error);
    }
  }

  // A. integrations (credentials_encrypted), soft-deleted rows included.
  if (sqlTableExists(sql, "integrations")) {
    await resealIntegrationsTable({
      sql,
      result,
      keys,
      store: "integrations",
      scopedByWorkspace: true,
      isRefreshInFlight: context.isRefreshInFlight,
    });
  }

  // B. BYOK provider config (single row).
  if (sqlTableExists(sql, "llm_provider_config")) {
    const row = sql
      .exec<{ credentials_encrypted: string }>(
        "SELECT credentials_encrypted FROM llm_provider_config WHERE id = 'active'",
      )
      .toArray()[0];
    if (row) {
      await resealOne({
        result,
        keys,
        store: "llm_provider_config",
        id: "active",
        blob: row.credentials_encrypted,
        write: (resealed) =>
          sql.exec(
            "UPDATE llm_provider_config SET credentials_encrypted = ? WHERE id = 'active' AND credentials_encrypted = ?",
            resealed,
            row.credentials_encrypted,
          ).rowsWritten,
      });
    }
  }

  // C. OpenAI subscription: serialized with its refresh, like the refresh path.
  if (sqlTableExists(sql, "openai_subscription")) {
    const resealSubscription = async () => {
      const row = sql
        .exec<{ credentials_encrypted: string }>(
          "SELECT credentials_encrypted FROM openai_subscription WHERE id = 'active'",
        )
        .toArray()[0];
      if (!row) return;
      await resealOne({
        result,
        keys,
        store: "openai_subscription",
        id: "active",
        blob: row.credentials_encrypted,
        write: (resealed) =>
          sql.exec(
            "UPDATE openai_subscription SET credentials_encrypted = ? WHERE id = 'active' AND credentials_encrypted = ?",
            resealed,
            row.credentials_encrypted,
          ).rowsWritten,
      });
    };
    if (dryRun) await resealSubscription();
    else await context.blockConcurrencyWhile(resealSubscription);
  }

  // D. App env vars / secrets. No env_version bump: the plaintext is
  // unchanged, and a bump would restart every dynamic app isolate for nothing.
  if (sqlTableExists(sql, "worker_script_env_vars")) {
    const rows = sql
      .exec<{ script_name: string; key: string; value_encrypted: string }>(
        "SELECT script_name, key, value_encrypted FROM worker_script_env_vars ORDER BY script_name, key",
      )
      .toArray();
    for (const row of rows) {
      await resealOne({
        result,
        keys,
        store: "worker_script_env_vars",
        id: `${row.script_name}:${row.key}`,
        blob: row.value_encrypted,
        write: (resealed) =>
          sql.exec(
            `UPDATE worker_script_env_vars SET value_encrypted = ?
              WHERE script_name = ? AND key = ? AND value_encrypted = ?`,
            resealed,
            row.script_name,
            row.key,
            row.value_encrypted,
          ).rowsWritten,
      });
    }
  }

  // E. Enterprise SSO client secret, inside the org_info JSON. Raw CAS on the
  // whole value; never through setSsoConfig and never bumping config_version
  // (that would invalidate in-flight SSO logins and tests).
  if (sqlTableExists(sql, "org_info")) {
    const row = sql
      .exec<{ value: string }>("SELECT value FROM org_info WHERE key = ?", context.ssoConfigKey)
      .toArray()[0];
    if (row) {
      let config: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(row.value) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          config = parsed as Record<string, unknown>;
        }
      } catch (error) {
        noteResealError(result, "sso_config", context.ssoConfigKey, error);
      }
      const blob = config?.client_secret_encrypted;
      if (config && typeof blob === "string") {
        await resealOne({
          result,
          keys,
          store: "sso_config",
          id: context.ssoConfigKey,
          blob,
          write: (resealed) =>
            sql.exec(
              "UPDATE org_info SET value = ? WHERE key = ? AND value = ?",
              // Replacing an existing key keeps every other field and its order.
              JSON.stringify({ ...config, client_secret_encrypted: resealed }),
              context.ssoConfigKey,
              row.value,
            ).rowsWritten,
        });
      }
    }
  }

  return result;
}
