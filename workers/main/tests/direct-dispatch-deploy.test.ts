import { describe, expect, it, vi } from "vitest";

import { deployWorkerModulesDirect, rollbackWorkerDeployFromArtifactCache, type DirectDeployAsset } from "../src/direct-dispatch-deploy";
import { selfhostAssetObjectKey, selfhostAssetsKey } from "../src/selfhost-assets-registry";
import { selfhostWorkerKey } from "../src/selfhost-worker-registry";

// Instruments lazy asset handles so tests can assert bytes are read on demand
// and only in bounded batches (never the whole asset set at once).
function assetTracker() {
  let inFlight = 0;
  let maxInFlight = 0;
  let totalReads = 0;
  const asset = (path: string, body: string, contentType?: string): DirectDeployAsset => {
    const bytes = new TextEncoder().encode(body);
    return {
      path,
      ...(contentType ? { contentType } : {}),
      size: bytes.byteLength,
      read: async () => {
        inFlight += 1;
        totalReads += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Yield so concurrently-started reads overlap before any resolves,
        // making maxInFlight reflect the real batch width.
        await Promise.resolve();
        inFlight -= 1;
        return bytes;
      },
    };
  };
  return {
    asset,
    get maxInFlight() { return maxInFlight; },
    get totalReads() { return totalReads; },
  };
}

// A single lazy asset for the existing single-asset upload/rollback tests.
function lazyAsset(path: string, body: string, contentType?: string): DirectDeployAsset {
  return assetTracker().asset(path, body, contentType);
}

const env = {
  CF_API_TOKEN: "cf-token",
  CF_ACCOUNT_ID: "account-id",
  CF_DISPATCH_NAMESPACE: "dispatch-ns",
  CF_WORKER_NAME: "chiridion-main",
};

const identity = {
  orgId: "org-1",
  orgSlug: "acme",
  workspaceId: "workspace-1",
  userId: "user-1",
  threadId: "thread-1",
  projectId: "project-1",
};

const assertDeployAllowed = async () => {};

describe("deployWorkerModulesDirect", () => {
  it("publishes self-host apps to the local worker registry without Cloudflare credentials", async () => {
    const kv = new Map<string, string>();
    const putKv = vi.fn(async (key: string, value: string) => {
      kv.set(key, value);
    });
    const putR2 = vi.fn(async () => undefined);
    const fetcher = vi.fn();
    const onDeploySideEffects = vi.fn(async () => undefined);
    const oversizedForCloudflare = lazyAsset(
      "index.html",
      "local asset",
      "text/html; charset=utf-8",
    );
    oversizedForCloudflare.size = 26 * 1024 * 1024;
    const nativeBindings = [
      { type: "r2_bucket", name: "BUCKET", bucket_name: "uploads" },
      { type: "kv_namespace", name: "CACHE", namespace_id: "guestbook" },
      { type: "ai", name: "AI" },
      { type: "plain_text", name: "GREETING", text: "hello" },
      { type: "text_blob", name: "INTRO", part: "intro.txt" },
    ];

    const result = await deployWorkerModulesDirect({
      CF_ACCOUNT_ID: "selfhost",
      CF_DISPATCH_NAMESPACE: "selfhost",
      APP_KV: { get: vi.fn(async () => null), put: putKv } as unknown as KVNamespace,
      R2_BUCKET: { get: vi.fn(async () => null), put: putR2 } as unknown as R2Bucket,
    }, {
      scriptName: "guestbook",
      hostname: "apps.example.test",
      identity,
      metadata: {
        main_module: "index.js",
        compatibility_date: "2026-06-01",
        compatibility_flags: ["nodejs_compat"],
        assets: { directory: "../client" },
        bindings: [
          ...nativeBindings,
          { type: "plain_text", name: "CAMELRUN", text: "tenant value" },
          { type: "durable_object_namespace", name: "GUESTBOOK", class_name: "Guestbook" },
          { type: "worker_loader", name: "LOADER" },
        ],
      },
      modules: [
        { name: "intro.txt", contentType: "text/plain", content: "guestbook" },
        {
          name: "index.js",
          contentType: "application/javascript+module",
          content: "export class Guestbook {}; export default {};",
        },
      ],
      assets: [oversizedForCloudflare],
      commitSha: "snapshot-1",
    }, {
      assertDeployAllowed,
      fetcher: fetcher as unknown as typeof fetch,
      onDeploySideEffects,
    });

    expect(result).toMatchObject({
      success: true,
      status: 200,
      scriptName: "guestbook",
      dispatchScriptName: "guestbook--acme",
      result: { source: "selfhost" },
      sideEffects: {
        commitSha: "snapshot-1",
        scriptVersion: expect.any(String),
      },
    });
    expect(result.skippedAssets).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    expect(onDeploySideEffects).toHaveBeenCalledOnce();

    const worker = JSON.parse(
      kv.get(selfhostWorkerKey("guestbook--acme"))!,
    );
    expect(worker).toMatchObject({
      appId: "guestbook--acme",
      userId: identity.userId,
      mainModule: "index.js",
      compatibilityFlags: ["nodejs_compat"],
      modules: {
        "index.js": {
          type: "js",
          content: "export class Guestbook {}; export default {};",
        },
      },
    });
    expect(worker.bindings).toContainEqual({
      type: "durable_object_namespace",
      name: "GUESTBOOK",
      class_name: "Guestbook",
    });
    expect(worker.bindings).toContainEqual({ type: "assets", name: "ASSETS" });
    const workspaceScope = { workspaceId: identity.workspaceId, orgId: identity.orgId };
    const userScope = { ...workspaceScope, userId: identity.userId };
    const service = { type: "service", service: "chiridion-app" };
    expect(worker.bindings).toEqual(expect.arrayContaining([
      ...nativeBindings,
      { ...service, name: "CONNECTIONS", entrypoint: "ConnectionsService", props: userScope },
      { ...service, name: "CAMELAI", entrypoint: "CamelAiService", props: userScope },
    ]));
    expect(worker.bindings.filter((binding: { name: string }) => binding.name === "CAMELRUN")).toEqual([
      { ...service, name: "CAMELRUN", entrypoint: "CamelRunAppService", props: { ...userScope, appId: result.dispatchScriptName } },
    ]);
    expect(worker.bindings).not.toContainEqual(
      expect.objectContaining({ type: "worker_loader" }),
    );
    expect(kv.get(selfhostAssetsKey("guestbook--acme"))).toBeTruthy();
    expect(putR2).toHaveBeenCalled();
  });

  function dynamicEnv() {
    const kv = new Map<string, string>();
    const r2 = new Map<string, Uint8Array>();
    const fetcher = vi.fn();
    const environment = {
      ...env,
      APP_KV: {
        get: vi.fn(async (key: string) => kv.get(key) ?? null),
        put: vi.fn(async (key: string, value: string) => { kv.set(key, value); }),
      } as unknown as KVNamespace,
      R2_BUCKET: {
        get: vi.fn(async (key: string) => {
          const body = r2.get(key);
          return body ? {
            text: async () => new TextDecoder().decode(body),
            arrayBuffer: async () => body.slice().buffer,
          } : null;
        }),
        put: vi.fn(async (key: string, body: string | Uint8Array) => {
          r2.set(key, typeof body === "string" ? new TextEncoder().encode(body) : body.slice());
        }),
      } as unknown as R2Bucket,
    };
    return { environment, fetcher, kv, r2 };
  }

  const request = {
    scriptName: "guestbook",
    hostname: "camelai.dev",
    identity,
    metadata: {
      main_module: "index.js",
      compatibility_date: "2026-06-01",
      compatibility_flags: ["nodejs_compat"],
      bindings: [{ type: "durable_object_namespace", name: "GUESTBOOK", class_name: "Guestbook" }],
    },
    modules: [{ name: "index.js", contentType: "application/javascript+module", content: "export class Guestbook {}; export default {};" }],
  };
  const expected = {
    orgId: identity.orgId,
    orgSlug: identity.orgSlug,
    workspaceId: identity.workspaceId,
    scriptName: request.scriptName,
  };

  it("publishes a Dynamic Worker bundle and scoped bindings without a Cloudflare API call", async () => {
    const { environment, fetcher, r2 } = dynamicEnv();
    const onDeploySideEffects = vi.fn(async () => undefined);
    const result = await deployWorkerModulesDirect(environment, {
      ...request,
      metadata: { ...request.metadata, bindings: [
        ...request.metadata.bindings,
        { type: "r2_bucket", name: "BUCKET", bucket_name: "my-bucket" },
        { type: "kv_namespace", name: "CACHE", namespace_id: "my-cache" },
        { type: "ai", name: "AI" },
      ] },
    }, { assertDeployAllowed, fetcher: fetcher as typeof fetch, onDeploySideEffects });
    expect(result).toMatchObject({ success: true, status: 200, result: { source: "dynamic" }, sideEffects: { dynamicBundle: { runtime_mode: "dynamic", do_classes: ["Guestbook"] } } });
    expect(fetcher).not.toHaveBeenCalled();
    expect(onDeploySideEffects).toHaveBeenCalledWith(result.sideEffects);
    const bundle = JSON.parse(new TextDecoder().decode(r2.get(result.sideEffects.dynamicBundle!.bundle_r2_key!)!));
    expect(bundle).toMatchObject({ mainModule: "index.js", doBindings: { GUESTBOOK: "Guestbook" }, compatibilityDate: "2026-06-01", compatibilityFlags: ["nodejs_compat"] });
    expect(bundle.bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "BUCKET", entrypoint: "R2VirtualBucket", props: { workspaceId: identity.workspaceId, bucketName: "my-bucket" } }),
      expect.objectContaining({ name: "CACHE", entrypoint: "KVVirtualNamespace", props: { workspaceId: identity.workspaceId, appId: "guestbook--acme", namespaceId: "my-cache" } }),
      expect.objectContaining({ name: "AI", entrypoint: "AIVirtualBinding", props: { workspaceId: identity.workspaceId, orgId: identity.orgId, userId: identity.userId } }),
    ]));
  });

  it.each([
    { props: {} },
    { entrypoint: "R2VirtualBucket", props: { workspaceId: "another-workspace", bucketName: "uploads" } },
  ])("rejects self-host service props %j before authorization or writes", async (fields) => {
    const { environment } = dynamicEnv();
    const options = { assertDeployAllowed: vi.fn(assertDeployAllowed), onDeploySideEffects: vi.fn() };
    const binding = { type: "service", name: "DATA_PROXY", service: "x", ...fields };
    await expect(deployWorkerModulesDirect({ ...environment, CF_ACCOUNT_ID: "selfhost" }, {
      ...request, metadata: { ...request.metadata, bindings: [binding] },
    }, options)).rejects.toThrow('Service binding "DATA_PROXY" cannot set props. Remove them from wrangler.jsonc.');
    expect(options.assertDeployAllowed).not.toHaveBeenCalled();
    expect(environment.APP_KV.put).not.toHaveBeenCalled();
    expect(environment.R2_BUCKET.put).not.toHaveBeenCalled();
    expect(options.onDeploySideEffects).not.toHaveBeenCalled();
  });

  it.each([
    ["CAMELAI", "LocalCamelAiService", "CamelAiService"],
    ["DATA_PROXY", "R2VirtualBucket", "DataProxyService"],
  ])("ignores a self-host %s entrypoint %s and stores %s with the app's scope", async (name, entrypoint, expected) => {
    const { environment, kv } = dynamicEnv();
    const result = await deployWorkerModulesDirect({ ...environment, CF_ACCOUNT_ID: "selfhost" }, {
      ...request, metadata: { ...request.metadata, bindings: [{ type: "service", name, service: "demo-app", entrypoint }] },
    }, { assertDeployAllowed });
    const worker = JSON.parse(kv.get(selfhostWorkerKey(result.dispatchScriptName))!);
    expect(worker.bindings).toContainEqual(expect.objectContaining({
      name, entrypoint: expected, props: expect.objectContaining({ workspaceId: identity.workspaceId, orgId: identity.orgId }),
    }));
  });

  it.each([true, false])("omits disabled self-host CONNECTIONS (explicitly requested: %s)", async (declared) => {
    const { environment, kv } = dynamicEnv();
    const bindings = declared ? [{ type: "service", name: "CONNECTIONS", service: "x" }] : [];
    const result = await deployWorkerModulesDirect({
      ...environment, CF_ACCOUNT_ID: "selfhost", CONNECTIONS_BINDING_ENABLED: "false",
    }, { ...request, metadata: { ...request.metadata, bindings } }, { assertDeployAllowed });
    const worker = JSON.parse(kv.get(selfhostWorkerKey(result.dispatchScriptName))!);
    expect(worker.bindings).not.toContainEqual(expect.objectContaining({ name: "CONNECTIONS" }));
    expect(worker.bindings).toContainEqual(expect.objectContaining({ name: "CAMELRUN", service: env.CF_WORKER_NAME }));
  });

  it("validates forbidden bindings and the main module before writing bundles", async () => {
    const { environment } = dynamicEnv();
    const options = { assertDeployAllowed: vi.fn(assertDeployAllowed) };
    await expect(deployWorkerModulesDirect(environment, { ...request, modules: [] }, options)).rejects.toThrow("missing main module");
    await expect(deployWorkerModulesDirect(environment, { ...request, metadata: { ...request.metadata, bindings: [{ type: "secret_key", name: "KEY" }] } }, options)).rejects.toThrow("forbidden bindings");
    expect(options.assertDeployAllowed).not.toHaveBeenCalled();
    expect(environment.APP_KV.put).not.toHaveBeenCalled();
    expect(environment.R2_BUCKET.put).not.toHaveBeenCalled();
  });

  it.each(["hosted", "selfhost"])("checks ownership before touching %s assets or publication stores", async (mode) => {
    const { environment } = dynamicEnv();
    const options = { assertDeployAllowed: vi.fn().mockRejectedValue(new Error("name already owned")) };
    const assets = assetTracker();
    await expect(deployWorkerModulesDirect({ ...environment, CF_ACCOUNT_ID: mode }, {
      ...request,
      metadata: { ...request.metadata, assets: { binding: "ASSETS" } },
      assets: [assets.asset("index.html", "new content")],
    }, options)).rejects.toThrow("name already owned");
    expect(options.assertDeployAllowed).toHaveBeenCalledExactlyOnceWith({
      orgId: identity.orgId, workspaceId: identity.workspaceId, scriptName: request.scriptName,
    });
    expect(assets.totalReads).toBe(0);
    expect(environment.APP_KV.get).not.toHaveBeenCalled();
    expect(environment.APP_KV.put).not.toHaveBeenCalled();
    expect(environment.R2_BUCKET.get).not.toHaveBeenCalled();
    expect(environment.R2_BUCKET.put).not.toHaveBeenCalled();
  });

  it.each([
    ["hosted", "./__chiridion_wrapper.js", false],
    ["hosted", "a/../__chiridion_wrapper.js", false],
    ["hosted", "/__chiridion_wrapper.js", false],
    ["hosted", "a//b/../../__chiridion_wrapper.js", false],
    ["hosted", "__chiridion_wrapper.js", true],
    ["selfhost", "__chiridion_selfhost_wrapper.js", false],
  ] as const)("refuses %s reserved module %s (main=%s) before checking ownership", async (mode, name, main) => {
    const { environment } = dynamicEnv();
    const options = { assertDeployAllowed: vi.fn(assertDeployAllowed) };
    await expect(deployWorkerModulesDirect({ ...environment, CF_ACCOUNT_ID: mode }, {
      ...request,
      modules: main ? request.modules : [...request.modules, { ...request.modules[0]!, name }],
      metadata: { ...request.metadata, main_module: main ? name : request.metadata.main_module },
    }, options)).rejects.toThrow(`Module name "${name}" is reserved by the platform. Rename it.`);
    expect(options.assertDeployAllowed).not.toHaveBeenCalled();
    expect(environment.APP_KV.put).not.toHaveBeenCalled();
    expect(environment.R2_BUCKET.put).not.toHaveBeenCalled();
  });

  it("accepts hosted module names that resolve elsewhere", async () => {
    const { environment } = dynamicEnv();
    const names = [
      "%5F%5Fchiridion_wrapper.js", "assets%2F../__chiridion_wrapper.js", "__CHIRIDION_wrapper.js",
      "dir/__chiridion_wrapper.js", "__chiridion_wrapper.js#blue.js", "__chiridion_wrapper.js?v=1",
      "a/%2e%2e/__chiridion_wrapper.js", "dir\\..\\__chiridion_wrapper.js",
    ];
    const result = await deployWorkerModulesDirect(environment, {
      ...request,
      modules: [...request.modules, ...names.map((name) => ({ ...request.modules[0]!, name }))],
    }, { assertDeployAllowed });
    expect(result.success).toBe(true);
  });

  it("allows selfhost-wrapper.js as a tenant's self-host entrypoint", async () => {
    const { environment, kv } = dynamicEnv();
    const name = "selfhost-wrapper.js";
    const result = await deployWorkerModulesDirect({ ...environment, CF_ACCOUNT_ID: "selfhost" }, {
      ...request,
      metadata: { ...request.metadata, main_module: name },
      modules: [{ ...request.modules[0]!, name }],
    }, { assertDeployAllowed });
    expect(JSON.parse(kv.get(selfhostWorkerKey(result.dispatchScriptName))!)).toMatchObject({
      mainModule: name, modules: { [name]: { content: request.modules[0]!.content } },
    });
  });

  it("does not announce success when storing the bundle fails", async () => {
    const { environment } = dynamicEnv();
    vi.mocked(environment.R2_BUCKET.put).mockRejectedValue(new Error("R2 unavailable"));
    const onDeploySideEffects = vi.fn(async () => undefined);
    await expect(deployWorkerModulesDirect(environment, request, { assertDeployAllowed, onDeploySideEffects })).rejects.toThrow("R2 unavailable");
    expect(onDeploySideEffects).not.toHaveBeenCalled();
  });

  it.each([0, 25 * 1024 * 1024])("keeps a static asset with declared size %i", async (size) => {
    const { environment, kv, fetcher } = dynamicEnv();
    const asset = lazyAsset("index.html", "ok", "text/html");
    asset.size = size;
    const result = await deployWorkerModulesDirect(environment, {
      ...request, metadata: { ...request.metadata, assets: { binding: "ASSETS" } }, assets: [asset],
    }, { assertDeployAllowed, fetcher: fetcher as typeof fetch });
    expect(result.success).toBe(true);
    expect(result.skippedAssets).toBeUndefined();
    expect(JSON.parse(kv.get(selfhostAssetsKey("guestbook--acme"))!).manifest["index.html"]).toMatchObject({ size: 2 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("skips oversized assets without reading them and still publishes the bundle", async () => {
    const { environment, fetcher } = dynamicEnv();
    const read = vi.fn(async () => new Uint8Array());
    const result = await deployWorkerModulesDirect(environment, {
      ...request, metadata: { ...request.metadata, assets: { binding: "ASSETS" } },
      assets: [{ path: "large.bin", size: 25 * 1024 * 1024 + 1, read }],
    }, { assertDeployAllowed, fetcher: fetcher as typeof fetch });
    expect(result.success).toBe(true);
    expect(result.skippedAssets).toEqual([expect.objectContaining({ path: "large.bin", reason: "asset_too_large" })]);
    expect(read).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("leaves the active assets manifest unchanged if an asset upload fails", async () => {
    const { environment, kv } = dynamicEnv();
    const oldManifest = JSON.stringify({ schemaVersion: 1, manifest: { "index.html": { hash: "old" } } });
    kv.set(selfhostAssetsKey("guestbook--acme"), oldManifest);
    vi.mocked(environment.R2_BUCKET.put).mockRejectedValue(new Error("asset store failed"));
    await expect(deployWorkerModulesDirect(environment, {
      ...request, metadata: { ...request.metadata, assets: { binding: "ASSETS" } }, assets: [lazyAsset("index.html", "new")],
    }, { assertDeployAllowed })).rejects.toThrow("asset store failed");
    expect(kv.get(selfhostAssetsKey("guestbook--acme"))).toBe(oldManifest);
  });

  it.each([["guestbook--acme=1750", 1750], ["guestbook--acme=0", undefined]] as const)("applies CPU override %s to Dynamic bundles", async (override, expected) => {
    const { environment, r2 } = dynamicEnv();
    const result = await deployWorkerModulesDirect({ ...environment, USER_APP_CPU_MS_OVERRIDES: override }, request, { assertDeployAllowed });
    const bundle = JSON.parse(new TextDecoder().decode(r2.get(result.sideEffects.dynamicBundle!.bundle_r2_key!)!));
    expect(bundle.cpuMs).toBe(expected);
    expect(bundle.modules["index.js"].content).toBe(request.modules[0]!.content);
  });

  it("rolls back cached modules and asset bytes through the Dynamic Worker deploy path", async () => {
    const { environment, fetcher, kv, r2 } = dynamicEnv();
    const original = await deployWorkerModulesDirect(environment, {
      ...request, metadata: { ...request.metadata, assets: { binding: "ASSETS" } }, assets: [lazyAsset("index.html", "original")],
    }, { assertDeployAllowed });
    await deployWorkerModulesDirect(environment, {
      ...request, metadata: { ...request.metadata, assets: { binding: "ASSETS" } }, assets: [lazyAsset("index.html", "updated")],
      modules: [{ ...request.modules[0]!, content: "export default { fetch() { return new Response('new') } };" }],
    }, { assertDeployAllowed });
    const result = await rollbackWorkerDeployFromArtifactCache(environment, {
      artifactCacheKey: original.sideEffects.artifactCacheKey!, hostname: request.hostname,
      expected, threadId: "rollback-thread",
    }, { assertDeployAllowed, fetcher: fetcher as typeof fetch });
    expect(result).toMatchObject({ success: true, result: { source: "dynamic" }, sideEffects: { artifactCacheKey: original.sideEffects.artifactCacheKey, threadId: "rollback-thread" } });
    expect(result.sideEffects.dynamicBundle!.bundle_r2_key).toBe(original.sideEffects.dynamicBundle!.bundle_r2_key);
    const manifest = JSON.parse(kv.get(selfhostAssetsKey("guestbook--acme"))!);
    const hash = manifest.manifest["index.html"].hash;
    expect(new TextDecoder().decode(r2.get(selfhostAssetObjectKey("guestbook--acme", hash))!)).toBe("original");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    "user-data/workspace-1/bucket/artifact.json",
    "deploy-artifacts/org-1/workspace-10/project-1/guestbook--acme/v1.json",
  ])("refuses rollback from %s before reading or writing storage", async (artifactCacheKey) => {
    const { environment, r2 } = dynamicEnv();
    const original = await deployWorkerModulesDirect(environment, request, { assertDeployAllowed });
    r2.set(artifactCacheKey, r2.get(original.sideEffects.artifactCacheKey!)!);
    vi.clearAllMocks();

    await expect(rollbackWorkerDeployFromArtifactCache(environment, {
      artifactCacheKey, hostname: request.hostname, expected,
    }, { assertDeployAllowed })).rejects.toThrow("Deploy artifact cache belongs to a different workspace");
    expect(environment.R2_BUCKET.get).not.toHaveBeenCalled();
    expect(environment.R2_BUCKET.put).not.toHaveBeenCalled();
    expect(environment.APP_KV.put).not.toHaveBeenCalled();
  });

  it("reads assets and publishes the rollback under the authorized dispatch name", async () => {
    const { environment, r2, kv } = dynamicEnv();
    const original = await deployWorkerModulesDirect(environment, {
      ...request, identity: { ...identity, orgSlug: "previous" },
      metadata: { ...request.metadata, assets: { binding: "ASSETS" } }, assets: [lazyAsset("index.html", "original")],
    }, { assertDeployAllowed });
    const manifest = JSON.parse(kv.get(selfhostAssetsKey(original.dispatchScriptName))!);
    const hash = manifest.manifest["index.html"].hash;
    const oldBlob = selfhostAssetObjectKey(original.dispatchScriptName, hash);
    const authorizedBlob = selfhostAssetObjectKey("guestbook--acme", hash);
    const rollback = () => rollbackWorkerDeployFromArtifactCache(environment, {
      artifactCacheKey: original.sideEffects.artifactCacheKey!, hostname: request.hostname, expected,
    }, { assertDeployAllowed });

    await expect(rollback()).rejects.toThrow("Deploy artifact asset blob not found: index.html");
    expect(environment.R2_BUCKET.get).toHaveBeenCalledWith(authorizedBlob);

    r2.set(authorizedBlob, r2.get(oldBlob)!);
    const result = await rollback();
    expect(result).toMatchObject({ success: true, dispatchScriptName: "guestbook--acme" });
    expect(environment.R2_BUCKET.get).not.toHaveBeenCalledWith(expect.stringContaining(`selfhost-assets/${original.dispatchScriptName}/`));
  });

  it.each(["orgId", "workspaceId", "scriptName"] as const)("refuses rollback for mismatched record %s", async (field) => {
    const { environment, fetcher, r2 } = dynamicEnv();
    const original = await deployWorkerModulesDirect(environment, request, { assertDeployAllowed });
    const artifactCacheKey = original.sideEffects.artifactCacheKey!;
    const record = JSON.parse(new TextDecoder().decode(r2.get(artifactCacheKey)!));
    if (field === "scriptName") record.scriptName = "different";
    else record.identity[field] = "different";
    r2.set(artifactCacheKey, new TextEncoder().encode(JSON.stringify(record)));
    vi.mocked(environment.R2_BUCKET.put).mockClear();
    await expect(rollbackWorkerDeployFromArtifactCache(environment, {
      artifactCacheKey, hostname: request.hostname, expected,
    }, { assertDeployAllowed, fetcher: fetcher as typeof fetch })).rejects.toThrow("different");
    expect(environment.R2_BUCKET.put).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("streams Dynamic Worker assets in a single read pass and skips unchanged R2 uploads on redeploy", async () => {
    const kv = new Map<string, string>();
    const r2Puts: string[] = [];
    const r2 = new Map<string, { body: string | Uint8Array; options?: unknown }>();
    const dynamicEnv = {
      ...env,
      APP_KV: {
        get: vi.fn(async (key: string) => kv.get(key) ?? null),
        put: vi.fn(async (key: string, value: string) => {
          kv.set(key, value);
        }),
      },
      R2_BUCKET: {
        get: vi.fn(async () => null),
        put: vi.fn(async (key: string, body: string | Uint8Array, options?: unknown) => {
          r2Puts.push(key);
          r2.set(key, { body, options });
        }),
      },
    };

    const firstTracker = assetTracker();
    const firstAssets = Array.from({ length: 12 }, (_, index) =>
      firstTracker.asset(`assets/file-${index}.txt`, `payload-${index}`, "text/plain"),
    );

    const firstResult = await deployWorkerModulesDirect(dynamicEnv as never, {
      scriptName: "fast-app",
      hostname: "camelai.dev",
      identity,
      metadata: { main_module: "index.js", assets: { directory: "../client", binding: "ASSETS" } },
      modules: [{ name: "index.js", contentType: "application/javascript+module", content: "export default {};" }],
      assets: firstAssets,
    }, { assertDeployAllowed });

    expect(firstResult.success).toBe(true);
    // Single streaming pass: each asset read once (not twice), bounded concurrency.
    expect(firstTracker.totalReads).toBe(12);
    expect(firstTracker.maxInFlight).toBeLessThanOrEqual(8);
    const firstAssetPuts = r2Puts.filter((key) => key.startsWith("selfhost-assets/"));
    expect(firstAssetPuts).toHaveLength(12);

    // Redeploy with 11 unchanged assets and 1 changed asset: only 1 asset R2 put!
    r2Puts.length = 0;
    const secondTracker = assetTracker();
    const secondAssets = Array.from({ length: 12 }, (_, index) =>
      secondTracker.asset(
        `assets/file-${index}.txt`,
        index === 0 ? "payload-0-updated" : `payload-${index}`,
        "text/plain",
      ),
    );
    const secondResult = await deployWorkerModulesDirect(dynamicEnv as never, {
      scriptName: "fast-app",
      hostname: "camelai.dev",
      identity,
      metadata: { main_module: "index.js", assets: { directory: "../client", binding: "ASSETS" } },
      modules: [{ name: "index.js", contentType: "application/javascript+module", content: "export default {};" }],
      assets: secondAssets,
    }, { assertDeployAllowed });

    expect(secondResult.success).toBe(true);
    expect(secondTracker.totalReads).toBe(12);
    const secondAssetPuts = r2Puts.filter((key) => key.startsWith("selfhost-assets/"));
    expect(secondAssetPuts).toHaveLength(1);
    const manifest = JSON.parse(kv.get(selfhostAssetsKey("fast-app--acme"))!).manifest;
    expect(Object.keys(manifest)).toHaveLength(12);
  });
});
