/**
 * Tiered quota policy, synchronous shard quota tracking, and Analytics Engine
 * telemetry emission for hosted Dynamic Workers.
 */

import type { AppQuotaTier } from '../../../main/src/dynamic-worker-registry';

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
}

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
  },
};

export function resolveQuotaTier(tier: string | undefined): AppQuotaTier {
  if (tier === 'starter' || tier === 'pro' || tier === 'enterprise' || tier === 'exempt') {
    return tier;
  }
  return 'free';
}

/**
 * Customer apps are never blocked, refused or deferred for their usage (Miguel, 2026-11-29: limits burnt customers).
 * Every enforcement point reads its limits through this function, so returning null turns every one of them off: the
 * daily row caps, per-event caps, DB size cap, alarm budgets, and subrequest/DO-hop caps. Cloudflare's own platform
 * limits still apply. QUOTA_LIMITS_BY_TIER stays as reference data (alerts and the observe-only usage guard read it).
 */
export const APP_QUOTA_ENFORCEMENT = false;

export function quotaLimitsForTier(tier: AppQuotaTier): ShardQuotaLimits | null {
  if (!APP_QUOTA_ENFORCEMENT) return null;
  if (tier === 'exempt') return null;
  return QUOTA_LIMITS_BY_TIER[tier];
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

export interface QuotaCheckResult {
  allowed: boolean;
  reason?:
    | 'daily_rows_written'
    | 'daily_rows_read'
    | 'event_rows_written'
    | 'event_rows_read'
    | 'db_size_bytes'
    | 'daily_alarms';
  limit?: number;
  observed?: number;
}

export function checkShardQuota(input: {
  tier: AppQuotaTier;
  daily: PersistedShardQuotaState;
  eventRowsRead?: number;
  eventRowsWritten?: number;
  dbSizeBytes?: number;
}): QuotaCheckResult {
  const limits = quotaLimitsForTier(input.tier);
  if (!limits) return { allowed: true };

  if (input.daily.rowsWritten >= limits.maxRowsWrittenPerDay) {
    return {
      allowed: false,
      reason: 'daily_rows_written',
      limit: limits.maxRowsWrittenPerDay,
      observed: input.daily.rowsWritten,
    };
  }
  if (input.daily.rowsRead >= limits.maxRowsReadPerDay) {
    return {
      allowed: false,
      reason: 'daily_rows_read',
      limit: limits.maxRowsReadPerDay,
      observed: input.daily.rowsRead,
    };
  }
  if ((input.eventRowsWritten ?? 0) > limits.maxRowsWrittenPerEvent) {
    return {
      allowed: false,
      reason: 'event_rows_written',
      limit: limits.maxRowsWrittenPerEvent,
      observed: input.eventRowsWritten,
    };
  }
  if ((input.eventRowsRead ?? 0) > limits.maxRowsReadPerEvent) {
    return {
      allowed: false,
      reason: 'event_rows_read',
      limit: limits.maxRowsReadPerEvent,
      observed: input.eventRowsRead,
    };
  }
  if ((input.dbSizeBytes ?? 0) > limits.maxDbSizeBytes) {
    return {
      allowed: false,
      reason: 'db_size_bytes',
      limit: limits.maxDbSizeBytes,
      observed: input.dbSizeBytes,
    };
  }
  return { allowed: true };
}

export type AppQuotaReason = 'app_daily_rows_written' | 'app_daily_rows_read';

export interface AppQuotaVerdict {
  over: boolean;
  reason?: AppQuotaReason;
  limit?: number;
  observed?: number;
  /** UTC day bucket the verdict was computed for. */
  day: number;
}

/** Per-app (all shards summed) daily check. Same numbers as the per-shard tier caps. */
export function checkAppQuota(input: {
  tier: AppQuotaTier;
  day: number;
  rowsRead: number;
  rowsWritten: number;
}): AppQuotaVerdict {
  // Observe-only: reads the reference table directly, since enforcement is off and quotaLimitsForTier returns null.
  if (input.tier === 'exempt') return { over: false, day: input.day };
  const limits = QUOTA_LIMITS_BY_TIER[input.tier];
  if (input.rowsWritten >= limits.maxRowsWrittenPerDay) {
    return { over: true, reason: 'app_daily_rows_written', limit: limits.maxRowsWrittenPerDay, observed: input.rowsWritten, day: input.day };
  }
  if (input.rowsRead >= limits.maxRowsReadPerDay) {
    return { over: true, reason: 'app_daily_rows_read', limit: limits.maxRowsReadPerDay, observed: input.rowsRead, day: input.day };
  }
  return { over: false, day: input.day };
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
  /** True when the quota is over but was not enforced (the per-app quota is observe-only). */
  observed?: boolean;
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
        point.observed ? 'observed' : '',
      ],
      doubles: [
        point.rowsRead ?? 0,
        point.rowsWritten ?? 0,
        point.durationMs ?? 0,
        point.dbSizeBytes ?? 0,
        point.subrequests ?? 0,
        point.quotaTripped ? 1 : 0,
      ],
    });
  } catch (error) {
    console.warn('[dynamic-usage] failed to emit analytics data point', {
      dispatchScriptName: point.dispatchScriptName,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
