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

function makeShard(ns: unknown, tasks: Promise<unknown>[] = [], ae?: { writeDataPoint: (p: unknown) => void }) {
  const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p); } };
  const shard = Object.create(TenantObjectSupervisorDO.prototype, {
    ctx: { value: ctx },
    env: { value: { APP_QUOTA: ns, APP_USAGE_AE: ae } as unknown as SupervisorEnv },
  }) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const check = (n: number, tier: AppQuotaTier) => shard.observeAppLimit(identity(n), 'org-1', tier) as Promise<void>;
  const note = (n: number, tier: AppQuotaTier, r: number, w: number) => { (shard as never as { noteAppQuotaUsage: (...a: unknown[]) => void }).noteAppQuotaUsage(identity(n), 'org-1', tier, r, w); };
  return { check, note, drain: () => Promise.allSettled(tasks.splice(0)) };
}

describe('per-app daily quota', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-29T10:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  function observed(ae: ReturnType<typeof vi.fn>) {
    return ae.mock.calls.map((c) => c[0] as { blobs: string[] }).filter((p) => p.blobs[2] === 'quota_trip');
  }

  it('observes an app whose 10 shards are each under the shard cap but over the app cap in total, never refusing', async () => {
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
      await expect(s.check(i, 'free')).resolves.toBeUndefined();
    }
    const trips = observed(ae);
    expect(trips.length).toBe(10);
    expect(trips[0].blobs[4]).toBe('app');
    expect(trips[0].blobs[5]).toBe('observed');
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('observe-only')).length).toBe(10); // once per shard (per app per DO)
  });

  it('logs once per day per shard however often it is checked', async () => {
    const { ns } = makeAppQuotaNamespace();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = makeShard(ns);
    s.note(1, 'free', 0, QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay + 1);
    await s.drain();
    for (let i = 0; i < 5; i++) { vi.advanceTimersByTime(31_000); await s.check(1, 'free'); }
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('observe-only')).length).toBe(1);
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

  it('never observes the exempt tier and never calls the counter', async () => {
    const { ns, report } = makeAppQuotaNamespace();
    const s = makeShard(ns);
    s.note(1, 'exempt', 1e12, 1e12);
    await s.drain();
    await s.check(1, 'exempt');
    expect(report).not.toHaveBeenCalled();
  });

  it('resets at the UTC day rollover', async () => {
    const { ns } = makeAppQuotaNamespace();
    const ae = vi.fn();
    const s = makeShard(ns, [], { writeDataPoint: ae });
    s.note(1, 'free', 0, QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay);
    await s.drain();
    vi.advanceTimersByTime(61_000);
    await s.check(1, 'free');
    expect(observed(ae)).toHaveLength(1);
    vi.setSystemTime(new Date(Math.ceil(Date.now() / UTC_DAY_MS) * UTC_DAY_MS + 1_000));
    await s.check(1, 'free');
    expect(observed(ae)).toHaveLength(1);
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
