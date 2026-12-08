import { doCap } from './test-helpers';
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
  return { orgStub, userId, org, key: `script:${scriptName}--${org.slug}` };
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
          toggle: async () => instance.setWorkerScriptPublic(scriptName, false, userId, await doCap("OrgDO.setWorkerScriptPublic")),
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
        await instance.setWorkerScriptPublic(scriptName, false, userId, await doCap("OrgDO.setWorkerScriptPublic"));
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
