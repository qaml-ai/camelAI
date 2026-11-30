import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DynamicWorkerBundleRecord } from '../src/dynamic-worker-registry';
import { TenantDoRouter } from '../../dispatcher/src/dynamic/entrypoints';
import { OutboundGate } from '../../dispatcher/src/dynamic/outbound-gate';
import { generateDynamicWorkerWrapperSource } from '../../dispatcher/src/dynamic/wrapper-generator';
import {
  QUOTA_LIMITS_BY_TIER,
  QUOTA_LIMIT_FIELDS,
  observedQuotaLimitsForTier,
  quotaExceededMessage,
  quotaLimitsForTier,
  type AppTierQuotaEnv,
} from '../../dispatcher/src/dynamic/quota-policy';

const allLimits = Object.keys(QUOTA_LIMIT_FIELDS).join(',');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function gateFixture(tier: string | undefined, mode: string, selected = allLimits, app = 'quota-test') {
  const writeDataPoint = vi.fn();
  const backgroundTasks: Promise<unknown>[] = [];
  const waitUntil = vi.fn((task: Promise<unknown>) => { backgroundTasks.push(task); });
  const env: AppTierQuotaEnv = { APP_TIER_QUOTA_MODE: mode, APP_TIER_QUOTA_ENFORCE_LIMITS: selected, APP_USAGE_AE: { writeDataPoint } };
  const gate: OutboundGate = Object.create(OutboundGate.prototype, {
    ctx: { value: { props: { dispatchScriptName: app, orgId: 'org-test', quotaTier: tier }, waitUntil } },
    env: { value: env },
  });
  return { gate, env, writeDataPoint, waitUntil, backgroundTasks };
}

function routerFixture(tier: string | undefined, mode: string, selected = allLimits, app = 'quota-test') {
  const writeDataPoint = vi.fn();
  const backgroundTasks: Promise<unknown>[] = [];
  const waitUntil = vi.fn((task: Promise<unknown>) => { backgroundTasks.push(task); });
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const rpcCall = vi.fn(async () => ({ ok: true, value: 42 }));
  const env = {
    APP_TIER_QUOTA_MODE: mode,
    APP_TIER_QUOTA_ENFORCE_LIMITS: selected,
    APP_QUOTA_PROTECTED_ORG_SLUGS: '',
    APP_QUOTA: undefined as AppTierQuotaEnv['APP_QUOTA'],
    APP_USAGE_AE: { writeDataPoint },
    APP_KV: { get: vi.fn() },
    TENANT_DO_SUPERVISOR: { idFromName: (key: string) => key, get: () => ({ fetch, rpcCall }) },
  };
  const router: TenantDoRouter = Object.create(TenantDoRouter.prototype, {
    ctx: { value: { props: { dispatchScriptName: app, orgId: 'org-test', quotaTier: tier }, waitUntil } },
    env: { value: env },
  });
  return { router, env, writeDataPoint, fetch, rpcCall, waitUntil, backgroundTasks };
}

function quotaTrips(writeDataPoint: ReturnType<typeof vi.fn>) {
  return writeDataPoint.mock.calls.map(([point]) => point).filter(point => point.blobs[2] === 'quota_trip');
}

function captureQuotaReports(env: AppTierQuotaEnv) {
  const recordQuotaTrip = vi.fn(async (_input: unknown) => {});
  env.APP_QUOTA = {
    idFromName: (name: string) => name,
    get: () => ({ recordQuotaTrip }),
  } as unknown as NonNullable<AppTierQuotaEnv['APP_QUOTA']>;
  return recordQuotaTrip;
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

  it.each(['observe', 'enforce'])('%s with an empty allowlist observes subrequests and hops without blocking', async mode => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const { gate, env: gateEnv } = gateFixture('free', mode, '');
    const { router, env: routerEnv } = routerFixture('free', mode, '');
    const outboundReports = captureQuotaReports(gateEnv);
    const hopReports = captureQuotaReports(routerEnv);
    for (let i = 0; i <= QUOTA_LIMITS_BY_TIER.free.maxSubrequestsPerRequest; i += 1) {
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
    }
    for (let i = 0; i <= QUOTA_LIMITS_BY_TIER.free.maxDoHopsPerRequest; i += 1) {
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).resolves.toBe(42);
    }
    expect(outboundReports).toHaveBeenCalledWith(expect.objectContaining({ reason: 'subrequests', limit: 200, observed: 200 }));
    expect(hopReports).toHaveBeenCalledWith(expect.objectContaining({ reason: 'do_hops', limit: 64, observed: 64 }));
    gateEnv.APP_TIER_QUOTA_MODE = 'enforce';
    gateEnv.APP_TIER_QUOTA_ENFORCE_LIMITS = 'do_hops';
    expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
    gateEnv.APP_TIER_QUOTA_ENFORCE_LIMITS = 'subrequests';
    expect((await gate.fetch(new Request('https://public.example'))).status).toBe(429);
    routerEnv.APP_TIER_QUOTA_MODE = 'enforce';
    routerEnv.APP_TIER_QUOTA_ENFORCE_LIMITS = 'subrequests';
    await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).resolves.toBe(42);
    routerEnv.APP_TIER_QUOTA_ENFORCE_LIMITS = 'do_hops';
    await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).rejects.toThrow(quotaExceededMessage('free', 'do_hops'));
  });

  it.each([undefined, '', 'FREE', 'unknown-tier'])('unknown tier %j has no request quotas', async tier => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const { gate, env: gateEnv } = gateFixture(tier, 'enforce');
    const { router, env: routerEnv } = routerFixture(tier, 'enforce');
    const outboundReports = captureQuotaReports(gateEnv);
    const hopReports = captureQuotaReports(routerEnv);
    for (let i = 0; i <= QUOTA_LIMITS_BY_TIER.free.maxSubrequestsPerRequest; i += 1) {
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
    }
    for (let i = 0; i <= QUOTA_LIMITS_BY_TIER.free.maxDoHopsPerRequest; i += 1) {
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).resolves.toBe(42);
    }
    expect(outboundReports).not.toHaveBeenCalled();
    expect(hopReports).not.toHaveBeenCalled();
  });

  it('protects a stale Free SECLOCK app from request limits and observations', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const app = 'quota-test--seclock';
    const { gate, env: gateEnv } = gateFixture('free', 'enforce', allLimits, app);
    const { router, env: routerEnv } = routerFixture('free', 'enforce', allLimits, app);
    gateEnv.APP_QUOTA_PROTECTED_ORG_SLUGS = 'SECLOCK';
    routerEnv.APP_QUOTA_PROTECTED_ORG_SLUGS = 'SECLOCK';
    const outboundReports = captureQuotaReports(gateEnv);
    const hopReports = captureQuotaReports(routerEnv);
    for (let i = 0; i <= QUOTA_LIMITS_BY_TIER.free.maxSubrequestsPerRequest; i += 1) {
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
    }
    for (let i = 0; i <= QUOTA_LIMITS_BY_TIER.free.maxDoHopsPerRequest; i += 1) {
      await expect(router.rpcObject(app, 'Store', 'name:one', 'read', [])).resolves.toBe(42);
    }
    expect(outboundReports).not.toHaveBeenCalled();
    expect(hopReports).not.toHaveBeenCalled();
  });

  it('does not await outbound observations and reports only once per live gate per UTC day', async () => {
    let now = Date.UTC(2026, 10, 30, 23, 59, 59);
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const { gate, env, waitUntil, backgroundTasks } = gateFixture('free', 'observe');
    const reports = captureQuotaReports(env);
    let finishReport!: () => void;
    const pending = new Promise<void>(resolve => { finishReport = resolve; });
    reports.mockImplementation(() => pending);
    try {
      for (let i = 0; i < QUOTA_LIMITS_BY_TIER.free.maxSubrequestsPerRequest + 5; i += 1) {
        expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
      }
      expect(reports).toHaveBeenCalledTimes(1);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      now += 2_000;
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(204);
      expect(reports).toHaveBeenCalledTimes(2);
      expect(waitUntil).toHaveBeenCalledTimes(2);
      // Observation dedupe must not suppress a newly enabled blocking limit.
      env.APP_TIER_QUOTA_MODE = 'enforce';
      finishReport();
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(429);
      expect((await gate.fetch(new Request('https://public.example'))).status).toBe(429);
      expect(reports).toHaveBeenCalledTimes(4);
    } finally {
      finishReport();
      await Promise.all(backgroundTasks);
    }
  });

  it('does not await DO-hop observations and reports only once per live router per UTC day', async () => {
    let now = Date.UTC(2026, 10, 30, 23, 59, 59);
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { router, env, waitUntil, backgroundTasks } = routerFixture('free', 'observe');
    const reports = captureQuotaReports(env);
    let finishReport!: () => void;
    const pending = new Promise<void>(resolve => { finishReport = resolve; });
    reports.mockImplementation(() => pending);
    try {
      for (let i = 0; i < QUOTA_LIMITS_BY_TIER.free.maxDoHopsPerRequest + 5; i += 1) {
        await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).resolves.toBe(42);
      }
      expect(reports).toHaveBeenCalledTimes(1);
      expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise));
      now += 2_000;
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).resolves.toBe(42);
      expect(reports).toHaveBeenCalledTimes(2);
      env.APP_TIER_QUOTA_MODE = 'enforce';
      finishReport();
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).rejects.toThrow(quotaExceededMessage('free', 'do_hops'));
      await expect(router.rpcObject('quota-test', 'Store', 'name:one', 'read', [])).rejects.toThrow(quotaExceededMessage('free', 'do_hops'));
      expect(reports).toHaveBeenCalledTimes(4);
    } finally {
      finishReport();
      await Promise.all(backgroundTasks);
    }
  });
});

function wrapperFixture(tier: string | undefined, mode: string, usage: { read?: number; written?: number; size?: number; dailyRead?: number; dailyWritten?: number; day?: number }, constructorWrites = false, selected = allLimits, options: { omitEnforced?: boolean; protectedSlugs?: string } = {}) {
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
    exec(_query?: string) {
      return {
        rowsRead: usage.read ?? 0, rowsWritten: usage.written ?? 0, columnNames: [],
        next: () => ({ done: true }), one: () => ({}), raw: () => [][Symbol.iterator](), [Symbol.iterator]: () => [][Symbol.iterator](),
      };
    }
  }
  const sql = new Sql();
  const reportQuotaTrip = vi.fn<(reason: string, limit: number, observed: number, count: number) => Promise<void>>(async () => {});
  const waitUntil = vi.fn();
  const policy = { APP_TIER_QUOTA_MODE: mode, APP_TIER_QUOTA_ENFORCE_LIMITS: selected, APP_QUOTA_PROTECTED_ORG_SLUGS: options.protectedSlugs };
  const wrapper = new Wrapper({ storage: { sql }, waitUntil }, {
    __CHIRIDION_QUOTA_TIER: tier,
    __CHIRIDION_QUOTA_LIMITS: observedQuotaLimitsForTier(tier, policy, record.dispatchScriptName),
    ...(options.omitEnforced ? {} : { __CHIRIDION_ENFORCED_QUOTA_LIMITS: quotaLimitsForTier(tier, policy, record.dispatchScriptName) }),
    __CHIRIDION_DAILY_QUOTA_DAY: usage.day ?? Math.floor(Date.now() / 86_400_000),
    __CHIRIDION_DAILY_ROWS_READ: usage.dailyRead ?? 0,
    __CHIRIDION_DAILY_ROWS_WRITTEN: usage.dailyWritten ?? 0,
    __CHIRIDION_QUOTA_REPORTER: { reportQuotaTrip },
  });
  if (!constructorWrites) {
    wrapper.__userInstancePromise = Promise.resolve({
      fetch: async () => { sql.exec('SELECT 1'); return new Response('ok'); },
      write: async () => { sql.exec('SELECT 1'); return 'ok'; },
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
        expect(observed.reportQuotaTrip).toHaveBeenCalledWith(reason, expect.any(Number), expect.any(Number), 1);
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

  it('observes an unselected write limit before throwing for a selected read limit', async () => {
    const { wrapper, reportQuotaTrip } = wrapperFixture('free', 'enforce', {
      written: QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerEvent + 1,
      read: QUOTA_LIMITS_BY_TIER.free.maxRowsReadPerEvent + 1,
    }, false, 'event_rows_read');
    const response = await wrapper.fetch(new Request('https://app.example'));
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(quotaExceededMessage('free', 'event_rows_read'));
    expect(reportQuotaTrip.mock.calls.map(call => call[0])).toEqual(['event_rows_written', 'event_rows_read']);
  });

  it.each(['', 'do_hops', 'typo'])('does not throw for unselected database limits with allowlist %j', async selected => {
    const { wrapper, reportQuotaTrip } = wrapperFixture('free', 'enforce', { dailyWritten: 100_000, written: 1 }, false, selected);
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
    expect(reportQuotaTrip).toHaveBeenCalledWith('daily_rows_written', 100_000, 100_001, 1);
  });

  it('observes without throwing when the enforced snapshot is absent', async () => {
    const { wrapper, reportQuotaTrip } = wrapperFixture('free', 'enforce', { dailyWritten: 100_000, written: 1 }, false, allLimits, { omitEnforced: true });
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
    expect(reportQuotaTrip).toHaveBeenCalledWith('daily_rows_written', 100_000, 100_001, 1);
  });

  it('ignores yesterday\'s seeded daily totals when a wrapper is rebuilt after midnight', async () => {
    const now = Date.UTC(2026, 11, 1, 0, 0, 1);
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const { wrapper, reportQuotaTrip } = wrapperFixture('free', 'enforce', {
      day: Math.floor(now / 86_400_000) - 1, dailyWritten: 100_001, dailyRead: 25_000_001, written: 1, read: 1,
    });
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
    expect(reportQuotaTrip).not.toHaveBeenCalled();
    expect(wrapper.__chiridionFlushMetrics()).toMatchObject({ rowsRead: 1, rowsWritten: 1 });
  });

  it.each([undefined, '', 'FREE', 'future-tier'])('unknown tier %j never becomes Free in the wrapper', async tier => {
    const { wrapper, reportQuotaTrip } = wrapperFixture(tier, 'enforce', { written: 1e12, read: 1e12, size: 1e12 });
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
    expect(reportQuotaTrip).not.toHaveBeenCalled();
  });

  it('a protected organization with a stale Free tier has no wrapper limits', async () => {
    const { wrapper, reportQuotaTrip } = wrapperFixture('free', 'enforce', { written: 1e12, read: 1e12, size: 1e12 }, false, allLimits, { protectedSlugs: 'gdkwju' });
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
    expect(reportQuotaTrip).not.toHaveBeenCalled();
  });

  it('reports each observed SQL limit only once per UTC day before the reporter RPC', async () => {
    let now = Date.UTC(2026, 10, 30, 23, 59, 59);
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { wrapper, reportQuotaTrip } = wrapperFixture('free', 'observe', {
      size: QUOTA_LIMITS_BY_TIER.free.maxDbSizeBytes + 1,
      read: QUOTA_LIMITS_BY_TIER.free.maxRowsReadPerDay + 1,
      written: QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay + 1,
    });
    const reasons = ['db_size_bytes', 'event_rows_written', 'event_rows_read', 'daily_rows_written', 'daily_rows_read'];
    for (let i = 0; i < 5; i += 1) {
      expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
      wrapper.__chiridionFlushMetrics();
    }
    expect(reportQuotaTrip.mock.calls.map(call => call[0])).toEqual(reasons);
    now += 2_000;
    expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(200);
    expect(reportQuotaTrip.mock.calls.map(call => call[0])).toEqual([...reasons, ...reasons]);
  });

  it('keeps reporting and rejecting each enforced SQL trip', async () => {
    const { wrapper, reportQuotaTrip } = wrapperFixture('free', 'enforce', {
      size: QUOTA_LIMITS_BY_TIER.free.maxDbSizeBytes + 1,
    }, false, 'db_size_bytes');
    for (let i = 0; i < 3; i += 1) {
      expect((await wrapper.fetch(new Request('https://app.example'))).status).toBe(429);
    }
    expect(reportQuotaTrip).toHaveBeenCalledTimes(3);
    expect(reportQuotaTrip.mock.calls.every(call => call[0] === 'db_size_bytes')).toBe(true);
  });
});
