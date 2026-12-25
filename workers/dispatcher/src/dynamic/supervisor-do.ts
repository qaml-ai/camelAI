/**
 * TenantObjectSupervisorDO — 1:1 sharded SQLite Durable Object hosting a single
 * `"main"` Facet per tenant object.
 *
 * Isolation properties:
 * - Each tenant DO instance gets its own 10 GB SQLite DB (inside the `"main"` Facet),
 *   its own 128 MB isolate memory budget, and independent hibernation.
 * - Supervisor metadata (daily quota state, alarm counters) lives in
 *   the parent supervisor DO's KV storage — completely unreachable by user SQLite code.
 * - Native `alarm()` on the supervisor wakes the `"main"` Facet (`workerd` #6810 workaround).
 * - WebSocket upgrades pass straight through `facet.fetch(request)` with zero proxying.
 */

import { DurableObject } from 'cloudflare:workers';
import { mintDoRpcCapability } from '../../../../src/lib/do-rpc-capability';
import type { OrgDO } from '../../../main/src/auth';
import type { DynamicServiceBroker } from '../../../main/src/dynamic-service-broker';
import type { UserAppCostControlsEnv } from '../../../main/src/user-app-cost-controls-policy';
import {
  appStorageInstanceId,
  dynamicDoAliasKey,
  type AppQuotaTier,
  type DynamicWorkerBundleRecord,
} from '../../../main/src/dynamic-worker-registry';
import {
  awaitRpc, disposeRpcResource, forwardRpcResult, forwardRpcStream, toBrokeredFailure, unwrapRpcOutcome, type BrokerInvokeOptions,
} from '../../../main/src/rpc-result';
import { getWorkerAccessInfo, isUsageGuardBlocked, type WorkerAccessInfo } from '../access-control';
import {
  isDynamicLogsTailEnabled,
  loadDynamicBundleRecord,
  loadDynamicEnvOverlay,
  loadDynamicUserWorker,
  type DynamicRuntimeExports,
} from './bundle-store';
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
import { dynamicWorkerCpuMs } from './cpu-policy';
import { hasPersistedNameLookupMarker, lookupImportedNameHex, type PersistedNameLookupEnv } from './persisted-name-lookup';

const META_IDENTITY_KEY = '__chiridion_meta:identity';
const META_MIGRATION_KEY = '__chiridion_meta:migration';
const META_TENANT_SERVED_KEY = '__chiridion_meta:tenant_served';
const META_TENANT_ACTIVITY_KEY = '__chiridion_meta:tenant_activity';
const META_REGISTRY_MISS_SINCE_KEY = '__chiridion_meta:registry_miss_since';
const REGISTRY_MISS_GRACE_MS = 10 * 60_000;
const REGISTRY_MISS_RECHECK_MS = 60_000;
// Completed imports may have placed their main facet at a different physical
// address. These immutable records are data-format compatibility, not migration
// control: no new aliases are discovered, claimed, or written here.
const PERSISTED_HEX_ROUTE_KEY = '__chiridion_meta:hex_route';
const PERSISTED_NAMED_ROUTE_KEY = '__chiridion_meta:legacy_route';
interface PersistedFacetRoute { objectId: string; hexId?: string }
type FacetStatus = 'complete' | 'unused' | 'incomplete';

function canonicalFacetObjectId(objectId: string): string {
  return /^[0-9a-f]{64}$/i.test(objectId) ? objectId.toLowerCase() : objectId;
}

// Historical operator imports sometimes used the bare name as a storage
// address. Empty names and IDs reserved for other objects were never candidates.
function legacyBareCandidate(objectId: string): string | undefined {
  const bare = objectId.slice(5);
  if (!bare || /^(?:name:|unique:)/.test(bare) || /^[0-9a-f]{64}$/i.test(bare)) return;
  return bare;
}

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

export interface SupervisorIdentity {
  supervisorKey: string;
  dispatchScriptName: string;
  appInstanceId?: string;
  className: string;
  objectId: string;
  bundleR2Key?: string;
  quotaTier?: AppQuotaTier;
  envVersion?: number;
}

export function tenantSupervisorKey(
  dispatchScriptName: string,
  className: string,
  objectId: string,
  appInstanceId?: string,
): string {
  const app = appInstanceId ? `${dispatchScriptName}@${appInstanceId}` : dispatchScriptName;
  return `${app}:${className}:${objectId}`;
}

export interface SupervisorEnv extends AppTierQuotaEnv, PersistedNameLookupEnv, UserAppCostControlsEnv {
  DO_RPC_CAPABILITY_KEY?: string;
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
  TOKEN_SIGNING_SECRET?: string;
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
  /** Current registry metadata, with bundle and quota defaults applied. */
  accessInfo: WorkerAccessInfo;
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

export class TenantObjectSupervisorDO extends DurableObject<SupervisorEnv> {
  private static readonly ACTIVITY_PERSIST_INTERVAL_MS = 60_000;
  private identityCache: SupervisorIdentity | null = null;
  private quotaCache: PersistedShardQuotaState | null = null;
  private lastTenantServedAt?: number;
  private lastTenantWriteAt?: number;
  private lastServedPersistedAt?: number;
  private lastWritePersistedAt?: number;
  private lastQuotaPersistAt = 0;
  private unsavedQuotaRowsRead = 0;
  private unsavedQuotaRowsWritten = 0;
  private appQuotaLocal?: AppQuotaLocal;
  private quotaObservations?: { day: number; reasons: Set<string> };
  private activeBundleMeta: BundleMeta | null = null;
  private bundleReads?: Map<string, BundleRead>;
  private bundleLoads?: Map<string, Promise<DynamicWorkerBundleRecord | null>>;
  private activeFacetConfig: { key: string; missingBundle?: WorkerBundleNotFoundError } | null = null;
  /** Bumped whenever the tenant sets or deletes its alarm; a registry-miss retry only stands in for an unchanged one. */
  private tenantAlarmRevision = 0;

  readPersistedFacetRoute(): PersistedFacetRoute | null {
    const route = this.ctx.storage.kv.get<PersistedFacetRoute>(PERSISTED_HEX_ROUTE_KEY)
      ?? this.ctx.storage.kv.get<PersistedFacetRoute>(PERSISTED_NAMED_ROUTE_KEY);
    if (!route) return null;
    if (typeof route.objectId !== 'string' || !route.objectId ||
        (route.hexId !== undefined && !/^[0-9a-f]{64}$/i.test(route.hexId))) {
      throw new Error('Invalid persisted Dynamic Worker facet address');
    }
    return { objectId: canonicalFacetObjectId(route.objectId), ...(route.hexId ? { hexId: route.hexId.toLowerCase() } : {}) };
  }

  hasPersistedFacetState(): boolean {
    if (this.ctx.storage.kv.get('__chiridion_migration_checkpoint') !== undefined) return false;
    const state = this.ctx.storage.kv.get<{ status?: string }>(META_MIGRATION_KEY);
    return state?.status === 'migrated' || state?.status === 'empty' || state?.status === 'native';
  }

  // A missing completion flag alone does not mean that this address is free.
  readPersistedFacetStatus(): FacetStatus {
    if (this.hasPersistedFacetState()) return 'complete';
    const kv = this.ctx.storage.kv;
    const occupied = [
      META_MIGRATION_KEY, PERSISTED_HEX_ROUTE_KEY, PERSISTED_NAMED_ROUTE_KEY, META_TENANT_SERVED_KEY, META_TENANT_ACTIVITY_KEY,
      '__chiridion_migration_checkpoint', '__chiridion_migration_verification', '__chiridion_migration_alarm_hold',
      '__chiridion_migration_alarm_cancelled', '__chiridion_meta:conflict_hold',
    ].some(key => kv.get(key) !== undefined);
    return occupied ? 'incomplete' : 'unused';
  }

  private assertPersistedFacetComplete(): void {
    const state = this.ctx.storage.kv.get<{ status?: string }>(META_MIGRATION_KEY);
    if (state?.status === 'in_progress' || this.ctx.storage.kv.get('__chiridion_migration_checkpoint') !== undefined) {
      throw new Error('Dynamic Worker facet import is incomplete');
    }
  }

  private facetPeer(identity: SupervisorIdentity, objectId: string): DurableObjectStub<TenantObjectSupervisorDO> {
    const namespace = this.env.TENANT_DO_SUPERVISOR;
    if (!namespace) throw new Error('TENANT_DO_SUPERVISOR is required for persisted facet addresses');
    const key = tenantSupervisorKey(identity.dispatchScriptName, identity.className, objectId, identity.appInstanceId);
    return namespace.get(namespace.idFromName(key));
  }

  private async readPeerFacetRoute(identity: SupervisorIdentity, objectId: string): Promise<PersistedFacetRoute | null> {
    if (objectId === identity.objectId) return this.readPersistedFacetRoute();
    const peer = this.facetPeer(identity, objectId);
    try {
      return await forwardRpcResult(this.ctx, peer.readPersistedFacetRoute());
    } finally {
      disposeRpcResource(peer);
    }
  }

  private async readPeerFacetStatus(identity: SupervisorIdentity, objectId: string): Promise<FacetStatus> {
    if (objectId === identity.objectId) return this.readPersistedFacetStatus();
    const peer = this.facetPeer(identity, objectId);
    try {
      return await forwardRpcResult(this.ctx, peer.readPersistedFacetStatus());
    } finally {
      disposeRpcResource(peer);
    }
  }

  private async resolveImportedName(identity: SupervisorIdentity, allowNewName: boolean): Promise<string> {
    const { dispatchScriptName, className, objectId } = identity;
    if (identity.appInstanceId || !objectId.startsWith('name:') ||
        !await hasPersistedNameLookupMarker(this.env, dispatchScriptName)) return objectId;
    const hexId = await lookupImportedNameHex(this.env, dispatchScriptName, className, objectId);
    const coordinator = await this.readPeerFacetRoute(identity, hexId);
    const alias = coordinator ? null : await this.env.APP_KV.get(dynamicDoAliasKey(dispatchScriptName, className, hexId));
    const destination = canonicalFacetObjectId(coordinator?.objectId ?? alias ?? hexId);
    const status = await this.readPeerFacetStatus(identity, destination);
    if (status === 'complete') return destination;

    // resolve-id computes a hex for every name. A dangling route or partial
    // import must never be mistaken for a brand-new name.
    const refusal = new Error('Imported app name has no completed Dynamic Worker facet');
    const { MAIN_APP_BROKER: broker, TENANT_DO_SUPERVISOR: supervisors } = this.env;
    if (!allowNewName || coordinator || alias !== null || status !== 'unused' || !broker || !supervisors) throw refusal;

    // HTTP headers can trim the name. Only persist proof on the exact physical
    // supervisor whose name the shim resolved.
    const key = tenantSupervisorKey(dispatchScriptName, className, objectId);
    if (key !== identity.supervisorKey || !this.ctx.id.equals(supervisors.idFromName(key))) throw refusal;
    const native = () => this.ctx.storage.kv.get<{ status: string }>(META_MIGRATION_KEY)?.status === 'native';
    if (native()) return objectId;
    if (this.readPersistedFacetStatus() !== 'unused') throw refusal;

    const capability = await mintDoRpcCapability(this.env, 'DynamicServiceBroker.isImportedObjectAbsent');
    const absent = await awaitRpc(broker.isImportedObjectAbsent(dispatchScriptName, className, hexId, capability));
    if (absent !== true) throw refusal;
    const bare = legacyBareCandidate(objectId);
    if (bare && await this.readPeerFacetStatus(identity, bare) !== 'unused') throw refusal;
    if (await this.readPeerFacetStatus(identity, hexId) !== 'unused') throw refusal;

    // Concurrent first requests converge without overwriting state.
    if (native()) return objectId;
    if (this.readPersistedFacetStatus() !== 'unused') throw refusal;
    this.ctx.storage.kv.put(META_MIGRATION_KEY, { status: 'native' });
    return objectId;
  }

  private async resolvePersistedFacetIdentity(identity: SupervisorIdentity, allowNewName = false): Promise<SupervisorIdentity> {
    // Import routes belong to the legacy app that owned this name.
    if (identity.appInstanceId) return identity;
    let objectId = canonicalFacetObjectId(identity.objectId);
    const visited = new Set<string>();
    for (;;) {
      if (visited.has(objectId)) throw new Error('Persisted Dynamic Worker facet address cycle');
      visited.add(objectId);
      let route = await this.readPeerFacetRoute(identity, objectId);
      if (!route && objectId === identity.objectId && objectId.startsWith('name:')) {
        const state = this.ctx.storage.kv.get<{ status?: string; legacyHexId?: string }>(META_MIGRATION_KEY);
        if (state?.status === 'native') break;
        if (state?.legacyHexId) {
          // Named imports already own a physical facet; consult a later persisted
          // coordinator election without needing the source namespace.
          route = { objectId, hexId: state.legacyHexId.toLowerCase() };
        } else {
          route = { objectId: await this.resolveImportedName(identity, allowNewName) };
        }
      }
      if (!route) break;
      // A completed conflict election changes the coordinator, while old named
      // records and APP_KV aliases can still point at the previous destination.
      const coordinator = route.hexId ? await this.readPeerFacetRoute(identity, route.hexId) : null;
      const destination = coordinator?.objectId ?? route.objectId;
      if (destination === objectId) break;
      objectId = destination;
    }
    return objectId === identity.objectId ? identity : {
      ...identity, objectId,
      supervisorKey: tenantSupervisorKey(identity.dispatchScriptName, identity.className, objectId),
    };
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

  private clearRegistryMissSince(): void {
    if (this.ctx.storage.kv.get(META_REGISTRY_MISS_SINCE_KEY) !== undefined) {
      this.ctx.storage.kv.delete(META_REGISTRY_MISS_SINCE_KEY);
    }
  }

  private async resolveAppAndBundle<T>(
    identity: SupervisorIdentity,
    run: (app: ResolvedApp) => Promise<T>,
    onMissing: () => T,
    source?: 'alarm',
  ): Promise<T> {
    const alarmRevision = this.tenantAlarmRevision;
    const accessInfo = await getWorkerAccessInfo(this.env.APP_KV, identity.dispatchScriptName);
    // An old object's alarm must never run replacement code against its storage.
    if (!accessInfo || appStorageInstanceId(accessInfo) !== identity.appInstanceId) {
      // The tenant may have set or deleted its alarm during the registry read.
      if (source === 'alarm' && alarmRevision === this.tenantAlarmRevision && await this.ctx.storage.getAlarm() === null) {
        const now = Date.now();
        const since = this.ctx.storage.kv.get<number>(META_REGISTRY_MISS_SINCE_KEY);
        if (now - (since ?? now) < REGISTRY_MISS_GRACE_MS) {
          if (since === undefined) this.ctx.storage.kv.put(META_REGISTRY_MISS_SINCE_KEY, now);
          await this.ctx.storage.setAlarm(now + REGISTRY_MISS_RECHECK_MS);
        } else {
          this.ctx.storage.kv.delete(META_REGISTRY_MISS_SINCE_KEY);
        }
      }
      return onMissing();
    }
    if (source === 'alarm') this.clearRegistryMissSince();
    // KV is the deploy's source of truth for which bundle an app runs. The identity's key
    // is what the calling isolate was booted from (or what a request last reported) and
    // is only a fallback for records without one (local runs): a DO
    // that is woken by alarms alone never sees another request header, so pinning its
    // stored key here would keep it on the pre-redeploy bundle indefinitely.
    const effectiveBundleKey = accessInfo.bundle_r2_key || identity.bundleR2Key;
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
    accessInfo: WorkerAccessInfo,
    bundleMeta: BundleMeta,
  ): ResolvedApp {
    const quotaTier = resolveAppQuotaTier(accessInfo.quota_tier, this.env, identity.dispatchScriptName, accessInfo.org_slug ?? bundleMeta.orgSlug);
    const effectiveAccess: WorkerAccessInfo = {
      ...accessInfo,
      runtime_mode: 'dynamic',
      bundle_r2_key: bundleMeta.bundleR2Key,
      quota_tier: quotaTier,
      ...(identity.envVersion !== undefined ? { env_version: identity.envVersion } : {}),
    };
    return {
      accessInfo: effectiveAccess,
      bundleMeta,
      quotaTier,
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

  private recordTenantAdmission(): void {
    if (this.ctx.storage.kv.get(META_TENANT_SERVED_KEY) !== true) {
      this.ctx.storage.kv.put(META_TENANT_SERVED_KEY, true);
    }
    const now = Date.now();
    this.lastTenantServedAt = now;
    if (this.lastServedPersistedAt === undefined) {
      const existing = this.ctx.storage.kv.get<{ lastTenantServedAt?: number; lastTenantWriteAt?: number }>(META_TENANT_ACTIVITY_KEY);
      if (typeof existing?.lastTenantServedAt === 'number') this.lastServedPersistedAt = existing.lastTenantServedAt;
      if (typeof existing?.lastTenantWriteAt === 'number') this.lastWritePersistedAt = Math.max(this.lastWritePersistedAt ?? 0, existing.lastTenantWriteAt);
    }
    if (this.lastServedPersistedAt === undefined || now - this.lastServedPersistedAt >= TenantObjectSupervisorDO.ACTIVITY_PERSIST_INTERVAL_MS) {
      const activity = this.ctx.storage.kv.get<{ lastTenantServedAt?: number; lastTenantWriteAt?: number }>(META_TENANT_ACTIVITY_KEY) ?? {};
      this.ctx.storage.kv.put(META_TENANT_ACTIVITY_KEY, {
        ...activity,
        lastTenantServedAt: now,
        ...(this.lastTenantWriteAt ? { lastTenantWriteAt: Math.max(activity.lastTenantWriteAt ?? 0, this.lastTenantWriteAt) } : {}),
      });
      this.lastServedPersistedAt = now;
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
    const loader = this.env.USER_APP_LOADER;
    if (!loader) {
      throw new Error('USER_APP_LOADER binding is not configured on dispatcher');
    }

    const [{ vars, envHash }, enableLogsTail] = await Promise.all([
      loadDynamicEnvOverlay(this.env, bundleMeta, accessInfo.env_version, accessInfo.app_instance_id ?? null),
      isDynamicLogsTailEnabled(this.env, bundleMeta),
    ]);

    const cpuMs = dynamicWorkerCpuMs(this.env, identity.dispatchScriptName);
    const cpuSuffix = cpuMs === undefined ? '' : `:cpu${cpuMs}`;
    const nextFacetBundleKey = `${bundleMeta.bundleR2Key}:${bundleMeta.bundleSha}:${envHash}:${quotaPolicyKey(quotaTier, this.env, identity.dispatchScriptName, accessInfo.org_slug)}:${enableLogsTail ? '1' : '0'}${cpuSuffix}`;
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
          observability: this.env,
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
          quotaLimits: quotaLimitsForTier(quotaTier, this.env, identity.dispatchScriptName, accessInfo.org_slug),
          observedQuotaLimits: observedQuotaLimitsForTier(quotaTier, this.env, identity.dispatchScriptName, accessInfo.org_slug),
          dailyQuotaDay: quotaState.dayBucket,
          supervisorKey: identity.supervisorKey,
          appInstanceId: identity.appInstanceId,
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
        if (this.lastWritePersistedAt === undefined) {
          const existing = this.ctx.storage.kv.get<{ lastTenantServedAt?: number; lastTenantWriteAt?: number }>(META_TENANT_ACTIVITY_KEY);
          if (typeof existing?.lastTenantWriteAt === 'number') this.lastWritePersistedAt = existing.lastTenantWriteAt;
          if (typeof existing?.lastTenantServedAt === 'number') this.lastServedPersistedAt = Math.max(this.lastServedPersistedAt ?? 0, existing.lastTenantServedAt);
        }
        if (this.lastWritePersistedAt === undefined || now - this.lastWritePersistedAt >= TenantObjectSupervisorDO.ACTIVITY_PERSIST_INTERVAL_MS) {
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

  async fetch(request: Request): Promise<Response> {
    const startedAt = Date.now();
    const dispatchScriptName = request.headers.get('x-chiridion-app-id')?.trim();
    const appInstanceId = request.headers.get('x-chiridion-app-instance')?.trim() || undefined;
    const className = request.headers.get('x-chiridion-do-class')?.trim();
    const objectId = request.headers.get('x-chiridion-do-id')?.trim();
    const bundleR2Key = request.headers.get('x-chiridion-bundle-key')?.trim() || undefined;
    const quotaTierHeader = request.headers.get('x-chiridion-quota-tier')?.trim() as AppQuotaTier | undefined;
    const supervisorKey =
      request.headers.get('x-chiridion-supervisor-key')?.trim() ||
      (dispatchScriptName && className && objectId
        ? tenantSupervisorKey(dispatchScriptName, className, objectId, appInstanceId)
        : undefined);

    const identity = await this.ensureIdentity(
      dispatchScriptName && className && objectId && supervisorKey
        ? {
            supervisorKey,
            dispatchScriptName,
            appInstanceId,
            className,
            objectId,
            ...(bundleR2Key ? { bundleR2Key } : {}),
            ...(quotaTierHeader ? { quotaTier: quotaTierHeader } : {}),
          }
        : undefined,
    );
    if (!identity) {
      return new Response('Missing Durable Object supervisor identity', { status: 400 });
    }
    const target = await this.resolvePersistedFacetIdentity(identity, true);
    if (target !== identity) {
      const headers = new Headers(request.headers);
      headers.set('x-chiridion-do-id', target.objectId);
      headers.set('x-chiridion-supervisor-key', target.supervisorKey);
      const response = await this.facetPeer(identity, target.objectId).fetch(new Request(request, { headers }));
      return response.body && response.status !== 101 && !response.webSocket
        ? new Response(forwardRpcStream(this.ctx, response.body), response) : response;
    }

    this.assertPersistedFacetComplete();

    return this.resolveAppAndBundle(identity, async ({ accessInfo, bundleMeta, quotaTier }) => {
      if (isUsageGuardBlocked(accessInfo)) return suspendedByUsageGuardResponse();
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
      cleanHeaders.delete('x-chiridion-app-instance');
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

      this.recordTenantAdmission();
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
    options?: BrokerInvokeOptions,
  ): Promise<unknown> {
    try {
      const value = await this.runRpcCall(identityInput, method, args);
      return options?.errorsAsValues ? { ok: true, value } : value;
    } catch (error) {
      if (options?.errorsAsValues) return { ok: false, error: toBrokeredFailure(error) };
      throw error;
    }
  }

  private async runRpcCall(
    identityInput: SupervisorIdentity,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    if (typeof method !== 'string' || method.startsWith('__chiridion')) {
      throw new Error('Disallowed Durable Object RPC method');
    }
    const startedAt = Date.now();
    const identity = await this.ensureIdentity(identityInput);
    if (!identity) throw new Error('Missing Durable Object supervisor identity');
    const target = await this.resolvePersistedFacetIdentity(identity, true);
    if (target !== identity) {
      const peer = this.facetPeer(identity, target.objectId);
      try {
        return await forwardRpcResult(this.ctx, peer.rpcCall(target, method, args, { errorsAsValues: true }), unwrapRpcOutcome);
      } finally {
        disposeRpcResource(peer);
      }
    }

    this.assertPersistedFacetComplete();

    return this.resolveAppAndBundle(identity, async ({ accessInfo, bundleMeta, quotaTier }) => {
      if (isUsageGuardBlocked(accessInfo)) throw new Error(USAGE_GUARD_SUSPENDED_MESSAGE);
      const quotaState = await this.loadQuotaState();
      const preCheck = await this.checkShardLimits(identity, accessInfo.org_id, quotaTier, quotaState);
      if (!preCheck.allowed) {
        throw new Error(quotaExceededMessage(quotaTier, preCheck.reason));
      }
      const appTrip = await this.enforceAppLimit(identity, accessInfo.org_id, quotaTier);
      if (appTrip) throw new Error(quotaExceededMessage(quotaTier, appTrip.reason));

      this.recordTenantAdmission();
      return this.withMainFacet(identity, accessInfo, bundleMeta, quotaTier, quotaState, async (facet) => {
        try {
          const result = await forwardRpcResult(this.ctx, facet.__chiridionCallMethod(method, args));
          await this.flushFacetMetrics(
            facet,
            identity,
            accessInfo.org_id,
            quotaTier,
            'do_rpc',
            startedAt,
          );
          return result;
        } catch (error) {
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
          throw error;
        }
      });
    }, () => {
      throw new Error(`Worker bundle not found: ${identity.dispatchScriptName}`);
    });
  }

  async alarm(): Promise<void> {
    const startedAt = Date.now();
    const identity = await this.ensureIdentity();
    if (!identity || await this.resolvePersistedFacetIdentity(identity) !== identity) return;
    this.assertPersistedFacetComplete();

    return this.resolveAppAndBundle(identity, async ({ accessInfo, bundleMeta, quotaTier }) => {
      if (isUsageGuardBlocked(accessInfo)) {
        // The tenant handler must not run, and nothing else re-arms a
        // self-rescheduling alarm chain: poll until the suspension is lifted.
        await this.ctx.storage.setAlarm(Date.now() + USAGE_GUARD_ALARM_RECHECK_MS);
        return;
      }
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
      // Gated wakeups (quota or the deferred re-arm itself) do not.
      quotaState.alarmsFired += 1;
      await this.saveQuotaState(quotaState);

      this.recordTenantAdmission();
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
    }, () => undefined, 'alarm');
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
    const now = Date.now();
    const identity = await this.ensureIdentity();
    if (identity && await this.resolvePersistedFacetIdentity(identity) !== identity) {
      throw new Error('Dynamic Worker facet address has moved');
    }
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
    // Only a set that took effect replaces the chain: a pending retry sees it through getAlarm() meanwhile.
    this.tenantAlarmRevision += 1;
    this.clearRegistryMissSince();
  }

  async getFacetAlarm(options?: DurableObjectGetAlarmOptions): Promise<number | null> {
    return this.ctx.storage.getAlarm(options);
  }

  async deleteFacetAlarm(options?: DurableObjectSetAlarmOptions): Promise<void> {
    const identity = await this.ensureIdentity();
    if (identity && await this.resolvePersistedFacetIdentity(identity) !== identity) {
      throw new Error('Dynamic Worker facet address has moved');
    }
    // Before the delete: getAlarm() can't tell an explicit delete from ordinary delivery.
    this.tenantAlarmRevision += 1;
    this.clearRegistryMissSince();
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
    this.lastServedPersistedAt = undefined;
    this.lastWritePersistedAt = undefined;
    this.lastQuotaPersistAt = 0;
    this.unsavedQuotaRowsRead = 0;
    this.unsavedQuotaRowsWritten = 0;
    this.appQuotaLocal = undefined;
    this.activeBundleMeta = null;
    this.bundleReads = undefined;
    this.bundleLoads = undefined;
    this.activeFacetConfig = null;
    await this.ctx.storage.deleteAll();
  }
}
