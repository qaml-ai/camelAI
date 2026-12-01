import { describe, expect, it, vi } from "vitest";

import { claimLiveWrapper } from "../../dispatcher/src/dynamic/live-ownership";
import {
  deployWorkerModulesDirect,
  type DirectDispatchDeployEnv,
  type DirectDispatchDeployRequest,
} from "../src/direct-dispatch-deploy";
import { dynamicCutoverPointerKey } from "../src/dynamic-worker-registry";
import { liveMigrationBucket } from "./helpers/live-migration-bucket";

const app = "tracker--acme";
const gateKey = `dynamic-live-gate/${app}.json`;
const source = { className: "Store", objectId: "primary" };

function request(): DirectDispatchDeployRequest {
  return {
    scriptName: "tracker",
    hostname: "apps.example.test",
    identity: { orgId: "org-1", orgSlug: "acme", workspaceId: "workspace-1" },
    metadata: { main_module: "index.js", compatibility_date: "2026-07-13" },
    modules: [{
      name: "index.js",
      contentType: "application/javascript+module",
      content: "export default { fetch: () => new Response('ok') };",
    }],
  };
}

function fixture(mode: "dynamic" | "wfp" = "dynamic") {
  const values = new Map<string, string>();
  const get = vi.fn(async (key: string) => {
    const value = values.get(key);
    return value === undefined ? null : { text: async () => value };
  });
  const bucket = liveMigrationBucket({
    get,
    put: vi.fn(async (key: string, value: string | Uint8Array) => {
      values.set(key, typeof value === "string" ? value : new TextDecoder().decode(value));
    }),
  });
  const putKv = vi.fn(async () => undefined);
  const env: DirectDispatchDeployEnv = {
    CF_API_TOKEN: "test-token",
    CF_ACCOUNT_ID: "test-account",
    CF_DISPATCH_NAMESPACE: "test-namespace",
    CF_WORKER_NAME: "test-worker",
    DYNAMIC_WORKERS_NEW_APPS_ENABLED: "true",
    APP_KV: {
      get: vi.fn(async (key: string) => key === `script:${app}` ? JSON.stringify({ runtime_mode: mode }) : null),
      put: putKv,
    } as unknown as KVNamespace,
    R2_BUCKET: bucket,
  };
  const fetcher = vi.fn(async () => Response.json({ success: true, result: { id: "version-1" } }));
  return { env, bucket, values, get, putKv, fetcher };
}

async function gate(bucket: R2Bucket) {
  const object = await bucket.get(gateKey);
  return object ? object.json<{ mutation?: unknown }>() : null;
}

describe("direct deploy live-migration exclusion", () => {
  it("does not acquire a durable gate when Dynamic configuration validation fails", async () => {
    const { env, bucket, fetcher } = fixture();
    delete env.APP_KV;
    await expect(deployWorkerModulesDirect(env, request(), { fetcher })).rejects.toThrow("APP_KV is required");
    expect(await gate(bucket)).toBeNull();
    await expect(claimLiveWrapper(bucket, app, source, "generation-1")).resolves.toBeUndefined();
  });

  it("does not acquire a durable gate when an asset cannot be read", async () => {
    const { env, bucket, fetcher } = fixture();
    const input = request();
    input.metadata.assets = {};
    input.assets = [{ path: "index.html", size: 1, read: async () => { throw new Error("asset read failed"); } }];
    await expect(deployWorkerModulesDirect(env, input, { fetcher })).rejects.toThrow("asset read failed");
    expect(await gate(bucket)).toBeNull();
    await expect(claimLiveWrapper(bucket, app, source, "generation-1")).resolves.toBeUndefined();
  });

  it("releases the gate if the final pointer read fails before publication", async () => {
    const { env, bucket, values, fetcher } = fixture();
    values.set(dynamicCutoverPointerKey(app), "malformed-json");
    await expect(deployWorkerModulesDirect(env, request(), { fetcher })).rejects.toThrow();
    expect(await gate(bucket)).not.toHaveProperty("mutation");
    await expect(claimLiveWrapper(bucket, app, source, "generation-1")).resolves.toBeUndefined();
  });

  it("keeps exclusion through publication and releases after success", async () => {
    const { env, bucket, fetcher } = fixture();
    await deployWorkerModulesDirect(env, request(), {
      fetcher,
      onDeploySideEffects: async () => {
        expect(await gate(bucket)).toHaveProperty("mutation");
        await expect(claimLiveWrapper(bucket, app, source, "generation-1")).rejects.toThrow("mutation is in progress");
      },
    });
    expect(await gate(bucket)).not.toHaveProperty("mutation");
    await expect(claimLiveWrapper(bucket, app, source, "generation-1")).resolves.toBeUndefined();
  });

  it("retains the gate after an ambiguous mutable publication failure", async () => {
    const { env, bucket, fetcher } = fixture();
    await expect(deployWorkerModulesDirect(env, request(), {
      fetcher,
      onDeploySideEffects: async () => { throw new Error("publication failed"); },
    })).rejects.toThrow("publication failed");
    expect(await gate(bucket)).toHaveProperty("mutation");
    await expect(claimLiveWrapper(bucket, app, source, "generation-1")).rejects.toThrow("mutation is in progress");
  });

  it("allows enrollment during immutable preparation, then blocks mutable publication", async () => {
    const { env, bucket, putKv, fetcher } = fixture();
    let finishRead!: (bytes: Uint8Array) => void;
    let assetRead!: () => void;
    const started = new Promise<void>((resolve) => { assetRead = resolve; });
    const input = request();
    input.metadata.assets = {};
    input.assets = [{ path: "index.html", size: 1, read: () => {
      assetRead();
      return new Promise<Uint8Array>((resolve) => { finishRead = resolve; });
    } }];
    const onDeploySideEffects = vi.fn(async () => undefined);
    const pending = deployWorkerModulesDirect(env, input, { fetcher, onDeploySideEffects });
    await started;
    await claimLiveWrapper(bucket, app, source, "generation-1");
    finishRead(new Uint8Array([1]));
    await expect(pending).rejects.toThrow("Live migration or WfP mutation blocks this operation");
    expect(putKv).not.toHaveBeenCalled();
    expect(onDeploySideEffects).not.toHaveBeenCalled();
  });

  it("releases a rejected WfP upload so enrollment can proceed", async () => {
    const { env, bucket } = fixture("wfp");
    const fetcher = vi.fn(async () => new Response("invalid bundle", { status: 400 }));
    const result = await deployWorkerModulesDirect(env, request(), { fetcher });
    expect(result.success).toBe(false);
    expect(await gate(bucket)).not.toHaveProperty("mutation");
    await expect(claimLiveWrapper(bucket, app, source, "generation-1")).resolves.toBeUndefined();
  });

  it("retains a WfP upload gate if the network result is ambiguous", async () => {
    const { env, bucket } = fixture("wfp");
    const fetcher = vi.fn(async () => { throw new Error("connection closed"); });
    await expect(deployWorkerModulesDirect(env, request(), { fetcher })).rejects.toThrow("connection closed");
    expect(await gate(bucket)).toHaveProperty("mutation");
    await expect(claimLiveWrapper(bucket, app, source, "generation-1")).rejects.toThrow("mutation is in progress");
  });
});
