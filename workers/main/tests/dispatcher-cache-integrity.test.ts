import { createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryCache } from "../../../tests/helpers/memory-cache";
import { clearBundleStoreCachesForTest, loadDynamicBundleRecord } from "../../dispatcher/src/dynamic/bundle-store";
import { dispatchDynamicWorkerEdge } from "../../dispatcher/src/dynamic/edge-dispatch";
import { dynamicBundleObjectKey, type DynamicWorkerBundleRecord } from "../src/dynamic-worker-registry";
import { MIN_PLATFORM_CACHE_SECRET_LENGTH, PLATFORM_CACHE_SIGNATURE_HEADER, PlatformEdgeCache } from "../src/platform-edge-cache";
import { SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET } from "../src/selfhost-placeholder-secrets.mjs";

const secret = "test-platform-cache-secret";
const app = "demo--acme";
const sha = "version-1";
const bundleKey = dynamicBundleObjectKey(app, sha);
const legacyBundleUrl = `https://chiridion-bundle-cache.internal/${encodeURIComponent(bundleKey)}`;
const record: DynamicWorkerBundleRecord = {
  schemaVersion: 2,
  appId: app,
  dispatchScriptName: app,
  scriptName: "demo",
  orgId: "org-1",
  orgSlug: "acme",
  workspaceId: "workspace-1",
  bundleSha: sha,
  createdAt: "",
  compatibilityDate: "2026-03-24",
  compatibilityFlags: [],
  mainModule: "index.js",
  modules: { "index.js": { name: "index.js", type: "js", content: "// from R2" } },
  bindings: [],
  doBindings: {},
  doClasses: [],
  hasAssets: true,
  hasCodemodeLoader: false,
};
const originText = JSON.stringify(record);
const otherText = JSON.stringify({
  ...record,
  modules: { "index.js": { name: "index.js", type: "js", content: "// different module" } },
});

let cache: ReturnType<typeof createMemoryCache>;
beforeEach(() => {
  clearBundleStoreCachesForTest();
  cache = createMemoryCache();
  vi.stubGlobal("caches", { default: cache });
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearBundleStoreCachesForTest();
});

async function openEdge(cacheSecret = secret) {
  const edge = await PlatformEdgeCache.open(cacheSecret);
  if (!edge) throw new Error("Expected the test cache to be available");
  return edge;
}

describe("PlatformEdgeCache", () => {
  it("derives opaque URLs from the secret, namespace and full logical key", async () => {
    const edge = await openEdge();
    const url = await edge.url("bundle", bundleKey);
    expect(url).toMatch(/^https:\/\/chiridion-bundle-cache\.internal\/v2\/[A-Za-z0-9_-]{43}$/);
    expect(url).not.toContain(app);
    expect(await (await openEdge(`  ${secret}  `)).url("bundle", bundleKey)).toBe(url);
    expect(await (await openEdge("another-platform-cache-secret")).url("bundle", bundleKey)).not.toBe(url);
    expect(await edge.url("bundle", bundleKey + "2")).not.toBe(url);
    const assetUrl = new URL(await edge.url("asset", bundleKey));
    expect(assetUrl.host).toBe("chiridion-asset-cache.internal");
    expect(assetUrl.pathname).not.toBe(new URL(url).pathname);
  });

  it("disables caching without a secret or a configured cache", async () => {
    expect(await PlatformEdgeCache.open(undefined)).toBeNull();
    expect(await PlatformEdgeCache.open("   ")).toBeNull();
    expect(await PlatformEdgeCache.open(secret, null)).toBeNull();
    // The checked-in self-host default and short values are public or guessable: no cache.
    expect(await PlatformEdgeCache.open(SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET)).toBeNull();
    expect(await PlatformEdgeCache.open(` ${SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET} `)).toBeNull();
    expect(await PlatformEdgeCache.open("x".repeat(MIN_PLATFORM_CACHE_SECRET_LENGTH - 1))).toBeNull();
    expect(await PlatformEdgeCache.open("x".repeat(MIN_PLATFORM_CACHE_SECRET_LENGTH))).not.toBeNull();
    vi.stubGlobal("caches", { get default() { throw new Error("No Cache was configured"); } });
    expect(await PlatformEdgeCache.open(secret)).toBeNull();
  });

  it("round-trips signed UTF-8 and treats Cache API failures as misses", async () => {
    const edge = await openEdge();
    const url = await edge.url("bundle", bundleKey);
    cache.put.mockRejectedValueOnce(new Error("cache write failed"));
    await edge.putSigned(url, "café", {});
    expect(await edge.matchSigned(url)).toEqual({ status: "miss" });
    await edge.putSigned(url, "café", {});
    cache.match.mockRejectedValueOnce(new Error("cache read failed"));
    expect(await edge.matchSigned(url)).toEqual({ status: "miss" });
    expect(await edge.matchSigned(url)).toEqual({ status: "hit", text: "café" });
  });
});

function bundleOrigin() {
  const get = vi.fn(async () => ({ text: async () => originText }));
  const writeDataPoint = vi.fn();
  const env = {
    R2_BUCKET: { get } as unknown as R2Bucket,
    OBSERVABILITY_EVENTS: { writeDataPoint },
    TOKEN_SIGNING_SECRET: secret,
  };
  return { env, get, writeDataPoint };
}

describe("dispatcher bundle cache integrity", () => {
  it("reads R2 once, then serves a signed entry after the LRU is cleared", async () => {
    const { env, get } = bundleOrigin();
    const edge = await openEdge();
    const url = await edge.url("bundle", bundleKey);
    expect(await loadDynamicBundleRecord(env, bundleKey)).toEqual(record);
    expect(get).toHaveBeenCalledExactlyOnceWith(bundleKey);
    expect(cache.put).toHaveBeenCalledExactlyOnceWith(url, expect.any(Response));
    expect([...cache.entries.keys()]).toEqual([url]);
    expect(await edge.matchSigned(url)).toEqual({ status: "hit", text: originText });

    clearBundleStoreCachesForTest();
    get.mockClear();
    cache.match.mockClear();
    expect(await loadDynamicBundleRecord(env, bundleKey)).toEqual(record);
    expect(cache.match).toHaveBeenCalledExactlyOnceWith(url);
    expect(get).not.toHaveBeenCalled();
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it("ignores the legacy URL", async () => {
    const { env, get } = bundleOrigin();
    await cache.put(legacyBundleUrl, new Response(otherText));
    expect(await loadDynamicBundleRecord(env, bundleKey)).toEqual(record);
    expect(cache.match).not.toHaveBeenCalledWith(legacyBundleUrl);
    expect(get).toHaveBeenCalledExactlyOnceWith(bundleKey);
  });

  it.each([
    ["unsigned", "unsigned"],
    ["malformed", "malformed_signature"],
    ["changed body", "bad_signature"],
    ["other bundle", "bad_signature"],
    ["other secret", "bad_signature"],
  ] as const)("rejects a %s entry and repairs both cache layers", async (fixture, reason) => {
    const { env, get, writeDataPoint } = bundleOrigin();
    const edge = await openEdge();
    const url = await edge.url("bundle", bundleKey);
    switch (fixture) {
      case "unsigned":
        await cache.put(url, new Response(otherText));
        break;
      case "malformed":
        await cache.put(url, new Response(otherText, { headers: { [PLATFORM_CACHE_SIGNATURE_HEADER]: "invalid" } }));
        break;
      case "changed body":
        await edge.putSigned(url, originText, {});
        await cache.put(url, new Response(otherText, { headers: cache.entries.get(url)!.headers }));
        break;
      case "other bundle": {
        const otherUrl = await edge.url("bundle", dynamicBundleObjectKey("another-app", sha));
        await edge.putSigned(otherUrl, otherText, {});
        await cache.put(url, (await cache.match(otherUrl))!);
        break;
      }
      case "other secret":
        await (await openEdge("other-platform-cache-secret-x")).putSigned(url, otherText, {});
        break;
    }

    expect(await edge.matchSigned(url)).toEqual({ status: "rejected", reason });
    expect(await loadDynamicBundleRecord(env, bundleKey)).toEqual(record);
    expect(get).toHaveBeenCalledExactlyOnceWith(bundleKey);
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    expect(writeDataPoint.mock.calls[0][0].blobs.slice(0, 8)).toEqual([
      "platform_cache_entry_rejected", "error", "dispatcher_bundle_store", "bundle", reason, "", "", bundleKey,
    ]);
    expect(await edge.matchSigned(url)).toEqual({ status: "hit", text: originText });

    cache.match.mockClear();
    get.mockClear();
    expect(await loadDynamicBundleRecord(env, bundleKey)).toEqual(record);
    expect(cache.match).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ["no secret", undefined],
    ["the self-host placeholder secret", SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET],
  ])("reads R2 on a cold load with %s and never touches the Cache API", async (_label, tokenSigningSecret) => {
    const { env, get } = bundleOrigin();
    expect(await loadDynamicBundleRecord({ ...env, TOKEN_SIGNING_SECRET: tokenSigningSecret }, bundleKey)).toEqual(record);
    expect(get).toHaveBeenCalledExactlyOnceWith(bundleKey);
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });
});

const assetPath = "/assets/app.js";

function assetDispatcher(cacheSecret?: string) {
  const assetFetch = vi.fn(async (request: Request) => new Response(new URL(request.url).hostname, {
    status: 203,
    headers: { "Content-Type": "application/javascript", ETag: '"asset-version"' },
  }));
  const serve = (dispatchScriptName: string, method = "GET") => dispatchDynamicWorkerEdge({
    request: new Request(`https://${dispatchScriptName}.example${assetPath}`, { method }),
    env: { TOKEN_SIGNING_SECRET: cacheSecret },
    ctx: createExecutionContext(),
    exports: { AssetsVirtualBinding: () => ({ fetch: assetFetch }) },
    dispatchScriptName,
    accessInfo: { is_public: false, org_id: "org-1", bundle_sha: sha },
  });
  return { serve, assetFetch };
}

describe("dispatcher asset cache isolation", () => {
  it("ignores the legacy URL and serves subsequent GET and HEAD requests from the keyed URL", async () => {
    const { serve, assetFetch } = assetDispatcher(secret);
    const legacyUrl = `https://chiridion-asset-cache.internal/${app}/${sha}${assetPath}`;
    const url = await (await openEdge()).url("asset", `${app}/legacy/${sha}${assetPath}`);
    await cache.put(legacyUrl, new Response("legacy asset"));
    cache.put.mockClear();

    const first = await serve(app);
    expect(await first.text()).toBe(app + ".example");
    expect(assetFetch).toHaveBeenCalledTimes(1);
    expect(cache.put).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url }), expect.any(Response));
    const cached = await serve(app);
    expect(await cached.text()).toBe(app + ".example");
    const head = await serve(app, "HEAD");
    expect(head.body).toBeNull();
    for (const response of [cached, head]) {
      expect(response.status).toBe(first.status);
      expect([...response.headers]).toEqual([...first.headers]);
    }
    expect(cache.match.mock.calls.map(([key]) => [(key as Request).url, (key as Request).method]))
      .toEqual([[url, "GET"], [url, "GET"], [url, "GET"]]);
    expect(assetFetch).toHaveBeenCalledTimes(1);
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it("keeps two apps with the same bundle SHA and path separate", async () => {
    const { serve, assetFetch } = assetDispatcher(secret);
    const other = "demo--other";
    expect(await (await serve(other)).text()).toBe(other + ".example");
    expect(await (await serve(app)).text()).toBe(app + ".example");
    expect(assetFetch).toHaveBeenCalledTimes(2);
    expect(cache.entries.size).toBe(2);
  });

  it("goes directly to the binding without a secret", async () => {
    const { serve, assetFetch } = assetDispatcher();
    for (let i = 0; i < 2; i++) expect(await (await serve(app)).text()).toBe(app + ".example");
    expect(assetFetch).toHaveBeenCalledTimes(2);
    expect(cache.match).not.toHaveBeenCalled();
    expect(cache.put).not.toHaveBeenCalled();
  });
});
