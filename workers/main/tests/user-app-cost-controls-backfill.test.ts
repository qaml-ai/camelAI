import { env as testEnv } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { backfillUserAppCostControls } from "../src/user-app-cost-controls-backfill";
import { ensureUsageGuardSchema } from "../src/usage-guard-state";

const db = (testEnv as unknown as { APP_DB: D1Database }).APP_DB;
const dispatchScriptName = "backfill-app--acme";
const appId = "org-1:backfill-app";
const assertDeployAllowed = async () => {};
const artifactCacheKey = "deploy-artifacts/org-1/workspace-1/project-1/backfill-app--acme/v1.json";
const doBinding = { type: "durable_object_namespace", name: "ROOM", class_name: "Room" };

function artifactBucket() {
  const record = JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    scriptName: "backfill-app",
    dispatchScriptName,
    identity: { orgId: "org-1", orgSlug: "acme", workspaceId: "workspace-1" },
    metadata: { main_module: "index.js", bindings: [doBinding] },
    modules: [{ name: "index.js", contentType: "application/javascript+module", contentBase64: "ZXhwb3J0IGRlZmF1bHQge307" }],
    assetsRecord: null,
  });
  return {
    get: vi.fn(async (key: string) => key === artifactCacheKey ? { text: async () => record } : null),
    put: vi.fn(async () => undefined),
  };
}

function cloudflareApi(live: {
  settings: Record<string, unknown> | null;
  entrypoint?: string;
}) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/settings")) {
      return live.settings
        ? Response.json({ success: true, result: live.settings })
        : Response.json({ success: false, result: null }, { status: 404 });
    }
    if (url.endsWith("/content")) {
      return new Response("--multipart--", { headers: { "cf-entrypoint": live.entrypoint ?? "index.js" } });
    }
    if (init?.method === "PUT") return Response.json({ success: true, result: { id: "version-2" } });
    return Response.json({ success: true, result: { id: "version-2" } });
  });
}

function backfillEnv() {
  return {
    CF_API_TOKEN: "cf-token",
    CF_ACCOUNT_ID: "account-id",
    CF_DISPATCH_NAMESPACE: "dispatch-ns",
    WORKER_BASE_URL: "https://camelai.dev",
    APP_DB: db,
    APP_KV: { get: vi.fn(async () => null), put: vi.fn(async () => undefined) } as unknown as KVNamespace,
    R2_BUCKET: artifactBucket() as unknown as R2Bucket,
  };
}

function storedBundle(env: ReturnType<typeof backfillEnv>) {
  const write = vi.mocked(env.R2_BUCKET.put).mock.calls.find(([key]) => String(key).startsWith("dynamic-bundles/"));
  expect(write).toBeDefined();
  return JSON.parse(String(write![1]));
}

async function seedGuardState(status = "active", artifact: string | null = artifactCacheKey) {
  await db.prepare(`
    INSERT INTO app_usage_guard_state (
      app_id, dispatch_script_name, org_id, workspace_id, script_name, status,
      eligible_script_version, eligible_at, artifact_cache_key, updated_at
    ) VALUES (?, ?, 'org-1', 'workspace-1', 'backfill-app', ?, 'version-1', 1, ?, 1)
  `).bind(appId, dispatchScriptName, status, artifact).run();
}

describe.sequential("backfillUserAppCostControls", () => {
  beforeEach(async () => {
    await ensureUsageGuardSchema(db);
  });

  afterEach(async () => {
    await db.prepare("DELETE FROM app_usage_guard_state WHERE app_id = ?").bind(appId).run();
    await db.prepare("DELETE FROM app_usage_guard_leases WHERE name = ?").bind(`app-operation:${appId}`).run();
  });

  it("replays the latest artifact with cost controls and reports the new version", async () => {
    await seedGuardState();
    const fetcher = cloudflareApi({ settings: { bindings: [doBinding] } });
    const onDeploySideEffects = vi.fn(async () => undefined);

    const environment = backfillEnv();
    const checkOwner = vi.fn(assertDeployAllowed);
    const result = await backfillUserAppCostControls(environment, dispatchScriptName, {
      assertDeployAllowed: checkOwner,
      fetcher: fetcher as unknown as typeof fetch,
      onDeploySideEffects,
    });

    expect(result).toEqual({ status: "applied", dispatchScriptName, artifactCacheKey, scriptVersion: expect.any(String) });
    expect(checkOwner).toHaveBeenCalledExactlyOnceWith({ orgId: "org-1", scriptName: "backfill-app", workspaceId: "workspace-1" });
    expect(fetcher.mock.calls.some((call) => call[1]?.method === "PUT")).toBe(false);
    expect(storedBundle(environment)).toMatchObject({ mainModule: "index.js", cpuMs: 15_000 });
    expect(onDeploySideEffects).toHaveBeenCalledWith(expect.objectContaining({
      dispatchScriptName,
      orgId: "org-1",
      scriptVersion: result.scriptVersion,
      artifactCacheKey,
    }));
    // No operation lease is left behind after replay.
    expect(await db.prepare("SELECT 1 FROM app_usage_guard_leases WHERE name = ?").bind(`app-operation:${appId}`).first()).toBeNull();
  });

  it("refuses a dispatch name that does not match the guard state's script name", async () => {
    await seedGuardState();
    await db.prepare("UPDATE app_usage_guard_state SET script_name = 'other' WHERE app_id = ?").bind(appId).run();
    const environment = backfillEnv();
    const fetcher = cloudflareApi({ settings: { bindings: [doBinding] } });
    await expect(backfillUserAppCostControls(environment, dispatchScriptName, {
      assertDeployAllowed, fetcher: fetcher as unknown as typeof fetch,
    })).rejects.toThrow("does not match guard state");
    expect(environment.R2_BUCKET.get).not.toHaveBeenCalled();
  });

  it.each([
    ["already-applied", { settings: { limits: { cpu_ms: 15_000 }, bindings: [doBinding] }, entrypoint: "__camelai_entry.js" }],
    ["quarantined", { settings: { bindings: [doBinding, { type: "plain_text", name: "CAMELAI_USAGE_GUARD_QUARANTINE", text: "v1" }] } }],
    ["not-live", { settings: null }],
  ] as const)("skips %s apps without uploading", async (reason, live) => {
    await seedGuardState();
    const fetcher = cloudflareApi(live);
    const result = await backfillUserAppCostControls(backfillEnv(), dispatchScriptName, { assertDeployAllowed, fetcher: fetcher as unknown as typeof fetch });
    expect(result).toEqual({ status: "skipped", dispatchScriptName, reason });
    expect(fetcher.mock.calls.some((call) => call[1]?.method === "PUT")).toBe(false);
  });

  it("re-applies apps still at the old 1000 ms limit and honors per-app overrides", async () => {
    await seedGuardState();
    const guarded = (cpuMs?: number) => cloudflareApi({
      settings: { ...(cpuMs === undefined ? {} : { limits: { cpu_ms: cpuMs } }), bindings: [doBinding] },
      entrypoint: "__camelai_entry.js",
    });
    let environment = backfillEnv();
    const run = (fetcher: ReturnType<typeof cloudflareApi>, overrides?: string) => {
      environment = backfillEnv();
      return backfillUserAppCostControls(
        { ...environment, ...(overrides === undefined ? {} : { USER_APP_CPU_MS_OVERRIDES: overrides }) },
        dispatchScriptName,
        { assertDeployAllowed, fetcher: fetcher as unknown as typeof fetch, onDeploySideEffects: async () => undefined },
      );
    };
    const uploadedLimits = async (fetcher: ReturnType<typeof cloudflareApi>) => {
      expect(fetcher.mock.calls.some((call) => call[1]?.method === "PUT")).toBe(false);
      const bundle = storedBundle(environment);
      return bundle.cpuMs === undefined ? undefined : { cpu_ms: bundle.cpuMs };
    };

    const old = guarded(1000);
    expect(await run(old)).toMatchObject({ status: "applied" });
    expect(await uploadedLimits(old)).toEqual({ cpu_ms: 15_000 });

    expect(await run(guarded(30_000), `${dispatchScriptName}=30000`)).toMatchObject({ status: "skipped", reason: "already-applied" });
    expect(await run(guarded(), `${dispatchScriptName}=0`)).toMatchObject({ status: "skipped", reason: "already-applied" });

    const unlimited = guarded(15_000);
    expect(await run(unlimited, `${dispatchScriptName}=0`)).toMatchObject({ status: "applied" });
    expect(await uploadedLimits(unlimited)).toBeUndefined();
  });

  it("skips suspended apps, apps without an artifact record, and apps with a held lease", async () => {
    const fetcher = cloudflareApi({ settings: { bindings: [doBinding] } });
    const run = () => backfillUserAppCostControls(backfillEnv(), dispatchScriptName, { assertDeployAllowed, fetcher: fetcher as unknown as typeof fetch });

    expect(await run()).toMatchObject({ status: "skipped", reason: "no-artifact-record" });

    await seedGuardState("suspended");
    expect(await run()).toMatchObject({ status: "skipped", reason: "suspended" });

    await db.prepare("UPDATE app_usage_guard_state SET status = 'active' WHERE app_id = ?").bind(appId).run();
    await db.prepare("INSERT INTO app_usage_guard_leases (name, holder, expires_at) VALUES (?, 'deploy', ?)")
      .bind(`app-operation:${appId}`, Date.now() + 60_000).run();
    expect(await run()).toMatchObject({ status: "skipped", reason: "lease-held" });

    expect(fetcher.mock.calls.some((call) => call[1]?.method === "PUT")).toBe(false);
  });

  it("fails loudly when the bundle cannot be stored", async () => {
    await seedGuardState();
    const fetcher = cloudflareApi({ settings: { bindings: [doBinding] } });
    const environment = backfillEnv();
    vi.mocked(environment.R2_BUCKET.put).mockRejectedValue(new Error("bad bundle"));
    await expect(backfillUserAppCostControls(environment, dispatchScriptName, { assertDeployAllowed, fetcher: fetcher as unknown as typeof fetch }))
      .rejects.toThrow("bad bundle");
  });
});
