import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { appStorageInstanceId, type DynamicWorkerRegistryFields } from "../src/dynamic-worker-registry";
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
    await expect(orgStub.readOrgExportOwnership("app", scriptName)).resolves.toMatchObject({
      app_instance_id: original!.app_instance_id, storage_scope: "instance",
    });
    const register = () => orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    await expect(register()).resolves.toMatchObject({ app_instance_id: original!.app_instance_id });
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle });
    const previousRecord = await testEnv.APP_KV.get(key);
    expect(JSON.parse(previousRecord!)).toMatchObject({
      storage_scope: "instance", app_instance_id: original!.app_instance_id, workspace_id: defaultWorkspaceId,
    });
    await runInDurableObject(orgStub, (_, state) => {
      const { registry_json } = state.storage.sql.exec(
        "SELECT registry_json FROM worker_scripts WHERE script_name = ?", scriptName,
      ).one();
      expect(registry_json).toBe(previousRecord);
    });
    await orgStub.deleteWorkerScript(scriptName, userId);
    const replacement = await register();
    expect(replacement.app_instance_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(replacement.app_instance_id).not.toBe(original!.app_instance_id);
    await testEnv.APP_KV.put(key, previousRecord!);
    await orgStub.setWorkerScriptPublic(scriptName, true, userId);
    expect(await testEnv.APP_KV.get(key, "json")).not.toHaveProperty("bundle_r2_key");
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle });
    await expect(testEnv.APP_KV.get(key, "json")).resolves.toMatchObject({ storage_scope: "instance", app_instance_id: replacement.app_instance_id });
  });

  it("keeps v59 UUID registrations name-scoped after migration, redeploy and registry repair", async () => {
    const { orgStub, userId, defaultWorkspaceId, key } = await registerApp();
    const id = (await orgStub.getWorkerScript(scriptName))!.app_instance_id;
    await runInDurableObject(orgStub, (_, state) => {
      state.storage.sql.exec("ALTER TABLE worker_scripts DROP COLUMN storage_scope");
      state.storage.kv.put("schemaVersion", 59);
    });
    await evictDurableObject(orgStub);
    await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    await runInDurableObject(orgStub, (_, state) => {
      expect(state.storage.kv.get("schemaVersion")).toBe(60);
      expect(state.storage.sql.exec("SELECT app_instance_id, storage_scope FROM worker_scripts WHERE script_name = ?", scriptName).one())
        .toEqual({ app_instance_id: id, storage_scope: null });
    });
    await testEnv.APP_KV.put(key, JSON.stringify({ app_instance_id: id, storage_scope: "instance", ...deployBundle }));
    await orgStub.setWorkerScriptPublic(scriptName, false, userId);
    const record = await testEnv.APP_KV.get(key, "json");
    expect(record).toMatchObject({ app_instance_id: id });
    expect(record).not.toHaveProperty("storage_scope");
    expect(record).not.toHaveProperty("bundle_r2_key");
  });

  it("registers self-host apps with a UUID and name-scoped storage", async () => {
    const { orgStub, org, defaultWorkspaceId, userId } = await registerApp();
    await runInDurableObject(orgStub, async (instance, state) => {
      const target = instance as unknown as { env: TestEnv & { CF_ACCOUNT_ID?: string } };
      const original = target.env;
      target.env = { ...original, CF_ACCOUNT_ID: "selfhost" };
      try {
        await instance.registerWorkerScript("selfhost-app", defaultWorkspaceId, userId);
        expect(state.storage.sql.exec("SELECT storage_scope FROM worker_scripts WHERE script_name = 'selfhost-app'").one().storage_scope).toBeNull();
        await instance.writeAppRegistryAfterDeploy("selfhost-app", { dynamicBundle: deployBundle });
      } finally {
        target.env = original;
      }
    });
    const record = await testEnv.APP_KV.get(`script:selfhost-app--${org.slug}`, "json");
    expect(record).toMatchObject({ app_instance_id: expect.any(String) });
    expect(record).not.toHaveProperty("storage_scope");
  });

  it("refuses incomplete and unknown storage scopes", () => {
    expect(() => appStorageInstanceId({ storage_scope: "instance" })).toThrow("requires an app instance ID");
    expect(() => appStorageInstanceId({ storage_scope: "other", app_instance_id: "id" })).toThrow("Unknown app storage scope");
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

  it("deletes only the app instance the caller authorized", async () => {
    const { orgStub, org, userId, defaultWorkspaceId, key } = await registerApp();
    const assetsKey = `selfhost:assets:visibility-app--${org.slug}`;
    const original = await orgStub.getWorkerScript(scriptName);
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle });
    await testEnv.APP_KV.put(assetsKey, "original manifest");
    await expect(orgStub.deleteWorkerScript(scriptName, userId, original!.app_instance_id)).resolves.toBe(true);
    await expect(orgStub.getWorkerScript(scriptName)).resolves.toBeNull();
    await expect(testEnv.APP_KV.get(assetsKey)).resolves.toBeNull();

    // A replacement takes the name; a delayed delete of the original must not remove it.
    const replacement = await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle });
    await testEnv.APP_KV.put(assetsKey, "replacement manifest");
    const registry = await testEnv.APP_KV.get(key);
    await expect(orgStub.deleteWorkerScript(scriptName, userId, original!.app_instance_id)).resolves.toBe(false);
    await expect(orgStub.getWorkerScript(scriptName)).resolves.toMatchObject({ app_instance_id: replacement.app_instance_id });
    expect(await testEnv.APP_KV.get(key)).toBe(registry);
    await expect(testEnv.APP_KV.get(assetsKey)).resolves.toBe("replacement manifest");

    // Without an expected instance (operator tools), deletion behaves as before.
    await expect(orgStub.deleteWorkerScript(scriptName, userId)).resolves.toBe(true);
  });

  it("migrates from schema 57 and omits the instance when writing a legacy NULL registration", async () => {
    const { orgStub, userId, defaultWorkspaceId, key } = await registerApp();
    await runInDurableObject(orgStub, (_, state) => {
      // An OrgDO at v57 (before this migration) has no app_instance_id column.
      state.storage.sql.exec("ALTER TABLE worker_scripts DROP COLUMN app_instance_id");
      state.storage.sql.exec("ALTER TABLE worker_scripts DROP COLUMN storage_scope");
      state.storage.kv.put("schemaVersion", 57);
    });
    await evictDurableObject(orgStub);
    const legacy = await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    await runInDurableObject(orgStub, (_, state) => {
      expect(state.storage.kv.get("schemaVersion")).toBe(60);
      expect(state.storage.sql.exec("SELECT app_instance_id FROM worker_scripts WHERE script_name = ?", scriptName).one())
        .toEqual({ app_instance_id: null });
    });
    expect(legacy.app_instance_id).toBeNull();
    await testEnv.APP_KV.put(key, JSON.stringify({ app_instance_id: "stale" }));
    await orgStub.setWorkerScriptPublic(scriptName, false, userId);
    const record = await testEnv.APP_KV.get(key, "json");
    expect(record).toMatchObject({ is_public: false });
    expect(record).not.toHaveProperty("app_instance_id");
    expect(record).not.toHaveProperty("storage_scope");

    const expected = { workspaceId: defaultWorkspaceId, appInstanceId: null };
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle, expected });
    await expect(orgStub.setWorkerScriptPublic(scriptName, true, userId, expected)).resolves.toMatchObject({ is_public: true });
    await expect(testEnv.APP_KV.get(key, "json")).resolves.toMatchObject({ ...deployBundle, is_public: true });
  });

  it.each([true, false])("keeps the committed SQL visibility during the pending KV put for is_public=%s", async (isPublic) => {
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
        ).one().is_public).toBe(isPublic ? 0 : 1);
        await expect(instance.getWorkerScript(scriptName)).resolves.toMatchObject({ is_public: !isPublic });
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

  it.each(["workspace", "instance"])("refuses visibility and deploy writes for a stale %s", async (mismatch) => {
    const { orgStub, userId, defaultWorkspaceId, key } = await registerApp();
    const original = (await orgStub.getWorkerScript(scriptName))!;
    const expected = {
      workspaceId: mismatch === "workspace" ? "another-workspace" : defaultWorkspaceId,
      appInstanceId: original.app_instance_id,
    };
    if (mismatch === "instance") {
      await orgStub.deleteWorkerScript(scriptName, userId);
      await orgStub.registerWorkerScript(scriptName, defaultWorkspaceId, userId);
    }
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: deployBundle });
    const script = (await orgStub.getWorkerScript(scriptName))!;
    const registry = await testEnv.APP_KV.get(key);
    await expect(orgStub.setWorkerScriptPublic(scriptName, !script.is_public, userId, expected)).resolves.toBeNull();
    await runInDurableObject(orgStub, async (instance, state) => {
      await expect(instance.writeAppRegistryAfterDeploy(scriptName, {
        expected, dynamicBundle: { ...deployBundle, bundle_sha: "stale" },
      })).rejects.toThrow(`App "${scriptName}" was deleted or replaced while this deploy was running. Deploy again.`);
      expect(state.storage.sql.exec("SELECT registry_json FROM worker_scripts WHERE script_name = ?", scriptName).one())
        .toEqual({ registry_json: registry });
    });
    expect(await orgStub.getWorkerScript(scriptName)).toEqual(script);
    expect(await testEnv.APP_KV.get(key)).toBe(registry);
  });

  it("refuses a deploy bound to a deleted instance without recreating the registry", async () => {
    const { orgStub, userId, defaultWorkspaceId, key } = await registerApp();
    const script = (await orgStub.getWorkerScript(scriptName))!;
    await orgStub.deleteWorkerScript(scriptName, userId);
    await runInDurableObject(orgStub, async (instance) => {
      await expect(instance.writeAppRegistryAfterDeploy(scriptName, {
        dynamicBundle: deployBundle, expected: { workspaceId: defaultWorkspaceId, appInstanceId: script.app_instance_id },
      })).rejects.toThrow(`App "${scriptName}" was deleted or replaced while this deploy was running. Deploy again.`);
    });
    expect(await testEnv.APP_KV.get(key)).toBeNull();
  });

  it("never moves updated_at back when a deploy registers during the visibility write", async () => {
    const { orgStub, userId } = await registerApp();
    await orgStub.setWorkerScriptPublic(scriptName, false, userId);
    const later = Date.now() + 60_000;
    await runInDurableObject(orgStub, async (instance, state) => {
      const restore = overrideRegistry(instance, (kv) => ({
        get: (registryKey) => kv.get(registryKey),
        async put(registryKey, value) {
          // A redeploy registers while this write is in flight.
          state.storage.sql.exec("UPDATE worker_scripts SET updated_at = ? WHERE script_name = ?", later, scriptName);
          await kv.put(registryKey, value);
        },
      }));
      try {
        await expect(instance.setWorkerScriptPublic(scriptName, true, userId)).resolves.toMatchObject({
          is_public: true, updated_at: later,
        });
      } finally {
        restore();
      }
    });
    await expect(orgStub.getWorkerScript(scriptName)).resolves.toMatchObject({ is_public: true, updated_at: later });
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
      storage_scope: "instance",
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
