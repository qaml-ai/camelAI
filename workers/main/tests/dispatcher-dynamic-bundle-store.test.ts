import { mintDoRpcCapability } from "../../../src/lib/do-rpc-capability";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchDynamicWorkerEdge } from "../../dispatcher/src/dynamic/edge-dispatch";
import { SelfhostAppRunner } from "../../dispatcher/src/index";

import {
  clearBundleStoreCachesForTest,
  DynamicEnvOverlayError,
  DYNAMIC_LOGS_TAIL_KV_PREFIX,
  MANAGED_ENV_COLD_RETRY_DELAY_MS,
  isDynamicLogsTailEnabled,
  loadDynamicBundleRecord,
  loadDynamicEnvOverlay,
  loadDynamicUserWorker,
  type BundleStoreEnv,
  type ManagedAppEnvVar,
} from "../../dispatcher/src/dynamic/bundle-store";
import {
  dynamicSecretsR2Key,
  encryptSecretsPayload,
  secretsMasterKeyId,
} from "../../dispatcher/src/dynamic/secret-crypto";
import { APP_ENV_INSTANCE_MISMATCH, type DynamicWorkerBundleRecord } from "../src/dynamic-worker-registry";
import { PlatformEdgeCache } from "../src/platform-edge-cache";
import { createMemoryCache } from "../../../tests/helpers/memory-cache";
import { observedQuotaLimitsForTier, quotaLimitsForTier, resolveAppQuotaTier, type AppTierQuotaEnv } from "../../dispatcher/src/dynamic/quota-policy";

const SCRIPT = "demo--acme85";
const TEST_DO_RPC_CAPABILITY_KEY = "bundle-store-test-capability-key";
const brokerCapability = () =>
  mintDoRpcCapability(
    { DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY },
    "DynamicServiceBroker.resolveLegacyIntegrationEnvVars",
  );
const deployCapability = () =>
  mintDoRpcCapability({ DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY }, "OrgDO.getAppEnvVarsForDeploy");
const WORKSPACE = "ws-1";
const ORG = "org-1";
const KEY = "INT_STRIPE_BILLING_SECRET_KEY";
const SECOND_KEY = "INT_SLACK_MESSAGES_BOT_TOKEN";
const CACHE_TTL_MS = 5 * 60_000;
const MIB = 1024 * 1024;
const R2_TRANSIENT_ERROR_MESSAGE = "get: We encountered an internal error. Please try again. (10001)";

function secret(key: string, value: string) {
  return { key, value, isSecret: true as const };
}

function redacted(name: string) {
  return { name, type: "secret_text" };
}

function makeRecord(bindings: DynamicWorkerBundleRecord["bindings"]): DynamicWorkerBundleRecord {
  return {
    schemaVersion: 2,
    appId: SCRIPT,
    scriptName: "demo",
    dispatchScriptName: SCRIPT,
    orgId: ORG,
    orgSlug: "acme85",
    workspaceId: WORKSPACE,
    bundleSha: "abcdef0123456789",
    createdAt: "2026-11-26T00:00:00Z",
    compatibilityDate: "2026-07-13",
    compatibilityFlags: [],
    mainModule: "index.js",
    modules: { "index.js": { name: "index.js", type: "js", content: "export default {};" } },
    bindings,
    doBindings: {},
    doClasses: [],
    hasAssets: false,
    hasCodemodeLoader: false,
  };
}

function makeBundleObject(padding: string) {
  const record = makeRecord([]);
  const content = `export default {}; /* ${padding} */`;
  record.modules["index.js"].content = content;
  const body = JSON.stringify(record);
  return { content, text: async () => body };
}

describe("dispatcher CAMELRUN binding props", () => {
  const props = { orgId: ORG, workspaceId: WORKSPACE, appId: SCRIPT };
  const record = makeRecord([{
    type: "service", name: "CAMELRUN", entrypoint: "CamelRunAppService",
    props: { ...props, appInstanceId: "from-bundle" },
  }]);
  const loader = {
    get(_id: string, makeCode: () => WorkerLoaderWorkerCode) {
      makeCode();
      return { getEntrypoint: () => ({ fetch: () => new Response() }) };
    },
  } as unknown as WorkerLoader;

  it.each(["from-registry", undefined])("uses only the hosted registry instance %j", appInstanceId => {
    const factory = vi.fn();
    loadDynamicUserWorker({
      loader, record, managedOverlay: [], envHash: "0", quotaTier: "free", appInstanceId,
      exports: { DynamicCamelRunService: factory }, preferBroker: true,
    });
    expect(factory.mock.calls).toStrictEqual([[{ props: appInstanceId ? { ...props, appInstanceId } : props }]]);
  });

  it("passes name-scoped props to every binding for an old main worker's UUID-only record", async () => {
    const oldBundle = { ...record, hasCodemodeLoader: true, bindings: [
      ...record.bindings,
      { type: "service", name: "KV", entrypoint: "KVVirtualNamespace", props: { ...props, appInstanceId: "from-bundle" } },
    ] };
    const camelRun = vi.fn(), kv = vi.fn(), router = vi.fn(), codemode = vi.fn();
    await dispatchDynamicWorkerEdge({
      request: new Request("https://demo.test/"), dispatchScriptName: SCRIPT, ctx: {} as ExecutionContext,
      accessInfo: { is_public: true, org_id: ORG, app_instance_id: "old-main-uuid", bundle_r2_key: "old-main-bundle" },
      env: { USER_APP_LOADER: loader, R2_BUCKET: { get: async () => ({ text: async () => JSON.stringify(oldBundle) }) } as unknown as R2Bucket },
      exports: { DynamicCamelRunService: camelRun, KVVirtualNamespace: kv, TenantDoRouter: router, CodemodeLoaderProxy: codemode },
    });
    for (const binding of [camelRun, kv, router, codemode]) {
      expect(binding).toHaveBeenCalledOnce();
      expect(binding.mock.calls[0][0].props).not.toHaveProperty("appInstanceId");
    }
  });

  it("strips the stored instance in the self-host runner", async () => {
    const factory = vi.fn();
    const runner: SelfhostAppRunner = Object.create(SelfhostAppRunner.prototype, {
      ctx: { value: { exports: { DynamicCamelRunService: factory } } },
      env: { value: {
        APP_KV: { get: async () => JSON.stringify({ ...record, schemaVersion: 1, version: record.bundleSha }) },
        SELFHOST_WORKER_LOADER: loader,
      } },
    });
    await runner.fetch(new Request("https://app.test/", { headers: { "x-camelai-selfhost-app-id": SCRIPT } }));
    expect(factory.mock.calls).toStrictEqual([[{ props }]]);
  });
});

describe("dispatcher bundle cache bounds", () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => {
    clearBundleStoreCachesForTest();
    vi.unstubAllGlobals();
  });

  it.each([
    { limit: "12 MiB byte budget", entries: 4, moduleBytes: 2.5 * MIB },
    { limit: "16-entry cap", entries: 16, moduleBytes: 0 },
  ])("evicts the least recently used bundle at the $limit", async ({ entries, moduleBytes }) => {
    const object = makeBundleObject("x".repeat(moduleBytes));
    const get = vi.fn(async () => object);
    const env = { R2_BUCKET: { get } as unknown as R2Bucket };
    vi.stubGlobal("caches", {
      default: { match: async () => undefined, put: async () => {} },
    });

    for (let index = 0; index < entries; index++) {
      await loadDynamicBundleRecord(env, `bundle-${index}`);
    }
    get.mockClear();

    // Touch the first bundle so the second becomes the least recently used.
    await loadDynamicBundleRecord(env, "bundle-0");
    expect(get).not.toHaveBeenCalled();
    await loadDynamicBundleRecord(env, `bundle-${entries}`);
    expect(get).toHaveBeenCalledExactlyOnceWith(`bundle-${entries}`);
    get.mockClear();

    await loadDynamicBundleRecord(env, "bundle-0");
    await loadDynamicBundleRecord(env, "bundle-2");
    expect(get).not.toHaveBeenCalled();
    await loadDynamicBundleRecord(env, "bundle-1");
    expect(get).toHaveBeenCalledExactlyOnceWith("bundle-1");
  });

  it("serves bundles over 3 MiB from R2 and the edge cache without pinning them in heap", async () => {
    // This is over 3 MiB in UTF-8 even though the JS string has fewer than 3 Mi characters.
    const object = makeBundleObject("é".repeat(2 * MIB));
    const smallObject = makeBundleObject("");
    const get = vi.fn(async (key: string) => key === "oversized" ? object : smallObject);
    const env = { R2_BUCKET: { get } as unknown as R2Bucket, TOKEN_SIGNING_SECRET: "test-bundle-store-cache-secret" };
    const cache = createMemoryCache();
    vi.stubGlobal("caches", { default: cache });
    const edge = await PlatformEdgeCache.open(env.TOKEN_SIGNING_SECRET);
    const cacheUrl = await edge!.url("bundle", "oversized");
    await loadDynamicBundleRecord(env, "small");
    get.mockClear();
    cache.match.mockClear();
    cache.put.mockClear();

    for (let request = 0; request < 3; request++) {
      const loaded = await loadDynamicBundleRecord(env, "oversized");
      expect(loaded?.modules["index.js"].content.length).toBe(object.content.length);
    }
    await loadDynamicBundleRecord(env, "small");

    expect(get).toHaveBeenCalledExactlyOnceWith("oversized");
    expect(cache.match.mock.calls).toEqual([[cacheUrl], [cacheUrl], [cacheUrl]]);
    expect(cache.put).toHaveBeenCalledExactlyOnceWith(cacheUrl, expect.any(Response));
  });
});

describe("dispatcher R2 bundle recovery", () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("boots from an R2 bundle that succeeds on retry and caches the result", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("caches", { default: { match: async () => undefined, put: async () => {} } });
    const object = makeBundleObject("");
    const get = vi.fn(async () => object).mockRejectedValueOnce(new Error(R2_TRANSIENT_ERROR_MESSAGE));
    const env = { R2_BUCKET: { get } as unknown as R2Bucket };

    const bundle = await loadDynamicBundleRecord(env, "bundle-retry");
    expect(bundle?.modules["index.js"].content).toBe(object.content);
    expect(await loadDynamicBundleRecord(env, "bundle-retry")).toBe(bundle);
    expect(get.mock.calls).toEqual([["bundle-retry"], ["bundle-retry"]]);
  });
});

describe("dispatcher metadata cache bounds", () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => {
    clearBundleStoreCachesForTest();
    vi.restoreAllMocks();
  });

  it("evicts the oldest entries from all four metadata caches past 512 entries", async () => {
    const record = makeRecord([redacted(KEY)]);
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(record.createdAt) + 24 * 60 * 60_000);
    const masterSecret = "test-migration-key";
    const encrypted = await encryptSecretsPayload(masterSecret, { APP_SECRET: "migrated" });
    const getAppEnvVarsForDeploy = vi.fn(async () => []);
    const missingSecretsKey = dynamicSecretsR2Key(`${SCRIPT}-0`);
    const getMigratedSecrets = vi.fn(async (key: string) =>
      key === missingSecretsKey ? null : { json: async () => encrypted },
    );
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => []);
    const getTailFlag = vi.fn(async () => null);
    const env: BundleStoreEnv = {
      MIGRATION_HMAC_SECRET: masterSecret,
      R2_BUCKET: { get: getMigratedSecrets } as unknown as R2Bucket,
      ORG: {
        idFromName: (id: string) => id,
        get: () => ({ getAppEnvVarsForDeploy }),
      } as unknown as BundleStoreEnv["ORG"],
      DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY,
      MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars },
      APP_KV: { get: getTailFlag } as unknown as KVNamespace,
    };
    const loadMetadata = async (index: number) => {
      const name = `${SCRIPT}-${index}`;
      const app = { ...record, scriptName: name, dispatchScriptName: name };
      await loadDynamicEnvOverlay(env, app);
      await isDynamicLogsTailEnabled(env, app);
    };
    const lookups = [getAppEnvVarsForDeploy, getMigratedSecrets, resolveLegacyIntegrationEnvVars, getTailFlag];

    for (let index = 0; index <= 512; index++) {
      await loadMetadata(index);
    }
    for (const lookup of lookups) lookup.mockClear();

    await loadMetadata(1);
    for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
    await loadMetadata(0);
    expect(getAppEnvVarsForDeploy).toHaveBeenCalledExactlyOnceWith(`${SCRIPT}-0`, await deployCapability(), null);
    expect(getMigratedSecrets).toHaveBeenCalledExactlyOnceWith(missingSecretsKey);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledExactlyOnceWith(ORG, WORKSPACE, [KEY], await brokerCapability());
    expect(getTailFlag).toHaveBeenCalledExactlyOnceWith(`${DYNAMIC_LOGS_TAIL_KV_PREFIX}${SCRIPT}-0`);
  });
});

function captureWorkerConfig(
  record: DynamicWorkerBundleRecord,
  { vars, envHash }: { vars: ManagedAppEnvVar[]; envHash: string },
  supervisorKey?: string,
  observability?: Pick<BundleStoreEnv, "OBSERVABILITY_EVENTS">,
): { isolateId: string; code: WorkerLoaderWorkerCode } {
  const result = {} as { isolateId: string; code: WorkerLoaderWorkerCode };
  const get = (isolateId: string, makeCode: () => WorkerLoaderWorkerCode) => {
    result.isolateId = isolateId;
    result.code = makeCode();
    return {};
  };
  loadDynamicUserWorker({
    loader: { get } as unknown as WorkerLoader,
    record,
    exports: {},
    managedOverlay: vars,
    envHash,
    quotaTier: "free",
    supervisorKey,
    observability,
  });
  return result;
}

describe("dispatcher wrapper module", () => {
  it.each([
    ["__chiridion_wrapper.js", false],
    ["./__chiridion_wrapper.js", false],
    ["a/../__chiridion_wrapper.js", false],
    ["/__chiridion_wrapper.js", false],
    ["__chiridion_wrapper.js", true],
  ] as const)("refuses stored module %s (main=%s) and records the collision", (name, main) => {
    const record = makeRecord([]);
    if (main) record.mainModule = name;
    else record.modules[name] = { name, type: "js", content: "export default {};" };
    const writeDataPoint = vi.fn();
    expect(() => captureWorkerConfig(record, { vars: [], envHash: "0" }, undefined, {
      OBSERVABILITY_EVENTS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    })).toThrow("reserved platform module");
    expect(writeDataPoint).toHaveBeenCalledOnce();
    const [event] = writeDataPoint.mock.calls[0]!;
    expect(event.blobs.slice(0, 5)).toEqual(["dynamic_bundle_wrapper_collision", "warn", "dispatcher_bundle_store", "", "refused"]);
    expect(JSON.stringify(event)).not.toContain("export default");
  });

  it("loads the hosted wrapper as main and preserves distinct tenant names", () => {
    const record = makeRecord([]);
    for (const name of ["__CHIRIDION_wrapper.js", "%5F%5Fchiridion_wrapper.js", "assets%2F../__chiridion_wrapper.js", "__chiridion_wrapper.js#blue.js", "a/%2e%2e/__chiridion_wrapper.js", "dir\\..\\__chiridion_wrapper.js", "%255F%255Fchiridion_wrapper.js", "invalid%zz.js"]) {
      record.modules[name] = { ...record.modules["index.js"]!, name };
    }
    const { code } = captureWorkerConfig(record, { vars: [], envHash: "0" });
    expect(code.mainModule).toBe("__chiridion_wrapper.js");
    expect(code.modules[code.mainModule]).toContain('const USER_MAIN_MODULE = "./index.js"');
    for (const module of Object.values(record.modules)) expect(code.modules[module.name]).toBe(module.content);
  });
});

describe("dispatcher migrated secrets overlay", () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => vi.restoreAllMocks());

  it("decrypts a cold migrated-secrets overlay after a transient R2 failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const masterSecret = "test-migration-key";
    const envelope = await encryptSecretsPayload(masterSecret, { APP_SECRET: "migrated" });
    const get = vi.fn(async () => ({ json: async () => envelope }))
      .mockRejectedValueOnce(new Error(R2_TRANSIENT_ERROR_MESSAGE));
    const env = { MIGRATION_HMAC_SECRET: masterSecret, R2_BUCKET: { get } as unknown as R2Bucket };
    const record = makeRecord([redacted("APP_SECRET")]);

    const overlay = await loadDynamicEnvOverlay(env, record);
    expect(overlay.vars).toEqual([secret("APP_SECRET", "migrated")]);
    expect(overlay.envHash).not.toBe("0");
    expect(get.mock.calls).toEqual([[dynamicSecretsR2Key(SCRIPT)], [dynamicSecretsR2Key(SCRIPT)]]);
  });

  it("keeps HTTP and facet keys stable for reordered secrets and changes both after a same-count rotation", async () => {
    const epoch = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
    const masterSecret = "test-migration-key";
    const name = "APP_SECRET";
    const secondName = "OTHER_SECRET";
    let envelope = await encryptSecretsPayload(masterSecret, { [name]: "original", [secondName]: "unchanged" });
    const get = vi.fn(async () => ({ json: async () => envelope }));
    const env = {
      MIGRATION_HMAC_SECRET: masterSecret,
      R2_BUCKET: { get } as unknown as R2Bucket,
    };
    const record = makeRecord([redacted(name), redacted(secondName)]);

    const original = await loadDynamicEnvOverlay(env, record);
    envelope = await encryptSecretsPayload(masterSecret, { [secondName]: "unchanged", [name]: "original" });
    clock.mockReturnValue(epoch + CACHE_TTL_MS);
    expect((await loadDynamicEnvOverlay(env, record)).envHash).toBe(original.envHash);

    envelope = await encryptSecretsPayload(masterSecret, { [secondName]: "unchanged", [name]: "rotation" });
    clock.mockReturnValue(epoch + 2 * CACHE_TTL_MS);
    const rotated = await loadDynamicEnvOverlay(env, record);
    expect(rotated.vars).toEqual([secret(secondName, "unchanged"), secret(name, "rotation")]);
    for (const supervisorKey of [undefined, "facet-1"]) {
      const before = captureWorkerConfig(record, original, supervisorKey);
      const after = captureWorkerConfig(record, rotated, supervisorKey);
      expect(after.isolateId).not.toBe(before.isolateId);
      expect(after.code.env).toHaveProperty(name, "rotation");
    }
  });
});

describe("dispatcher env overlay read failures", () => {
  const ENV_TTL_MS = 60_000;
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => vi.restoreAllMocks());

  function orgEnv(getAppEnvVarsForDeploy: (name: string) => Promise<ManagedAppEnvVar[]>) {
    const writeDataPoint = vi.fn();
    const env: BundleStoreEnv = {
      ORG: { idFromName: (id: string) => id, get: () => ({ getAppEnvVarsForDeploy }) } as unknown as BundleStoreEnv["ORG"],
      DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY,
      ERROR_ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    };
    return { env, writeDataPoint };
  }

  it("keeps warm and last-good managed env entries separate for same-version app instances", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const getVars = vi.fn()
      .mockResolvedValueOnce([secret("APP_SECRET", "original")])
      .mockResolvedValueOnce([secret("APP_SECRET", "replacement")])
      .mockRejectedValue(new Error("OrgDO unavailable"));
    const { env } = orgEnv(getVars);
    const record = makeRecord([]);
    const load = (instance: string) => loadDynamicEnvOverlay(env, record, 3, instance);

    expect((await load("first")).vars).toEqual([secret("APP_SECRET", "original")]);
    const replacement = await load("second");
    expect(replacement.vars).toEqual([secret("APP_SECRET", "replacement")]);
    await expect(load("second")).resolves.toEqual(replacement);
    expect(getVars).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(now + ENV_TTL_MS);
    await expect(load("second")).resolves.toEqual(replacement);
    await expect(load("third")).rejects.toThrow("OrgDO unavailable");
    getVars.mockRejectedValueOnce(new Error(APP_ENV_INSTANCE_MISMATCH));
    await expect(load("first")).rejects.toThrow(APP_ENV_INSTANCE_MISMATCH);
  });

  it("retries a cold managed env read once after a transient OrgDO failure and boots on success", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const getAppEnvVarsForDeploy = vi.fn(async () => [] as ManagedAppEnvVar[]);
    getAppEnvVarsForDeploy.mockRejectedValueOnce(new Error("OrgDO unavailable"));
    const { env, writeDataPoint } = orgEnv(getAppEnvVarsForDeploy);
    const record = makeRecord([]);

    const startedAt = Date.now();
    const overlay = await loadDynamicEnvOverlay(env, record, 3);

    expect(overlay).toEqual({ vars: [], envHash: "0" });
    expect(getAppEnvVarsForDeploy).toHaveBeenCalledTimes(2);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(MANAGED_ENV_COLD_RETRY_DELAY_MS - 5);
    expect(writeDataPoint).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
    // The successful retry is cached like any other read.
    await loadDynamicEnvOverlay(env, record, 3);
    expect(getAppEnvVarsForDeploy).toHaveBeenCalledTimes(2);
  });

  it("fails a cold managed env read after two failures and never rotates the facet on an empty overlay", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const getAppEnvVarsForDeploy = vi.fn(async () => [{ key: "APP_SETTING", value: "configured", isSecret: false }]);
    getAppEnvVarsForDeploy
      .mockRejectedValueOnce(new Error("OrgDO unavailable"))
      .mockRejectedValueOnce(new Error("OrgDO still unavailable"));
    const { env, writeDataPoint } = orgEnv(getAppEnvVarsForDeploy);
    const record = makeRecord([]);

    await expect(loadDynamicEnvOverlay(env, record, 3)).rejects.toThrow(/managed_env overlay for demo--acme85: OrgDO still unavailable/);
    expect(getAppEnvVarsForDeploy).toHaveBeenCalledTimes(2);
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    expect(writeDataPoint.mock.calls[0]![0].blobs.slice(2, 4)).toEqual(["managed_env", "failed"]);

    const recovered = await loadDynamicEnvOverlay(env, record, 3);
    expect(recovered.vars).toEqual([{ key: "APP_SETTING", value: "configured", isSecret: false }]);
  });

  it("serves the last-good managed env past its TTL when OrgDO fails and keeps the env hash", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const epoch = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
    const getAppEnvVarsForDeploy = vi.fn(async () => [{ key: "APP_SETTING", value: "configured", isSecret: false }]);
    const { env, writeDataPoint } = orgEnv(getAppEnvVarsForDeploy);
    const record = makeRecord([]);

    const original = await loadDynamicEnvOverlay(env, record, 3);
    clock.mockReturnValue(epoch + ENV_TTL_MS);
    getAppEnvVarsForDeploy.mockRejectedValueOnce(new Error("OrgDO unavailable"));
    const stale = await loadDynamicEnvOverlay(env, record, 3);
    expect(stale).toEqual(original);
    expect(stale.envHash).not.toBe("0");
    expect(writeDataPoint.mock.calls[0]![0].blobs.slice(2, 4)).toEqual(["managed_env", "stale_served"]);
    expect(getAppEnvVarsForDeploy).toHaveBeenCalledTimes(2);
  });

  it("fails a cold migrated-secrets read and serves the last-good secrets past their TTL", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const epoch = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
    const masterSecret = "test-migration-key";
    const envelope = await encryptSecretsPayload(masterSecret, { APP_SECRET: "migrated" });
    const get = vi.fn(async () => ({ json: async () => envelope }));
    const writeDataPoint = vi.fn();
    const env = {
      MIGRATION_HMAC_SECRET: masterSecret,
      R2_BUCKET: { get } as unknown as R2Bucket,
      ERROR_ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    };
    const record = makeRecord([redacted("APP_SECRET")]);

    const originalReadError = new Error(R2_TRANSIENT_ERROR_MESSAGE);
    const repeatedReadError = new Error("get: The service is temporarily unavailable. (10043)");
    get.mockRejectedValueOnce(originalReadError)
      .mockRejectedValueOnce(repeatedReadError)
      .mockRejectedValueOnce(repeatedReadError);
    const failure = loadDynamicEnvOverlay(env, record);
    await expect(failure).rejects.toThrow(/migrated_secrets overlay/);
    await expect(failure.catch((error: Error) => error.cause)).resolves.toBe(originalReadError);
    expect(get).toHaveBeenCalledTimes(3);
    expect(writeDataPoint.mock.calls[0]![0].blobs.slice(2, 4)).toEqual(["migrated_secrets", "failed"]);

    const original = await loadDynamicEnvOverlay(env, record);
    expect(original.vars).toEqual([secret("APP_SECRET", "migrated")]);
    clock.mockReturnValue(epoch + CACHE_TTL_MS);
    get.mockRejectedValue(repeatedReadError);
    const stale = await loadDynamicEnvOverlay(env, record);
    expect(stale).toEqual(original);
    expect(get).toHaveBeenCalledTimes(7);
    expect(writeDataPoint.mock.calls[1]![0].blobs.slice(2, 4)).toEqual(["migrated_secrets", "stale_served"]);
  });
});

describe("dispatcher migrated secrets decrypt failures", () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => vi.restoreAllMocks());

  function secretsEnv(envelope: () => unknown, masterSecret: string) {
    const writeDataPoint = vi.fn();
    const env = {
      MIGRATION_HMAC_SECRET: masterSecret,
      R2_BUCKET: { get: vi.fn(async () => ({ json: async () => envelope() })) } as unknown as R2Bucket,
      ERROR_ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    };
    return { env, writeDataPoint };
  }

  it("skips cold and cached WfP secrets for an unmarked app with a registration UUID", async () => {
    const envelope = await encryptSecretsPayload("key", { APP_SECRET: "legacy" });
    const { env } = secretsEnv(() => envelope, "key");
    const record = makeRecord([redacted("APP_SECRET")]);
    const registration = crypto.randomUUID();
    const unmarkedOverlay = () => loadDynamicEnvOverlay(env, record, 0, registration);
    await expect(unmarkedOverlay()).resolves.toEqual({ vars: [], envHash: "0" });
    expect(env.R2_BUCKET.get).not.toHaveBeenCalled();
    expect((await loadDynamicEnvOverlay(env, record, 0, null)).vars).toEqual([secret("APP_SECRET", "legacy")]);
    await expect(unmarkedOverlay()).resolves.toEqual({ vars: [], envHash: "0" });
    expect(env.R2_BUCKET.get).toHaveBeenCalledTimes(1);
  });

  it("refuses to boot the app when the envelope was written with another master key, naming the key ids", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const envelope = await encryptSecretsPayload("old-master-key", { APP_SECRET: "migrated" });
    const { env, writeDataPoint } = secretsEnv(() => envelope, "new-master-key");
    const record = makeRecord([redacted("APP_SECRET")]);

    const failure = loadDynamicEnvOverlay(env, record);
    await expect(failure).rejects.toThrow(DynamicEnvOverlayError);
    await expect(failure).rejects.toThrow(
      `encrypted with master key ${await secretsMasterKeyId("old-master-key")} but the dispatcher runs with ${await secretsMasterKeyId("new-master-key")}`,
    );
    expect(writeDataPoint.mock.calls[0]![0].blobs.slice(2, 5)).toEqual(["migrated_secrets", "failed", "SecretsKeyMismatchError"]);
    // The failure is not cached: the next load retries R2.
    await expect(loadDynamicEnvOverlay(env, record)).rejects.toThrow(DynamicEnvOverlayError);
    expect(env.R2_BUCKET.get).toHaveBeenCalledTimes(2);
  });

  it("still fails closed for a pre-kid envelope under the wrong key and decrypts it under the right key", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { kid: _kid, ...legacyEnvelope } = await encryptSecretsPayload("old-master-key", { APP_SECRET: "migrated" });
    expect(legacyEnvelope).not.toHaveProperty("kid");
    const record = makeRecord([redacted("APP_SECRET")]);

    const wrongKey = secretsEnv(() => legacyEnvelope, "new-master-key");
    await expect(loadDynamicEnvOverlay(wrongKey.env, record)).rejects.toThrow(DynamicEnvOverlayError);
    expect(wrongKey.writeDataPoint.mock.calls[0]![0].blobs.slice(2, 4)).toEqual(["migrated_secrets", "failed"]);

    const rightKey = secretsEnv(() => legacyEnvelope, "old-master-key");
    const overlay = await loadDynamicEnvOverlay(rightKey.env, record);
    expect(overlay.vars).toEqual([secret("APP_SECRET", "migrated")]);
    expect(captureWorkerConfig(record, overlay).code.env).toHaveProperty("APP_SECRET", "migrated");
  });

  it("fails on a corrupt envelope instead of injecting empty secrets", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = secretsEnv(() => ({ v: 1, iv: "not-base64!", ct: "", names: [], updatedAt: "" }), "key");
    await expect(loadDynamicEnvOverlay(env, makeRecord([redacted("APP_SECRET")]))).rejects.toThrow(DynamicEnvOverlayError);
  });
});

describe("dispatcher legacy integration env overlay", () => {
  beforeEach(clearBundleStoreCachesForTest);
  afterEach(() => vi.restoreAllMocks());

  it("skips the broker unless a legacy integration secret is redacted", async () => {
    const resolveLegacyIntegrationEnvVars = vi.fn();
    const env = { MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars }, DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY };
    const record = makeRecord([
      { name: "INT_PLAIN", type: "plain_text" },
      { ...redacted("INT_INLINE_TEXT"), text: "inline-text" },
      { ...redacted("INT_INLINE_VALUE"), value: "inline-value" },
      { ...redacted("INT_EMPTY_TEXT"), text: "" },
      { ...redacted("INT_EMPTY_VALUE"), value: "" },
      redacted("NON_INTEGRATION_SECRET"),
      { name: 42, type: "secret_text" },
    ]);

    await expect(loadDynamicEnvOverlay(env, record)).resolves.toEqual({ vars: [], envHash: "0" });
    expect(resolveLegacyIntegrationEnvVars).not.toHaveBeenCalled();
  });

  it("hydrates the bundle's redacted INT_* keys and leaves unrelated bindings alone", async () => {
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => [
      secret(KEY, "restored-secret"),
      secret("INT_UNREQUESTED", "unrelated-secret"),
    ]);
    const env = { MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars }, DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY };
    const record = makeRecord([
      { ...redacted(KEY), text: null, value: 12 },
      redacted(KEY),
      redacted(SECOND_KEY),
      redacted("UNRELATED_REDACTED"),
      { ...redacted("INT_ALREADY_PRESENT"), text: "in-bundle" },
    ]);

    const overlay = await loadDynamicEnvOverlay(env, record);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledExactlyOnceWith(ORG, WORKSPACE, [
      SECOND_KEY,
      KEY,
    ], await brokerCapability());
    expect(overlay.vars).toEqual([secret(KEY, "restored-secret")]);
    expect(overlay.envHash).not.toBe("0");
    const { code } = captureWorkerConfig(record, overlay);
    expect(code.env).toMatchObject({
      [KEY]: "restored-secret",
      [SECOND_KEY]: "",
      UNRELATED_REDACTED: "",
      INT_ALREADY_PRESENT: "in-bundle",
    });
    expect(code.env).not.toHaveProperty("INT_UNREQUESTED");
  });

  it("prefers managed env and live integration tokens while preserving migrated fallbacks", async () => {
    const bigQueryKey = "INT_BIGQUERY_ERP_ACCESS_TOKEN";
    const deletedKey = "INT_DELETED_API_KEY";
    const customKey = "FIRECRAWLER_API_KEY";
    const unresolvedKey = "INT_OTHER_MISSING_API_KEY";
    const masterSecret = "test-migration-key";
    const encrypted = await encryptSecretsPayload(masterSecret, {
      [KEY]: "migrated-value-overridden-by-managed",
      [bigQueryKey]: "expired-token",
      [deletedKey]: "deleted-integration-snapshot",
      [customKey]: "custom-secret",
    });
    const getAppEnvVarsForDeploy = vi.fn(async () => [secret(KEY, "")]);
    const get = vi.fn(async (key: string) =>
      key === dynamicSecretsR2Key(SCRIPT) ? { json: async () => encrypted } : null,
    );
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => [
      secret(SECOND_KEY, "legacy-value"),
      secret(bigQueryKey, "fresh-token"),
      secret(KEY, "legacy-value-overridden-by-managed"),
    ]);
    const env: BundleStoreEnv = {
      MIGRATION_HMAC_SECRET: masterSecret,
      R2_BUCKET: { get } as unknown as R2Bucket,
      ORG: {
        idFromName: (id: string) => id,
        get: () => ({ getAppEnvVarsForDeploy }),
      } as unknown as BundleStoreEnv["ORG"],
      DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY,
      MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars },
    };
    const record = makeRecord([
      redacted(KEY),
      redacted(bigQueryKey),
      redacted(deletedKey),
      redacted(customKey),
      redacted(SECOND_KEY),
      redacted(unresolvedKey),
      { name: "PLAIN_VALUE", type: "plain_text", text: "bundle-value" },
    ]);

    const overlay = await loadDynamicEnvOverlay(env, record);
    const { code } = captureWorkerConfig(record, overlay);
    expect(getAppEnvVarsForDeploy).toHaveBeenCalledExactlyOnceWith(record.scriptName, await deployCapability(), null);
    expect(get).toHaveBeenCalledExactlyOnceWith(dynamicSecretsR2Key(SCRIPT));
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledExactlyOnceWith(ORG, WORKSPACE, [
      bigQueryKey,
      deletedKey,
      unresolvedKey,
      SECOND_KEY,
    ], await brokerCapability());
    expect(code.env).toMatchObject({
      [KEY]: "",
      [bigQueryKey]: "fresh-token",
      [deletedKey]: "deleted-integration-snapshot",
      [customKey]: "custom-secret",
      [SECOND_KEY]: "legacy-value",
      [unresolvedKey]: "",
      PLAIN_VALUE: "bundle-value",
    });

    resolveLegacyIntegrationEnvVars.mockClear();
    const coveredRecord = { ...record, bindings: [redacted(KEY), redacted(customKey)] };
    await loadDynamicEnvOverlay(env, coveredRecord);
    expect(resolveLegacyIntegrationEnvVars).not.toHaveBeenCalled();
  });

  it("shares cached results across key order and partitions them by app, org, workspace, and keys", async () => {
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => [secret(KEY, "restored-secret")]);
    const env = { MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars }, DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY };
    const record = makeRecord([redacted(KEY), redacted(SECOND_KEY)]);

    const original = await loadDynamicEnvOverlay(env, record);
    await expect(loadDynamicEnvOverlay(env, {
      ...record,
      bindings: [redacted(SECOND_KEY), redacted(KEY)],
    })).resolves.toEqual(original);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(1);

    await loadDynamicEnvOverlay(env, { ...record, dispatchScriptName: "another-app" });
    await loadDynamicEnvOverlay(env, { ...record, orgId: "another-org" });
    await loadDynamicEnvOverlay(env, { ...record, workspaceId: "another-workspace" });
    await loadDynamicEnvOverlay(env, { ...record, bindings: [redacted(KEY)] });
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(5);

    resolveLegacyIntegrationEnvVars.mockResolvedValueOnce([secret(KEY, "first")]).mockResolvedValueOnce([secret(KEY, "second")]);
    expect((await loadDynamicEnvOverlay(env, record, 0, "first")).vars).toEqual([secret(KEY, "first")]);
    expect((await loadDynamicEnvOverlay(env, record, 0, "second")).vars).toEqual([secret(KEY, "second")]);
  });

  it("refreshes cached values after five minutes and invalidates HTTP and DO isolate keys", async () => {
    const epoch = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => [secret(KEY, "old-value")]);
    const env = { MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars }, DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY };
    const record = makeRecord([redacted(KEY)]);

    const oldOverlay = await loadDynamicEnvOverlay(env, record);
    resolveLegacyIntegrationEnvVars.mockResolvedValue([secret(KEY, "rotated-value")]);
    clock.mockReturnValue(epoch + CACHE_TTL_MS - 1);
    await expect(loadDynamicEnvOverlay(env, record)).resolves.toEqual(oldOverlay);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(epoch + CACHE_TTL_MS);
    const newOverlay = await loadDynamicEnvOverlay(env, record);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(2);
    expect(newOverlay.vars).toEqual([secret(KEY, "rotated-value")]);
    expect(newOverlay.envHash).not.toEqual(oldOverlay.envHash);
    expect(captureWorkerConfig(record, newOverlay).isolateId).not.toEqual(
      captureWorkerConfig(record, oldOverlay).isolateId,
    );
    expect(captureWorkerConfig(record, newOverlay, "facet-1").isolateId).not.toEqual(
      captureWorkerConfig(record, oldOverlay, "facet-1").isolateId,
    );
  });

  it("caches a successful empty response and drops it when bundle caches are cleared", async () => {
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => [] as ReturnType<typeof secret>[]);
    const env = { MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars }, DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY };
    const record = makeRecord([redacted(KEY)]);

    const empty = await loadDynamicEnvOverlay(env, record);
    expect(empty).toEqual({ vars: [], envHash: "0" });
    resolveLegacyIntegrationEnvVars.mockResolvedValue([secret(KEY, "new-value")]);
    await expect(loadDynamicEnvOverlay(env, record)).resolves.toEqual(empty);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(1);

    clearBundleStoreCachesForTest();
    const populated = await loadDynamicEnvOverlay(env, record);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(2);
    expect(populated.vars).toEqual([secret(KEY, "new-value")]);
    expect(populated.envHash).not.toEqual(empty.envHash);
  });

  it("fails a cold broker read instead of booting the app without its integration secrets", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = makeRecord([redacted(KEY)]);
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => [secret(KEY, "restored-secret")]);
    resolveLegacyIntegrationEnvVars.mockRejectedValueOnce(new Error("broker unavailable"));
    const writeDataPoint = vi.fn();
    const env = {
      MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars },
      DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY,
      ERROR_ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    };

    // A missing binding is a configuration state, not a read failure.
    await expect(loadDynamicEnvOverlay({}, record)).resolves.toEqual({ vars: [], envHash: "0" });
    await expect(loadDynamicEnvOverlay(env, record)).rejects.toThrow(DynamicEnvOverlayError);
    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    // ERROR_ANALYTICS blobs: event, component, operation, status, errorName, ...
    expect(writeDataPoint.mock.calls[0]![0].blobs.slice(0, 4)).toEqual([
      "dynamic_env_overlay_read_failed", "dispatcher_bundle_store", "legacy_integration_env", "failed",
    ]);

    const recovered = await loadDynamicEnvOverlay(env, record);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(2);
    expect(recovered.vars).toEqual([secret(KEY, "restored-secret")]);
  });

  it("serves the last-good integration tokens past their TTL when the broker fails, without rotating the isolate", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const epoch = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
    const record = makeRecord([redacted(KEY)]);
    const resolveLegacyIntegrationEnvVars = vi.fn(async () => [secret(KEY, "restored-secret")]);
    const writeDataPoint = vi.fn();
    const env = {
      MAIN_APP_BROKER: { resolveLegacyIntegrationEnvVars },
      DO_RPC_CAPABILITY_KEY: TEST_DO_RPC_CAPABILITY_KEY,
      ERROR_ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    };

    const original = await loadDynamicEnvOverlay(env, record);
    clock.mockReturnValue(epoch + CACHE_TTL_MS);
    resolveLegacyIntegrationEnvVars.mockRejectedValueOnce(new Error("broker unavailable"));
    const stale = await loadDynamicEnvOverlay(env, record);
    expect(stale).toEqual(original);
    expect(captureWorkerConfig(record, stale).isolateId).toBe(captureWorkerConfig(record, original).isolateId);
    expect(writeDataPoint.mock.calls[0]![0].blobs[3]).toBe("stale_served");

    // The failure did not refresh the cache: the next request retries the broker.
    resolveLegacyIntegrationEnvVars.mockResolvedValueOnce([secret(KEY, "rotated-secret")]);
    const refreshed = await loadDynamicEnvOverlay(env, record);
    expect(resolveLegacyIntegrationEnvVars).toHaveBeenCalledTimes(3);
    expect(refreshed.vars).toEqual([secret(KEY, "rotated-secret")]);
    expect(refreshed.envHash).not.toBe(original.envHash);
  });

  it("changes both HTTP and DO isolate IDs when quotaTier changes with an unchanged bundle", () => {
    const record = makeRecord([]);
    const capture = (quotaTier: "free" | "pro", supervisorKey?: string) => {
      let isolateId = "";
      loadDynamicUserWorker({
        loader: {
          get: (id: string, makeCode: () => WorkerLoaderWorkerCode) => {
            isolateId = id;
            makeCode();
            return {};
          },
        } as unknown as WorkerLoader,
        record,
        exports: {},
        managedOverlay: [],
        envHash: "0",
        quotaTier,
        supervisorKey,
      });
      return isolateId;
    };

    expect(capture("free")).not.toEqual(capture("pro"));
    expect(capture("free")).toContain(":free:");
    expect(capture("pro")).toContain(":pro:");
    expect(capture("free", "facet-1")).not.toEqual(capture("pro", "facet-1"));
  });

  it("replaces warm HTTP and DO isolates when quota mode changes and passes the trusted tier", () => {
    const record = makeRecord([]);
    const env: AppTierQuotaEnv = { APP_TIER_QUOTA_MODE: "observe", APP_TIER_QUOTA_ENFORCE_LIMITS: "daily_rows_written" };
    const capture = (supervisorKey?: string) => {
      const captured: { isolateId: string; code?: WorkerLoaderWorkerCode } = { isolateId: "" };
      loadDynamicUserWorker({
        loader: {
          get: (id: string, makeCode: () => WorkerLoaderWorkerCode) => {
            captured.isolateId = id;
            captured.code = makeCode();
            return {};
          },
        } as unknown as WorkerLoader,
        record,
        exports: {},
        managedOverlay: [],
        envHash: "0",
        quotaTier: "free",
        quotaLimits: quotaLimitsForTier("free", env),
        observedQuotaLimits: observedQuotaLimitsForTier("free", env),
        dailyQuotaDay: 20_000,
        supervisorKey,
      });
      return { isolateId: captured.isolateId, env: captured.code?.env };
    };

    const observedHttp = capture();
    const observedDo = capture("facet-1");
    expect(observedHttp.env).toMatchObject({ __CHIRIDION_QUOTA_TIER: "free" });
    expect(observedDo.env).toMatchObject({
      __CHIRIDION_QUOTA_LIMITS: { maxRowsWrittenPerDay: 100_000 },
      __CHIRIDION_ENFORCED_QUOTA_LIMITS: null,
      __CHIRIDION_DAILY_QUOTA_DAY: 20_000,
    });

    env.APP_TIER_QUOTA_MODE = "enforce";
    expect(capture().isolateId).not.toBe(observedHttp.isolateId);
    const enforcedDo = capture("facet-1");
    expect(enforcedDo.isolateId).not.toBe(observedDo.isolateId);
    expect(enforcedDo.env).toMatchObject({
      __CHIRIDION_QUOTA_TIER: "free",
      __CHIRIDION_QUOTA_LIMITS: { maxRowsWrittenPerDay: 100_000 },
      __CHIRIDION_ENFORCED_QUOTA_LIMITS: { maxRowsWrittenPerDay: 100_000, maxRowsReadPerDay: 0 },
    });

    env.APP_TIER_QUOTA_MODE = "observe";
    expect(capture().isolateId).toBe(observedHttp.isolateId);
    expect(capture("facet-1").isolateId).toBe(observedDo.isolateId);
  });

  it("keeps protected HTTP and DO isolates unchanged across mode and enabled-limit changes", () => {
    const name = "protected-app--seclock";
    const record = { ...makeRecord([]), dispatchScriptName: name, appId: name };
    const env: AppTierQuotaEnv = {
      APP_QUOTA_PROTECTED_ORG_SLUGS: "seclock",
      APP_TIER_QUOTA_MODE: "observe",
    };
    const capture = (supervisorKey?: string) => {
      const quotaTier = resolveAppQuotaTier("free", env, name);
      const result: { isolateId?: string; code?: WorkerLoaderWorkerCode } = {};
      loadDynamicUserWorker({
        loader: {
          get: (id: string, makeCode: () => WorkerLoaderWorkerCode) => {
            result.isolateId = id;
            result.code = makeCode();
            return {};
          },
        } as unknown as WorkerLoader,
        record,
        exports: {},
        managedOverlay: [],
        envHash: "0",
        quotaTier,
        quotaLimits: quotaLimitsForTier(quotaTier, env),
        observedQuotaLimits: observedQuotaLimitsForTier(quotaTier, env),
        supervisorKey,
      });
      return result;
    };
    const http = capture();
    const object = capture("protected-facet");
    env.APP_TIER_QUOTA_MODE = "enforce";
    env.APP_TIER_QUOTA_ENFORCE_LIMITS = "daily_rows_written,subrequests,do_hops";
    expect(capture().isolateId).toBe(http.isolateId);
    expect(capture("protected-facet").isolateId).toBe(object.isolateId);
    expect(http.code?.env).not.toHaveProperty("__CHIRIDION_QUOTA_LIMITS");
    expect(http.code?.env).not.toHaveProperty("__CHIRIDION_ENFORCED_QUOTA_LIMITS");
  });
});
