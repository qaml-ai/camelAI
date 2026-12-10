import { env as workerEnv } from "cloudflare:test";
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
import { assertAppDeployAllowed, handleDeploySideEffects, refreshAppRegistryAfterDeploy } from "../src/services/deploy";
import { AssetsVirtualBinding } from "../src/assets-virtual-binding";
import { selfhostAssetsKey } from "../src/selfhost-assets-registry";
import { selfhostWorkerKey } from "../src/selfhost-worker-registry";
import type { Env } from "../src/types";
import { createOrg, createUser, createWorkspace, type TestEnv } from "./test-helpers";
import {
  checkShardQuota,
  createEmptyShardQuotaState,
  emitAppUsageMetric,
  QUOTA_LIMITS_BY_TIER,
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
import { buildDynamicAppUsageSql, queryDynamicAppUsage } from "../src/dynamic-usage-analytics";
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
    // The usage guard still distinguishes legacy registry values.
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
  it("keeps the per-shard tier caps as reference data that block nothing", () => {
    expect(resolveQuotaTier(undefined)).toBe("exempt");
    expect(resolveQuotaTier("pro")).toBe("pro");
    expect(resolveQuotaTier("exempt")).toBe("exempt");
    expect(QUOTA_LIMITS_BY_TIER.free.maxRowsWrittenPerDay).toBe(100_000);
    expect(QUOTA_LIMITS_BY_TIER.free.maxDbSizeBytes).toBe(500 * 1024 * 1024);

    const freeState = createEmptyShardQuotaState(1_700_000_000_000);
    for (const tier of ["free", "starter", "pro", "enterprise", "exempt"] as const) {
      expect(quotaLimitsForTier(tier)).toBeNull();
      expect(
        checkShardQuota({
          tier,
          daily: { ...freeState, rowsWritten: 999_999_999, rowsRead: 999_999_999_999 },
          eventRowsWritten: 999_999_999,
          eventRowsRead: 999_999_999,
          dbSizeBytes: 100 * 1024 * 1024 * 1024,
        }).allowed,
      ).toBe(true);
    }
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

  it("emits structured Analytics Engine data points", () => {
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
      blobs: ["org-1", "CounterDO", "do_fetch", "free", "shard", "", ""],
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
    expect(source).toContain("const _defineProperty = Object.defineProperty;");
    expect(source).toContain('_defineProperty(sql, "exec"');
    expect(source).toContain('_defineProperty(storage, "setAlarm"');
    expect(source).toContain("this.__router.fetchObject(");
    expect(source).toContain("this.__router.rpcObject(");
    expect(source).toContain("proxy.invokeEntrypoint(");
    expect(source).toContain('const CODEMODE_BINDING_NAMES = ["LOADER"]');
    // Ensure we never proxy ctx
    expect(source).not.toContain("new Proxy(ctx");
  });
});

describe("deployWorkerModulesDirect -> Dynamic Workers publishing & rollback", () => {
  it.each(["instance-from-registration", null])("binds the registry write to the instance returned by registration (%s)", async (appInstanceId) => {
    const writeAppRegistryAfterDeploy = vi.fn(async () => {});
    const org = {
      registerWorkerScript: async () => ({ app_instance_id: appInstanceId, updated_at: 123 }),
      writeAppRegistryAfterDeploy,
      updateWorkerScriptPreview: async () => ({ stale: true }),
    };
    const env = { ORG: { idFromName: () => "org", get: () => org } } as unknown as Env;
    await handleDeploySideEffects(env, {
      orgId: "org", orgSlug: "acme", scriptName: "tracker", dispatchScriptName: "tracker--acme",
      workspaceId: "workspace", hostname: "camelai.dev", scriptVersion: "version",
    });
    expect(writeAppRegistryAfterDeploy).toHaveBeenCalledExactlyOnceWith("tracker", expect.objectContaining({
      scriptVersion: "version", expected: { workspaceId: "workspace", appInstanceId },
    }));
  });

  it("queues the screenshot with the visibility committed after publication", async () => {
    const send = vi.fn(async () => {});
    const org = {
      // Registration read visibility while a public grant was still being written.
      registerWorkerScript: async () => ({ app_instance_id: "instance", updated_at: 123, is_public: false }),
      writeAppRegistryAfterDeploy: vi.fn(async () => {}),
      updateWorkerScriptPreview: async () => ({ stale: false, updated: true, script: { is_public: true, updated_at: 123 } }),
    };
    const env = { ORG: { idFromName: () => "org", get: () => org }, APP_SCREENSHOT_QUEUE: { send } } as unknown as Env;
    await handleDeploySideEffects(env, {
      orgId: "org", orgSlug: "acme", scriptName: "tracker", dispatchScriptName: "tracker--acme",
      workspaceId: "workspace", hostname: "camelai.dev", scriptVersion: "version",
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ is_public: true, deploy_ts: 123 }), expect.anything());
  });

  it.each(["hosted", "selfhost"])("preserves the owner's published %s app when another workspace deploys to its name", async (mode) => {
    const env = workerEnv as unknown as Env;
    const bindings = workerEnv as unknown as TestEnv;
    const { userId } = await createUser(bindings, `owner-${crypto.randomUUID()}@example.test`, "password123", "Owner");
    const { org, defaultWorkspaceId } = await createOrg(bindings, "Publication Org", userId);
    const other = await createWorkspace(bindings, org.id, "Other workspace", userId);
    const scriptName = "shared-name";
    const deploy = (workspaceId: string, content: string) => deployWorkerModulesDirect({
      CF_ACCOUNT_ID: mode, APP_KV: env.APP_KV, R2_BUCKET: env.R2_BUCKET,
    }, {
      hostname: "camelai.dev",
      scriptName,
      identity: { orgId: org.id, orgSlug: org.slug, workspaceId, userId },
      metadata: { main_module: "index.js", bindings: [{ type: "assets", name: "ASSETS" }] },
      modules: [{ name: "index.js", contentType: "application/javascript+module", content: "export default {}" }],
      assets: [makeAsset("index.html", content, "text/html")],
    }, {
      assertDeployAllowed: (target) => assertAppDeployAllowed(env, target),
      onDeploySideEffects: (info) => handleDeploySideEffects(env, info),
    });

    const { dispatchScriptName, success } = await deploy(defaultWorkspaceId, "owner asset");
    expect(success).toBe(true);
    const keys = [`script:${dispatchScriptName}`, selfhostAssetsKey(dispatchScriptName)];
    if (mode === "selfhost") keys.push(selfhostWorkerKey(dispatchScriptName));
    const readPublished = () => Promise.all(keys.map((key) => env.APP_KV.get(key)));
    const before = await readPublished();
    for (const value of before) expect(value).toBeTruthy();

    await expect(deploy(other.id, "other workspace asset")).rejects.toThrow(
      `Script name "${scriptName}" is already in use by another workspace in this organization. Please choose a different name.`,
    );
    expect(await readPublished()).toEqual(before);
    const assets = new AssetsVirtualBinding({ props: { appId: dispatchScriptName } } as unknown as ExecutionContext, env);
    const response = await assets.fetch(new Request("https://app.example/index.html"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("owner asset");
  });

  it("publishes directly to R2 bundle + APP_KV without calling WfP API", async () => {
    const bindings = workerEnv as unknown as TestEnv;
    const { userId } = await createUser(
      bindings, `dynamic-registry-${crypto.randomUUID()}@example.test`, "password123", "App Owner",
    );
    const { org, defaultWorkspaceId } = await createOrg(bindings, "Dynamic Registry Org", userId);
    const orgStub = bindings.ORG.get(bindings.ORG.idFromName(org.id));
    const registered = await orgStub.registerWorkerScript("tracker", defaultWorkspaceId, userId);
    expect(registered.app_instance_id).toMatch(/^[0-9a-f-]{36}$/);
    const dispatchScriptName = `tracker--${org.slug}`;
    const r2 = new Map<string, string | Uint8Array>();
    const fetcher = vi.fn();

    const env = {
      CF_WORKER_NAME: "chiridion-app",
      APP_KV: bindings.APP_KV,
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
          orgId: org.id,
          orgSlug: org.slug,
          workspaceId: defaultWorkspaceId,
          userId,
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
        assertDeployAllowed: (target) => assertAppDeployAllowed(bindings, target),
        fetcher: fetcher as unknown as typeof fetch,
        onDeploySideEffects: async (info) => {
          await refreshAppRegistryAfterDeploy(workerEnv as unknown as Env, info);
        },
      },
    );

    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({ source: "dynamic" });
    expect(fetcher).not.toHaveBeenCalled();

    const registry = JSON.parse((await bindings.APP_KV.get(`script:${dispatchScriptName}`))!);
    expect(registry).toMatchObject({
      // OrgDO stamps the registered app instance into every registry record.
      app_instance_id: registered.app_instance_id,
      org_id: org.id,
      org_slug: org.slug,
      is_public: true,
      runtime_mode: "dynamic",
      do_classes: ["TrackerDO"],
      has_assets: true,
    });
    expect(registry.bundle_sha).toMatch(/^[0-9a-f]{16}$/);
    expect(registry.bundle_r2_key).toBe(dynamicBundleObjectKey(dispatchScriptName, registry.bundle_sha));

    const bundle = JSON.parse(r2.get(registry.bundle_r2_key) as string) as DynamicWorkerBundleRecord;
    expect(bundle.schemaVersion).toBe(2);
    expect(bundle.doBindings).toEqual({ STORE: "TrackerDO" });

    // Rollback from artifact cache also stays purely on Dynamic Workers without calling WfP
    const rollback = await rollbackWorkerDeployFromArtifactCache(
      env,
      {
        artifactCacheKey: result.sideEffects.artifactCacheKey!,
        hostname: "camelai.dev",
        expected: { orgId: org.id, orgSlug: org.slug, workspaceId: defaultWorkspaceId, scriptName: "tracker" },
      },
      { assertDeployAllowed: (target) => assertAppDeployAllowed(bindings, target), fetcher: fetcher as unknown as typeof fetch },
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
        ? new Response("console.log('asset')", { headers: { "Cache-Control": "public, max-age=31536000, immutable" } })
        : new Response("Not Found", { status: 404 }),
    );
    const writeDataPoint = vi.fn();

    const env = {
      MAIN_APP_URL: "https://camelai.dev",
      DISPATCHER: { get: () => ({ fetch: wfpFetch }) },
      USER_APP_LOADER: { get: loaderGet },
      TOKEN_SIGNING_SECRET: "test-dynamic-worker-secret",
      ORG: { idFromName: (id: string) => id, get: () => ({ getWorkerScript: async () => ({ is_public: true }) }) },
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
    expect(assetResp.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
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

describe("enterprise tier & usage analytics", () => {
  it("maps enterprise billing plans to the enterprise tier; enterprise and exempt are never runaway-limited", () => {
    expect(billingPlanToQuotaTier("enterprise")).toBe("enterprise");
    expect(billingPlanToQuotaTier("pro")).toBe("pro");
    expect(billingPlanToQuotaTier("team")).toBe("pro");
    expect(billingPlanToQuotaTier("free")).toBe("free");
    expect(billingPlanToQuotaTier("payg")).toBe("free");

    const enterpriseLimits = QUOTA_LIMITS_BY_TIER.enterprise;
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
    // Historical trip records can repeat cumulative row counters. Keep them
    // out of usage totals while counting only actual enforcement as a trip.
    expect(sql).toContain("sum(if(blob3 != 'quota_trip', double1 * _sample_interval, 0)) AS rowsRead");
    expect(sql).toContain("sum(if(blob3 != 'quota_trip', double2 * _sample_interval, 0)) AS rowsWritten");
    expect(sql).toContain("sum(if(blob3 != 'quota_trip', double3 * _sample_interval, 0)) AS totalDurationMs");
    expect(sql).toContain("max(if(blob3 != 'quota_trip', double4, 0)) AS maxDbSizeBytes");
    expect(sql).toContain("sum(if(blob3 = 'quota_trip' AND blob6 = 'enforced', _sample_interval, 0)) AS quotaTrips");
    expect(sql).not.toContain("sum(double6 * _sample_interval)");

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

describe("virtual binding broker routing", () => {
  it.each([undefined, "registry-instance"])("routes brokered and local services with registry instance %s", (appInstanceId) => {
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
        { type: "service", name: "FILES", entrypoint: "R2VirtualBucket", props: { workspaceId: "ws-1", bucketName: "uploads", appInstanceId: "stored-instance" } },
        { type: "service", name: "KV", entrypoint: "KVVirtualNamespace", props: { workspaceId: "ws-1", appId: "app--acme", namespaceId: "cache", appInstanceId: "stored-instance" } },
        { type: "kv_namespace", name: "RAW_KV", namespace_id: "cache", props: { appInstanceId: "stored-instance" } },
      ],
      doBindings: {},
      doClasses: [],
      hasAssets: false,
      hasCodemodeLoader: true,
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
        CodemodeLoaderProxy: ({ props }) => props,
      },
      appInstanceId,
      managedOverlay: [],
      envHash: "0",
      quotaTier: "enterprise",
      preferBroker: true,
    });

    expect(capturedCode?.env?.AI).toEqual({ kind: "broker-ai", props: { orgId: "org-1", workspaceId: "ws-1" } });
    expect(capturedCode?.env?.CONNECTIONS).toEqual({ kind: "broker-conn", props: { orgId: "org-1", workspaceId: "ws-1" } });
    expect(capturedCode?.env?.ANALYSIS).toEqual({
      kind: "broker-analysis",
      props: { orgId: "org-1", workspaceId: "ws-1", appId: "app--acme", allowedR2Buckets: ["uploads"] },
    });
    expect(capturedCode?.env?.FILES).toEqual({ kind: "local-r2", props: { workspaceId: "ws-1", bucketName: "uploads", appInstanceId: "stored-instance" } });
    const kv = { kind: "local-kv", props: {
      workspaceId: "ws-1", appId: "app--acme", namespaceId: "cache", ...(appInstanceId ? { appInstanceId } : {}),
    } };
    expect(capturedCode?.env?.KV).toStrictEqual(kv);
    expect(capturedCode?.env?.RAW_KV).toStrictEqual(kv);
    expect(capturedCode?.env?.__CHIRIDION_CODEMODE_PROXY).toStrictEqual({
      dispatchScriptName: "app--acme", orgId: "org-1", ...(appInstanceId ? { appInstanceId } : {}),
    });
  });

  it("gives DynamicAnalysisAppService an empty allowedR2Buckets list when the app declares no R2 buckets", () => {
    const brokerAnalysis = vi.fn(({ props }) => ({ kind: "broker-analysis", props }));
    let capturedCode: { env?: Record<string, unknown> } | undefined;
    const loader = {
      get: vi.fn((_id: string, getCode: () => { env?: Record<string, unknown> }) => {
        capturedCode = getCode();
        return { getEntrypoint: () => ({ fetch: vi.fn() }) };
      }),
    };

    const record: DynamicWorkerBundleRecord = {
      schemaVersion: 2,
      appId: "no-r2--acme",
      scriptName: "no-r2",
      dispatchScriptName: "no-r2--acme",
      orgId: "org-1",
      orgSlug: "acme",
      workspaceId: "ws-1",
      bundleSha: "fedcba0987654321",
      createdAt: "2026-11-26T00:00:00Z",
      compatibilityDate: "2026-07-13",
      compatibilityFlags: ["nodejs_compat"],
      mainModule: "index.js",
      modules: { "index.js": { name: "index.js", type: "js", content: "export default {};" } },
      bindings: [
        {
          type: "service",
          name: "ANALYSIS",
          entrypoint: "AnalysisAppService",
          // Even if stale/forged props claimed another bucket, dispatcher derives authoritatively from record.bindings.
          props: { orgId: "org-1", workspaceId: "ws-1", allowedR2Buckets: ["other-app-bucket"] },
        },
      ],
      doBindings: {},
      doClasses: [],
      hasAssets: false,
      hasCodemodeLoader: false,
    };

    loadDynamicUserWorker({
      loader: loader as unknown as WorkerLoader,
      record,
      exports: { DynamicAnalysisAppService: brokerAnalysis },
      managedOverlay: [],
      envHash: "0",
      quotaTier: "enterprise",
      preferBroker: true,
    });

    expect(capturedCode?.env?.ANALYSIS).toEqual({
      kind: "broker-analysis",
      props: { orgId: "org-1", workspaceId: "ws-1", appId: "no-r2--acme", allowedR2Buckets: [] },
    });
  });
});

describe("quota tier mapping and 429 upgrade responses", () => {
  it("maps org billing plan and enterprise billing status to tiered quota levels", () => {
    expect(orgBillingToQuotaTier("free", "inactive")).toBe("free");
    expect(orgBillingToQuotaTier("payg", "inactive")).toBe("free");
    expect(orgBillingToQuotaTier("starter", "active")).toBe("starter");
    expect(orgBillingToQuotaTier("pro", "active")).toBe("pro");
    expect(orgBillingToQuotaTier("team", "trialing")).toBe("pro");
    expect(orgBillingToQuotaTier("payg", "enterprise")).toBe("enterprise");
    expect(orgBillingToQuotaTier("enterprise", "active")).toBe("enterprise");

    expect(resolveQuotaTier("starter")).toBe("starter");
    expect(QUOTA_LIMITS_BY_TIER.free.maxDbSizeBytes).toBe(500 * 1024 * 1024);
    expect(QUOTA_LIMITS_BY_TIER.starter.maxDbSizeBytes).toBe(1 * 1024 * 1024 * 1024);
    expect(QUOTA_LIMITS_BY_TIER.starter.maxRowsWrittenPerDay).toBe(500_000);
    expect(QUOTA_LIMITS_BY_TIER.pro.maxDbSizeBytes).toBe(4 * 1024 * 1024 * 1024);
    expect(QUOTA_LIMITS_BY_TIER.pro.maxRowsWrittenPerDay).toBe(2_000_000);
    expect(QUOTA_LIMITS_BY_TIER.enterprise.maxDbSizeBytes).toBe(8 * 1024 * 1024 * 1024);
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
