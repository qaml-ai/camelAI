// Resumable INTEGRATION_* key rotation backfill (modeled on the D1 mirror
// backfill in admin-index-bootstrap.ts).
//
// Walks every OrgDO (KV org_index:) and asks it to re-seal its secrets under
// INTEGRATION_KEY_PRIMARY (OrgDO.resealIntegrationCredentials: hydrates every
// workspace's WorkspaceDO copy first, then CAS-reseals stores A-E), then every
// WorkspaceDO (KV workspace_org:) for its dead legacy copies
// (WorkspaceDO.resealLegacyIntegrations), then cross-checks D1: any org /
// workspace id D1 mirrors but KV does not index gets the same call. The walk
// cursor lives in app_index_metadata; the cron advances a running job.
//
// A dry run ("audit") only counts: it reports, per store, how many objects are
// still not on the primary kid (or still legacy when no primary is set). The
// contract phase (removing INTEGRATION_SECRET_KEY) is gated on an audit that
// finishes with remaining = 0, errors = 0, skipped_inflight = 0.
//
// Gate: writes (a non-dry start or step) and the cron require
// INTEGRATION_KEY_RESEAL_ENABLED = "1". An audit can be started and stepped by
// hand without it.

import { getAppIndexDatabase, type AppIndexDatabase } from './app-index-db.js';
import type { OrgDO } from './identity/org-do.js';
import type { WorkspaceDO } from './workspace.js';
import {
  INTEGRATION_RESEAL_STORES,
  emptyResealCounts,
  sumResealCounts,
  type IntegrationResealCounts,
  type IntegrationResealResult,
} from './identity/org/integration-reseal.js';
import {
  describeIntegrationKeyConfig,
  integrationKeyPrimary,
  prepareIntegrationKeys,
  type IntegrationKeys,
} from '../../../src/lib/integration-crypto.js';
import { mintDoRpcCapability } from '../../../src/lib/do-rpc-capability.js';
import { recordErrorEvent, recordObservabilityEvent, type ObservabilityEnv } from './observability.js';

const STATE_KEY = 'integration_key_reseal';
const PAGE_SIZE = 25;
const ORG_INDEX_PREFIX = 'org_index:';
const WORKSPACE_ORG_INDEX_PREFIX = 'workspace_org:';
const MAX_ERROR_SAMPLES = 50;
const CRON_BUDGET_MS = 20_000;

export type IntegrationKeyResealEnv = IntegrationKeys &
  ObservabilityEnv & {
    APP_DB?: D1Database;
    APP_KV: KVNamespace;
    ORG: DurableObjectNamespace<OrgDO>;
    WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
    DO_RPC_CAPABILITY_KEY?: string;
    INTEGRATION_KEY_RESEAL_ENABLED?: string;
  };

export type IntegrationKeyResealPhase = 'orgs' | 'workspaces' | 'd1_orgs' | 'd1_workspaces' | 'done';

export interface IntegrationKeyResealErrorSample {
  kind: 'org' | 'workspace';
  id: string;
  store?: string;
  row?: string;
  error: string;
}

export interface IntegrationKeyResealState {
  status: 'idle' | 'running' | 'done';
  phase: IntegrationKeyResealPhase;
  cursor: string | null;
  /** Audit mode: count only, write nothing. */
  dry_run: boolean;
  /** INTEGRATION_KEY_PRIMARY when the job started (a non-dry step refuses if it changed). */
  primary: string | null;
  orgs_visited: number;
  workspaces_visited: number;
  /** D1 ids checked against KV, and the ones KV did not index (then visited). */
  d1_orgs_checked: number;
  d1_orphan_orgs_visited: number;
  d1_workspaces_checked: number;
  d1_orphan_workspaces_visited: number;
  scanned: IntegrationResealCounts;
  legacy: IntegrationResealCounts;
  stale: IntegrationResealCounts;
  resealed: IntegrationResealCounts;
  remaining: IntegrationResealCounts;
  by_kid: Record<string, number>;
  skipped_inflight: number;
  conflicts: number;
  workspaces_migrated: number;
  workspaces_unmigrated: number;
  errors: number;
  last_error: string | null;
  error_samples: IntegrationKeyResealErrorSample[];
  started_at: number | null;
  updated_at: number | null;
  finished_at: number | null;
}

function idleState(): IntegrationKeyResealState {
  return {
    status: 'idle',
    phase: 'orgs',
    cursor: null,
    dry_run: true,
    primary: null,
    orgs_visited: 0,
    workspaces_visited: 0,
    d1_orgs_checked: 0,
    d1_orphan_orgs_visited: 0,
    d1_workspaces_checked: 0,
    d1_orphan_workspaces_visited: 0,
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
    last_error: null,
    error_samples: [],
    started_at: null,
    updated_at: null,
    finished_at: null,
  };
}

export function isIntegrationKeyResealEnabled(env: Pick<IntegrationKeyResealEnv, 'INTEGRATION_KEY_RESEAL_ENABLED'>): boolean {
  return env.INTEGRATION_KEY_RESEAL_ENABLED === '1';
}

export class IntegrationKeyResealRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationKeyResealRefusedError';
  }
}

function requireAppIndex(env: IntegrationKeyResealEnv): AppIndexDatabase {
  const appIndex = getAppIndexDatabase(env);
  if (!appIndex) throw new Error('APP_DB binding is not configured');
  return appIndex;
}

export async function getIntegrationKeyResealState(env: IntegrationKeyResealEnv): Promise<IntegrationKeyResealState> {
  const raw = await requireAppIndex(env).getMetadata(STATE_KEY);
  const base = idleState();
  if (!raw) return base;
  try {
    return { ...base, ...(JSON.parse(raw) as Partial<IntegrationKeyResealState>) };
  } catch {
    return base;
  }
}

async function saveState(env: IntegrationKeyResealEnv, state: IntegrationKeyResealState): Promise<void> {
  await requireAppIndex(env).setMetadata(STATE_KEY, JSON.stringify(state));
}

/**
 * The contract gate: a FINISHED DRY-RUN AUDIT that found nothing on a
 * non-primary key, with no errors, no skipped in-flight refreshes and no CAS
 * conflicts. A real reseal pass is never "clean" by itself: rows it lost a CAS
 * on may have been rewritten under the legacy key by a newer writer.
 */
export function isIntegrationKeyResealClean(state: IntegrationKeyResealState): boolean {
  return (
    state.status === 'done' &&
    state.dry_run &&
    state.conflicts === 0 &&
    state.errors === 0 &&
    state.skipped_inflight === 0 &&
    sumResealCounts(state.remaining) === 0
  );
}

/** Admin status: job state + non-secret key config + the gate. */
export async function getIntegrationKeyResealStatus(env: IntegrationKeyResealEnv) {
  const state = await getIntegrationKeyResealState(env);
  return {
    ...state,
    clean: isIntegrationKeyResealClean(state),
    remaining_total: sumResealCounts(state.remaining),
    enabled: isIntegrationKeyResealEnabled(env),
    key_config: describeIntegrationKeyConfig(env),
  };
}

function assertCanWrite(env: IntegrationKeyResealEnv): string {
  if (!isIntegrationKeyResealEnabled(env)) {
    throw new IntegrationKeyResealRefusedError(
      'Integration key reseal is disabled (set INTEGRATION_KEY_RESEAL_ENABLED=1). A dry-run audit is allowed.',
    );
  }
  const primary = integrationKeyPrimary(env);
  if (!primary) {
    throw new IntegrationKeyResealRefusedError('INTEGRATION_KEY_PRIMARY is not set: nothing to re-seal to.');
  }
  // Throws when the primary is not in the ring (or the ring is malformed).
  prepareIntegrationKeys(env).writeKid();
  return primary;
}

/** Start (or restart from the beginning). `dryRun` = audit. */
export async function startIntegrationKeyReseal(
  env: IntegrationKeyResealEnv,
  options: { dryRun: boolean },
): Promise<IntegrationKeyResealState> {
  const primary = options.dryRun ? integrationKeyPrimary(env) : assertCanWrite(env);
  const now = Date.now();
  const state: IntegrationKeyResealState = {
    ...idleState(),
    status: 'running',
    dry_run: options.dryRun,
    primary,
    started_at: now,
    updated_at: now,
  };
  await saveState(env, state);
  return state;
}

export async function resetIntegrationKeyReseal(env: IntegrationKeyResealEnv): Promise<IntegrationKeyResealState> {
  const state = idleState();
  await saveState(env, state);
  return state;
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300);
}

function mergeResult(state: IntegrationKeyResealState, kind: 'org' | 'workspace', id: string, result: IntegrationResealResult): void {
  for (const store of INTEGRATION_RESEAL_STORES) {
    state.scanned[store] += result.scanned[store] ?? 0;
    state.legacy[store] += result.legacy[store] ?? 0;
    state.stale[store] += result.stale[store] ?? 0;
    state.resealed[store] += result.resealed[store] ?? 0;
    state.remaining[store] += result.remaining[store] ?? 0;
  }
  for (const [kid, count] of Object.entries(result.by_kid ?? {})) {
    state.by_kid[kid] = (state.by_kid[kid] ?? 0) + count;
  }
  state.skipped_inflight += result.skipped_inflight;
  state.conflicts += result.conflicts;
  state.workspaces_migrated += result.workspaces_migrated;
  state.workspaces_unmigrated += result.workspaces_unmigrated;
  state.errors += result.errors;
  for (const sample of result.error_samples ?? []) {
    state.last_error = sample.error;
    if (state.error_samples.length < MAX_ERROR_SAMPLES) {
      state.error_samples.push({ kind, id, store: sample.store, row: sample.id, error: sample.error });
    }
  }
}

function noteFailure(state: IntegrationKeyResealState, kind: 'org' | 'workspace', id: string, error: unknown): void {
  state.errors += 1;
  state.last_error = errorMessage(error);
  if (state.error_samples.length < MAX_ERROR_SAMPLES) {
    state.error_samples.push({ kind, id, error: state.last_error });
  }
}

async function resealOrg(env: IntegrationKeyResealEnv, state: IntegrationKeyResealState, orgId: string): Promise<void> {
  try {
    const stub = env.ORG.get(env.ORG.idFromName(orgId));
    const result = (await stub.resealIntegrationCredentials(
      { dryRun: state.dry_run },
      await mintDoRpcCapability(env, 'OrgDO.resealIntegrationCredentials'),
    )) as IntegrationResealResult;
    mergeResult(state, 'org', orgId, result);
  } catch (error) {
    noteFailure(state, 'org', orgId, error);
  }
}

async function resealWorkspace(
  env: IntegrationKeyResealEnv,
  state: IntegrationKeyResealState,
  workspaceId: string,
): Promise<void> {
  try {
    const stub = env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId));
    const result = (await stub.resealLegacyIntegrations(
      { dryRun: state.dry_run },
      await mintDoRpcCapability(env, 'WorkspaceDO.resealLegacyIntegrations'),
    )) as IntegrationResealResult;
    mergeResult(state, 'workspace', workspaceId, result);
  } catch (error) {
    noteFailure(state, 'workspace', workspaceId, error);
  }
}

/**
 * Advance a running job by one page. Per-DO failures are counted and skipped
 * (the audit catches what they left); the cursor moves once the page has been
 * attempted.
 */
export async function runIntegrationKeyResealStep(
  env: IntegrationKeyResealEnv,
  pageSize = PAGE_SIZE,
): Promise<IntegrationKeyResealState> {
  const state = await getIntegrationKeyResealState(env);
  if (state.status !== 'running') return state;

  if (!state.dry_run) {
    // Re-checked every step: turning the gate off (or changing the primary)
    // stops a running reseal where it is.
    const primary = assertCanWrite(env);
    if (primary !== state.primary) {
      throw new IntegrationKeyResealRefusedError(
        `INTEGRATION_KEY_PRIMARY changed from "${state.primary}" to "${primary}" since the job started; reset and start again.`,
      );
    }
  }

  if (state.phase === 'orgs' || state.phase === 'workspaces') {
    const prefix = state.phase === 'orgs' ? ORG_INDEX_PREFIX : WORKSPACE_ORG_INDEX_PREFIX;
    const page = await env.APP_KV.list({ prefix, cursor: state.cursor ?? undefined, limit: pageSize });
    const ids = page.keys.map((key) => key.name.slice(prefix.length)).filter(Boolean);
    if (state.phase === 'orgs') {
      await Promise.all(ids.map((id) => resealOrg(env, state, id)));
      state.orgs_visited += ids.length;
    } else {
      await Promise.all(ids.map((id) => resealWorkspace(env, state, id)));
      state.workspaces_visited += ids.length;
    }
    if (page.list_complete || !page.cursor) {
      state.phase = state.phase === 'orgs' ? 'workspaces' : env.APP_DB ? 'd1_orgs' : 'done';
      state.cursor = null;
    } else {
      state.cursor = page.cursor;
    }
  } else if (state.phase === 'd1_orgs' || state.phase === 'd1_workspaces') {
    const appIndex = requireAppIndex(env);
    const isOrgs = state.phase === 'd1_orgs';
    const ids = isOrgs
      ? await appIndex.listMirroredOrgIds(state.cursor ?? '', pageSize)
      : await appIndex.listMirroredWorkspaceIds(state.cursor ?? '', pageSize);
    const prefix = isOrgs ? ORG_INDEX_PREFIX : WORKSPACE_ORG_INDEX_PREFIX;
    await Promise.all(
      ids.map(async (id) => {
        // Already visited through the KV walk.
        if ((await env.APP_KV.get(`${prefix}${id}`)) !== null) return;
        if (isOrgs) {
          state.d1_orphan_orgs_visited += 1;
          await resealOrg(env, state, id);
        } else {
          state.d1_orphan_workspaces_visited += 1;
          await resealWorkspace(env, state, id);
        }
      }),
    );
    if (isOrgs) state.d1_orgs_checked += ids.length;
    else state.d1_workspaces_checked += ids.length;
    if (ids.length < pageSize) {
      state.phase = isOrgs ? 'd1_workspaces' : 'done';
      state.cursor = null;
    } else {
      state.cursor = ids[ids.length - 1]!;
    }
  }

  const now = Date.now();
  state.updated_at = now;
  if (state.phase === 'done') {
    state.status = 'done';
    state.finished_at = now;
    recordObservabilityEvent(env, {
      event: 'integration_secret_reseal_job_done',
      component: 'integration_key_reseal',
      operation: state.dry_run ? 'audit' : 'reseal',
      status: isIntegrationKeyResealClean(state) ? 'clean' : 'not_clean',
      count: sumResealCounts(state.resealed),
      size: sumResealCounts(state.remaining),
      durationMs: state.started_at ? now - state.started_at : null,
      extraCounts: [state.skipped_inflight, state.conflicts, state.errors],
    });
  }
  await saveState(env, state);
  return state;
}

/** Advance a running job for up to `budgetMs`. */
export async function runIntegrationKeyResealFor(
  env: IntegrationKeyResealEnv,
  budgetMs: number,
): Promise<IntegrationKeyResealState> {
  const deadline = Date.now() + budgetMs;
  let state = await getIntegrationKeyResealState(env);
  while (state.status === 'running' && Date.now() < deadline) {
    state = await runIntegrationKeyResealStep(env);
  }
  return state;
}

/** Cron entry: advances a running job only while the gate is on. */
export async function handleIntegrationKeyResealCron(env: IntegrationKeyResealEnv): Promise<void> {
  if (!env.APP_DB || !isIntegrationKeyResealEnabled(env)) return;
  try {
    await runIntegrationKeyResealFor(env, CRON_BUDGET_MS);
  } catch (error) {
    recordErrorEvent(env, {
      event: 'integration_secret_reseal_failed',
      component: 'integration_key_reseal',
      operation: 'cron',
      error,
    });
  }
}

/** One org or workspace, by hand (staging checks, stragglers from an audit). */
export async function resealIntegrationKeyTarget(
  env: IntegrationKeyResealEnv,
  target: { orgId?: string; workspaceId?: string; dryRun: boolean },
): Promise<IntegrationResealResult> {
  if (!target.dryRun) assertCanWrite(env);
  if (target.orgId) {
    return (await env.ORG.get(env.ORG.idFromName(target.orgId)).resealIntegrationCredentials(
      { dryRun: target.dryRun },
      await mintDoRpcCapability(env, 'OrgDO.resealIntegrationCredentials'),
    )) as IntegrationResealResult;
  }
  if (target.workspaceId) {
    return (await env.WORKSPACE.get(env.WORKSPACE.idFromName(target.workspaceId)).resealLegacyIntegrations(
      { dryRun: target.dryRun },
      await mintDoRpcCapability(env, 'WorkspaceDO.resealLegacyIntegrations'),
    )) as IntegrationResealResult;
  }
  throw new Error('Pass org_id or workspace_id');
}
