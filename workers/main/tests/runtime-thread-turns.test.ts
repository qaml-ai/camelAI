/**
 * Sends to threads that run directly on the hosted agent runtime
 * (plans/runtime-threads-direct.md §4.2), against a real OrgDO and a fake
 * runtime tenant API.
 *
 * Run with: bun run test:workers
 */
import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { appendUserUploadReferences, parseUploadRefs } from "../../../src/lib/chat-attachment-refs";
import { encryptCredentials } from "../../../src/lib/integration-crypto";
import { stringifyStoredLlmProviderConfig } from "../../../src/lib/llm-provider-config";
import { stripSystemMessageTagsOnly } from "../../../src/lib/message-author";
import { buildWorkspaceScopedR2Key } from "../../../src/lib/workspace-r2-paths";
import type { ChatEnv } from "../src/chat-thread/types";
import { __testing as codeMode } from "../src/code-mode-tools";
import { RUNTIME_PROMPT_VERSION } from "../src/agent-runtime/runtime-prompt";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";
import {
  CAMEL_CODE_COMPACT_THRESHOLD_TOKENS,
  CAMEL_CODE_RUNTIME_MODEL,
  PREVIOUS_CAMEL_CODE_RUNTIME_MODELS,
  PREVIOUS_AZURE_CAMEL_CODE_RUNTIME_MODEL,
  V2_UNCAPPED_COMPACT_THRESHOLD_TOKENS,
} from "../src/agent-runtime/model-routes";
import { startChannelRuntimeTurn } from "../src/agent-runtime/channel-turns";
import { resolveThreadRuntimeRoute } from "../src/agent-runtime/run-gates";
import { startScheduledRuntimeTurn } from "../src/agent-runtime/scheduled-turns";
import { getOrCreateChannelThread } from "../src/channels";
import {
  abortRuntimeThread,
  answerRuntimeInput,
  ensureLegacyThreadPromotedToV2,
  mintRuntimeBrowserToken,
  pinNewThreadToRuntime,
  prewarmThreadAgent,
  runtimeAgentThreadKey,
  runtimeHistoryPage,
  threadScratchVolume,
  startRuntimeTurn,
} from "../src/agent-runtime/thread-runtime";
import { createOrg, createUser, createWorkspace, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const RUNTIME = "https://runtime.test";
const runtimeEnv = {
  ...(env as unknown as ChatEnv),
  AGENT_RUNTIME_URL: RUNTIME,
  AGENT_RUNTIME_API_TOKEN: "operator-token",
  AGENT_RUNTIME_TENANT: "chiridion-test",
  AGENT_RUNTIME_DEFINITION: "def_test",
} as ChatEnv;

type Call = { method: string; path: string; body: any; raw?: string; headers: Headers };

function fakeRuntime(responses: Record<string, (call: Call) => Response | Promise<Response>> = {}, origin = RUNTIME) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin) return original(input, init);
    const headers = new Headers(init?.headers);
    const json = (headers.get("content-type") ?? "").includes("json");
    const raw = init?.body !== undefined && init?.body !== null && !json ? await new Response(init.body as BodyInit).text() : undefined;
    const call = {
      method: init?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      body: init?.body && json ? JSON.parse(String(init.body)) : undefined,
      raw,
      headers,
    };
    calls.push(call);
    const key = `${call.method} ${url.pathname}`;
    if (responses[key]) return responses[key](call);
    if (key === "POST /v1/agents") return Response.json({ id: "agt_1", token: "agent-token" }, { status: 201 });
    if (key.endsWith("/prompt")) return Response.json({ id: call.body.requestId, method: "prompt", state: "running", fingerprint: "f" }, { status: 202 });
    if (key.endsWith("/configuration")) return Response.json({ id: call.body.requestId, method: "configure", state: "running", fingerprint: "f" }, { status: 202 });
    if (key.endsWith("/browser-tokens")) return Response.json({ token: "abt_1", expiresAt: 1_900_000_000_000, agentId: "agt_1", url: "https://agents.test" }, { status: 201 });
    if (key.endsWith("/abort")) return Response.json({ aborted: true });
    if (call.method === "PUT" && url.pathname.includes("/uploads/")) {
      const [requestId, name] = url.pathname.split("/uploads/")[1].split("/").map(decodeURIComponent);
      return Response.json({ path: `/workspace/uploads/${requestId}/${name}`, version: 1, size: raw?.length ?? 0, updatedAt: 1, contentType: headers.get("content-type") ?? "" }, { status: 201 });
    }
    // An idle agent that has never seen the request.
    if (call.method === "GET" && url.pathname.endsWith("/state")) return Response.json({ cursor: 1, requests: [] });
    if (call.method === "GET" && url.pathname.includes("/requests/")) return Response.json({ error: "Unknown request" }, { status: 404 });
    return Response.json({}, { status: 200 });
  });
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
});

const testEmail = () => `rt-turn-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

/** A BYOK (Anthropic) org with one runtime thread. */
async function runtimeThread(version: "v1" | "v2" = "v1") {
  const { userId } = await createUser(testEnv, testEmail(), "password123", "Runtime Sender");
  const { org, defaultWorkspaceId } = await createOrg(testEnv, "Runtime Org", userId);
  const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
  const encrypted = await encryptCredentials({ api_key: "sk-ant-test" }, testEnv.INTEGRATION_SECRET_KEY ?? "test-secret");
  await orgStub.setLlmProviderConfig("anthropic", encrypted, stringifyStoredLlmProviderConfig({}), userId);
  const thread = await orgStub.createThread(defaultWorkspaceId as string, "Runtime thread", userId);
  await orgStub.pinThreadRuntime(thread.id, null, version);
  const context = {
    orgId: org.id,
    workspaceId: defaultWorkspaceId as string,
    threadId: thread.id,
    userId,
    userName: "Runtime Sender",
    userEmail: null,
  };
  return { orgStub, context, sender: { userId, userName: "Runtime Sender", userEmail: null }, threadId: thread.id };
}

async function send(setup: Awaited<ReturnType<typeof runtimeThread>>, text: string, clientMessageId: string, source?: string, targetEnv = runtimeEnv) {
  const pending: Promise<unknown>[] = [];
  const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
  const result = await startRuntimeTurn(targetEnv, {
    context: setup.context,
    row,
    sender: setup.sender,
    text,
    clientMessageId,
    source,
    waitUntil: (promise) => { pending.push(promise); },
  });
  await Promise.allSettled(pending);
  return result;
}

describe("organization model policy", () => {
  it("keeps an enforced denial when a stale list or default is saved", async () => {
    const { orgStub } = await runtimeThread();
    const original = await orgStub.getModelPickerConfig();
    await orgStub.setModelPickerConfig({ ...original, policy: { allow_camel_code: false } }, { field: "allow_camel_code" });
    const stale = { ...original, use_platform_defaults: false, models: [{ id: "sonnet" as const, added_at: 1 }] };
    await orgStub.setModelPickerConfig(stale, { field: "picker" });
    await orgStub.setModelPickerConfig({ ...original, policy: { default_model: "sonnet" } }, { field: "default_model" });
    expect(await orgStub.getModelPickerConfig()).toMatchObject({
      ...stale, policy: { allow_camel_code: false, default_model: "sonnet" },
    });
    await orgStub.setModelPickerConfig(original, { field: "allow_camel_code" });
    expect((await orgStub.getModelPickerConfig()).policy).toEqual({ default_model: "sonnet" });
  });

  it("rejects stale, direct and admin writes and prevents execution of an existing camelCode thread", async () => {
    const { context, orgStub, sender, threadId } = await runtimeThread();
    const legacy = await orgStub.createThread(context.workspaceId, "Existing", sender.userId, undefined, CAMEL_CODE_LLM_MODEL);
    await orgStub.setModelPickerConfig({
      use_platform_defaults: true, models: [], default_model: null,
      policy: { allow_camel_code: false, default_model: "opus-5.5" },
    });
    expect((await orgStub.getModelPickerConfig()).policy).toEqual({ allow_camel_code: false, default_model: "opus-5.5" });
    await runInDurableObject(orgStub, async (org) => {
      expect(() => org.createThread(context.workspaceId, "Forged", sender.userId, undefined, CAMEL_CODE_LLM_MODEL))
        .toThrow("Invalid thread model");
      await expect(org.updateThreadModel(threadId, CAMEL_CODE_LLM_MODEL)).rejects.toThrow("Invalid thread model");
      await expect(org.adminUpdateThread(threadId, { model: CAMEL_CODE_LLM_MODEL })).rejects.toThrow("Invalid thread model");
      await expect(org.updateThreadModel(threadId, "opus-5.6")).rejects.toThrow("Invalid thread model");
    });
    expect((await orgStub.getThread(legacy.id))?.model).toBe(CAMEL_CODE_LLM_MODEL);
    await expect(resolveThreadRuntimeRoute(runtimeEnv, { ...context, threadId: legacy.id }))
      .rejects.toMatchObject({ code: "no_route" });
    await expect(orgStub.updateThreadModel(legacy.id, "opus-5.5")).resolves.toMatchObject({ model: "opus-5.5" });
    await expect(resolveThreadRuntimeRoute(runtimeEnv, { ...context, threadId: legacy.id }))
      .resolves.toMatchObject({ route: { model: "anthropic/claude-opus-5-5", keyScope: `org_${context.orgId}` } });
  });

  it("keeps the org policy across a custom workspace channel picker without granting models", async () => {
    const { context, orgStub } = await runtimeThread();
    await orgStub.setModelPickerConfig({
      use_platform_defaults: true, models: [], default_model: null,
      policy: { allow_camel_code: false, default_model: "opus-5.5" },
    });
    const workspace = testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(context.workspaceId));
    await workspace.setModelPickerConfig({
      use_org_defaults: false, use_platform_defaults: false, default_model: CAMEL_CODE_LLM_MODEL,
      models: [{ id: CAMEL_CODE_LLM_MODEL, added_at: 1 }, { id: "sonnet", added_at: 2 }, { id: "opus-5.5", added_at: 3 }],
    });
    const { threadId } = await getOrCreateChannelThread(runtimeEnv as Parameters<typeof getOrCreateChannelThread>[0], {
      kind: "slack", workspaceId: context.workspaceId, orgId: context.orgId, connectionId: "fixture",
      remoteConversationId: "policy-chat", title: "Channel chat", inbound: true,
    });
    expect((await orgStub.getThread(threadId))?.model).toBe("opus-5.5");
  });
});

describe("prewarmThreadAgent", () => {
  it("makes a new thread's agent ahead of its first send, which then only prompts it", async () => {
    const setup = await runtimeThread();
    const agent = { "POST /v1/agents": () => Response.json({ id: "agt_prewarm" }, { status: 201 }) };
    const calls = fakeRuntime(agent);
    expect(await prewarmThreadAgent(runtimeEnv, setup.context, setup.sender.userId)).toBe("agt_prewarm");
    const create = calls.find((call) => call.method === "POST" && call.path === "/v1/agents")!;
    expect(create.headers.get("idempotency-key")).toBe(`thread_${setup.threadId}`);
    expect(await setup.orgStub.getThreadRuntime(setup.threadId)).toMatchObject({
      agentId: "agt_prewarm",
      configured: { promptVersion: RUNTIME_PROMPT_VERSION },
    });
    // Once made, a second prewarm does nothing, and the first send makes no agent.
    expect(await prewarmThreadAgent(runtimeEnv, setup.context, setup.sender.userId)).toBe("agt_prewarm");
    calls.length = 0;
    expect(await send(setup, "Hello runtime", "cm_prewarm")).toMatchObject({ status: "accepted", agentId: "agt_prewarm" });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /v1/agents/agt_prewarm/prompt"]);
  });

  it("keeps the agent a send recorded first", async () => {
    const setup = await runtimeThread();
    await setup.orgStub.setThreadRuntimeAgent(setup.threadId, { agentId: "agt_sent", model: "m", keyScope: null, configured: { scratchVolumeId: "vol_1" } });
    const calls = fakeRuntime();
    expect(await prewarmThreadAgent(runtimeEnv, setup.context, setup.sender.userId)).toBe("agt_sent");
    expect(calls).toHaveLength(0);
    expect(await setup.orgStub.getThreadRuntime(setup.threadId)).toMatchObject({ agentId: "agt_sent", configured: { scratchVolumeId: "vol_1" } });
  });

  it("never throws: a runtime failure leaves the agent to the send", async () => {
    const setup = await runtimeThread();
    fakeRuntime({ "POST /v1/agents": () => Response.json({ error: "down" }, { status: 503 }) });
    expect(await prewarmThreadAgent(runtimeEnv, setup.context, setup.sender.userId)).toBeNull();
    expect(await setup.orgStub.getThreadRuntime(setup.threadId)).toMatchObject({ agentId: null });
  });
});

describe("startRuntimeTurn", () => {
  it("clears a new thread's pending first message once a send is accepted, and not on a refusal", async () => {
    const setup = await runtimeThread();
    // A thread pinned with its first message (as the new-chat action does).
    const fresh = await setup.orgStub.createThread(setup.context.workspaceId, "New", setup.sender.userId, "Hello runtime");
    await setup.orgStub.pinThreadRuntime(fresh.id, "Hello runtime");
    const next = { ...setup, threadId: fresh.id, context: { ...setup.context, threadId: fresh.id } };
    const agent = { "POST /v1/agents": () => Response.json({ id: "agt_pending" }, { status: 201 }) };
    fakeRuntime({ ...agent, "POST /v1/agents/agt_pending/prompt": () => Response.json({ error: "Too many" }, { status: 429 }) });
    expect(await send(next, "Hello runtime", `initial_${fresh.id}`)).toMatchObject({ status: "busy" });
    expect(await setup.orgStub.getThreadRuntime(fresh.id)).toMatchObject({ pendingFirstMessage: "Hello runtime" });
    vi.restoreAllMocks();
    fakeRuntime(agent);
    expect(await send(next, "Hello runtime", `initial_${fresh.id}`)).toMatchObject({ status: "accepted" });
    expect(await setup.orgStub.getThreadRuntime(fresh.id)).toMatchObject({ pendingFirstMessage: null });
  });

  it("creates the thread's agent on the first send and prompts it as the sender", async () => {
    const setup = await runtimeThread();
    const calls = fakeRuntime();
    const result = await send(setup, "Hello runtime", "cm_1");
    expect(result).toMatchObject({ status: "accepted", requestId: "cm_1", agentId: "agt_1" });

    const create = calls.find((call) => call.method === "POST" && call.path === "/v1/agents")!;
    expect(create.headers.get("idempotency-key")).toBe(`thread_${setup.threadId}`);
    expect(create.headers.get("authorization")).toBe("Bearer operator-token");
    expect(create.body).toMatchObject({
      definition: "def_test",
      keyScope: `org_${setup.context.orgId}`,
      subject: setup.sender.userId,
      context: { org: setup.context.orgId, workspace: setup.context.workspaceId, thread: setup.threadId },
    });
    expect(create.body.model).toMatch(/^anthropic\//);
    expect(create.body.systemPromptAppend).toContain("camelAI tools on this runtime");

    const prompt = calls.find((call) => call.path === "/v1/agents/agt_1/prompt")!;
    expect(prompt.body).toEqual({
      text: "Hello runtime",
      from: { id: setup.sender.userId, name: "Runtime Sender" },
      actor: setup.sender.userId,
      requestId: "cm_1",
      whileRunning: "steer",
      metadata: { source: "web", org: setup.context.orgId, workspace: setup.context.workspaceId, thread: setup.threadId },
    });
    // Runs no message started (a resume) find the thread by the agent.
    expect(await testEnv.APP_KV.get(runtimeAgentThreadKey("agt_1"), "json")).toEqual({
      org: setup.context.orgId, workspace: setup.context.workspaceId, thread: setup.threadId,
    });
    // The org's key scope was synced before the run.
    expect(calls.some((call) => call.path.startsWith(`/v1/key-scopes/org_${setup.context.orgId}/providers/anthropic`))).toBe(true);

    expect(await setup.orgStub.getThreadRuntime(setup.threadId)).toMatchObject({
      agentId: "agt_1",
      model: create.body.model,
      keyScope: `org_${setup.context.orgId}`,
    });
    const thread = await setup.orgStub.getThread(setup.threadId);
    expect(thread?.last_user_message).toBe("Hello runtime");
  });

  it("reuses the agent, and configures it only when the model changes", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "first", "cm_a");
    let calls = fakeRuntime();
    expect(await send(setup, "second", "cm_b")).toMatchObject({ status: "accepted" });
    expect(calls.some((call) => call.path === "/v1/agents")).toBe(false);
    expect(calls.some((call) => call.path.endsWith("/configuration"))).toBe(false);

    await setup.orgStub.updateThreadModel(setup.threadId, "opus");
    calls = fakeRuntime();
    await send(setup, "third", "cm_c");
    const configure = calls.find((call) => call.path === "/v1/agents/agt_1/configuration")!;
    expect(configure.body).toMatchObject({ thinkingLevel: expect.any(String) });
    // No limit before or now: the budget is left as it is.
    expect(configure.body).not.toHaveProperty("spendLimit");
    expect(configure.body.model).toMatch(/^anthropic\//);
    expect(configure.body).not.toHaveProperty("keyScope");
    const order = calls.map((call) => call.path);
    expect(order.indexOf("/v1/agents/agt_1/configuration")).toBeLessThan(order.indexOf("/v1/agents/agt_1/prompt"));
  });

  it("caps camelCode's context on its agent, and takes the cap off when the thread leaves camelCode", async () => {
    const hostedEnv = { ...runtimeEnv, CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "gw-token" } as ChatEnv;
    const sendWith = async (setup: Awaited<ReturnType<typeof runtimeThread>>, text: string, clientMessageId: string) => {
      const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
      return await startRuntimeTurn(hostedEnv, { context: setup.context, row, sender: setup.sender, text, clientMessageId, waitUntil: () => {} });
    };

    // A new camelCode thread's agent is made with the cap.
    const fresh = await runtimeThread();
    await fresh.orgStub.updateThreadModel(fresh.threadId, CAMEL_CODE_LLM_MODEL);
    let calls = fakeRuntime();
    expect(await sendWith(fresh, "first", "cm_cc1")).toMatchObject({ status: "accepted" });
    const create = calls.find((call) => call.method === "POST" && call.path === "/v1/agents")!;
    expect(create.body).toMatchObject({ model: CAMEL_CODE_RUNTIME_MODEL, keyScope: "hosted", thinkingLevel: "low", runLimits: { contextTokens: 262_144 } });

    // An existing camelCode thread on a previous route moves to the current one, keeping the cap.
    const existing = await runtimeThread();
    await existing.orgStub.updateThreadModel(existing.threadId, CAMEL_CODE_LLM_MODEL);
    await existing.orgStub.setThreadRuntimeAgent(existing.threadId, {
      agentId: "agt_1", model: PREVIOUS_AZURE_CAMEL_CODE_RUNTIME_MODEL, keyScope: "hosted", configured: { promptVersion: RUNTIME_PROMPT_VERSION },
    });
    calls = fakeRuntime();
    expect(await sendWith(existing, "again", "cm_cc2")).toMatchObject({ status: "accepted" });
    const moved = calls.find((call) => call.path === "/v1/agents/agt_1/configuration")!;
    expect(moved.body).toMatchObject({ model: CAMEL_CODE_RUNTIME_MODEL, thinkingLevel: "low", runLimits: { contextTokens: 262_144 } });
    expect(await existing.orgStub.getThreadRuntime(existing.threadId)).toMatchObject({ model: CAMEL_CODE_RUNTIME_MODEL });

    // Switched to another model, the cap goes.
    await existing.orgStub.updateThreadModel(existing.threadId, "opus");
    calls = fakeRuntime();
    expect(await sendWith(existing, "on opus", "cm_cc3")).toMatchObject({ status: "accepted" });
    const configure = calls.find((call) => call.path === "/v1/agents/agt_1/configuration")!;
    expect(configure.body.model).not.toBe(CAMEL_CODE_RUNTIME_MODEL);
    expect(configure.body).toHaveProperty("runLimits", null);
  });

  it("uses Pi's google provider for both the key and Flash model on self-host v1", async () => {
    const setup = await runtimeThread();
    await setup.orgStub.updateThreadModel(setup.threadId, "gemini-3.8-flash");
    const calls = fakeRuntime();
    const selfhost = {
      ...runtimeEnv,
      CF_ACCOUNT_ID: "selfhost",
      SELFHOST_AI_PROVIDER: "gemini",
      SELFHOST_AI_API_KEY: "gemini-operator-fixture",
    };
    await send(setup, "Hello", "cm_google", undefined, selfhost);
    const keyScope = `org_${setup.context.orgId}`;
    expect(calls.find(call => call.path === `/v1/key-scopes/${keyScope}/providers/google`)?.body)
      .toEqual({ apiKey: "gemini-operator-fixture" });
    expect(calls.find(call => call.path === "/v1/agents")?.body)
      .toMatchObject({ model: "google/gemini-3.8-flash", keyScope });
  });

  it("switches an existing Flash chat from OpenRouter to Gemini and rotates its key without changing models", async () => {
    const setup = await runtimeThread("v2");
    const { orgStub, context, sender, threadId } = setup;
    const hostedEnv = {
      ...runtimeEnv, WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2",
      AGENT_RUNTIME_V2_API_TOKEN: "test-key", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
    };
    const keyScope = `org_${context.orgId}`;
    const providerPath = `/v2/key-scopes/${keyScope}/providers`;
    const agentPath = `/v2/agents/chiridion-thread-${threadId}`;
    await orgStub.updateThreadModel(threadId, "gemini-3.8-flash");
    const calls = fakeRuntime({
      [`PUT ${agentPath}`]: () => Response.json({ id: "agt_flash" }),
      "POST /v2/agents/agt_flash/runs": () => Response.json({ id: crypto.randomUUID(), status: "queued" }),
    }, "https://run.camelai.com");
    const turn = async (provider: string, apiKey: string) => {
      const encrypted = await encryptCredentials({ api_key: apiKey }, hostedEnv);
      await orgStub.setLlmProviderConfig(provider, encrypted, "{}", sender.userId);
      calls.length = 0;
      expect(await send(setup, "hello", crypto.randomUUID(), undefined, hostedEnv)).toMatchObject({ status: "accepted" });
      expect(JSON.stringify(calls.filter(call => call.path.startsWith("/v2/agents/")))).not.toContain(apiKey);
      return calls.find(call => call.path === agentPath && call.method === "PUT")?.body;
    };
    expect(await turn("openrouter", "sk-or-fixture")).toMatchObject({ model: "openrouter/google/gemini-3.8-flash", keyScope });
    expect(await turn("gemini", "gemini-fixture-secret")).toMatchObject({ model: "gemini/gemini-3.8-flash", keyScope });
    expect(calls.filter(call => call.path.startsWith(providerPath))).toMatchObject([
      { method: "PUT", path: `${providerPath}/gemini`, body: { apiKey: "gemini-fixture-secret", apiStyle: "gemini" } },
      { method: "DELETE", path: `${providerPath}/openrouter` },
    ]);
    await turn("gemini", "rotated-fixture-secret");
    expect(calls.find(call => call.path === `${providerPath}/gemini`)?.body)
      .toEqual({ apiKey: "rotated-fixture-secret", apiStyle: "gemini" });
    expect(await orgStub.getThreadRuntime(threadId)).toMatchObject({ agentId: "agt_flash", model: "gemini/gemini-3.8-flash", keyScope });
  });

  it.each([null, ...PREVIOUS_CAMEL_CODE_RUNTIME_MODELS])("uses Terra for every v2 camelCode agent, moving one configured on a previous route (%s)", async (configured) => {
    const setup = await runtimeThread();
    const { orgStub, context, sender } = setup;
    const thread = await orgStub.createThread(context.workspaceId, "V2 camelCode", sender.userId);
    await orgStub.updateThreadModel(thread.id, CAMEL_CODE_LLM_MODEL);
    await orgStub.pinThreadRuntime(thread.id, null, "v2");
    if (configured) {
      await orgStub.setThreadRuntimeAgent(thread.id, {
        agentId: "agt_1", model: configured, keyScope: "hosted",
        configured: { promptVersion: RUNTIME_PROMPT_VERSION, thinkingLevel: "high" },
      });
    }
    const hostedEnv = {
      ...runtimeEnv, CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "gw-token",
      WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2", AGENT_RUNTIME_V2_API_TOKEN: "test-key",
      AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
    };
    const agentPath = `/v2/agents/chiridion-thread-${thread.id}`;
    const calls = fakeRuntime({
      // A row from before rows recorded the agent's key: camelRun says it.
      "GET /v2/agents/agt_1": () => Response.json({ id: "agt_1", key: `chiridion-thread-${thread.id}` }),
      [`PUT ${agentPath}`]: () => Response.json({ id: "agt_1" }),
      "POST /v2/agents/agt_1/runs": () => Response.json({ id: "run_1", status: "queued" }),
    }, "https://run.camelai.com");
    const row = (await orgStub.getThreadRuntime(thread.id))!;
    const result = await startRuntimeTurn(hostedEnv, {
      context: { ...context, threadId: thread.id }, row, sender, text: "hello", clientMessageId: "cm_1", waitUntil: () => {},
    });
    expect(result).toMatchObject({ status: "accepted", agentId: "agt_1" });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      ...(configured ? ["GET /v2/agents/agt_1"] : []),
      `PUT ${agentPath}`,
      "POST /v2/agents/agt_1/runs",
    ]);
    expect(calls.find((call) => call.method === "PUT")!.body).toMatchObject({
      model: CAMEL_CODE_RUNTIME_MODEL, compactThresholdTokens: CAMEL_CODE_COMPACT_THRESHOLD_TOKENS,
    });
    expect(await orgStub.getThreadRuntime(thread.id)).toMatchObject({
      agentId: "agt_1", model: CAMEL_CODE_RUNTIME_MODEL,
      configured: { agentKey: `chiridion-thread-${thread.id}`, compactThresholdTokens: CAMEL_CODE_COMPACT_THRESHOLD_TOKENS },
    });
  });

  it("caps a v2 camelCode agent's context with its compaction threshold, and lifts it when the thread leaves camelCode", async () => {
    const setup = await runtimeThread();
    const { orgStub, context, sender } = setup;
    const thread = await orgStub.createThread(context.workspaceId, "V2 camelCode cap", sender.userId);
    await orgStub.updateThreadModel(thread.id, CAMEL_CODE_LLM_MODEL);
    await orgStub.pinThreadRuntime(thread.id, null, "v2");
    const agentKey = `chiridion-thread-${thread.id}`;
    // An agent made before chiridion sent the threshold: current model and instructions, none recorded.
    await orgStub.setThreadRuntimeAgent(thread.id, {
      agentId: "agt_1", model: CAMEL_CODE_RUNTIME_MODEL, keyScope: "hosted",
      configured: { promptVersion: RUNTIME_PROMPT_VERSION, thinkingLevel: "low", agentKey },
    });
    const hostedEnv = {
      ...runtimeEnv, CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "gw-token",
      WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2", AGENT_RUNTIME_V2_API_TOKEN: "test-key",
      AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
    };
    const send = async (text: string, clientMessageId: string) => {
      const calls = fakeRuntime({
        [`PUT /v2/agents/${agentKey}`]: () => Response.json({ id: "agt_1" }),
        "POST /v2/agents/agt_1/runs": () => Response.json({ id: `run_${clientMessageId}`, status: "queued" }),
      }, "https://run.camelai.com");
      const row = (await orgStub.getThreadRuntime(thread.id))!;
      expect(await startRuntimeTurn(hostedEnv, {
        context: { ...context, threadId: thread.id }, row, sender, text, clientMessageId, waitUntil: () => {},
      })).toMatchObject({ status: "accepted", agentId: "agt_1" });
      vi.restoreAllMocks();
      return calls.find((call) => call.method === "PUT" && call.path === `/v2/agents/${agentKey}`)?.body;
    };

    // Its next send configures the threshold once, then sends go straight to the run.
    expect(await send("first", "cm_1")).toMatchObject({ model: CAMEL_CODE_RUNTIME_MODEL, compactThresholdTokens: CAMEL_CODE_COMPACT_THRESHOLD_TOKENS });
    expect((await orgStub.getThreadRuntime(thread.id))!.configured).toMatchObject({ compactThresholdTokens: CAMEL_CODE_COMPACT_THRESHOLD_TOKENS });
    expect(await send("second", "cm_2")).toBeUndefined();

    // camelRun keeps a threshold a PUT leaves out: leaving camelCode sends one it clamps to the model's own.
    await orgStub.updateThreadModel(thread.id, "opus");
    const switched = await send("on opus", "cm_3");
    expect(switched.model).not.toBe(CAMEL_CODE_RUNTIME_MODEL);
    expect(switched).toMatchObject({ compactThresholdTokens: V2_UNCAPPED_COMPACT_THRESHOLD_TOKENS });
    expect((await orgStub.getThreadRuntime(thread.id))!.configured).not.toHaveProperty("compactThresholdTokens");
    expect(await send("again on opus", "cm_4")).toBeUndefined();
  });

  it("leaves run limits alone when neither model is camelCode", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "first", "cm_nl1");
    await setup.orgStub.updateThreadModel(setup.threadId, "opus");
    const calls = fakeRuntime();
    await send(setup, "second", "cm_nl2");
    const configure = calls.find((call) => call.path === "/v1/agents/agt_1/configuration")!;
    expect(configure.body).not.toHaveProperty("runLimits");
    const create = calls.find((call) => call.method === "POST" && call.path === "/v1/agents");
    expect(create).toBeUndefined();
  });

  it("rides out a connection lost under the agent's configuration once, and nothing else", async () => {
    const setup = await runtimeThread();
    let creates = 0;
    const calls = fakeRuntime({
      "POST /v1/agents": () => {
        creates += 1;
        if (creates === 1) throw new Error("Network connection lost.");
        return Response.json({ id: "agt_1", token: "agent-token" }, { status: 201 });
      },
    });
    expect(await send(setup, "Hello after a deploy", "cm_retry")).toMatchObject({ status: "accepted", agentId: "agt_1" });
    expect(calls.filter((call) => call.method === "POST" && call.path === "/v1/agents")).toHaveLength(2);

    const other = await runtimeThread();
    let otherCreates = 0;
    fakeRuntime({
      "POST /v1/agents": () => {
        otherCreates += 1;
        throw new Error("boom");
      },
    });
    await expect(send(other, "Hello", "cm_boom")).rejects.toThrow("boom");
    expect(otherCreates).toBe(1);
  });

  it("refuses an empty message without calling the runtime", async () => {
    const setup = await runtimeThread();
    const calls = fakeRuntime();
    expect(await send(setup, "   ", "cm_x")).toMatchObject({ status: "error", error: "Empty message" });
    expect(calls).toHaveLength(0);
  });

  it("answers busy when the runtime has too many queued", async () => {
    const setup = await runtimeThread();
    fakeRuntime({ "POST /v1/agents/agt_1/prompt": () => Response.json({ error: "Too many requests queued for this agent" }, { status: 429 }) });
    expect(await send(setup, "hi", "cm_busy")).toMatchObject({ status: "busy" });
  });
});

describe("runtime thread reads and writes", () => {
  it("mints a read-only browser token for one agent, showing costs to BYOK threads", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "hi", "cm_t");
    const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
    const calls = fakeRuntime();
    const token = await mintRuntimeBrowserToken(runtimeEnv, { ...row, agentId: row.agentId! }, setup.sender.userId);
    expect(token).toEqual({ token: "abt_1", expiresAt: 1_900_000_000_000, agentId: "agt_1", url: "https://agents.test" });
    expect(calls[0].body).toMatchObject({
      ttlSeconds: 900,
      scopes: ["events", "state", "history", "inputs"],
      subject: setup.sender.userId,
    });
    expect(calls[0].body.events).toContain("message_update");
    expect(calls[0].body).not.toHaveProperty("redact");

    const hosted = fakeRuntime();
    await mintRuntimeBrowserToken(runtimeEnv, { ...row, agentId: row.agentId!, keyScope: "hosted" }, setup.sender.userId);
    expect(hosted[0].body.redact).toEqual(["usage.cost"]);
  });

  it("points the browser at chiridion's read proxy when the runtime is private (AGENT_BROWSER_URL empty: its token names no URL)", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "hi", "cm_p");
    const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
    const proxy = `/api/threads/${setup.threadId}/runtime/${setup.context.workspaceId}`;
    fakeRuntime({
      "POST /v1/agents/agt_1/browser-tokens": () => Response.json({ token: "abt_2", expiresAt: 1_900_000_000_000, agentId: "agt_1" }, { status: 201 }),
    });
    expect(await mintRuntimeBrowserToken(runtimeEnv, { ...row, agentId: row.agentId! }, setup.sender.userId, proxy))
      .toMatchObject({ token: "abt_2", url: proxy });
    // A runtime that names its URL (hosted) is read directly, whatever proxy the caller offers.
    fakeRuntime();
    expect(await mintRuntimeBrowserToken(runtimeEnv, { ...row, agentId: row.agentId! }, setup.sender.userId, proxy))
      .toMatchObject({ url: "https://agents.test" });
  });

  it("answers an input as the user, passes the runtime's refusals through, and aborts", async () => {
    const setup = await runtimeThread();
    let calls = fakeRuntime({
      "POST /v1/agents/agt_1/inputs/in_1": () => Response.json({ input: { id: "in_1" }, request: null }, { status: 202 }),
      "POST /v1/agents/agt_1/inputs/in_2": () => Response.json({ error: "The input had already settled", code: "input_already_resolved" }, { status: 409 }),
    });
    expect(await answerRuntimeInput(runtimeEnv, "agt_1", "in_1", { action: "accept", content: { answers: { Q: "A" } } }, setup.sender))
      .toMatchObject({ status: 200 });
    expect(calls[0].body).toEqual({ action: "accept", content: { answers: { Q: "A" } }, from: { id: setup.sender.userId, name: "Runtime Sender" } });
    expect(await answerRuntimeInput(runtimeEnv, "agt_1", "in_2", { action: "decline" }, setup.sender))
      .toMatchObject({ status: 409, body: { code: "input_already_resolved" } });

    calls = fakeRuntime();
    await abortRuntimeThread(runtimeEnv, "agt_1");
    expect(calls[0]).toMatchObject({ method: "POST", path: "/v1/agents/agt_1/abort" });
  });
});

describe("pinNewThreadToRuntime", () => {
  it.each([
    ["discord", true, "v2"],
    ["telegram", true, "v2"],
    ["slack", true, "v2"],
    ["discord", false, "v1"],
  ] as const)("pins a new %s thread to %s when v2Configured=%s", async (kind, v2Configured, runtimeVersion) => {
    const { context, orgStub } = await runtimeThread();
    await orgStub.setModelPickerConfig({
      use_platform_defaults: false,
      default_model: CAMEL_CODE_LLM_MODEL,
      models: [{ id: CAMEL_CODE_LLM_MODEL, added_at: Date.now() }],
    });
    const hostedEnv = {
      ...runtimeEnv,
      CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "gw-token",
      ...(v2Configured ? {
        WORKER_BASE_URL: "https://camelai.dev",
        AGENT_RUNTIME_V2_TENANT: "test-v2",
        AGENT_RUNTIME_V2_API_TOKEN: "test-key",
        AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
      } : {}),
    };
    const { threadId } = await getOrCreateChannelThread(hostedEnv as Parameters<typeof getOrCreateChannelThread>[0], {
      kind, workspaceId: context.workspaceId, orgId: context.orgId, connectionId: "integration-1",
      remoteConversationId: "conversation-1", title: "Channel chat", inbound: true,
    });
    const runtime = await orgStub.getThreadRuntime(threadId);
    expect(runtime).toMatchObject({ agentId: null });
    expect(runtime?.runtimeVersion ?? "v1").toBe(runtimeVersion);
  });

  it("pins a new thread wherever the agent runtime is configured", async () => {
    const setup = await runtimeThread();
    const thread = await setup.orgStub.createThread(setup.context.workspaceId, "Fresh", setup.sender.userId);
    const context = { ...setup.context, threadId: thread.id };
    expect(await pinNewThreadToRuntime({ ...runtimeEnv, AGENT_RUNTIME_DEFINITION: "" } as ChatEnv, context)).toBeNull();
    expect(await setup.orgStub.getThreadRuntime(thread.id)).toBeNull();

    const pinned = await pinNewThreadToRuntime(runtimeEnv, context);
    expect(pinned).toMatchObject({ threadId: thread.id, agentId: null });
    expect(await setup.orgStub.getThreadRuntime(thread.id)).toMatchObject({ threadId: thread.id });
  });

  async function customThread(baseUrl: string) {
    const setup = await runtimeThread();
    const encrypted = await encryptCredentials({ api_key: "sk-custom" }, testEnv.INTEGRATION_SECRET_KEY ?? "test-secret");
    await setup.orgStub.setLlmProviderConfig(
      "custom",
      encrypted,
      stringifyStoredLlmProviderConfig({ custom_base_url: baseUrl, custom_api: "openai-completions", custom_model_id: "house-model" }),
      setup.sender.userId,
    );
    const thread = await setup.orgStub.createThread(setup.context.workspaceId, "Custom", setup.sender.userId);
    return { setup, thread, context: { ...setup.context, threadId: thread.id } };
  }

  it("does not pin a thread whose model has no runtime route", async () => {
    // A custom endpoint the runtime cannot call (not https).
    const { setup, thread, context } = await customThread("http://llm.example.test/v1");
    expect(await pinNewThreadToRuntime({ ...runtimeEnv, AGENT_RUNTIME_DIRECT_THREADS: "1" } as ChatEnv, context)).toBeNull();
    expect(await setup.orgStub.getThreadRuntime(thread.id)).toBeNull();
  });

  it("pins a thread on the org's custom endpoint (the org scope's custom provider)", async () => {
    const { setup, thread, context } = await customThread("https://llm.example.test/v1");
    expect(await pinNewThreadToRuntime({ ...runtimeEnv, AGENT_RUNTIME_DIRECT_THREADS: "1" } as ChatEnv, context))
      .toMatchObject({ threadId: thread.id });
    expect(await setup.orgStub.getThreadRuntime(thread.id)).toMatchObject({ threadId: thread.id });
  });
});

describe("an existing agent's spend limit, and retries", () => {
  async function withLimit(limit: number | null) {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "first", "cm_first");
    const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
    await setup.orgStub.setThreadRuntimeAgent(setup.threadId, { agentId: row.agentId!, model: row.model, keyScope: row.keyScope, configured: { spendLimitUsd: limit, promptVersion: RUNTIME_PROMPT_VERSION } });
    return setup;
  }

  it("removes a spend limit an earlier release set on the agent itself", async () => {
    const setup = await withLimit(5);
    const calls = fakeRuntime();
    await send(setup, "next", "cm_idle");
    const configure = calls.find((call) => call.path.endsWith("/configuration"));
    expect(configure?.body).toMatchObject({ spendLimit: null });
    expect((await setup.orgStub.getThreadRuntime(setup.threadId))!.configured).not.toHaveProperty("spendLimitUsd");
  });

  it("changes nothing for a retried request", async () => {
    const setup = await withLimit(5);
    await setup.orgStub.updateThreadModel(setup.threadId, "opus");
    const calls = fakeRuntime({
      "GET /v1/agents/agt_1/requests/cm_retry": () => Response.json({ id: "cm_retry", method: "prompt", state: "running", fingerprint: "f" }),
    });
    expect(await send(setup, "again", "cm_retry")).toMatchObject({ status: "accepted", requestId: "cm_retry" });
    expect(calls.some((call) => call.path.endsWith("/configuration"))).toBe(false);
  });
});

describe("the usual send", () => {
  const runningRows = (setup: Awaited<ReturnType<typeof runtimeThread>>) =>
    testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(setup.context.workspaceId)).listStreamingThreadStatuses();

  it("makes one runtime call, the prompt, to an agent configured as the send needs", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "first", "cm_u1");
    const calls = fakeRuntime();
    expect(await send(setup, "second", "cm_u2")).toMatchObject({ status: "accepted" });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /v1/agents/agt_1/prompt"]);
  });

  it("marks the thread running from when the message was taken, before the prompt", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "first", "cm_m1");
    // The first turn ended.
    await testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(setup.context.workspaceId)).recordThreadStreaming(setup.threadId, false);
    let atPrompt: Awaited<ReturnType<typeof runningRows>> = [];
    fakeRuntime({
      "POST /v1/agents/agt_1/prompt": async (call) => {
        atPrompt = await runningRows(setup);
        return Response.json({ id: call.body.requestId, method: "prompt", state: "running", fingerprint: "f" }, { status: 202 });
      },
    });
    const before = Date.now();
    await send(setup, "second", "cm_m2");
    const row = atPrompt.find((status) => status.threadId === setup.threadId);
    expect(row?.startedAt).toBeGreaterThanOrEqual(before);
    expect(row?.startedAt).toBeLessThanOrEqual(Date.now());
  });

  it("takes its mark back when the prompt fails, and leaves another turn's", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "first", "cm_f1");
    const workspace = testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(setup.context.workspaceId));
    await workspace.recordThreadStreaming(setup.threadId, false);

    fakeRuntime({ "POST /v1/agents/agt_1/prompt": () => Response.json({ error: "down" }, { status: 502 }) });
    await expect(send(setup, "fails", "cm_f2")).rejects.toThrow(/HTTP 502/);
    expect((await runningRows(setup)).some((status) => status.threadId === setup.threadId)).toBe(false);

    // A retried request that had already finished starts no run to end the mark.
    fakeRuntime({ "POST /v1/agents/agt_1/prompt": (call) => Response.json({ id: call.body.requestId, method: "prompt", state: "completed", fingerprint: "f" }, { status: 202 }) });
    expect(await send(setup, "again", "cm_f1")).toMatchObject({ status: "accepted" });
    expect((await runningRows(setup)).some((status) => status.threadId === setup.threadId)).toBe(false);

    // A steer the running turn read at once completes while that turn goes on:
    // the turn's own events end the mark.
    fakeRuntime({ "POST /v1/agents/agt_1/prompt": (call) => Response.json({ id: call.body.requestId, method: "prompt", state: "completed", steeredInto: "cm_turn", steer: "accepted", fingerprint: "f" }, { status: 202 }) });
    expect(await send(setup, "steered", "cm_f4")).toMatchObject({ status: "accepted" });
    expect((await runningRows(setup)).some((status) => status.threadId === setup.threadId)).toBe(true);
    await workspace.recordThreadStreaming(setup.threadId, false);

    // Busy while another turn runs: that turn stays running, from its own start.
    const otherStart = Date.now() - 10_000;
    await workspace.recordThreadStreaming(setup.threadId, true, { startedAt: otherStart });
    fakeRuntime({ "POST /v1/agents/agt_1/prompt": () => Response.json({ error: "Too many requests queued" }, { status: 429 }) });
    expect(await send(setup, "busy", "cm_f3")).toMatchObject({ status: "busy" });
    expect(await runningRows(setup)).toEqual([expect.objectContaining({ threadId: setup.threadId, startedAt: otherStart })]);
  });

  it("sends each run the budget left now, and never reconfigures the agent for it", async () => {
    const setup = await runtimeThread();
    await setup.orgStub.setUserLlmUsageLimits(setup.sender.userId, [{ window_hours: 24, limit_usd: 5 }]);
    let calls = fakeRuntime();
    await send(setup, "first", "cm_s1");
    expect(calls.find((call) => call.path === "/v1/agents")!.body).not.toHaveProperty("spendLimit");
    expect(calls.find((call) => call.path.endsWith("/prompt"))!.body.spendLimit).toEqual({ usd: 5 });

    const usage = (threadId: string, id: string) => setup.orgStub.recordUsage({
      workspace_id: setup.context.workspaceId,
      user_id: setup.sender.userId,
      thread_id: threadId,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      billing_source: "byok",
      usage_kind: "llm",
      usage_surface: "agent",
      reported_cost_usd: 1,
      source: "agent_runtime",
      source_id: id,
    });
    // This thread spent $1, then another thread $1 of the user's budget: each next run gets what is left.
    await usage(setup.threadId, "evt_own");
    calls = fakeRuntime();
    await send(setup, "second", "cm_s2");
    expect(calls.map((call) => call.path)).toEqual(["/v1/agents/agt_1/prompt"]);
    expect(calls[0].body.spendLimit).toEqual({ usd: 4 });
    await usage(crypto.randomUUID(), "evt_other");
    calls = fakeRuntime();
    await send(setup, "third", "cm_s3");
    expect(calls.map((call) => call.path)).toEqual(["/v1/agents/agt_1/prompt"]);
    expect(calls[0].body.spendLimit).toEqual({ usd: 3 });
  });
});

describe("workspace guidance on runtime sends", () => {
  const hostedEnv = {
    ...runtimeEnv, WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2",
    AGENT_RUNTIME_V2_API_TOKEN: "test-key", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
  };

  function outage(setup: Awaited<ReturnType<typeof runtimeThread>>, baseEnv = runtimeEnv) {
    const read = vi.fn().mockRejectedValue(new Error("private RPC detail"));
    const errors = vi.fn();
    const stub = new Proxy(setup.orgStub, { get: (target, prop: keyof typeof setup.orgStub) =>
      prop === "getWorkspaceAgentGuidance" ? read : target[prop] });
    const env = { ...baseEnv, ERROR_ANALYTICS: { writeDataPoint: errors },
      ORG: { idFromName: (id: string) => id, get: () => stub } } as unknown as ChatEnv;
    return { env, errors };
  }

  it("keeps sending in an empty workspace during a guidance outage, including scheduled turns", async () => {
    const setup = await runtimeThread();
    const calls = fakeRuntime();
    await send(setup, "first", "first");
    const { env, errors } = outage(setup);
    calls.length = 0;
    const text = "/weekly-report this week";
    expect((await send(setup, text, "next", "web", env)).status).toBe("accepted");
    expect(calls.map(c => c.path)).toEqual(["/v1/agents/agt_1/prompt"]);
    expect(calls[0].body.text).toBe(text);
    expect(errors).toHaveBeenCalledOnce();
    const { threadId, workspaceId, orgId, userId } = setup.context;
    const blobs = errors.mock.calls[0][0].blobs;
    expect(blobs.slice(0, 3)).toEqual(["workspace_guidance_load_failed", "runtime_thread", "prepare"]);
    expect(blobs.slice(6, 10)).toEqual([threadId, workspaceId, orgId, userId]);
    expect(JSON.stringify(blobs)).not.toMatch(/private RPC detail|weekly-report/);
    expect(await startScheduledRuntimeTurn(env, { ...setup.context, trigger: "schedule", runId: "scheduled", message: text }))
      .toEqual({ status: "accepted" });
    expect(errors).toHaveBeenCalledTimes(2);
    expect(calls.at(-1)!.body.text).toContain("Scheduled Automation Outcome");
    expect(calls.some(c => c.method === "PATCH")).toBe(false);
  });

  it.each(["v1", "v2"] as const)("creates a %s agent with the base prompt, then repairs its guidance after recovery", async version => {
    const setup = await runtimeThread(version);
    const { context, orgStub } = setup;
    const v2 = version === "v2";
    const baseEnv = v2 ? hostedEnv : runtimeEnv;
    const { env, errors } = outage(setup, baseEnv);
    const key = `chiridion-thread-${context.threadId}`;
    const calls = fakeRuntime({
      [`PUT /v2/agents/${key}`]: () => Response.json({ id: "agt_1" }),
      "POST /v2/agents/agt_1/runs": () => Response.json({ id: "run_1", status: "queued" }),
    }, v2 ? "https://run.camelai.com" : RUNTIME);
    const row = async () => (await orgStub.getThreadRuntime(context.threadId))!;
    expect((await orgStub.setWorkspaceInstructions(context.workspaceId, "A team convention", context.userId, null)).ok).toBe(true);
    expect((await send(setup, "first", "first", "web", env)).status).toBe("accepted");
    const field = v2 ? "instructions" : "systemPromptAppend";
    const create = calls.find(c => c.path === (v2 ? `/v2/agents/${key}` : "/v1/agents"))!;
    expect(create.body[field]).toContain("# camelAI tools");
    expect(create.body[field]).not.toContain("A team convention");
    expect(await row()).toMatchObject({ configured: { workspaceGuidance: "stale" } });
    expect(errors).toHaveBeenCalledOnce();

    calls.length = 0;
    expect((await send(setup, "recover", "recover", "web", baseEnv)).status).toBe("accepted");
    const reconfigure = () => calls.find(c => v2 ? c.method === "PUT" && c.path === `/v2/agents/${key}` : c.method === "PATCH");
    expect(reconfigure()!.body[field]).toContain("A team convention");
    const recovered = await row();
    const revision = recovered.configured!.workspaceGuidance;
    expect(revision).toMatch(/^1:[a-f0-9]{16}$/);

    // A simultaneous model switch and pending prompt upgrade must preserve the installed instructions.
    await orgStub.setThreadRuntimeAgent(context.threadId, { ...recovered, agentId: recovered.agentId!,
      configured: { ...recovered.configured, promptVersion: RUNTIME_PROMPT_VERSION - 1 } });
    await orgStub.updateThreadModel(context.threadId, "opus");
    calls.length = 0;
    expect((await send(setup, "switch", "switch", "web", env)).status).toBe("accepted");
    expect(reconfigure()!.body).not.toHaveProperty(field);
    expect(await row()).toMatchObject({ configured: { promptVersion: RUNTIME_PROMPT_VERSION - 1, workspaceGuidance: revision } });
    calls.length = 0;
    expect((await send(setup, "still down", "down", "web", env)).status).toBe("accepted");
    expect(reconfigure()).toBeUndefined();
    expect((await send(setup, "upgrade", "upgrade", "web", baseEnv)).status).toBe("accepted");
    expect(reconfigure()!.body[field]).toContain("A team convention");
    expect(await row()).toMatchObject({ configured: { promptVersion: RUNTIME_PROMPT_VERSION, workspaceGuidance: revision } });
  });

  it("prewarms with the base prompt when guidance is unavailable", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    const { env } = outage(setup);
    expect(await prewarmThreadAgent(env, setup.context, setup.sender.userId)).toBe("agt_1");
    expect(await setup.orgStub.getThreadRuntime(setup.threadId)).toMatchObject({ configured: { workspaceGuidance: "stale" } });
  });

  it("promotes with the base prompt during an outage and applies guidance on the next send", async () => {
    const setup = await runtimeThread();
    const { context, orgStub, threadId } = setup;
    const legacy = (await orgStub.setThreadRuntimeAgent(threadId, { agentId: "client_old", model: null, keyScope: null }))!;
    expect((await orgStub.setWorkspaceInstructions(context.workspaceId, "Team convention", context.userId, null)).ok).toBe(true);
    const key = `/v2/agents/chiridion-thread-${threadId}-v2`;
    const calls = fakeRuntime({
      [`PUT ${key}`]: () => Response.json({ id: "agt_1" }),
      "POST /v2/agents/agt_1/runs": () => Response.json({ id: "run_1", status: "queued" }),
    }, "https://run.camelai.com");
    const { env, errors } = outage(setup, hostedEnv);
    const promoted = await ensureLegacyThreadPromotedToV2(env, context, legacy, context.userId);
    expect(promoted.configured).toMatchObject({ workspaceGuidance: "stale", migratedFromV1AgentId: "client_old" });
    expect(errors).toHaveBeenCalledOnce();
    const base = calls.find(c => c.path === key)!.body.instructions;
    expect(base).toContain("# camelAI tools");
    expect(base).not.toContain("Team convention");
    calls.length = 0;
    expect((await send(setup, "hello", "recover", "web", hostedEnv)).status).toBe("accepted");
    expect(calls.find(c => c.path === key)!.body.instructions).toContain("Team convention");
    expect((await orgStub.getThreadRuntime(threadId))?.configured?.workspaceGuidance).toMatch(/^1:/);
  });

  it("repairs promotions that install the older prompt after the newer promotion has finished", async () => {
    const setup = await runtimeThread();
    const { orgStub, context, threadId } = setup;
    const legacy = (await orgStub.setThreadRuntimeAgent(threadId, {
      agentId: "client_old", model: null, keyScope: null, configured: null,
    }))!;
    const key = `chiridion-thread-${threadId}-v2`;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let installed = "";
    const calls = fakeRuntime({
      [`PUT /v2/agents/${key}`]: async ({ body }) => {
        if (body.instructions.includes("Older convention")) {
          started.resolve();
          await finish.promise;
        }
        installed = body.instructions;
        return Response.json({ id: "agt_1" });
      },
      "POST /v2/agents/agt_1/runs": () => Response.json({ id: "run_1", status: "queued" }),
    }, "https://run.camelai.com");
    const initial = await orgStub.setWorkspaceInstructions(context.workspaceId, "Older convention", context.userId, null);
    if (!initial.ok) throw new Error(initial.message);
    const promote = () => ensureLegacyThreadPromotedToV2(hostedEnv, context, legacy, context.userId);
    const older = promote();
    await started.promise;
    try {
      expect((await orgStub.setWorkspaceInstructions(context.workspaceId, "Newer convention", context.userId, initial.value.updatedAt)).ok).toBe(true);
      await promote();
      expect(installed).toContain("Newer convention");
    } finally {
      finish.resolve();
    }
    await older;
    expect(installed).toContain("Older convention");
    expect(await orgStub.getThreadRuntime(threadId)).toMatchObject({ configured: { workspaceGuidance: "stale" } });
    calls.length = 0;
    expect((await send(setup, "repair", "repair", "web", hostedEnv)).status).toBe("accepted");
    expect(installed).toContain("Newer convention");
    expect(await orgStub.getThreadRuntime(threadId)).toMatchObject({ configured: { workspaceGuidance: expect.stringMatching(/^2:/) } });
    await send(setup, "again", "again", "web", hostedEnv);
    expect(calls.filter(c => c.path === `/v2/agents/${key}`)).toHaveLength(1);
  });

  it("repairs overlapping v2 PUTs that complete and record in different orders", async () => {
    const { orgStub, context, sender } = await runtimeThread();
    const thread = await orgStub.createThread(context.workspaceId, "Race", sender.userId);
    await orgStub.pinThreadRuntime(thread.id, null, "v2");
    const target = { ...context, threadId: thread.id };
    const v2 = { ...runtimeEnv, WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2",
      AGENT_RUNTIME_V2_API_TOKEN: "test-key", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret" };
    const oldEntered = Promise.withResolvers<void>();
    const newWritten = Promise.withResolvers<void>();
    const oldRecorded = Promise.withResolvers<void>();
    let installed = "";
    const calls = fakeRuntime({
      [`PUT /v2/agents/chiridion-thread-${thread.id}`]: async ({ body }) => {
        if (body.instructions.includes("Older convention")) {
          oldEntered.resolve();
          await newWritten.promise;
          installed = "older";
        } else if (body.instructions.includes("Newer convention")) {
          installed = "newer";
          newWritten.resolve();
          await oldRecorded.promise;
        }
        return Response.json({ id: "agt_1" });
      },
      "POST /v2/agents/agt_1/runs": () => Response.json({ id: "run_1", status: "queued" }),
    }, "https://run.camelai.com");
    async function turn() {
      const pending: Promise<unknown>[] = [];
      const result = await startRuntimeTurn(v2, { sender, context: target, row: (await orgStub.getThreadRuntime(thread.id))!,
        text: "hello", clientMessageId: crypto.randomUUID(), waitUntil: p => { pending.push(p); } });
      await Promise.all(pending);
      expect(result.status).toBe("accepted");
    }
    await turn();
    const before = await orgStub.setWorkspaceInstructions(context.workspaceId, "Older convention", sender.userId, null);
    if (!before.ok) throw new Error(before.message);
    const older = turn();
    await oldEntered.promise;
    expect((await orgStub.setWorkspaceInstructions(context.workspaceId, "Newer convention", sender.userId, before.value.updatedAt)).ok).toBe(true);
    const newer = turn();
    await older;
    oldRecorded.resolve();
    await newer;
    const revision = async () => (await orgStub.getThreadRuntime(thread.id))!.configured?.workspaceGuidance;
    expect(installed).toBe("older");
    expect(await revision()).toBe("stale");
    calls.length = 0;
    await turn();
    expect(installed).toBe("newer");
    expect(await revision()).toMatch(/^2:[a-f0-9]{16}$/);
    await turn();
    expect(calls.filter(c => c.method === "PUT")).toHaveLength(1);
  });

  it("reloads the guidance when an older snapshot reaches begin after a newer apply", async () => {
    const setup = await runtimeThread();
    const { orgStub, context, sender } = setup;
    const first = await orgStub.setWorkspaceInstructions(context.workspaceId, "Initial", sender.userId, null);
    if (!first.ok) throw new Error(first.message);
    fakeRuntime();
    await send(setup, "first", "first");
    const older = await orgStub.setWorkspaceInstructions(context.workspaceId, "Older snapshot", sender.userId, first.value.updatedAt);
    if (!older.ok) throw new Error(older.message);
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls = fakeRuntime({
      "GET /v1/agents/agt_1/requests/slow": async () => {
        ready.resolve();
        await release.promise;
        return Response.json({ error: "Unknown request" }, { status: 404 });
      },
    });
    const slow = send(setup, "/weekly-report", "slow");
    await ready.promise;
    expect((await orgStub.setWorkspaceInstructions(context.workspaceId, "Newest snapshot", sender.userId, older.value.updatedAt)).ok).toBe(true);
    expect((await orgStub.createWorkspaceSkill(context.workspaceId, {
      name: "weekly-report", description: "New skill", body: "Report weekly",
    }, sender.userId)).ok).toBe(true);
    expect((await send(setup, "other", "other")).status).toBe("accepted");
    release.resolve();
    expect((await slow).status).toBe("accepted");
    const patches = calls.filter(c => c.method === "PATCH");
    expect(patches).toHaveLength(2);
    for (const patch of patches) expect(patch.body.systemPromptAppend).toContain("<workspace_instructions>\nNewest snapshot");
    expect(calls.find(c => c.path.endsWith("/prompt") && c.body.requestId === "slow")!.body.text)
      .toContain('call `camel__read_skill({ skill: "weekly-report" })`');
    expect((await orgStub.getThreadRuntime(context.threadId))!.configured?.workspaceGuidance).toMatch(/^4:[a-f0-9]{16}$/);
  });

  it.each(["channel", "scheduled"] as const)("uses the author's skill invocation on %s turns", async surface => {
    const { orgStub, context } = await runtimeThread();
    const saved = await orgStub.createWorkspaceSkill(context.workspaceId, {
      name: "weekly-report", description: "Weekly reports", body: "Write a report.",
    }, context.userId);
    expect(saved.ok).toBe(true);
    const calls = fakeRuntime();
    for (const message of ["/weekly-report this week", "/unknown"]) {
      const result = surface === "channel"
        ? await startChannelRuntimeTurn(runtimeEnv, { ...context, channelKind: "slack", message,
          systemMessage: "<camelai system message>Reply in Slack.</camelai system message>" })
        : await startScheduledRuntimeTurn(runtimeEnv, { ...context, runId: crypto.randomUUID(), trigger: "schedule",
          message: `<camelai system message>Scheduled report fired.</camelai system message>\n\n${message}`, invocationText: message });
      expect(result?.status).toBe("accepted");
      const text = calls.filter(c => c.path.endsWith("/prompt")).at(-1)!.body.text;
      expect(text).toContain(surface === "channel" ? "Reply in Slack." : "Scheduled Automation Outcome");
      expect(text).toContain(message);
      const readSkill = 'call `camel__read_skill({ skill: "weekly-report" })`';
      if (message.startsWith("/weekly-report")) expect(text).toContain(readSkill);
      else expect(text).not.toContain("The user started this message with /");
    }
  });

  it.each(["v1", "v2"] as const)("applies, refreshes, and removes the prompt on %s and invokes only local skills", async version => {
    const { orgStub, context, sender } = await runtimeThread();
    const workspace = context.workspaceId;
    const other = await createWorkspace(testEnv, context.orgId, "Other team", sender.userId);
    const thread = await orgStub.createThread(workspace, "Guidance", sender.userId);
    const v2 = version === "v2";
    const agentKey = `chiridion-thread-${thread.id}`;
    await orgStub.pinThreadRuntime(thread.id, null, version);
    const targetEnv = v2 ? {
      ...runtimeEnv, WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2",
      AGENT_RUNTIME_V2_API_TOKEN: "test-key", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
    } : runtimeEnv;
    const calls = fakeRuntime({
      [`PUT /v2/agents/${agentKey}`]: () => Response.json({ id: "agt_1" }),
      "POST /v2/agents/agt_1/runs": () => Response.json({ id: "run_1", status: "queued" }),
    }, v2 ? "https://run.camelai.com" : RUNTIME);
    const row = async () => (await orgStub.getThreadRuntime(thread.id))!;
    async function turn(text: string) {
      calls.length = 0;
      const pending: Promise<unknown>[] = [];
      expect(await startRuntimeTurn(targetEnv, {
        context: { ...context, threadId: thread.id }, row: await row(), sender, text,
        clientMessageId: crypto.randomUUID(), waitUntil: p => { pending.push(p); },
      })).toMatchObject({ status: "accepted" });
      await Promise.all(pending);
      const configure = calls.find(call => call.path === (v2 ? `/v2/agents/${agentKey}` : "/v1/agents") || call.path.endsWith("/configuration"));
      const prompt = calls.find(call => call.path.endsWith(v2 ? "/runs" : "/prompt"))!;
      return { method: configure?.method, instructions: v2 ? configure?.body.instructions : configure?.body.systemPromptAppend, text: v2 ? prompt.body.prompt : prompt.body.text };
    }

    const input = { name: "weekly-report", description: "Team report description.", body: "Team body marker." };
    const skill = await orgStub.createWorkspaceSkill(workspace, input, sender.userId);
    const onlyOther = await orgStub.createWorkspaceSkill(other.id, { ...input, name: "other-team" }, sender.userId);
    const instructions = await orgStub.setWorkspaceInstructions(workspace, "First team convention.", sender.userId, null);
    if (!skill.ok || !onlyOther.ok || !instructions.ok) throw new Error("Could not seed workspace guidance");
    const first = await turn("/weekly-report do X");
    expect(first.method).toBe(v2 ? "PUT" : "POST");
    expect(first.instructions).toContain("<workspace_instructions>\nFirst team convention.");
    expect(first.instructions).toContain('- weekly-report — Team report description.');
    expect(first.instructions).not.toContain(input.body);
    expect(first.text).toBe([
      "/weekly-report do X", "", "<camelai system message>",
      'The user started this message with /weekly-report, a skill written by this workspace\'s members. Before doing anything else, call `camel__read_skill({ skill: "weekly-report" })` and follow it for this request. The rest of the message, if any, is the input for the skill.',
      "</camelai system message>",
    ].join("\n"));
    expect(stripSystemMessageTagsOnly(first.text)).toBe("/weekly-report do X");
    const firstRevision = (await row()).configured?.workspaceGuidance;
    expect(firstRevision).toMatch(/^2:[a-f0-9]{16}$/);
    const edited = await orgStub.updateWorkspaceSkill(workspace, skill.value.id, { ...input, body: "Revised body." }, sender.userId, skill.value.updatedAt);
    expect(edited.ok).toBe(true);
    expect(await turn("/other-team do X")).toEqual({ method: undefined, instructions: undefined, text: "/other-team do X" });

    const revised = await orgStub.setWorkspaceInstructions(workspace, "Second team convention.", sender.userId, instructions.value.updatedAt);
    if (!revised.ok) throw new Error(revised.message);
    const second = await turn("/unknown");
    expect(second.method).toBe(v2 ? "PUT" : "PATCH");
    expect(second.instructions).toContain("Second team convention.");
    expect(second.instructions).not.toContain("First team convention.");
    expect(second.text).toBe("/unknown");
    expect((await row()).configured?.workspaceGuidance).not.toBe(firstRevision);

    expect((await orgStub.deleteWorkspaceSkill(workspace, skill.value.id, sender.userId)).ok).toBe(true);
    expect((await orgStub.setWorkspaceInstructions(workspace, "", sender.userId, revised.value.updatedAt)).ok).toBe(true);
    const cleared = await turn("/weekly-report");
    expect(cleared.method).toBe(v2 ? "PUT" : "PATCH");
    expect(cleared.instructions).not.toMatch(/<workspace_(instructions|skills)>/);
    expect(cleared.text).toBe("/weekly-report");
    expect((await row()).configured?.workspaceGuidance).toMatch(/^5:[a-f0-9]{16}$/);
    expect((await turn("again")).method).toBeUndefined();
  });
});

describe("the runtime prompt's two filesystems", () => {
  it("tells the model /workspace is this thread's scratch and camelAI's workspace is durable, without forbidding fs", async () => {
    const setup = await runtimeThread();
    const calls = fakeRuntime();
    await send(setup, "hello", "cm_prompt");
    const append: string = calls.find((call) => call.path === "/v1/agents")!.body.systemPromptAppend;
    expect(append).toContain("/workspace is this conversation's scratch space");
    expect(append).toContain("fs in js_exec");
    // On v1 codemode reads /workspace with tools.read.
    expect(append).toContain("Your code tool is `codemode` (`js_exec` on older runtimes)");
    expect(append).toContain("tools.read and tools.write in codemode");
    expect(append).toContain("tools.read with offset and length in codemode, fs.readFile in js_exec");
    expect(append).toContain("only when the user asks");
    expect(append).toContain("camel__import_file");
    expect(append).toContain("/workspace/tool-results/");
    expect(append).not.toMatch(/not fs\b/);
    expect(RUNTIME_PROMPT_VERSION).toBe(11);
    expect(append).not.toContain("save_workspace_skill");
    expect(append).toContain("web_search, ask_human, and human-interactive tools");
    expect(append).toContain("`codemode` has no default 30-second timeout");
    expect(await setup.orgStub.getThreadRuntime(setup.threadId)).toMatchObject({ configured: { promptVersion: RUNTIME_PROMPT_VERSION } });
  });

  it("sends the prompt again, once, to an agent configured with an earlier version", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "first", "cm_p1");
    const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
    await setup.orgStub.setThreadRuntimeAgent(setup.threadId, { agentId: row.agentId!, model: row.model, keyScope: row.keyScope, configured: { thinkingLevel: "medium", spendLimitUsd: null } });
    let calls = fakeRuntime();
    await send(setup, "second", "cm_p2");
    const configure = calls.find((call) => call.path.endsWith("/configuration"))!;
    expect(configure.body.systemPromptAppend).toContain("/workspace is this conversation's scratch space");
    expect(configure.body).not.toHaveProperty("model");
    calls = fakeRuntime();
    await send(setup, "third", "cm_p3");
    expect(calls.some((call) => call.path.endsWith("/configuration"))).toBe(false);
  });
});

describe("threadScratchVolume", () => {
  it("finds the agent's /workspace volume once, then keeps it on the thread's row", async () => {
    const setup = await runtimeThread();
    fakeRuntime();
    await send(setup, "hi", "cm_vol");
    let calls = fakeRuntime({
      "GET /v1/agents/agt_1": () => Response.json({ id: "agt_1", mounts: [{ volumeId: "vol_scratch", path: "/workspace", mode: "rw" }] }),
    });
    const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
    // The mount lookup began with the old row before the workspace guidance changed.
    expect((await setup.orgStub.setWorkspaceInstructions(setup.context.workspaceId, "new", setup.sender.userId, null)).ok).toBe(true);
    await send(setup, "refresh", "refresh");
    expect(await threadScratchVolume(runtimeEnv, setup.context, row)).toBe("vol_scratch");
    expect(calls.filter((call) => call.path === "/v1/agents/agt_1")).toHaveLength(1);
    const saved = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
    expect(saved.configured).toMatchObject({ scratchVolumeId: "vol_scratch", promptVersion: RUNTIME_PROMPT_VERSION, workspaceGuidance: expect.stringMatching(/^1:/) });
    calls = fakeRuntime();
    expect(await threadScratchVolume(runtimeEnv, setup.context, saved)).toBe("vol_scratch");
    expect(calls).toHaveLength(0);
  });

  it("has none before the agent exists", async () => {
    const setup = await runtimeThread();
    const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
    expect(await threadScratchVolume(runtimeEnv, setup.context, row)).toBeNull();
  });
});

describe("uploads attached to the runtime message", () => {
  async function upload(setup: Awaited<ReturnType<typeof runtimeThread>>, filename: string, body: string, contentType: string) {
    await testEnv.R2_BUCKET.put(buildWorkspaceScopedR2Key(setup.context.orgId, setup.context.workspaceId, `user-uploads/${filename}`), body, { httpMetadata: { contentType } });
  }
  const uploadRoute = (call: Call) => call.method === "PUT" && call.path.includes("/uploads/");
  const hostedEnv = {
    ...runtimeEnv, WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2",
    AGENT_RUNTIME_V2_API_TOKEN: "test-key", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
  };

  async function attachmentReader(file: () => Response, images = hostedEnv.IMAGES) {
    const { context, orgStub } = await runtimeThread("v2");
    await orgStub.setThreadRuntimeAgent(context.threadId, {
      agentId: "agt_upload", runtimeVersion: "v2", model: null, keyScope: null,
    });
    const calls = fakeRuntime({
      "GET /v2/agents/agt_upload": () => Response.json({ repoId: "repo_upload", branch: "main" }),
      "GET /v2/repos/repo_upload/files": file,
    }, "https://run.camelai.com");
    const read = (path: string, props: Partial<typeof context> = {}) =>
      new codeMode.CodeModeToolsExecutor({ ...hostedEnv, IMAGES: images }, { props: { ...context, ...props } } as never)
        .callTool("read", { location: "r2", path });
    return { context, calls, read };
  }

  it.each([
    ["pasted-text-1790000000000-ab12cd.txt", "text/plain", "first line\nsecond line ☕", "1-pasted-text.txt"],
    ["report-1790000000001-ef34gh.csv", "text/csv", "item,count\nbooks,7", "1-report.csv"],
  ])("reads both the prompt and v2 Workspace attachment paths for %s", async (filename, type, text, stagedName) => {
    const setup = await runtimeThread("v2");
    await upload(setup, filename, text, type);
    const repo = { repoId: "repo_upload", branch: "refs/heads/thread" };
    const commit = "a".repeat(64);
    const files = new Map<string, Uint8Array>();
    const calls = fakeRuntime({
      [`PUT /v2/agents/chiridion-thread-${setup.threadId}`]: () => Response.json({ id: "agt_upload" }),
      "PUT /v2/agents/agt_upload/repo": () => Response.json(repo),
      "POST /v2/repos/repo_upload/write": ({ body }) => {
        for (const file of body.puts) files.set(file.path, Buffer.from(file.base64, "base64"));
        return Response.json({ commit });
      },
      "POST /v2/agents/agt_upload/runs": () => Response.json({ id: "run_1", status: "queued" }),
      "GET /v2/agents/agt_upload": () => Response.json(repo),
      "GET /v2/repos/repo_upload/files": ({ path }) => {
        const query = new URL(path, RUNTIME).searchParams;
        const bytes = files.get(query.get("path")!);
        if (query.get("at") !== repo.branch || !bytes) return Response.json({}, { status: 404 });
        return Response.json({ commit, size: bytes.byteLength, content: new TextDecoder().decode(bytes), base64: null });
      },
    }, "https://run.camelai.com");
    const message = appendUserUploadReferences("Read this", [`uploads/${filename}`]);
    expect(await send(setup, message, "client_123", undefined, hostedEnv)).toMatchObject({ status: "accepted" });
    const { prompt, files: attached } = calls.find(call => call.path.endsWith("/runs"))!.body;
    const original = parseUploadRefs(prompt).refs[0].mountPath;
    expect(original).toBe(`uploads/${filename}`);
    // camelRun appends each files[].path to the prompt as "Workspace attachment".
    expect(attached).toEqual([{ path: `uploads/client_123/${stagedName}`, contentType: type, commit }]);
    const tools = new codeMode.CodeModeToolsExecutor(hostedEnv, { props: setup.context } as never);
    for (const path of [original, attached[0].path]) {
      const details = path === original
        ? { publicUrl: `/api/workspaces/${setup.context.workspaceId}/${path}` }
        : { publicUrl: null, source: "workspace_attachment" };
      await expect(tools.callTool("read", { location: "r2", path })).resolves.toMatchObject({ text, details });
      await expect(tools.callTool("read", { location: "r2", path, offset: 2, limit: 1 }))
        .resolves.toMatchObject({ text: text.split("\n")[1] });
    }
    expect(prompt).toContain('tools.camel__read({ location: "r2", path })');
    expect(prompt).toContain("Workspace attachment");
    expect(stripSystemMessageTagsOnly(prompt)).toBe(message);
  });

  it("only checks this thread's v2 repo for missing attachment paths and prefers real R2 objects", async () => {
    const { context, calls, read } = await attachmentReader(() => Response.json({}, { status: 404 }));
    const staged = "uploads/client_123/1-notes.txt";
    await expect(read(staged, { workspaceId: "another" })).rejects.toThrow("R2 object not found");
    await expect(read(staged, { threadId: undefined })).rejects.toThrow("R2 object not found");
    for (const path of ["uploads/notes.txt", "uploads/client_123/notes.txt", "outputs/client_123/1-notes.txt"]) {
      await expect(read(path)).rejects.toThrow("R2 object not found");
    }
    await expect(read("uploads/../1-notes.txt")).rejects.toThrow("segments");
    expect(calls).toHaveLength(0);
    await expect(read(staged)).rejects.toThrow("R2 object not found");
    expect(calls.map(call => call.path.split("?")[0])).toEqual(["/v2/agents/agt_upload", "/v2/repos/repo_upload/files"]);
    calls.length = 0;
    await testEnv.R2_BUCKET.put(buildWorkspaceScopedR2Key(context.orgId, context.workspaceId, "user-uploads/client_123/1-notes.txt"), "R2 wins");
    await expect(read(staged)).resolves.toMatchObject({ text: "R2 wins" });
    expect(calls).toHaveLength(0);
  });

  it("reads a staged JPEG and retries inline processing without downloading it again", async () => {
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0xff, 0xd9]);
    const base64 = bytes.toString("base64");
    const inputs: string[] = [];
    const images = {
      input: (stream: ReadableStream) => ({
        transform: () => ({
          output: async () => {
            inputs.push(Buffer.from(await new Response(stream).arrayBuffer()).toString("base64"));
            if (inputs.length === 1) throw new Error("Try a smaller size");
            return { image: () => new Response(base64).body, contentType: () => "image/jpeg" };
          },
        }),
      }),
    } as unknown as ImagesBinding;
    const { calls, read } = await attachmentReader(() => Response.json({ size: bytes.length, content: null, base64 }), images);
    const path = "uploads/initial_123/2-screenshot.jpg";
    await expect(read(path)).resolves.toMatchObject({
      content: [{ type: "text" }, { type: "image", mimeType: "image/jpeg", data: base64 }],
      details: { path, publicUrl: null, source: "workspace_attachment" },
    });
    expect(inputs).toEqual([base64, base64]);
    expect(calls.filter(call => call.path.includes("/files?"))).toHaveLength(1);
  });

  it("streams the message's uploads from R2 to the agent and attaches them, keeping the R2 reference in the text", async () => {
    const setup = await runtimeThread();
    await upload(setup, "q3-1790000000000-ab12cd.pdf", "%PDF-1.7", "application/pdf");
    await upload(setup, "chart-1790000000001-ef34gh.png", "png-bytes", "image/png");
    const calls = fakeRuntime();
    const text = "Compare these (user uploaded file to uploads/q3-1790000000000-ab12cd.pdf) (user uploaded file to uploads/chart-1790000000001-ef34gh.png)";
    const result = await send(setup, text, "cm_up");
    expect(result).toMatchObject({ status: "accepted" });
    const uploads = calls.filter(uploadRoute);
    expect(uploads.map((call) => call.path)).toEqual([
      "/v1/agents/agt_1/uploads/cm_up/q3.pdf",
      "/v1/agents/agt_1/uploads/cm_up/chart.png",
    ]);
    expect(uploads[0].headers.get("content-type")).toBe("application/pdf");
    expect(uploads[0].raw).toBe("%PDF-1.7");
    // The agent exists before its uploads, and they come before the message.
    const order = calls.map((call) => call.path);
    expect(order.indexOf("/v1/agents")).toBeLessThan(order.indexOf(uploads[0].path));
    expect(order.indexOf(uploads[1].path)).toBeLessThan(order.findIndex((path) => path.endsWith("/prompt")));
    const prompt = calls.find((call) => call.path.endsWith("/prompt"))!;
    expect(prompt.body.files).toEqual([{ path: "/workspace/uploads/cm_up/q3.pdf" }, { path: "/workspace/uploads/cm_up/chart.png" }]);
    expect(prompt.body.text).toContain("(user uploaded file to uploads/q3-1790000000000-ab12cd.pdf)");
  });

  it("leaves out unsafe, missing and failed uploads, and still sends the message", async () => {
    const setup = await runtimeThread();
    await upload(setup, "tool-1790000000000-ab12cd.exe", "MZ", "application/octet-stream");
    const calls = fakeRuntime({
      "PUT /v1/agents/agt_1/uploads/cm_bad/notes.txt": () => Response.json({ error: "boom" }, { status: 500 }),
    });
    await upload(setup, "notes-1790000000002-zz99yy.txt", "hi", "text/plain");
    const text = "(user uploaded file to uploads/tool-1790000000000-ab12cd.exe) (user uploaded file to uploads/gone-1790000000003-aa11bb.csv) (user uploaded file to uploads/notes-1790000000002-zz99yy.txt)";
    expect(await send(setup, text, "cm_bad")).toMatchObject({ status: "accepted" });
    expect(calls.filter(uploadRoute).map((call) => call.path)).toEqual(["/v1/agents/agt_1/uploads/cm_bad/notes.txt"]);
    const prompt = calls.find((call) => call.path.endsWith("/prompt"))!;
    expect(prompt.body).not.toHaveProperty("files");
  });
});

describe("sends while the runtime rolls its tasks", () => {
  it("retries a prompt a shutting-down node refused, then accepts it", async () => {
    const setup = await runtimeThread();
    let refusals = 0;
    const calls = fakeRuntime({
      "POST /v1/agents/agt_1/prompt": (call) => refusals++ < 2
        ? Response.json({ error: "This node is shutting down; retry", code: "UNAVAILABLE" }, { status: 503, headers: { "Retry-After": "1" } })
        : Response.json({ id: call.body.requestId, method: "prompt", state: "running", fingerprint: "f" }, { status: 202 }),
    });
    const result = await send(setup, "Hello during a deploy", "cm_deploy");
    expect(result).toMatchObject({ status: "accepted", requestId: "cm_deploy" });
    expect(calls.filter((call) => call.path === "/v1/agents/agt_1/prompt")).toHaveLength(3);
  });

  it("gives up after three refusals, so the browser gets its 503", async () => {
    const setup = await runtimeThread();
    const calls = fakeRuntime({
      "POST /v1/agents/agt_1/prompt": () => Response.json({ error: "This node is shutting down; retry", code: "UNAVAILABLE" }, { status: 503 }),
    });
    await expect(send(setup, "Hello", "cm_down")).rejects.toMatchObject({ status: 503 });
    expect(calls.filter((call) => call.path === "/v1/agents/agt_1/prompt")).toHaveLength(3);
  });

  it("does not retry other errors", async () => {
    const setup = await runtimeThread();
    const calls = fakeRuntime({
      "POST /v1/agents/agt_1/prompt": () => Response.json({ error: "boom", code: "INTERNAL" }, { status: 500 }),
    });
    await expect(send(setup, "Hello", "cm_500")).rejects.toMatchObject({ status: 500 });
    expect(calls.filter((call) => call.path === "/v1/agents/agt_1/prompt")).toHaveLength(1);
  });

  it("remembers an agent's thread once, not on every send", async () => {
    const setup = await runtimeThread();
    const agentId = `agt_${crypto.randomUUID()}`;
    fakeRuntime({
      "POST /v1/agents": () => Response.json({ id: agentId, token: "agent-token" }, { status: 201 }),
      [`POST /v1/agents/${agentId}/prompt`]: (call) => Response.json({ id: call.body.requestId, method: "prompt", state: "running", fingerprint: "f" }, { status: 202 }),
    });
    const puts = vi.spyOn(runtimeEnv.APP_KV, "put");
    await send(setup, "one", "cm_a");
    await send(setup, "two", "cm_b");
    await send(setup, "two", "cm_b");
    expect(puts.mock.calls.filter(([key]) => key === runtimeAgentThreadKey(agentId))).toHaveLength(1);
    expect(await testEnv.APP_KV.get(runtimeAgentThreadKey(agentId), "json")).toMatchObject({ thread: setup.threadId });
  });
});


describe("runtime seed request options", () => {
  it("forwards history paging, optional maxBytes and the abort signal", async () => {
    const signal = AbortSignal.timeout(8_000);
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [], next: null }));
    await runtimeHistoryPage(runtimeEnv, "agent/id", { limit: 50, before: 123, maxBytes: 1_000_000, signal });
    expect(fetcher).toHaveBeenCalledWith(
      `${RUNTIME}/v1/agents/agent%2Fid/history?limit=50&before=123&maxBytes=1000000`,
      expect.objectContaining({ signal }),
    );
    await runtimeHistoryPage(runtimeEnv, "agent");
    expect(String(fetcher.mock.calls[1][0])).not.toContain("maxBytes");
  });

  it("forwards the seed token request abort signal", async () => {
    const signal = AbortSignal.timeout(8_000);
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ token: "t", expiresAt: 1 }));
    await mintRuntimeBrowserToken(runtimeEnv, { agentId: "agent", keyScope: null } as never, "u", undefined, signal);
    expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("/browser-tokens"), expect.objectContaining({ signal }));
  });
});

describe("a v1 thread promoted to camelRun v2", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["open", "send", "schedule"])("uses native Gemini on first %s with only v2 configured", async surface => {
    const setup = await runtimeThread();
    const { orgStub, context, sender, threadId } = setup;
    const hostedEnv = {
      ...runtimeEnv, WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2",
      AGENT_RUNTIME_V2_API_TOKEN: "test-key", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
      AGENT_RUNTIME_URL: undefined, AGENT_RUNTIME_API_TOKEN: undefined,
    };
    const encrypted = await encryptCredentials({ api_key: "gemini-fixture" }, hostedEnv);
    await orgStub.setLlmProviderConfig("gemini", encrypted, "{}", sender.userId);
    await orgStub.updateThreadModel(threadId, "gemini-3.8-flash");
    await orgStub.setThreadRuntimeAgent(threadId, {
      agentId: "client_before", model: "openrouter/google/gemini-3.8-flash", keyScope: "hosted", configured: {},
    });
    const row = (await orgStub.getThreadRuntime(threadId))!;
    const calls = fakeRuntime({
      [`PUT /v2/agents/chiridion-thread-${threadId}-v2`]: () => Response.json({ id: "agt_promoted" }),
      "GET /v2/agents/agt_promoted": () => Response.json({ id: "agt_promoted", activeRunId: null }),
      "POST /v2/agents/agt_promoted/runs": () => Response.json({ id: "run", status: "queued" }),
    }, "https://run.camelai.com");
    const target = { model: "gemini/gemini-3.8-flash", keyScope: `org_${context.orgId}` };
    if (surface === "open") {
      expect(await ensureLegacyThreadPromotedToV2(hostedEnv, context, row, sender.userId)).toMatchObject(target);
    } else {
      const result = surface === "schedule"
        ? await startScheduledRuntimeTurn(hostedEnv, { ...context, runId: "scheduled", message: "hello", trigger: "schedule" })
        : await send(setup, "hello", "cm_promote", undefined, hostedEnv);
      expect(result).toMatchObject({ status: "accepted" });
      expect(calls.find(c => c.path.endsWith("/providers/gemini"))?.body)
        .toEqual({ apiStyle: "gemini", apiKey: "gemini-fixture" });
      expect(calls.find(c => c.path.endsWith("/runs"))?.body).toMatchObject({ keyScope: target.keyScope });
    }
    expect(calls.find(call => call.path.startsWith("/v2/agents/"))?.body).toMatchObject(target);
  });

  it("gets a v2 agent under its -v2 key, seeded from what ChatThreadDO holds, and a row that says so", async () => {
    const { userId } = await createUser(testEnv, `promote-${crypto.randomUUID()}@example.com`, "password", "Promoted");
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Promote Org", userId);
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    expect((await orgStub.setWorkspaceInstructions(defaultWorkspaceId, "Promotion convention.", userId, null)).ok).toBe(true);
    const thread = await orgStub.createThread(defaultWorkspaceId as string, "Old v1 thread", userId);
    await orgStub.setThreadRuntimeAgent(thread.id, { agentId: "client_old", model: CAMEL_CODE_RUNTIME_MODEL, keyScope: "hosted", configured: { thinkingLevel: "low", promptVersion: RUNTIME_PROMPT_VERSION } });
    const hostedEnv = {
      ...runtimeEnv, CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "gw-token",
      WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2", AGENT_RUNTIME_V2_API_TOKEN: "test-key",
      AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret",
    } as ChatEnv;
    const calls = fakeRuntime({
      [`PUT /v2/agents/chiridion-thread-${thread.id}-v2`]: () => Response.json({ id: "agt_promoted" }),
    }, "https://run.camelai.com");
    const context = { orgId: org.id, workspaceId: defaultWorkspaceId as string, threadId: thread.id, userId, userName: null, userEmail: null };
    const row = (await orgStub.getThreadRuntime(thread.id))!;
    expect(row.runtimeVersion).toBeUndefined();
    const promoted = await ensureLegacyThreadPromotedToV2(hostedEnv, context, row, userId);
    expect(promoted).toMatchObject({ runtimeVersion: "v2", agentId: "agt_promoted" });
    // The DO never held this thread: nothing to seed, and the row says so (the repair skips it).
    expect(promoted.configured).toMatchObject({
      agentKey: `chiridion-thread-${thread.id}-v2`,
      migratedFromV1AgentId: "client_old",
      workspaceGuidance: expect.stringMatching(/^1:[a-f0-9]{16}$/),
      historySeed: { status: "empty" },
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([`PUT /v2/agents/chiridion-thread-${thread.id}-v2`]);
    expect(calls[0].body.instructions).toContain("<workspace_instructions>\nPromotion convention.");
    expect(await orgStub.getThreadRuntime(thread.id)).toMatchObject({ runtimeVersion: "v2", agentId: "agt_promoted" });
  });
});
