import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppQuotaTier, DynamicWorkerBundleRecord } from '../src/dynamic-worker-registry';
import { TenantDoRouter } from '../../dispatcher/src/dynamic/entrypoints';
import { OutboundGate } from '../../dispatcher/src/dynamic/outbound-gate';
import { generateDynamicWorkerWrapperSource } from '../../dispatcher/src/dynamic/wrapper-generator';
import {
  QUOTA_LIMITS_BY_TIER,
  quotaExceededMessage,
  quotaLimitsForTier,
} from '../../dispatcher/src/dynamic/quota-policy';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function gateFixture(tier: AppQuotaTier, mode: string) {
  const writeDataPoint = vi.fn();
  const env = { APP_TIER_QUOTA_MODE: mode, APP_USAGE_AE: { writeDataPoint } };
  const gate: OutboundGate = Object.create(OutboundGate.prototype, {
    ctx: { value: { props: { dispatchScriptName: 'quota-test', orgId: 'org-test', quotaTier: tier } } },
    env: { value: env },
  });
  return { gate, env, writeDataPoint };
}

function routerFixture(tier: AppQuotaTier, mode: string) {
  const writeDataPoint = vi.fn();
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const rpcCall = vi.fn(async () => ({ ok: true, value: 42 }));
  const env = {
    APP_TIER_QUOTA_MODE: mode,
    APP_USAGE_AE: { writeDataPoint },
    APP_KV: { get: vi.fn() },
    TENANT_DO_SUPERVISOR: { idFromName: (key: string) => key, get: () => ({ fetch, rpcCall }) },
  };
  const router: TenantDoRouter = Object.create(TenantDoRouter.prototype, {
    ctx: { value: { props: { dispatchScriptName: 'quota-test', orgId: 'org-test', quotaTier: tier }, waitUntil: vi.fn() } },
    env: { value: env },
  });
  return { router, env, writeDataPoint, fetch, rpcCall };
}

function quotaTrips(writeDataPoint: ReturnType<typeof vi.fn>) {
  return writeDataPoint.mock.calls.map(([point]) => point).filter(point => point.blobs[2] === 'quota_trip');
}

describe('request tier quotas', () => {
  for (const tier of ['free', 'starter', 'pro'] as const) {
    it(`${tier} outbound requests enforce, then observe immediately when mode changes`, async () => {
      const network = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', network);
      const { gate, env, writeDataPoint } = gateFixture(tier, 'enforce');
      const max = QUOTA_LIMITS_BY_TIER[tier].maxSubrequestsPerRequest;
      for (let i = 0; i < max; i += 1) expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
      const blocked = await gate.fetch(new Request('https://public.example'));
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('content-type')).toContain('text/plain');
      expect(await blocked.text()).toBe(quotaExceededMessage(tier, 'subrequests'));
      expect(network).toHaveBeenCalledTimes(max);
      expect(quotaTrips(writeDataPoint)[0].blobs).toEqual(['org-test', '', 'quota_trip', tier, 'shard', 'enforced', 'subrequests']);
      env.APP_TIER_QUOTA_MODE = 'observe';
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
      env.APP_TIER_QUOTA_MODE = 'enforce';
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(429);
    });

    it(`${tier} DO hop limit returns 429 for fetch, throws for RPC, and switches to observe`, async () => {
      const { router, env, writeDataPoint, fetch, rpcCall } = routerFixture(tier, 'enforce');
      const max = QUOTA_LIMITS_BY_TIER[tier].maxDoHopsPerRequest;
      for (let i = 0; i < max; i += 1) {
        expect((await router.fetchObject('quota-test', 'Store', 'name:one', new Request('https://app.example'))).status).toBe(204);
      }
      const blocked = await router.fetchObject('quota-test', 'Store', 'name:one', new Request('https://app.example'));
      expect(blocked.status).toBe(429);
      expect(await blocked.text()).toBe(quotaExceededMessage(tier, 'do_hops'));
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).rejects.toThrow(quotaExceededMessage(tier, 'do_hops'));
      expect(fetch).toHaveBeenCalledTimes(max);
      expect(rpcCall).not.toHaveBeenCalled();
      expect(quotaTrips(writeDataPoint)).toHaveLength(2);
      expect(quotaTrips(writeDataPoint).every(point => point.blobs[5] === 'enforced')).toBe(true);
      env.APP_TIER_QUOTA_MODE = 'observe';
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).resolves.toBe(42);
      env.APP_TIER_QUOTA_MODE = 'enforce';
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).rejects.toThrow(quotaExceededMessage(tier, 'do_hops'));
    });
  }

  it.each(['enterprise', 'exempt'] as const)('%s has neither request cap even in enforce mode', async tier => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const { gate, writeDataPoint: outboundMetrics } = gateFixture(tier, 'enforce');
    const { router, writeDataPoint: routerMetrics } = routerFixture(tier, 'enforce');
    for (let i = 0; i <= QUOTA_LIMITS_BY_TIER.enterprise.maxSubrequestsPerRequest; i += 1) {
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
    }
    for (let i = 0; i <= QUOTA_LIMITS_BY_TIER.enterprise.maxDoHopsPerRequest; i += 1) {
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).resolves.toBe(42);
    }
    expect(quotaTrips(outboundMetrics)).toHaveLength(0);
    expect(quotaTrips(routerMetrics)).toHaveLength(0);
  });
});

function wrapperFixture(tier: AppQuotaTier, mode: string, usage: { read?: number; written?: number; size?: number; dailyRead?: number; dailyWritten?: number }, constructorWrites = false) {
  const record: DynamicWorkerBundleRecord = {
    schemaVersion: 2, appId: 'world-market-pulse--gdkwju', scriptName: 'world-market-pulse',
    dispatchScriptName: 'world-market-pulse--gdkwju', orgId: 'org-test', orgSlug: 'gdkwju', workspaceId: 'ws-test',
    bundleSha: 'test', createdAt: '2026-11-30T00:00:00Z', compatibilityDate: '2026-06-09',
    compatibilityFlags: ['nodejs_compat'], mainModule: 'index.js', modules: {}, bindings: [],
    doBindings: { STORE: 'Store' }, doClasses: ['Store'], hasAssets: false, hasCodemodeLoader: false,
  };
  const executable = generateDynamicWorkerWrapperSource(record)
    .replace(/^import\s+.*$/gm, '')
    .replace(/^export\s+class\s+/gm, 'class ')
    .replace(/^export\s+default\s+[\s\S]*$/m, '')
    .replace('import(USER_MAIN_MODULE)', 'Promise.resolve(__testUserModule)');
  class FakeDurableObject { constructor(public ctx: unknown, public env: unknown) {} }
  const constructorCall = vi.fn();
  const Wrapper = new Function('DurableObject', '__testUserModule', `"use strict";\n${executable}\nreturn Store;`)(FakeDurableObject, {
    Store: class {
      constructor(ctx: { storage: { sql: { exec(): unknown } } }) {
        constructorCall();
        ctx.storage.sql.exec();
      }
      async fetch() { return new Response('ok'); }
    },
  }) as new(ctx: unknown, env: unknown) => {
    __userInstancePromise?: Promise<unknown>;
    fetch(request: Request): Promise<Response>;
    __chiridionCallMethod(method: string, args: unknown[]): Promise<unknown>;
    __chiridionFlushMetrics(): { rowsWritten: number; rowsRead: number };
  };
  class Sql {
    get databaseSize() { return usage.size ?? 0; }
    exec() {
      return {
        rowsRead: usage.read ?? 0, rowsWritten: usage.written ?? 0, columnNames: [],
        next: () => ({ done: true }), one: () => ({}), raw: () => [][Symbol.iterator](), [Symbol.iterator]: () => [][Symbol.iterator](),
      };
    }
  }
  const sql = new Sql();
  const reportQuotaTrip = vi.fn(async () => {});
  const waitUntil = vi.fn();
  const wrapper = new Wrapper({ storage: { sql }, waitUntil }, {
    __CHIRIDION_QUOTA_TIER: tier,
    __CHIRIDION_QUOTA_LIMITS: quotaLimitsForTier(tier, { APP_TIER_QUOTA_MODE: mode }),
    __CHIRIDION_DAILY_ROWS_READ: usage.dailyRead ?? 0,
    __CHIRIDION_DAILY_ROWS_WRITTEN: usage.dailyWritten ?? 0,
    __CHIRIDION_QUOTA_REPORTER: { reportQuotaTrip },
  });
  if (!constructorWrites) {
    wrapper.__userInstancePromise = Promise.resolve({
      fetch: async () => { sql.exec(); return new Response('ok'); },
      write: async () => { sql.exec(); return 'ok'; },
    });
  }
  return { wrapper, reportQuotaTrip, waitUntil, constructorCall };
}

describe('generated wrapper tier quota delivery', () => {
  for (const tier of ['free', 'starter', 'pro'] as const) {
    const limits = QUOTA_LIMITS_BY_TIER[tier];
    for (const [reason, usage] of [
      ['daily_rows_written', { dailyWritten: limits.maxRowsWrittenPerDay, written: 1 }],
      ['daily_rows_read', { dailyRead: limits.maxRowsReadPerDay, read: 1 }],
      ['event_rows_written', { written: limits.maxRowsWrittenPerEvent + 1 }],
      ['event_rows_read', { read: limits.maxRowsReadPerEvent + 1 }],
      ['db_size_bytes', { size: limits.maxDbSizeBytes + 1 }],
    ] as const) {
      it(`${tier} ${reason} is a clear fetch 429 / RPC throw in enforce and allowed in observe`, async () => {
        const { wrapper, reportQuotaTrip, waitUntil } = wrapperFixture(tier, 'enforce', usage);
        const response = await wrapper.fetch(new Request('https://app.example'));
        expect(response.status).toBe(429);
        expect(await response.text()).toBe(quotaExceededMessage(tier, reason));
        expect(reportQuotaTrip).toHaveBeenCalledWith(reason, expect.any(Number), expect.any(Number), 1);
        expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise));
        await expect(wrapper.__chiridionCallMethod('write', [])).rejects.toThrow(quotaExceededMessage(tier, reason));
        const observed = wrapperFixture(tier, 'observe', usage);
        expect((await observed.wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
        expect(observed.reportQuotaTrip).not.toHaveBeenCalled();
      });
    }
  }

  it.each(['enterprise', 'exempt'] as const)('%s wrapper never applies tier limits', async tier => {
    const { wrapper, reportQuotaTrip } = wrapperFixture(tier, 'enforce', {
      dailyWritten: 1e12, dailyRead: 1e12, written: 1e12, read: 1e12, size: 1e12,
    });
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
    await expect(wrapper.__chiridionCallMethod('write', [])).resolves.toBe('ok');
    expect(reportQuotaTrip).not.toHaveBeenCalled();
  });

  it('world-market-pulse Free writes hit the 100,000/day limit and reach its caller', async () => {
    expect(QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay).toBe(100_000);
    const { wrapper } = wrapperFixture('free', 'enforce', { dailyWritten: 100_000, written: 1 });
    const response = await wrapper.fetch(new Request('https://world-market-pulse--gdkwju.camelai.app/'));
    expect(response.status).toBe(429);
    expect(await response.text()).toBe("This app reached its free plan's daily database limit. It resets at midnight UTC; upgrade the plan for higher limits.");
  });

  it('resets a warm wrapper daily budget at midnight without dropping pending accounting', async () => {
    let now = Date.UTC(2026, 10, 30, 23, 59, 59);
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { wrapper } = wrapperFixture('free', 'enforce', { dailyWritten: 100_000, written: 1 });
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(429);
    now += 2_000;
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
    expect(wrapper.__chiridionFlushMetrics().rowsWritten).toBe(2);
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
  });

  it('retries a quota-limited constructor after midnight instead of caching its rejection', async () => {
    let now = Date.UTC(2026, 10, 30, 23, 59, 59);
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { wrapper, constructorCall } = wrapperFixture('free', 'enforce', { dailyWritten: 100_000, written: 1 }, true);
    const blocked = await wrapper.fetch(new Request('https://app.example'));
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toBe(quotaExceededMessage('free', 'daily_rows_written'));
    expect(wrapper.__userInstancePromise).toBeUndefined();
    now += 2_000;
    const recovered = await wrapper.fetch(new Request('https://app.example'));
    expect(recovered.status).toBe(200);
    expect(await recovered.text()).toBe('ok');
    expect(constructorCall).toHaveBeenCalledTimes(2);
    expect(wrapper.__chiridionFlushMetrics().rowsWritten).toBe(2);
  });
});
