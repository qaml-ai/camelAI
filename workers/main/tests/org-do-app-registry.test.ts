import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { DynamicWorkerRegistryFields } from "../src/dynamic-worker-registry";
import type { OrgDO } from "../src/identity/org-do";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const scriptName = "visibility-app";
const deployBundle = {
  runtime_mode: "dynamic",
  bundle_r2_key: "dynamic-bundles/new.json",
  bundle_sha: "new",
  do_classes: ["Counter"],
  has_assets: true,
} satisfies DynamicWorkerRegistryFields;

async function registerApp() {
  const { userId } = await createUser(
    testEnv,
    `app-registry-${crypto.randomUUID()}@example.test`,
    "password123",
    "App Owner",
  );
  const { org, defaultWorkspaceId } = await createOrg(testEnv, "App Registry Org", userId);
  const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
  await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
  return { orgStub, userId, org, defaultWorkspaceId, key: `script:${scriptName}--${org.slug}` };
}

function overrideRegistry(
  instance: OrgDO,
  binding: (kv: KVNamespace) => {
    get(key: string, options?: string | { type?: string }): Promise<unknown>;
    put(key: string, value: string): Promise<void>;
  },
): () => void {
  const target = instance as unknown as { env: TestEnv };
  const original = target.env;
  target.env = { ...original, APP_KV: binding(original.APP_KV) as unknown as KVNamespace };
  return () => { target.env = original; };
}

describe("OrgDO app registry writes", () => {
  it("keeps the registration instance on redeploy and replaces it on name reuse", async () => {
    const { orgStub, userId, defaultWorkspaceId, key } = await registerApp();
    const original = await orgStub.getWorkerScript(scriptName);
    expect(original?.app_instance_id).toMatch(/^[0-9a-f-]{36}$/);
    const register = () => orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    await expect(register()).resolves.toMatchObject({ app_instance_id: original!.app_instance_id });
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle });
    await expect(testEnv.APP_KV.get(key, "json")).resolves.toMatchObject({ app_instance_id: original!.app_instance_id });
    const previousRecord = await testEnv.APP_KV.get(key);
    await orgStub.deleteWorkerScript(scriptName, userId);
    const replacement = await register();
    expect(replacement.app_instance_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(replacement.app_instance_id).not.toBe(original!.app_instance_id);
    await testEnv.APP_KV.put(key, previousRecord!);
    await orgStub.setWorkerScriptPublic(scriptName, true, userId);
    expect(await testEnv.APP_KV.get(key, "json")).not.toHaveProperty("bundle_r2_key");
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle });
    await expect(testEnv.APP_KV.get(key, "json")).resolves.toMatchObject({ app_instance_id: replacement.app_instance_id });
  });

  it("returns the registered UUID through the worker_scripts fallback query", async () => {
    const { orgStub, userId, defaultWorkspaceId } = await registerApp();
    await runInDurableObject(orgStub, (_, state) => {
      state.storage.sql.exec("ALTER TABLE worker_scripts DROP COLUMN preview_error");
    });
    await evictDurableObject(orgStub);
    const script = await orgStub.registerWorkerScript("fallback-app", defaultWorkspaceId, userId);
    expect(script.app_instance_id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(orgStub.getWorkerScript("fallback-app")).resolves.toMatchObject({
      app_instance_id: script.app_instance_id, preview_status: null,
    });
  });

  it.each(["deleted", "replaced", "created"] as const)("rejects registration when the app was %s during the deploy", async change => {
    const { orgStub, userId, defaultWorkspaceId } = await registerApp();
    const original = await orgStub.getWorkerScript(scriptName);
    const expectedInstance = change === "created" ? { exists: false, instanceId: null }
      : { exists: true, instanceId: original!.app_instance_id };
    if (change !== "created") await orgStub.deleteWorkerScript(scriptName, userId);
    if (change === "replaced") await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    const before = await orgStub.getWorkerScript(scriptName);
    await runInDurableObject(orgStub, async instance => {
      await expect(instance.registerWorkerScript(scriptName, defaultWorkspaceId, userId,
        undefined, undefined, "stale", undefined, { expectedInstance })).rejects.toThrow(
        `App '${scriptName}' was deleted or replaced while this deploy was running. Deploy again.`,
      );
    });
    await expect(orgStub.getWorkerScript(scriptName)).resolves.toEqual(before);
  });

  it("rejects a stale registry publication without changing KV or registry_json", async () => {
    const { orgStub, key } = await registerApp();
    const script = await orgStub.getWorkerScript(scriptName);
    await orgStub.writeAppRegistryAfterDeploy(scriptName, {
      expectedAppInstanceId: script!.app_instance_id, dynamicBundle: deployBundle,
    });
    const before = await testEnv.APP_KV.get(key);
    expect(before).toBeTruthy();
    await runInDurableObject(orgStub, async (instance, state) => {
      await expect(instance.writeAppRegistryAfterDeploy(scriptName, {
        expectedAppInstanceId: null, dynamicBundle: { ...deployBundle, bundle_sha: "stale" },
      })).rejects.toThrow("was deleted or replaced");
      expect(state.storage.sql.exec("SELECT registry_json FROM worker_scripts WHERE script_name = ?", scriptName).one().registry_json)
        .toBe(before);
    });
    expect(await testEnv.APP_KV.get(key)).toBe(before);
  });

  it("omits the instance when writing a legacy NULL registration", async () => {
    const { orgStub, userId, defaultWorkspaceId, key } = await registerApp();
    await runInDurableObject(orgStub, (_, state) => {
      state.storage.sql.exec("ALTER TABLE worker_scripts DROP COLUMN app_instance_id");
      state.storage.kv.put("schemaVersion", 56);
    });
    await evictDurableObject(orgStub);
    const legacy = await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    expect(legacy.app_instance_id).toBeNull();
    await testEnv.APP_KV.put(key, JSON.stringify({ app_instance_id: "stale" }));
    await orgStub.setWorkerScriptPublic(scriptName, false, userId);
    const record = await testEnv.APP_KV.get(key, "json");
    expect(record).toMatchObject({ is_public: false });
    expect(record).not.toHaveProperty("app_instance_id");
  });

  it.each([true, false])("keeps SQL public during the pending KV put for is_public=%s", async (isPublic) => {
    const { orgStub, userId } = await registerApp();
    await orgStub.setWorkerScriptPublic(scriptName, !isPublic, userId);
    await runInDurableObject(orgStub, async (instance, state) => {
      const writing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const restore = overrideRegistry(instance, (kv) => ({
        get: (key) => kv.get(key),
        async put(key, value) {
          writing.resolve();
          await release.promise;
          await kv.put(key, value);
        },
      }));
      const update = instance.setWorkerScriptPublic(scriptName, isPublic, userId);
      try {
        await expect(Promise.race([writing.promise.then(() => "writing"), update])).resolves.toBe("writing");
        expect(state.storage.sql.exec<{ is_public: number }>(
          "SELECT is_public FROM worker_scripts WHERE script_name = ?", scriptName,
        ).one().is_public).toBe(1);
        release.resolve();
        await expect(update).resolves.toMatchObject({ is_public: isPublic });
      } finally {
        release.resolve();
        await Promise.allSettled([update]);
        restore();
      }
    });
    await expect(orgStub.getWorkerScript(scriptName)).resolves.toMatchObject({ is_public: isPublic });
  });

  it.each([true, false])("preserves SQL visibility when the KV put for is_public=%s fails", async (isPublic) => {
    const { orgStub, userId } = await registerApp();
    await orgStub.setWorkerScriptPublic(scriptName, !isPublic, userId);
    await runInDurableObject(orgStub, async (instance, state) => {
      state.storage.sql.exec("UPDATE worker_scripts SET updated_at = 123 WHERE script_name = ?", scriptName);
      const snapshot = () => state.storage.sql.exec(
        "SELECT is_public, updated_at, registry_json FROM worker_scripts WHERE script_name = ?", scriptName,
      ).one();
      const before = snapshot();
      const restore = overrideRegistry(instance, (kv) => ({
        get: (key) => kv.get(key),
        put: async () => { throw new Error("KV write failed"); },
      }));
      try {
        await expect(instance.setWorkerScriptPublic(scriptName, isPublic, userId)).rejects.toThrow("KV write failed");
        expect(snapshot()).toEqual(before);
      } finally {
        restore();
      }
    });
    await expect(orgStub.getWorkerScript(scriptName)).resolves.toMatchObject({ is_public: !isPublic });
  });

  it.each(["deploy", "toggle"] as const)(
    "keeps the app private when the %s starts first",
    async (firstOperation) => {
      const { orgStub, userId, key } = await registerApp();

      await runInDurableObject(orgStub, async (instance, state) => {
        const firstWrite = Promise.withResolvers<void>();
        const releaseFirstWrite = Promise.withResolvers<void>();
        const writes: boolean[] = [];
        const restore = overrideRegistry(instance, (kv) => ({
          get: async () => null,
          async put(registryKey, value) {
            expect(registryKey).toBe(key);
            writes.push(JSON.parse(value).is_public);
            if (writes.length === 1) {
              firstWrite.resolve();
              await releaseFirstWrite.promise;
            }
            await kv.put(registryKey, value);
          },
        }));
        const operations = {
          deploy: () => instance.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle }),
          toggle: () => instance.setWorkerScriptPublic(scriptName, false, userId),
        };
        const sqlVisibility = () => state.storage.sql.exec<{ is_public: number }>(
          "SELECT is_public FROM worker_scripts WHERE script_name = ?", scriptName,
        ).one().is_public;
        const first = operations[firstOperation]();
        let second: Promise<unknown> | undefined;
        try {
          await expect(Promise.race([
            firstWrite.promise.then(() => "writing"),
            first.then(() => "finished"),
          ])).resolves.toBe("writing");
          second = operations[firstOperation === "deploy" ? "toggle" : "deploy"]();
          // Give the second call a chance to reach KV while the first put is held.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          expect(writes).toHaveLength(1);
          expect(sqlVisibility()).toBe(1);
          releaseFirstWrite.resolve();
          await Promise.all([first, second]);
          expect(writes).toEqual(firstOperation === "deploy" ? [true, false] : [false, false]);
          expect(sqlVisibility()).toBe(0);
        } finally {
          releaseFirstWrite.resolve();
          await Promise.allSettled([first, second]);
          restore();
        }
      });

      await expect(testEnv.APP_KV.get(key, "json")).resolves.toMatchObject({
        ...deployBundle,
        is_public: false,
      });
    },
  );

  it("keeps new deploy fields across eviction and a stale KV read during a toggle", async () => {
    const { orgStub, org, userId, key } = await registerApp();
    const oldRecord = {
      app_instance_id: (await orgStub.getWorkerScript(scriptName))!.app_instance_id,
      org_id: org.id,
      org_slug: org.slug,
      is_public: true,
      runtime_mode: "dynamic",
      bundle_r2_key: "dynamic-bundles/old.json",
      bundle_sha: "old",
      do_classes: [],
      has_assets: false,
      usage_guard_status: "active",
      usage_guard_eligible_version: "version-1",
    };
    await testEnv.APP_KV.put(key, JSON.stringify(oldRecord));
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle });
    await evictDurableObject(orgStub);

    const staleRead = {
      ...oldRecord,
      usage_guard_status: "suspended",
      usage_guard_reason: "cost_60m",
    };
    await runInDurableObject(orgStub, async (instance) => {
      const restore = overrideRegistry(instance, (kv) => ({
        async get(registryKey, options) {
          expect(registryKey).toBe(key);
          return (typeof options === "object" ? options.type : options) === "json"
            ? staleRead
            : JSON.stringify(staleRead);
        },
        put: kv.put.bind(kv),
      }));
      try {
        await instance.setWorkerScriptPublic(scriptName, false, userId);
      } finally {
        restore();
      }
    });

    await expect(testEnv.APP_KV.get(key, "json")).resolves.toMatchObject({
      ...deployBundle,
      is_public: false,
      usage_guard_status: "suspended",
      usage_guard_eligible_version: "version-1",
      usage_guard_reason: "cost_60m",
    });
    await expect(orgStub.getWorkerScript(scriptName)).resolves.toMatchObject({ is_public: false });
  });
});
