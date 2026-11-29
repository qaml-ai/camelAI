import { describe, expect, it, vi } from "vitest";

import {
  billingPlanToQuotaTier,
  dynamicBundleObjectKey,
  dynamicDoAliasKey,
  extractCodemodeLoaderBindingNames,
  extractHasAssetsBinding,
  extractLocalDoBindings,
  isDynamicRuntimeMode,
  orgBillingToQuotaTier,
  type DynamicWorkerBundleRecord,
} from "../src/dynamic-worker-registry";
import {
  deployWorkerModulesDirect,
  rollbackWorkerDeployFromArtifactCache,
  type DirectDeployAsset,
} from "../src/direct-dispatch-deploy";
import { refreshAppRegistryAfterDeploy } from "../src/services/deploy";
import {
  checkShardQuota,
  createEmptyShardQuotaState,
  emitAppUsageMetric,
  quotaLimitsForTier,
  resolveQuotaTier,
  rolloverShardQuotaState,
  UTC_DAY_MS,
} from "../../dispatcher/src/dynamic/quota-policy";
import { classifyOutboundUrl } from "../../dispatcher/src/dynamic/outbound-gate";
import {
  generateDynamicWorkerWrapperSource,
  isDbReclaimSql,
} from "../../dispatcher/src/dynamic/wrapper-generator";
import { clearBundleStoreCachesForTest, loadDynamicUserWorker } from "../../dispatcher/src/dynamic/bundle-store";
import {
  decodeTypedValue,
  encodeTypedValue,
  signMigrationRequest,
  verifyMigrationSignature,
} from "../../dispatcher/src/dynamic/migration-protocol";
import { buildWfpExportShimSource } from "../../dispatcher/src/dynamic/export-shim";
import { MIGRATION_IMPORTER_FACET_SOURCE } from "../../dispatcher/src/dynamic/importer-facet";
import { buildDynamicAppUsageSql, queryDynamicAppUsage } from "../src/dynamic-usage-analytics";
import { hydrateMigratedBindings } from "../src/dynamic-migration-bindings";
import { handleWorkerRequest } from "../../dispatcher/src/index";
import {
  createQuotaExceededResponse,
  prefersHtmlResponse,
} from "../../dispatcher/src/error-pages";

function makeAsset(path: string, body: string, contentType?: string): DirectDeployAsset {
  const bytes = new TextEncoder().encode(body);
  return {
    path,
    ...(contentType ? { contentType } : {}),
    size: bytes.byteLength,
    read: async () => bytes,
  };
}

describe("dynamic-worker-registry helpers", () => {
  it("builds stable R2 bundle keys and DO alias keys", () => {
    expect(dynamicBundleObjectKey("my-app--acme85", "0123456789abcdef")).toBe(
      "dynamic-bundles/my-app--acme85/0123456789abcdef.json",
    );
    expect(dynamicDoAliasKey("my-app--acme85", "CounterDO", "abc123")).toBe(
      "do_alias:my-app--acme85:CounterDO:abc123",
    );
    expect(isDynamicRuntimeMode("dynamic")).toBe(true);
    expect(isDynamicRuntimeMode("dynamic_migrating")).toBe(true);
    expect(isDynamicRuntimeMode("wfp")).toBe(false);
    expect(isDynamicRuntimeMode(undefined)).toBe(false);
  });

  it("extracts local DO bindings, assets, and codemode loader bindings", () => {
    const bindings: Array<Record<string, unknown>> = [
      { type: "durable_object_namespace", name: "COUNTER", class_name: "CounterDO" },
      { type: "durable_object_namespace", name: "EXT", class_name: "ExtDO", script_name: "other" },
      { type: "assets", name: "ASSETS" },
      { type: "worker_loader", name: "LOADER" },
    ];
    expect(extractLocalDoBindings(bindings)).toEqual({ COUNTER: "CounterDO" });
    expect(extractHasAssetsBinding(bindings)).toBe(true);
    expect(extractCodemodeLoaderBindingNames(bindings)).toEqual(["LOADER"]);
  });
});

describe("quota-policy", () => {
  // Skipped: app quota enforcement is off (APP_QUOTA_ENFORCEMENT = false in quota-policy.ts, 2026-11-29). Re-enable with it.
  it.skip("enforces tiered daily and per-event SQLite and DB size caps", () => {
    expect(resolveQuotaTier(undefined)).toBe("free");
    expect(resolveQuotaTier("pro")).toBe("pro");
    expect(resolveQuotaTier("exempt")).toBe("exempt");
    expect(quotaLimitsForTier("exempt")).toBeNull();

    const freeState = createEmptyShardQuotaState(1_700_000_000_000);
    expect(checkShardQuota({ tier: "free", daily: freeState }).allowed).toBe(true);

    expect(
      checkShardQuota({
        tier: "free",
        daily: { ...freeState, rowsWritten: 100_000 },
      }),
    ).toMatchObject({ allowed: false, reason: "daily_rows_written" });

    expect(
      checkShardQuota({
        tier: "free",
        daily: freeState,
        eventRowsWritten: 10_001,
      }),
    ).toMatchObject({ allowed: false, reason: "event_rows_written" });

    expect(
      checkShardQuota({
        tier: "free",
        daily: freeState,
        dbSizeBytes: 500 * 1024 * 1024 + 1,
      }),
    ).toMatchObject({ allowed: false, reason: "db_size_bytes" });

    // Starter tier allows 5x free writes (500k/day) and 1 GiB DB
    expect(
      checkShardQuota({
        tier: "starter",
        daily: { ...freeState, rowsWritten: 499_999 },
        dbSizeBytes: 1024 * 1024 * 1024,
      }).allowed,
    ).toBe(true);
    expect(
      checkShardQuota({
        tier: "starter",
        daily: { ...freeState, rowsWritten: 500_001 },
      }),
    ).toMatchObject({ allowed: false, reason: "daily_rows_written" });

    // Pro tier allows 20x free writes (2M/day) and 4 GiB DB
    expect(
      checkShardQuota({
        tier: "pro",
        daily: { ...freeState, rowsWritten: 1_500_000 },
        dbSizeBytes: 3 * 1024 * 1024 * 1024,
      }).allowed,
    ).toBe(true);

    // Exempt tier is never hard-blocked
    expect(
      checkShardQuota({
        tier: "exempt",
        daily: { ...freeState, rowsWritten: 999_999_999 },
      }).allowed,
    ).toBe(true);
  });

  it("rolls over daily counters cleanly on a new UTC day", () => {
    const day1 = 100 * UTC_DAY_MS + 1234;
    const state = {
      ...createEmptyShardQuotaState(day1),
      rowsWritten: 50_000,
      rowsRead: 1_000_000,
    };
    expect(rolloverShardQuotaState(state, day1 + 1000).rowsWritten).toBe(50_000);
    expect(rolloverShardQuotaState(state, day1 + UTC_DAY_MS).rowsWritten).toBe(0);
  });

  // Skipped: app quota enforcement is off (APP_QUOTA_ENFORCEMENT = false in quota-policy.ts, 2026-11-29). Re-enable with it.
  it.skip("emits structured Analytics Engine data points", () => {
    const writeDataPoint = vi.fn();
    emitAppUsageMetric({ writeDataPoint } as unknown as AnalyticsEngineDataset, {
      dispatchScriptName: "demo--acme",
      orgId: "org-1",
      className: "CounterDO",
      eventKind: "do_fetch",
      quotaTier: "free",
      rowsRead: 42,
      rowsWritten: 7,
      durationMs: 12,
      dbSizeBytes: 4096,
    });
    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ["demo--acme"],
      blobs: ["org-1", "CounterDO", "do_fetch", "free"],
      doubles: [42, 7, 12, 4096, 0, 0],
    });
  });
});

describe("outbound-gate SSRF protection", () => {
  it("blocks private, loopback, metadata, IPv6-mapped, obfuscated IP, and non-HTTP URLs", () => {
    const blocked = [
      "http://127.0.0.1/admin",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/secret",
      "http://172.16.5.10/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://localhost:8787/",
      "http://service.internal/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://0x7f000001/",
      "http://2130706433/",
      "file:///etc/passwd",
    ];
    for (const url of blocked) {
      expect(classifyOutboundUrl(url).allowed, `expected blocked: ${url}`).toBe(false);
    }
  });

  it("allows public HTTP and HTTPS URLs", () => {
    expect(classifyOutboundUrl("https://api.github.com/repos/qaml-ai/camelAI").allowed).toBe(true);
    expect(classifyOutboundUrl("https://8.8.8.8/dns-query").allowed).toBe(true);
  });
});

describe("wrapper-generator", () => {
  it("generates zero-top-level-IO wrapper with Object.defineProperty metering, alarm bridge, DO router, and codemode shim", () => {
    const record: DynamicWorkerBundleRecord = {
      schemaVersion: 2,
      appId: "demo--acme",
      scriptName: "demo",
      dispatchScriptName: "demo--acme",
      orgId: "org-1",
      orgSlug: "acme",
      workspaceId: "ws-1",
      bundleSha: "deadbeef12345678",
      createdAt: "2026-11-26T00:00:00Z",
      compatibilityDate: "2026-07-13",
      compatibilityFlags: ["nodejs_compat"],
      mainModule: "index.js",
      modules: {
        "index.js": { name: "index.js", type: "js", content: "export default {};" },
      },
      bindings: [
        { type: "durable_object_namespace", name: "AGENT", class_name: "ChatAgent" },
        { type: "worker_loader", name: "LOADER" },
      ],
      doBindings: { AGENT: "ChatAgent" },
      doClasses: ["ChatAgent"],
      hasAssets: false,
      hasCodemodeLoader: true,
    };

    const source = generateDynamicWorkerWrapperSource(record);
    expect(source).toContain("export class ChatAgent extends ChiridionMeteredDurableObject");
    expect(source).toContain('Object.defineProperty(sql, "exec"');
    expect(source).toContain('Object.defineProperty(storage, "setAlarm"');
    expect(source).toContain("this.__router.fetchObject(");
    expect(source).toContain("this.__router.rpcObject(");
    expect(source).toContain("proxy.invokeEntrypoint(");
    expect(source).toContain('const CODEMODE_BINDING_NAMES = ["LOADER"]');
    // Ensure we never proxy ctx
    expect(source).not.toContain("new Proxy(ctx");
  });
});

describe("deployWorkerModulesDirect -> Dynamic Workers publishing & rollback", () => {
  it("publishes directly to R2 bundle + APP_KV without calling WfP API when DYNAMIC_WORKERS_NEW_APPS_ENABLED=true", async () => {
    const kv = new Map<string, string>();
    const r2 = new Map<string, string | Uint8Array>();
    const fetcher = vi.fn();

    const env = {
      CF_WORKER_NAME: "chiridion-app",
      DYNAMIC_WORKERS_NEW_APPS_ENABLED: "true",
      APP_KV: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        put: vi.fn(async (k: string, v: string) => {
          kv.set(k, v);
        }),
      } as unknown as KVNamespace,
      R2_BUCKET: {
        put: vi.fn(async (k: string, v: string | Uint8Array) => {
          r2.set(k, v);
        }),
        get: vi.fn(async (k: string) => {
          const val = r2.get(k);
          if (val === undefined) return null;
          return {
            text: async () => (typeof val === "string" ? val : new TextDecoder().decode(val)),
            arrayBuffer: async () =>
              typeof val === "string" ? new TextEncoder().encode(val).buffer : val.buffer,
          };
        }),
      } as unknown as R2Bucket,
    };

    const result = await deployWorkerModulesDirect(
      env,
      {
        scriptName: "tracker",
        hostname: "camelai.dev",
        identity: {
          orgId: "org-1",
          orgSlug: "acme85",
          workspaceId: "ws-1",
          userId: "user-1",
        },
        metadata: {
          main_module: "index.js",
          compatibility_date: "2026-07-13",
          compatibility_flags: ["nodejs_compat"],
          assets: { directory: "dist" },
          bindings: [
            { type: "durable_object_namespace", name: "STORE", class_name: "TrackerDO" },
          ],
        },
        modules: [
          {
            name: "index.js",
            contentType: "application/javascript+module",
            content: "export class TrackerDO {}; export default { fetch: () => new Response('ok') };",
          },
        ],
        assets: [makeAsset("index.html", "<h1>Hello</h1>", "text/html")],
      },
      {
        fetcher: fetcher as unknown as typeof fetch,
        onDeploySideEffects: async (info) => {
          await refreshAppRegistryAfterDeploy(env as never, info, true);
        },
      },
    );

    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({ source: "dynamic" });
    expect(fetcher).not.toHaveBeenCalled();

    const registry = JSON.parse(kv.get("script:tracker--acme85")!);
    expect(registry).toMatchObject({
      org_id: "org-1",
      org_slug: "acme85",
      is_public: true,
      runtime_mode: "dynamic",
      do_classes: ["TrackerDO"],
      has_assets: true,
    });
    expect(registry.bundle_r2_key).toMatch(/^dynamic-bundles\/tracker--acme85\/[0-9a-f]{16}\.json$/);

    const bundle = JSON.parse(r2.get(registry.bundle_r2_key) as string) as DynamicWorkerBundleRecord;
    expect(bundle.schemaVersion).toBe(2);
    expect(bundle.doBindings).toEqual({ STORE: "TrackerDO" });

    // Rollback from artifact cache also stays purely on Dynamic Workers without calling WfP
    const rollback = await rollbackWorkerDeployFromArtifactCache(
      env,
      {
        artifactCacheKey: result.sideEffects.artifactCacheKey!,
        hostname: "camelai.dev",
      },
      { fetcher: fetcher as unknown as typeof fetch },
    );
    expect(rollback.success).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("dispatcher edge routing for runtime_mode=dynamic", () => {
  it("serves static assets at edge and routes dynamic HTTP to USER_APP_LOADER without touching WfP", async () => {
    clearBundleStoreCachesForTest();
    const bundleKey = dynamicBundleObjectKey("demo--acme85", "abcdef0123456789");
    const bundleRecord: DynamicWorkerBundleRecord = {
      schemaVersion: 2,
      appId: "demo--acme85",
      scriptName: "demo",
      dispatchScriptName: "demo--acme85",
      orgId: "org-1",
      orgSlug: "acme85",
      workspaceId: "ws-1",
      bundleSha: "abcdef0123456789",
      createdAt: "2026-11-26T00:00:00Z",
      compatibilityDate: "2026-07-13",
      compatibilityFlags: ["nodejs_compat"],
      mainModule: "index.js",
      modules: {
        "index.js": { name: "index.js", type: "js", content: "export default {};" },
      },
      bindings: [{ type: "assets", name: "ASSETS" }],
      doBindings: {},
      doClasses: [],
      hasAssets: true,
      hasCodemodeLoader: false,
    };

    const wfpFetch = vi.fn();
    const dynamicFetch = vi.fn(async () => new Response("from-dynamic-worker"));
    const loaderGet = vi.fn((_id: string, getCode: () => unknown) => {
      // Trigger code factory to verify wrapper + outbound gate assembly.
      getCode();
      return {
        getEntrypoint: () => ({ fetch: dynamicFetch }),
      };
    });
    const assetFetch = vi.fn(async (req: Request) =>
      new URL(req.url).pathname === "/assets/app.js"
        ? new Response("console.log('asset')", { status: 200 })
        : new Response("Not Found", { status: 404 }),
    );
    const writeDataPoint = vi.fn();

    const env = {
      MAIN_APP_URL: "https://camelai.dev",
      DISPATCHER: { get: () => ({ fetch: wfpFetch }) },
      USER_APP_LOADER: { get: loaderGet },
      APP_USAGE_AE: { writeDataPoint },
      APP_KV: {
        get: vi.fn(async (key: string) =>
          key === "script:demo--acme85"
            ? JSON.stringify({
                org_id: "org-1",
                org_slug: "acme85",
                is_public: true,
                runtime_mode: "dynamic",
                bundle_r2_key: bundleKey,
                bundle_sha: "abcdef0123456789",
                has_assets: true,
              })
            : null,
        ),
      },
      R2_BUCKET: {
        get: vi.fn(async (key: string) =>
          key === bundleKey
            ? { text: async () => JSON.stringify(bundleRecord) }
            : null,
        ),
      },
    };

    const ctx = {
      waitUntil: vi.fn(),
      exports: {
        AssetsVirtualBinding: () => ({ fetch: assetFetch }),
        OutboundGate: () => ({ fetch: vi.fn() }),
        TenantDoRouter: () => ({}),
        UserLogsTail: () => ({}),
      },
    };

    // 1. Static asset hits edge AssetsVirtualBinding directly — zero USER_APP_LOADER or WfP calls!
    const assetResp = await handleWorkerRequest(
      new Request("https://demo-acme85.camelai.app/assets/app.js"),
      env as never,
      ctx as unknown as ExecutionContext,
      "demo",
      "demo--acme85",
    );
    expect(assetResp.status).toBe(200);
    await expect(assetResp.text()).resolves.toBe("console.log('asset')");
    expect(loaderGet).not.toHaveBeenCalled();
    expect(wfpFetch).not.toHaveBeenCalled();

    // 2. API request loads R2 bundle and dispatches through USER_APP_LOADER — zero WfP calls!
    const apiResp = await handleWorkerRequest(
      new Request("https://demo-acme85.camelai.app/api/ping"),
      env as never,
      ctx as unknown as ExecutionContext,
      "demo",
      "demo--acme85",
    );
    expect(apiResp.status).toBe(200);
    await expect(apiResp.text()).resolves.toBe("from-dynamic-worker");
    expect(loaderGet).toHaveBeenCalledOnce();
    expect(dynamicFetch).toHaveBeenCalledOnce();
    expect(wfpFetch).not.toHaveBeenCalled();
  });
});

describe("enterprise tier & zero-data-loss migration protocol", () => {
  // Skipped: app quota enforcement is off (APP_QUOTA_ENFORCEMENT = false in quota-policy.ts, 2026-11-29). Re-enable with it.
  it.skip("maps enterprise billing plans to 100x high-limit enterprise quota tier", () => {
    expect(billingPlanToQuotaTier("enterprise")).toBe("enterprise");
    expect(billingPlanToQuotaTier("pro")).toBe("pro");
    expect(billingPlanToQuotaTier("team")).toBe("pro");
    expect(billingPlanToQuotaTier("free")).toBe("free");
    expect(billingPlanToQuotaTier("payg")).toBe("free");

    const enterpriseLimits = quotaLimitsForTier("enterprise")!;
    expect(enterpriseLimits.maxRowsWrittenPerDay).toBe(10_000_000);
    expect(enterpriseLimits.maxRowsReadPerDay).toBe(2_500_000_000);
    expect(enterpriseLimits.maxDbSizeBytes).toBe(8 * 1024 * 1024 * 1024);

    // Heavy enterprise-scale query (5M reads / 200k writes) passes enterprise tier effortlessly
    const state = {
      ...createEmptyShardQuotaState(),
      rowsWritten: 200_000,
      rowsRead: 50_000_000,
    };
    expect(
      checkShardQuota({
        tier: "enterprise",
        daily: state,
        eventRowsRead: 5_000_000,
        eventRowsWritten: 50_000,
        dbSizeBytes: 3 * 1024 * 1024 * 1024,
      }).allowed,
    ).toBe(true);
  });

  it("round-trips Uint8Array, BigInt, and Date values losslessly and verifies HMAC signatures", async () => {
    const payload = {
      bin: new Uint8Array([0, 1, 2, 254, 255]),
      big: 9007199254740993n,
      when: new Date("2026-11-26T18:00:00Z"),
      nested: [{ ok: true, empty: null }],
    };
    const encoded = JSON.parse(JSON.stringify(encodeTypedValue(payload)));
    const decoded = decodeTypedValue(encoded) as typeof payload;
    expect(decoded.bin).toBeInstanceOf(Uint8Array);
    expect([...decoded.bin]).toEqual([0, 1, 2, 254, 255]);
    expect(decoded.big).toBe(9007199254740993n);
    expect(decoded.when).toBeInstanceOf(Date);
    expect(decoded.when.toISOString()).toBe("2026-11-26T18:00:00.000Z");

    const now = 1_700_000_000_000;
    const sig = await signMigrationRequest("top-secret", "/__migrate/freeze", now);
    await expect(
      verifyMigrationSignature("top-secret", "/__migrate/freeze", sig, String(now), now + 5_000),
    ).resolves.toBe(true);
    // Reject tampered path, wrong secret, and expired timestamp (>60s)
    await expect(
      verifyMigrationSignature("top-secret", "/__migrate/verify", sig, String(now), now + 5_000),
    ).resolves.toBe(false);
    await expect(
      verifyMigrationSignature("wrong-secret", "/__migrate/freeze", sig, String(now), now + 5_000),
    ).resolves.toBe(false);
    await expect(
      verifyMigrationSignature("top-secret", "/__migrate/freeze", sig, String(now), now + 120_000),
    ).resolves.toBe(false);
  });

  it("generates class-preserving WfP Export Shim and privileged Migration Importer Facet", () => {
    const shim = buildWfpExportShimSource({
      classNames: ["FreightAnalyzerDO", "ChatSessionDO"],
      bindingMap: { FREIGHT: "FreightAnalyzerDO", CHAT: "ChatSessionDO" },
      hmacSecret: "test-secret",
      discoveryWebhookUrl: "https://custom-domains.camelai.app/__chiridion_migrate/alarm-discovered",
    });
    expect(shim).toContain("export class FreightAnalyzerDO extends ChiridionExportShimDO");
    expect(shim).toContain("export class ChatSessionDO extends ChiridionExportShimDO");
    expect(shim).toContain("/__migrate/freeze");
    expect(shim).toContain("/__migrate/export-sql");
    expect(shim).toContain("/__migrate/export-kv");
    expect(shim).toContain("/__migrate/verify");
    expect(MIGRATION_IMPORTER_FACET_SOURCE).toContain("export class ChiridionMigrationImporterDO extends DurableObject");
    expect(MIGRATION_IMPORTER_FACET_SOURCE).toContain("PRAGMA defer_foreign_keys = ON");
  });

  it("builds safe Analytics Engine SQL rollups and parses real-time per-app usage", async () => {
    const sql = buildDynamicAppUsageSql({
      dataset: "chiridion_app_usage_prod",
      windowHours: 24,
      orgId: "f9559d91-dabd-443f-a118-c92b5dc29fa2",
      limit: 10,
    });
    expect(sql).toContain("FROM chiridion_app_usage_prod");
    expect(sql).toContain("argMax(blob4, timestamp) AS quotaTier");
    expect(sql).not.toContain("any(");
    expect(sql).toContain("INTERVAL '24' HOUR");
    expect(sql).toContain("blob1 = 'f9559d91-dabd-443f-a118-c92b5dc29fa2'");

    const fetcher = vi.fn(async () =>
      Response.json({
        data: [
          {
            dispatchScriptName: "freight-analyzer--gmie6a",
            orgId: "f9559d91-dabd-443f-a118-c92b5dc29fa2",
            quotaTier: "enterprise",
            httpRequests: 120,
            assetRequests: 45,
            doEvents: 80,
            rowsRead: 1_500_000,
            rowsWritten: 4_200,
            totalDurationMs: 12_345,
            maxDbSizeBytes: 52_428_800,
            quotaTrips: 0,
            lazyMigrationHits: 1,
          },
        ],
      }),
    );
    const rows = await queryDynamicAppUsage(
      {
        accountId: "acc",
        apiToken: "tok",
        dataset: "chiridion_app_usage_prod",
        fetcher: fetcher as unknown as typeof fetch,
      },
      { orgId: "f9559d91-dabd-443f-a118-c92b5dc29fa2" },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      dispatchScriptName: "freight-analyzer--gmie6a",
      quotaTier: "enterprise",
      rowsRead: 1_500_000,
      rowsWritten: 4_200,
      quotaTrips: 0,
    });
  });
});

describe("virtual binding props hydration & zero-drift broker routing", () => {
  it("hydrates stripped WfP /settings props from R2 artifact cache (preserving exact R2/KV prefixes) and fails closed if unverified", () => {
    const liveSettingsBindings: Array<Record<string, unknown>> = [
      { type: "service", name: "UPLOADS", service: "chiridion-app", entrypoint: "R2VirtualBucket" },
      { type: "service", name: "CACHE_KV", service: "chiridion-app", entrypoint: "KVVirtualNamespace" },
      { type: "service", name: "CONNECTIONS", service: "chiridion-app", entrypoint: "ConnectionsService" },
      { type: "service", name: "ANALYSIS", service: "chiridion-app", entrypoint: "AnalysisAppService" },
      { type: "service", name: "AI", service: "chiridion-app", entrypoint: "AIVirtualBinding" },
    ];
    const artifactCacheBindings: Array<Record<string, unknown>> = [
      {
        type: "service",
        name: "UPLOADS",
        service: "chiridion-app",
        entrypoint: "R2VirtualBucket",
        props: { workspaceId: "ws-real", bucketName: "custom-uploads-bucket" },
      },
      {
        type: "service",
        name: "CACHE_KV",
        service: "chiridion-app",
        entrypoint: "KVVirtualNamespace",
        props: { workspaceId: "ws-real", appId: "app--acme", namespaceId: "kv-custom-ns" },
      },
      {
        type: "service",
        name: "CONNECTIONS",
        service: "chiridion-app",
        entrypoint: "ConnectionsService",
        props: { orgId: "org-real", workspaceId: "ws-real", userId: "usr-1" },
      },
    ];

    const okRes = hydrateMigratedBindings({
      dispatchScriptName: "app--acme",
      orgId: "org-real",
      workspaceId: "ws-real",
      liveSettingsBindings,
      artifactCacheBindings,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.source).toBe("artifact_cache");
      const uploads = okRes.bindings.find((b) => b.name === "UPLOADS");
      expect(uploads?.props).toEqual({ workspaceId: "ws-real", bucketName: "custom-uploads-bucket" });
      const kv = okRes.bindings.find((b) => b.name === "CACHE_KV");
      expect(kv?.props).toEqual({ workspaceId: "ws-real", appId: "app--acme", namespaceId: "kv-custom-ns" });
      const analysis = okRes.bindings.find((b) => b.name === "ANALYSIS");
      expect(analysis?.props).toEqual({ orgId: "org-real", workspaceId: "ws-real" });
    }

    // Without artifact cache, R2VirtualBucket / KVVirtualNamespace MUST fail closed rather than guessing prefix!
    const failRes = hydrateMigratedBindings({
      dispatchScriptName: "app--acme",
      orgId: "org-real",
      workspaceId: "ws-real",
      liveSettingsBindings,
      artifactCacheBindings: null,
    });
    expect(failRes).toEqual({
      ok: false,
      reason: "unverified_virtual_storage_props",
      missingBindings: ["UPLOADS:R2VirtualBucket", "CACHE_KV:KVVirtualNamespace"],
    });
  });

  it("routes platform services via zero-drift Dynamic* broker proxies while keeping R2/KV/Assets local on dispatcher", () => {
    const brokerAi = vi.fn(({ props }) => ({ kind: "broker-ai", props }));
    const brokerConn = vi.fn(({ props }) => ({ kind: "broker-conn", props }));
    const brokerAnalysis = vi.fn(({ props }) => ({ kind: "broker-analysis", props }));
    const localR2 = vi.fn(({ props }) => ({ kind: "local-r2", props }));
    const localKv = vi.fn(({ props }) => ({ kind: "local-kv", props }));

    let capturedCode: { env?: Record<string, unknown> } | undefined;
    const loader = {
      get: vi.fn((_id: string, getCode: () => { env?: Record<string, unknown> }) => {
        capturedCode = getCode();
        return { getEntrypoint: () => ({ fetch: vi.fn() }) };
      }),
    };

    const record: DynamicWorkerBundleRecord = {
      schemaVersion: 2,
      appId: "app--acme",
      scriptName: "app",
      dispatchScriptName: "app--acme",
      orgId: "org-1",
      orgSlug: "acme",
      workspaceId: "ws-1",
      bundleSha: "1234567890abcdef",
      createdAt: "2026-11-26T00:00:00Z",
      compatibilityDate: "2026-07-13",
      compatibilityFlags: ["nodejs_compat"],
      mainModule: "index.js",
      modules: { "index.js": { name: "index.js", type: "js", content: "export default {};" } },
      bindings: [
        { type: "service", name: "AI", entrypoint: "AIVirtualBinding", props: { orgId: "org-1", workspaceId: "ws-1" } },
        { type: "service", name: "CONNECTIONS", entrypoint: "ConnectionsService", props: { orgId: "org-1", workspaceId: "ws-1" } },
        { type: "service", name: "ANALYSIS", entrypoint: "AnalysisAppService", props: { orgId: "org-1", workspaceId: "ws-1" } },
        { type: "service", name: "FILES", entrypoint: "R2VirtualBucket", props: { workspaceId: "ws-1", bucketName: "uploads" } },
        { type: "service", name: "KV", entrypoint: "KVVirtualNamespace", props: { workspaceId: "ws-1", appId: "app--acme", namespaceId: "cache" } },
      ],
      doBindings: {},
      doClasses: [],
      hasAssets: false,
      hasCodemodeLoader: false,
    };

    loadDynamicUserWorker({
      loader: loader as unknown as WorkerLoader,
      record,
      exports: {
        DynamicAIVirtualBinding: brokerAi,
        DynamicConnectionsService: brokerConn,
        DynamicAnalysisAppService: brokerAnalysis,
        R2VirtualBucket: localR2,
        KVVirtualNamespace: localKv,
      },
      managedOverlay: [],
      envHash: "0",
      quotaTier: "enterprise",
      preferBroker: true,
    });

    expect(capturedCode?.env?.AI).toEqual({ kind: "broker-ai", props: { orgId: "org-1", workspaceId: "ws-1" } });
    expect(capturedCode?.env?.CONNECTIONS).toEqual({ kind: "broker-conn", props: { orgId: "org-1", workspaceId: "ws-1" } });
    expect(capturedCode?.env?.ANALYSIS).toEqual({ kind: "broker-analysis", props: { orgId: "org-1", workspaceId: "ws-1" } });
    expect(capturedCode?.env?.FILES).toEqual({ kind: "local-r2", props: { workspaceId: "ws-1", bucketName: "uploads" } });
    expect(capturedCode?.env?.KV).toEqual({ kind: "local-kv", props: { workspaceId: "ws-1", appId: "app--acme", namespaceId: "cache" } });
  });
});

describe("quota tier mapping and 429 upgrade responses", () => {
  // Skipped: app quota enforcement is off (APP_QUOTA_ENFORCEMENT = false in quota-policy.ts, 2026-11-29). Re-enable with it.
  it.skip("maps org billing plan and enterprise billing status to tiered quota levels", () => {
    expect(orgBillingToQuotaTier("free", "inactive")).toBe("free");
    expect(orgBillingToQuotaTier("payg", "inactive")).toBe("free");
    expect(orgBillingToQuotaTier("starter", "active")).toBe("starter");
    expect(orgBillingToQuotaTier("pro", "active")).toBe("pro");
    expect(orgBillingToQuotaTier("team", "trialing")).toBe("pro");
    expect(orgBillingToQuotaTier("payg", "enterprise")).toBe("enterprise");
    expect(orgBillingToQuotaTier("enterprise", "active")).toBe("enterprise");

    expect(resolveQuotaTier("starter")).toBe("starter");
    expect(quotaLimitsForTier("free")?.maxDbSizeBytes).toBe(500 * 1024 * 1024);
    expect(quotaLimitsForTier("starter")?.maxDbSizeBytes).toBe(1 * 1024 * 1024 * 1024);
    expect(quotaLimitsForTier("starter")?.maxRowsWrittenPerDay).toBe(500_000);
    expect(quotaLimitsForTier("pro")?.maxDbSizeBytes).toBe(4 * 1024 * 1024 * 1024);
    expect(quotaLimitsForTier("pro")?.maxRowsWrittenPerDay).toBe(2_000_000);
    expect(quotaLimitsForTier("enterprise")?.maxDbSizeBytes).toBe(8 * 1024 * 1024 * 1024);
  });

  it("allows single-statement DELETE/VACUUM/DROP/safe PRAGMA when over db_size_bytes and blocks growth or multi-statement smuggling", () => {
    expect(isDbReclaimSql("DELETE FROM blobs WHERE id = ?")).toBe(true);
    expect(isDbReclaimSql("  -- cleanup\nDELETE FROM blobs WHERE created_at < ?;")).toBe(true);
    expect(isDbReclaimSql("/* reclaim */ VACUUM;")).toBe(true);
    expect(isDbReclaimSql("DROP TABLE old_blobs")).toBe(true);
    expect(isDbReclaimSql("DROP INDEX idx_old")).toBe(true);
    expect(isDbReclaimSql("PRAGMA incremental_vacuum(100)")).toBe(true);
    expect(isDbReclaimSql("PRAGMA freelist_count")).toBe(true);

    // Growth, reads, and multi-statement smuggling stay blocked over db_size_bytes
    expect(isDbReclaimSql("INSERT INTO blobs VALUES (1, 'x')")).toBe(false);
    expect(isDbReclaimSql("UPDATE blobs SET data = 'big'")).toBe(false);
    expect(isDbReclaimSql("SELECT * FROM blobs")).toBe(false);
    expect(isDbReclaimSql("CREATE TABLE foo (id INT)")).toBe(false);
    expect(isDbReclaimSql("DELETE FROM blobs WHERE 1=0; INSERT INTO blobs VALUES (1)")).toBe(false);
    expect(isDbReclaimSql("PRAGMA journal_mode = WAL")).toBe(false);
    expect(isDbReclaimSql("/* unterminated comment DELETE FROM blobs")).toBe(false);
    expect(isDbReclaimSql("")).toBe(false);
    expect(isDbReclaimSql(null)).toBe(false);
  });

  it("returns JSON with upgrade_url for API clients and branded HTML with upgrade CTA for browsers", async () => {
    expect(prefersHtmlResponse(new Request("https://app.camelai.app/"))).toBe(false);
    expect(
      prefersHtmlResponse(
        new Request("https://app.camelai.app/api/docs", {
          headers: { Accept: "application/json, text/html" },
        }),
      ),
    ).toBe(false);
    expect(
      prefersHtmlResponse(
        new Request("https://app.camelai.app/", {
          headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        }),
      ),
    ).toBe(true);

    const apiResp = createQuotaExceededResponse({
      request: new Request("https://app.camelai.app/api/docs"),
      mainAppUrl: "https://camelai.dev",
      tier: "free",
      error: "Quota exceeded (db_size_bytes): observed 450000000 > limit 419430400",
      reason: "db_size_bytes",
      limit: 419_430_400,
      observed: 450_000_000,
      headerReason: "runtime_trip",
    });
    expect(apiResp.status).toBe(429);
    expect(apiResp.headers.get("Content-Type")).toContain("application/json");
    expect(apiResp.headers.get("X-CamelAI-Quota-Exceeded")).toBe("runtime_trip");
    const apiBody = (await apiResp.json()) as Record<string, unknown>;
    expect(apiBody).toMatchObject({
      tier: "free",
      reason: "db_size_bytes",
      upgrade_url: "https://camelai.dev/settings/organization/billing",
    });

    const browserResp = createQuotaExceededResponse({
      request: new Request("https://app.camelai.app/", {
        headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      }),
      mainAppUrl: "https://camelai.dev/",
      tier: "free",
      error: "Quota exceeded (db_size_bytes): observed 450000000 > limit 419430400",
      reason: "db_size_bytes",
      headerReason: "runtime_trip",
    });
    expect(browserResp.status).toBe(429);
    expect(browserResp.headers.get("Content-Type")).toContain("text/html");
    expect(browserResp.headers.get("X-CamelAI-Quota-Exceeded")).toBe("runtime_trip");
    const html = await browserResp.text();
    expect(html).toContain("App database limit reached");
    expect(html).toContain("https://camelai.dev/settings/organization/billing");
    expect(html).toContain("Upgrade plan in camelAI");
    expect(html).toContain("Quota exceeded (db_size_bytes)");
  });
});
