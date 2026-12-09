import { env as testEnv } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveQuotaTiers, runUsageGuard } from "../../app-usage-guard/src/index";
import { resolveUsageGuardQuotaTier } from "../../app-usage-guard/src/quota-tier";
import { evaluateUsage, estimatedSqliteCostUsd, thresholdsFor, type UsageWindow } from "../../app-usage-guard/src/policy";
import { quarantineDispatchScript, quarantineModule } from "../../app-usage-guard/src/quarantine";
import {
  createNamespaceOwnerResolver,
  d1NamespaceOwnerStore,
  NAMESPACE_LOOKUP_ATTEMPTS,
  queryAppUsageAnalyticsEngine,
  queryDurableObjectRows,
} from "../../app-usage-guard/src/telemetry";
import { refreshAppRegistryAfterDeploy } from "../src/services/deploy";
import type { Env } from "../src/types";
import { createOrg, createUser, type TestEnv } from "./test-helpers";
import {
  acquireUsageGuardOperationLease,
  acquireUsageGuardOperationLeaseWithRetry,
  ensureUsageGuardSchema,
  markUsageGuardEligible,
  releaseUsageGuardOperationLease,
  USAGE_GUARD_OPERATION_LEASE_TTL_MS,
  USAGE_GUARD_PROBATION_MS,
} from "../src/usage-guard-state";

function window(overrides: Partial<UsageWindow>): UsageWindow {
  const usage = {
    scriptName: "demo--acme",
    rowsRead: 0,
    rowsWritten: 0,
    windowMinutes: 15 as const,
    estimatedCostUsd: 0,
    runId: "run-1",
    windowEnd: 1_000,
    ...overrides,
  };
  return usage;
}

describe("app usage guard policy", () => {
  it("calculates gross SQLite row cost", () => {
    expect(estimatedSqliteCostUsd({ rowsRead: 1_000_000, rowsWritten: 2_000_000 })).toBe(2.001);
  });

  it("warns, suspends on the raw write limit, and recognizes catastrophic cost", () => {
    expect(evaluateUsage([window({ estimatedCostUsd: 0.5 })])).toMatchObject({ action: "warn" });
    expect(evaluateUsage([window({ rowsWritten: 1_000_000, estimatedCostUsd: 1 })])).toMatchObject({
      action: "suspend",
      catastrophic: false,
    });
    expect(evaluateUsage([window({ estimatedCostUsd: 5 })])).toMatchObject({
      action: "suspend",
      catastrophic: true,
    });
  });
});

describe("app usage guard tier-aware policy", () => {
  it("preserves its original Free fallback independently of dispatcher quota normalization", () => {
    for (const tier of ["free", "starter", "pro", "enterprise", "exempt"] as const) {
      expect(resolveUsageGuardQuotaTier(tier)).toBe(tier);
    }
    for (const tier of [undefined, "", "bogus", "FREE", "EXEMPT", " enterprise "]) {
      expect(resolveUsageGuardQuotaTier(tier)).toBe("free");
    }
  });

  const day = (cost: number, overrides: Partial<UsageWindow> = {}) =>
    window({ windowMinutes: 1440, estimatedCostUsd: cost, ...overrides });

  it("derives 24h thresholds from the dispatcher quota table", () => {
    expect(thresholdsFor("free", 1440)).toMatchObject({ warn: 2.5, suspend: 5, catastrophic: 25 });
    expect(thresholdsFor("starter", 1440)).toMatchObject({ warn: 2.5, suspend: 5, catastrophic: 25 });
    expect(thresholdsFor("pro", 1440)).toMatchObject({ warn: 2.5, suspend: 5, catastrophic: 25 });
    expect(thresholdsFor("enterprise", 1440)).toMatchObject({ warn: 12.5, suspend: 25, catastrophic: 125 });
    expect(thresholdsFor("exempt", 1440)).toBeNull();
  });

  it("does not suspend an enterprise app at $8/day but suspends a free app", () => {
    expect(evaluateUsage([day(8)], "enterprise")).toEqual({ action: "none" });
    expect(evaluateUsage([day(8)], "free")).toMatchObject({ action: "suspend", catastrophic: false });
    expect(evaluateUsage([day(30)], "enterprise")).toMatchObject({ action: "suspend", catastrophic: false });
    expect(evaluateUsage([day(130)], "enterprise")).toMatchObject({ action: "suspend", catastrophic: true });
  });

  it("resolves tiers in bulk from registry records, defaulting to free", async () => {
    const records = new Map([
      ["script:a", JSON.stringify({ quota_tier: "enterprise" })],
      ["script:b", JSON.stringify({ quota_tier: "exempt" })],
      ["script:c", JSON.stringify({ quota_tier: "bogus" })],
      ["script:d", "not json"],
    ]);
    const get = vi.fn(async (keys: string[]) => new Map(keys.map((k) => [k, records.get(k) ?? null])));
    const tiers = await resolveQuotaTiers({ get } as unknown as KVNamespace, ["a", "b", "c", "d", "e"]);
    expect(get).toHaveBeenCalledTimes(1);
    expect([...tiers]).toEqual([["a", "enterprise"], ["b", "exempt"], ["c", "free"], ["d", "free"], ["e", "free"]]);
  });

  it("never warns or suspends an exempt app", () => {
    expect(evaluateUsage([day(100)], "exempt")).toEqual({ action: "none" });
    expect(evaluateUsage([window({ rowsWritten: 50_000_000, estimatedCostUsd: 500 })], "exempt")).toEqual({ action: "none" });
  });

  it("scales the 15m and 60m windows and the raw write limit by tier", () => {
    expect(thresholdsFor("enterprise", 15)).toMatchObject({ warn: 2.5, suspend: 5, catastrophic: 25, rawWriteLimit: 5_000_000 });
    expect(thresholdsFor("enterprise", 60)).toMatchObject({ warn: 5, suspend: 10, catastrophic: 50 });
    expect(thresholdsFor("free", 15)).toMatchObject({ warn: 0.5, suspend: 1, catastrophic: 5, rawWriteLimit: 1_000_000 });
    expect(evaluateUsage([window({ estimatedCostUsd: 2 })], "enterprise")).toEqual({ action: "none" });
    expect(evaluateUsage([window({ estimatedCostUsd: 2 })], "free")).toMatchObject({ action: "suspend" });
    expect(evaluateUsage([window({ windowMinutes: 60, estimatedCostUsd: 4 })], "enterprise")).toEqual({ action: "none" });
    expect(evaluateUsage([window({ windowMinutes: 60, estimatedCostUsd: 4 })], "free")).toMatchObject({ action: "suspend" });
    expect(evaluateUsage([window({ rowsWritten: 2_000_000, estimatedCostUsd: 2 })], "enterprise")).toEqual({ action: "none" });
    expect(evaluateUsage([window({ rowsWritten: 5_000_000, estimatedCostUsd: 2 })], "enterprise")).toMatchObject({ action: "suspend" });
  });
});

describe.sequential("usage guard operation leases", () => {
  const db = (testEnv as unknown as { APP_DB: D1Database }).APP_DB;
  const appId = "lease-test-org:lease-test-app";
  const leaseName = `app-operation:${appId}`;

  afterEach(async () => {
    await db.prepare("DELETE FROM app_usage_guard_leases WHERE name = ?").bind(leaseName).run();
  });

  it("allows an abandoned lease to be replaced after one minute", async () => {
    expect(await acquireUsageGuardOperationLease({ db, appId, holder: "first", now: 1_000 })).toBe(true);
    expect(await acquireUsageGuardOperationLease({ db, appId, holder: "second", now: 1_000 + USAGE_GUARD_OPERATION_LEASE_TTL_MS - 1 })).toBe(false);
    expect(await acquireUsageGuardOperationLease({ db, appId, holder: "second", now: 1_000 + USAGE_GUARD_OPERATION_LEASE_TTL_MS })).toBe(true);
  });

  it("waits through brief contention and acquires the expired lease", async () => {
    expect(await acquireUsageGuardOperationLease({ db, appId, holder: "first", now: 0, ttlMs: 1_000 })).toBe(true);
    let now = 0;
    const sleep = vi.fn(async (ms: number) => { now += ms; });

    const result = await acquireUsageGuardOperationLeaseWithRetry(
      { db, appId, holder: "second", ttlMs: 1_000, waitMs: 1_500, retryMs: 500 },
      { now: () => now, sleep, random: () => 0.5 },
    );

    expect(result).toEqual({ acquired: true, attempts: 3, waitedMs: 1_000 });
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("stops waiting at the acquisition deadline", async () => {
    expect(await acquireUsageGuardOperationLease({ db, appId, holder: "first", now: 0 })).toBe(true);
    let now = 0;
    const sleep = vi.fn(async (ms: number) => { now += ms; });
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await acquireUsageGuardOperationLeaseWithRetry(
      { db, appId, holder: "second", waitMs: 1_000, retryMs: 500 },
      { now: () => now, sleep, random: () => 0.5 },
    );

    expect(result).toEqual({ acquired: false, attempts: 3, waitedMs: 1_000 });
    expect(consoleWarn).toHaveBeenCalledWith(
      "[usage-guard-lease] acquisition timed out",
      expect.objectContaining({ appId, attempts: 3, waitedMs: 1_000 }),
    );
    consoleWarn.mockRestore();
  });

  it("does not let an old holder release a replacement lease", async () => {
    expect(await acquireUsageGuardOperationLease({ db, appId, holder: "first", now: 0, ttlMs: 1_000 })).toBe(true);
    expect(await acquireUsageGuardOperationLease({ db, appId, holder: "second", now: 1_000, ttlMs: 1_000 })).toBe(true);

    await releaseUsageGuardOperationLease({ db, appId, holder: "first" });

    const row = await db.prepare("SELECT holder FROM app_usage_guard_leases WHERE name = ?")
      .bind(leaseName)
      .first<{ holder: string }>();
    expect(row?.holder).toBe("second");
  });
});

function analyticsResponse(groups: Array<{ namespaceId: string; rowsRead: number; rowsWritten: number }>) {
  return Response.json({
    data: {
      viewer: {
        accounts: [{
          groups: groups.map(({ namespaceId, rowsRead, rowsWritten }) => ({
            dimensions: { namespaceId },
            sum: { rowsRead, rowsWritten },
          })),
        }],
      },
    },
    errors: null,
  });
}

function namespaceResponse(url: string, owners: Record<string, string>) {
  const namespaceId = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
  const script = owners[namespaceId];
  if (!script) return Response.json({ success: false, errors: [{ message: "not found" }] }, { status: 404 });
  return Response.json({ success: true, result: { id: namespaceId, script } });
}

describe("Durable Object analytics", () => {
  it("sums rows by owning script and skips deleted namespaces", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body)) as { variables: Record<string, unknown> };
        expect(body.variables).toMatchObject({
          accountTag: "account",
          from: "2026-09-27T00:00:00.000Z",
          to: "2026-09-27T00:15:00.000Z",
        });
        return analyticsResponse([
          { namespaceId: "ns-a", rowsRead: 4000, rowsWritten: 1000 },
          { namespaceId: "ns-b", rowsRead: 2, rowsWritten: 2 },
          { namespaceId: "ns-deleted", rowsRead: 0, rowsWritten: 9 },
          { namespaceId: "ns-idle", rowsRead: 0, rowsWritten: 0 },
        ]);
      }
      return namespaceResponse(url, { "ns-a": "demo--acme", "ns-b": "demo--acme", "ns-idle": "idle--acme" });
    });

    await expect(queryDurableObjectRows({
      accountId: "account",
      apiToken: "token",
      from: Date.parse("2026-09-27T00:00:00Z"),
      to: Date.parse("2026-09-27T00:15:00Z"),
      fetcher: fetcher as unknown as typeof fetch,
    })).resolves.toEqual({
      runId: null,
      usage: [{ scriptName: "demo--acme", rowsRead: 4002, rowsWritten: 1002 }],
      unresolvedNamespaces: [],
    });
    // Namespaces with no usage are never looked up.
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("ns-idle"))).toEqual([]);
  });

  it("resolves each namespace owner once per run, across concurrent windows", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/graphql")) return analyticsResponse([{ namespaceId: "ns-a", rowsRead: 1, rowsWritten: 1 }]);
      return namespaceResponse(url, { "ns-a": "demo--acme" });
    });
    // One resolver per run (what runUsageGuard does); no module-level state.
    const resolver = createNamespaceOwnerResolver({ accountId: "account", apiToken: "token", fetcher: fetcher as unknown as typeof fetch });
    const query = () => queryDurableObjectRows({
      accountId: "account",
      apiToken: "token",
      from: 1,
      to: 2,
      fetcher: fetcher as unknown as typeof fetch,
      resolver,
    });
    await Promise.all([query(), query()]);
    await query();
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/durable_objects/namespaces/"))).toHaveLength(1);
    expect(resolver.stats).toEqual({ lookups: 1, rateLimited: 0 });
  });

  it("persists namespace owners in D1 so the next run makes no lookups", async () => {
    const db = (testEnv as unknown as { APP_DB: D1Database }).APP_DB;
    await ensureUsageGuardSchema(db);
    const nsA = `ns-persist-a-${crypto.randomUUID()}`;
    const nsGone = `ns-persist-gone-${crypto.randomUUID()}`;
    const fetcher = vi.fn(async (input: string | URL | Request) => namespaceResponse(String(input), { [nsA]: "demo--acme" }));
    const first = createNamespaceOwnerResolver({ accountId: "account", apiToken: "token", fetcher: fetcher as unknown as typeof fetch, store: d1NamespaceOwnerStore(db) });
    const resolved = await first.resolve([nsA, nsGone]);
    expect(resolved.owners.get(nsA)).toBe("demo--acme");
    // A 404 (deleted namespace) is a definitive answer and is persisted as null.
    expect(resolved.owners.get(nsGone)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);

    const second = createNamespaceOwnerResolver({ accountId: "account", apiToken: "token", fetcher: fetcher as unknown as typeof fetch, store: d1NamespaceOwnerStore(db) });
    const again = await second.resolve([nsA, nsGone]);
    expect(again.owners.get(nsA)).toBe("demo--acme");
    expect(again.owners.get(nsGone)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(second.stats.lookups).toBe(0);
  });

  it("retries a 429 with the provider's Retry-After, bounded in concurrency", async () => {
    const attempts = new Map<string, number>();
    let inFlight = 0;
    let maxInFlight = 0;
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const namespaceId = url.slice(url.lastIndexOf("/") + 1);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      const seen = (attempts.get(namespaceId) ?? 0) + 1;
      attempts.set(namespaceId, seen);
      if (seen === 1) {
        return Response.json({ success: false, errors: [{ message: "rate limited" }] }, { status: 429, headers: { "Retry-After": "2" } });
      }
      return namespaceResponse(url, Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`ns-${index}`, "demo--acme"])));
    });
    const sleeps: number[] = [];
    const resolver = createNamespaceOwnerResolver({
      accountId: "account",
      apiToken: "token",
      fetcher: fetcher as unknown as typeof fetch,
      concurrency: 3,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    const ids = Array.from({ length: 10 }, (_, index) => `ns-${index}`);
    const resolution = await resolver.resolve(ids);
    expect([...resolution.owners.values()].every((owner) => owner === "demo--acme")).toBe(true);
    expect(resolution.unresolved.size).toBe(0);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(sleeps).toHaveLength(10);
    expect(sleeps.every((ms) => ms === 2_000)).toBe(true);
    expect(resolver.stats).toEqual({ lookups: 20, rateLimited: 10 });
  });

  it("calls the fetcher unbound, as the runtime's fetch requires", async () => {
    // The runtime's fetch throws "Illegal invocation" when called as a method.
    const fetcher = vi.fn(async function (this: unknown, input: string | URL | Request) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      const url = String(input);
      if (url.endsWith("/graphql")) return analyticsResponse([{ namespaceId: "ns-a", rowsRead: 1, rowsWritten: 1 }]);
      return namespaceResponse(url, { "ns-a": "demo--acme" });
    });
    await expect(queryDurableObjectRows({
      accountId: "account",
      apiToken: "token",
      from: 1,
      to: 2,
      fetcher: fetcher as unknown as typeof fetch,
    })).resolves.toEqual({ runId: null, usage: [{ scriptName: "demo--acme", rowsRead: 1, rowsWritten: 1 }], unresolvedNamespaces: [] });
  });

  it("fails loudly on query errors instead of reporting zero usage", async () => {
    const fetcher = vi.fn(async () => Response.json({ data: null, errors: [{ message: "not authorized" }] }));
    await expect(queryDurableObjectRows({
      accountId: "account",
      apiToken: "token",
      from: 1,
      to: 2,
      fetcher: fetcher as unknown as typeof fetch,
    })).rejects.toThrow("Durable Object analytics query failed: not authorized");
  });

  it("reports a namespace that stays rate limited as unresolved instead of failing the run", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/graphql")) {
        return analyticsResponse([
          { namespaceId: "ns-a", rowsRead: 1, rowsWritten: 1 },
          { namespaceId: "ns-limited", rowsRead: 5, rowsWritten: 5 },
        ]);
      }
      if (url.endsWith("/ns-limited")) return Response.json({ success: false, errors: [{ message: "rate limited" }] }, { status: 429 });
      return namespaceResponse(url, { "ns-a": "demo--acme" });
    });
    const resolver = createNamespaceOwnerResolver({ accountId: "account", apiToken: "token", fetcher: fetcher as unknown as typeof fetch, sleep: async () => {} });
    await expect(queryDurableObjectRows({
      accountId: "account",
      apiToken: "token",
      from: 1,
      to: 2,
      fetcher: fetcher as unknown as typeof fetch,
      resolver,
    })).resolves.toEqual({
      runId: null,
      usage: [{ scriptName: "demo--acme", rowsRead: 1, rowsWritten: 1 }],
      unresolvedNamespaces: ["ns-limited"],
    });
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/ns-limited"))).toHaveLength(NAMESPACE_LOOKUP_ATTEMPTS);
  });

  it("does not retry a non-retryable lookup failure", async () => {
    const fetcher = vi.fn(async () => Response.json({ success: false, errors: [{ message: "forbidden" }] }, { status: 403 }));
    const resolver = createNamespaceOwnerResolver({ accountId: "account", apiToken: "token", fetcher: fetcher as unknown as typeof fetch, sleep: async () => {} });
    const resolution = await resolver.resolve(["ns-a"]);
    expect(resolution.unresolved.get("ns-a")).toContain("forbidden");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("runtime quarantine", () => {
  it("exports safe alarm handlers for every local Durable Object class", () => {
    const module = quarantineModule(["AlarmDO", "OtherDO"]);
    expect(module).toContain("async alarm() {}");
    expect(module).toContain("This app needs an update");
    expect(module).toContain('"X-CamelAI-App-Status": "suspended"');
    expect(module).toContain("export { QuarantinedDurableObject as AlarmDO }");
    expect(module).toContain("export { QuarantinedDurableObject as OtherDO }");
  });

  it("preserves bindings, omits migrations, and verifies the live version", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/settings")) {
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2026-07-01",
            bindings: [
              { type: "durable_object_namespace", name: "ALARM", class_name: "AlarmDO" },
              { type: "plain_text", name: "VALUE", text: "kept" },
              { type: "secret_text", name: "SECRET" },
            ],
          },
        });
      }
      if (!init?.method && url.endsWith("/demo--acme")) {
        return Response.json({ success: true, result: { deployment_id: "eligible-version" } });
      }
      return Response.json({ success: true, result: { deployment_id: "quarantine-version" } });
    });

    await expect(quarantineDispatchScript({
      accountId: "account",
      dispatchNamespace: "namespace",
      scriptName: "demo--acme",
      apiToken: "token",
      expectedVersion: "eligible-version",
      fetcher: fetcher as unknown as typeof fetch,
    })).resolves.toBe("quarantine-version");

    const upload = fetcher.mock.calls.find((call) => call[1]?.method === "PUT");
    const form = upload?.[1]?.body as FormData;
    const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
    expect(metadata.bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "durable_object_namespace", name: "ALARM", class_name: "AlarmDO" }),
      { type: "inherit", name: "VALUE" },
      { type: "plain_text", name: "CAMELAI_USAGE_GUARD_QUARANTINE", text: "eligible-version" },
    ]));
    expect(metadata.bindings).not.toContainEqual(expect.objectContaining({ name: "SECRET" }));
    expect(metadata.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(metadata.keep_assets).toBe(true);
    expect(metadata.migrations).toBeUndefined();
    expect(metadata.observability.traces).toEqual({ enabled: true, persist: true, head_sampling_rate: 1 });
  });

  it("recognizes an already-installed quarantine on retry", async () => {
    const fetcher = vi.fn(async () => Response.json({
      success: true,
      result: { bindings: [{ type: "plain_text", name: "CAMELAI_USAGE_GUARD_QUARANTINE", text: "eligible-version" }] },
    }));
    await expect(quarantineDispatchScript({
      accountId: "account",
      dispatchNamespace: "namespace",
      scriptName: "demo--acme",
      apiToken: "token",
      expectedVersion: "eligible-version",
      fetcher: fetcher as unknown as typeof fetch,
    })).resolves.toBe("quarantine:eligible-version");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("refuses to overwrite a newer user deployment", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/settings")) return Response.json({ success: true, result: { bindings: [] } });
      return Response.json({ success: true, result: { deployment_id: "newer-version" } });
    });
    await expect(quarantineDispatchScript({
      accountId: "account",
      dispatchNamespace: "namespace",
      scriptName: "demo--acme",
      apiToken: "token",
      expectedVersion: "old-version",
      fetcher: fetcher as unknown as typeof fetch,
    })).rejects.toThrow("Refusing to quarantine stale deployment");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

type GuardTestEnv = {
  APP_DB: D1Database;
  APP_KV: KVNamespace;
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
  CF_DISPATCH_NAMESPACE: string;
  USAGE_GUARD_MODE: string;
};

function guardFetcher(options: {
  failSettingsOnce?: boolean;
  failTelemetry?: boolean;
  onTelemetry?: () => Promise<void>;
  /** 429s each namespace lookup answers before succeeding (Infinity: never succeeds). */
  rateLimitNamespaces?: Record<string, number>;
  extraNamespaces?: Array<{ namespaceId: string; rowsRead: number; rowsWritten: number }>;
  /** Rows the Analytics Engine SQL API answers for every window; the DO analytics then report none for the guard-state app. */
  ae?: Array<{ script: string; rows_read: number | string; rows_written: number | string }>;
  noDoUsage?: boolean;
} = {}) {
  let quarantined = false;
  let settingsFailed = false;
  const rateLimitsLeft = new Map(Object.entries(options.rateLimitNamespaces ?? {}));
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/analytics_engine/sql")) return Response.json({ data: options.ae ?? [] });
    if (url.endsWith("/graphql")) {
      await options.onTelemetry?.();
      if (options.failTelemetry) throw new Error("telemetry unavailable");
      return analyticsResponse([
        ...(options.noDoUsage ? [] : [{ namespaceId: "guard-state-namespace", rowsRead: 0, rowsWritten: 1_000_000 }]),
        ...(options.extraNamespaces ?? []),
      ]);
    }
    if (url.includes("/durable_objects/namespaces/")) {
      const namespaceId = url.slice(url.lastIndexOf("/") + 1);
      const left = rateLimitsLeft.get(namespaceId) ?? 0;
      if (left > 0) {
        rateLimitsLeft.set(namespaceId, left - 1);
        return Response.json({ success: false, errors: [{ message: "rate limited" }] }, { status: 429 });
      }
      return namespaceResponse(url, { "guard-state-namespace": "guard-state-app--acme" });
    }
    if (url.endsWith("/settings")) {
      if (options.failSettingsOnce && !settingsFailed) {
        settingsFailed = true;
        return Response.json({ success: false }, { status: 503 });
      }
      return Response.json({
        success: true,
        result: {
          bindings: [{ type: "durable_object_namespace", name: "DO", class_name: "AlarmDO" }],
        },
      });
    }
    if (init?.method === "PUT") {
      quarantined = true;
      return Response.json({ success: true, result: { deployment_id: "quarantine-version" } });
    }
    return Response.json({
      success: true,
      result: { script: { version_id: quarantined ? "quarantine-version" : "eligible-version" } },
    });
  });
}

async function stateEnv(appId: string, status: "active" | "probation" | "error" = "active") {
  const db = (testEnv as unknown as { APP_DB: D1Database }).APP_DB;
  await ensureUsageGuardSchema(db);
  await db.prepare("DELETE FROM app_usage_guard_state WHERE app_id = ? OR dispatch_script_name = 'guard-state-app--acme'")
    .bind(appId)
    .run();
  await db.prepare(`
    INSERT INTO app_usage_guard_state (
      app_id, dispatch_script_name, org_id, workspace_id, script_name, status,
      eligible_script_version, eligible_at, trace_audited_at, probation_until,
      consecutive_over_limit, artifact_cache_key, quarantine_attempts, next_retry_at, updated_at
    ) VALUES (?, 'guard-state-app--acme', 'org', 'workspace', 'guard-state-app', ?,
              'eligible-version', ?, ?, ?, 0, NULL, ?, ?, ?)
  `).bind(
    appId,
    status,
    Date.now() - 2 * 24 * 60 * 60_000,
    Date.now() - 2 * 24 * 60 * 60_000,
    status === "probation" ? Date.now() + 60 * 60_000 : null,
    status === "error" ? 1 : 0,
    status === "error" ? 0 : null,
    Date.now(),
  ).run();
  const registry = new Map<string, string>([[
    "script:guard-state-app--acme",
    JSON.stringify({ org_id: "org", org_slug: "acme", is_public: true, usage_guard_status: status }),
  ]]);
  const kv = {
    get: async (key: string | string[]) => Array.isArray(key) ? new Map(key.map((k) => [k, registry.get(k) ?? null])) : registry.get(key) ?? null,
    put: async (key: string, value: string) => { registry.set(key, value); },
    list: async ({ prefix = "" }: { prefix?: string }) => ({
      keys: [...registry.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  } as unknown as KVNamespace;
  return {
    env: {
      APP_DB: db,
      APP_KV: kv,
      CF_ACCOUNT_ID: "account",
      CF_API_TOKEN: "token",
      CF_DISPATCH_NAMESPACE: "namespace",
      USAGE_GUARD_MODE: "enforce",
    } satisfies GuardTestEnv,
    registry,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe.sequential("usage guard Dynamic Workers coverage", () => {
  it("queries Analytics Engine per window with sampling-scaled sums", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({
      data: [
        { script: "a--acme", rows_read: "6700000000.5", rows_written: 12 },
        { script: "idle--acme", rows_read: 0, rows_written: 0 },
      ],
    }));
    const usage = await queryAppUsageAnalyticsEngine({
      accountId: "acct", apiToken: "token", from: Date.UTC(2026, 10, 28, 10, 0), to: Date.UTC(2026, 10, 29, 10, 0),
      fetcher: fetcher as unknown as typeof fetch,
    });
    expect(usage).toEqual([{ scriptName: "a--acme", rowsRead: 6_700_000_001, rowsWritten: 12 }]);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("https://api.cloudflare.com/client/v4/accounts/acct/analytics_engine/sql");
    expect(String(init?.body)).toContain("SUM(_sample_interval * double1)");
    expect(String(init?.body)).toContain("FROM chiridion_app_usage_prod");
    expect(String(init?.body)).toContain("GROUP BY index1");
    expect(String(init?.body)).toContain("toDateTime('2026-11-28 10:00:00')");
  });

  it("suspends a dynamic app seen only by Analytics Engine through the registry, never the dispatch API", async () => {
    const appId = `ae-dynamic-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId, "probation");
    setup.registry.set("script:guard-state-app--acme", JSON.stringify({
      org_id: "org", org_slug: "acme", is_public: true, usage_guard_status: "probation", runtime_mode: "dynamic",
    }));
    const fetcher = guardFetcher({ noDoUsage: true, ae: [{ script: "guard-state-app--acme", rows_read: 30_000_000_000, rows_written: 0 }] });
    vi.stubGlobal("fetch", fetcher);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    let logCalls: unknown[][] = [];
    try {
      await runUsageGuard(setup.env, Date.now());
    } finally {
      logCalls = logSpy.mock.calls;
      logSpy.mockRestore();
    }
    expect(await setup.env.APP_DB.prepare("SELECT status, quarantine_version FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "suspended", quarantine_version: "dynamic:eligible-version" });
    expect(JSON.parse(setup.registry.get("script:guard-state-app--acme")!)).toMatchObject({
      usage_guard_status: "suspended", runtime_mode: "dynamic",
    });
    expect(fetcher.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("/dispatch/"))).toBe(false);
    const summary = JSON.parse(logCalls.find((call) => call[0] === "[usage-guard] run")![1] as string);
    expect(summary.sources).toMatchObject({ analyticsEngine: 1, durableObjects: 0, both: 0, analyticsEngineApps: 1 });
  });

  it("does not double-count an app reported by both sources", async () => {
    const appId = `ae-both-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId);
    vi.stubGlobal("fetch", guardFetcher({ ae: [{ script: "guard-state-app--acme", rows_read: 0, rows_written: 1_000_000 }] }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    let logCalls: unknown[][] = [];
    try {
      await runUsageGuard(setup.env, Date.now());
    } finally {
      logCalls = logSpy.mock.calls;
      logSpy.mockRestore();
    }
    const rows = await setup.env.APP_DB.prepare("SELECT DISTINCT rows_written FROM app_usage_guard_evaluations WHERE app_id = ?")
      .bind(appId).all<{ rows_written: number }>();
    expect(rows.results).toEqual([{ rows_written: 1_000_000 }]);
    const summary = JSON.parse(logCalls.find((call) => call[0] === "[usage-guard] run")![1] as string);
    expect(summary.sources).toMatchObject({ both: 1 });
  });

  it("backfills registry apps missing from guard state, idempotently and bounded by its cursor", async () => {
    const appId = `backfill-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId);
    const db = setup.env.APP_DB;
    await db.prepare("DELETE FROM app_usage_guard_state WHERE dispatch_script_name IN ('old-app--acme', 'exempt-app--acme')").run();
    await db.prepare("DELETE FROM app_usage_guard_backfill").run();
    setup.registry.set("script:old-app--acme", JSON.stringify({ org_id: "org", org_slug: "acme", runtime_mode: "dynamic" }));
    setup.registry.set("script:exempt-app--acme", JSON.stringify({ org_id: "org", org_slug: "acme", usage_guard_status: "exempt", usage_guard_eligible_version: "v9" }));
    setup.registry.set("script:malformed", "not json");
    vi.stubGlobal("fetch", guardFetcher({ noDoUsage: true }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runUsageGuard(setup.env, Date.now());
      await runUsageGuard(setup.env, Date.now() + 5 * 60_000);
    } finally {
      logSpy.mockRestore();
    }
    const registered = await db.prepare(`
      SELECT dispatch_script_name, app_id, status, eligible_script_version, eligible_at
      FROM app_usage_guard_state WHERE dispatch_script_name IN ('old-app--acme', 'exempt-app--acme') ORDER BY 1
    `).all();
    expect(registered.results).toEqual([
      { dispatch_script_name: "exempt-app--acme", app_id: "org:exempt-app", status: "exempt", eligible_script_version: "v9", eligible_at: 0 },
      { dispatch_script_name: "old-app--acme", app_id: "org:old-app", status: "active", eligible_script_version: "backfill:dynamic", eligible_at: 0 },
    ]);
    expect(await db.prepare("SELECT cursor, completed_at IS NOT NULL AS done FROM app_usage_guard_backfill WHERE id = 1").first())
      .toEqual({ cursor: null, done: 1 });
    // Shared D1: leave no tracked apps behind for the other tests' run summaries.
    await db.prepare("DELETE FROM app_usage_guard_state WHERE dispatch_script_name IN ('old-app--acme', 'exempt-app--acme')").run();
    await db.prepare("DELETE FROM app_usage_guard_backfill").run();
  });
});

describe.sequential("usage guard state machine", () => {
  it("requires two normal strikes, quarantines without an artifact, and suspends", async () => {
    const appId = `state-two-strikes-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId);
    vi.stubGlobal("fetch", guardFetcher());
    const now = Date.now();

    await runUsageGuard(setup.env, now);
    expect(await setup.env.APP_DB.prepare("SELECT status, consecutive_over_limit FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "warned", consecutive_over_limit: 1 });

    await runUsageGuard(setup.env, now + 5 * 60_000);
    expect(await setup.env.APP_DB.prepare("SELECT status, quarantine_version FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "suspended", quarantine_version: "quarantine-version" });
    expect(JSON.parse(setup.registry.get("script:guard-state-app--acme")!)).toMatchObject({
      usage_guard_status: "suspended",
    });
  });

  it("suspends an app over the threshold even when some namespace lookups 429", async () => {
    const appId = `state-429-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId, "probation");
    // The app's own namespace answers 429 twice before resolving; another
    // namespace with usage never resolves. The old code threw on the first 429
    // and evaluated nothing; now the app is attributed on retry and suspended,
    // and the unresolvable namespace is reported, not fatal.
    const fetcher = guardFetcher({
      rateLimitNamespaces: { "guard-state-namespace": 2, "never-resolves": Number.POSITIVE_INFINITY },
      extraNamespaces: [{ namespaceId: "never-resolves", rowsRead: 50_000_000, rowsWritten: 0 }],
    });
    vi.stubGlobal("fetch", fetcher);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    let errorCalls: unknown[][] = [];
    let logCalls: unknown[][] = [];
    try {
      await runUsageGuard(setup.env, Date.now(), { sleep: async () => {} });
    } finally {
      errorCalls = errorSpy.mock.calls;
      logCalls = logSpy.mock.calls;
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
    expect(await setup.env.APP_DB.prepare("SELECT status FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "suspended" });
    // One resolver per run: the never-resolving namespace was tried exactly
    // NAMESPACE_LOOKUP_ATTEMPTS times in total, not once per window.
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith("/never-resolves"))).toHaveLength(NAMESPACE_LOOKUP_ATTEMPTS);
    expect(errorCalls).toContainEqual([
      "[usage-guard] namespace owners unresolved this run; their usage is not attributed",
      expect.objectContaining({ count: 1, namespaceIds: ["never-resolves"] }),
    ]);
    const summary = logCalls.find((call) => call[0] === "[usage-guard] run");
    expect(summary).toBeDefined();
    expect(JSON.parse(summary![1] as string)).toMatchObject({
      mode: "enforce",
      decisions: { suspend: 1 },
      suspendCalls: 1,
      unresolvedNamespaces: 1,
      top: [expect.objectContaining({ app: "guard-state-app--acme", action: "suspend" })],
    });
  });

  it("suspends a probation breach on the first strike", async () => {
    const appId = `state-probation-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId, "probation");
    vi.stubGlobal("fetch", guardFetcher());

    await runUsageGuard(setup.env, Date.now());
    expect(await setup.env.APP_DB.prepare("SELECT status FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "suspended" });
  });

  it("records a failed quarantine and retries it after backoff", async () => {
    const appId = `state-retry-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId, "error");
    vi.stubGlobal("fetch", guardFetcher({ failSettingsOnce: true }));
    const now = Date.now();

    await runUsageGuard(setup.env, now);
    const failed = await setup.env.APP_DB.prepare(
      "SELECT status, quarantine_attempts, next_retry_at FROM app_usage_guard_state WHERE app_id = ?",
    ).bind(appId).first<{ status: string; quarantine_attempts: number; next_retry_at: number }>();
    expect(failed).toMatchObject({ status: "error", quarantine_attempts: 2 });
    expect(failed!.next_retry_at).toBeGreaterThan(now);

    await runUsageGuard(setup.env, failed!.next_retry_at + 1);
    expect(await setup.env.APP_DB.prepare("SELECT status FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "suspended" });
  });

  it("retries a persisted quarantine before telemetry collection", async () => {
    const appId = `state-retry-no-telemetry-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId, "error");
    vi.stubGlobal("fetch", guardFetcher({ failTelemetry: true }));

    await expect(runUsageGuard(setup.env, Date.now())).rejects.toThrow("telemetry unavailable");
    expect(await setup.env.APP_DB.prepare("SELECT status FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "suspended" });
  });

  it("abandons a stale enforcement claim without changing the registry", async () => {
    const appId = `state-stale-claim-${crypto.randomUUID()}`;
    const setup = await stateEnv(appId);
    let changed = false;
    vi.stubGlobal("fetch", guardFetcher({
      onTelemetry: async () => {
        if (changed) return;
        changed = true;
        await setup.env.APP_DB.prepare(`
          UPDATE app_usage_guard_state
          SET eligible_script_version = 'new-user-version', status = 'probation', updated_at = ?
          WHERE app_id = ?
        `).bind(Date.now(), appId).run();
      },
    }));

    await runUsageGuard(setup.env, Date.now());
    expect(await setup.env.APP_DB.prepare("SELECT status, eligible_script_version FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "probation", eligible_script_version: "new-user-version" });
    expect(JSON.parse(setup.registry.get("script:guard-state-app--acme")!)).toMatchObject({
      usage_guard_status: "active",
    });
  });
});

describe.sequential("usage guard exemptions mid-run", () => {
  async function exempt(db: D1Database, appId: string) {
    await db.prepare("UPDATE app_usage_guard_state SET status = 'exempt', reason_code = 'ops_exempt' WHERE app_id = ?")
      .bind(appId).run();
  }

  async function events(db: D1Database, appId: string) {
    const result = await db.prepare("SELECT event_type FROM app_usage_guard_events WHERE app_id = ? ORDER BY created_at")
      .bind(appId).all<{ event_type: string }>();
    return result.results.map((row) => row.event_type);
  }

  async function struckOnce(appId: string) {
    const setup = await stateEnv(appId);
    await setup.env.APP_DB.prepare("UPDATE app_usage_guard_state SET status = 'warned', consecutive_over_limit = 1 WHERE app_id = ?")
      .bind(appId).run();
    return setup;
  }

  it("does not overwrite an exemption made during telemetry collection", async () => {
    for (const [label, prepare] of [["warn", stateEnv], ["suspend", struckOnce]] as const) {
      const appId = `exempt-mid-run-${label}-${crypto.randomUUID()}`;
      const setup = await prepare(appId);
      const fetcher = guardFetcher({ onTelemetry: () => exempt(setup.env.APP_DB, appId) });
      vi.stubGlobal("fetch", fetcher);

      await runUsageGuard(setup.env, Date.now());

      expect(await setup.env.APP_DB.prepare("SELECT status, reason_code, consecutive_over_limit FROM app_usage_guard_state WHERE app_id = ?")
        .bind(appId).first()).toMatchObject({ status: "exempt", reason_code: "ops_exempt", consecutive_over_limit: label === "warn" ? 0 : 1 });
      expect(fetcher.mock.calls.some((call) => call[1]?.method === "PUT")).toBe(false);
      // Untouched: the registry was seeded "active".
      expect(JSON.parse(setup.registry.get("script:guard-state-app--acme")!).usage_guard_status).toBe("active");
      expect(await events(setup.env.APP_DB, appId)).toContain(
        label === "warn" ? "state_update_skipped_stale" : "enforcement_deferred_stale_claim",
      );
    }
  });

  it("does not quarantine an app exempted after the enforcement claim", async () => {
    const appId = `exempt-after-claim-${crypto.randomUUID()}`;
    const setup = await struckOnce(appId);
    const kv = setup.env.APP_KV;
    setup.env.APP_KV = {
      get: ((key: string | string[]) => Array.isArray(key) ? kv.get(key, "text") : kv.get(key)) as KVNamespace["get"],
      put: async (key: string, value: string) => {
        await kv.put(key, value);
        if (JSON.parse(value).usage_guard_status === "suspending") await exempt(setup.env.APP_DB, appId);
      },
    } as unknown as KVNamespace;
    const fetcher = guardFetcher();
    vi.stubGlobal("fetch", fetcher);

    await runUsageGuard(setup.env, Date.now());

    expect(await setup.env.APP_DB.prepare("SELECT status, quarantine_version FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "exempt", quarantine_version: null });
    expect(fetcher.mock.calls.some((call) => call[1]?.method === "PUT")).toBe(false);
    expect(JSON.parse(setup.registry.get("script:guard-state-app--acme")!)).toMatchObject({
      usage_guard_status: "exempt",
      usage_guard_reason: "ops_exempt",
    });
    expect(await events(setup.env.APP_DB, appId)).toContain("enforcement_deferred_stale_claim");
  });

  it("keeps an exemption made while the quarantine was being installed", async () => {
    const appId = `exempt-during-quarantine-${crypto.randomUUID()}`;
    const setup = await struckOnce(appId);
    const base = guardFetcher();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") await exempt(setup.env.APP_DB, appId);
      return base(input, init);
    }));

    await runUsageGuard(setup.env, Date.now());

    expect(await setup.env.APP_DB.prepare("SELECT status, suspended_at FROM app_usage_guard_state WHERE app_id = ?")
      .bind(appId).first()).toMatchObject({ status: "exempt", suspended_at: null });
    expect(JSON.parse(setup.registry.get("script:guard-state-app--acme")!).usage_guard_status).toBe("exempt");
    expect(await events(setup.env.APP_DB, appId)).toContain("quarantine_superseded");
  });
});

describe.sequential("deploy eligibility", () => {
  const db = (testEnv as unknown as { APP_DB: D1Database }).APP_DB;

  async function seed(
    appId: string,
    status: string,
    reason: string | null = null,
    decision: string | null = null,
    identity = { scriptName: appId, dispatchScriptName: `${appId}--acme`, orgId: "org", workspaceId: "workspace" },
  ) {
    await ensureUsageGuardSchema(db);
    await db.prepare("DELETE FROM app_usage_guard_state WHERE app_id = ?").bind(appId).run();
    await db.prepare(`
      INSERT INTO app_usage_guard_state (
        app_id, dispatch_script_name, org_id, workspace_id, script_name, status,
        eligible_script_version, eligible_at, probation_until, consecutive_over_limit,
        reason_code, decision_json, suspended_at, quarantine_version, quarantine_attempts, next_retry_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'old-version', 1, 5, 3, ?, ?, 7, 'quarantine-version', 2, 9, 1)
    `).bind(
      appId, identity.dispatchScriptName, identity.orgId, identity.workspaceId, identity.scriptName, status, reason, decision,
    ).run();
  }

  function mark(appId: string, recovering: boolean, now = 1_000_000) {
    return markUsageGuardEligible({
      db,
      appId,
      dispatchScriptName: `${appId}--acme`,
      orgId: "org",
      workspaceId: "workspace",
      scriptName: appId,
      scriptVersion: "new-version",
      artifactCacheKey: "artifact-2",
      recovering,
      now,
    });
  }

  function row(appId: string) {
    return db.prepare("SELECT * FROM app_usage_guard_state WHERE app_id = ?").bind(appId).first<Record<string, unknown>>();
  }

  const resetFields = {
    eligible_script_version: "new-version",
    eligible_at: 1_000_000,
    consecutive_over_limit: 0,
    suspended_at: null,
    quarantine_version: null,
    quarantine_attempts: 0,
    next_retry_at: null,
    artifact_cache_key: "artifact-2",
    updated_at: 1_000_000,
  };

  it.each([false, true])("keeps an exempt app exempt with its reason (recovering: %s)", async (recovering) => {
    const appId = `eligible-exempt-${crypto.randomUUID()}`;
    await seed(appId, "exempt", "customer_read_heavy", "{\"by\":\"ops\"}");

    expect(await mark(appId, recovering)).toEqual({ status: "exempt", probationUntil: null, reasonCode: "customer_read_heavy" });
    expect(await row(appId)).toMatchObject({
      ...resetFields,
      status: "exempt",
      probation_until: null,
      reason_code: "customer_read_heavy",
      decision_json: "{\"by\":\"ops\"}",
    });
  });

  it("still resets non-exempt apps to active or probation", async () => {
    const warned = `eligible-warned-${crypto.randomUUID()}`;
    await seed(warned, "warned", "cost_60m", "{}");
    expect(await mark(warned, false)).toEqual({ status: "active", probationUntil: null, reasonCode: null });
    expect(await row(warned)).toMatchObject({ ...resetFields, status: "active", probation_until: null, reason_code: null, decision_json: null });

    const suspended = `eligible-suspended-${crypto.randomUUID()}`;
    await seed(suspended, "suspended", "cost_60m", "{}");
    const probationUntil = 1_000_000 + USAGE_GUARD_PROBATION_MS;
    expect(await mark(suspended, false)).toEqual({ status: "probation", probationUntil, reasonCode: null });
    expect(await row(suspended)).toMatchObject({ ...resetFields, status: "probation", probation_until: probationUntil, reason_code: null });

    const fresh = `eligible-new-${crypto.randomUUID()}`;
    await ensureUsageGuardSchema(db);
    expect(await mark(fresh, true)).toEqual({ status: "probation", probationUntil, reasonCode: null });
  });

  it.each(["active", "suspended"] as const)(
    "mirrors exempt into the dispatcher registry on redeploy (registry was %s)",
    async (registryStatus) => {
      const bindings = testEnv as unknown as TestEnv;
      const { userId } = await createUser(
        bindings, `guard-registry-${crypto.randomUUID()}@example.test`, "password123", "App Owner",
      );
      const { org, defaultWorkspaceId } = await createOrg(bindings, "Guard Registry Org", userId);
      const scriptName = "eligible-registry";
      const appId = `${org.id}:${scriptName}`;
      const identity = {
        scriptName,
        dispatchScriptName: `${scriptName}--${org.slug}`,
        orgId: org.id,
        workspaceId: defaultWorkspaceId,
      };
      const orgStub = bindings.ORG.get(bindings.ORG.idFromName(org.id));
      await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
      await seed(appId, "exempt", "customer_read_heavy", null, identity);
      const registryKey = `script:${identity.dispatchScriptName}`;
      await bindings.APP_KV.put(
        registryKey,
        JSON.stringify({ org_id: org.id, org_slug: org.slug, is_public: true, usage_guard_status: registryStatus }),
      );

      const script = await orgStub.getWorkerScript(scriptName);
      await refreshAppRegistryAfterDeploy(testEnv as unknown as Env, {
        expectedInstance: { exists: true, instanceId: script!.app_instance_id },
        ...identity,
        orgSlug: org.slug,
        hostname: "camelai.dev",
        scriptVersion: "new-version",
      });

      await expect(bindings.APP_KV.get(registryKey, "json")).resolves.toMatchObject({
        is_public: true,
        usage_guard_status: "exempt",
        usage_guard_eligible_version: "new-version",
        usage_guard_probation_until: null,
        usage_guard_reason: "customer_read_heavy",
      });
      expect(await row(appId)).toMatchObject({ status: "exempt", eligible_script_version: "new-version" });
    },
  );
});
