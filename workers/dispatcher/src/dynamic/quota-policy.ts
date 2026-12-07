/**
 * Tiered quota policy, synchronous shard quota tracking, and Analytics Engine
 * telemetry emission for hosted Dynamic Workers.
 */

import type { AppQuotaTier } from '../../../main/src/dynamic-worker-registry';
import type { AppQuotaDO } from './app-quota-do';

export const UTC_DAY_MS = 86_400_000;

export interface ShardQuotaLimits {
  maxRowsWrittenPerDay: number;
  maxRowsReadPerDay: number;
  maxRowsWrittenPerEvent: number;
  maxRowsReadPerEvent: number;
  maxDbSizeBytes: number;
  maxSubrequestsPerRequest: number;
  maxDoHopsPerRequest: number;
  alarmMinIntervalMs: number;
  alarmDailyBudget: number;
  /**
   * Durable Object awake time per app per UTC day, summed over the app's
   * objects (always-on cap). Measured by the supervisor: the gap between two
   * admissions (request, RPC or alarm) counts as awake when it is at most
   * ACTIVE_GAP_MAX_MS, so an alarm loop or a gateway kept alive by alarms
   * every minute is awake 24 h a day, while a poller every 5 minutes is not.
   */
  maxActiveMsPerDay: number;
}

const HOUR_MS = 3_600_000;
/** Admissions closer together than this keep an object awake in between (about the DO idle-eviction window). */
export const ACTIVE_GAP_MAX_MS = 120_000;

export const QUOTA_LIMITS_BY_TIER: Record<Exclude<AppQuotaTier, 'exempt'>, ShardQuotaLimits> = {
  free: {
    maxRowsWrittenPerDay: 100_000,
    maxRowsReadPerDay: 25_000_000,
    maxRowsWrittenPerEvent: 10_000,
    maxRowsReadPerEvent: 500_000,
    maxDbSizeBytes: 500 * 1024 * 1024, // 500 MiB
    maxSubrequestsPerRequest: 200,
    maxDoHopsPerRequest: 64,
    alarmMinIntervalMs: 30_000,
    alarmDailyBudget: 3_000,
    maxActiveMsPerDay: 2 * HOUR_MS,
  },
  starter: {
    maxRowsWrittenPerDay: 500_000,
    maxRowsReadPerDay: 125_000_000,
    maxRowsWrittenPerEvent: 50_000,
    maxRowsReadPerEvent: 2_500_000,
    maxDbSizeBytes: 1 * 1024 * 1024 * 1024, // 1 GiB
    maxSubrequestsPerRequest: 500,
    maxDoHopsPerRequest: 96,
    alarmMinIntervalMs: 15_000,
    alarmDailyBudget: 6_000,
    maxActiveMsPerDay: 48 * HOUR_MS,
  },
  pro: {
    maxRowsWrittenPerDay: 2_000_000,
    maxRowsReadPerDay: 500_000_000,
    maxRowsWrittenPerEvent: 200_000,
    maxRowsReadPerEvent: 10_000_000,
    maxDbSizeBytes: 4 * 1024 * 1024 * 1024, // 4 GiB
    maxSubrequestsPerRequest: 1_000,
    maxDoHopsPerRequest: 128,
    alarmMinIntervalMs: 10_000,
    alarmDailyBudget: 10_000,
    maxActiveMsPerDay: 120 * HOUR_MS,
  },
  // Enterprise tier: 100x Free limits +
  // 8 GiB SQLite DB cap so high-volume enterprise analytics & DO workloads run
  // with full real-time visibility and zero disruption.
  enterprise: {
    maxRowsWrittenPerDay: 10_000_000,
    maxRowsReadPerDay: 2_500_000_000,
    maxRowsWrittenPerEvent: 1_000_000,
    maxRowsReadPerEvent: 50_000_000,
    maxDbSizeBytes: 8 * 1024 * 1024 * 1024, // 8 GiB
    maxSubrequestsPerRequest: 5_000,
    maxDoHopsPerRequest: 512,
    alarmMinIntervalMs: 5_000,
    alarmDailyBudget: 50_000,
    maxActiveMsPerDay: 480 * HOUR_MS,
  },
};

/** Noncanonical or missing metadata must never silently select the Free plan. */
export function resolveQuotaTier(tier: string | undefined): AppQuotaTier {
  if (typeof tier !== 'string') return 'exempt';
  const normalized = tier.trim().toLowerCase();
  if (normalized !== tier) return 'exempt';
  if (normalized === 'free' || normalized === 'starter' || normalized === 'pro' || normalized === 'enterprise') return normalized;
  return 'exempt';
}

/** Existing runaway safety caps apply independently of tier observation/enforcement mode. */
export const RUNAWAY_DAILY_ROWS_WRITTEN = 25_000_000;
export const RUNAWAY_DAILY_ROWS_READ = 25_000_000_000;
export const APP_QUOTA_ENFORCEMENT = true;

/** Ops alert (never a block) when one app's estimated daily cost passes this, for every tier including exempt. */
export const APP_USAGE_ALERT_USD_PER_DAY = 5;
const USD_PER_MILLION_ROWS_WRITTEN = 1;
const USD_PER_MILLION_ROWS_READ = 0.001;

export function estimateAppUsageCostUsd(rowsRead: number, rowsWritten: number): number {
  return (rowsWritten / 1_000_000) * USD_PER_MILLION_ROWS_WRITTEN + (rowsRead / 1_000_000) * USD_PER_MILLION_ROWS_READ;
}

export interface AppTierQuotaEnv {
  APP_TIER_QUOTA_MODE?: string;
  APP_TIER_QUOTA_ENFORCE_LIMITS?: string;
  APP_QUOTA_PROTECTED_ORG_SLUGS?: string;
  /**
   * Per-org overrides, comma separated `slug=value`: `exempt` (no tier limits
   * and no protected ceiling) or `<N>x` (app-level daily limits and the usage
   * guard's thresholds multiplied by N). See APP_LIMITS.md.
   */
  APP_QUOTA_ORG_OVERRIDES?: string;
  /**
   * `enforce` blocks protected apps at the ceiling; anything else (the default)
   * only records would_block observations for them. Independent of
   * APP_TIER_QUOTA_MODE so turning the ceiling on is its own decision.
   */
  APP_PROTECTED_CEILING_MODE?: string;
  APP_QUOTA?: DurableObjectNamespace<AppQuotaDO>;
  APP_USAGE_AE?: AnalyticsEngineDataset;
}

export const QUOTA_LIMIT_FIELDS = {
  daily_rows_written: 'maxRowsWrittenPerDay',
  daily_rows_read: 'maxRowsReadPerDay',
  event_rows_written: 'maxRowsWrittenPerEvent',
  event_rows_read: 'maxRowsReadPerEvent',
  db_size_bytes: 'maxDbSizeBytes',
  subrequests: 'maxSubrequestsPerRequest',
  do_hops: 'maxDoHopsPerRequest',
  alarm_interval: 'alarmMinIntervalMs',
  daily_alarms: 'alarmDailyBudget',
  active_hours: 'maxActiveMsPerDay',
} as const satisfies Record<string, keyof ShardQuotaLimits>;
export type QuotaLimitName = keyof typeof QUOTA_LIMIT_FIELDS;

/** Read the binding on each call: a bindings-only update can reuse the isolate. */
export function tierQuotasEnforced(env: AppTierQuotaEnv = {}): boolean {
  return env.APP_TIER_QUOTA_MODE === 'enforce';
}

export function canonicalQuotaLimit(reason: string): string {
  return reason.startsWith('app_') ? reason.slice(4) : reason;
}

export function quotaLimitEnforced(reason: string, env: AppTierQuotaEnv = {}): boolean {
  if (!tierQuotasEnforced(env)) return false;
  const name = canonicalQuotaLimit(reason);
  return Object.hasOwn(QUOTA_LIMIT_FIELDS, name)
    && (env.APP_TIER_QUOTA_ENFORCE_LIMITS ?? '').split(',').some((item) => item.trim() === name);
}

export function isQuotaExemptTier(tier: AppQuotaTier): boolean {
  return tier === 'enterprise' || tier === 'exempt';
}

export function isProtectedQuotaApp(env: AppTierQuotaEnv, dispatchScriptName?: string, orgSlug?: string): boolean {
  const slugs = appSlugs(dispatchScriptName, orgSlug);
  return (env.APP_QUOTA_PROTECTED_ORG_SLUGS ?? '').split(',').some((entry) => slugs.includes(entry.trim().toLowerCase()));
}

function appSlugs(dispatchScriptName?: string, orgSlug?: string): string[] {
  const separator = dispatchScriptName?.lastIndexOf('--') ?? -1;
  const scriptSlug = separator < 0 ? undefined : dispatchScriptName?.slice(separator + 2);
  return [orgSlug, scriptSlug].filter((slug): slug is string => Boolean(slug)).map((slug) => slug.toLowerCase());
}

export type OrgQuotaOverride = { kind: 'exempt' } | { kind: 'multiplier'; factor: number };

/** The per-org override for this app, or null. Unparseable entries are ignored (and never widen limits). */
export function orgQuotaOverride(env: AppTierQuotaEnv, dispatchScriptName?: string, orgSlug?: string): OrgQuotaOverride | null {
  const slugs = appSlugs(dispatchScriptName, orgSlug);
  if (slugs.length === 0) return null;
  for (const entry of (env.APP_QUOTA_ORG_OVERRIDES ?? '').split(',')) {
    const [slug, value] = entry.split('=').map((part) => part?.trim().toLowerCase());
    if (!slug || !value || !slugs.includes(slug)) continue;
    if (value === 'exempt') return { kind: 'exempt' };
    const factor = /^(\d+(?:\.\d+)?)x$/.exec(value)?.[1];
    if (factor && Number(factor) > 0) return { kind: 'multiplier', factor: Number(factor) };
  }
  return null;
}

export function resolveAppQuotaTier(tier: string | undefined, env: AppTierQuotaEnv = {}, dispatchScriptName?: string, orgSlug?: string): AppQuotaTier {
  if (isProtectedQuotaApp(env, dispatchScriptName, orgSlug)) return 'exempt';
  if (orgQuotaOverride(env, dispatchScriptName, orgSlug)?.kind === 'exempt') return 'exempt';
  return resolveQuotaTier(tier);
}

/** Protected orgs are exempt from tier limits but stay under this multiple of the Enterprise tier (ceiling). */
export const PROTECTED_CEILING_FACTOR = 10;

function scaleLimits(limits: ShardQuotaLimits, factor: number): ShardQuotaLimits {
  const scaled = { ...limits };
  for (const key of Object.keys(scaled) as Array<keyof ShardQuotaLimits>) {
    scaled[key] = key === 'alarmMinIntervalMs' ? Math.floor(limits[key] / factor) : Math.floor(limits[key] * factor);
  }
  return scaled;
}

/**
 * App-level daily limits enforced through AppQuotaDO (rows read and written
 * per day, always-on hours). Unlike the per-request and per-shard limits:
 * - protected orgs get a hard ceiling of PROTECTED_CEILING_FACTOR x Enterprise;
 * - an `Nx` org override multiplies the tier's limits (Enterprise when the
 *   tier itself is unlimited);
 * - an `exempt` override, Enterprise and unknown tiers stay unlimited.
 */
export function appLevelQuotaLimits(tier: string | undefined, env: AppTierQuotaEnv = {}, dispatchScriptName?: string, orgSlug?: string): ShardQuotaLimits | null {
  const override = orgQuotaOverride(env, dispatchScriptName, orgSlug);
  if (override?.kind === 'exempt') return null;
  const base = resolveQuotaTier(tier);
  if (isProtectedQuotaApp(env, dispatchScriptName, orgSlug)) {
    return scaleLimits(QUOTA_LIMITS_BY_TIER.enterprise, PROTECTED_CEILING_FACTOR * (override?.factor ?? 1));
  }
  if (override?.kind === 'multiplier') {
    return scaleLimits(QUOTA_LIMITS_BY_TIER[isQuotaExemptTier(base) ? 'enterprise' : base as 'free' | 'starter' | 'pro'], override.factor);
  }
  return isQuotaExemptTier(base) ? null : QUOTA_LIMITS_BY_TIER[base as 'free' | 'starter' | 'pro'];
}

/** Limits used for observations, even when none have been enabled for enforcement. */
export function observedQuotaLimitsForTier(tier: string | undefined, env: AppTierQuotaEnv = {}, dispatchScriptName?: string, orgSlug?: string): ShardQuotaLimits | null {
  const resolved = resolveAppQuotaTier(tier, env, dispatchScriptName, orgSlug);
  return isQuotaExemptTier(resolved) ? null : QUOTA_LIMITS_BY_TIER[resolved as 'free' | 'starter' | 'pro'];
}

/** Zero disables an individual gate. An empty allowlist never enforces anything. */
export function quotaLimitsForTier(tier: string | undefined, env: AppTierQuotaEnv = {}, dispatchScriptName?: string, orgSlug?: string): ShardQuotaLimits | null {
  const observed = observedQuotaLimitsForTier(tier, env, dispatchScriptName, orgSlug);
  if (!observed) return null;
  const limits = { ...observed };
  let enabled = false;
  for (const [reason, field] of Object.entries(QUOTA_LIMIT_FIELDS)) {
    if (quotaLimitEnforced(reason, env)) enabled = true;
    else limits[field as keyof ShardQuotaLimits] = 0;
  }
  return enabled ? limits : null;
}

export function quotaPolicyKey(tier: string | undefined, env: AppTierQuotaEnv = {}, dispatchScriptName?: string, orgSlug?: string): string {
  const observed = observedQuotaLimitsForTier(tier, env, dispatchScriptName, orgSlug);
  if (!observed) return 'unlimited';
  return JSON.stringify([observed, quotaLimitsForTier(tier, env, dispatchScriptName, orgSlug)]);
}

export interface TierQuotaTripInput {
  dispatchScriptName: string;
  orgId: string;
  orgSlug?: string;
  className?: string;
  quotaTier: AppQuotaTier;
  reason: string;
  limit?: number;
  observed?: number;
  scope?: 'shard' | 'app';
}

/** Protected apps are only blocked at the ceiling when APP_PROTECTED_CEILING_MODE=enforce. */
export function protectedCeilingEnforced(env: AppTierQuotaEnv = {}): boolean {
  return env.APP_PROTECTED_CEILING_MODE === 'enforce';
}

/** Whether an app-scope trip blocks: the limit is selected, and a protected app's ceiling is switched on. */
export function appTripEnforced(reason: string, env: AppTierQuotaEnv = {}, dispatchScriptName?: string, orgSlug?: string): boolean {
  if (!quotaLimitEnforced(reason, env)) return false;
  return !isProtectedQuotaApp(env, dispatchScriptName, orgSlug) || protectedCeilingEnforced(env);
}

/** App-scope trips (daily rows, always-on) are judged against the app-level limits, which include the protected ceiling. */
export function tripLimitsFor(input: Pick<TierQuotaTripInput, 'quotaTier' | 'dispatchScriptName' | 'orgSlug' | 'scope'>, env: AppTierQuotaEnv): ShardQuotaLimits | null {
  return input.scope === 'app'
    ? appLevelQuotaLimits(input.quotaTier, env, input.dispatchScriptName, input.orgSlug)
    : observedQuotaLimitsForTier(input.quotaTier, env, input.dispatchScriptName, input.orgSlug);
}

/** A single per-app DO deduplicates observations across requests, isolates and shards. */
export async function reportTierQuotaTrip(env: AppTierQuotaEnv, input: TierQuotaTripInput): Promise<void> {
  if (!Object.hasOwn(QUOTA_LIMIT_FIELDS, canonicalQuotaLimit(input.reason)) || input.reason === 'alarm_interval' || !tripLimitsFor(input, env)) return;
  try {
    if (!env.APP_QUOTA) {
      // Enforcement must remain observable even in environments without the optional counter.
      if (quotaLimitEnforced(input.reason, env)) emitTierQuotaTrip(env.APP_USAGE_AE, input, 'enforced');
      return;
    }
    await env.APP_QUOTA.get(env.APP_QUOTA.idFromName(input.dispatchScriptName)).recordQuotaTrip(input);
  } catch (error) {
    console.warn('[app-quota] failed to report quota trip', { dispatchScriptName: input.dispatchScriptName, reason: input.reason, error: String(error) });
  }
}

export function emitTierQuotaTrip(dataset: AnalyticsEngineDataset | undefined, input: TierQuotaTripInput, quotaMode: 'enforced' | 'would_block'): void {
  const reason = canonicalQuotaLimit(input.reason);
  emitAppUsageMetric(dataset, {
    ...input, observed: undefined, reason, eventKind: 'quota_trip', quotaMode,
    quotaObserved: input.observed, quotaLimit: input.limit,
  });
}

/** Kept self-contained because the generated tenant wrapper embeds this function. */
export function quotaExceededMessage(tier: string, reason: string = ''): string {
  if (reason.startsWith('app_')) reason = reason.slice(4);
  // Protected and override apps resolve to the "exempt" tier; only the safety ceiling can stop them.
  const prefix = tier === 'exempt' ? "This app reached the platform's safety ceiling for its " : `This app reached its ${tier} plan's `;
  if (reason === 'active_hours') {
    return `${prefix}daily always-on limit (Durable Object awake hours). Its Durable Objects are paused until midnight UTC; upgrade the plan for more always-on hours.`;
  }
  if (reason.includes('daily') || reason === 'daily_alarms') {
    const resource = reason === 'daily_alarms' ? 'daily scheduled-task limit' : 'daily database limit';
    return `${prefix}${resource}. It resets at midnight UTC; upgrade the plan for higher limits.`;
  }
  if (reason === 'db_size_bytes') {
    return `${prefix}database storage limit. Free up database space or upgrade the plan for higher limits.`;
  }
  if (reason === 'alarm_interval') {
    return `${prefix}scheduled-task frequency limit. Schedule tasks less often or upgrade the plan for higher limits.`;
  }
  const resource = reason.includes('subrequest') ? 'outbound request limit'
    : reason.includes('hop') ? 'Durable Object call limit' : 'database limit';
  return `${prefix}${resource} for one request. Reduce the work per request or upgrade the plan for higher limits.`;
}

const LIMIT_LABELS: Record<string, { label: string; unit: 'rows' | 'bytes' | 'hours' | 'count' }> = {
  daily_rows_written: { label: 'database rows written today', unit: 'rows' },
  daily_rows_read: { label: 'database rows read today', unit: 'rows' },
  active_hours: { label: 'always-on (Durable Object awake) hours today', unit: 'hours' },
  db_size_bytes: { label: 'database size', unit: 'bytes' },
  subrequests: { label: 'outbound requests in one request', unit: 'count' },
  daily_alarms: { label: 'scheduled tasks today', unit: 'count' },
  event_rows_written: { label: 'rows written in one request', unit: 'rows' },
  event_rows_read: { label: 'rows read in one request', unit: 'rows' },
  do_hops: { label: 'Durable Object calls in one request', unit: 'count' },
};

function formatLimitValue(value: number, unit: 'rows' | 'bytes' | 'hours' | 'count'): string {
  if (unit === 'hours') return `${(value / 3_600_000).toFixed(1)} h`;
  if (unit === 'bytes') return `${(value / 1024 / 1024).toFixed(0)} MiB`;
  return Math.round(value).toLocaleString('en-US');
}

/**
 * Owner-facing detail for an enforced limit: which limit, the usage against
 * it, when it resets and how to raise it. Written to the app's logs and used
 * by the dashboard alert.
 */
export function quotaLimitDetail(tier: string, reason: string, observed?: number, limit?: number, nowMs = Date.now()): string {
  const name = canonicalQuotaLimit(reason);
  const meta = LIMIT_LABELS[name];
  const usage = meta && observed !== undefined && limit !== undefined
    ? ` Usage: ${formatLimitValue(observed, meta.unit)} of ${formatLimitValue(limit, meta.unit)} ${meta.label}.`
    : '';
  const daily = name.startsWith('daily_') || name === 'active_hours';
  const reset = daily ? ` Resets at ${new Date(nextUtcDayStartMs(nowMs)).toISOString()}.` : '';
  const upgrade = tier === 'exempt' ? ' Contact camelAI support to raise it.' : ' Upgrade the plan in Settings > Organization > Billing for higher limits.';
  return `[camelAI limit] ${quotaExceededMessage(tier, name)}${usage}${reset}${upgrade}`;
}

export function isQuotaExceededError(error: unknown): error is Error {
  return error instanceof Error && (error.name === 'QuotaExceededError' || error.message.startsWith('This app reached its '));
}

export function quotaExceededResponse(tier: string, reason: string = ''): Response {
  return new Response(quotaExceededMessage(tier, reason), {
    status: 429,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-CamelAI-Quota-Exceeded': reason || 'quota_exceeded',
    },
  });
}

export function currentUtcDayBucket(nowMs = Date.now()): number {
  return Math.floor(nowMs / UTC_DAY_MS);
}

export function nextUtcDayStartMs(nowMs = Date.now()): number {
  return (currentUtcDayBucket(nowMs) + 1) * UTC_DAY_MS;
}

/**
 * When a shard's daily alarm budget (or another daily quota) is spent, alarms are
 * deferred to the next UTC day, where the counters roll over, with a deterministic
 * sub-minute jitter so a fleet of tripped shards does not wake on the same tick.
 */
export function deferredAlarmTimeMs(nowMs = Date.now()): number {
  return nextUtcDayStartMs(nowMs) + (Math.abs(nowMs) % 60_000);
}

export interface PersistedShardQuotaState {
  dayBucket: number;
  rowsRead: number;
  rowsWritten: number;
  alarmsFired: number;
  trips: number;
  lastTripReason?: string | null;
  lastUpdatedAt: number;
}

export function createEmptyShardQuotaState(nowMs = Date.now()): PersistedShardQuotaState {
  return {
    dayBucket: currentUtcDayBucket(nowMs),
    rowsRead: 0,
    rowsWritten: 0,
    alarmsFired: 0,
    trips: 0,
    lastTripReason: null,
    lastUpdatedAt: nowMs,
  };
}

export function rolloverShardQuotaState(
  state: PersistedShardQuotaState | null | undefined,
  nowMs = Date.now(),
): PersistedShardQuotaState {
  const today = currentUtcDayBucket(nowMs);
  if (!state || state.dayBucket !== today) {
    return createEmptyShardQuotaState(nowMs);
  }
  return state;
}

export interface QuotaTrip {
  reason: QuotaLimitName | AppQuotaReason;
  limit: number;
  observed: number;
}

export interface QuotaCheckResult {
  allowed: boolean;
  reason?: QuotaLimitName | AppQuotaReason;
  limit?: number;
  observed?: number;
}

export interface ShardQuotaInput {
  tier: AppQuotaTier;
  daily: PersistedShardQuotaState;
  eventRowsRead?: number;
  eventRowsWritten?: number;
  dbSizeBytes?: number;
}

export function shardQuotaTrips(input: ShardQuotaInput, env: AppTierQuotaEnv = {}, dispatchScriptName?: string, orgSlug?: string): QuotaTrip[] {
  const limits = observedQuotaLimitsForTier(input.tier, env, dispatchScriptName, orgSlug);
  if (!limits) return [];
  const candidates: Array<[QuotaLimitName, number, number, boolean]> = [
    ['daily_rows_written', limits.maxRowsWrittenPerDay, input.daily.rowsWritten, true],
    ['daily_rows_read', limits.maxRowsReadPerDay, input.daily.rowsRead, true],
    ['event_rows_written', limits.maxRowsWrittenPerEvent, input.eventRowsWritten ?? 0, false],
    ['event_rows_read', limits.maxRowsReadPerEvent, input.eventRowsRead ?? 0, false],
    ['db_size_bytes', limits.maxDbSizeBytes, input.dbSizeBytes ?? 0, false],
  ];
  return candidates.filter(([, limit, observed, inclusive]) => inclusive ? observed >= limit : observed > limit)
    .map(([reason, limit, observed]) => ({ reason, limit, observed }));
}

export function checkShardQuota(input: ShardQuotaInput, env: AppTierQuotaEnv = {}, dispatchScriptName?: string, orgSlug?: string): QuotaCheckResult {
  const trip = shardQuotaTrips(input, env, dispatchScriptName, orgSlug).find((candidate) => quotaLimitEnforced(candidate.reason, env));
  return trip ? { allowed: false, ...trip } : { allowed: true };
}

export type AppQuotaReason = 'app_daily_rows_written' | 'app_daily_rows_read' | 'app_active_hours';

export interface AppQuotaVerdict {
  over: boolean;
  /** Existing runaway guard, enforced independently of tier mode and selected limits. */
  runaway?: QuotaTrip;
  trips?: QuotaTrip[];
  reason?: QuotaLimitName | AppQuotaReason;
  limit?: number;
  observed?: number;
  /** UTC day bucket the verdict was computed for. */
  day: number;
  /** Estimated cost today in USD (writes + reads). */
  costUsd?: number;
  /** True only on the one report per app per UTC day that first crossed the alert threshold. */
  alertNew?: boolean;
}

export interface AppQuotaCheckInput {
  tier: AppQuotaTier;
  day: number;
  rowsRead: number;
  rowsWritten: number;
  /** Durable Object awake time today, summed over the app's objects. */
  activeMs?: number;
  dispatchScriptName?: string;
  orgSlug?: string;
}

/** Preserve the pre-existing runaway guard; tier mode never disables it. */
export function checkAppRunawayQuota(input: AppQuotaCheckInput, env: AppTierQuotaEnv = {}): QuotaTrip | undefined {
  const tier = resolveAppQuotaTier(input.tier, env, input.dispatchScriptName, input.orgSlug);
  if (!APP_QUOTA_ENFORCEMENT || isQuotaExemptTier(tier)) return undefined;
  if (input.rowsWritten >= RUNAWAY_DAILY_ROWS_WRITTEN) {
    return { reason: 'app_daily_rows_written', limit: RUNAWAY_DAILY_ROWS_WRITTEN, observed: input.rowsWritten };
  }
  if (input.rowsRead >= RUNAWAY_DAILY_ROWS_READ) {
    return { reason: 'app_daily_rows_read', limit: RUNAWAY_DAILY_ROWS_READ, observed: input.rowsRead };
  }
  return undefined;
}

/** Tier observations and the pre-existing runaway guard share the same aggregate. */
export function checkAppQuota(input: AppQuotaCheckInput, env: AppTierQuotaEnv = {}): AppQuotaVerdict {
  const costUsd = estimateAppUsageCostUsd(input.rowsRead, input.rowsWritten);
  const limits = appLevelQuotaLimits(input.tier, env, input.dispatchScriptName, input.orgSlug);
  const trips: QuotaTrip[] = [];
  if (limits && input.rowsWritten >= limits.maxRowsWrittenPerDay) trips.push({ reason: 'app_daily_rows_written', limit: limits.maxRowsWrittenPerDay, observed: input.rowsWritten });
  if (limits && input.rowsRead >= limits.maxRowsReadPerDay) trips.push({ reason: 'app_daily_rows_read', limit: limits.maxRowsReadPerDay, observed: input.rowsRead });
  if (limits && limits.maxActiveMsPerDay > 0 && (input.activeMs ?? 0) >= limits.maxActiveMsPerDay) trips.push({ reason: 'app_active_hours', limit: limits.maxActiveMsPerDay, observed: input.activeMs ?? 0 });
  const runaway = checkAppRunawayQuota(input, env);
  return { over: trips.length > 0 || Boolean(runaway), ...trips[0], ...(runaway ? { runaway } : {}), trips, day: input.day, costUsd };
}

export type AppUsageEventKind =
  | 'app_quota_fail_open'
  | 'http'
  | 'asset'
  | 'do_fetch'
  | 'do_rpc'
  | 'do_alarm'
  | 'do_ws'
  | 'quota_trip'
  | 'quota_alert'
  | 'quota_abort'
  | 'alarm_deferred'
  | 'outbound_blocked'
  | 'lazy_migration_hit';

export interface AppUsageMetricPoint {
  dispatchScriptName: string;
  orgId: string;
  className?: string;
  eventKind: AppUsageEventKind;
  quotaTier: AppQuotaTier;
  rowsRead?: number;
  rowsWritten?: number;
  durationMs?: number;
  dbSizeBytes?: number;
  subrequests?: number;
  quotaTripped?: boolean;
  /** Which quota tripped; omitted means the per-shard quota. */
  scope?: 'shard' | 'app';
  /** True when the quota is over but was not enforced (APP_TIER_QUOTA_MODE is observe). */
  observed?: boolean;
  quotaMode?: 'enforced' | 'would_block' | 'observed';
  /** Diagnostic totals live outside the usage counters summed by dashboards. */
  quotaObserved?: number;
  quotaLimit?: number;
  /** Why an app-scope quota_trip fired ('runaway' or 'tier'). */
  reason?: string;
}

export function emitAppUsageMetric(
  dataset: AnalyticsEngineDataset | undefined,
  point: AppUsageMetricPoint,
): void {
  if (!dataset) return;
  try {
    dataset.writeDataPoint({
      indexes: [point.dispatchScriptName],
      blobs: [
        point.orgId,
        point.className ?? '',
        point.eventKind,
        point.quotaTier,
        point.scope ?? 'shard',
        point.eventKind === 'quota_trip' ? (point.quotaMode ?? (point.observed ? 'observed' : 'enforced')) : '',
        point.reason ?? '',
      ],
      doubles: [
        point.eventKind === 'quota_trip' ? 0 : point.rowsRead ?? 0,
        point.eventKind === 'quota_trip' ? 0 : point.rowsWritten ?? 0,
        point.durationMs ?? 0,
        point.dbSizeBytes ?? 0,
        point.subrequests ?? 0,
        point.eventKind === 'quota_trip' ? 0 : point.quotaTripped ? 1 : 0,
        ...(point.eventKind === 'quota_trip' ? [point.quotaObserved ?? 0, point.quotaLimit ?? 0] : []),
      ],
    });
  } catch (error) {
    console.warn('[dynamic-usage] failed to emit analytics data point', {
      dispatchScriptName: point.dispatchScriptName,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
