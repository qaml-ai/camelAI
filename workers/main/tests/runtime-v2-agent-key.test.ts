/**
 * A v2 thread's agent is reconfigured under the key it was made with: the
 * row's `configured.agentKey`, else the key camelRun reports for the pinned
 * agent. A row recovered before rows recorded the key (its agent under
 * `chiridion-thread-<id>-v1rec-<ms>`) used to PUT the `-v2` key, which named
 * the agent the recovery replaced, and every send failed with
 * v2_agent_mismatch.
 *
 * Run with: bun run test:workers
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";
import type { ChatEnv } from "../src/chat-thread/types";
import { RUNTIME_PROMPT_VERSION } from "../src/agent-runtime/runtime-prompt";
import { startRuntimeTurn } from "../src/agent-runtime/thread-runtime";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const V2 = "https://run.camelai.com";
const v2Env = {
  ...(env as unknown as ChatEnv),
  AGENT_RUNTIME_URL: "https://agent-key-runtime.test",
  AGENT_RUNTIME_API_TOKEN: "test-operator",
  AGENT_RUNTIME_TENANT: "agent-key-tests",
  AGENT_RUNTIME_DEFINITION: "def_test",
  CF_ACCOUNT_ID: "test-account",
  CF_GATEWAY_NAME: "test-gateway",
  AI_GATEWAY_AUTH_TOKEN: "test-gateway-token",
  WORKER_BASE_URL: "https://camelai.dev",
  AGENT_RUNTIME_V2_TENANT: "test-tenant",
  AGENT_RUNTIME_V2_API_TOKEN: "test-key",
  AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-webhook",
} as ChatEnv;

type Call = { method: string; path: string };

/** camelRun v2 with two agents: the recovered one the thread is pinned to, and the one the recovery replaced. */
function fakeV2(threadId: string, options: { pinnedGone?: boolean } = {}) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== V2) return original(input, init);
    const method = init?.method ?? "GET";
    const path = decodeURIComponent(url.pathname);
    calls.push({ method, path });
    if (method === "GET" && path === "/v2/agents/agt_recovered") {
      return options.pinnedGone
        ? Response.json({ error: { code: "not_found", message: "Agent not found" } }, { status: 404 })
        : Response.json({ id: "agt_recovered", key: `chiridion-thread-${threadId}-v1rec-1795292252046` });
    }
    if (method === "PUT" && path === `/v2/agents/chiridion-thread-${threadId}-v1rec-1795292252046`) return Response.json({ id: "agt_recovered" });
    if (method === "PUT" && path === `/v2/agents/chiridion-thread-${threadId}-v2`) return Response.json({ id: "agt_replaced" });
    if (method === "PUT" && path.startsWith("/v2/agents/")) return Response.json({ id: "agt_new" });
    if (method === "POST" && path.endsWith("/runs")) {
      const body = JSON.parse(String(init?.body));
      return Response.json({ id: "run_1", idempotencyKey: body.idempotencyKey, status: "queued", inputs: [], startedAt: 1, error: null }, { status: 202 });
    }
    return Response.json({});
  });
  return calls;
}

/** A hosted camelCode v2 thread pinned to a recovered agent, its row from before rows recorded the key. */
async function recoveredThread(configured: Record<string, unknown> = {}) {
  const { userId } = await createUser(testEnv, `agent-key-${crypto.randomUUID()}@example.test`, "password123", "Owner");
  const { org, defaultWorkspaceId } = await createOrg(testEnv, "Agent key", userId, { billingPlan: "payg" });
  const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
  const thread = await orgStub.createThread(defaultWorkspaceId, "camelCode", userId);
  await orgStub.updateThreadModel(thread.id, CAMEL_CODE_LLM_MODEL);
  await orgStub.pinThreadRuntime(thread.id, null, "v2");
  await orgStub.setThreadRuntimeAgent(thread.id, {
    agentId: "agt_recovered",
    model: "azure/gpt-6.2-sol",
    keyScope: "hosted",
    // An earlier prompt version: the send reconfigures the agent.
    configured: { thinkingLevel: "low", promptVersion: RUNTIME_PROMPT_VERSION - 1, migratedFromV1AgentId: "client_old", ...configured },
    runtimeVersion: "v2",
  });
  return {
    orgStub,
    threadId: thread.id,
    context: { orgId: org.id, workspaceId: defaultWorkspaceId, threadId: thread.id, userId, userName: "Owner", userEmail: null },
  };
}

async function send(setup: Awaited<ReturnType<typeof recoveredThread>>, id: string) {
  const pending: Promise<unknown>[] = [];
  const result = await startRuntimeTurn(v2Env, {
    context: setup.context,
    row: (await setup.orgStub.getThreadRuntime(setup.threadId))!,
    sender: { userId: setup.context.userId, userName: setup.context.userName, userEmail: null },
    text: "hello",
    clientMessageId: id,
    waitUntil: (promise) => { pending.push(promise); },
  });
  await Promise.allSettled(pending);
  return result;
}

afterEach(() => vi.restoreAllMocks());

describe("reconfiguring a v2 thread's agent", () => {
  it("PUTs the key camelRun reports for a recovered agent, records it, and the send goes through", async () => {
    const setup = await recoveredThread();
    const calls = fakeV2(setup.threadId);
    expect(await send(setup, "cm_recovered_1")).toMatchObject({ status: "accepted", agentId: "agt_recovered" });
    const key = `chiridion-thread-${setup.threadId}-v1rec-1795292252046`;
    expect(calls.filter((call) => call.method !== "POST").map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /v2/agents/agt_recovered",
      `PUT /v2/agents/${key}`,
    ]);
    expect(calls).toContainEqual({ method: "POST", path: "/v2/agents/agt_recovered/runs" });
    const row = await setup.orgStub.getThreadRuntime(setup.threadId);
    expect(row).toMatchObject({ agentId: "agt_recovered", runtimeVersion: "v2" });
    expect(row?.configured).toMatchObject({ agentKey: key, migratedFromV1AgentId: "client_old", promptVersion: RUNTIME_PROMPT_VERSION });
  });

  it("takes a recorded key at its word, with no lookup", async () => {
    const setup = await recoveredThread();
    const key = `chiridion-thread-${setup.threadId}-v1rec-1795292252046`;
    await setup.orgStub.setThreadRuntimeAgent(setup.threadId, {
      agentId: "agt_recovered",
      model: "azure/gpt-6.2-sol",
      keyScope: "hosted",
      configured: { thinkingLevel: "low", promptVersion: RUNTIME_PROMPT_VERSION - 1, agentKey: key },
      runtimeVersion: "v2",
    });
    const calls = fakeV2(setup.threadId);
    expect(await send(setup, "cm_recorded_1")).toMatchObject({ status: "accepted", agentId: "agt_recovered" });
    expect(calls.filter((call) => call.method !== "POST").map((call) => `${call.method} ${call.path}`)).toEqual([`PUT /v2/agents/${key}`]);
  });

  it("refuses the send as v2_agent_missing when the pinned agent is gone, and makes no agent", async () => {
    const setup = await recoveredThread();
    const calls = fakeV2(setup.threadId, { pinnedGone: true });
    await expect(send(setup, "cm_gone_1")).rejects.toMatchObject({ status: 409, code: "v2_agent_missing" });
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    expect(calls.some((call) => call.path.endsWith("/runs"))).toBe(false);
    expect(await setup.orgStub.getThreadRuntime(setup.threadId)).toMatchObject({ agentId: "agt_recovered" });
  });
});
