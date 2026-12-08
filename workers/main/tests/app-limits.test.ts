import { describe, expect, it, vi } from 'vitest';
import { AppQuotaDO } from '../../dispatcher/src/dynamic/app-quota-do';
import {
  appLevelQuotaLimits,
  appTripEnforced,
  checkAppQuota,
  nextUtcDayStartMs,
  observedQuotaLimitsForTier,
  orgQuotaOverride,
  PROTECTED_CEILING_FACTOR,
  QUOTA_LIMITS_BY_TIER,
  quotaExceededMessage,
  quotaLimitDetail,
  resolveAppQuotaTier,
  type AppTierQuotaEnv,
} from '../../dispatcher/src/dynamic/quota-policy';
import { resolveGuardPolicies, suspensionNotice } from '../../app-usage-guard/src/index';
import { evaluateUsage, thresholdsFor, type UsageWindow } from '../../app-usage-guard/src/policy';
import { describeEnforcedLimit } from '../src/app-quota-alert-types';

const HOUR = 3_600_000;
const enforce: AppTierQuotaEnv = { APP_TIER_QUOTA_MODE: 'enforce', APP_TIER_QUOTA_ENFORCE_LIMITS: 'active_hours,daily_rows_written' };

describe('always-on cap (active_hours)', () => {
  it('gives each plan a daily awake-hours budget per app and leaves Enterprise unlimited', () => {
    expect(QUOTA_LIMITS_BY_TIER.free.maxActiveMsPerDay).toBe(2 * HOUR);
    expect(QUOTA_LIMITS_BY_TIER.starter.maxActiveMsPerDay).toBe(48 * HOUR);
    expect(QUOTA_LIMITS_BY_TIER.pro.maxActiveMsPerDay).toBe(120 * HOUR);
    expect(appLevelQuotaLimits('enterprise', enforce)).toBeNull();
    expect(appLevelQuotaLimits('exempt', enforce)).toBeNull();
  });

  it('trips at the cap, not before', () => {
    const base = { tier: 'free' as const, day: 1, rowsRead: 0, rowsWritten: 0 };
    expect(checkAppQuota({ ...base, activeMs: 2 * HOUR - 1 }, enforce).over).toBe(false);
    expect(checkAppQuota({ ...base, activeMs: 2 * HOUR }, enforce)).toMatchObject({
      over: true, reason: 'app_active_hours', limit: 2 * HOUR, observed: 2 * HOUR,
    });
    // A starter app with one always-on instance (24 h) stays within its 48 h.
    expect(checkAppQuota({ ...base, tier: 'starter', activeMs: 24 * HOUR }, enforce).over).toBe(false);
  });

  it('tells the owner which limit, the usage, the reset and how to raise it', () => {
    const now = Date.UTC(2026, 11, 7, 15, 0, 0);
    const detail = quotaLimitDetail('free', 'app_active_hours', 2 * HOUR, 2 * HOUR, now);
    expect(detail).toContain(quotaExceededMessage('free', 'active_hours'));
    expect(detail).toContain('2.0 h of 2.0 h always-on');
    expect(detail).toContain(new Date(nextUtcDayStartMs(now)).toISOString());
    expect(detail).toContain('Upgrade the plan');
    expect(quotaExceededMessage('free', 'app_active_hours')).toBe(quotaExceededMessage('free', 'active_hours'));
    expect(describeEnforcedLimit('active_hours', 2 * HOUR, 2 * HOUR)).toBe(
      'Always-on limit: 2.0 h of 2.0 h Durable Object awake time today. Its Durable Objects are paused until 00:00 UTC.',
    );
  });
});

describe('protected org ceiling', () => {
  const env: AppTierQuotaEnv = { ...enforce, APP_QUOTA_PROTECTED_ORG_SLUGS: 'acme' };

  it('keeps protected apps exempt from tier, per-request and shard limits', () => {
    expect(resolveAppQuotaTier('free', env, 'tool--acme')).toBe('exempt');
    expect(observedQuotaLimitsForTier('free', env, 'tool--acme')).toBeNull();
  });

  it('holds them to 10x the Enterprise daily limits, including always-on hours', () => {
    const limits = appLevelQuotaLimits('exempt', env, 'tool--acme')!;
    expect(PROTECTED_CEILING_FACTOR).toBe(10);
    expect(limits.maxRowsWrittenPerDay).toBe(QUOTA_LIMITS_BY_TIER.enterprise.maxRowsWrittenPerDay * 10);
    expect(limits.maxRowsReadPerDay).toBe(QUOTA_LIMITS_BY_TIER.enterprise.maxRowsReadPerDay * 10);
    expect(limits.maxActiveMsPerDay).toBe(4800 * HOUR);
    const verdict = checkAppQuota({ tier: 'exempt', day: 1, rowsRead: 0, rowsWritten: 100_000_000, dispatchScriptName: 'tool--acme' }, env);
    expect(verdict).toMatchObject({ over: true, reason: 'app_daily_rows_written', limit: 100_000_000 });
    expect(quotaExceededMessage('exempt', 'daily_rows_written')).toContain("platform's safety ceiling");
  });

  it('only blocks protected apps when APP_PROTECTED_CEILING_MODE=enforce', () => {
    expect(appTripEnforced('app_daily_rows_written', env, 'tool--acme')).toBe(false);
    expect(appTripEnforced('app_daily_rows_written', env, 'tool--plain')).toBe(true);
    expect(appTripEnforced('app_daily_rows_written', { ...env, APP_PROTECTED_CEILING_MODE: 'enforce' }, 'tool--acme')).toBe(true);
  });
});

describe('per-org overrides', () => {
  it('parses exempt and Nx entries and ignores anything else', () => {
    const env: AppTierQuotaEnv = { APP_QUOTA_ORG_OVERRIDES: ' Founders=exempt, big=3x ,bad=lots, half=0x' };
    expect(orgQuotaOverride(env, 'app--founders')).toEqual({ kind: 'exempt' });
    expect(orgQuotaOverride(env, 'app--big')).toEqual({ kind: 'multiplier', factor: 3 });
    expect(orgQuotaOverride(env, 'app--bad')).toBeNull();
    expect(orgQuotaOverride(env, 'app--half')).toBeNull();
    expect(orgQuotaOverride(env, 'app--other', 'big')).toEqual({ kind: 'multiplier', factor: 3 });
  });

  it('exempt removes every limit, including the protected ceiling', () => {
    const env: AppTierQuotaEnv = { ...enforce, APP_QUOTA_PROTECTED_ORG_SLUGS: 'founders', APP_QUOTA_ORG_OVERRIDES: 'founders=exempt' };
    expect(resolveAppQuotaTier('free', env, 'app--founders')).toBe('exempt');
    expect(appLevelQuotaLimits('free', env, 'app--founders')).toBeNull();
  });

  it('Nx multiplies the tier daily limits (Enterprise base when the tier is unlimited)', () => {
    const env: AppTierQuotaEnv = { ...enforce, APP_QUOTA_ORG_OVERRIDES: 'big=3x' };
    expect(appLevelQuotaLimits('free', env, 'app--big')!.maxActiveMsPerDay).toBe(6 * HOUR);
    expect(appLevelQuotaLimits('enterprise', env, 'app--big')!.maxActiveMsPerDay).toBe(1440 * HOUR);
  });
});

describe('AppQuotaDO limit notices', () => {
  function quotaDo(env: Record<string, unknown>) {
    const store = new Map<string, unknown>();
    const ctx = { storage: {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); },
      kv: { get: (k: string) => structuredClone(store.get(k)), put: (k: string, v: unknown) => store.set(k, structuredClone(v)) },
    } };
    return Object.create(AppQuotaDO.prototype, { ctx: { value: ctx }, env: { value: env } }) as AppQuotaDO;
  }

  it('sums awake time across shards and resets it with the UTC day', async () => {
    const instance = quotaDo(enforce);
    const day0 = Date.UTC(2026, 11, 7, 10);
    await instance.report({ tier: 'free', rowsRead: 0, rowsWritten: 0, activeMs: HOUR, now: day0 });
    expect((await instance.report({ tier: 'free', rowsRead: 0, rowsWritten: 0, activeMs: HOUR, now: day0 + 1 })).reason).toBe('app_active_hours');
    expect((await instance.report({ tier: 'free', rowsRead: 0, rowsWritten: 0, activeMs: 0, now: day0 + 24 * HOUR })).over).toBe(false);
  });

  it('writes one notice per limit per day to the app logs and emits an enforced trip', async () => {
    const ingestLogs = vi.fn(async () => {});
    const writeDataPoint = vi.fn();
    const instance = quotaDo({
      ...enforce,
      APP_USAGE_AE: { writeDataPoint },
      WORKER_LOGS: { idFromName: (name: string) => name, get: () => ({ ingestLogs }) },
    });
    const trip = { dispatchScriptName: 'bot--x', orgId: 'org', quotaTier: 'free' as const, reason: 'app_active_hours', limit: 2 * HOUR, observed: 2 * HOUR, scope: 'app' as const };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await instance.recordQuotaTrip(trip);
    await instance.recordQuotaTrip(trip);
    expect(ingestLogs).toHaveBeenCalledTimes(1);
    const [[events]] = ingestLogs.mock.calls as unknown as [[Array<{ level: string; message: string }>]];
    expect(events[0]).toMatchObject({ level: 'warn' });
    expect(events[0]!.message).toContain('always-on');
    expect(writeDataPoint).toHaveBeenCalledTimes(2);
    expect(writeDataPoint.mock.calls[0]![0].blobs.slice(2, 7)).toEqual(['quota_trip', 'free', 'app', 'enforced', 'active_hours']);
  });
});

describe('usage guard policies', () => {
  function kv(records: Record<string, unknown>) {
    return { get: async (keys: string[]) => new Map(keys.map((k) => [k, records[k] ? JSON.stringify(records[k]) : null])) } as unknown as KVNamespace;
  }

  it('scales thresholds 10x for protected orgs and by N for an override; exempt skips the guard', async () => {
    const policies = await resolveGuardPolicies(kv({
      'script:a--acme': { quota_tier: 'enterprise', org_slug: 'acme' },
      'script:b--acme': { quota_tier: 'exempt', org_slug: 'acme' },
      'script:c--big': { quota_tier: 'free', org_slug: 'big' },
      'script:d--founders': { quota_tier: 'free', org_slug: 'founders' },
      'script:e--plain': { quota_tier: 'free', org_slug: 'plain' },
    }), ['a--acme', 'b--acme', 'c--big', 'd--founders', 'e--plain'], {
      APP_QUOTA_PROTECTED_ORG_SLUGS: 'acme', APP_QUOTA_ORG_OVERRIDES: 'big=3x,founders=exempt',
    });
    expect(Object.fromEntries([...policies].map(([name, p]) => [name, [p.tier, p.factor]]))).toEqual({
      'a--acme': ['enterprise', 10],
      'b--acme': ['enterprise', 10],
      'c--big': ['free', 3],
      'd--founders': ['exempt', 1],
      'e--plain': ['free', 1],
    });
    expect(thresholdsFor('enterprise', 1440, 10)).toMatchObject({ warn: 125, suspend: 250, catastrophic: 1250 });
    const window = (cost: number): UsageWindow => ({ scriptName: 'a', rowsRead: 0, rowsWritten: 0, windowMinutes: 1440, estimatedCostUsd: cost, runId: null, windowEnd: 0 } as UsageWindow);
    expect(evaluateUsage([window(30)], 'enterprise', 10)).toEqual({ action: 'none' });
    expect(evaluateUsage([window(30)], 'enterprise')).toMatchObject({ action: 'suspend' });
  });

  it('explains a suspension with the usage and how to resume', () => {
    const notice = suspensionNotice('sustained_sqlite_usage', { window: { windowMinutes: 60, estimatedCostUsd: 2.5, rowsRead: 1_000_000, rowsWritten: 2_000_000 } });
    expect(notice).toContain('In the last hour it read 1,000,000 and wrote 2,000,000 database rows');
    expect(notice).toContain('Redeploy the app to resume it');
  });
});
