import { describe, expect, it, vi } from 'vitest';
import {
  checkAppQuota,
  checkShardQuota,
  createEmptyShardQuotaState,
  emitAppUsageMetric,
  QUOTA_LIMITS_BY_TIER,
  quotaExceededMessage,
  quotaExceededResponse,
  quotaLimitsForTier,
  resolveQuotaTier,
  RUNAWAY_DAILY_ROWS_READ,
  RUNAWAY_DAILY_ROWS_WRITTEN,
  tierQuotasEnforced,
} from '../../dispatcher/src/dynamic/quota-policy';

const enforce = { APP_TIER_QUOTA_MODE: 'enforce' };
const observe = { APP_TIER_QUOTA_MODE: 'observe' };

describe('runtime app tier quota policy', () => {
  it.each(['free', 'starter', 'pro'] as const)('activates every %s limit only in enforce mode', (tier) => {
    const limits = QUOTA_LIMITS_BY_TIER[tier];
    expect(quotaLimitsForTier(tier, enforce)).toEqual(limits);
    for (const env of [{}, observe, { APP_TIER_QUOTA_MODE: 'invalid' }]) {
      expect(quotaLimitsForTier(tier, env)).toBeNull();
      expect(checkShardQuota({ tier, daily: { ...createEmptyShardQuotaState(), rowsRead: Infinity, rowsWritten: Infinity }, eventRowsRead: Infinity, eventRowsWritten: Infinity, dbSizeBytes: Infinity }, env)).toEqual({ allowed: true });
    }
    const daily = createEmptyShardQuotaState();
    expect(checkShardQuota({ tier, daily }, enforce)).toEqual({ allowed: true });
    expect(checkShardQuota({ tier, daily: { ...daily, rowsWritten: limits.maxRowsWrittenPerDay } }, enforce)).toMatchObject({ allowed: false, reason: 'daily_rows_written' });
    expect(checkShardQuota({ tier, daily: { ...daily, rowsRead: limits.maxRowsReadPerDay } }, enforce)).toMatchObject({ allowed: false, reason: 'daily_rows_read' });
    expect(checkShardQuota({ tier, daily, eventRowsWritten: limits.maxRowsWrittenPerEvent + 1 }, enforce)).toMatchObject({ allowed: false, reason: 'event_rows_written' });
    expect(checkShardQuota({ tier, daily, eventRowsRead: limits.maxRowsReadPerEvent + 1 }, enforce)).toMatchObject({ allowed: false, reason: 'event_rows_read' });
    expect(checkShardQuota({ tier, daily, dbSizeBytes: limits.maxDbSizeBytes + 1 }, enforce)).toMatchObject({ allowed: false, reason: 'db_size_bytes' });
  });

  it.each(['free', 'starter', 'pro'] as const)('aggregates the %s daily read and write limits only in enforce mode', (tier) => {
    const limits = QUOTA_LIMITS_BY_TIER[tier];
    const input = { tier, day: 1, rowsRead: 0, rowsWritten: limits.maxRowsWrittenPerDay };
    expect(checkAppQuota(input, enforce)).toMatchObject({ over: true, reason: 'app_daily_rows_written', limit: limits.maxRowsWrittenPerDay });
    expect(checkAppQuota(input, observe)).toMatchObject({ over: false });
    const readInput = { ...input, rowsRead: limits.maxRowsReadPerDay, rowsWritten: 0 };
    expect(checkAppQuota(readInput, enforce)).toMatchObject({ over: true, reason: 'app_daily_rows_read', limit: limits.maxRowsReadPerDay });
    expect(checkAppQuota(readInput, observe)).toMatchObject({ over: false });
  });

  it.each(['enterprise', 'exempt'] as const)('never applies quotas to %s, including usage beyond the runaway limits', (tier) => {
    for (const env of [enforce, observe]) {
      expect(quotaLimitsForTier(tier, env)).toBeNull();
      expect(checkShardQuota({ tier, daily: { ...createEmptyShardQuotaState(), rowsRead: Infinity, rowsWritten: Infinity }, eventRowsRead: Infinity, eventRowsWritten: Infinity, dbSizeBytes: Infinity }, env)).toEqual({ allowed: true });
      expect(checkAppQuota({ tier, day: 1, rowsRead: RUNAWAY_DAILY_ROWS_READ * 100, rowsWritten: RUNAWAY_DAILY_ROWS_WRITTEN * 100 }, env)).toMatchObject({ over: false });
    }
  });

  it('reads mode on every call and defaults missing or unknown modes to observe', () => {
    const env: { APP_TIER_QUOTA_MODE?: string } = {};
    expect(tierQuotasEnforced(env)).toBe(false);
    env.APP_TIER_QUOTA_MODE = 'enforce';
    expect(tierQuotasEnforced(env)).toBe(true);
    expect(quotaLimitsForTier('free', env)).toEqual(QUOTA_LIMITS_BY_TIER.free);
    env.APP_TIER_QUOTA_MODE = 'observe';
    expect(tierQuotasEnforced(env)).toBe(false);
    expect(quotaLimitsForTier('free', env)).toBeNull();
    env.APP_TIER_QUOTA_MODE = 'ENFORCE';
    expect(tierQuotasEnforced(env)).toBe(false);
  });

  it('uses the Free tier for any unknown non-enterprise tier', () => {
    expect(resolveQuotaTier('future-plan')).toBe('free');
    expect(quotaLimitsForTier(resolveQuotaTier('future-plan'), enforce)?.maxRowsWrittenPerDay).toBe(100_000);
  });

  it('returns the same short daily database message to HTTP and RPC callers', async () => {
    const message = "This app reached its free plan's daily database limit. It resets at midnight UTC; upgrade the plan for higher limits.";
    expect(quotaExceededMessage('free', 'daily_rows_written')).toBe(message);
    expect(quotaExceededMessage('free', 'app_daily_rows_read')).toBe(message);
    const response = quotaExceededResponse('free', 'daily_rows_written');
    expect(response.status).toBe(429);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(await response.text()).toBe(message);
  });

  it('marks blocked trips enforced and preserves the observed telemetry shape', () => {
    const writeDataPoint = vi.fn();
    const point = { dispatchScriptName: 'world-market-pulse--gdkwju', orgId: 'org-1', className: 'Store', eventKind: 'quota_trip' as const, quotaTier: 'free' as const, quotaTripped: true, scope: 'app' as const, reason: 'tier', rowsWritten: 100_000 };
    emitAppUsageMetric({ writeDataPoint } as unknown as AnalyticsEngineDataset, point);
    emitAppUsageMetric({ writeDataPoint } as unknown as AnalyticsEngineDataset, { ...point, observed: true });
    expect(writeDataPoint.mock.calls[0][0]).toMatchObject({ indexes: [point.dispatchScriptName], blobs: ['org-1', 'Store', 'quota_trip', 'free', 'app', 'enforced', 'tier'], doubles: [0, 100_000, 0, 0, 0, 1] });
    expect(writeDataPoint.mock.calls[1][0].blobs).toEqual(['org-1', 'Store', 'quota_trip', 'free', 'app', 'observed', 'tier']);
  });
});
