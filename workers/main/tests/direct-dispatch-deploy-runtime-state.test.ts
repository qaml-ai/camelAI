import { liveMigrationBucket } from './helpers/live-migration-bucket';
import { describe, expect, it, vi } from "vitest";

import { deployWorkerModulesDirect } from "../src/direct-dispatch-deploy";
import { dynamicBundleObjectKey, dynamicCutoverPointerKey } from "../src/dynamic-worker-registry";

const scriptName = "tracker";
const dispatchScriptName = "tracker--acme85";
const pointerKey = dynamicCutoverPointerKey(dispatchScriptName);

function makeEnv(options: {
  kv?: Record<string, string>;
  kvGet?: (key: string) => Promise<string | null>;
  r2?: Record<string, string>;
  r2Get?: (key: string) => Promise<{ text(): Promise<string> } | null>;
  newAppsDynamic?: boolean;
}) {
  const kv = new Map(Object.entries(options.kv ?? {}));
  const r2 = new Map(Object.entries(options.r2 ?? {}));
  const fetcher = vi.fn();
  const env = {
    CF_API_TOKEN: "cf-token",
    CF_ACCOUNT_ID: "account-id",
    CF_DISPATCH_NAMESPACE: "dispatch-ns",
    CF_WORKER_NAME: "chiridion-app",
    ...(options.newAppsDynamic ? { DYNAMIC_WORKERS_NEW_APPS_ENABLED: "true" } : {}),
    APP_KV: {
      get: vi.fn(options.kvGet ?? (async (key: string) => kv.get(key) ?? null)),
      put: vi.fn(async (key: string, value: string) => { kv.set(key, value); }),
    } as unknown as KVNamespace,
    R2_BUCKET: liveMigrationBucket({
      get: vi.fn(options.r2Get ?? (async (key: string) => {
        const body = r2.get(key);
        return body === undefined ? null : { text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
      })),
      put: vi.fn(async (key: string, body: string | Uint8Array) => { r2.set(key, typeof body === "string" ? body : new TextDecoder().decode(body)); }),
    }) as unknown as R2Bucket,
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
  }, { fetcher: fetcher as unknown as typeof fetch });
}

const wfpRecord = JSON.stringify({ org_id: "org-1", org_slug: "acme85", is_public: true, runtime_mode: "wfp" });
const migratingRecord = JSON.stringify({
  org_id: "org-1", org_slug: "acme85", is_public: true, runtime_mode: "dynamic_migrating",
  bundle_r2_key: dynamicBundleObjectKey(dispatchScriptName, "0123456789abcdef"),
});

describe("deployWorkerModulesDirect runtime-state resolution", () => {
  it("fails the deploy when the runtime registry cannot be read instead of guessing the runtime", async () => {
    const { env, fetcher } = makeEnv({
      kvGet: async () => { throw new Error("KV unavailable"); },
      newAppsDynamic: true,
    });

    await expect(deploy(env, fetcher)).rejects.toThrow(
      `Deploy blocked: could not read the app runtime registry for ${dispatchScriptName}: KV unavailable`,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
    expect(env.APP_KV.put).not.toHaveBeenCalled();
  });

  it("fails the deploy on an unreadable registry record", async () => {
    const { env, fetcher } = makeEnv({ kv: { [`script:${dispatchScriptName}`]: "{not json" } });
    await expect(deploy(env, fetcher)).rejects.toThrow(/Deploy blocked: app runtime registry record .* is unreadable/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps a dynamic_migrating app in dynamic_migrating mode", async () => {
    const { env, fetcher } = makeEnv({ kv: { [`script:${dispatchScriptName}`]: migratingRecord } });

    const result = await deploy(env, fetcher);

    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({ source: "dynamic" });
    expect(result.sideEffects.dynamicBundle).toMatchObject({ runtime_mode: "dynamic_migrating" });
    expect(fetcher).not.toHaveBeenCalled();
    // KV already answered: the cutover pointer is not consulted.
    expect(env.R2_BUCKET.get).not.toHaveBeenCalledWith(pointerKey);
  });

  it("treats an existing cutover pointer as dynamic while KV still says wfp", async () => {
    const { env, fetcher } = makeEnv({
      kv: { [`script:${dispatchScriptName}`]: wfpRecord },
      r2: { [pointerKey]: migratingRecord },
    });

    const result = await deploy(env, fetcher);

    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({ source: "dynamic" });
    expect(result.sideEffects.dynamicBundle).toMatchObject({ runtime_mode: "dynamic_migrating" });
    // The WfP upload would have overwritten the export shim that still serves the migration.
    expect(fetcher).not.toHaveBeenCalled();
    expect(env.R2_BUCKET.get).toHaveBeenCalledWith(pointerKey);
  });

  it("fails the deploy when the cutover pointer cannot be read", async () => {
    const { env, fetcher } = makeEnv({
      kv: { [`script:${dispatchScriptName}`]: wfpRecord },
      r2Get: async () => { throw new Error("R2 unavailable"); },
    });
    await expect(deploy(env, fetcher)).rejects.toThrow(
      `Deploy blocked: could not read the Dynamic Workers cutover pointer for ${dispatchScriptName}: R2 unavailable`,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("still takes the WfP path for a wfp app with no pointer", async () => {
    const { env, fetcher } = makeEnv({ kv: { [`script:${dispatchScriptName}`]: wfpRecord } });
    fetcher.mockResolvedValue(Response.json({ success: true, result: { id: "version-1" } }));

    const result = await deploy(env, fetcher);

    expect(result.success).toBe(true);
    expect(result.result).not.toMatchObject({ source: "dynamic" });
    expect(fetcher).toHaveBeenCalled();
    expect(env.R2_BUCKET.get).toHaveBeenCalledWith(pointerKey);
  });
});
