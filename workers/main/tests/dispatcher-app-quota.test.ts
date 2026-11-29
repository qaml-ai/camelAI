import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppQuotaDO } from '../../dispatcher/src/dynamic/app-quota-do';
import { QUOTA_LIMITS_BY_TIER, UTC_DAY_MS } from '../../dispatcher/src/dynamic/quota-policy';
import { TenantObjectSupervisorDO, type SupervisorEnv, type SupervisorIdentity } from '../../dispatcher/src/dynamic/supervisor-do';
import type { AppQuotaTier } from '../src/dynamic-worker-registry';

const appId = 'quota-app--acme';
const identity = (n: number): SupervisorIdentity => ({
  supervisorKey: `${appId}:Store:${n}`, dispatchScriptName: appId, className: 'Store', objectId: String(n),
});

function makeAppQuotaNamespace(opts: { failing?: () => boolean } = {}) {
  const store = new Map<string, unknown>();
  const puts = vi.fn();
  const ctx = { storage: {
    get: async (k: string) => store.get(k),
    put: async (k: string, v: unknown) => { puts(); store.set(k, structuredClone(v)); },
  } };
  const instances = new Map<string, AppQuotaDO>();
  const report = vi.fn();
  const ns = {
    idFromName: (name: string) => name,
    get: (name: string) => ({
      report: async (input: Parameters<AppQuotaDO['report']>[0]) => {
        report(input);
        if (opts.failing?.()) throw new Error('unreachable');
        let inst = instances.get(name);
        if (!inst) {
          inst = Object.create(AppQuotaDO.prototype, { ctx: { value: ctx } }) as AppQuotaDO;
          instances.set(name, inst);
        }
        return inst.report(input);
      },
    }),
  };
  return { ns, report, puts };
}

function makeShard(ns: unknown, tasks: Promise<unknown>[] = []) {
  const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p); } };
  const shard = Object.create(TenantObjectSupervisorDO.prototype, {
    ctx: { value: ctx },
    env: { value: { APP_QUOTA: ns } as unknown as SupervisorEnv },
  }) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const check = (n: number, tier: AppQuotaTier) => shard.checkAppLimit(identity(n), 'org-1', tier) as Promise<{ reason?: string } | null>;
  const note = (n: number, tier: AppQuotaTier, r: number, w: number) => { (shard as never as { noteAppQuotaUsage: (...a: unknown[]) => void }).noteAppQuotaUsage(identity(n), 'org-1', tier, r, w); };
  return { check, note, drain: () => Promise.allSettled(tasks.splice(0)) };
}

describe('per-app daily quota', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-29T10:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  // Skipped: app quota enforcement is off (APP_QUOTA_ENFORCEMENT = false in quota-policy.ts, 2026-11-29). Re-enable with it.
  it.skip('trips an app whose 10 shards are each under the shard cap but over the app cap in total', async () => {
    const { ns } = makeAppQuotaNamespace();
    const cap = QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay;
    const perShard = Math.floor(cap / 10) + 1; // 10 shards, each far under the shard cap
    expect(perShard).toBeLessThan(cap);
    const shards = Array.from({ length: 10 }, () => makeShard(ns));
    for (const [i, s] of shards.entries()) {
      s.note(i, 'free', 0, perShard);
      await s.drain();
    }
    vi.advanceTimersByTime(61_000);
    for (const [i, s] of shards.entries()) {
      expect(await s.check(i, 'free')).toMatchObject({ over: true, reason: 'app_daily_rows_written' });
    }
  });

  it('does not trip when the total stays under the cap', async () => {
    const { ns } = makeAppQuotaNamespace();
    const s = makeShard(ns);
    s.note(1, 'free', 1000, 100);
    await s.drain();
    vi.advanceTimersByTime(61_000);
    expect(await s.check(1, 'free')).toBeNull();
  });

  it('never trips the exempt tier and never calls the counter', async () => {
    const { ns, report } = makeAppQuotaNamespace();
    const s = makeShard(ns);
    s.note(1, 'exempt', 1e12, 1e12);
    await s.drain();
    expect(await s.check(1, 'exempt')).toBeNull();
    expect(report).not.toHaveBeenCalled();
  });

  // Skipped: app quota enforcement is off (APP_QUOTA_ENFORCEMENT = false in quota-policy.ts, 2026-11-29). Re-enable with it.
  it.skip('resets at the UTC day rollover', async () => {
    const { ns } = makeAppQuotaNamespace();
    const s = makeShard(ns);
    s.note(1, 'free', 0, QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay);
    await s.drain();
    vi.advanceTimersByTime(61_000);
    expect(await s.check(1, 'free')).not.toBeNull();
    vi.setSystemTime(new Date(Math.ceil(Date.now() / UTC_DAY_MS) * UTC_DAY_MS + 1_000));
    expect(await s.check(1, 'free')).toBeNull();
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
    expect(await s.check(1, 'free')).toBeNull();
    expect(warn).toHaveBeenCalledWith('[app-quota] counter unreachable, failing open', expect.objectContaining({ failOpenCount: 1 }));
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
