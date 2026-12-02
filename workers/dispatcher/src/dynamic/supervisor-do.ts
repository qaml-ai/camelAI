/**
 * TenantObjectSupervisorDO — 1:1 sharded SQLite Durable Object hosting a single
 * `"main"` Facet per `${dispatchScriptName}:${className}:${canonicalObjectId}`.
 *
 * Isolation properties:
 * - Each tenant DO instance gets its own 10 GB SQLite DB (inside the `"main"` Facet),
 *   its own 128 MB isolate memory budget, and independent hibernation.
 * - Supervisor metadata (daily quota state, alarm counters, migration state) lives in
 *   the parent supervisor DO's KV storage — completely unreachable by user SQLite code.
 * - Native `alarm()` on the supervisor wakes the `"main"` Facet (`workerd` #6810 workaround).
 * - WebSocket upgrades pass straight through `facet.fetch(request)` with zero proxying.
 */

import { DurableObject } from 'cloudflare:workers';
import type { OrgDO } from '../../../main/src/auth';
import type { DynamicServiceBroker } from '../../../main/src/dynamic-service-broker';
import type { UserAppCostControlsEnv } from '../../../main/src/user-app-cost-controls-policy';
import {
  dynamicCutoverPointerKey,
  dynamicDoAliasKey,
  dynamicDoHexRoutingKey,
  isDynamicRuntimeMode,
  type AppQuotaTier,
  type AppRuntimeMode,
  type DynamicWorkerBundleRecord,
} from '../../../main/src/dynamic-worker-registry';
import {
  brokeredFailureToError, disposeRpcResource, forwardRpcResult, forwardRpcStream,
  isBrokeredFailure, materializeRpcResult, rpcErrorMetadata, toBrokeredFailure, unwrapRpcOutcome,
  type BrokeredFailure, type BrokerInvokeOptions,
} from '../../../main/src/rpc-result';
import { getWorkerAccessInfo, isUsageGuardBlocked, type WorkerAccessInfo } from '../access-control';
import {
  isDynamicLogsTailEnabled,
  loadDynamicBundleRecord,
  loadDynamicEnvOverlay,
  loadDynamicUserWorker,
  type DynamicRuntimeExports,
} from './bundle-store';
import { MIGRATION_IMPORTER_FACET_SOURCE } from './importer-facet';
import { isWfpShimVersion, normalizeImportError, readWfpShimFailure, wfpShimError, wfpShimErrorFromHeaders, type ImportErrorEnvelope } from './import-errors';
import { LIVE_MIGRATION_IMPORTER_FACET_SOURCE } from './live-importer-facet';
import { deriveLiveSourceSecret } from './live-protocol';
import { encodeLiveRequest, encodeLiveValue, decodeLiveRpcResponse } from './live-wire';
import { assertLiveDestinationAvailable } from './live-destination-guard';
import { LiveMigrationCoordinator, type LiveImportCheckpoint, type LiveImportProgress } from './live-import';
import { assertNoLiveMigration, beginLiveTracking, claimLiveWrapper, commitLiveOwnership, prepareLiveOwnership, readLiveObjectOwnership, resolveLiveOwnership } from './live-ownership';
import {
  MIGRATION_RETRY_AFTER_SECONDS,
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
  migrationPendingError,
  migrationPendingResponse,
  signMigrationRequest,
  verifySqliteSequenceParity,
  sha256HexString,
  type FreezeResponsePayload,
  type KvPagePayload,
  type SqlPagePayload,
  type VerifyResponsePayload,
} from './migration-protocol';
import {
  checkShardQuota,
  APP_QUOTA_ENFORCEMENT,
  canonicalQuotaLimit,
  currentUtcDayBucket,
  deferredAlarmTimeMs,
  emitAppUsageMetric,
  quotaLimitsForTier,
  quotaPolicyKey,
  quotaLimitEnforced,
  observedQuotaLimitsForTier,
  resolveAppQuotaTier,
  shardQuotaTrips,
  reportTierQuotaTrip,
  quotaExceededMessage,
  quotaExceededResponse,
  isQuotaExceededError,
  isProtectedQuotaApp,
  type AppTierQuotaEnv,
  APP_USAGE_ALERT_USD_PER_DAY,
  rolloverShardQuotaState,
  type PersistedShardQuotaState,
  type AppQuotaVerdict,
  type TierQuotaTripInput,
} from './quota-policy';
import type { AppQuotaDO } from './app-quota-do';
import { canonicalLegacyName, claimHexRoute, getHexRoute, HEX_ROUTE_KEY, legacyBareCandidate, markHexRouteServed, type HexRoute } from './hex-routing';
import { selectLegacyConflictOwner, type LegacyConflictCandidate } from './legacy-conflict';
import { wrapperDiagnosticRevision } from './wrapper-generator';
import type { ReadOnlySqlSnapshot } from './read-only-snapshot';
import { dynamicWorkerCpuMs } from './cpu-policy';
import { retryDynamicR2Read } from './r2-read';
import {
  createRouterDiagnostic, diagnosticId, diagnosticObjectKind, diagnosticResultKind,
  type RouterDiagnostic, type RouterDiagnosticContext,
} from './router-diagnostics';

const META_IDENTITY_KEY = '__chiridion_meta:identity';
/** App-level verdict cache TTL: the hot path makes no extra round trip inside this window. */
export const APP_QUOTA_VERDICT_TTL_MS = 30_000;
/** Flush early once this many unreported rows pile up on a shard. */
export const APP_QUOTA_FLUSH_ROWS_WRITTEN = 1_000;
export const APP_QUOTA_FLUSH_ROWS_READ = 500_000;
const APP_QUOTA_FAIL_OPEN_TTL_MS = 10_000;

interface AppQuotaLocal {
  day: number;
  unflushedRead: number;
  unflushedWritten: number;
  lastFlushAt: number;
  verdict?: AppQuotaVerdict;
  expiresAt: number;
  inFlight?: Promise<void>;
  failOpenCount: number;
  policyKey?: string;
  runawayLogDay?: number;
}

export const META_QUOTA_KEY = '__chiridion_meta:quota';
const META_MIGRATION_KEY = '__chiridion_meta:migration';
const META_LEGACY_ROUTE_KEY = '__chiridion_meta:legacy_route';
const META_TENANT_SERVED_KEY = '__chiridion_meta:tenant_served';
const META_TENANT_ACTIVITY_KEY = '__chiridion_meta:tenant_activity';
const META_CONFLICT_HOLD_KEY = '__chiridion_meta:conflict_hold';
const HEX_ID_RE = /^[0-9a-f]{64}$/i;

interface LegacyRoute { objectId: string; hexId: string }
const MIGRATION_VERIFICATION_KEY = '__chiridion_migration_verification';
const MIGRATION_ALARM_HOLD_KEY = '__chiridion_migration_alarm_hold';
const MIGRATION_ALARM_CANCELLED_KEY = '__chiridion_migration_alarm_cancelled';

interface MigrationAlarmHold {
  sourceAlarmMs: number;
}
const LIVE_ACTIVATION_KEY = '__chiridion_live_activation';
const LIVE_IDENTITY_KEY = '__chiridion_live_ownership';

export interface SupervisorIdentity {
  supervisorKey: string;
  dispatchScriptName: string;
  className: string;
  objectId: string;
  bundleR2Key?: string;
  runtimeMode?: AppRuntimeMode;
  quotaTier?: AppQuotaTier;
  envVersion?: number;
}

export interface SupervisorMigrationState {
  status: 'native' | 'in_progress' | 'migrated' | 'empty';
  legacyHexId?: string;
  migratedAt?: string;
  sourceDigest?: string;
}

export interface MigrationVerification {
  startedAt: number;
  completedAt: number;
  source: {
    tableCounts: Record<string, number>;
    kvCount: number;
    sqliteSequence: Array<{ name: string; seq: number }>;
    autoIncrementTables: string[];
    alarmMs: number | null;
  };
  target: {
    tableCounts: Record<string, number>;
    kvCount: number;
    sqliteSequence: Array<{ name: string; seq: number }>;
    integrityOk: boolean;
    alarmMs: number | null;
  };
}

export interface SupervisorEnv extends AppTierQuotaEnv, UserAppCostControlsEnv {
  TENANT_DO_SUPERVISOR?: DurableObjectNamespace<TenantObjectSupervisorDO>;
  APP_KV: KVNamespace;
  R2_BUCKET?: R2Bucket;
  ORG?: DurableObjectNamespace<OrgDO>;
  USER_APP_LOADER?: WorkerLoader;
  APP_USAGE_AE?: AnalyticsEngineDataset;
  APP_QUOTA?: DurableObjectNamespace<AppQuotaDO>;
  ERROR_ANALYTICS?: AnalyticsEngineDataset;
  MAIN_APP_BROKER?: Service<DynamicServiceBroker>;
  MAIN_APP_URL?: string;
  MIGRATION_HMAC_SECRET?: string;
  TOKEN_SIGNING_SECRET?: string;
  DISPATCHER?: {
    get(name: string): { fetch(request: Request): Promise<Response> };
  };
}

/** Experimental WorkerLoader/Facet APIs are not present in every deployed type bundle. */
interface LiveImporterFacet {
  fetch(request: Request): Promise<Response>;
}
interface LiveFacetHost {
  facets: { get(name: string, factory: () => { class: unknown }): LiveImporterFacet };
}
interface LiveImporterWorker {
  getDurableObjectClass(name: string): unknown;
}
function supportsLiveFacets(value: unknown): value is LiveFacetHost {
  if (value === null || typeof value !== 'object' || !('facets' in value)) return false;
  const facets = value.facets;
  return facets !== null && typeof facets === 'object' && 'get' in facets && typeof facets.get === 'function';
}
function supportsLiveImporterClass(value: unknown): value is LiveImporterWorker {
  return value !== null && typeof value === 'object' && 'getDurableObjectClass' in value &&
    typeof value.getDurableObjectClass === 'function';
}

interface MeteredFacetStub {
  fetch(request: Request): Promise<Response>;
  __chiridionRunAlarm(alarmInfo?: unknown): Promise<void>;
  __chiridionCallMethod(method: string, args: unknown[]): Promise<unknown>;
  __chiridionFlushMetrics(): Promise<{
    rowsRead: number;
    rowsWritten: number;
    dbSizeBytes: number;
    trips: number;
    lastTripReason: string | null;
  }>;
}

type BundleMeta = Pick<DynamicWorkerBundleRecord,
  'dispatchScriptName' | 'scriptName' | 'orgId' | 'orgSlug' | 'workspaceId' | 'bundleSha' | 'createdAt' | 'bindings'
> & { bundleR2Key: string };

interface ResolvedApp {
  /** Effective access: runtime_mode is normalized to a dynamic mode for the facet. */
  accessInfo: WorkerAccessInfo;
  /** The registry's own runtime_mode, before normalization (`wfp` after a rollback). */
  registryRuntimeMode: AppRuntimeMode | undefined;
  bundleMeta: BundleMeta;
  quotaTier: AppQuotaTier;
}

interface BundleRead {
  ready: Promise<BundleMeta | null>;
  record: DynamicWorkerBundleRecord | null;
  callers: number;
}

class WorkerBundleNotFoundError extends Error {}

export const USAGE_GUARD_SUSPENDED_MESSAGE = 'App suspended by the usage guard';
export const USAGE_GUARD_ALARM_RECHECK_MS = 5 * 60_000;

function suspendedByUsageGuardResponse(): Response {
  return new Response(USAGE_GUARD_SUSPENDED_MESSAGE, {
    status: 503,
    headers: { 'Retry-After': '300', 'Cache-Control': 'no-store', 'X-CamelAI-App-Status': 'suspended' },
  });
}

function isVirtualTableSql(sqlText: string | undefined): boolean {
  return /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(String(sqlText || '').trim());
}

function isExternalContentFtsSql(sqlText: string | undefined): boolean {
  const m = /\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z0-9_]+))/i.exec(String(sqlText || ''));
  if (!m) return false;
  const target = (m[1] ?? m[2] ?? m[3] ?? '').trim();
  return target.length > 0;
}

const MIGRATION_CHECKPOINT_KEY = '__chiridion_migration_checkpoint';

interface MigrationCheckpoint {
  freeze: FreezeResponsePayload;
  cleanSchema: FreezeResponsePayload['schema'];
  cleanTables: FreezeResponsePayload['tables'];
  orderedTables: FreezeResponsePayload['tables'];
  tableIndex: number;
  cursor: number;
  streamedRowCounts: Record<string, number>;
  tableDigests: Record<string, string>;
  kvAfterKey?: string;
  kvDone: boolean;
  streamedKvCount: number;
  startedAt: number;
  holdAlarmUntilCutover?: boolean;
  /** Adaptive page sizes. Halved when a prior attempt died (OOM/reset) mid-page. */
  sqlLimit?: number;
  kvLimit?: number;
  /** Set right before a page is fetched/imported, cleared after the page is checkpointed. */
  inflight?: 'sql' | 'kv';
  /** Consecutive clean SQL pages at a shrunk size; regrows the page after MIGRATION_SQL_REGROW_AFTER_PAGES. */
  sqlCleanPages?: number;
  /**
   * Page position (`sql:<tableIndex>:<cursor>` / `kv:<afterKey>`) of the last interrupted page. An
   * interruption is counted as an OOM (and the page halved) only when it repeats at the same
   * position: an OOM is deterministic, an eviction after the caller hung up is not.
   */
  interruptedAt?: string;
}

const MIGRATION_SQL_LIMIT_START = 10_000;
const MIGRATION_SQL_MAX_BYTES = 4 * 1024 * 1024;
const MIGRATION_KV_LIMIT_START = 32;
/**
 * An interrupted page is not always an OOM: an eviction after the caller hung up looks the same.
 * The floor stops repeated interruptions ratcheting the import down to 1-row pages (which never
 * finishes on a large shard), and clean pages regrow the size. New shims also cap pages at 4 MiB;
 * older shims ignore maxBytes and retain their 1000-row / 768 KiB cap.
 */
const MIGRATION_SQL_LIMIT_FLOOR = 100;
const MIGRATION_SQL_REGROW_AFTER_PAGES = 8;
/**
 * The lazy import runs in bounded chunks. A request waits at most this long before getting the
 * 503 Retry-After pending response; the supervisor alarm drives the remaining chunks so the import
 * advances whether or not anyone is waiting, instead of only while a caller holds the DO open.
 */
const LAZY_MIGRATION_REQUEST_BUDGET_MS = 10_000;
const LAZY_MIGRATION_ALARM_BUDGET_MS = 25_000;
const LAZY_MIGRATION_ALARM_DELAY_MS = 0;
const LAZY_MIGRATION_FAILURE_DELAY_MS = 1_000;

/** `rolled_back`: the registry says the app runs on WfP again, so the import must not touch the source. */
type LazyMigrationGate = 'ready' | 'completed_now' | 'pending' | 'retry' | 'rolled_back';

interface MigrationProgress {
  databaseSize: number;
  tableIndex: number;
  totalTables: number;
  currentTable: string;
  rowsCopied: number;
  totalRows: number;
  tableCounts: Record<string, number>;
  streamedRowCounts: Record<string, number>;
  elapsedMs: number;
}

interface MigrationRunResult {
  status: 'migrated' | 'empty' | 'already_migrated' | 'in_progress';
  hexId?: string;
  tableCounts?: Record<string, number>;
  kvCount?: number;
  overallDigest?: string;
  progress?: MigrationProgress;
}

function getFtsShadowAndExternalTables(
  schema: Array<{ type: string; name: string; sql: string }>,
): { shadowLower: Set<string>; externalFtsLower: Set<string> } {
  const shadowLower = new Set<string>();
  const externalFtsLower = new Set<string>();
  for (const item of schema) {
    if (item.type === 'table' && isVirtualTableSql(item.sql)) {
      const base = item.name.toLowerCase();
      for (const suffix of ['_data', '_idx', '_content', '_docsize', '_config']) {
        shadowLower.add(base + suffix);
      }
      if (isExternalContentFtsSql(item.sql)) {
        externalFtsLower.add(base);
      }
    }
  }
  return { shadowLower, externalFtsLower };
}

function sortTablesByForeignKeys<T extends { name: string }>(
  tables: T[],
  schema: Array<{ type: string; name: string; sql: string }>,
): T[] {
  const byLower = new Map<string, T>();
  for (const t of tables) byLower.set(t.name.toLowerCase(), t);
  const deps = new Map<string, Set<string>>();
  for (const t of tables) deps.set(t.name.toLowerCase(), new Set());

  for (const entry of schema) {
    if (entry.type !== 'table' || !entry.sql) continue;
    const child = entry.name.toLowerCase();
    if (!deps.has(child)) continue;
    for (const match of entry.sql.matchAll(/\bREFERENCES\s+(?:["`[])?([A-Za-z0-9_]+)(?:["`\]])?/gi)) {
      const parent = match[1]!.toLowerCase();
      if (parent !== child && byLower.has(parent)) {
        deps.get(child)!.add(parent);
      }
    }
  }

  const ordered: T[] = [];
  const placed = new Set<string>();
  const remaining = new Set(tables.map((t) => t.name.toLowerCase()));
  while (remaining.size > 0) {
    let progressed = false;
    for (const key of remaining) {
      const reqs = deps.get(key)!;
      if ([...reqs].every((p) => placed.has(p))) {
        ordered.push(byLower.get(key)!);
        placed.add(key);
        remaining.delete(key);
        progressed = true;
      }
    }
    if (!progressed) {
      // Break any circular FK cleanly by taking the first remaining table.
      const nextKey = remaining.values().next().value!;
      ordered.push(byLower.get(nextKey)!);
      placed.add(nextKey);
      remaining.delete(nextKey);
    }
  }
  return ordered;
}

export class TenantObjectSupervisorDO extends DurableObject<SupervisorEnv> {
  private static readonly ACTIVITY_PERSIST_INTERVAL_MS = 60_000;
  private identityCache: SupervisorIdentity | null = null;
  private quotaCache: PersistedShardQuotaState | null = null;
  private lastTenantServedAt?: number;
  private lastTenantWriteAt?: number;
  private lastServedPersistedAt = 0;
  private lastWritePersistedAt = 0;
  private lastQuotaPersistAt = 0;
  private unsavedQuotaRowsRead = 0;
  private unsavedQuotaRowsWritten = 0;
  private appQuotaLocal?: AppQuotaLocal;
  private quotaObservations?: { day: number; reasons: Set<string> };
  private activeBundleMeta: BundleMeta | null = null;
  private bundleReads?: Map<string, BundleRead>;
  private bundleLoads?: Map<string, Promise<DynamicWorkerBundleRecord | null>>;
  private activeFacetConfig: { key: string; missingBundle?: WorkerBundleNotFoundError } | null = null;
  private migrationInFlight: Promise<MigrationRunResult> | null = null;
  private migrationNeedsResume: boolean | undefined;
  private routeInFlight?: Promise<LegacyRoute>;
  private conflictResolving = false;
  private conflictEpoch = 0;

  /** Metadata reads do not initialize identities or load tenant code. */
  async readLegacyConflictMetadata(identity: SupervisorIdentity): Promise<LegacyConflictCandidate & { legacyHexId?: string; alarmAt: number | null }> {
    const stored = this.identityCache ?? this.ctx.storage.kv.get<SupervisorIdentity>(META_IDENTITY_KEY);
    if (stored && (stored.dispatchScriptName !== identity.dispatchScriptName || stored.className !== identity.className || stored.objectId !== identity.objectId)) {
      throw new Error('Conflict metadata identity mismatch');
    }
    const state = this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY);
    const checkpoint = this.ctx.storage.kv.get<MigrationCheckpoint>(MIGRATION_CHECKPOINT_KEY);
    const quota = this.quotaCache ?? this.ctx.storage.kv.get<PersistedShardQuotaState>(META_QUOTA_KEY);
    const activity = this.ctx.storage.kv.get<{ lastTenantServedAt?: number; lastTenantWriteAt?: number }>(META_TENANT_ACTIVITY_KEY);
    return {
      objectId: identity.objectId, migrationStatus: state?.status, hasCheckpoint: Boolean(checkpoint),
      legacyHexId: state?.legacyHexId ?? checkpoint?.freeze.hexId,
      tenantServed: this.ctx.storage.kv.get(META_TENANT_SERVED_KEY) === true,
      lastTenantServedAt: activity ? (Math.max(activity.lastTenantServedAt ?? 0, this.lastTenantServedAt ?? 0) || undefined) : undefined,
      lastTenantWriteAt: activity ? (Math.max(activity.lastTenantWriteAt ?? 0, this.lastTenantWriteAt ?? 0) || undefined) : undefined,
      quotaRowsWritten: quota?.rowsWritten, quotaLastUpdatedAt: quota?.lastUpdatedAt,
      alarmAt: await this.ctx.storage.getAlarm(),
    };
  }

  private assertNoConflictHold(): void {
    const hold = this.ctx.storage.kv.get<{ expiresAt: number }>(META_CONFLICT_HOLD_KEY);
    if (hold && hold.expiresAt > Date.now()) throw migrationPendingError();
  }

  async prepareLegacyConflict(identity: SupervisorIdentity, token: string, expiresAt: number, expectedHexId: string) {
    const metadata = await this.readLegacyConflictMetadata(identity);
    if (metadata.legacyHexId && metadata.legacyHexId.toLowerCase() !== expectedHexId.toLowerCase()) throw new Error('Conflict candidate belongs to another WfP hex id');
    this.assertNoConflictHold();
    // Let an existing bounded import chunk finish before electing an owner. A
    // suspended importer must never resume writing after its destination loses.
    if (this.migrationInFlight) throw migrationPendingError();
    if (expiresAt <= Date.now() || expiresAt > Date.now() + LAZY_MIGRATION_REQUEST_BUDGET_MS) throw new Error('Invalid conflict hold deadline');
    this.ctx.storage.kv.put(META_CONFLICT_HOLD_KEY, { token, expiresAt });
    this.conflictEpoch += 1;
    // Stop live streams/capabilities and importer work without deleting SQLite.
    // New facet mounts remain fenced until the route has committed or the lease expires.
    this.abortMainFacet('Quiescing retained facet for legacy conflict resolution');
    return this.readLegacyConflictMetadata(identity);
  }

  releaseLegacyConflict(token: string, route?: LegacyRoute): void {
    const hold = this.ctx.storage.kv.get<{ token: string }>(META_CONFLICT_HOLD_KEY);
    if (hold?.token !== token) return;
    if (route) this.ctx.storage.kv.put(META_LEGACY_ROUTE_KEY, route);
    this.ctx.storage.kv.delete(META_CONFLICT_HOLD_KEY);
  }

  readLegacyRoute(): HexRoute | undefined { return getHexRoute(this.ctx.storage.kv); }

  /** Operator discovery only: no identity initialization, freeze, claim, or facet load. */
  async resolveLegacyConflictName(identity: SupervisorIdentity, name: string) {
    const canonical = canonicalLegacyName(name);
    const bare = legacyBareCandidate(canonical);
    const candidateIds = bare ? [canonical, bare] : [canonical];
    const candidates = await Promise.all(candidateIds.map(async (objectId) => {
      const target = this.routedIdentity(identity, objectId);
      return objectId === identity.objectId ? this.readLegacyConflictMetadata(target) :
        this.awaitLegacyControl(this.peer(identity, objectId).readLegacyConflictMetadata(target));
    }));
    const metadataHexIds = [...new Set(candidates.flatMap((candidate) => candidate.legacyHexId ? [candidate.legacyHexId.toLowerCase()] : []))];
    try {
      const resolved = await this.fetchWfpShim<{ hexId: string }>(identity.dispatchScriptName, identity.className,
        canonical, '/__migrate/resolve-id', {}, 'GET', AbortSignal.timeout(LAZY_MIGRATION_REQUEST_BUDGET_MS));
      if (!HEX_ID_RE.test(resolved.hexId)) throw new Error('WfP name resolution returned an invalid hex id');
      return { hexId: resolved.hexId.toLowerCase(), source: 'shim' as const, metadataHexIds, candidates };
    } catch (error) {
      if (metadataHexIds.length !== 1) throw error;
      return { hexId: metadataHexIds[0]!, source: 'metadata' as const, metadataHexIds, candidates };
    }
  }

  private conflictCandidates(identity: SupervisorIdentity, name: string, route: HexRoute): string[] {
    const canonical = canonicalLegacyName(name);
    if (route.claimedName && canonicalLegacyName(route.claimedName) !== canonical) throw new Error('WfP hex id has already been adopted by another name');
    const bare = legacyBareCandidate(canonical);
    return [...new Set([identity.objectId, route.objectId, name, canonical, ...(bare ? [bare] : []), ...(route.conflict?.retainedIds ?? [])])].sort();
  }

  private async collectLegacyConflict(identity: SupervisorIdentity, name: string, hold?: { token: string; expiresAt: number }) {
    if (!HEX_ID_RE.test(identity.objectId)) throw new Error('Conflict inspection requires a WfP hex identity');
    const route = getHexRoute(this.ctx.storage.kv);
    const effectiveRoute = route ?? { objectId: identity.objectId };
    const reads = await Promise.allSettled(this.conflictCandidates(identity, name, effectiveRoute).map(async (objectId) => {
      const target = this.routedIdentity(identity, objectId);
      let metadata = await (objectId === identity.objectId ? this.readLegacyConflictMetadata(target)
        : this.awaitLegacyControl(this.peer(identity, objectId).readLegacyConflictMetadata(target)));
      const eligible = !metadata.legacyHexId || metadata.legacyHexId.toLowerCase() === identity.objectId.toLowerCase();
      if (hold && eligible) metadata = await (objectId === identity.objectId
        ? this.prepareLegacyConflict(target, hold.token, hold.expiresAt, identity.objectId)
        : this.awaitLegacyControl(this.peer(identity, objectId).prepareLegacyConflict(target, hold.token, hold.expiresAt, identity.objectId)));
      return { ...metadata, eligible, ...(!eligible ? { exclusionReason: 'different_source_hex' as const } : {}) };
    }));
    const failed = reads.find((read) => read.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
    const candidates = reads.map((read) => (read as PromiseFulfilledResult<LegacyConflictCandidate & { legacyHexId?: string; alarmAt: number | null; eligible: boolean; exclusionReason?: 'different_source_hex' }>).value);
    const routeSnapshot = { exists: Boolean(route), objectId: effectiveRoute.objectId, claimedName: effectiveRoute.claimedName, served: effectiveRoute.served, revision: effectiveRoute.revision ?? 0 };
    return { route: effectiveRoute, routeExists: Boolean(route), candidates, revision: diagnosticId(JSON.stringify({ route: routeSnapshot, candidates })) };
  }

  async inspectLegacyConflict(identity: SupervisorIdentity, name: string) {
    const snapshot = await this.collectLegacyConflict(identity, name);
    const eligible = snapshot.candidates.filter((candidate) => candidate.eligible);
    return { ...snapshot, recommendation: eligible.some((candidate) => candidate.objectId === snapshot.route.objectId)
      ? selectLegacyConflictOwner({ currentOwnerId: snapshot.route.objectId, candidates: eligible }) : null };
  }

  async resolveLegacyConflict(identity: SupervisorIdentity, name: string, expectedRevision: string, winner?: string) {
    if (!expectedRevision) throw new Error('Conflict resolution requires an inspected revision');
    return this.resolveLegacyConflictInternal(identity, name, expectedRevision, winner);
  }

  private async resolveLegacyConflictInternal(identity: SupervisorIdentity, name: string, expectedRevision?: string, winner?: string) {
    if (this.conflictResolving) throw migrationPendingError();
    const initial = getHexRoute(this.ctx.storage.kv) ?? { objectId: identity.objectId };
    const ids = this.conflictCandidates(identity, name, initial);
    const token = crypto.randomUUID();
    const expiresAt = Date.now() + LAZY_MIGRATION_REQUEST_BUDGET_MS;
    this.conflictResolving = true;
    let committed: LegacyRoute | undefined;
    try {
      const snapshot = await this.collectLegacyConflict(identity, name, { token, expiresAt });
      if (expectedRevision && snapshot.revision !== expectedRevision) throw new Error('Conflict metadata changed; inspect again before applying');
      if (Date.now() >= expiresAt || JSON.stringify(getHexRoute(this.ctx.storage.kv)) !== JSON.stringify(snapshot.routeExists ? snapshot.route : undefined)) throw new Error('Conflict resolution changed or expired; retry inspection');
      const selection = selectLegacyConflictOwner({ currentOwnerId: snapshot.route.objectId,
        candidates: snapshot.candidates.filter((candidate) => candidate.eligible), requestedOwnerId: winner });
      selection.retainedIds = snapshot.candidates.filter((candidate) => candidate.objectId !== selection.winnerId).map((candidate) => candidate.objectId);
      const selected = snapshot.candidates.find((candidate) => candidate.objectId === selection.winnerId)!;
      if (!selected.migrationStatus && !selected.hasCheckpoint && !selected.tenantServed) throw new Error('Selected conflict owner has no recorded state');
      const next: HexRoute = {
        ...snapshot.route, objectId: selection.winnerId, claimedName: canonicalLegacyName(name),
        served: selected.tenantServed === true,
        revision: (snapshot.route.revision ?? 0) + 1,
        conflict: { ...selection, candidates: snapshot.candidates, resolvedAt: Date.now() },
      };
      // One atomic record changes routing and retains the losing identities/evidence.
      // No tenant tables, KV values, sequences, or alarms are copied or removed.
      this.ctx.storage.kv.put(HEX_ROUTE_KEY, next);
      committed = { objectId: next.objectId, hexId: identity.objectId };
      return { route: next, candidates: snapshot.candidates, recommendation: selection, revision: snapshot.revision, applied: true };
    } finally {
      try {
        const released = await Promise.allSettled(ids.map(async (objectId) => {
          if (objectId === identity.objectId) this.releaseLegacyConflict(token);
          else await this.awaitLegacyControl(this.peer(identity, objectId).releaseLegacyConflict(token, committed));
        }));
        if (released.some((result) => result.status === 'rejected')) {
          createRouterDiagnostic(identity, 'supervisor.conflict')?.phase('release.failed');
        }
      } finally { this.conflictResolving = false; }
    }
  }

  private peer(identity: SupervisorIdentity, objectId: string): DurableObjectStub<TenantObjectSupervisorDO> {
    const ns = this.env.TENANT_DO_SUPERVISOR;
    if (!ns) throw new Error('TENANT_DO_SUPERVISOR is required for legacy routing');
    return ns.get(ns.idFromName(`${identity.dispatchScriptName}:${identity.className}:${objectId}`));
  }

  private routedIdentity(identity: SupervisorIdentity, objectId: string): SupervisorIdentity {
    return { ...identity, objectId, supervisorKey: `${identity.dispatchScriptName}:${identity.className}:${objectId}` };
  }

  /** Runs only on the deterministic hex supervisor; the claim itself has no await. */
  async claimLegacyName(identity: SupervisorIdentity, name: string, existingNamedState: boolean, errorsAsValues = false, diagnostic?: RouterDiagnosticContext): Promise<HexRoute | BrokeredFailure> {
    const diag = createRouterDiagnostic(identity, 'supervisor.claimLegacyName', diagnostic);
    diag?.phase('claim.enter', { nameHash: diagnosticId(name), nameKind: diagnosticObjectKind(name), existingNamedState, recoveryVersion: 2 });
    try {
      if (!HEX_ID_RE.test(identity.objectId)) throw new Error('Expected a WfP hex identity');
      await this.ensureIdentity(identity);
      this.preserveExistingHexOwner(identity.objectId);
      const elected = getHexRoute(this.ctx.storage.kv);
      diag?.phase('claim.current_owner', { ownerHash: elected ? diagnosticId(elected.objectId) : undefined,
        ownerKind: elected ? diagnosticObjectKind(elected.objectId) : undefined,
        revision: elected?.revision ?? 0, recovered: Boolean(elected?.conflict) });
      if (elected?.conflict && elected.claimedName === canonicalLegacyName(name)) {
        diag?.phase('claim.elected', { destinationHash: diagnosticId(elected.objectId), reason: elected.conflict.reason });
        return elected;
      }
      let route: HexRoute;
      try {
        route = claimHexRoute(this.ctx.storage.kv, { hexId: identity.objectId, name, existingNamedState });
      } catch (error) {
        // workerd errors may originate in another realm; instanceof must not
        // decide whether the durable recovery path runs.
        const { errorCode } = rpcErrorMetadata(error);
        if (!existingNamedState || !['LEGACY_ACTIVE_STATE_CONFLICT', 'LEGACY_NAMED_STATE_CONFLICT'].includes(errorCode)) throw error;
        diag?.error('claim.conflict', error);
        route = (await this.resolveLegacyConflictInternal(identity, name)).route;
      }
      diag?.phase('claim.return', { destinationHash: diagnosticId(route.objectId), destinationKind: diagnosticObjectKind(route.objectId), served: route.served });
      return route;
    } catch (error) {
      diag?.phase('claim.error', rpcErrorMetadata(error));
      if (errorsAsValues) return toBrokeredFailure(error);
      throw error;
    }
  }

  private preserveExistingHexOwner(hexId: string): void {
    if (getHexRoute(this.ctx.storage.kv)) return;
    const state = this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY);
    if (!state && !this.ctx.storage.kv.get(MIGRATION_CHECKPOINT_KEY)) return;
    claimHexRoute(this.ctx.storage.kv, { hexId });
    // Older versions did not record admission. A completed legacy hex facet may
    // already contain newer writes, so it cannot be replaced by a named copy.
    if (state && state.status !== 'in_progress') markHexRouteServed(this.ctx.storage.kv, hexId);
  }

  async markLegacyRouteServed(objectId: string, errorsAsValues = false, diagnostic?: RouterDiagnosticContext): Promise<void | BrokeredFailure> {
    const diag = this.identityCache ? createRouterDiagnostic(this.identityCache, 'supervisor.markLegacyRouteServed', diagnostic) : undefined;
    diag?.phase('admission.mark.enter', { destinationHash: diagnosticId(objectId), destinationKind: diagnosticObjectKind(objectId) });
    try {
      if (this.conflictResolving) throw migrationPendingError();
      markHexRouteServed(this.ctx.storage.kv, objectId);
      diag?.phase('admission.mark.return');
    } catch (error) {
      diag?.error('admission.mark.error', error);
      if (errorsAsValues) return toBrokeredFailure(error);
      throw error;
    }
  }

  /** Bound only coordination work, never the tenant's own RPC or stream. */
  private async awaitLegacyControl<T>(call: Promise<T | BrokeredFailure>, diag?: RouterDiagnostic, operation = 'control'): Promise<T> {
    diag?.phase(operation + '.await.before');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Legacy routing coordination timed out')), LAZY_MIGRATION_REQUEST_BUDGET_MS);
      });
      const result = materializeRpcResult(await Promise.race([call, timeout]), diag?.phase);
      diag?.phase(operation + '.await.done', { resultKind: diagnosticResultKind(result) });
      if (isBrokeredFailure(result)) throw brokeredFailureToError(result);
      return result;
    } finally {
      clearTimeout(timer);
      diag?.phase(operation + '.dispose.before');
      disposeRpcResource(call);
      diag?.phase(operation + '.dispose.after');
    }
  }

  private storedLegacyDestination(identity?: SupervisorIdentity): string | undefined {
    if (identity && HEX_ID_RE.test(identity.objectId)) return getHexRoute(this.ctx.storage.kv)?.objectId;
    return this.ctx.storage.kv.get<LegacyRoute>(META_LEGACY_ROUTE_KEY)?.objectId;
  }

  /** Read the coordinator even when best-effort post-election cache refresh failed. */
  private async currentLegacyDestination(identity?: SupervisorIdentity): Promise<string | undefined> {
    const stored = this.storedLegacyDestination(identity);
    if (!identity || HEX_ID_RE.test(identity.objectId)) return stored;
    const route = this.ctx.storage.kv.get<LegacyRoute>(META_LEGACY_ROUTE_KEY);
    if (!route) return stored;
    const current = await this.awaitLegacyControl(this.peer(identity, route.hexId).readLegacyRoute());
    if (!current) throw new Error('Missing durable legacy route');
    if (current.objectId !== route.objectId && !current.conflict) throw new Error('Legacy routing cycle detected');
    return current.objectId;
  }

  /** One durable owner per source hex. A name adopts by forwarding, never by moving SQLite rows. */
  private resolveLegacyRoute(identity: SupervisorIdentity, diag?: RouterDiagnostic): Promise<LegacyRoute> {
    diag?.phase('routing.resolve.enter', { joined: Boolean(this.routeInFlight) });
    if (this.routeInFlight) return this.routeInFlight;
    const run = this.resolveLegacyRouteOnce(identity, diag);
    this.routeInFlight = run;
    return run.finally(() => {
      diag?.phase('routing.resolve.settled');
      if (this.routeInFlight === run) this.routeInFlight = undefined;
    });
  }

  private async resolveLegacyRouteOnce(identity: SupervisorIdentity, diag?: RouterDiagnostic): Promise<LegacyRoute> {
    if (HEX_ID_RE.test(identity.objectId)) {
      const hexId = identity.objectId.toLowerCase();
      diag?.phase('routing.hex.lookup');
      this.preserveExistingHexOwner(hexId);
      // Historical imports published hex -> name before permitting tenant work. Treat that
      // existing name as authoritative; KV is discovery only, the DO claim arbitrates races.
      if (!getHexRoute(this.ctx.storage.kv)) {
        const alias = await this.awaitLegacyControl(
          this.env.APP_KV.get(dynamicDoAliasKey(identity.dispatchScriptName, identity.className, hexId)), diag, 'routing.alias',
        );
        diag?.phase('routing.hex.alias', { found: Boolean(alias), aliasKind: alias ? diagnosticObjectKind(alias) : undefined, aliasHash: alias ? diagnosticId(alias) : undefined });
        claimHexRoute(this.ctx.storage.kv, { hexId, ...(alias ? { name: alias } : {}) });
      }
      const objectId = getHexRoute(this.ctx.storage.kv)!.objectId;
      diag?.phase('routing.hex.return', { destinationHash: diagnosticId(objectId), destinationKind: diagnosticObjectKind(objectId) });
      return { objectId, hexId };
    }
    const stored = this.ctx.storage.kv.get<LegacyRoute>(META_LEGACY_ROUTE_KEY);
    if (stored) {
      // A conflict election can change ownership after this alias was cached.
      const current = await this.awaitLegacyControl(this.peer(identity, stored.hexId).readLegacyRoute(), diag, 'routing.current');
      if (!current) throw new Error('Missing durable legacy route');
      if (current.objectId !== stored.objectId && !current.conflict) throw new Error('Legacy routing cycle detected');
      const refreshed = { objectId: current.objectId, hexId: stored.hexId };
      this.ctx.storage.kv.put(META_LEGACY_ROUTE_KEY, refreshed);
      diag?.phase('routing.name.stored', { destinationHash: diagnosticId(refreshed.objectId), destinationKind: diagnosticObjectKind(refreshed.objectId) });
      return refreshed;
    }
    const state = this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY);
    const checkpoint = this.ctx.storage.kv.get<MigrationCheckpoint>(MIGRATION_CHECKPOINT_KEY);
    const knownHexId = state?.legacyHexId ?? checkpoint?.freeze?.hexId;
    diag?.phase('routing.name.source', { source: state?.legacyHexId ? 'state' : checkpoint?.freeze?.hexId ? 'checkpoint' : 'shim_resolve_id' });
    const resolved = knownHexId ? { hexId: knownHexId } :
      await this.fetchWfpShim<{ hexId: string }>(identity.dispatchScriptName, identity.className, identity.objectId, '/__migrate/resolve-id', {}, 'GET', AbortSignal.timeout(LAZY_MIGRATION_REQUEST_BUDGET_MS), diag);
    if (!HEX_ID_RE.test(resolved.hexId)) throw new Error('WfP name resolution returned an invalid hex id');
    return this.claimNamedRoute(identity, resolved.hexId.toLowerCase(), diag);
  }

  private async claimNamedRoute(identity: SupervisorIdentity, hexId: string, diag?: RouterDiagnostic): Promise<LegacyRoute> {
    const hexIdentity = this.routedIdentity(identity, hexId);
    const state = this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY);
    // Existing named imports (including checkpoints) stay authoritative. A fresh
    // name can instead adopt the hex destination that won the durable claim.
    const existingNamedState = Boolean(state || this.ctx.storage.kv.get(MIGRATION_CHECKPOINT_KEY));
    diag?.phase('adoption.claim.before', { hexHash: diagnosticId(hexId), existingNamedState });
    const claim = await this.awaitLegacyControl<HexRoute>(this.peer(identity, hexId).claimLegacyName(hexIdentity, identity.objectId, existingNamedState, true, diag?.context), diag, 'adoption.claim');
    const route = { objectId: claim.objectId, hexId };
    diag?.phase('adoption.pointer.before', { destinationHash: diagnosticId(route.objectId), destinationKind: diagnosticObjectKind(route.objectId) });
    this.ctx.storage.kv.put(META_LEGACY_ROUTE_KEY, route);
    diag?.phase('adoption.pointer.after');
    return route;
  }

  private async legacyRoutingMarkerExists(identity: SupervisorIdentity, diag?: RouterDiagnostic): Promise<boolean> {
    const bucket = this.env.R2_BUCKET;
    const marker = await this.awaitLegacyControl(
      bucket ? retryDynamicR2Read(
        () => bucket.get(dynamicDoHexRoutingKey(identity.dispatchScriptName)),
        { operation: 'hex_routing_marker' },
      ) : Promise.resolve(null), diag, 'routing.marker',
    );
    const present = marker !== null && marker !== undefined;
    diag?.phase('routing.marker.result', { present });
    diag?.phase('routing.decision', { needed: present, reason: present ? 'marker' : 'legacy_lazy' });
    return present;
  }

  private async needsLegacyRouting(identity: SupervisorIdentity, diag?: RouterDiagnostic): Promise<boolean> {
    diag?.phase('routing.decision.before');
    if (identity.objectId.startsWith('unique:')) {
      diag?.phase('routing.decision', { needed: false, reason: 'unique' });
      return false;
    }
    if (!this.env.TENANT_DO_SUPERVISOR) {
      diag?.phase('routing.decision', { needed: false, reason: 'no_namespace' });
      return false;
    }
    if (this.storedLegacyDestination(identity)) {
      diag?.phase('routing.decision', { needed: true, reason: 'stored_route' });
      return true;
    }
    // Unmarked migrating apps retain the pre-hex lazy path, including old shims
    // without resolve-id. A marker is written before any background hex import.
    // Strongly consistent and independent of latest.json/registry redeploys. Keep this marker
    // and the resolver shim until every possible future name no longer needs legacy adoption.
    return this.legacyRoutingMarkerExists(identity, diag);
  }

  private async admitTenantWork(identity: SupervisorIdentity, diag?: RouterDiagnostic): Promise<void> {
    this.assertNoConflictHold();
    diag?.phase('admission.before');
    // Fence imports locally before the coordinator RPC can yield. A failed
    // admission can be retried, but must never open a window for an overwrite.
    if (!this.ctx.storage.kv.get(META_MIGRATION_KEY)) {
      this.ctx.storage.kv.put<SupervisorMigrationState>(META_MIGRATION_KEY, { status: 'native' });
    }
    const route = this.ctx.storage.kv.get<LegacyRoute>(META_LEGACY_ROUTE_KEY);
    if (HEX_ID_RE.test(identity.objectId) && getHexRoute(this.ctx.storage.kv)) {
      markHexRouteServed(this.ctx.storage.kv, identity.objectId);
    } else if (route) {
      await this.awaitLegacyControl<void>(this.peer(identity, route.hexId).markLegacyRouteServed(identity.objectId, true, diag?.context), diag, 'admission.mark');
    }
    this.assertNoConflictHold();
    if (this.ctx.storage.kv.get(META_TENANT_SERVED_KEY) !== true) {
      this.ctx.storage.kv.put(META_TENANT_SERVED_KEY, true);
    }
    const now = Date.now();
    this.lastTenantServedAt = now;
    if (this.lastServedPersistedAt === 0) {
      const existing = this.ctx.storage.kv.get<{ lastTenantServedAt?: number; lastTenantWriteAt?: number }>(META_TENANT_ACTIVITY_KEY);
      if (typeof existing?.lastTenantServedAt === 'number') this.lastServedPersistedAt = existing.lastTenantServedAt;
      if (typeof existing?.lastTenantWriteAt === 'number') this.lastWritePersistedAt = Math.max(this.lastWritePersistedAt, existing.lastTenantWriteAt);
    }
    if (this.lastServedPersistedAt === 0 || now - this.lastServedPersistedAt >= TenantObjectSupervisorDO.ACTIVITY_PERSIST_INTERVAL_MS) {
      const activity = this.ctx.storage.kv.get<{ lastTenantServedAt?: number; lastTenantWriteAt?: number }>(META_TENANT_ACTIVITY_KEY) ?? {};
      this.ctx.storage.kv.put(META_TENANT_ACTIVITY_KEY, {
        ...activity,
        lastTenantServedAt: now,
        ...(this.lastTenantWriteAt ? { lastTenantWriteAt: Math.max(activity.lastTenantWriteAt ?? 0, this.lastTenantWriteAt) } : {}),
      });
      this.lastServedPersistedAt = now;
    }
    diag?.phase('admission.after');
  }

  private liveMigrationInFlight = false;
  private liveActivationFlight?: Promise<void>;

  /** Complete alarm restoration before any customer method can schedule a new one. */
  private async activateLiveObject(): Promise<void> {
    if (!this.liveActivationFlight) {
      this.liveActivationFlight = this.ctx.blockConcurrencyWhile(async () => {
        const activation = this.ctx.storage.kv.get<{ alarmMs: number | null; legacyHexId?: string }>(LIVE_ACTIVATION_KEY);
        if (!activation) return;
        const previous = this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY);
        const checkpoint = this.ctx.storage.kv.get<LiveImportCheckpoint>('__chiridion_live_migration_checkpoint');
        const legacyHexId = activation.legacyHexId ?? previous?.legacyHexId ?? checkpoint?.source.hexId;
        await this.setMigrationState({ ...previous, status: 'migrated',
          migratedAt: previous?.migratedAt ?? new Date().toISOString(),
          ...(legacyHexId ? { legacyHexId } : {}),
        });
        if (activation.alarmMs === null) await this.ctx.storage.deleteAlarm();
        else await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, activation.alarmMs));
        this.ctx.storage.kv.delete(LIVE_ACTIVATION_KEY);
      });
    }
    try { await this.liveActivationFlight; }
    finally { this.liveActivationFlight = undefined; }
  }

  private async ensureIdentity(incoming?: SupervisorIdentity): Promise<SupervisorIdentity | null> {
    if (!this.identityCache) {
      const stored = await this.ctx.storage.get<SupervisorIdentity>(META_IDENTITY_KEY);
      if (stored) this.identityCache ??= stored;
    }
    if (incoming) {
      if (
        !this.identityCache ||
        this.identityCache.supervisorKey !== incoming.supervisorKey ||
        (incoming.bundleR2Key && this.identityCache.bundleR2Key !== incoming.bundleR2Key) ||
        (incoming.runtimeMode && this.identityCache.runtimeMode !== incoming.runtimeMode) ||
        (incoming.quotaTier && this.identityCache.quotaTier !== incoming.quotaTier)
      ) {
        const updated = this.identityCache
          ? { ...this.identityCache, ...incoming }
          : { ...incoming };
        this.identityCache = updated;
        await this.ctx.storage.put(META_IDENTITY_KEY, updated);
        return updated;
      }
    }
    return this.identityCache;
  }

  private async loadQuotaState(): Promise<PersistedShardQuotaState> {
    if (!this.quotaCache) {
      const stored = await this.ctx.storage.get<PersistedShardQuotaState>(META_QUOTA_KEY);
      this.quotaCache = rolloverShardQuotaState(stored);
    } else {
      this.quotaCache = rolloverShardQuotaState(this.quotaCache);
    }
    return this.quotaCache;
  }

  private async saveQuotaState(state: PersistedShardQuotaState): Promise<void> {
    const now = Date.now();
    state.lastUpdatedAt = now;
    this.quotaCache = state;
    this.lastQuotaPersistAt = now;
    this.unsavedQuotaRowsRead = 0;
    this.unsavedQuotaRowsWritten = 0;
    await this.ctx.storage.put(META_QUOTA_KEY, state);
  }

  private appQuotaState(): AppQuotaLocal {
    const day = currentUtcDayBucket();
    if (!this.appQuotaLocal || this.appQuotaLocal.day !== day) {
      // Prior-day buffered quota counters cannot consume today's allowance.
      // Usage telemetry was emitted separately when each facet was flushed.
      this.appQuotaLocal = { day, unflushedRead: 0, unflushedWritten: 0, lastFlushAt: 0, expiresAt: 0, failOpenCount: 0 };
    }
    return this.appQuotaLocal;
  }

  /** Report the unflushed delta to the per-app counter and cache the verdict. */
  private flushAppQuota(identity: SupervisorIdentity, orgId: string, tier: AppQuotaTier): Promise<void> {
    const local = this.appQuotaState();
    const ns = this.env.APP_QUOTA;
    if (!ns) return Promise.resolve();
    if (local.inFlight) return local.inFlight;
    const policyKey = quotaPolicyKey(tier, this.env, identity.dispatchScriptName);
    const reportedAt = Date.now();
    const rowsRead = local.unflushedRead;
    const rowsWritten = local.unflushedWritten;
    local.unflushedRead = 0;
    local.unflushedWritten = 0;
    const run = (async () => {
      try {
        const stub = ns.get(ns.idFromName(identity.dispatchScriptName));
        const verdict = await stub.report({ tier, rowsRead, rowsWritten, now: reportedAt, dispatchScriptName: identity.dispatchScriptName });
        const now = Date.now();
        local.verdict = verdict;
        local.policyKey = policyKey;
        if (verdict.alertNew) this.appUsageHigh(identity, orgId, tier, verdict);
        local.lastFlushAt = now;
        local.expiresAt = now + APP_QUOTA_VERDICT_TTL_MS;
        this.observeAppLimit(identity, orgId, tier, verdict);
      } catch (error) {
        // Fail open: the per-shard quota still applies. Keep the delta for the next flush.
        local.unflushedRead += rowsRead;
        local.unflushedWritten += rowsWritten;
        local.failOpenCount += 1;
        local.verdict = undefined;
        local.policyKey = policyKey;
        local.expiresAt = Date.now() + APP_QUOTA_FAIL_OPEN_TTL_MS;
        local.lastFlushAt = Date.now();
        console.warn('[app-quota] counter unreachable, failing open', {
          dispatchScriptName: identity.dispatchScriptName,
          failOpenCount: local.failOpenCount,
          error: error instanceof Error ? error.message : String(error),
        });
        emitAppUsageMetric(this.env.APP_USAGE_AE, {
          dispatchScriptName: identity.dispatchScriptName,
          orgId,
          className: identity.className,
          eventKind: 'app_quota_fail_open',
          quotaTier: tier,
          scope: 'app',
        });
      } finally {
        local.inFlight = undefined;
      }
    })();
    local.inFlight = run;
    return run;
  }

  private claimQuotaObservation(reason: string, scope: 'shard' | 'app' = 'shard'): boolean {
    const day = currentUtcDayBucket();
    if (this.quotaObservations?.day !== day) this.quotaObservations = { day, reasons: new Set() };
    const key = `${scope}:${canonicalQuotaLimit(reason)}`;
    if (this.quotaObservations.reasons.has(key)) return false;
    this.quotaObservations.reasons.add(key);
    return true;
  }

  private observeQuotaTrip(input: TierQuotaTripInput): void {
    if (!this.claimQuotaObservation(input.reason, input.scope)) return;
    this.ctx.waitUntil(reportTierQuotaTrip(this.env, input));
  }

  private observeAppLimit(identity: SupervisorIdentity, orgId: string, tier: AppQuotaTier, verdict: AppQuotaVerdict): void {
    const trips = verdict.trips ?? (verdict.reason ? [{ reason: verdict.reason, limit: verdict.limit, observed: verdict.observed }] : []);
    for (const trip of trips) {
      if (!quotaLimitEnforced(trip.reason, this.env)) this.observeQuotaTrip({
        dispatchScriptName: identity.dispatchScriptName, orgId, className: identity.className,
        quotaTier: tier, scope: 'app', ...trip,
      });
    }
  }

  /** Only an active enforcement gate may wait for a fresh aggregate verdict. */
  private async enforceAppLimit(identity: SupervisorIdentity, orgId: string, tier: AppQuotaTier): Promise<AppQuotaVerdict | null> {
    if (!this.env.APP_QUOTA || !observedQuotaLimitsForTier(tier, this.env, identity.dispatchScriptName)) return null;
    const local = this.appQuotaState();
    const day = currentUtcDayBucket();
    const policyKey = quotaPolicyKey(tier, this.env, identity.dispatchScriptName);
    const fresh = () => local.policyKey === policyKey && local.expiresAt > Date.now() && (local.verdict === undefined || local.verdict.day === day);
    if (!fresh()) {
      if (!APP_QUOTA_ENFORCEMENT && !quotaLimitEnforced('daily_rows_written', this.env) && !quotaLimitEnforced('daily_rows_read', this.env)) {
        this.ctx.waitUntil(this.flushAppQuota(identity, orgId, tier));
        return null;
      }
      await this.flushAppQuota(identity, orgId, tier);
      if (local.policyKey !== policyKey && local.verdict) await this.flushAppQuota(identity, orgId, tier);
    }
    const verdict = local.verdict;
    if (!verdict?.over || verdict.day !== day) return null;
    if (APP_QUOTA_ENFORCEMENT && verdict.runaway) {
      if (local.runawayLogDay !== day) {
        local.runawayLogDay = day;
        console.warn('[app-quota] over runaway daily cap, blocking', {
          dispatchScriptName: identity.dispatchScriptName, tier, ...verdict.runaway, day,
        });
      }
      emitAppUsageMetric(this.env.APP_USAGE_AE, {
        dispatchScriptName: identity.dispatchScriptName, orgId, className: identity.className,
        quotaTier: tier, scope: 'app', eventKind: 'quota_trip', quotaMode: 'enforced', reason: 'runaway',
        quotaObserved: verdict.runaway.observed, quotaLimit: verdict.runaway.limit,
      });
      return { ...verdict, ...verdict.runaway };
    }
    const trips = verdict.trips ?? (verdict.reason ? [{ reason: verdict.reason, limit: verdict.limit, observed: verdict.observed }] : []);
    for (const trip of trips) {
      if (quotaLimitEnforced(trip.reason, this.env)) await reportTierQuotaTrip(this.env, {
        dispatchScriptName: identity.dispatchScriptName, orgId, className: identity.className,
        quotaTier: tier, scope: 'app', ...trip,
      });
    }
    const enforced = trips.find((trip) => quotaLimitEnforced(trip.reason, this.env));
    return enforced ? { ...verdict, ...enforced } : null;
  }

  private async checkShardLimits(identity: SupervisorIdentity, orgId: string, tier: AppQuotaTier, daily: PersistedShardQuotaState) {
    for (const trip of shardQuotaTrips({ tier, daily }, this.env, identity.dispatchScriptName)) {
      const input: TierQuotaTripInput = {
        dispatchScriptName: identity.dispatchScriptName, orgId, className: identity.className,
        quotaTier: tier, ...trip,
      };
      if (quotaLimitEnforced(trip.reason, this.env)) await reportTierQuotaTrip(this.env, input);
      else this.observeQuotaTrip(input);
    }
    return checkShardQuota({ tier, daily }, this.env, identity.dispatchScriptName);
  }

  /** Once per app per UTC day (deduped in AppQuotaDO): ops alert, never a block, for every tier. */
  private appUsageHigh(identity: SupervisorIdentity, orgId: string, tier: AppQuotaTier, verdict: AppQuotaVerdict): void {
    console.warn('[app-quota] app_usage_high', {
      event: 'app_usage_high',
      dispatchScriptName: identity.dispatchScriptName,
      orgId,
      tier,
      costUsd: verdict.costUsd,
      thresholdUsd: APP_USAGE_ALERT_USD_PER_DAY,
      day: verdict.day,
    });
    emitAppUsageMetric(this.env.APP_USAGE_AE, {
      dispatchScriptName: identity.dispatchScriptName,
      orgId,
      className: identity.className,
      eventKind: 'quota_alert',
      quotaTier: tier,
      scope: 'app',
    });
  }

  private noteAppQuotaUsage(identity: SupervisorIdentity, orgId: string, tier: AppQuotaTier, rowsRead: number, rowsWritten: number): void {
    if (!this.env.APP_QUOTA) return;
    const local = this.appQuotaState();
    local.unflushedRead += rowsRead;
    local.unflushedWritten += rowsWritten;
    const due =
      local.unflushedRead >= APP_QUOTA_FLUSH_ROWS_READ ||
      local.unflushedWritten >= APP_QUOTA_FLUSH_ROWS_WRITTEN ||
      (local.unflushedRead + local.unflushedWritten > 0 && Date.now() - local.lastFlushAt >= APP_QUOTA_VERDICT_TTL_MS);
    if (due) {
      this.ctx.waitUntil(this.flushAppQuota(identity, orgId, tier));
    }
  }

  private async resolveAppAndBundle<T>(
    identity: SupervisorIdentity,
    run: (app: ResolvedApp) => Promise<T>,
    onMissing: () => T,
  ): Promise<T> {
    let accessInfo = await getWorkerAccessInfo(this.env.APP_KV, identity.dispatchScriptName);
    const live = this.ctx.storage.kv.get<{ migrationId: string }>(LIVE_IDENTITY_KEY) ?? accessInfo?.live_migration;
    if (live && accessInfo?.runtime_mode === 'dynamic' && accessInfo.live_routing && this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY)?.status === 'migrated') {
      await this.activateLiveObject();
      this.ctx.storage.kv.delete(LIVE_IDENTITY_KEY);
    } else if (live) {
      if (!this.env.R2_BUCKET) throw new Error('Live ownership authority unavailable');
      const authority = await resolveLiveOwnership(this.env.R2_BUCKET, identity.dispatchScriptName, identity, live.migrationId);
      // Before app promotion the per-object record pins the copied bundle. Once
      // the app is dynamic, ordinary deployments still select its current code.
      accessInfo = accessInfo?.runtime_mode === 'dynamic' && accessInfo.live_routing
        ? { ...authority.pointer, ...accessInfo, live_migration: authority.pointer.live_migration }
        : authority.pointer;
      if (authority.ownership !== 'dynamic') return onMissing();
      await this.activateLiveObject();
    }
    // KV is the deploy's source of truth for which bundle an app runs. The identity's key
    // is what the calling isolate was booted from (or what a request last reported) and
    // is only a fallback for records without one (cutover pointers, local runs): a DO
    // that is woken by alarms alone never sees another request header, so pinning its
    // stored key here would keep it on the pre-redeploy bundle indefinitely.
    const effectiveBundleKey = accessInfo?.bundle_r2_key || identity.bundleR2Key;
    if (!effectiveBundleKey) return onMissing();
    const runWithMeta = async (bundleMeta: BundleMeta) => {
      try {
        return await run(this.resolveAccess(identity, accessInfo, bundleMeta));
      } catch (error) {
        if (error instanceof WorkerBundleNotFoundError) return onMissing();
        throw error;
      }
    };
    if (this.activeBundleMeta?.bundleR2Key === effectiveBundleKey) {
      return runWithMeta(this.activeBundleMeta);
    }

    // Share the first read across metadata resolution and the loader's startup callback.
    // The flight is only held by requests that encountered a metadata miss.
    const reads = this.bundleReads ??= new Map<string, BundleRead>();
    let read = reads.get(effectiveBundleKey);
    if (!read) {
      const pending: BundleRead = { record: null, callers: 0, ready: Promise.resolve(null) };
      pending.ready = this.readBundleRecord(effectiveBundleKey).then((record) => {
        pending.record = record;
        if (!record) return null;
        const { dispatchScriptName, scriptName, orgId, orgSlug, workspaceId, bundleSha, createdAt, bindings } = record;
        const meta = {
          bundleR2Key: effectiveBundleKey,
          dispatchScriptName, scriptName, orgId, orgSlug, workspaceId, bundleSha, createdAt, bindings,
        };
        if (this.bundleReads === reads) this.activeBundleMeta = meta;
        return meta;
      });
      reads.set(effectiveBundleKey, pending);
      read = pending;
    }
    read.callers += 1;
    try {
      const meta = await read.ready;
      return meta ? await runWithMeta(meta) : onMissing();
    } finally {
      read.callers -= 1;
      if (read.callers === 0) reads.delete(effectiveBundleKey);
    }
  }

  private resolveAccess(
    identity: SupervisorIdentity,
    accessInfo: WorkerAccessInfo | null,
    bundleMeta: BundleMeta,
  ): ResolvedApp {
    const { bundleR2Key, orgId, orgSlug, bundleSha } = bundleMeta;
    const runtimeMode = identity.runtimeMode === 'dynamic_migrating' || accessInfo?.runtime_mode === 'dynamic_migrating'
      ? 'dynamic_migrating'
      : 'dynamic';
    const effectiveAccess: WorkerAccessInfo = accessInfo
      ? {
          ...accessInfo,
          runtime_mode: runtimeMode,
          bundle_r2_key: bundleR2Key,
          quota_tier: resolveAppQuotaTier(accessInfo.quota_tier, this.env, identity.dispatchScriptName, accessInfo.org_slug ?? orgSlug),
          ...(identity.envVersion !== undefined ? { env_version: identity.envVersion } : {}),
        }
      : {
          is_public: false,
          org_id: orgId,
          org_slug: orgSlug,
          runtime_mode: runtimeMode,
          bundle_r2_key: bundleR2Key,
          bundle_sha: bundleSha,
          quota_tier: resolveAppQuotaTier(identity.quotaTier, this.env, identity.dispatchScriptName, orgSlug),
          env_version: identity.envVersion ?? 0,
        };
    return {
      accessInfo: effectiveAccess,
      registryRuntimeMode: accessInfo?.runtime_mode,
      bundleMeta,
      quotaTier: resolveAppQuotaTier(effectiveAccess.quota_tier, this.env, identity.dispatchScriptName, effectiveAccess.org_slug),
    };
  }

  private readBundleRecord(bundleR2Key: string): Promise<DynamicWorkerBundleRecord | null> {
    // A rotation can replace a facet while its startup callback is still reading R2.
    const loads = this.bundleLoads ??= new Map<string, Promise<DynamicWorkerBundleRecord | null>>();
    const pending = loads.get(bundleR2Key);
    if (pending) return pending;
    const load = loadDynamicBundleRecord(this.env, bundleR2Key).finally(() => loads.delete(bundleR2Key));
    loads.set(bundleR2Key, load);
    return load;
  }

  private async loadBundleForFacet(bundleR2Key: string): Promise<DynamicWorkerBundleRecord> {
    const read = this.bundleReads?.get(bundleR2Key);
    const preloaded = read?.record;
    if (read) read.record = null;
    const record = preloaded ?? await this.readBundleRecord(bundleR2Key);
    if (!record) throw new WorkerBundleNotFoundError(`Worker bundle not found: ${bundleR2Key}`);
    return record;
  }

  private abortMainFacet(reason: string | Error): void {
    this.activeFacetConfig = null;
    try {
      this.ctx.facets.abort('main', typeof reason === 'string' ? new Error(reason) : reason);
    } catch {
      // Facet may not be active.
    }
  }

  private async withMainFacet<T>(
    identity: SupervisorIdentity,
    accessInfo: WorkerAccessInfo,
    bundleMeta: BundleMeta,
    quotaTier: AppQuotaTier,
    quotaState: PersistedShardQuotaState,
    run: (facet: MeteredFacetStub) => Promise<T>,
  ): Promise<T> {
    this.assertNoConflictHold();
    const loader = this.env.USER_APP_LOADER;
    if (!loader) {
      throw new Error('USER_APP_LOADER binding is not configured on dispatcher');
    }

    const [{ vars, envHash }, enableLogsTail] = await Promise.all([
      loadDynamicEnvOverlay(this.env, bundleMeta, accessInfo.env_version),
      isDynamicLogsTailEnabled(this.env, bundleMeta),
    ]);

    this.assertNoConflictHold();
    const localRoute = HEX_ID_RE.test(identity.objectId)
      ? getHexRoute(this.ctx.storage.kv)
      : this.ctx.storage.kv.get<LegacyRoute>(META_LEGACY_ROUTE_KEY);
    if (localRoute) {
      const current = HEX_ID_RE.test(identity.objectId) ? localRoute :
        await this.awaitLegacyControl(this.peer(identity, (localRoute as LegacyRoute).hexId).readLegacyRoute());
      if (!current || current.objectId !== identity.objectId) throw migrationPendingError();
    }
    this.assertNoConflictHold();

    const wrapperRevision = wrapperDiagnosticRevision(identity.dispatchScriptName);
    const cpuMs = dynamicWorkerCpuMs(this.env, identity.dispatchScriptName);
    const cpuSuffix = cpuMs === undefined ? '' : `:cpu${cpuMs}`;
    if (wrapperRevision && this.ctx.storage.kv.get('__chiridion_meta:wrapper_revision') !== wrapperRevision) {
      this.abortMainFacet('Refreshing incident diagnostic wrapper');
      this.ctx.storage.kv.put('__chiridion_meta:wrapper_revision', wrapperRevision);
    }
    const liveRevision = accessInfo.live_routing || accessInfo.live_migration
      ? `:${accessInfo.live_routing ? 'live' : ''}:${accessInfo.live_migration?.migrationId ?? ''}`
      : '';
    const nextFacetBundleKey = `${bundleMeta.bundleR2Key}:${bundleMeta.bundleSha}:${envHash}:${quotaPolicyKey(quotaTier, this.env, identity.dispatchScriptName, accessInfo.org_slug)}:${accessInfo.runtime_mode}:${enableLogsTail ? '1' : '0'}${cpuSuffix}${wrapperRevision}${liveRevision}`;
    if (this.activeFacetConfig && this.activeFacetConfig.key !== nextFacetBundleKey) {
      this.abortMainFacet('Bundle, env or runtime policy updated');
    }
    const facetConfig = this.activeFacetConfig ??= { key: nextFacetBundleKey };

    // The runtime invokes the callback once per mount and a fresh stub can reattach
    // after the child disconnects. Warm requests never enter the callback.
    const { bundleR2Key } = bundleMeta;
    const handoff: { record: DynamicWorkerBundleRecord | null } = { record: null };
    const facet = this.ctx.facets.get('main', async () => {
      try {
        // Read before asking Worker Loader so a transient storage failure cannot
        // poison the loader's cache for this version.
        const record = await this.loadBundleForFacet(bundleR2Key);
        if (this.activeFacetConfig !== facetConfig) throw new Error('Facet configuration changed during startup');
        handoff.record = record;
        const worker = loadDynamicUserWorker({
          loader,
          bundleIdentity: bundleMeta,
          loadRecord: async () => {
            const preloaded = handoff.record;
            handoff.record = null;
            return preloaded ?? this.loadBundleForFacet(bundleR2Key);
          },
          exports: ((this.ctx as unknown as { exports?: DynamicRuntimeExports }).exports ?? {}) as DynamicRuntimeExports,
          managedOverlay: vars,
          envHash,
          quotaTier,
          cpuMs,
          runtimeMode: accessInfo.runtime_mode,
          quotaLimits: quotaLimitsForTier(quotaTier, this.env, identity.dispatchScriptName, accessInfo.org_slug),
          observedQuotaLimits: observedQuotaLimitsForTier(quotaTier, this.env, identity.dispatchScriptName, accessInfo.org_slug),
          dailyQuotaDay: quotaState.dayBucket,
          liveMigration: accessInfo.live_migration,
          liveRouting: accessInfo.live_routing,
          supervisorKey: identity.supervisorKey,
          dailyRowsRead: quotaState.rowsRead,
          dailyRowsWritten: quotaState.rowsWritten,
          preferBroker: Boolean(this.env.MAIN_APP_BROKER),
          enableLogsTail,
        });
        return { class: worker.getDurableObjectClass(identity.className) };
      } catch (error) {
        if (error instanceof WorkerBundleNotFoundError) {
          facetConfig.missingBundle = error;
          if (this.activeBundleMeta === bundleMeta) this.activeBundleMeta = null;
        }
        if (this.activeFacetConfig === facetConfig) this.abortMainFacet(error instanceof Error ? error : String(error));
        throw error;
      }
    }) as unknown as MeteredFacetStub;

    try {
      return await run(facet);
    } catch (error) {
      // Facet RPC can serialize the error as a plain Error.
      throw facetConfig.missingBundle ?? error;
    } finally {
      // Worker Loader can reuse an existing isolate without calling loadRecord.
      handoff.record = null;
    }
  }

  private async flushFacetMetrics(
    facet: MeteredFacetStub,
    identity: SupervisorIdentity,
    orgId: string,
    quotaTier: AppQuotaTier,
    eventKind: 'do_fetch' | 'do_rpc' | 'do_alarm' | 'do_ws',
    startedAt: number,
  ): Promise<void> {
    const durationMs = Date.now() - startedAt;
    try {
      const metrics = await facet.__chiridionFlushMetrics();
      const state = await this.loadQuotaState();
      state.rowsRead += metrics.rowsRead;
      state.rowsWritten += metrics.rowsWritten;
      if (metrics.rowsWritten > 0) {
        const now = Date.now();
        this.lastTenantWriteAt = now;
        if (this.lastWritePersistedAt === 0) {
          const existing = this.ctx.storage.kv.get<{ lastTenantServedAt?: number; lastTenantWriteAt?: number }>(META_TENANT_ACTIVITY_KEY);
          if (typeof existing?.lastTenantWriteAt === 'number') this.lastWritePersistedAt = existing.lastTenantWriteAt;
          if (typeof existing?.lastTenantServedAt === 'number') this.lastServedPersistedAt = Math.max(this.lastServedPersistedAt, existing.lastTenantServedAt);
        }
        if (this.lastWritePersistedAt === 0 || now - this.lastWritePersistedAt >= TenantObjectSupervisorDO.ACTIVITY_PERSIST_INTERVAL_MS) {
          const activity = this.ctx.storage.kv.get<{ lastTenantServedAt?: number; lastTenantWriteAt?: number }>(META_TENANT_ACTIVITY_KEY) ?? {};
          this.ctx.storage.kv.put(META_TENANT_ACTIVITY_KEY, {
            ...activity,
            lastTenantWriteAt: now,
            ...(this.lastTenantServedAt ? { lastTenantServedAt: Math.max(activity.lastTenantServedAt ?? 0, this.lastTenantServedAt) } : {}),
          });
          this.lastWritePersistedAt = now;
        }
      }
      this.noteAppQuotaUsage(identity, orgId, quotaTier, metrics.rowsRead, metrics.rowsWritten);
      if (metrics.trips > 0) {
        state.trips += metrics.trips;
        state.lastTripReason = metrics.lastTripReason;
      }
      if (metrics.rowsRead > 0 || metrics.rowsWritten > 0 || metrics.trips > 0) {
        this.unsavedQuotaRowsRead += metrics.rowsRead;
        this.unsavedQuotaRowsWritten += metrics.rowsWritten;
        const shouldPersist =
          metrics.trips > 0 ||
          Date.now() - this.lastQuotaPersistAt >= 30_000 ||
          this.unsavedQuotaRowsRead >= 5_000 ||
          this.unsavedQuotaRowsWritten >= 500;
        if (shouldPersist) {
          await this.saveQuotaState(state);
        }
      }
      emitAppUsageMetric(this.env.APP_USAGE_AE, {
        dispatchScriptName: identity.dispatchScriptName,
        orgId,
        className: identity.className,
        eventKind,
        quotaTier,
        rowsRead: metrics.rowsRead,
        rowsWritten: metrics.rowsWritten,
        durationMs,
        dbSizeBytes: metrics.dbSizeBytes,
        quotaTripped: metrics.trips > 0,
      });
    } catch {
      // Metric flushing is best-effort if the facet was evicted or became unavailable.
    }
  }

  /** A rolled-back target may still receive stale routes/alarms while copying.
   * Consult the durable object decision before ever mounting its customer facet. */
  private async liveSourceOwns(identity: SupervisorIdentity): Promise<boolean> {
    const live = this.ctx.storage.kv.get<{ migrationId: string }>(LIVE_IDENTITY_KEY);
    if (!live) return false;
    if (!this.env.R2_BUCKET) return true;
    try {
      return (await resolveLiveOwnership(this.env.R2_BUCKET, identity.dispatchScriptName, identity, live.migrationId)).ownership !== 'dynamic';
    } catch { return true; } // WfP's own marker still prevents reopening a committed writer.
  }
  private async forwardLiveSource(identity: SupervisorIdentity, action: 'object-fetch' | 'object-rpc', body: Record<string, unknown>): Promise<Response> {
    if (!this.env.DISPATCHER) throw new Error('Live WfP forwarding is unavailable');
    const url = new URL('/__chiridion_live/' + action, 'https://wfp-live.internal');
    for (const [key, value] of Object.entries({ dispatchScriptName: identity.dispatchScriptName, className: identity.className, objectId: identity.objectId })) url.searchParams.set(key, value);
    const text = JSON.stringify(body), timestamp = Date.now();
    const secret = await deriveLiveSourceSecret(this.migrationHmacSecret(), identity.dispatchScriptName);
    const signature = await signMigrationRequest(secret, url.pathname + url.search + ':' + await sha256HexString(text), timestamp);
    return this.env.DISPATCHER.get(identity.dispatchScriptName).fetch(new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', [MIGRATION_TS_HEADER]: String(timestamp), [MIGRATION_SIG_HEADER]: signature }, body: text }));
  }

  async fetch(request: Request): Promise<Response> {
    const startedAt = Date.now();
    const dispatchScriptName = request.headers.get('x-chiridion-app-id')?.trim();
    const className = request.headers.get('x-chiridion-do-class')?.trim();
    const objectId = request.headers.get('x-chiridion-do-id')?.trim();
    const bundleR2Key = request.headers.get('x-chiridion-bundle-key')?.trim() || undefined;
    const runtimeModeHeader = request.headers.get('x-chiridion-runtime-mode')?.trim();
    const quotaTierHeader = request.headers.get('x-chiridion-quota-tier')?.trim() as AppQuotaTier | undefined;
    const supervisorKey =
      request.headers.get('x-chiridion-supervisor-key')?.trim() ||
      (dispatchScriptName && className && objectId
        ? `${dispatchScriptName}:${className}:${objectId}`
        : undefined);

    const identity = await this.ensureIdentity(
      dispatchScriptName && className && objectId && supervisorKey
        ? {
            supervisorKey,
            dispatchScriptName,
            className,
            objectId,
            ...(bundleR2Key ? { bundleR2Key } : {}),
            ...(isDynamicRuntimeMode(runtimeModeHeader) ? { runtimeMode: runtimeModeHeader } : {}),
            ...(quotaTierHeader ? { quotaTier: quotaTierHeader } : {}),
          }
        : undefined,
    );
    if (!identity) {
      return new Response('Missing Durable Object supervisor identity', { status: 400 });
    }

    if (await this.liveSourceOwns(identity)) {
      const hop = Number(request.headers.get('x-chiridion-live-forward') || 0);
      if (!Number.isInteger(hop) || hop >= 4) throw new Error('Live forwarding hop limit exceeded');
      return this.forwardLiveSource(identity, 'object-fetch', { request: await encodeLiveRequest(request), hop: hop + 1 });
    }

    return this.resolveAppAndBundle(identity, async ({ accessInfo, registryRuntimeMode, bundleMeta, quotaTier }) => {
      if (isUsageGuardBlocked(accessInfo)) return suspendedByUsageGuardResponse();
      if (registryRuntimeMode === 'wfp' && !(await this.cutoverPointerIsDynamic(identity))) return migrationPendingResponse();
      let route: LegacyRoute | undefined;
      try {
        if (await this.needsLegacyRouting(identity)) route = await this.resolveLegacyRoute(identity);
      } catch (error) {
        console.error('[supervisor] legacy routing failed', { supervisorKey: identity.supervisorKey, error: String(error) });
        return migrationPendingResponse();
      }
      if (route && route.objectId !== identity.objectId) {
        if (request.headers.has('x-chiridion-legacy-forwarded')) return migrationPendingResponse();
        const target = this.routedIdentity(identity, route.objectId);
        const headers = new Headers(request.headers);
        headers.set('x-chiridion-do-id', target.objectId);
        headers.set('x-chiridion-supervisor-key', target.supervisorKey);
        headers.set('x-chiridion-legacy-forwarded', '1');
        const response = await this.peer(identity, target.objectId).fetch(new Request(request, { headers }));
        return response.body && response.status !== 101 && !response.webSocket
          ? new Response(forwardRpcStream(this.ctx, response.body), response) : response;
      }
      if (!(await this.ensureLazyMigrated(identity, accessInfo, quotaTier, registryRuntimeMode))) {
        return migrationPendingResponse();
      }

      const quotaState = await this.loadQuotaState();
      const preCheck = await this.checkShardLimits(identity, accessInfo.org_id, quotaTier, quotaState);
      if (!preCheck.allowed) {
        return quotaExceededResponse(quotaTier, preCheck.reason);
      }

      const appTrip = await this.enforceAppLimit(identity, accessInfo.org_id, quotaTier);
      if (appTrip) {
        return quotaExceededResponse(quotaTier, appTrip.reason);
      }

      const isWebSocket = request.headers.get('upgrade')?.toLowerCase() === 'websocket';

      // Strip internal routing headers before handing request to user code.
      const cleanHeaders = new Headers(request.headers);
      cleanHeaders.delete('x-chiridion-app-id');
      cleanHeaders.delete('x-chiridion-do-class');
      cleanHeaders.delete('x-chiridion-do-id');
      cleanHeaders.delete('x-chiridion-supervisor-key');
      cleanHeaders.delete('x-chiridion-bundle-key');
      cleanHeaders.delete('x-chiridion-runtime-mode');
      cleanHeaders.delete('x-chiridion-quota-tier');

      const forwardedInit: RequestInit = {
        method: request.method,
        headers: cleanHeaders,
      };
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        forwardedInit.body = request.body;
      }

      await this.admitTenantWork(identity);
      return this.withMainFacet(identity, accessInfo, bundleMeta, quotaTier, quotaState, async (facet) => {
        try {
          const response = await facet.fetch(new Request(request.url, forwardedInit));
          // Do NOT await flush if WebSocket upgrade (101) — use waitUntil so upgrade returns immediately.
          const flushPromise = this.flushFacetMetrics(
            facet,
            identity,
            accessInfo.org_id,
            quotaTier,
            isWebSocket ? 'do_ws' : 'do_fetch',
            startedAt,
          );
          if (isWebSocket) {
            this.ctx.waitUntil(flushPromise);
          } else {
            await flushPromise;
          }
          return response;
        } catch (error) {
          console.error('[supervisor] fetch failed', {
            supervisorKey: identity.supervisorKey,
            url: request.url,
            error: error instanceof Error ? error.message : String(error),
          });
          await this.flushFacetMetrics(
            facet,
            identity,
            accessInfo.org_id,
            quotaTier,
            isWebSocket ? 'do_ws' : 'do_fetch',
            startedAt,
          );
          if (isQuotaExceededError(error)) {
            return new Response(error.message, { status: 429, headers: {
              'Content-Type': 'text/plain; charset=utf-8',
              'X-CamelAI-Quota-Exceeded': 'runtime_trip',
            } });
          }
          throw error;
        }
      });
    }, () => new Response('Worker bundle not found', { status: 404 }));
  }

  async rpcCall(
    identityInput: SupervisorIdentity,
    method: string,
    args: unknown[],
    options?: BrokerInvokeOptions & { forwarded?: boolean; diagnostic?: RouterDiagnosticContext },
  ): Promise<unknown> {
    const diag = createRouterDiagnostic(identityInput, 'supervisor.rpcCall', options?.diagnostic);
    diag?.phase('rpc.enter', { forwarded: options?.forwarded === true, errorsAsValues: options?.errorsAsValues === true, methodHash: diagnosticId(method) });
    try {
      const value = await this.runRpcCall(identityInput, method, args, options?.forwarded === true, diag);
      diag?.phase('rpc.return', { enveloped: options?.errorsAsValues === true, resultKind: diagnosticResultKind(value) });
      return options?.errorsAsValues ? { ok: true, value } : value;
    } catch (error) {
      diag?.error('rpc.error', error);
      if (options?.errorsAsValues) return { ok: false, error: toBrokeredFailure(error) };
      throw error;
    }
  }

  private async runRpcCall(
    identityInput: SupervisorIdentity,
    method: string,
    args: unknown[],
    forwarded: boolean,
    diag?: RouterDiagnostic,
  ): Promise<unknown> {
    const startedAt = Date.now();
    diag?.phase('identity.before');
    const identity = await this.ensureIdentity(identityInput);
    diag?.phase('identity.after');
    if (!identity) throw new Error('Missing Durable Object supervisor identity');

    diag?.phase('bundle.before');
    if (await this.liveSourceOwns(identity)) {
      const response = await this.forwardLiveSource(identity, 'object-rpc', { method, args: encodeLiveValue(args), hop: 1 });
      return decodeLiveRpcResponse(response);
    }

    return this.resolveAppAndBundle(identity, async ({ accessInfo, registryRuntimeMode, bundleMeta, quotaTier }) => {
      diag?.phase('bundle.ready', { runtimeMode: accessInfo.runtime_mode, registryRuntimeMode });
      if (isUsageGuardBlocked(accessInfo)) throw new Error(USAGE_GUARD_SUSPENDED_MESSAGE);
      if (registryRuntimeMode === 'wfp' && !(await this.cutoverPointerIsDynamic(identity))) throw migrationPendingError();
      let route: LegacyRoute | undefined;
      try {
        if (await this.needsLegacyRouting(identity, diag)) route = await this.resolveLegacyRoute(identity, diag);
      } catch (error) {
        // Match fetch(): unresolved migration routing is retryable. Keep the
        // original cause in diagnostics before replacing it with a local error.
        diag?.error('routing.error', error);
        throw migrationPendingError();
      }
      if (route && route.objectId !== identity.objectId) {
        if (forwarded) throw new Error('Legacy routing cycle detected');
        diag?.phase('forward.before', { destinationHash: diagnosticId(route.objectId), destinationKind: diagnosticObjectKind(route.objectId) });
        const result = await forwardRpcResult(this.ctx, this.peer(identity, route.objectId).rpcCall(
          this.routedIdentity(identity, route.objectId), method, args, { errorsAsValues: true, forwarded: true, ...(diag ? { diagnostic: diag.context } : {}) },
        ), unwrapRpcOutcome, diag?.phase);
        diag?.phase('forward.return', { resultKind: diagnosticResultKind(result) });
        return result;
      }
      diag?.phase('lazy.before');
      if (!(await this.ensureLazyMigrated(identity, accessInfo, quotaTier, registryRuntimeMode, diag))) {
        throw migrationPendingError();
      }

      diag?.phase('lazy.ready');
      diag?.phase('quota.state.before');
      const quotaState = await this.loadQuotaState();
      diag?.phase('quota.state.after');
      const preCheck = await this.checkShardLimits(identity, accessInfo.org_id, quotaTier, quotaState);
      if (!preCheck.allowed) {
        throw new Error(quotaExceededMessage(quotaTier, preCheck.reason));
      }
      diag?.phase('quota.app.before');
      const appTrip = await this.enforceAppLimit(identity, accessInfo.org_id, quotaTier);
      diag?.phase('quota.app.after', { tripped: Boolean(appTrip) });
      if (appTrip) throw new Error(quotaExceededMessage(quotaTier, appTrip.reason));

      await this.admitTenantWork(identity, diag);
      diag?.phase('facet.acquire.before');
      return this.withMainFacet(identity, accessInfo, bundleMeta, quotaTier, quotaState, async (facet) => {
        try {
          diag?.phase('facet.call.before');
          const result = await forwardRpcResult(this.ctx, facet.__chiridionCallMethod(method, args), undefined, diag?.phase);
          diag?.phase('facet.call.after', { resultKind: diagnosticResultKind(result) });
          diag?.phase('metrics.before');
          await this.flushFacetMetrics(
            facet,
            identity,
            accessInfo.org_id,
            quotaTier,
            'do_rpc',
            startedAt,
          );
          diag?.phase('metrics.after');
          diag?.phase('facet.return', { resultKind: diagnosticResultKind(result) });
          return result;
        } catch (error) {
          diag?.error('facet.error', error);
          diag?.phase('metrics.error.before');
          console.error('[supervisor] rpcCall failed', {
            supervisorKey: identity.supervisorKey,
            method,
            error: error instanceof Error ? error.message : String(error),
          });
          await this.flushFacetMetrics(
            facet,
            identity,
            accessInfo.org_id,
            quotaTier,
            'do_rpc',
            startedAt,
          );
          diag?.phase('metrics.error.after');
          throw error;
        }
      });
    }, () => {
      throw new Error(`Worker bundle not found: ${identity.dispatchScriptName}`);
    });
  }

  async alarm(): Promise<void> {
    this.assertNoConflictHold();
    // Explicit cohort-B imports must keep tenant alarms alive until the operator finishes cutover.
    // This must precede identity/bundle resolution: a pre-cutover shard has no published bundle yet.
    const hold = this.ctx.storage.kv.get<MigrationAlarmHold>(MIGRATION_ALARM_HOLD_KEY);
    if (hold) {
      const alarmMs = Math.max(Date.now() + 1_000, hold.sourceAlarmMs);
      await this.ctx.storage.setAlarm(alarmMs);
      this.updateMigrationReceiptAlarm(alarmMs);
      return;
    }
    const startedAt = Date.now();
    const identity = await this.ensureIdentity();
    if (!identity) return;
    // A superseded background copy/forwarding name never owns a tenant alarm.
    // The chosen physical destination keeps its original alarm untouched.
    const destination = await this.currentLegacyDestination(identity);
    if (destination && destination !== identity.objectId) return;

    const activation = this.ctx.storage.kv.get<{ migrationId: string; alarmMs: number | null }>(LIVE_ACTIVATION_KEY);
    if (activation) {
      if (this.liveMigrationInFlight) { await this.ctx.storage.setAlarm(Date.now() + 1_000); return; }
      if (!this.env.R2_BUCKET) throw new Error('Live ownership authority unavailable');
      const authority = await resolveLiveOwnership(this.env.R2_BUCKET, identity.dispatchScriptName, identity, activation.migrationId);
      if (authority.ownership === 'pending') { await this.ctx.storage.setAlarm(authority.pointer.live_migration.expiresAt + 1); return; }
      if (authority.ownership === 'wfp') {
        this.ctx.storage.kv.delete(LIVE_ACTIVATION_KEY);
        // A stale Dynamic registry entry can still reach this partial target.
        // Keep its source-routing marker after an expired/aborted transfer.
        this.ctx.storage.kv.put(LIVE_IDENTITY_KEY, { migrationId: activation.migrationId });
        return;
      }
      await this.activateLiveObject();
      // This event was the recovery wake, not the copied customer alarm. The
      // restored native alarm above delivers due alarms exactly once later.
      return;
    }

    if (await this.liveSourceOwns(identity)) return;

    return this.resolveAppAndBundle(identity, async ({ accessInfo, registryRuntimeMode, bundleMeta, quotaTier }) => {
      if (isUsageGuardBlocked(accessInfo)) {
        // The tenant handler must not run, and nothing else re-arms a
        // self-rescheduling alarm chain: poll until the suspension is lifted.
        await this.ctx.storage.setAlarm(Date.now() + USAGE_GUARD_ALARM_RECHECK_MS);
        return;
      }
      const gate = await this.lazyMigrationGate(
        identity, accessInfo, quotaTier, registryRuntimeMode, LAZY_MIGRATION_ALARM_BUDGET_MS,
      );
      // Rolled back: the tenant's alarms run in the WfP script now. Let this chain die (no re-arm).
      if (gate === 'rolled_back') return;
      if (gate === 'pending' || gate === 'retry') {
        await this.ctx.storage.setAlarm(Date.now() + (gate === 'retry' ? MIGRATION_RETRY_AFTER_SECONDS * 1_000 : 0));
        return;
      }
      // This alarm was the import's own continuation, not a tenant alarm: finalize already
      // re-armed the source shard's pending alarm (if any) at its original time.
      if (gate === 'completed_now') return;

      const quotaState = await this.loadQuotaState();
      const limits = quotaLimitsForTier(quotaTier, this.env, identity.dispatchScriptName, accessInfo.org_slug);
      const preCheck = await this.checkShardLimits(identity, accessInfo.org_id, quotaTier, quotaState);
      const candidateLimits = observedQuotaLimitsForTier(quotaTier, this.env, identity.dispatchScriptName, accessInfo.org_slug);
      const candidateAlarmSpent = candidateLimits !== null && quotaState.alarmsFired >= candidateLimits.alarmDailyBudget;
      if (candidateAlarmSpent) {
        const input: TierQuotaTripInput = {
          dispatchScriptName: identity.dispatchScriptName, orgId: accessInfo.org_id, className: identity.className,
          quotaTier, reason: 'daily_alarms', limit: candidateLimits.alarmDailyBudget, observed: quotaState.alarmsFired,
        };
        if (quotaLimitEnforced('daily_alarms', this.env)) await reportTierQuotaTrip(this.env, input);
        else this.observeQuotaTrip(input);
      }
      const alarmBudgetSpent = limits !== null && limits.alarmDailyBudget > 0 && quotaState.alarmsFired >= limits.alarmDailyBudget;
      const appTrip =
        preCheck.allowed && !alarmBudgetSpent ? await this.enforceAppLimit(identity, accessInfo.org_id, quotaTier) : null;
      if (!preCheck.allowed || alarmBudgetSpent || appTrip) {
        // The tenant handler did not run, so nothing else will schedule the next alarm:
        // a self-rescheduling alarm chain would die here for good. Re-arm the native
        // alarm where the daily counters roll over (same deferral as setFacetAlarm).
        await this.ctx.storage.setAlarm(deferredAlarmTimeMs(Date.now()));
        emitAppUsageMetric(this.env.APP_USAGE_AE, {
          dispatchScriptName: identity.dispatchScriptName,
          orgId: accessInfo.org_id,
          className: identity.className,
          eventKind: 'alarm_deferred',
          quotaTier,
          quotaTripped: true,
        });
        return;
      }

      // Only wakeups that reach the tenant handler consume the daily alarm budget.
      // Gated wakeups (quota, migration pending, the deferred re-arm itself) do not.
      quotaState.alarmsFired += 1;
      await this.saveQuotaState(quotaState);

      await this.admitTenantWork(identity);
      return this.withMainFacet(identity, accessInfo, bundleMeta, quotaTier, quotaState, async (facet) => {
        try {
          await facet.__chiridionRunAlarm();
        } catch (error) {
          if (!isQuotaExceededError(error)) throw error;
          await this.ctx.storage.setAlarm(deferredAlarmTimeMs(Date.now()));
          emitAppUsageMetric(this.env.APP_USAGE_AE, {
            dispatchScriptName: identity.dispatchScriptName, orgId: accessInfo.org_id,
            className: identity.className, eventKind: 'alarm_deferred', quotaTier, quotaTripped: true,
          });
        } finally {
          await this.flushFacetMetrics(
            facet,
            identity,
            accessInfo.org_id,
            quotaTier,
            'do_alarm',
            startedAt,
          );
        }
      });
    }, () => undefined);
  }

  /**
   * Called by `AlarmMediator` WorkerEntrypoint RPC to set a native alarm on
   * the supervisor DO while enforcing min-interval clamping and daily alarm budgets.
   */
  async setFacetAlarm(
    scheduledTimeMs: number,
    options?: DurableObjectSetAlarmOptions,
    quotaTierInput?: AppQuotaTier,
  ): Promise<void> {
    this.assertNoConflictHold();
    const epoch = this.conflictEpoch;
    const now = Date.now();
    const identity = await this.ensureIdentity();
    const dispatchScriptName = identity?.dispatchScriptName;
    let quotaTier = resolveAppQuotaTier(identity?.quotaTier ?? quotaTierInput, this.env, dispatchScriptName);
    let accessInfo: WorkerAccessInfo | null = null;
    // Protected and unknown metadata must never gain a new dependency on quota KV.
    const enforceAlarms = quotaLimitEnforced('daily_alarms', this.env) || quotaLimitEnforced('alarm_interval', this.env);
    if (enforceAlarms && identity && observedQuotaLimitsForTier(quotaTier, this.env, dispatchScriptName)) {
      try {
        accessInfo = await getWorkerAccessInfo(this.env.APP_KV, identity.dispatchScriptName);
        quotaTier = resolveAppQuotaTier(accessInfo?.quota_tier, this.env, dispatchScriptName, accessInfo?.org_slug);
      } catch (error) {
        console.warn('[app-quota] alarm quota metadata unavailable, failing open', {
          dispatchScriptName, error: error instanceof Error ? error.message : String(error),
        });
        quotaTier = 'exempt';
      }
    }
    const limits = quotaLimitsForTier(quotaTier, this.env, dispatchScriptName, accessInfo?.org_slug);
    const candidates = observedQuotaLimitsForTier(quotaTier, this.env, dispatchScriptName, accessInfo?.org_slug);
    const quotaState = candidates ? await this.loadQuotaState() : null;
    const destination = await this.currentLegacyDestination(identity ?? undefined);
    this.assertNoConflictHold();
    if (epoch !== this.conflictEpoch || (destination && destination !== identity?.objectId)) throw migrationPendingError();

    let targetTime = Number.isFinite(scheduledTimeMs) ? scheduledTimeMs : now;
    if (identity && candidates && quotaState && quotaState.alarmsFired >= candidates.alarmDailyBudget) {
      const input: TierQuotaTripInput = {
        dispatchScriptName: identity.dispatchScriptName, orgId: accessInfo?.org_id ?? '',
        className: identity.className, quotaTier, reason: 'daily_alarms',
        limit: candidates.alarmDailyBudget, observed: quotaState.alarmsFired,
      };
      if (quotaLimitEnforced('daily_alarms', this.env)) await reportTierQuotaTrip(this.env, input);
      else this.observeQuotaTrip(input);
    }
    if (limits && quotaState) {
      if (limits.alarmDailyBudget > 0 && quotaState.alarmsFired >= limits.alarmDailyBudget) {
        targetTime = Math.max(targetTime, deferredAlarmTimeMs(now));
      } else if (limits.alarmMinIntervalMs > 0 && targetTime < now + limits.alarmMinIntervalMs) {
        targetTime = now + limits.alarmMinIntervalMs;
      }
    }

    await this.ctx.storage.setAlarm(targetTime, options);
  }

  /**
   * Operator repair for a dead self-re-arming alarm chain: schedule ONE native alarm shortly from
   * now so the tenant's own `alarm()` runs (through the normal quota/guard/migration gates in
   * `alarm()`) and re-arms its chain. Skips when an alarm is already pending (idempotent: a
   * second call sees the first one's alarm) or when this shard has no stored identity (nothing
   * would run). Never touches the facet or tenant storage.
   */
  async rearmAlarmOnce(delayMs = 1_000): Promise<{ status: 'rearmed'; at: number } | { status: 'skipped'; reason: 'alarm_pending' | 'no_identity'; at?: number }> {
    const identity = await this.ensureIdentity();
    if (!identity) return { status: 'skipped', reason: 'no_identity' };
    const pending = await this.ctx.storage.getAlarm();
    if (pending !== null && pending !== undefined) return { status: 'skipped', reason: 'alarm_pending', at: pending };
    const at = Date.now() + Math.max(0, delayMs);
    await this.ctx.storage.setAlarm(at);
    return { status: 'rearmed', at };
  }

  async getFacetAlarm(options?: DurableObjectGetAlarmOptions): Promise<number | null> {
    return this.ctx.storage.getAlarm(options);
  }

  async deleteFacetAlarm(options?: DurableObjectSetAlarmOptions): Promise<void> {
    this.assertNoConflictHold();
    const epoch = this.conflictEpoch;
    const identity = await this.ensureIdentity();
    const destination = await this.currentLegacyDestination(identity ?? undefined);
    this.assertNoConflictHold();
    if (epoch !== this.conflictEpoch || (destination && destination !== identity?.objectId)) throw migrationPendingError();
    await this.ctx.storage.deleteAlarm(options);
  }

  /** Report a wrapper trip. Repeated reports never abort or restart customer code. */
  async reportQuotaTrip(
    reason: string,
    limit: number,
    observed: number,
    _tripCountInEvent: number,
  ): Promise<void> {
    const identity = await this.ensureIdentity();
    if (!identity || isProtectedQuotaApp(this.env, identity.dispatchScriptName) || identity.quotaTier === 'enterprise' || identity.quotaTier === 'exempt') return;
    const report = async () => {
      const accessInfo = await getWorkerAccessInfo(this.env.APP_KV, identity.dispatchScriptName);
      const quotaTier = resolveAppQuotaTier(accessInfo?.quota_tier, this.env, identity.dispatchScriptName, accessInfo?.org_slug);
      if (!observedQuotaLimitsForTier(quotaTier, this.env, identity.dispatchScriptName, accessInfo?.org_slug)) return;
      await reportTierQuotaTrip(this.env, {
        dispatchScriptName: identity.dispatchScriptName, orgId: accessInfo?.org_id ?? '',
        className: identity.className, quotaTier, reason, limit, observed,
      });
    };
    const safelyReport = () => report().catch((error) => {
      console.warn('[app-quota] trip metadata unavailable, failing open', {
        dispatchScriptName: identity.dispatchScriptName, error: error instanceof Error ? error.message : String(error),
      });
    });
    if (quotaLimitEnforced(reason, this.env)) await safelyReport();
    else if (this.claimQuotaObservation(reason)) {
      this.ctx.waitUntil(safelyReport());
    }
  }

  async abortFacet(reason: string): Promise<void> {
    this.abortMainFacet(reason);
  }

  async getMigrationState(): Promise<SupervisorMigrationState | null> {
    return (await this.ctx.storage.get<SupervisorMigrationState>(META_MIGRATION_KEY)) ?? null;
  }

  /**
   * Read-only operator view of a lazy import: the terminal/in-progress marker plus the checkpoint's
   * position and counts. Never runs the migration gate, never writes, never touches the facet.
   */
  async getMigrationStatus(forwarded = false): Promise<{
    hexRoutingVersion?: 1;
    verificationVersion: 1;
    alarmHoldVersion: 1;
    alarmHeld: boolean;
    verification: MigrationVerification | null;
    state: SupervisorMigrationState | null;
    checkpoint: null | {
      databaseSize: number;
      tableIndex: number;
      totalTables: number;
      currentTable: string | null;
      cursor: number;
      rowsCopied: number;
      totalRows: number;
      tableCounts: Record<string, number>;
      streamedRowCounts: Record<string, number>;
      kvDone: boolean;
      streamedKvCount: number;
      sqlLimit: number;
      kvLimit: number;
      inflight: 'sql' | 'kv' | null;
      interruptedAt: string | null;
      startedAt: number;
    };
    alarmMs: number | null;
  }> {
    const identity = this.ctx.storage.kv.get<SupervisorIdentity>(META_IDENTITY_KEY);
    const destination = await this.currentLegacyDestination(identity);
    if (identity && destination && destination !== identity.objectId) {
      if (forwarded) throw new Error('Legacy routing cycle detected');
      return this.awaitLegacyControl(this.peer(identity, destination).getMigrationStatus(true));
    }
    const state = await this.getMigrationState();
    const cp = await this.ctx.storage.get<MigrationCheckpoint>(MIGRATION_CHECKPOINT_KEY);
    const alarmMs = await this.ctx.storage.getAlarm();
    return {
      ...(this.env.TENANT_DO_SUPERVISOR ? { hexRoutingVersion: 1 as const } : {}),
      verificationVersion: 1,
      alarmHoldVersion: 1,
      alarmHeld: this.ctx.storage.kv.get(MIGRATION_ALARM_HOLD_KEY) !== undefined,
      verification: this.ctx.storage.kv.get<MigrationVerification>(MIGRATION_VERIFICATION_KEY) ?? null,
      state,
      alarmMs: alarmMs ?? null,
      checkpoint: cp
        ? {
            databaseSize: cp.freeze.databaseSize,
            tableIndex: cp.tableIndex,
            totalTables: cp.orderedTables.length,
            currentTable: cp.orderedTables[cp.tableIndex]?.name ?? null,
            cursor: cp.cursor,
            rowsCopied: Object.values(cp.streamedRowCounts).reduce((a, b) => a + b, 0),
            totalRows: cp.orderedTables.reduce((a, t) => a + t.rowCount, 0),
            tableCounts: Object.fromEntries(cp.orderedTables.map((t) => [t.name, t.rowCount])),
            streamedRowCounts: { ...cp.streamedRowCounts },
            kvDone: cp.kvDone,
            streamedKvCount: cp.streamedKvCount,
            sqlLimit: cp.sqlLimit ?? MIGRATION_SQL_LIMIT_START,
            kvLimit: cp.kvLimit ?? MIGRATION_KV_LIMIT_START,
            inflight: cp.inflight ?? null,
            interruptedAt: cp.interruptedAt ?? null,
            startedAt: cp.startedAt,
          }
        : null,
    };
  }

  private updateMigrationReceiptAlarm(alarmMs: number | null): void {
    const verification = this.ctx.storage.kv.get<MigrationVerification>(MIGRATION_VERIFICATION_KEY);
    if (!verification) return;
    this.ctx.storage.kv.put<MigrationVerification>(MIGRATION_VERIFICATION_KEY, {
      ...verification,
      target: { ...verification.target, alarmMs },
    });
  }

  /** Explicit operator completion: release only after cutover, cancel after restoring WfP. */
  async finishMigrationAlarmHold(action: 'release' | 'cancel'): Promise<{
    status: 'released' | 'cancelled' | 'not_held';
    alarmMs: number | null;
  }> {
    // A timed-out importer may still be finalizing. Cancellation must survive until it observes it.
    if (action === 'cancel') this.ctx.storage.kv.put(MIGRATION_ALARM_CANCELLED_KEY, true);
    const hold = this.ctx.storage.kv.get<MigrationAlarmHold>(MIGRATION_ALARM_HOLD_KEY);
    if (!hold) return { status: 'not_held', alarmMs: (await this.ctx.storage.getAlarm()) ?? null };
    if (action === 'cancel') {
      await this.ctx.storage.deleteAlarm();
      this.ctx.storage.kv.delete(MIGRATION_ALARM_HOLD_KEY);
      this.updateMigrationReceiptAlarm(null);
      return { status: 'cancelled', alarmMs: null };
    }
    let alarmMs = await this.ctx.storage.getAlarm();
    if (alarmMs === null || alarmMs === undefined) {
      alarmMs = Math.max(Date.now() + 1_000, hold.sourceAlarmMs);
      await this.ctx.storage.setAlarm(alarmMs);
    }
    this.ctx.storage.kv.delete(MIGRATION_ALARM_HOLD_KEY);
    this.updateMigrationReceiptAlarm(alarmMs);
    return { status: 'released', alarmMs };
  }

  async setMigrationState(state: SupervisorMigrationState): Promise<void> {
    await this.ctx.storage.put(META_MIGRATION_KEY, state);
    this.migrationNeedsResume = state.status === 'in_progress';
  }

  /** Explicit per-object live transfer; unrelated WfP objects keep serving. */
  async liveMigration(
    identityInput: SupervisorIdentity,
    options: { action: 'claim' | 'cancel-claim' | 'start' | 'step' | 'status' | 'verify' | 'switch' | 'abort'; migrationId: string; force?: boolean; budgetMs?: number; pageSize?: number; fenceMs?: number },
  ): Promise<LiveImportProgress | { status: 'aborted'; migrationId: string; canRestorePlain: boolean; bridgeRetained?: boolean }> {
    if (this.liveMigrationInFlight) throw new Error('Another live migration call is in progress');
    this.liveMigrationInFlight = true;
    const key = '__chiridion_live_migration_checkpoint';
    let importer: LiveImporterFacet | undefined;
    try {
      // The per-object R2 decision survives lost switch responses and a worker
      // restart even if the last checkpoint save or app-KV mirror was lost.
      if (!this.env.R2_BUCKET) throw new Error('R2_BUCKET is required for live ownership');
      const committed = await readLiveObjectOwnership(this.env.R2_BUCKET, identityInput.dispatchScriptName, identityInput.className, identityInput.objectId);
      if (committed?.live_migration.migrationId === options.migrationId && committed.live_migration.state === 'committed') {
        if (options.action === 'abort') throw new Error('Committed ownership cannot be aborted');
        const saved = this.ctx.storage.kv.get<LiveImportCheckpoint>(key);
        if (saved?.migrationId === options.migrationId) { saved.phase = 'committed'; this.ctx.storage.kv.put(key, saved); }
        return { status: 'committed', migrationId: options.migrationId, rowsCopied: saved?.rowsCopied ?? 0 } as LiveImportProgress;
      }
      // Read errors fail closed; no fresh copy can replace a committed object.
      const raw = await this.env.APP_KV.get(`script:${identityInput.dispatchScriptName}`);
      const registry = raw ? JSON.parse(raw) as WorkerAccessInfo : null;
      if (registry?.runtime_mode !== 'wfp') throw new Error('Live migration requires a WfP app');
      if (!this.env.R2_BUCKET) throw new Error('R2_BUCKET is required to prove no dynamic cutover exists');
      const pointer = await this.env.R2_BUCKET.get(dynamicCutoverPointerKey(identityInput.dispatchScriptName));
      if (pointer) {
        const value = JSON.parse(await pointer.text()) as { runtime_mode?: string };
        if (isDynamicRuntimeMode(value.runtime_mode)) throw new Error('App already has a dynamic cutover pointer');
      }
      if (this.migrationInFlight) throw new Error('Legacy import is already in progress');
      if (this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY)?.status === 'in_progress' || this.ctx.storage.kv.get(MIGRATION_CHECKPOINT_KEY)) {
        throw new Error('Resolve the legacy migration checkpoint before starting live transfer');
      }
      if (options.action === 'claim' || options.action === 'start') {
        assertLiveDestinationAvailable({
          migrationId: options.migrationId,
          expectedIdentity: { ...identityInput, bundleR2Key: identityInput.bundleR2Key ?? registry.bundle_r2_key },
          storedIdentity: this.ctx.storage.kv.get<SupervisorIdentity>(META_IDENTITY_KEY),
          authority: committed,
          liveIdentity: this.ctx.storage.kv.get<{ migrationId: string }>(LIVE_IDENTITY_KEY),
          liveCheckpoint: this.ctx.storage.kv.get<LiveImportCheckpoint>(key),
          legacyMigration: this.ctx.storage.kv.get(META_MIGRATION_KEY),
          legacyCheckpoint: this.ctx.storage.kv.get(MIGRATION_CHECKPOINT_KEY),
          tenantServed: this.ctx.storage.kv.get(META_TENANT_SERVED_KEY),
          tenantActivity: this.ctx.storage.kv.get(META_TENANT_ACTIVITY_KEY),
          quota: this.ctx.storage.kv.get(META_QUOTA_KEY),
          legacyRoute: this.ctx.storage.kv.get(META_LEGACY_ROUTE_KEY),
        });
      }
      const identity = await this.ensureIdentity({ ...identityInput, bundleR2Key: identityInput.bundleR2Key ?? registry.bundle_r2_key });
      if (!identity) throw new Error('Missing supervisor identity');
      const source = async <T>(action: string, query: Record<string, string> = {}, body?: Record<string, unknown>): Promise<T> => {
        if (!this.env.DISPATCHER) throw new Error('DISPATCHER is required for live migration');
        const url = new URL(`https://migrate.internal/__chiridion_live/${action}`);
        url.searchParams.set('dispatchScriptName', identity.dispatchScriptName);
        url.searchParams.set('className', identity.className);
        url.searchParams.set('objectId', identity.objectId);
        for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
        const bodyText = body ? JSON.stringify(body) : '';
        const canonical = `${url.pathname}${url.search}:${await sha256HexString(bodyText)}`;
        const ts = Date.now();
        const sourceSecret = await deriveLiveSourceSecret(this.migrationHmacSecret(), identity.dispatchScriptName);
        const signature = await signMigrationRequest(sourceSecret, canonical, ts);
        const response = await this.env.DISPATCHER.get(identity.dispatchScriptName).fetch(new Request(url, {
          method: body ? 'POST' : 'GET',
          headers: { [MIGRATION_SIG_HEADER]: signature, [MIGRATION_TS_HEADER]: String(ts), ...(body ? { 'Content-Type': 'application/json' } : {}) },
          ...(body ? { body: bodyText } : {}),
        }));
        if (!response.ok) throw new Error(`Live source ${action} failed (${response.status}): ${(await response.text()).slice(0, 256)}`);
        return await response.json() as T;
      };
      if ((options.action === 'claim' || options.action === 'start') && committed?.live_migration.migrationId === options.migrationId && committed.live_migration.state === 'prepared') {
        const previous = await resolveLiveOwnership(this.env.R2_BUCKET, identity.dispatchScriptName, identity, options.migrationId);
        if (previous.ownership === 'pending') throw new Error('Previous switch is settling; retry this generation after the fence deadline');
      }
      if (options.action === 'claim') {
        await claimLiveWrapper(this.env.R2_BUCKET, identity.dispatchScriptName, identity, options.migrationId);
        await beginLiveTracking(this.env.R2_BUCKET, identity.dispatchScriptName, registry, identity, options.migrationId);
        return { status: 'claimed', migrationId: options.migrationId } as unknown as LiveImportProgress;
      }
      if (options.action === 'cancel-claim') {
        if (this.ctx.storage.kv.get<LiveImportCheckpoint>(key)?.migrationId === options.migrationId) throw new Error('Started migration requires source tracking cleanup');
        await resolveLiveOwnership(this.env.R2_BUCKET, identity.dispatchScriptName, identity, options.migrationId, Date.now(), { abort: true });
        return { status: 'aborted', migrationId: options.migrationId, canRestorePlain: false, bridgeRetained: true };
      }
      if (options.action === 'abort') {
        const existing = await readLiveObjectOwnership(this.env.R2_BUCKET, identity.dispatchScriptName, identity.className, identity.objectId);
        if (existing) {
          const outcome = await resolveLiveOwnership(this.env.R2_BUCKET, identity.dispatchScriptName, identity, options.migrationId, Date.now(), { abort: true });
          if (outcome.ownership === 'dynamic') throw new Error('Committed ownership cannot be aborted or restored to plain WfP');
        }
        // Keep the source-routing tombstone for stale Dynamic callers; clearing
        // it while a prior Dynamic KV value is cached could reopen this target.
        this.ctx.storage.kv.delete(LIVE_ACTIVATION_KEY);
        await this.ctx.storage.deleteAlarm();
      }
      // An interrupted setup might create source triggers before a destination checkpoint exists.
      if (options.action === 'abort' && this.ctx.storage.kv.get<LiveImportCheckpoint>(key)?.migrationId !== options.migrationId) {
        await source('track-stop', {}, { migrationId: options.migrationId });
        return { status: 'aborted', migrationId: options.migrationId, canRestorePlain: false, bridgeRetained: true };
      }
      const coordinator = new LiveMigrationCoordinator({
        load: async () => this.ctx.storage.kv.get<LiveImportCheckpoint>(key),
        save: async cp => { this.ctx.storage.kv.put(key, cp); },
        source,
        target: async <T>(action: string, body: Record<string, unknown>): Promise<T> => {
          if (!this.env.USER_APP_LOADER) throw new Error('USER_APP_LOADER is required for live migration');
          if (!importer) {
            this.abortMainFacet('Mounting opt-in live migration importer');
            const worker = this.env.USER_APP_LOADER.get('__chiridion_live_importer_v1', () => ({
              compatibilityDate: '2026-07-13', compatibilityFlags: ['nodejs_compat'],
              mainModule: '__live_importer.js', modules: { '__live_importer.js': LIVE_MIGRATION_IMPORTER_FACET_SOURCE },
              globalOutbound: null,
            }));
            const facetHost = this.ctx;
            if (!supportsLiveFacets(facetHost) || !supportsLiveImporterClass(worker)) {
              throw new Error('Runtime does not support live migration importer facets');
            }
            importer = facetHost.facets.get('main', () => ({ class: worker.getDurableObjectClass('ChiridionLiveImporterDO') }));
          }
          const response = await importer.fetch(new Request(`https://import.internal/__live_import/${action}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
          }));
          if (!response.ok) throw new Error(`Live importer ${action} failed (${response.status}): ${(await response.text()).slice(0, 256)}`);
          return await response.json() as T;
        },
      });
      switch (options.action) {
        case 'start': {
          await source('self-test', {}, { migrationId: options.migrationId });
          await claimLiveWrapper(this.env.R2_BUCKET, identity.dispatchScriptName, identity, options.migrationId);
          await beginLiveTracking(this.env.R2_BUCKET, identity.dispatchScriptName, registry, identity, options.migrationId);
          this.ctx.storage.kv.put(LIVE_IDENTITY_KEY, { migrationId: options.migrationId });
          this.abortMainFacet('Live source remains owner during copy');
          await this.ctx.storage.deleteAlarm();
          // An eventually consistent hint only; no object or default route flips here.
          await this.env.APP_KV.put(`script:${identity.dispatchScriptName}`, JSON.stringify({ ...registry, live_routing: true }));
          return await coordinator.start(options.migrationId, options.force === true);
        }
        case 'step': return await coordinator.step(options.migrationId, options);
        case 'status': return await coordinator.status(options.migrationId);
        case 'verify': return await coordinator.verify(options.migrationId, options);
        case 'switch': return await coordinator.verify(options.migrationId, {
          ...options,
          onVerified: async (cp, deadline) => {
            if (!cp.source.hexId) throw new Error('Source did not report a stable object ID');
            const bucket = this.env.R2_BUCKET!;
            let prepared = false;
            try {
              await prepareLiveOwnership(bucket, identity.dispatchScriptName, registry, {
                migrationId: options.migrationId, className: identity.className, objectId: identity.objectId,
                hexId: cp.source.hexId, expiresAt: deadline,
              });
              prepared = true;
              await source('prepare-transfer', {}, { migrationId: options.migrationId });
              this.ctx.storage.kv.put(LIVE_IDENTITY_KEY, { migrationId: options.migrationId });
              this.ctx.storage.kv.put(LIVE_ACTIVATION_KEY, { migrationId: options.migrationId, alarmMs: cp.source.alarmMs, legacyHexId: cp.source.hexId });
              // This alarm also recovers a crash between the R2 commit and normal alarm restoration.
              await this.ctx.storage.setAlarm(deadline + 1);
              this.abortMainFacet('Live importer finalized before ownership commit');
              importer = undefined;
              const outcome = await commitLiveOwnership(bucket, identity.dispatchScriptName, identity, options.migrationId);
              if (outcome.ownership !== 'dynamic') throw new Error('Live ownership was aborted before commit');
              await this.setMigrationState({ status: 'migrated', legacyHexId: cp.source.hexId, migratedAt: new Date().toISOString() });
              await source('commit', {}, { migrationId: options.migrationId });
              return { committed: true };
            } catch (error) {
              if (prepared) {
                const outcome = await resolveLiveOwnership(bucket, identity.dispatchScriptName, identity, options.migrationId, Date.now(), { abort: true });
                if (outcome.ownership === 'dynamic') {
                  // A lost response must never roll back a committed transfer. Source
                  // pending state continues refusing writes until its own reconciliation.
                  try { await source('commit', {}, { migrationId: options.migrationId }); } catch { /* durable recovery on next event */ }
                  return { committed: true };
                }
              }
              throw error;
            }
          },
        });
        case 'abort': {
          await coordinator.abort(options.migrationId);
          return { status: 'aborted', migrationId: options.migrationId, canRestorePlain: false, bridgeRetained: true };
        }
        default: throw new Error('Unknown live migration action');
      }
    } finally {
      if (importer) this.abortMainFacet('Live migration chunk finished');
      this.liveMigrationInFlight = false;
    }
  }

  private migrationHmacSecret(): string {
    const secret =
      this.env.MIGRATION_HMAC_SECRET?.trim() || this.env.TOKEN_SIGNING_SECRET?.trim();
    if (!secret) throw new Error('Missing MIGRATION_HMAC_SECRET for WfP shard migration');
    return secret;
  }

  /** Return diagnostic scalars as data before native DO RPC can strip Error fields. */
  async migrateFromWfpShimResult(
    identity: SupervisorIdentity,
    options?: Parameters<TenantObjectSupervisorDO['migrateFromWfpShim']>[1],
  ): Promise<{ ok: true; value: MigrationRunResult } | ImportErrorEnvelope> {
    try {
      return { ok: true, value: await this.migrateFromWfpShim(identity, options) };
    } catch (error) {
      return normalizeImportError(error);
    }
  }

  private async fetchWfpShim<T>(
    dispatchScriptName: string,
    className: string,
    objectId: string,
    path: string,
    query: Record<string, string> = {},
    method: 'GET' | 'POST' = 'GET',
    signal?: AbortSignal,
    diag?: RouterDiagnostic,
  ): Promise<T> {
    if (!this.env.DISPATCHER) {
      throw new Error('DISPATCHER binding is required to pull state from WfP export shim');
    }
    const secret = this.migrationHmacSecret();
    const ts = Date.now();
    const sig = await signMigrationRequest(secret, path, ts);
    signal?.throwIfAborted();
    const url = new URL(`https://migrate.internal${path}`);
    url.searchParams.set('className', className);
    url.searchParams.set('objectId', objectId);
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, v);
    }
    const wfpWorker = this.env.DISPATCHER.get(dispatchScriptName);
    diag?.phase('shim.fetch.before', { operation: path });
    let resp: Response;
    try {
      resp = await wfpWorker.fetch(
        new Request(url.toString(), {
          method,
          signal,
          headers: {
            [MIGRATION_TS_HEADER]: String(ts),
            [MIGRATION_SIG_HEADER]: sig,
          },
        }),
      );
    } catch (error) {
      if (path === '/__migrate/freeze') {
        let message = '';
        try {
          const value = Object.getOwnPropertyDescriptor(error, 'message')?.value;
          if (typeof value === 'string') message = value.slice(0, 2048);
        } catch { /* Never invoke a getter on a remote failure. */ }
        const code = /handler does not export a fetch|does not implement.*fetch/i.test(message)
          ? 'WFP_DO_NOT_READY'
          : /memory limit|out of memory|exceeded.*memory/i.test(message)
            ? 'WFP_DO_MEMORY_LIMIT'
            : /constructor|blockConcurrencyWhile|initiali[sz](?:ation|e).*fail/i.test(message)
              ? 'WFP_DO_INITIALIZATION_FAILED'
              : /isolate.*(?:reset|evict)|(?:durable object|runtime).*reset|code had hung/i.test(message)
                ? 'WFP_DO_RUNTIME_RESET'
                : 'WFP_SHIM_FETCH_FAILED';
        const failure = wfpShimError(code, 'freeze', undefined, {
          errorName: rpcErrorMetadata(error).errorName, responseKind: 'transport_error',
        });
        diag?.error('shim.failure', failure);
        throw failure;
      }
      throw error;
    }
    diag?.phase('shim.fetch.after', { operation: path, status: resp.status });
    if (!resp.ok) {
      if (path === '/__migrate/freeze') {
        // Keep only bounded, allowlisted diagnostics from the body. The reader
        // cancels oversized/stalled responses without waiting on tenant code.
        const failure = await readWfpShimFailure(resp);
        diag?.error('shim.failure', failure);
        throw failure;
      }
      // Error bodies may be a tenant response (and arbitrarily large). The
      // status and endpoint are sufficient for retry classification; release
      // the body without materializing it or waiting for a remote producer.
      void resp.body?.cancel().catch(() => {});
      const reported = wfpShimErrorFromHeaders(resp.headers, resp.status);
      if (reported) throw reported;
      throw new Error(`WfP export shim ${path} failed (HTTP ${resp.status})`);
    }
    diag?.phase('shim.json.before', { operation: path });
    let result: T;
    try {
      result = (await resp.json()) as T;
    } catch (error) {
      if (path === '/__migrate/freeze') {
        const failure = wfpShimError(isWfpShimVersion(resp.headers.get('x-chiridion-shim-version'))
          ? 'WFP_FREEZE_PAYLOAD_INVALID' : 'WFP_DO_UNVERSIONED_RESPONSE', 'freeze', resp.status, {
          errorName: rpcErrorMetadata(error).errorName,
          shimVersion: resp.headers.get('x-chiridion-shim-version'),
        });
        diag?.error('shim.failure', failure);
        throw failure;
      }
      throw error;
    }
    if (path === '/__migrate/freeze') {
      const freeze = result as FreezeResponsePayload | null;
      if (!freeze || !Array.isArray(freeze.tables) || !Array.isArray(freeze.schema)) {
        const failure = wfpShimError(isWfpShimVersion(resp.headers.get('x-chiridion-shim-version'))
          ? 'WFP_FREEZE_PAYLOAD_INVALID' : 'WFP_DO_UNVERSIONED_RESPONSE', 'freeze', resp.status, {
          errorName: 'TypeError', shimVersion: resp.headers.get('x-chiridion-shim-version'),
        });
        diag?.error('shim.failure', failure);
        throw failure;
      }
      if (HEX_ID_RE.test(objectId) && (typeof freeze.hexId !== 'string' || freeze.hexId.toLowerCase() !== objectId.toLowerCase())) {
        throw wfpShimError('WFP_FREEZE_IDENTITY_MISMATCH');
      }
    }
    diag?.phase('shim.json.after', { operation: path });
    return result;
  }

  /**
   * Streams SQLite schema, rows, `sqlite_sequence`, indexes/triggers/views, DO KV,
   * and pending alarm from the app's WfP Export Shim into this supervisor's `"main"`
   * Facet and verifies 100% SHA-256 parity before marking the shard migrated.
   */
  async migrateFromWfpShim(
    identityInput: SupervisorIdentity,
    options?: { force?: boolean; resume?: boolean; budgetMs?: number; orgId?: string; quotaTier?: AppQuotaTier; holdAlarmUntilCutover?: boolean; pendingByHex?: boolean; forwarded?: boolean; diagnostic?: RouterDiagnosticContext },
  ): Promise<MigrationRunResult> {
    const diag = createRouterDiagnostic(identityInput, 'supervisor.import', options?.diagnostic);
    diag?.phase('import.enter', { pendingByHex: options?.pendingByHex === true, force: options?.force === true, resume: options?.resume === true, forwarded: options?.forwarded === true });
    if (options?.pendingByHex) {
      if (options.force) throw new Error('Hex completion never permits force reimport');
      if (!this.env.TENANT_DO_SUPERVISOR) throw new Error('Hex completion requires TENANT_DO_SUPERVISOR');
      // Cap even a direct admin caller: each chunk must fit below the DO event limit.
      options = { ...options, budgetMs: Math.max(5_000, Math.min(options.budgetMs || 25_000, 25_000)) };
    }
    if (!options?.force && this.env.TENANT_DO_SUPERVISOR &&
        (options?.pendingByHex || await this.needsLegacyRouting(identityInput, diag))) {
      await this.ensureIdentity(identityInput);
      const route = await this.resolveLegacyRoute(identityInput, diag);
      if (route && route.objectId !== identityInput.objectId) {
        if (options?.forwarded) throw new Error('Legacy routing cycle detected');
        // Import chunks use their own existing budget (up to 25 seconds), not
        // the shorter coordination deadline. Always release the reply pipeline.
        diag?.phase('import.forward.before', { destinationHash: diagnosticId(route.objectId), destinationKind: diagnosticObjectKind(route.objectId) });
        const outcome = await forwardRpcResult<Awaited<ReturnType<TenantObjectSupervisorDO['migrateFromWfpShimResult']>>>(this.ctx, this.peer(identityInput, route.objectId).migrateFromWfpShimResult(
          this.routedIdentity(identityInput, route.objectId), { ...options, forwarded: true, ...(diag ? { diagnostic: diag.context } : {}) },
        ), undefined, diag?.phase);
        if (!outcome.ok) throw Object.assign(new Error(outcome.error), outcome);
        return outcome.value;
      }
    }
    if (this.migrationInFlight) {
      diag?.phase('import.join_inflight');
      if (options?.force) {
        throw new Error('Fresh migration refused: another import is in progress');
      }
      return this.migrationInFlight;
    }
    const callStartedAt = Date.now();
    const run = (async () => {
      await assertNoLiveMigration(this.env.R2_BUCKET, identityInput.dispatchScriptName, true);
      return this.runMigrationFromWfpShim(identityInput, options, diag, callStartedAt);
    })();
    this.migrationInFlight = run;
    try {
      const result = await run;
      diag?.phase('import.return', { status: result.status });
      return result;
    } catch (error) {
      diag?.error('import.error', error);
      throw error;
    } finally {
      diag?.phase('import.finally');
      if (this.migrationInFlight === run) {
        this.migrationInFlight = null;
      }
    }
  }

  private async runMigrationFromWfpShim(
    identityInput: SupervisorIdentity,
    options?: { force?: boolean; resume?: boolean; budgetMs?: number; orgId?: string; quotaTier?: AppQuotaTier; holdAlarmUntilCutover?: boolean },
    diag?: RouterDiagnostic,
    callStartedAt = Date.now(),
  ): Promise<MigrationRunResult> {
    this.assertNoConflictHold();
    const budgetMs =
      typeof options?.budgetMs === 'number' && options.budgetMs >= 5_000
        ? options.budgetMs
        : 0;
    diag?.phase('import.identity.before');
    const identity = await this.ensureIdentity(identityInput);
    diag?.phase('import.identity.after');
    if (!identity) throw new Error('Missing supervisor identity for migration');

    diag?.phase('import.state.before');
    const existing = await this.getMigrationState();
    const storedCheckpoint = await this.ctx.storage.get<MigrationCheckpoint>(MIGRATION_CHECKPOINT_KEY);
    diag?.phase('import.state.after', { status: existing?.status, checkpoint: Boolean(storedCheckpoint) });
    if (
      !options?.force && !storedCheckpoint &&
      (existing?.status === 'migrated' || existing?.status === 'empty')
    ) {
      diag?.phase('import.already_migrated');
      return { status: 'already_migrated', hexId: existing.legacyHexId, overallDigest: existing.sourceDigest };
    }
    if (existing?.status === 'native' || this.ctx.storage.kv.get(META_TENANT_SERVED_KEY)) {
      diag?.phase('import.refused_tenant_work');
      throw new Error('Migration refused: destination has already admitted Dynamic tenant work');
    }

    if (!this.env.USER_APP_LOADER) {
      throw new Error('USER_APP_LOADER binding is required for migration import');
    }

    const importerHeaders = {
      'Content-Type': 'application/json',
      ...(diag ? { 'x-chiridion-router-diagnostic': JSON.stringify({ ...diag.context, appHash: diagnosticId(identity.dispatchScriptName), classHash: diagnosticId(identity.className), objectHash: diagnosticId(identity.objectId) }) } : {}),
    };

    let checkpoint: MigrationCheckpoint | null =
      storedCheckpoint && (options?.resume || !options?.force) ? storedCheckpoint : null;

    if (!checkpoint) {
      // A receipt from an older import cannot verify this freeze, even if a fresh attempt fails.
      this.ctx.storage.kv.delete(MIGRATION_VERIFICATION_KEY);
      if (options?.force) {
        this.ctx.storage.kv.delete(MIGRATION_ALARM_HOLD_KEY);
        this.ctx.storage.kv.delete(MIGRATION_ALARM_CANCELLED_KEY);
        await this.ctx.storage.deleteAlarm();
      }
      await this.ctx.storage.delete(MIGRATION_CHECKPOINT_KEY);
      let freeze: FreezeResponsePayload | null = null;
      let lastFreezeErr: unknown = null;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (attempt > 0) {
          await new Promise((r) => setTimeout(r, 1_500));
        }
        try {
          diag?.phase('import.freeze.before', { attempt });
          const candidate = await this.fetchWfpShim<FreezeResponsePayload>(
            identity.dispatchScriptName,
            identity.className,
            identity.objectId,
            '/__migrate/freeze',
            {},
            'POST',
            undefined,
            diag,
          );
          diag?.phase('import.freeze.after', { attempt });
          if (candidate && Array.isArray(candidate.tables) && Array.isArray(candidate.schema)) {
            freeze = candidate;
            break;
          }
          lastFreezeErr = wfpShimError('WFP_DO_NOT_READY');
        } catch (err) {
          diag?.error('import.freeze.error', err);
          lastFreezeErr = err;
          const failure = normalizeImportError(err);
          const msg = err instanceof Error ? err.message : '';
          const isPreRecycle =
            failure.errorCode === 'WFP_DO_NOT_READY' || failure.errorCode === 'WFP_DO_UNVERSIONED_RESPONSE' ||
            msg.includes('Handler does not export a fetch') ||
            msg.includes('HTTP 405') ||
            msg.includes('HTTP 404') ||
            msg.includes('non-shim response') ||
            msg.includes('Unexpected token') ||
            msg.includes('not valid JSON');
          if (!isPreRecycle) throw err;
        }
      }
      if (!freeze) {
        throw lastFreezeErr instanceof Error
          ? lastFreezeErr
          : new Error(String(lastFreezeErr ?? 'WfP export shim freeze failed'));
      }

      const hasSqlData = freeze.tables.some((t) => t.rowCount > 0) || freeze.schema.length > 0;
      const hasAnyState = hasSqlData || freeze.kvCount > 0 || freeze.alarmMs !== null;

      // Record hex -> name anti-split-brain alias whenever migrating a named DO.
      if (freeze.hexId && identity.objectId !== freeze.hexId) {
        diag?.phase('import.alias.before', { hexHash: diagnosticId(freeze.hexId) });
        await this.env.APP_KV.put(
          dynamicDoAliasKey(identity.dispatchScriptName, identity.className, freeze.hexId),
          identity.objectId,
        );
        diag?.phase('import.alias.after');
      }

      if (!hasAnyState) {
        await this.setMigrationState({
          status: 'empty',
          legacyHexId: freeze.hexId,
          migratedAt: new Date().toISOString(),
        });
        diag?.phase('import.empty');
        return { status: 'empty', hexId: freeze.hexId, tableCounts: {}, kvCount: 0 };
      }

      const { shadowLower, externalFtsLower } = getFtsShadowAndExternalTables(freeze.schema);
      const cleanSchema = freeze.schema.filter(
        (item) => !(item.type === 'table' && shadowLower.has(item.name.toLowerCase())),
      );
      const cleanTables = freeze.tables.filter((t) => {
        const lower = t.name.toLowerCase();
        return !shadowLower.has(lower) && !externalFtsLower.has(lower);
      });
      const orderedTables = sortTablesByForeignKeys(cleanTables, cleanSchema);

      await this.setMigrationState({ status: 'in_progress', legacyHexId: freeze.hexId });

      // Abort any running facet cleanly before mounting the one-shot importer facet on `"main"`.
      this.abortMainFacet('Mounting privileged migration importer facet');

      const importerWorker = this.env.USER_APP_LOADER.get('__chiridion_migration_importer_v9', () => ({
        compatibilityDate: '2026-07-13',
        compatibilityFlags: ['nodejs_compat'],
        mainModule: '__chiridion_importer.js',
        modules: {
          '__chiridion_importer.js': MIGRATION_IMPORTER_FACET_SOURCE,
        },
        globalOutbound: null,
      }));
      this.assertNoConflictHold();
      const importerFacet = this.ctx.facets.get('main', () => ({
        class: importerWorker.getDurableObjectClass('ChiridionMigrationImporterDO'),
      })) as unknown as { fetch(req: Request): Promise<Response> };

      console.log('[supervisor] migration freeze complete', {
        supervisorKey: identity.supervisorKey,
        databaseSize: freeze.databaseSize,
        tables: cleanTables.length,
        totalRows: cleanTables.reduce((acc, t) => acc + t.rowCount, 0),
        kvCount: freeze.kvCount,
      });

      // 1. Replay CREATE TABLE DDL
      diag?.phase('importer.schema.before');
      const schemaResp = await importerFacet.fetch(
        new Request('https://import.internal/__import/schema', {
          method: 'POST',
          headers: importerHeaders,
          body: JSON.stringify({ schema: cleanSchema }),
        }),
      );
      diag?.phase('importer.schema.after', { status: schemaResp.status });
      if (!schemaResp.ok) {
        throw new Error(`Importer schema replay failed: ${await schemaResp.text()}`);
      }

      const initialCounts: Record<string, number> = {};
      const initialDigests: Record<string, string> = {};
      for (const t of orderedTables) {
        initialCounts[t.name] = 0;
        initialDigests[t.name] = 'v3';
      }
      checkpoint = {
        freeze,
        cleanSchema,
        cleanTables,
        orderedTables,
        tableIndex: 0,
        cursor: Number.MIN_SAFE_INTEGER,
        streamedRowCounts: initialCounts,
        tableDigests: initialDigests,
        kvDone: false,
        streamedKvCount: 0,
        startedAt: callStartedAt,
        holdAlarmUntilCutover: options?.holdAlarmUntilCutover,
      };
      await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint);
    } else if (existing?.status !== 'in_progress') {
      await this.setMigrationState({ status: 'in_progress', legacyHexId: checkpoint.freeze.hexId });
    }

    const importerWorker = this.env.USER_APP_LOADER.get('__chiridion_migration_importer_v9', () => ({
      compatibilityDate: '2026-07-13',
      compatibilityFlags: ['nodejs_compat'],
      mainModule: '__chiridion_importer.js',
      modules: {
        '__chiridion_importer.js': MIGRATION_IMPORTER_FACET_SOURCE,
      },
      globalOutbound: null,
    }));

    this.assertNoConflictHold();
    const importerFacet = this.ctx.facets.get('main', () => ({
      class: importerWorker.getDurableObjectClass('ChiridionMigrationImporterDO'),
    })) as unknown as { fetch(req: Request): Promise<Response> };

    // A checkpoint that still carries `inflight` means the previous attempt died (isolate OOM /
    // reset) while a page was in flight. Retrying the same page size would loop forever, so shrink.
    if (checkpoint.inflight) {
      const position = checkpoint.inflight === 'sql'
        ? `sql:${checkpoint.tableIndex}:${checkpoint.cursor}`
        : `kv:${checkpoint.kvAfterKey ?? ''}`;
      const repeated = checkpoint.interruptedAt === position;
      if (repeated && checkpoint.inflight === 'sql') {
        checkpoint.sqlLimit = Math.max(
          MIGRATION_SQL_LIMIT_FLOOR,
          Math.floor((checkpoint.sqlLimit ?? MIGRATION_SQL_LIMIT_START) / 2),
        );
        checkpoint.sqlCleanPages = 0;
      } else if (repeated && checkpoint.inflight === 'kv') {
        checkpoint.kvLimit = Math.max(1, Math.floor((checkpoint.kvLimit ?? MIGRATION_KV_LIMIT_START) / 2));
      }
      console.warn('[supervisor] migration resumed after interrupted page', {
        supervisorKey: identity.supervisorKey,
        phase: checkpoint.inflight,
        repeatedAtSamePage: repeated,
        sqlLimit: checkpoint.sqlLimit,
        kvLimit: checkpoint.kvLimit,
      });
      checkpoint.interruptedAt = position;
      checkpoint.inflight = undefined;
      await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint);
    }

    // Keep at most one extra page resident. Turn failures into values immediately so a
    // prefetch rejected while the importer runs never becomes an unhandled rejection.
    let prefetched: Promise<{ ok: true; page: SqlPagePayload } | { ok: false; error: unknown }> | undefined;
    let prefetchAbort: AbortController | undefined;
    try {
      const { freeze, cleanSchema, cleanTables, orderedTables } = checkpoint;
      const budgetSpent = () => budgetMs > 0 && Date.now() - callStartedAt >= budgetMs;
      const progressResult = (): MigrationRunResult => ({
        status: 'in_progress',
        hexId: freeze.hexId,
        progress: {
          databaseSize: freeze.databaseSize,
          tableIndex: checkpoint.tableIndex,
          totalTables: orderedTables.length,
          currentTable: orderedTables[checkpoint.tableIndex]?.name ?? '',
          rowsCopied: Object.values(checkpoint.streamedRowCounts).reduce((a, b) => a + b, 0),
          totalRows: orderedTables.reduce((a, t) => a + t.rowCount, 0),
          tableCounts: Object.fromEntries(orderedTables.map((t) => [t.name, t.rowCount])),
          streamedRowCounts: { ...checkpoint.streamedRowCounts },
          elapsedMs: Date.now() - checkpoint.startedAt,
        },
      });
      const fetchSqlPage = (table: string, cursor: number, limit: number, signal?: AbortSignal) => this.fetchWfpShim<SqlPagePayload>(
        identity.dispatchScriptName, identity.className, identity.objectId, '/__migrate/export-sql',
        {
          table, afterRowid: String(cursor), limit: String(limit),
          // Optional to old shims. Shrink the byte budget along with row count on repeated resets.
          maxBytes: String(Math.max(768 * 1024, Math.floor(MIGRATION_SQL_MAX_BYTES * limit / MIGRATION_SQL_LIMIT_START))),
        }, 'GET', signal, diag,
      );

      // 2. Stream keyset pages up to 10k rows / 4 MiB and verify read-back SHA-256 parity
      // on EVERY page immediately after commit. Supports resumable chunking when budgetMs is set.
      while (checkpoint.tableIndex < orderedTables.length) {
        const table = orderedTables[checkpoint.tableIndex]!;
        if (table.rowCount === 0) {
          checkpoint.tableIndex += 1;
          checkpoint.cursor = Number.MIN_SAFE_INTEGER;
          continue;
        }
        while (true) {
          // Durable marker BEFORE the page is pulled: if this isolate dies mid-page the next run shrinks it.
          checkpoint.inflight = 'sql';
          await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint);
          const sqlLimit = checkpoint.sqlLimit ?? MIGRATION_SQL_LIMIT_START;
          let page: SqlPagePayload;
          if (prefetched) {
            diag?.phase('prefetch.await.before');
            const result = await prefetched;
            diag?.phase('prefetch.await.done', { ok: result.ok });
            prefetched = undefined;
            prefetchAbort = undefined;
            if (!result.ok) throw result.error;
            page = result.page;
          } else {
            page = await fetchSqlPage(table.name, checkpoint.cursor, sqlLimit);
          }
          if (table.hasRowid && !page.done && page.nextCursor !== null && page.nextCursor !== undefined && !budgetSpent()) {
            const nextLimit = sqlLimit < MIGRATION_SQL_LIMIT_START &&
              (checkpoint.sqlCleanPages ?? 0) + 1 >= MIGRATION_SQL_REGROW_AFTER_PAGES
              ? Math.min(MIGRATION_SQL_LIMIT_START, sqlLimit * 2) : sqlLimit;
            prefetchAbort = new AbortController();
            diag?.phase('prefetch.schedule', { tableHash: diagnosticId(table.name), limit: nextLimit });
            prefetched = fetchSqlPage(table.name, page.nextCursor, nextLimit, prefetchAbort.signal)
              .then((nextPage) => {
                diag?.phase('prefetch.ready');
                return { ok: true as const, page: nextPage };
              }, (error: unknown) => {
                diag?.error('prefetch.error', error);
                return { ok: false as const, error };
              });
          }
          if (page.rows.length > 0) {
            diag?.phase('importer.rows.before', { tableHash: diagnosticId(table.name), rows: page.rows.length });
            const importResp = await importerFacet.fetch(
              new Request('https://import.internal/__import/rows', {
                method: 'POST',
                headers: importerHeaders,
                body: JSON.stringify({
                  table: page.table,
                  columns: page.columns,
                  hasRowid: page.hasRowid,
                  rows: page.rows,
                }),
              }),
            );
            diag?.phase('importer.rows.after', { status: importResp.status });
            if (!importResp.ok) {
              throw new Error(`Importer rows failed for ${table.name}: ${await importResp.text()}`);
            }
            diag?.phase('importer.rows.json.before');
            const importResult = (await importResp.json()) as {
              ok: boolean;
              inserted: number;
              pageDigest?: string;
            };
            diag?.phase('importer.rows.json.after');
            if (page.pageDigest && importResult.pageDigest && importResult.pageDigest !== page.pageDigest) {
              throw new Error(
                `Page SHA-256 parity mismatch for ${identity.supervisorKey} table=${table.name} cursor=${checkpoint.cursor}: ` +
                  `source=${page.pageDigest} target=${importResult.pageDigest}`,
              );
            }
            checkpoint.streamedRowCounts[table.name] =
              (checkpoint.streamedRowCounts[table.name] ?? 0) + page.rows.length;
            const prevDigest = checkpoint.tableDigests[table.name] ?? 'v3';
            const digestBytes = await crypto.subtle.digest(
              'SHA-256',
              new TextEncoder().encode(`${prevDigest}:${page.pageDigest ?? page.rows.length}`),
            );
            checkpoint.tableDigests[table.name] = [...new Uint8Array(digestBytes)]
              .map((b) => b.toString(16).padStart(2, '0'))
              .join('');
          }
          checkpoint.inflight = undefined;
          checkpoint.interruptedAt = undefined;
          if (sqlLimit < MIGRATION_SQL_LIMIT_START) {
            checkpoint.sqlCleanPages = (checkpoint.sqlCleanPages ?? 0) + 1;
            if (checkpoint.sqlCleanPages >= MIGRATION_SQL_REGROW_AFTER_PAGES) {
              checkpoint.sqlLimit = Math.min(MIGRATION_SQL_LIMIT_START, sqlLimit * 2);
              checkpoint.sqlCleanPages = 0;
            }
          }
          if (page.done || page.nextCursor === null) {
            checkpoint.tableIndex += 1;
            checkpoint.cursor = Number.MIN_SAFE_INTEGER;
            await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint);
            if (budgetSpent()) return progressResult();
            break;
          }
          checkpoint.cursor = page.nextCursor;
          // Cursor, row counts and digests persist together after every page so a reset resumes here.
          await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint);

          if (budgetSpent()) return progressResult();
        }
      }

      // 3. Stream DO KV entries directly to /__import/kv in bounded pages (O(1) RAM)
      while (!checkpoint.kvDone) {
        checkpoint.inflight = 'kv';
        await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint);
        const kvPage = await this.fetchWfpShim<KvPagePayload>(
          identity.dispatchScriptName,
          identity.className,
          identity.objectId,
          '/__migrate/export-kv',
          { ...(checkpoint.kvAfterKey ? { afterKey: checkpoint.kvAfterKey } : {}), limit: String(checkpoint.kvLimit ?? MIGRATION_KV_LIMIT_START) },
          'GET', undefined, diag,
        );
        if (kvPage.entries.length > 0) {
          diag?.phase('importer.kv.before', { entries: kvPage.entries.length });
          const kvResp = await importerFacet.fetch(
            new Request('https://import.internal/__import/kv', {
              method: 'POST',
              headers: importerHeaders,
              body: JSON.stringify({ entries: kvPage.entries }),
            }),
          );
          diag?.phase('importer.kv.after', { status: kvResp.status });
          if (!kvResp.ok) {
            throw new Error(`Importer KV page failed: ${await kvResp.text()}`);
          }
          checkpoint.streamedKvCount += kvPage.entries.length;
        }
        checkpoint.inflight = undefined;
        checkpoint.interruptedAt = undefined;
        if (kvPage.done || !kvPage.nextAfterKey) {
          checkpoint.kvDone = true;
          await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint);
          break;
        }
        checkpoint.kvAfterKey = kvPage.nextAfterKey;
        await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint);
        if (budgetSpent()) return progressResult();
      }

      // 4. Finalize indexes/triggers/views/sqlite_sequence + verify final table & KV counts
      diag?.phase('importer.finalize.before');
      const finalizeResp = await importerFacet.fetch(
        new Request('https://import.internal/__import/finalize', {
          method: 'POST',
          headers: importerHeaders,
          body: JSON.stringify({
            schema: cleanSchema,
            sqliteSequence: freeze.sqliteSequence,
            tables: cleanTables,
            kvEntries: [],
          }),
        }),
      );
      diag?.phase('importer.finalize.after', { status: finalizeResp.status });
      const finalized = (await finalizeResp.json()) as {
        ok: boolean;
        integrityOk: boolean;
        sqliteSequence: Array<{ name: string; seq: number }>;
        kvCount: number;
        tableCounts: Record<string, number>;
      };
      if (!finalizeResp.ok || !finalized.ok || finalized.integrityOk !== true) {
        throw new Error(`Importer finalize/integrity_check failed: ${JSON.stringify(finalized)}`);
      }
      const autoIncrementTables = cleanSchema
        .filter((item) => item.type === 'table' && /\bAUTOINCREMENT\b/i.test(item.sql))
        .map((item) => item.name);
      const sequenceCheck = verifySqliteSequenceParity(
        autoIncrementTables,
        freeze.sqliteSequence,
        finalized.sqliteSequence,
      );
      if (!sequenceCheck.ok) {
        throw new Error(`Migration sqlite_sequence mismatch for ${identity.supervisorKey}`);
      }

      // 5. Verify final counts & frozen state against the WfP shard (<20ms via /__migrate/verify-counts)
      let verifyCounts: {
        hexId: string;
        alarmMs: number | null;
        kvCount: number;
        tableCounts: Record<string, number>;
        frozen?: boolean;
      };
      try {
        verifyCounts = await this.fetchWfpShim<{
          ok: true;
          hexId: string;
          alarmMs: number | null;
          kvCount: number;
          tableCounts: Record<string, number>;
          frozen: boolean;
        }>(
          identity.dispatchScriptName,
          identity.className,
          identity.objectId,
          '/__migrate/verify-counts',
          {}, 'GET', undefined, diag,
        );
      } catch (error) {
        // The legacy verifier scans whole tables and materializes all KV values.
        // Use it only for shims without verify-counts, never after a transient
        // failure that should resume this bounded import on its next attempt.
        let unsupported = false;
        try {
          const message = Object.getOwnPropertyDescriptor(error, 'message')?.value;
          unsupported = typeof message === 'string' &&
            /^WfP export shim \/__migrate\/verify-counts failed \(HTTP (?:404|405)(?:,|\))/.test(message);
        } catch { /* An unreadable thrown value cannot prove the endpoint is unsupported. */ }
        if (!unsupported) throw error;
        verifyCounts = await this.fetchWfpShim<VerifyResponsePayload>(
          identity.dispatchScriptName,
          identity.className,
          identity.objectId,
          '/__migrate/verify',
          {}, 'GET', undefined, diag,
        );
      }

      const countsOk =
        Object.keys(finalized.tableCounts).every((name) => cleanTables.some((table) => table.name === name)) &&
        finalized.kvCount === freeze.kvCount &&
        finalized.kvCount === verifyCounts.kvCount &&
        checkpoint.streamedKvCount === verifyCounts.kvCount &&
        cleanTables.every(
          (t) =>
            finalized.tableCounts[t.name] === t.rowCount &&
            finalized.tableCounts[t.name] === verifyCounts.tableCounts[t.name] &&
            checkpoint.streamedRowCounts[t.name] === verifyCounts.tableCounts[t.name],
        );
      if (!countsOk) {
        throw new Error(
          `Migration parity mismatch for ${identity.supervisorKey}: ` +
            `sourceCounts=${JSON.stringify(verifyCounts.tableCounts)} ` +
            `targetCounts=${JSON.stringify(finalized.tableCounts)} ` +
            `streamedCounts=${JSON.stringify(checkpoint.streamedRowCounts)} ` +
            `kv(source=${verifyCounts.kvCount},target=${finalized.kvCount},streamed=${checkpoint.streamedKvCount})`,
        );
      }

      const overallDigestBytes = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(
          JSON.stringify({
            tableCounts: finalized.tableCounts,
            tableDigests: checkpoint.tableDigests,
            kvCount: finalized.kvCount,
          }),
        ),
      );
      const overallDigest = [...new Uint8Array(overallDigestBytes)]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

      // The shim can consume the source alarm during a long import. The original freeze is authoritative.
      const holdAlarmUntilCutover = checkpoint.holdAlarmUntilCutover || options?.holdAlarmUntilCutover;
      if (holdAlarmUntilCutover && this.ctx.storage.kv.get(MIGRATION_ALARM_CANCELLED_KEY)) {
        throw new Error('Migration cancelled before cutover');
      }
      let restoredAlarmMs: number | null = null;
      if (freeze.alarmMs !== null) {
        restoredAlarmMs = Math.max(Date.now() + 1_000, freeze.alarmMs);
        if (holdAlarmUntilCutover) {
          this.ctx.storage.kv.put<MigrationAlarmHold>(MIGRATION_ALARM_HOLD_KEY, { sourceAlarmMs: freeze.alarmMs });
        }
        await this.ctx.storage.setAlarm(restoredAlarmMs);
      } else {
        await this.ctx.storage.deleteAlarm();
      }

      // Persist independently of the checkpoint so the operator can verify after completion and cold starts.
      this.ctx.storage.kv.put<MigrationVerification>(MIGRATION_VERIFICATION_KEY, {
        startedAt: checkpoint.startedAt,
        completedAt: Date.now(),
        source: {
          tableCounts: Object.fromEntries(cleanTables.map((table) => [table.name, table.rowCount])),
          kvCount: freeze.kvCount,
          sqliteSequence: freeze.sqliteSequence,
          autoIncrementTables,
          alarmMs: freeze.alarmMs,
        },
        target: {
          tableCounts: finalized.tableCounts,
          kvCount: finalized.kvCount,
          sqliteSequence: finalized.sqliteSequence,
          integrityOk: finalized.integrityOk,
          alarmMs: restoredAlarmMs,
        },
      });
      await this.ctx.storage.delete(MIGRATION_CHECKPOINT_KEY);
      await this.setMigrationState({
        status: 'migrated',
        legacyHexId: verifyCounts.hexId,
        migratedAt: new Date().toISOString(),
        sourceDigest: overallDigest,
      });

      emitAppUsageMetric(this.env.APP_USAGE_AE, {
        dispatchScriptName: identity.dispatchScriptName,
        orgId: options?.orgId ?? '',
        className: identity.className,
        eventKind: 'lazy_migration_hit',
        quotaTier: resolveAppQuotaTier(options?.quotaTier, this.env, identity.dispatchScriptName),
      });

      console.log('[supervisor] migration complete', {
        supervisorKey: identity.supervisorKey,
        elapsedMs: Date.now() - checkpoint.startedAt,
        tables: Object.keys(finalized.tableCounts).length,
        kvCount: finalized.kvCount,
      });

      diag?.phase('import.committed');
      return {
        status: 'migrated',
        hexId: verifyCounts.hexId,
        tableCounts: finalized.tableCounts,
        kvCount: finalized.kvCount,
        overallDigest,
      };
    } catch (error) {
      diag?.error('import.chunk.error', error);
      // Only an OOM-class failure should shrink the next attempt's page size; any other error
      // (network blip, shim 5xx) must not ratchet it down, so drop the in-flight marker.
      const message = error instanceof Error ? error.message : String(error);
      if (checkpoint.inflight && !/memory limit|exceeded|reset/i.test(message)) {
        checkpoint.inflight = undefined;
        await this.ctx.storage.put(MIGRATION_CHECKPOINT_KEY, checkpoint).catch(() => {});
      }
      throw error;
    } finally {
      // A prefetched page may be discarded at a chunk boundary or after an import failure.
      // It never advances the durable cursor. Cancel unused I/O so a slow source cannot
      // hold a completed chunk open, then settle before this request releases its work.
      diag?.phase('prefetch.cancel.before', { pending: Boolean(prefetched), abortable: Boolean(prefetchAbort) });
      prefetchAbort?.abort();
      diag?.phase('prefetch.cancel.after');
      diag?.phase('prefetch.settle.before');
      await prefetched;
      diag?.phase('prefetch.settle.after');
      // Always unmount the one-shot importer facet after each chunk/completion to release V8 heap
      // (the "main" facet SQLite DB persists durably across chunks) and load user DO code on completion.
      diag?.phase('importer.unmount.before');
      this.abortMainFacet('Migration importer chunk finished');
      diag?.phase('importer.unmount.after');
    }
  }

  /**
   * Cohort C first-touch lazy hydration using an in-memory single-flight promise so
   * concurrent requests queue cleanly behind a single verified import without hitting
   * Cloudflare DO's 30-second `blockConcurrencyWhile()` reset timeout on larger shards.
   */
  private async ensureLazyMigrated(
    identity: SupervisorIdentity,
    accessInfo: WorkerAccessInfo,
    quotaTier: AppQuotaTier,
    registryRuntimeMode: AppRuntimeMode | undefined,
    diag?: RouterDiagnostic,
  ): Promise<boolean> {
    const gate = await this.lazyMigrationGate(
      identity, accessInfo, quotaTier, registryRuntimeMode, LAZY_MIGRATION_REQUEST_BUDGET_MS, diag,
    );
    diag?.phase('lazy.gate.result', { gate });
    if (gate === 'rolled_back') return false;
    if (gate === 'pending' || gate === 'retry') {
      await this.armMigrationAlarm(identity, gate === 'retry' ? LAZY_MIGRATION_FAILURE_DELAY_MS : 0);
      return false;
    }
    return true;
  }

  /**
   * KV lags a WfP -> Dynamic cutover (the migration writes the strongly consistent R2 pointer first),
   * so a `wfp` registry record alone is not a rollback. A rollback deletes the pointer.
   */
  private async cutoverPointerIsDynamic(identity: SupervisorIdentity): Promise<boolean> {
    const bucket = this.env.R2_BUCKET;
    if (!bucket) return false;
    try {
      const object = await retryDynamicR2Read(
        () => bucket.get(dynamicCutoverPointerKey(identity.dispatchScriptName)),
        { operation: 'cutover_pointer' },
      );
      if (!object) return false;
      const pointer = JSON.parse(await object.text()) as { runtime_mode?: string };
      return isDynamicRuntimeMode(pointer.runtime_mode);
    } catch (error) {
      // Unknown: do not touch the source. The caller answers 503 / lets the alarm lapse.
      console.error('[supervisor] could not read the cutover pointer', {
        supervisorKey: identity.supervisorKey,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Keeps a pending lazy import moving after the waiting request gives up. */
  private async armMigrationAlarm(identity: SupervisorIdentity, delayMs = LAZY_MIGRATION_ALARM_DELAY_MS): Promise<void> {
    try {
      const target = Date.now() + delayMs;
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current > target) {
        await this.ctx.storage.setAlarm(target);
      }
    } catch (error) {
      console.error('[supervisor] could not arm migration alarm', {
        supervisorKey: identity.supervisorKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async lazyMigrationGate(
    identity: SupervisorIdentity,
    accessInfo: WorkerAccessInfo,
    quotaTier: AppQuotaTier,
    registryRuntimeMode: AppRuntimeMode | undefined,
    budgetMs: number,
    diag?: RouterDiagnostic,
  ): Promise<LazyMigrationGate> {
    diag?.phase('lazy.gate.enter', { runtimeMode: accessInfo.runtime_mode, registryRuntimeMode });
    // After a rollback the WfP script runs the tenant's own code again, not the export shim, and its
    // data moves on without us: never resume (or start) a lazy import against it, and never serve the
    // stale facet. Only an explicit operator /import call can migrate a `wfp` app.
    if (registryRuntimeMode === 'wfp' && !(await this.cutoverPointerIsDynamic(identity))) {
      if (this.migrationInFlight || this.migrationNeedsResume !== false) {
        console.warn('[supervisor] lazy migration skipped: app rolled back to WfP', {
          supervisorKey: identity.supervisorKey,
        });
      }
      return 'rolled_back';
    }
    // Dynamic unique ids have no WfP name. Native destinations are already
    // authoritative and cannot be hydrated over tenant writes.
    if (identity.objectId.startsWith('unique:') ||
        this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY)?.status === 'native') return 'ready';
    try {
      // A budgeted admin import can outlive both the runtime mode and this isolate.
      // Read legacy checkpoints once on cold start for imports started before the marker existed.
      this.migrationNeedsResume ??=
        this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY)?.status === 'in_progress' ||
        this.ctx.storage.kv.get(MIGRATION_CHECKPOINT_KEY) !== undefined;
      if (accessInfo.runtime_mode !== 'dynamic_migrating' && !this.migrationInFlight && !this.migrationNeedsResume) {
        return 'ready';
      }

      const state = await this.getMigrationState();
      diag?.phase('lazy.state', { state: state?.status, migrationInFlight: Boolean(this.migrationInFlight), migrationNeedsResume: this.migrationNeedsResume });
      if (
        !this.migrationInFlight && !this.migrationNeedsResume &&
        (state?.status === 'migrated' || state?.status === 'empty')
      ) {
        return 'ready';
      }

      // Bounded chunk: the import never runs unbudgeted on a request or alarm, so a large shard
      // answers 503 Retry-After within the budget instead of holding every caller until it finishes.
      diag?.phase('lazy.import.before');
      const result = await this.migrateFromWfpShim(identity, { orgId: accessInfo.org_id, quotaTier, budgetMs, ...(diag ? { diagnostic: diag.context } : {}) });
      diag?.phase('lazy.import.after', { status: result.status });
      if (result.status !== 'migrated' && result.status !== 'empty' && result.status !== 'already_migrated') {
        return 'pending';
      }
      const settled = (await this.getMigrationStatus()).state;
      if (settled?.status !== 'migrated' && settled?.status !== 'empty') return 'pending';
      return result.status === 'already_migrated' ? 'ready' : 'completed_now';
    } catch (error) {
      diag?.error('lazy.gate.error', error);
      console.error('[supervisor] migration gate failed', {
        supervisorKey: identity.supervisorKey,
        error: error instanceof Error ? error.message : String(error),
      });
      return 'retry';
    }
  }

  /** Observe only a previously migrated, already-running destination facet. */
  async getReadOnlySqlSnapshot(expected: {
    dispatchScriptName: string; className: string; objectId: string; sourceHexId: string;
  }): Promise<{ snapshot: ReadOnlySqlSnapshot; supervisorKey: string; sourceHexId: string; startedAt: string; completedAt: string }> {
    // Read raw durable metadata only: no resolve/init/import/rotation or customer code.
    const identity = this.ctx.storage.kv.get<SupervisorIdentity>(META_IDENTITY_KEY);
    const state = this.ctx.storage.kv.get<SupervisorMigrationState>(META_MIGRATION_KEY);
    if (!identity || identity.dispatchScriptName !== expected.dispatchScriptName ||
        identity.className !== expected.className || identity.objectId !== expected.objectId ||
        identity.supervisorKey !== `${expected.dispatchScriptName}:${expected.className}:${expected.objectId}` ||
        !state || (state.status !== 'migrated' && state.status !== 'empty') ||
        state.legacyHexId !== expected.sourceHexId ||
        this.ctx.storage.kv.get(MIGRATION_CHECKPOINT_KEY) !== undefined) {
      throw new Error('READ_ONLY_DESTINATION_NOT_VERIFIABLE');
    }
    const startedAt = new Date().toISOString();
    // get() never creates a durable destination here: a cold/missing facet refuses
    // before returning startup options. Do not abort a pre-feature warm facet.
    const facet = this.ctx.facets.get('main', () => {
      throw new Error('READ_ONLY_DESTINATION_NOT_RUNNING');
    }) as unknown as { __chiridionReadOnlySnapshot(maxBytes: number): Promise<ReadOnlySqlSnapshot> };
    const snapshot = await facet.__chiridionReadOnlySnapshot(4 * 1024 * 1024);
    return { snapshot, supervisorKey: identity.supervisorKey, sourceHexId: expected.sourceHexId, startedAt, completedAt: new Date().toISOString() };
  }

  /** Permanent data wipe for app deletion / GDPR purge. */
  async deleteFacetData(): Promise<void> {
    try {
      this.ctx.facets.delete('main');
    } catch {
      // Facet may not exist.
    }
    this.identityCache = null;
    this.quotaCache = null;
    this.lastTenantServedAt = undefined;
    this.lastTenantWriteAt = undefined;
    this.lastServedPersistedAt = 0;
    this.lastWritePersistedAt = 0;
    this.lastQuotaPersistAt = 0;
    this.unsavedQuotaRowsRead = 0;
    this.unsavedQuotaRowsWritten = 0;
    this.appQuotaLocal = undefined;
    this.activeBundleMeta = null;
    this.bundleReads = undefined;
    this.bundleLoads = undefined;
    this.activeFacetConfig = null;
    this.migrationNeedsResume = undefined;
    await this.ctx.storage.deleteAll();
  }
}
