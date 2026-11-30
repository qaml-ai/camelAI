import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppQuotaDO } from '../../dispatcher/src/dynamic/app-quota-do';
import {
  checkAppQuota, checkShardQuota, createEmptyShardQuotaState, observedQuotaLimitsForTier,
  QUOTA_LIMIT_FIELDS, QUOTA_LIMITS_BY_TIER, quotaExceededMessage, quotaExceededResponse,
  quotaLimitEnforced, quotaLimitsForTier, quotaPolicyKey, reportTierQuotaTrip, resolveAppQuotaTier,
  resolveQuotaTier, shardQuotaTrips, type AppTierQuotaEnv, type TierQuotaTripInput,
} from '../../dispatcher/src/dynamic/quota-policy';

const allLimits = Object.keys(QUOTA_LIMIT_FIELDS).join(',');
const enforce = { APP_TIER_QUOTA_MODE: 'enforce', APP_TIER_QUOTA_ENFORCE_LIMITS: allLimits };
const observe = { APP_TIER_QUOTA_MODE: 'observe', APP_TIER_QUOTA_ENFORCE_LIMITS: allLimits };
const protectedSlugs = ['gmie6a', 'seclock', 'qn5nuk', 'brandrankai-bc3', 'rubicon9-c7c', 'rubicon9-e75', 'r17qk2', 'sanjay-05a', '6itpbw'];

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('runtime app tier quota policy', () => {
  it.each(['free', 'starter', 'pro'] as const)('observes every %s limit but enforces only selected limits', tier => {
    const limits = QUOTA_LIMITS_BY_TIER[tier];
    expect(observedQuotaLimitsForTier(tier, observe)).toEqual(limits);
    expect(quotaLimitsForTier(tier, enforce)).toEqual(limits);
    expect(quotaLimitsForTier(tier, observe)).toBeNull();
    expect(quotaLimitsForTier(tier, { APP_TIER_QUOTA_MODE: 'enforce' })).toBeNull();
    const input = { tier, daily: { ...createEmptyShardQuotaState(), rowsWritten: limits.maxRowsWrittenPerDay, rowsRead: limits.maxRowsReadPerDay }, eventRowsWritten: limits.maxRowsWrittenPerEvent + 1, eventRowsRead: limits.maxRowsReadPerEvent + 1, dbSizeBytes: limits.maxDbSizeBytes + 1 };
    expect(shardQuotaTrips(input, observe).map(t => t.reason)).toEqual(['daily_rows_written', 'daily_rows_read', 'event_rows_written', 'event_rows_read', 'db_size_bytes']);
    expect(checkShardQuota(input, observe)).toEqual({ allowed: true });
    for (const reason of ['daily_rows_written', 'daily_rows_read', 'event_rows_written', 'event_rows_read', 'db_size_bytes']) {
      expect(checkShardQuota(input, { ...enforce, APP_TIER_QUOTA_ENFORCE_LIMITS: reason })).toMatchObject({ allowed: false, reason });
    }
  });

  it.each(Object.keys(QUOTA_LIMIT_FIELDS))('only selects the named %s limit', reason => {
    const env = { ...enforce, APP_TIER_QUOTA_ENFORCE_LIMITS: ` ${reason},unknown ` };
    const limits = quotaLimitsForTier('free', env)!;
    for (const [name, field] of Object.entries(QUOTA_LIMIT_FIELDS)) {
      expect(limits[field]).toBe(name === reason ? QUOTA_LIMITS_BY_TIER.free[field] : 0);
      expect(quotaLimitEnforced(name, env)).toBe(name === reason);
    }
  });

  it.each([undefined, '', 'unknown', 'FREE', 'Free', 'Starter', 'PRO', 'Enterprise', ' free '])('never converts noncanonical tier %s into Free', tier => {
    expect(resolveQuotaTier(tier)).toBe('exempt');
    expect(observedQuotaLimitsForTier(tier, enforce)).toBeNull();
    expect(quotaLimitsForTier(tier, enforce)).toBeNull();
  });

  it.each(['enterprise', 'exempt'] as const)('keeps %s unlimited in every mode', tier => {
    for (const env of [enforce, observe]) {
      expect(quotaLimitsForTier(tier, env)).toBeNull();
      expect(observedQuotaLimitsForTier(tier, env)).toBeNull();
      expect(checkAppQuota({ tier, day: 1, rowsRead: 1e15, rowsWritten: 1e15 }, env).over).toBe(false);
      expect(quotaPolicyKey(tier, env)).toBe('unlimited');
    }
  });

  it.each(protectedSlugs)('checks protected org %s before its tier, in every mode', slug => {
    for (const mode of ['enforce', 'observe']) {
      const env = { ...enforce, APP_TIER_QUOTA_MODE: mode, APP_QUOTA_PROTECTED_ORG_SLUGS: protectedSlugs.join(',') };
      for (const tier of ['free', 'starter', 'pro', 'unknown']) {
        const script = `any--script--${slug}`;
        expect(resolveAppQuotaTier(tier, env, script)).toBe('exempt');
        expect(quotaLimitsForTier(tier, env, script)).toBeNull();
        expect(observedQuotaLimitsForTier(tier, env, script)).toBeNull();
        expect(quotaPolicyKey(tier, env, script)).toBe('unlimited');
      }
    }
  });

  it('reads mode, selection and protections on every call', () => {
    const env: AppTierQuotaEnv = {};
    expect(quotaLimitsForTier('free', env)).toBeNull();
    env.APP_TIER_QUOTA_MODE = 'enforce';
    expect(quotaLimitsForTier('free', env)).toBeNull();
    env.APP_TIER_QUOTA_ENFORCE_LIMITS = 'daily_rows_written';
    expect(quotaLimitsForTier('free', env)?.maxRowsWrittenPerDay).toBe(100_000);
    expect(quotaLimitsForTier('free', env)?.maxRowsReadPerDay).toBe(0);
    env.APP_QUOTA_PROTECTED_ORG_SLUGS = ' ACME ';
    expect(quotaLimitsForTier('free', env, 'app--acme')).toBeNull();
    env.APP_QUOTA_PROTECTED_ORG_SLUGS = '';
    env.APP_TIER_QUOTA_MODE = 'observe';
    expect(quotaLimitsForTier('free', env)).toBeNull();
  });

  it('reports both aggregate daily tier limits in observe mode', () => {
    const verdict = checkAppQuota({ tier: 'free', day: 1, rowsRead: 25_000_000, rowsWritten: 100_000 }, observe);
    expect(verdict.trips?.map(t => t.reason)).toEqual(['app_daily_rows_written', 'app_daily_rows_read']);
    expect(quotaLimitEnforced('app_daily_rows_written', { ...enforce, APP_TIER_QUOTA_ENFORCE_LIMITS: 'daily_rows_written' })).toBe(true);
  });

  it('keeps the short daily database message for HTTP and RPC callers', async () => {
    const message = "This app reached its free plan's daily database limit. It resets at midnight UTC; upgrade the plan for higher limits.";
    expect(quotaExceededMessage('free', 'daily_rows_written')).toBe(message);
    const response = quotaExceededResponse('free', 'daily_rows_written');
    expect(response.status).toBe(429);
    expect(response.headers.get('content-type')).toContain('text/plain');
    expect(await response.text()).toBe(message);
  });
});

function recorder(mode: string = 'observe', selection = '') {
  const values = new Map<string, unknown>();
  const writeDataPoint = vi.fn();
  const env: AppTierQuotaEnv = { APP_TIER_QUOTA_MODE: mode, APP_TIER_QUOTA_ENFORCE_LIMITS: selection, APP_USAGE_AE: { writeDataPoint } as unknown as AnalyticsEngineDataset };
  const make = () => Object.create(AppQuotaDO.prototype, {
    ctx: { value: { storage: { kv: { get: (key: string) => structuredClone(values.get(key)), put: (key: string, value: unknown) => values.set(key, structuredClone(value)) } } } },
    env: { value: env },
  }) as AppQuotaDO;
  let instance = make();
  env.APP_QUOTA = { idFromName: (name: string) => name, get: () => instance } as unknown as DurableObjectNamespace<AppQuotaDO>;
  const input: TierQuotaTripInput = { dispatchScriptName: 'app--acme', orgId: 'org', className: 'Store', quotaTier: 'free', reason: 'daily_rows_written', limit: 100_000, observed: 100_001 };
  return { env, writeDataPoint, input, restart: () => { instance = make(); } };
}

describe('durable would-block telemetry', () => {
  it('deduplicates within each scope across shards and restarts until midnight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
    const r = recorder();
    await reportTierQuotaTrip(r.env, r.input);
    r.restart();
    await reportTierQuotaTrip(r.env, { ...r.input, className: 'OtherShard' });
    expect(r.writeDataPoint).toHaveBeenCalledTimes(1);
    await reportTierQuotaTrip(r.env, { ...r.input, className: 'OtherShard', reason: 'app_daily_rows_written', scope: 'app' });
    await reportTierQuotaTrip(r.env, { ...r.input, reason: 'app_daily_rows_written', scope: 'app' });
    expect(r.writeDataPoint).toHaveBeenCalledTimes(2);
    expect(r.writeDataPoint.mock.calls[0][0].blobs).toEqual(['org', 'Store', 'quota_trip', 'free', 'shard', 'would_block', 'daily_rows_written']);
    expect(r.writeDataPoint.mock.calls[1][0].blobs[4]).toBe('app');
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    await reportTierQuotaTrip(r.env, r.input);
    expect(r.writeDataPoint).toHaveBeenCalledTimes(3);
  });

  it.each(['observe', 'enforce'])('keeps diagnostic totals out of usage counters in %s mode', async (mode) => {
    const r = recorder(mode, allLimits);
    for (const reason of ['daily_rows_read', 'daily_rows_written', 'db_size_bytes', 'subrequests']) {
      await reportTierQuotaTrip(r.env, { ...r.input, reason, observed: 123_456, limit: 123 });
    }
    expect(r.writeDataPoint).toHaveBeenCalledTimes(4);
    for (const [point] of r.writeDataPoint.mock.calls) {
      expect(point.doubles.slice(0, 6)).toEqual([0, 0, 0, 0, 0, 0]);
      expect(point.doubles.slice(6)).toEqual([123_456, 123]);
    }
  });

  it('enforces only selected limits, observes all others, and reflects mode changes immediately', async () => {
    const r = recorder('enforce', 'daily_rows_written');
    await reportTierQuotaTrip(r.env, r.input);
    await reportTierQuotaTrip(r.env, r.input);
    const read = { ...r.input, reason: 'daily_rows_read' };
    await reportTierQuotaTrip(r.env, read);
    await reportTierQuotaTrip(r.env, read);
    expect(r.writeDataPoint.mock.calls.map(([point]) => point.blobs[5])).toEqual(['enforced', 'enforced', 'would_block']);
    r.env.APP_TIER_QUOTA_MODE = 'observe';
    await reportTierQuotaTrip(r.env, r.input);
    await reportTierQuotaTrip(r.env, r.input);
    expect(r.writeDataPoint.mock.calls.map(([point]) => point.blobs[5])).toEqual(['enforced', 'enforced', 'would_block', 'would_block']);
  });

  it('never emits a quota trip for interval clamping, protected orgs, or unknown tiers', async () => {
    const r = recorder('enforce', allLimits);
    await reportTierQuotaTrip(r.env, { ...r.input, reason: 'alarm_interval' });
    r.env.APP_QUOTA_PROTECTED_ORG_SLUGS = 'acme';
    await reportTierQuotaTrip(r.env, r.input);
    r.env.APP_QUOTA_PROTECTED_ORG_SLUGS = '';
    await reportTierQuotaTrip(r.env, { ...r.input, quotaTier: 'Unknown' as 'free' });
    expect(r.writeDataPoint).not.toHaveBeenCalled();
  });
});
