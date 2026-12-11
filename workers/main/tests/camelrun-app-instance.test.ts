import { testRuntime } from "@camelai/run/testing";
import "@earendil-works/pi-ai/compat";
import { env as workerEnv, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkerAccessInfo } from "../../dispatcher/src/access-control";
import { loadDynamicUserWorker } from "../../dispatcher/src/dynamic/bundle-store";
import { DynamicCamelRunService } from "../../dispatcher/src/dynamic/service-proxies";
import { createAppAgentToolVerifier } from "../src/agent-runtime/app-agent-tool-verifier";
import { v2RuntimeUrl } from "../src/agent-runtime/runtime-api";
import { APP_AGENT_TOOLS_PATH } from "../src/app-agent-tools";
import { camelRunAppBinding } from "../src/cf-api-proxy";
import { invokeBrokeredVirtualService, type DynamicServiceBroker } from "../src/dynamic-service-broker";
import { appStorageInstanceId, dynamicBundleObjectKey, type DynamicWorkerBundleRecord } from "../src/dynamic-worker-registry";
import type { Env } from "../src/types";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

interface StoredAgent {
  id: string;
  key: string;
  keyScope: string | null;
  toolIdentity: { subject: string; context: Record<string, unknown> };
  runs: { id: string; prompt: string }[];
}

function fakeCamelRun() {
  const agents = new Map<string, StoredAgent>();
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const [, version, resource, segment, action] = url.pathname.split("/");
    if (version !== "v2" || resource !== "agents") throw new Error("Unexpected runtime URL: " + url);
    if (!segment && request.method === "GET") {
      const prefix = (url.searchParams.get("prefix") ?? "").toLowerCase();
      const matches = [...agents.values()].filter(agent => agent.key.toLowerCase().startsWith(prefix));
      return Response.json({ agents: matches, total: matches.length });
    }
    const key = decodeURIComponent(segment);
    if (!action && request.method === "PUT") {
      const body = await request.json<Pick<StoredAgent, "keyScope" | "toolIdentity">>();
      const agent = { ...body, id: agents.get(key)?.id ?? crypto.randomUUID(), key, runs: agents.get(key)?.runs ?? [] };
      agents.set(key, agent);
      return Response.json(agent);
    }
    const agent = agents.get(key);
    if (!agent) return Response.json({ error: { code: "agent_not_found" } }, { status: 404 });
    if (request.method === "GET") {
      if (!action) return Response.json(agent);
      if (action === "history") return Response.json(agent.runs.map(run => run.prompt));
      if (action === "events") return Response.json(agent.runs.map(run => ({ runId: run.id })));
      if (action === "runs") return Response.json(agent.runs);
      if (action === "inputs") return Response.json([]);
    }
    if (request.method === "POST" && action === "runs") {
      const { prompt } = await request.json<{ prompt: string }>();
      const run = { id: `run-${agent.runs.length + 1}`, prompt };
      agent.runs.push(run);
      return Response.json(run);
    }
    if (request.method === "POST" && action === "fork") {
      const body = await request.json<Pick<StoredAgent, "key" | "toolIdentity">>();
      const child = { ...structuredClone(agent), ...body, id: crypto.randomUUID() };
      agents.set(child.key, child);
      return Response.json(child);
    }
    throw new Error(`Unexpected runtime operation: ${request.method} ${url.pathname}`);
  });
  return { agents, fetch };
}

function loadApp(record: DynamicWorkerBundleRecord, access: WorkerAccessInfo, env: Env) {
  const waits: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => { waits.push(promise); };
  const worker = loadDynamicUserWorker({
    record, appInstanceId: appStorageInstanceId(access), preferBroker: true, managedOverlay: [], envHash: "0", quotaTier: "free",
    loader: {
      get(_id: string, factory: () => WorkerLoaderWorkerCode) {
        const bindings = factory().env as { CAMELRUN: DynamicCamelRunService };
        return { getEntrypoint: () => bindings.CAMELRUN };
      },
    } as unknown as WorkerLoader,
    exports: {
      DynamicCamelRunService: ({ props }) => {
        const broker: Pick<DynamicServiceBroker, "invoke"> = {
          invoke: (name, forwardedProps, method, args) =>
            invokeBrokeredVirtualService({ env, props: forwardedProps, waitUntil }, name, method, args),
        };
        const receiver = { ctx: { props, waitUntil }, env: { MAIN_APP_BROKER: broker } } as unknown as DynamicCamelRunService;
        return { fetch: (request: Request) => DynamicCamelRunService.prototype.fetch.call(receiver, request) };
      },
    },
  });
  return async (method: string, path: string, body?: unknown) => {
    const response = await worker.getEntrypoint().fetch(new Request("https://app.test/v2/agents" + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const result = { status: response.status, data: await response.json() };
    await Promise.all(waits.splice(0));
    return result;
  };
}

afterEach(() => vi.restoreAllMocks());

it.each(["instance", "unmarked", "legacy"])("isolates a replacement's agents and tools from its %s predecessor", async predecessor => {
  const bindings = workerEnv as unknown as TestEnv;
  const { userId } = await createUser(bindings, `agent-${crypto.randomUUID()}@example.test`, "password123", "Owner");
  const { org, defaultWorkspaceId: workspaceId } = await createOrg(bindings, "App Agent Org", userId);
  const orgStub = bindings.ORG.get(bindings.ORG.idFromName(org.id));
  const scriptName = "assistant";
  const appId = `${scriptName}--${org.slug}`;
  const record: DynamicWorkerBundleRecord = {
    schemaVersion: 2, appId, dispatchScriptName: appId, scriptName, orgId: org.id, orgSlug: org.slug, workspaceId,
    bundleSha: "version-1", createdAt: "", compatibilityDate: "2026-03-24", compatibilityFlags: [],
    mainModule: "index.js", modules: { "index.js": { name: "index.js", type: "js", content: "export default {};" } },
    bindings: [camelRunAppBinding(workspaceId, org.id, userId, "chiridion-app", appId)],
    doBindings: {}, doClasses: [], hasAssets: false, hasCodemodeLoader: false,
  };
  const env = {
    ...workerEnv, WORKER_BASE_URL: "https://camelai.dev", CF_GATEWAY_TOKEN: "test-gateway",
    AGENT_RUNTIME_V2_TENANT: "tenant", AGENT_RUNTIME_V2_API_TOKEN: "test-token",
    AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-webhook",
  } as unknown as Env;
  const deploy = async (scope: string) => {
    await orgStub.registerWorkerScript(scriptName, workspaceId, userId);
    if (scope !== "instance") {
      await runInDurableObject(orgStub, (_, state) => {
        state.storage.sql.exec("UPDATE worker_scripts SET storage_scope = NULL WHERE script_name = ?", scriptName);
        if (scope === "legacy") state.storage.sql.exec("UPDATE worker_scripts SET app_instance_id = NULL WHERE script_name = ?", scriptName);
      });
    }
    await orgStub.writeAppRegistryAfterDeploy(scriptName, { dynamicBundle: {
      runtime_mode: "dynamic", bundle_r2_key: dynamicBundleObjectKey(appId, record.bundleSha),
      bundle_sha: record.bundleSha, do_classes: [], has_assets: false,
    } });
    const access = await bindings.APP_KV.get<WorkerAccessInfo>(`script:${appId}`, "json");
    if (!access) throw new Error("Missing app registry entry");
    if (scope === "legacy") expect(access).not.toHaveProperty("app_instance_id");
    else expect(access.app_instance_id).toMatch(/^[0-9a-f-]{36}$/);
    return { call: loadApp(record, access, env), instance: appStorageInstanceId(access), registration: access.app_instance_id ?? null };
  };

  const runtime = fakeCamelRun();
  const original = await deploy(predecessor);
  const custom = { toolIdentity: { context: { appInstance: "app-defined" } } };
  expect(await original.call("PUT", "/chat", predecessor === "instance" ? {} : custom)).toMatchObject({ status: 200, data: { key: "chat" } });
  expect(await original.call("POST", "/chat/runs", { prompt: "first run" })).toMatchObject({ status: 200, data: { id: "run-1" } });
  const oldKey = original.instance ? `capp.${appId}@${original.instance}.chat` : `capp.${appId}.chat`;
  const oldAgent = structuredClone(runtime.agents.get(oldKey)!);
  expect(oldAgent.runs).toEqual([{ id: "run-1", prompt: "first run" }]);

  if (predecessor !== "instance") {
    expect(oldAgent.toolIdentity.context.appInstance).toBe("app-defined");
    expect((await original.call("POST", "/chat/fork", { key: "child" })).status).toBe(200);
    expect(runtime.agents.get(`capp.${appId}.child`)?.toolIdentity.context.appInstance).toBe("app-defined");
  }
  const oldAgents = structuredClone([...runtime.agents.values()]);
  const signer = await testRuntime({ url: v2RuntimeUrl(env) });
  const verify = createAppAgentToolVerifier(signer.fetch);
  const url = `https://${appId}.example.test` + APP_AGENT_TOOLS_PATH;
  const verifyFor = async (app: typeof original, agent: StoredAgent, dispatchName?: string) => {
    const context = dispatchName ? { ...agent.toolIdentity.context, app: dispatchName } : agent.toolIdentity.context;
    const token = await signer.token({ tenant: env.AGENT_RUNTIME_V2_TENANT, ...agent.toolIdentity, context }, url);
    return verify(env, { url, token, orgId: org.id, appId: dispatchName ?? appId, appInstanceId: app.instance, appRegistration: app.registration });
  };
  expect(await verifyFor(original, oldAgent)).toMatchObject({ ok: true });
  expect(await verifyFor(original, oldAgent, scriptName + "--other")).toEqual({ ok: false, reason: "wrong_app" });
  await orgStub.deleteWorkerScript(scriptName, userId);
  expect(await verifyFor(original, oldAgent)).toEqual({ ok: false, reason: "stale_registration" });
  const replacement = await deploy("instance");
  expect(replacement.instance).not.toBe(original.instance);
  expect(await replacement.call("GET", "")).toEqual({ status: 200, data: { agents: [] } });
  const missing = { status: 404, data: { error: { code: "agent_not_found" } } };
  for (const path of ["/chat", "/chat/history", "/chat/events", "/chat/runs", "/chat/inputs"]) {
    expect(await replacement.call("GET", path)).toEqual(missing);
  }
  runtime.fetch.mockClear();
  expect(await replacement.call("POST", "/chat/runs", { prompt: "next run" })).toEqual(missing);
  expect(await replacement.call("POST", "/chat/fork", { key: "child" })).toEqual(missing);
  expect(runtime.fetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET"]);
  expect([...runtime.agents.values()]).toEqual(oldAgents);

  expect((await replacement.call("PUT", "/chat", {})).status).toBe(200);
  const currentAgent = runtime.agents.get(`capp.${appId}@${replacement.instance}.chat`)!;
  expect(currentAgent.runs).toEqual([]);
  expect(runtime.agents.get(oldKey)).toEqual(oldAgent);
  expect(await verifyFor(original, oldAgent)).toEqual({ ok: false, reason: "stale_registration" });
  expect(await verifyFor(original, currentAgent)).toEqual({ ok: false, reason: "stale_registration" });
  expect(await verifyFor(replacement, oldAgent)).toEqual({ ok: false, reason: "wrong_app_instance" });
  expect(await verifyFor(replacement, currentAgent)).toMatchObject({ ok: true, identity: { agent: "chat" } });
});
