import { describe, expect, it, vi } from "vitest";
import { env as testEnv, runInDurableObject } from "cloudflare:test";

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

interface ImporterRowsBody {
  table: string;
  columns: string[];
  hasRowid: boolean;
  rows: Array<{ rowid: number | null; values: unknown[] }>;
}

async function runImporterRows(body: ImporterRowsBody) {
  const runnerSource = `
    import { WorkerEntrypoint } from 'cloudflare:workers';
    import { ChiridionMigrationImporterDO } from './importer.js';
    export class ImporterRowsTest extends WorkerEntrypoint {
      async run(body) {
        const statements = [];
        let transactions = 0;
        const storage = {
          transactionSync(fn) { transactions += 1; return fn(); },
          sql: { exec(query, ...bindings) {
            if (bindings.length > 100) throw new Error('Exceeded SQLite bound parameter limit');
            statements.push({ query, bindings });
            // Read-back comes through the SQL cursor, independently of the insert arguments.
            return { raw: () => body.rows.map(row => [row.rowid, ...row.values.map(value => {
              if (value && value.__t === 'u8') {
                return Uint8Array.from(atob(value.b64), char => char.charCodeAt(0)).buffer;
              }
              return value;
            })]) };
          } },
        };
        const response = await ChiridionMigrationImporterDO.prototype.fetch.call({ ctx: { storage } }, new Request('https://import.internal/__import/rows', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }));
        return { result: await response.json(), statements, transactions };
      }
    }
  `;
  const loader = testEnv.CODE_MODE_LOADER as WorkerLoader & { load(code: WorkerLoaderWorkerCode): WorkerStub };
  const worker = loader.load({
    compatibilityDate: '2026-07-13',
    mainModule: 'runner.js',
    modules: { 'importer.js': { js: MIGRATION_IMPORTER_FACET_SOURCE }, 'runner.js': { js: runnerSource } },
    globalOutbound: null,
  });
  const runner = worker.getEntrypoint('ImporterRowsTest') as unknown as {
    run(body: ImporterRowsBody): Promise<{
      result: { ok: boolean; inserted: number; pageDigest: string };
      statements: Array<{ query: string; bindings: SqlStorageValue[] }>;
      transactions: number;
    }>;
  };
  return runner.run(body);
}

describe("migration importer SQL batching", () => {
  it("batches typed rowid rows within 100 parameters and preserves the read-back digest and replay", async () => {
    const body: ImporterRowsBody = {
      table: "batched_rows",
      columns: ["label", "payload", "optional", "n"],
      hasRowid: true,
      rows: Array.from({ length: 43 }, (_, i) => ({
        rowid: i * 3 + 1,
        values: ["café-" + i, encodeTypedValue(new Uint8Array([0, i, 255])), null, i + 0.5],
      })),
    };
    const { result, statements, transactions } = await runImporterRows(body);
    const inserts = statements.filter(({ query }) => query.startsWith("INSERT OR REPLACE"));
    expect(inserts.map(({ bindings }) => bindings.length)).toEqual([100, 100, 15]);
    expect(transactions).toBe(1);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body.rows)));
    const expectedDigest = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
    expect(result).toEqual({ ok: true, inserted: 43, pageDigest: expectedDigest });

    const stub = testEnv.ORG.get(testEnv.ORG.idFromName("migration-importer-batches-" + crypto.randomUUID()));
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("CREATE TABLE batched_rows (label TEXT, payload BLOB, optional TEXT, n REAL)");
      // Execute both the first import and its crash-retry with the generated SQL against real SQLite.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        state.storage.transactionSync(() => {
          for (const { query, bindings } of inserts) sql.exec(query, ...bindings);
        });
      }
      const stored = [...sql.exec("SELECT rowid, label, payload, optional, n FROM batched_rows ORDER BY rowid").raw()]
        .map(tuple => ({ rowid: tuple[0], values: tuple.slice(1).map(encodeTypedValue) }));
      expect(stored).toEqual(body.rows);
    });
  });

  it("sizes wide rows by column count and rolls all batches back on a late constraint failure", async () => {
    const columns = Array.from({ length: 49 }, (_, i) => "c" + i);
    const body: ImporterRowsBody = {
      table: "wide_rows",
      columns,
      hasRowid: true,
      rows: Array.from({ length: 5 }, (_, i) => ({ rowid: i + 1, values: columns.map((_, j) => j === 0 ? i : null) })),
    };
    const { statements } = await runImporterRows(body);
    const inserts = statements.filter(({ query }) => query.startsWith("INSERT OR REPLACE"));
    expect(inserts.map(({ bindings }) => bindings.length)).toEqual([100, 100, 50]);
    const stub = testEnv.ORG.get(testEnv.ORG.idFromName("migration-importer-wide-" + crypto.randomUUID()));
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("CREATE TABLE wide_rows (c0 INTEGER CHECK (c0 < 3), " + columns.slice(1).map(name => name + " TEXT").join(", ") + ")");
      expect(() => state.storage.transactionSync(() => {
        for (const { query, bindings } of inserts) sql.exec(query, ...bindings);
      })).toThrow();
      expect(sql.exec("SELECT count(*) AS n FROM wide_rows").one()).toEqual({ n: 0 });
    });
  });

  it("keeps WITHOUT ROWID page order and typed values while batching primary-key inserts", async () => {
    const body: ImporterRowsBody = {
      table: "keyed_rows",
      columns: ["id", "label", "payload"],
      hasRowid: false,
      rows: Array.from({ length: 71 }, (_, i) => ({
        rowid: null,
        values: [i, "row-" + i, encodeTypedValue(new Uint8Array([i, 255]))],
      })),
    };
    const { result, statements } = await runImporterRows(body);
    const inserts = statements.filter(({ query }) => query.startsWith("INSERT OR REPLACE"));
    expect(inserts.map(({ bindings }) => bindings.length)).toEqual([99, 99, 15]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body.rows)));
    expect(result.pageDigest).toBe([...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join(""));
    const stub = testEnv.ORG.get(testEnv.ORG.idFromName("migration-importer-keyed-" + crypto.randomUUID()));
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("CREATE TABLE keyed_rows (id INTEGER PRIMARY KEY, label TEXT, payload BLOB) WITHOUT ROWID");
      state.storage.transactionSync(() => {
        for (const { query, bindings } of inserts) sql.exec(query, ...bindings);
      });
      const stored = [...sql.exec("SELECT id, label, payload FROM keyed_rows ORDER BY id").raw()]
        .map(tuple => ({ rowid: null, values: tuple.map(encodeTypedValue) }));
      expect(stored).toEqual(body.rows);
    });
  });
});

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
    // An AUTOINCREMENT table that is empty at export has no sqlite_sequence row: finalize must insert it, not only update.
    expect(MIGRATION_IMPORTER_FACET_SOURCE).toContain("INSERT INTO sqlite_sequence(name, seq) SELECT ?, ? WHERE NOT EXISTS");
    expect(MIGRATION_IMPORTER_FACET_SOURCE).not.toContain("ignore if table has no sequence row yet");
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
      expect(analysis?.props).toEqual({
        orgId: "org-real",
        workspaceId: "ws-real",
        appId: "app--acme",
        allowedR2Buckets: ["custom-uploads-bucket"],
      });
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
    expect(capturedCode?.env?.ANALYSIS).toEqual({
      kind: "broker-analysis",
      props: { orgId: "org-1", workspaceId: "ws-1", appId: "app--acme", allowedR2Buckets: ["uploads"] },
    });
    expect(capturedCode?.env?.FILES).toEqual({ kind: "local-r2", props: { workspaceId: "ws-1", bucketName: "uploads" } });
    expect(capturedCode?.env?.KV).toEqual({ kind: "local-kv", props: { workspaceId: "ws-1", appId: "app--acme", namespaceId: "cache" } });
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
