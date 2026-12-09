/**
 * Sends to threads that run directly on the hosted agent runtime
 * (plans/runtime-threads-direct.md §4.2), against a real OrgDO and a fake
 * runtime tenant API.
 *
 * Run with: bun run test:workers
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { encryptCredentials } from "../../../src/lib/integration-crypto";
import { stringifyStoredLlmProviderConfig } from "../../../src/lib/llm-provider-config";
import { buildWorkspaceScopedR2Key } from "../../../src/lib/workspace-r2-paths";
import { WorkspaceFilesystemClient } from "../src/workspace-filesystem-do";
import type { ChatEnv } from "../src/chat-thread/types";
import { RUNTIME_PROMPT_VERSION } from "../src/agent-runtime/runtime-prompt";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";
import {
  CAMEL_CODE_COMPACT_THRESHOLD_TOKENS,
  CAMEL_CODE_RUNTIME_MODEL,
  PREVIOUS_CAMEL_CODE_RUNTIME_MODELS,
  PREVIOUS_AZURE_CAMEL_CODE_RUNTIME_MODEL,
  V2_UNCAPPED_COMPACT_THRESHOLD_TOKENS,
} from "../src/agent-runtime/model-routes";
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
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const RUNTIME = "https://runtime.test";
const runtimeEnv = {
  ...(env as unknown as ChatEnv),
  AGENT_RUNTIME_URL: RUNTIME,
  AGENT_RUNTIME_API_TOKEN: "operator-token",
  AGENT_RUNTIME_TENANT: "chiridion-test",
  AGENT_RUNTIME_DEFINITION: "def_test",
} as ChatEnv;

const v2EditEnv = { ...runtimeEnv, WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "test-v2",
  AGENT_RUNTIME_V2_API_TOKEN: "test-key", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-secret" };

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

async function send(setup: Awaited<ReturnType<typeof runtimeThread>>, text: string, clientMessageId: string, source?: string, sendEnv = runtimeEnv) {
  const pending: Promise<unknown>[] = [];
  const row = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
  const result = await startRuntimeTurn(sendEnv, {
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

  it("delivers only edits made after thread creation on a prewarmed first send and pins retries", async () => {
    const setup = await runtimeThread();
    const fs = new WorkspaceFilesystemClient(runtimeEnv, setup.context.workspaceId);
    const project = await fs.createProject({ name: "my-app", description: "Project with user edits" });
    const edit = { projectId: project.id, projectName: project.name, path: "/old", userId: setup.sender.userId };
    const old = await fs.recordUserCodeEdit(edit);
    const recent = await fs.recordUserCodeEdit({ ...edit, path: "/first.ts" });
    const thread = (await setup.orgStub.getThread(setup.threadId))!;
    const stub = runtimeEnv.WORKSPACE_FS.get(runtimeEnv.WORKSPACE_FS.idFromName(setup.context.workspaceId));
    await runInDurableObject(stub, async (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE user_code_edits SET at = ? WHERE seq = ?", thread.created_at - 1, old.seq);
      sql.exec("UPDATE user_code_edits SET at = ? WHERE seq = ?", thread.created_at + 1, recent.seq);
    });
    const first = fakeRuntime({ "POST /v1/agents": () => Response.json({ id: "agt_code_edits" }, { status: 201 }) });
    expect(await prewarmThreadAgent(runtimeEnv, setup.context, setup.sender.userId)).toBe("agt_code_edits");
    expect(await send(setup, "hello", "cm_first")).toMatchObject({ status: "accepted" });
    const firstText = first.find(call => call.path.endsWith("/prompt"))?.body.text;
    expect(firstText).toContain('project "my-app": "first.ts".');
    expect(firstText).not.toContain('"old"');
    const read = () => fs.readUserCodeEditsForThread({ threadId: setup.threadId, threadCreatedAt: thread.created_at });
    expect((await read()).edits).toEqual([]);
    await fs.recordUserCodeEdit({ ...edit, path: "/src/App.tsx" });
    const busy = fakeRuntime({ "POST /v1/agents/agt_code_edits/prompt": () => Response.json({ error: "busy" }, { status: 429 }) });
    expect(await send(setup, "again", "cm_busy")).toMatchObject({ status: "busy" });
    expect((await read()).edits).toHaveLength(1);
    await fs.recordUserCodeEdit({ ...edit, path: "/next.ts" });
    const originalText = busy.find(call => call.path.endsWith("/prompt"))?.body.text;
    expect(originalText).toContain("again\n\n<camelai system message>Since your last turn, the user edited these project files themselves in the Code view: project \"my-app\": \"src/App.tsx\".");
    const retry = fakeRuntime();
    expect(await send(setup, "again", "cm_busy")).toMatchObject({ status: "accepted" });
    expect(retry.find(call => call.path.endsWith("/prompt"))?.body.text).toBe(originalText);
    expect((await read()).edits.map(edit => edit.path)).toEqual(["/next.ts"]);
    const next = fakeRuntime();
    expect(await send(setup, "next", "cm_next")).toMatchObject({ status: "accepted" });
    expect(next.find(call => call.path.endsWith("/prompt"))?.body.text).toContain("Code view: project \"my-app\": \"next.ts\".");
    expect((await read()).edits).toEqual([]);
  });

  it("keeps fresh edits for the next message when v2 returns an old run, then acknowledges the new run", async () => {
    const setup = await runtimeThread("v2");
    const fs = new WorkspaceFilesystemClient(runtimeEnv, setup.context.workspaceId);
    const project = await fs.createProject({ name: "demo", description: "Edited project" });
    const edit = { projectId: project.id, projectName: project.name, userId: setup.sender.userId };
    const pinned = await fs.recordUserCodeEdit({ ...edit, path: "/first" });
    const ack = vi.spyOn(WorkspaceFilesystemClient.prototype, "ackUserCodeEdits");
    const calls = fakeRuntime({
      [`PUT /v2/agents/chiridion-thread-${setup.threadId}`]: () => Response.json({ id: "agt_edits" }),
      "POST /v2/agents/agt_edits/runs": ({ body }) => Response.json({
        id: body.idempotencyKey, status: "completed",
        startedAt: body.idempotencyKey === "new" ? Date.now() : Date.now() - 60_000,
      }),
    }, "https://run.camelai.com");
    const turn = (id: string) => send(setup, "hello", id, undefined, v2EditEnv);
    expect(await turn("expired")).toMatchObject({ status: "accepted" });
    expect(ack).not.toHaveBeenCalled();
    // Even another retry that sees the freshly re-pinned receipt cannot consume it.
    expect(await turn("expired")).toMatchObject({ status: "accepted" });
    ack.mockClear();
    expect(await turn("new")).toMatchObject({ status: "accepted" });
    expect(calls.filter(call => call.path.endsWith("/runs")).at(-1)?.body.prompt).toContain('"first"');
    expect(ack).toHaveBeenCalledExactlyOnceWith({ threadId: setup.threadId, clientMessageId: "new", seq: pinned.seq, runStartedAt: expect.any(Number) });
  });

  it("acknowledges only the replayed receipt's pinned sequence on v2 deduplication", async () => {
    const setup = await runtimeThread("v2");
    const fs = new WorkspaceFilesystemClient(runtimeEnv, setup.context.workspaceId);
    const project = await fs.createProject({ name: "demo", description: "Edited project" });
    const edit = { projectId: project.id, projectName: project.name, userId: setup.sender.userId };
    const pinned = await fs.recordUserCodeEdit({ ...edit, path: "/pinned" });
    const read = { threadId: setup.threadId, threadCreatedAt: 0 };
    await fs.readUserCodeEditsForThread({ ...read, clientMessageId: "replay" });
    const originalRunAt = Date.now() - 60_000;
    const stub = runtimeEnv.WORKSPACE_FS.get(runtimeEnv.WORKSPACE_FS.idFromName(setup.context.workspaceId));
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec("UPDATE user_code_edit_receipts SET created_at = ? WHERE client_message_id = 'replay'", originalRunAt);
    });
    await fs.recordUserCodeEdit({ ...edit, path: "/later" });
    const ack = vi.spyOn(WorkspaceFilesystemClient.prototype, "ackUserCodeEdits");
    const calls = fakeRuntime({
      [`PUT /v2/agents/chiridion-thread-${setup.threadId}`]: () => Response.json({ id: "agt_edits" }),
      "POST /v2/agents/agt_edits/runs": () => Response.json({ id: "old", status: "completed", startedAt: originalRunAt }),
    }, "https://run.camelai.com");
    expect(await send(setup, "hello", "replay", undefined, v2EditEnv)).toMatchObject({ status: "accepted" });
    const prompt = calls.find(call => call.path.endsWith("/runs"))?.body.prompt;
    expect(prompt).toContain('"pinned"');
    expect(prompt).not.toContain('"later"');
    expect(ack).toHaveBeenCalledExactlyOnceWith({ threadId: setup.threadId, clientMessageId: "replay", seq: pinned.seq, runStartedAt: originalRunAt });
    expect((await fs.readUserCodeEditsForThread(read)).edits.map(edit => edit.path)).toEqual(["/later"]);
  });

  it.each([false, true])("omits a deleted project's edits when retrying a 429-rejected send (recreated=%s)", async recreate => {
    const setup = await runtimeThread();
    const fs = new WorkspaceFilesystemClient(runtimeEnv, setup.context.workspaceId);
    const project = await fs.createProject({ name: "gone", description: "Deleted after rejection" });
    await fs.recordUserCodeEdit({ projectId: project.id, projectName: project.name, path: "/file", userId: setup.sender.userId });
    const busy = fakeRuntime({
      "POST /v1/agents": () => Response.json({ id: "agt_deleted_project" }),
      "POST /v1/agents/agt_deleted_project/prompt": () => Response.json({ error: "busy" }, { status: 429 }),
    });
    expect(await send(setup, "hello", "retry")).toMatchObject({ status: "busy" });
    expect(busy.at(-1)?.body.text).toContain('project "gone"');
    await fs.removeProjects([project.id]);
    if (recreate) {
      const replacement = await fs.createProject({ name: "gone", description: "Replacement project" });
      expect(replacement.id).toBe(project.id);
    }
    const retry = fakeRuntime();
    expect(await send(setup, "hello", "retry")).toMatchObject({ status: "accepted" });
    expect(retry.at(-1)?.body.text).toBe("hello");
  });

  it("leaves a fresh receipt unacknowledged when v1 returns an earlier request timestamp", async () => {
    const setup = await runtimeThread();
    const ack = vi.spyOn(WorkspaceFilesystemClient.prototype, "ackUserCodeEdits");
    fakeRuntime({
      "POST /v1/agents": () => Response.json({ id: "agt_v1_dedup" }),
      "POST /v1/agents/agt_v1_dedup/prompt": () => Response.json({ id: "retry", state: "completed", startedAt: Date.now() - 60_000 }),
    });
    expect(await send(setup, "hello", "retry")).toMatchObject({ status: "accepted" });
    expect(ack).not.toHaveBeenCalled();
  });

  it("sends the original prompt when the edit log is unavailable", async () => {
    const setup = await runtimeThread();
    vi.spyOn(WorkspaceFilesystemClient.prototype, "readUserCodeEditsForThread").mockRejectedValue(new Error("storage unavailable"));
    const ack = vi.spyOn(WorkspaceFilesystemClient.prototype, "ackUserCodeEdits");
    const calls = fakeRuntime({ "POST /v1/agents": () => Response.json({ id: "agt_missing_log" }, { status: 201 }) });
    expect(await send(setup, "hello", "cm_missing_log")).toMatchObject({ status: "accepted" });
    expect(calls.find(call => call.path.endsWith("/prompt"))?.body.text).toBe("hello");
    expect(ack).not.toHaveBeenCalled();
  });

  it("creates the thread's agent on the first send and prompts it as the sender", async () => {
    const setup = await runtimeThread();
    const ack = vi.spyOn(WorkspaceFilesystemClient.prototype, "ackUserCodeEdits");
    const calls = fakeRuntime();
    const result = await send(setup, "Hello runtime", "cm_1");
    expect(result).toMatchObject({ status: "accepted", requestId: "cm_1", agentId: "agt_1" });
    expect(ack).toHaveBeenCalledExactlyOnceWith({ threadId: setup.threadId, clientMessageId: "cm_1", seq: 0 });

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
      "POST /v1/agents/agt_1/inputs/in_2": () => Response.json({ error: "The input had already settled" }, { status: 409 }),
    });
    expect(await answerRuntimeInput(runtimeEnv, "agt_1", "in_1", { action: "accept", content: { answers: { Q: "A" } } }, setup.sender))
      .toMatchObject({ status: 200 });
    expect(calls[0].body).toEqual({ action: "accept", content: { answers: { Q: "A" } }, from: { id: setup.sender.userId, name: "Runtime Sender" } });
    expect(await answerRuntimeInput(runtimeEnv, "agt_1", "in_2", { action: "decline" }, setup.sender)).toMatchObject({ status: 409 });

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

describe("the runtime prompt's two filesystems", () => {
  it("tells the model /workspace is this thread's scratch and camelAI's workspace is durable, without forbidding fs", async () => {
    const setup = await runtimeThread();
    const calls = fakeRuntime();
    await send(setup, "hello", "cm_prompt");
    const append: string = calls.find((call) => call.path === "/v1/agents")!.body.systemPromptAppend;
    expect(append).toContain("/workspace is this conversation's scratch space");
    expect(append).toContain("fs in js_exec");
    // Right on both runtimes: codemode has no fs, its code reads /workspace with tools.read.
    expect(append).toContain("Your code tool is `codemode` (`js_exec` on older runtimes)");
    expect(append).toContain("tools.read and tools.write in codemode");
    expect(append).toContain("tools.read with offset and length in codemode, fs.readFile in js_exec");
    expect(append).toContain("only when the user asks");
    expect(append).toContain("camel__import_file");
    expect(append).toContain("/workspace/tool-results/");
    expect(append).not.toMatch(/not fs\b/);
    expect(RUNTIME_PROMPT_VERSION).toBe(7);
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
    expect(await threadScratchVolume(runtimeEnv, setup.context, row)).toBe("vol_scratch");
    expect(calls.filter((call) => call.path === "/v1/agents/agt_1")).toHaveLength(1);
    const saved = (await setup.orgStub.getThreadRuntime(setup.threadId))!;
    expect(saved.configured).toMatchObject({ scratchVolumeId: "vol_scratch", promptVersion: RUNTIME_PROMPT_VERSION });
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

  it("gets a v2 agent under its -v2 key, seeded from what ChatThreadDO holds, and a row that says so", async () => {
    const { userId } = await createUser(testEnv, `promote-${crypto.randomUUID()}@example.com`, "password", "Promoted");
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Promote Org", userId);
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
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
      historySeed: { status: "empty" },
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([`PUT /v2/agents/chiridion-thread-${thread.id}-v2`]);
    expect(await orgStub.getThreadRuntime(thread.id)).toMatchObject({ runtimeVersion: "v2", agentId: "agt_promoted" });
  });
});
