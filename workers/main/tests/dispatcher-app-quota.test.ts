import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppQuotaDO } from '../../dispatcher/src/dynamic/app-quota-do';
import {
  APP_USAGE_ALERT_USD_PER_DAY,
  APP_QUOTA_ENFORCEMENT,
  checkAppRunawayQuota,
  checkAppQuota,
  currentUtcDayBucket,
  estimateAppUsageCostUsd,
  RUNAWAY_DAILY_ROWS_READ,
  RUNAWAY_DAILY_ROWS_WRITTEN,
  QUOTA_LIMITS_BY_TIER, QUOTA_LIMIT_FIELDS,
  UTC_DAY_MS, type AppTierQuotaEnv } from '../../dispatcher/src/dynamic/quota-policy';
import { TenantObjectSupervisorDO, type SupervisorEnv, type SupervisorIdentity } from '../../dispatcher/src/dynamic/supervisor-do';
import type { AppQuotaTier } from '../src/dynamic-worker-registry';

const appId = 'quota-app--acme';
const identity = (n: number): SupervisorIdentity => ({
  supervisorKey: `${appId}:Store:${n}`, dispatchScriptName: appId, className: 'Store', objectId: String(n),
});

function makeAppQuotaNamespace(opts: { failing?: () => boolean; mode?: string } = {}) {
  const env: AppTierQuotaEnv = { APP_TIER_QUOTA_MODE: opts.mode, APP_TIER_QUOTA_ENFORCE_LIMITS: Object.keys(QUOTA_LIMIT_FIELDS).join(',') };
  const store = new Map<string, unknown>();
  const puts = vi.fn();
  const ctx = { storage: {
    get: async (k: string) => store.get(k),
    put: async (k: string, v: unknown) => { puts(); store.set(k, structuredClone(v)); },
    kv: { get: (k: string) => structuredClone(store.get(k)), put: (k: string, v: unknown) => store.set(k, structuredClone(v)) },
  } };
  const instances = new Map<string, AppQuotaDO>();
  const report = vi.fn();
  const instance = (name: string) => {
    let inst = instances.get(name);
    if (!inst) {
      inst = Object.create(AppQuotaDO.prototype, { ctx: { value: ctx }, env: { value: env } }) as AppQuotaDO;
      instances.set(name, inst);
    }
    return inst;
  };
  const ns = {
    testEnv: env,
    idFromName: (name: string) => name,
    get: (name: string) => ({
      recordQuotaTrip: (input: Parameters<AppQuotaDO['recordQuotaTrip']>[0]) => instance(name).recordQuotaTrip(input),
      report: async (input: Parameters<AppQuotaDO['report']>[0]) => {
        report(input);
        if (opts.failing?.()) throw new Error('unreachable');
        return instance(name).report(input);
      },
    }),
  };
  return { ns, report, puts, env, evict: (name: string) => instances.delete(name) };
}

function makeShard(ns: unknown, tasks: Promise<unknown>[] = [], ae?: { writeDataPoint: (p: unknown) => void }, modeEnv: AppTierQuotaEnv = {}) {
  const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p); } };
  const shard = Object.create(TenantObjectSupervisorDO.prototype, {
    ctx: { value: ctx },
    env: { value: Object.assign((ns as { testEnv: AppTierQuotaEnv }).testEnv, modeEnv, { APP_QUOTA: ns, APP_USAGE_AE: ae }) as unknown as SupervisorEnv },
  }) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const check = (n: number, tier: AppQuotaTier) => shard.enforceAppLimit(identity(n), 'org-1', tier) as Promise<unknown>;
  const note = (n: number, tier: AppQuotaTier, r: number, w: number) => { (shard as never as { noteAppQuotaUsage: (...a: unknown[]) => void }).noteAppQuotaUsage(identity(n), 'org-1', tier, r, w); };
  return { check, note, drain: () => Promise.allSettled(tasks.splice(0)) };
}

describe('per-app daily quota', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-29T10:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  function observed(ae: ReturnType<typeof vi.fn>) {
    return ae.mock.calls.map((c) => c[0] as { blobs: string[] }).filter((p) => p.blobs[2] === 'quota_trip');
  }

  it('deduplicates tier observations across ten shards without refusing in observe mode', async () => {
    const { ns } = makeAppQuotaNamespace();
    const ae = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cap = QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay;
    const perShard = Math.floor(cap / 10) + 1;
    const shards = Array.from({ length: 10 }, () => makeShard(ns, [], { writeDataPoint: ae }));
    for (const [i, s] of shards.entries()) {
      s.note(i, 'free', 0, perShard);
      await s.drain();
    }
    vi.advanceTimersByTime(61_000);
    for (const [i, s] of shards.entries()) {
      await expect(s.check(i, 'free')).resolves.toBeNull();
      await s.drain();
    }
    const trips = observed(ae);
    expect(trips.length).toBe(1);
    expect(trips[0].blobs[4]).toBe('app');
    expect(trips[0].blobs[5]).toBe('would_block');
    expect(trips[0].blobs[6]).toBe('daily_rows_written');
    expect(warn.mock.calls.some(([message]) => String(message).includes('over daily cap'))).toBe(false);
  });

  it('observes once per app however often it is checked', async () => {
    const { ns } = makeAppQuotaNamespace();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ae = vi.fn();
    const s = makeShard(ns, [], { writeDataPoint: ae });
    s.note(1, 'free', 0, QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay + 1);
    await s.drain();
    for (let i = 0; i < 5; i++) { vi.advanceTimersByTime(31_000); await s.check(1, 'free'); await s.drain(); }
    expect(observed(ae)).toHaveLength(1);
    expect(warn.mock.calls.some(([message]) => String(message).includes('over daily cap'))).toBe(false);
  });

  it('emits nothing when the total stays under the cap', async () => {
    const { ns } = makeAppQuotaNamespace();
    const ae = vi.fn();
    const s = makeShard(ns, [], { writeDataPoint: ae });
    s.note(1, 'free', 1000, 100);
    await s.drain();
    vi.advanceTimersByTime(61_000);
    await s.check(1, 'free');
    expect(observed(ae)).toHaveLength(0);
  });

  it.each(['enterprise', 'exempt'] as const)('never limits the %s tier at 100x the runaway caps (freight-analyzer style)', async (tier) => {
    expect(checkAppQuota({ tier, day: 1, rowsRead: RUNAWAY_DAILY_ROWS_READ * 100, rowsWritten: RUNAWAY_DAILY_ROWS_WRITTEN * 100 }).over).toBe(false);
    const { ns } = makeAppQuotaNamespace();
    const ae = vi.fn();
    const s = makeShard(ns, [], { writeDataPoint: ae });
    s.note(1, tier, RUNAWAY_DAILY_ROWS_READ * 100, RUNAWAY_DAILY_ROWS_WRITTEN * 100);
    await s.drain();
    vi.advanceTimersByTime(61_000);
    await expect(s.check(1, tier)).resolves.toBeNull();
    expect(observed(ae)).toHaveLength(0);
  });

  it.each(['free', 'starter', 'pro'] as const)('enforces the %s daily app limits across shards and observes when switched off', async (tier) => {
    const { ns, env } = makeAppQuotaNamespace({ mode: 'enforce' });
    const ae = vi.fn();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const limits = QUOTA_LIMITS_BY_TIER[tier];
    const shards = [makeShard(ns, [], { writeDataPoint: ae }, env), makeShard(ns, [], { writeDataPoint: ae }, env)];
    for (const [i, shard] of shards.entries()) {
      shard.note(i, tier, 0, Math.ceil(limits.maxRowsWrittenPerDay / 2));
      await shard.drain();
    }
    vi.advanceTimersByTime(31_000);
    await expect(shards[0].check(0, tier)).resolves.toMatchObject({ over: true, reason: 'app_daily_rows_written', limit: limits.maxRowsWrittenPerDay });
    await shards[0].drain();
    expect(observed(ae).at(-1)?.blobs[5]).toBe('enforced');

    // A warm counter and supervisor must re-evaluate mode without waiting for either cache TTL.
    env.APP_TIER_QUOTA_MODE = 'observe';
    await expect(shards[0].check(0, tier)).resolves.toBeNull();
    env.APP_TIER_QUOTA_MODE = 'enforce';
    await expect(shards[0].check(0, tier)).resolves.toMatchObject({ over: true, reason: 'app_daily_rows_written' });
  });

  it.each(['enterprise', 'exempt'] as const)('never blocks %s in enforce mode, including SECLOCK-level usage', async (tier) => {
    const { ns, env } = makeAppQuotaNamespace({ mode: 'enforce' });
    const ae = vi.fn();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const shard = makeShard(ns, [], { writeDataPoint: ae }, env);
    shard.note(1, tier, RUNAWAY_DAILY_ROWS_READ * 100, RUNAWAY_DAILY_ROWS_WRITTEN * 100);
    await shard.drain();
    await expect(shard.check(1, tier)).resolves.toBeNull();
    expect(observed(ae)).toHaveLength(0);
  });

  it('switches a cached enforced verdict to exempt immediately after a tier change', async () => {
    const { ns, env } = makeAppQuotaNamespace({ mode: 'enforce' });
    const shard = makeShard(ns, [], undefined, env);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    shard.note(1, 'free', 0, QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay);
    await shard.drain();
    await expect(shard.check(1, 'free')).resolves.toMatchObject({ over: true });
    await expect(shard.check(1, 'enterprise')).resolves.toBeNull();
    await expect(shard.check(1, 'exempt')).resolves.toBeNull();
  });

  it('observes non-exempt tiers at exactly their daily caps, writes or reads', () => {
    const day = currentUtcDayBucket();
    for (const tier of ['free', 'starter', 'pro'] as const) {
      const limits = QUOTA_LIMITS_BY_TIER[tier];
      expect(checkAppQuota({ tier, day, rowsRead: 0, rowsWritten: limits.maxRowsWrittenPerDay - 1 }).over).toBe(false);
      expect(checkAppQuota({ tier, day, rowsRead: 0, rowsWritten: limits.maxRowsWrittenPerDay })).toMatchObject({ over: true, reason: 'app_daily_rows_written' });
      expect(checkAppQuota({ tier, day, rowsRead: limits.maxRowsReadPerDay - 1, rowsWritten: 0 }).over).toBe(false);
      expect(checkAppQuota({ tier, day, rowsRead: limits.maxRowsReadPerDay, rowsWritten: 0 })).toMatchObject({ over: true, reason: 'app_daily_rows_read' });
    }
  });

  it('returns the verdict to block only when enforcement is on, and nothing for a small app', async () => {
    const { ns } = makeAppQuotaNamespace();
    const s = makeShard(ns);
    s.note(1, 'free', 1000, 100);
    await s.drain();
    vi.advanceTimersByTime(61_000);
    await expect(s.check(1, 'free')).resolves.toBeNull();
  });

  describe('$5/day alert', () => {
    const alerts = (ae: ReturnType<typeof vi.fn>) =>
      ae.mock.calls.map((c) => c[0] as { blobs: string[] }).filter((p) => p.blobs[2] === 'quota_alert');

    it('prices writes at $1/M and reads at $0.001/M', () => {
      expect(estimateAppUsageCostUsd(0, 5_000_000)).toBeCloseTo(APP_USAGE_ALERT_USD_PER_DAY);
      expect(estimateAppUsageCostUsd(5_000_000_000, 0)).toBeCloseTo(APP_USAGE_ALERT_USD_PER_DAY);
    });

    it.each(['free', 'enterprise', 'exempt'] as const)('alerts once per app per day for %s without blocking', async (tier) => {
      const { ns } = makeAppQuotaNamespace();
      const ae = vi.fn();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const s = makeShard(ns, [], { writeDataPoint: ae });
      s.note(1, tier, 0, 5_000_000);
      await s.drain();
      for (let i = 0; i < 3; i++) { s.note(1, tier, 0, 2_000); await s.drain(); }
      await expect(s.check(1, tier)).resolves.toBeNull();
      expect(alerts(ae)).toHaveLength(1);
      expect(warn.mock.calls.filter((c) => c[1] && (c[1] as { event?: string }).event === 'app_usage_high')).toHaveLength(1);
      expect(observed(ae)).toHaveLength(tier === 'free' ? 1 : 0);
      // next UTC day: fires again
      vi.setSystemTime(new Date(Math.ceil(Date.now() / UTC_DAY_MS) * UTC_DAY_MS + 1_000));
      s.note(1, tier, 0, 5_000_000);
      await s.drain();
      expect(alerts(ae)).toHaveLength(2);
    });

    it('does not alert under the threshold', async () => {
      const { ns } = makeAppQuotaNamespace();
      const ae = vi.fn();
      const s = makeShard(ns, [], { writeDataPoint: ae });
      s.note(1, 'free', 0, 4_900_000);
      await s.drain();
      expect(alerts(ae)).toHaveLength(0);
    });

    it('the counter dedupes across an instance eviction (alertedDay is persisted)', async () => {
      const { ns } = makeAppQuotaNamespace();
      const stub = ns.get(appId);
      const first = await stub.report({ tier: 'free', rowsRead: 0, rowsWritten: 5_000_000 });
      expect(first.alertNew).toBe(true);
      const again = await stub.report({ tier: 'free', rowsRead: 0, rowsWritten: 1 });
      expect(again.alertNew).toBeUndefined();
    });
  });

  it('resets at the UTC day rollover', async () => {
    const { ns } = makeAppQuotaNamespace();
    const ae = vi.fn();
    const s = makeShard(ns, [], { writeDataPoint: ae });
    s.note(1, 'free', 0, QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay);
    await s.drain();
    vi.advanceTimersByTime(61_000);
    await s.check(1, 'free');
    await s.drain();
    expect(observed(ae)).toHaveLength(1);
    vi.setSystemTime(new Date(Math.ceil(Date.now() / UTC_DAY_MS) * UTC_DAY_MS + 1_000));
    await s.check(1, 'free');
    await s.drain();
    expect(observed(ae)).toHaveLength(1);
  });

  it('does not charge buffered previous-day writes to the next UTC day', async () => {
    const yesterday = Date.UTC(2026, 10, 29, 23, 59, 59);
    const today = yesterday + 1_000;
    vi.setSystemTime(yesterday);
    const { ns, report, env } = makeAppQuotaNamespace({ mode: 'enforce' });
    const shard = makeShard(ns, [], undefined, env);
    await expect(shard.check(1, 'free')).resolves.toBeNull();
    shard.note(1, 'free', 0, 900); // Below the flush threshold; still buffered at midnight.
    await shard.drain();
    expect(report).toHaveBeenCalledTimes(1);

    vi.setSystemTime(today);
    await ns.get(appId).report({ tier: 'free', rowsRead: 0, rowsWritten: 99_500, now: today });
    await expect(shard.check(1, 'free')).resolves.toBeNull();
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ rowsWritten: 0, now: today }));

    shard.note(1, 'free', 0, 500);
    vi.advanceTimersByTime(31_000);
    await expect(shard.check(1, 'free')).resolves.toMatchObject({ over: true, reason: 'app_daily_rows_written', observed: 100_000 });
  });

  it('ignores a late previous-day report after the aggregate has advanced to today', async () => {
    const yesterday = Date.UTC(2026, 10, 29, 23, 59, 59);
    const today = yesterday + 1_000;
    const { ns } = makeAppQuotaNamespace({ mode: 'enforce' });
    const stub = ns.get(appId);
    await stub.report({ tier: 'free', rowsRead: 0, rowsWritten: 100, now: yesterday });
    await stub.report({ tier: 'free', rowsRead: 0, rowsWritten: 99_999, now: today });

    const late = await stub.report({ tier: 'free', rowsRead: 0, rowsWritten: 500_000, now: yesterday });
    expect(late).toMatchObject({ over: false, day: currentUtcDayBucket(today) });
    const current = await stub.report({ tier: 'free', rowsRead: 0, rowsWritten: 1, now: today });
    expect(current).toMatchObject({ over: true, observed: 100_000, day: currentUtcDayBucket(today) });
  });

  it('caches the verdict without a per-request round trip', async () => {
    const { ns, report } = makeAppQuotaNamespace();
    const s = makeShard(ns);
    await s.check(1, 'free');
    expect(report).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 100; i++) await s.check(1, 'free');
    expect(report).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    await s.check(1, 'free');
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('batches: small deltas do not flush per event', async () => {
    const { ns, report } = makeAppQuotaNamespace();
    const s = makeShard(ns);
    await s.check(1, 'free'); // initial verdict
    for (let i = 0; i < 50; i++) s.note(1, 'free', 10, 1);
    await s.drain();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('fails open with a counted log when the counter is unreachable', async () => {
    const { ns } = makeAppQuotaNamespace({ failing: () => true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = makeShard(ns);
    await s.check(1, 'free');
    expect(warn).toHaveBeenCalledWith('[app-quota] counter unreachable, failing open', expect.objectContaining({ failOpenCount: 1 }));
  });

  describe('existing runaway safety caps', () => {
    it('retains the origin/main master switch', () => {
      expect(APP_QUOTA_ENFORCEMENT).toBe(true);
    });

    it.each(['free', 'starter', 'pro'] as const)('reports exact runaway thresholds separately from %s tier limits in every mode', (tier) => {
      for (const mode of [undefined, 'observe', 'enforce']) {
        for (const selected of ['', 'daily_rows_read', 'daily_rows_written']) {
          const env = { APP_TIER_QUOTA_MODE: mode, APP_TIER_QUOTA_ENFORCE_LIMITS: selected };
          const base = { tier, day: currentUtcDayBucket(), rowsRead: 0, rowsWritten: 0 };
          expect(checkAppRunawayQuota({ ...base, rowsWritten: RUNAWAY_DAILY_ROWS_WRITTEN - 1 }, env)).toBeUndefined();
          expect(checkAppRunawayQuota({ ...base, rowsRead: RUNAWAY_DAILY_ROWS_READ - 1 }, env)).toBeUndefined();
          expect(checkAppQuota({ ...base, rowsWritten: RUNAWAY_DAILY_ROWS_WRITTEN }, env).runaway).toEqual({ reason: 'app_daily_rows_written', limit: RUNAWAY_DAILY_ROWS_WRITTEN, observed: RUNAWAY_DAILY_ROWS_WRITTEN });
          expect(checkAppQuota({ ...base, rowsRead: RUNAWAY_DAILY_ROWS_READ }, env).runaway).toEqual({ reason: 'app_daily_rows_read', limit: RUNAWAY_DAILY_ROWS_READ, observed: RUNAWAY_DAILY_ROWS_READ });
        }
      }
    });

    it.each(['observe', 'enforce'])('blocks the existing app write and read runaway caps in %s mode with no selected tier limits', async (mode) => {
      for (const metric of ['write', 'read'] as const) {
        const { ns, env } = makeAppQuotaNamespace({ mode });
        env.APP_TIER_QUOTA_ENFORCE_LIMITS = '';
        const shard = makeShard(ns, [], undefined, env);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        shard.note(1, 'free', metric === 'read' ? RUNAWAY_DAILY_ROWS_READ : 0, metric === 'write' ? RUNAWAY_DAILY_ROWS_WRITTEN : 0);
        await shard.drain();
        await expect(shard.check(1, 'free')).resolves.toMatchObject({
          over: true,
          reason: metric === 'write' ? 'app_daily_rows_written' : 'app_daily_rows_read',
          limit: metric === 'write' ? RUNAWAY_DAILY_ROWS_WRITTEN : RUNAWAY_DAILY_ROWS_READ,
        });
        env.APP_TIER_QUOTA_MODE = mode === 'observe' ? 'enforce' : 'observe';
        await expect(shard.check(1, 'free')).resolves.toMatchObject({ over: true, runaway: expect.any(Object) });
      }
    });

    it.each(['enterprise', 'exempt'] as const)('retains the original %s runaway exemption', (tier) => {
      const input = { tier, day: 1, rowsRead: RUNAWAY_DAILY_ROWS_READ * 100, rowsWritten: RUNAWAY_DAILY_ROWS_WRITTEN * 100 };
      expect(checkAppRunawayQuota(input, { APP_TIER_QUOTA_MODE: 'observe' })).toBeUndefined();
      expect(checkAppRunawayQuota(input, { APP_TIER_QUOTA_MODE: 'enforce' })).toBeUndefined();
    });

    it('exempts protected apps from their tier and the runaway cap, but holds them to the 10x Enterprise ceiling', async () => {
      const env = { APP_TIER_QUOTA_MODE: 'enforce', APP_TIER_QUOTA_ENFORCE_LIMITS: 'daily_rows_written', APP_QUOTA_PROTECTED_ORG_SLUGS: 'seclock' };
      const under = { tier: 'free' as const, day: 1, rowsRead: 0, rowsWritten: RUNAWAY_DAILY_ROWS_WRITTEN * 2, dispatchScriptName: 'inventory--seclock' };
      expect(checkAppQuota(under, env)).toMatchObject({ over: false });
      const input = { tier: 'free' as const, day: 1, rowsRead: RUNAWAY_DAILY_ROWS_READ * 100, rowsWritten: RUNAWAY_DAILY_ROWS_WRITTEN * 100, dispatchScriptName: 'inventory--seclock' };
      expect(checkAppQuota(input, env)).toMatchObject({ over: true, reason: 'app_daily_rows_written', limit: 100_000_000 });
      expect(checkAppQuota(input, env).runaway).toBeUndefined();
      const { ns, env: sharedEnv } = makeAppQuotaNamespace({ mode: 'observe' });
      sharedEnv.APP_QUOTA_PROTECTED_ORG_SLUGS = 'acme';
      const shard = makeShard(ns, [], undefined, sharedEnv);
      shard.note(1, 'free', input.rowsRead, input.rowsWritten);
      await shard.drain();
      await expect(shard.check(1, 'free')).resolves.toBeNull();
    });

    it('never blocks a protected app over the ceiling unless APP_PROTECTED_CEILING_MODE=enforce', async () => {
      const slug = appId.slice(appId.lastIndexOf('--') + 2);
      const { ns, env } = makeAppQuotaNamespace({ mode: 'enforce' });
      env.APP_QUOTA_PROTECTED_ORG_SLUGS = slug;
      const ae = vi.fn();
      const tasks: Promise<unknown>[] = [];
      const shard = makeShard(ns, tasks, { writeDataPoint: ae }, env);
      shard.note(1, 'exempt', 0, 200_000_000);
      await shard.drain();
      await expect(shard.check(1, 'exempt')).resolves.toBeNull();
      await Promise.allSettled(tasks.splice(0));
      env.APP_PROTECTED_CEILING_MODE = 'enforce';
      await expect(shard.check(1, 'exempt')).resolves.toMatchObject({ reason: 'app_daily_rows_written', limit: 100_000_000 });
    });

    it('persists a newly crossed runaway cap even after the lower tier observation was already persisted', async () => {
      const { ns, puts, evict } = makeAppQuotaNamespace({ mode: 'observe' });
      const input = { tier: 'free' as const, rowsRead: 0 };
      await ns.get(appId).report({ ...input, rowsWritten: RUNAWAY_DAILY_ROWS_WRITTEN - 1 });
      expect(puts).toHaveBeenCalledTimes(1);
      expect((await ns.get(appId).report({ ...input, rowsWritten: 1 })).runaway).toMatchObject({ limit: RUNAWAY_DAILY_ROWS_WRITTEN });
      expect(puts).toHaveBeenCalledTimes(2);
      evict(appId);
      expect((await ns.get(appId).report({ ...input, rowsWritten: 0 })).runaway).toMatchObject({ observed: RUNAWAY_DAILY_ROWS_WRITTEN });
    });
  });

  it('the counter DO persists at most once per interval', async () => {
    const { ns, puts } = makeAppQuotaNamespace();
    const stub = ns.get(appId);
    for (let i = 0; i < 100; i++) await stub.report({ tier: 'pro', rowsRead: 1, rowsWritten: 1 });
    expect(puts).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(301_000);
    await stub.report({ tier: 'pro', rowsRead: 1, rowsWritten: 1 });
    expect(puts).toHaveBeenCalledTimes(2);
  });
});
