import { describe, expect, it, vi } from "vitest";

import { deployWorkerModulesDirect } from "../src/direct-dispatch-deploy";

const scriptName = "tracker";
const dispatchScriptName = "tracker--acme85";

function makeEnv(options: {
  kv?: Record<string, string>;
  kvGet?: (key: string) => Promise<string | null>;
  r2?: Record<string, string>;
  r2Get?: (key: string) => Promise<{ text(): Promise<string> } | null>;
}) {
  const kv = new Map(Object.entries(options.kv ?? {}));
  const r2 = new Map(Object.entries(options.r2 ?? {}));
  const fetcher = vi.fn();
  const env = {
    CF_API_TOKEN: "cf-token",
    CF_ACCOUNT_ID: "account-id",
    CF_DISPATCH_NAMESPACE: "dispatch-ns",
    CF_WORKER_NAME: "chiridion-app",
    APP_KV: {
      get: vi.fn(options.kvGet ?? (async (key: string) => kv.get(key) ?? null)),
      put: vi.fn(async (key: string, value: string) => { kv.set(key, value); }),
    } as unknown as KVNamespace,
    R2_BUCKET: {
      get: vi.fn(options.r2Get ?? (async (key: string) => {
        const body = r2.get(key);
        return body === undefined ? null : { text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
      })),
      put: vi.fn(async (key: string, body: string | Uint8Array) => { r2.set(key, typeof body === "string" ? body : new TextDecoder().decode(body)); }),
    } as unknown as R2Bucket,
  };
  return { env, fetcher, kv, r2 };
}

function deploy(env: ReturnType<typeof makeEnv>["env"], fetcher: ReturnType<typeof vi.fn>) {
  return deployWorkerModulesDirect(env, {
    scriptName,
    hostname: "camelai.dev",
    identity: { orgId: "org-1", orgSlug: "acme85", workspaceId: "ws-1", userId: "user-1" },
    metadata: {
      main_module: "index.js",
      compatibility_date: "2026-07-13",
      compatibility_flags: ["nodejs_compat"],
      bindings: [{ type: "durable_object_namespace", name: "STORE", class_name: "TrackerDO" }],
    },
    modules: [{
      name: "index.js",
      contentType: "application/javascript+module",
      content: "export class TrackerDO {}; export default { fetch: () => new Response('ok') };",
    }],
    assets: [],
  }, { assertDeployAllowed: async () => {}, fetcher: fetcher as unknown as typeof fetch });
}

describe("deployWorkerModulesDirect always publishes Dynamic Workers", () => {
  it.each([undefined, "wfp", "dynamic_migrating", "dynamic", "unknown"])(
    "ignores stored runtime_mode=%s for deployment routing",
    async (runtimeMode) => {
      const { env, fetcher } = makeEnv({ kv: {
        [`script:${dispatchScriptName}`]: JSON.stringify({ org_id: "org-1", runtime_mode: runtimeMode }),
      } });
      const result = await deploy(env, fetcher);
      expect(result).toMatchObject({ success: true, result: { source: "dynamic" }, sideEffects: { dynamicBundle: { runtime_mode: "dynamic" } } });
      expect(fetcher).not.toHaveBeenCalled();
      expect(env.APP_KV.get).not.toHaveBeenCalledWith(`script:${dispatchScriptName}`);
      expect(env.R2_BUCKET.put).toHaveBeenCalledWith(
        expect.stringMatching(/^dynamic-bundles\//), expect.any(String), expect.any(Object),
      );
    },
  );

  it("does not require a legacy registry record or runtime-selection flag", async () => {
    const { env, fetcher } = makeEnv({ kvGet: async () => { throw new Error("legacy registry unavailable"); } });
    expect((await deploy(env, fetcher)).success).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("ignores an old R2 cutover pointer", async () => {
    const { env, fetcher } = makeEnv({ r2Get: async () => { throw new Error("legacy pointer unavailable"); } });
    expect((await deploy(env, fetcher)).sideEffects.dynamicBundle?.runtime_mode).toBe("dynamic");
    expect(env.R2_BUCKET.get).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
