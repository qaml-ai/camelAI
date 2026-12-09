/**
 * The runtime's run and input events for runtime threads (POST
 * /agent-runtime/events): signed envelopes, deduplicated by id, that mark the
 * thread running and idle and record its completion or failure.
 *
 * Run with: bun run test:workers
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { handleAgentRuntimeEventsRequest } from "../src/routes/agent-runtime-events";
import { handleAgentRuntimeV2Events } from "../src/routes/agent-runtime-v2-events";
import { CAMEL_CODE_RUNTIME_MODEL, PREVIOUS_CAMEL_CODE_RUNTIME_MODEL } from "../src/agent-runtime/model-routes";
import { runtimeAgentThreadKey } from "../src/agent-runtime/thread-runtime";
import { RuntimeApiError } from "../src/agent-runtime/runtime-api";
import { RUNTIME_FUNDING_USER_MESSAGE } from "../src/agent-runtime/runtime-funding";
import { v2Json } from "../src/agent-runtime/runtime-v2";
import type { Env } from "../src/types";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const KEY = new Uint8Array(32).map((_, index) => index + 7);
const SECRET = `whsec_${btoa(String.fromCharCode(...KEY))}`;
const RUNTIME = "https://runtime.test";

async function sign(id: string, timestamp: number, body: string) {
  const cryptoKey = await crypto.subtle.importKey("raw", KEY, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(`${id}.${timestamp}.${body}`)));
  return `v1,${btoa(String.fromCharCode(...signature))}`;
}

async function delivery(event: Record<string, unknown>, signature?: string) {
  const body = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  return new Request("https://camel.test/agent-runtime/events", {
    method: "POST",
    headers: {
      "webhook-id": String(event.id),
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signature ?? await sign(String(event.id), timestamp, body),
      "content-type": "application/json",
    },
    body,
  });
}

const email = () => `rt-evt-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

async function setup(options: { source?: "channel" | "scheduled"; v2?: boolean } = {}) {
  const { userId } = await createUser(testEnv, email(), "password123", "Evt User");
  const { org, defaultWorkspaceId } = await createOrg(testEnv, "Evt Org", userId, options.v2 ? { billingPlan: "starter" } : {});
  const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
  const thread = await orgStub.createThread(
    defaultWorkspaceId as string,
    "Runtime thread",
    userId,
    undefined,
    undefined,
    options.source === "channel"
      ? { source: "channel", channelKind: "slack", channelConnectionId: "int-1", channelConversationId: "T1:C1:1" }
      : options.source === "scheduled" ? { source: "scheduled" } : {},
  );
  const agentId = `client_${crypto.randomUUID().replaceAll("-", "")}`;
  if (options.v2) await orgStub.pinThreadRuntime(thread.id, null, "v2");
  await orgStub.setThreadRuntimeAgent(thread.id, {
    agentId,
    model: options.v2 ? "openrouter/openai/gpt-4.1" : "m",
    keyScope: options.v2 ? "hosted" : null,
  });
  const streaming = vi.fn(async () => {});
  const runEnv = {
    ...(testEnv as unknown as Env),
    AGENT_RUNTIME_URL: RUNTIME,
    AGENT_RUNTIME_API_TOKEN: "operator",
    AGENT_RUNTIME_EVENTS_WEBHOOK_SECRET: SECRET,
    WORKSPACE: { idFromName: (name: string) => name, get: () => ({ recordThreadStreaming: streaming }) },
  } as unknown as Env;
  const metadata = { source: "web", org: org.id, workspace: defaultWorkspaceId as string, thread: thread.id };
  return { orgStub, threadId: thread.id, workspaceId: defaultWorkspaceId as string, orgId: org.id, agentId, userId, runEnv, streaming, metadata };
}

async function deliver(runEnv: Env, event: Record<string, unknown>, signature?: string) {
  const pending: Promise<unknown>[] = [];
  const response = await handleAgentRuntimeEventsRequest(await delivery(event, signature), runEnv, (promise) => { pending.push(promise); });
  await Promise.allSettled(pending);
  return response;
}

const eventId = () => `evt_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;

afterEach(() => vi.restoreAllMocks());

describe("POST /agent-runtime/events/v2", () => {
  const secret = "chiridion-v2-test-secret";
  const tenant = "chiridion-v2-test";

  async function signedRequest(event: object, key = secret, timestamp = Math.floor(Date.now() / 1000)) {
    const body = JSON.stringify(event);
    const encoder = new TextEncoder();
    const signingKey = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const hash = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(`${timestamp}.${body}`));
    const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return new Request("https://camel.test/agent-runtime/events/v2", {
      method: "POST",
      headers: { "x-camelrun-signature": `t=${timestamp},v1=${hex}`, "content-type": "application/json" },
      body,
    });
  }

  async function setupToolUsage() {
    const fixture = await setup({ v2: true });
    const env = { ...fixture.runEnv, AGENT_RUNTIME_V2_TENANT: tenant, AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: secret };
    const send = async (body: object) => handleAgentRuntimeV2Events({ req: await signedRequest(body), env });
    const event = {
      id: eventId(), tenantId: tenant, type: "usage.tool_recorded", createdAt: Date.now(),
      data: {
        agentId: fixture.agentId, actor: fixture.userId, context: fixture.metadata, runId: "run_search", callId: "call_search",
        kind: "search", model: "web_search:cloudflare-ceramic", provider: "cloudflare-ceramic", searches: 1,
        billingMode: "platform", costUsd: 0.00025, cost: { usd: 0.00025, source: "catalog" },
      },
    };
    return { ...fixture, event, send };
  }

  it("advances v2 edit notices only on completion using the run start and ignores older completions", async () => {
    const { runEnv, agentId, threadId, metadata, userId, orgStub } = await setup({ v2: true });
    const configured = { ...runEnv, AGENT_RUNTIME_V2_TENANT: tenant, AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: secret, AGENT_RUNTIME_V2_API_TOKEN: "test" };
    const startedAt = Date.now() - 1_000;
    const fetchRun = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "run1", actor: userId, status: "completed", startedAt }));
    const sendEvent = async (type: string, extra: object = {}) => handleAgentRuntimeV2Events({ env: configured,
      req: await signedRequest({ id: eventId(), tenantId: tenant, type, createdAt: Date.now(),
        data: { agentId, runId: "run1", actor: userId, context: metadata, ...extra } }) });
    for (const type of ["run.queued", "run.started", "run.input_required", "run.failed", "run.cancelled"]) {
      await sendEvent(type, { startedAt: startedAt + 10 });
      expect((await orgStub.getThreadRuntime(threadId))?.editNoticeSince).toBeNull();
    }
    expect((await sendEvent("run.completed")).status).toBe(204);
    expect((await orgStub.getThreadRuntime(threadId))?.editNoticeSince).toBe(startedAt);
    expect(fetchRun.mock.calls.filter(([url]) => String(url).endsWith("/runs/run1"))).toHaveLength(1);
    expect((await sendEvent("run.completed", { startedAt: startedAt - 100 })).status).toBe(204);
    expect((await orgStub.getThreadRuntime(threadId))?.editNoticeSince).toBe(startedAt);
    expect((await sendEvent("run.completed", { startedAt: startedAt + 20 })).status).toBe(204);
    expect((await orgStub.getThreadRuntime(threadId))?.editNoticeSince).toBe(startedAt + 20);
  });

  it("records a hosted search fee once without renewing the thread lease", async () => {
    const { event, send, orgStub, streaming, threadId, workspaceId, userId } = await setupToolUsage();
    const before = await orgStub.getCreditChargeableSpendUsd();
    expect((await send(event)).status).toBe(204);
    expect((await orgStub.getUsageLog()).entries).toMatchObject([{
      usage_kind: "capability", usage_surface: "agent", model: "web_search:cloudflare-ceramic", provider: "cloudflare-ceramic",
      cost_usd: 0.00025, credit_chargeable: 1, billing_source: "hosted", thread_id: threadId, workspace_id: workspaceId,
      user_id: userId, input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
      duration_ms: 0, created_at_ms: event.createdAt, source: "agent_runtime", source_id: `v2:${event.id}`,
    }]);
    expect((await send(event)).status).toBe(204);
    expect((await orgStub.getUsageLog()).entries).toHaveLength(1);
    expect(await orgStub.getCreditChargeableSpendUsd()).toBe(before + 0.00025);
    expect(streaming).not.toHaveBeenCalled();
  });

  it("rejects malformed tool fees before recording usage", async () => {
    const { event, send, orgStub } = await setupToolUsage();
    for (const change of [{ costUsd: undefined }, { costUsd: -1 }, { costUsd: "0" }, { billingMode: "free" },
      { model: " " }, { kind: "" }, { provider: " " }]) {
      const response = await send({ ...event, id: eventId(), data: { ...event.data, ...change } });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid v2 tool usage event" });
    }
    expect((await orgStub.getUsageLog()).entries).toHaveLength(0);
  });

  it.each([
    { reason: "org key scope", orgScope: true },
    { reason: "free camelCode model", model: CAMEL_CODE_RUNTIME_MODEL },
    // An earlier camelCode model, stored with its `:nitro` route suffix.
    { reason: "previous camelCode model", model: PREVIOUS_CAMEL_CODE_RUNTIME_MODEL },
    { reason: "BYOK tool", toolByok: true },
    { reason: "enterprise org", enterprise: true },
  ])("records the tool cost without charging credits for a $reason", async ({ orgScope, model, toolByok, enterprise }) => {
    expect(PREVIOUS_CAMEL_CODE_RUNTIME_MODEL).toMatch(/:nitro$/);
    const { event, send, orgStub, agentId, orgId, threadId } = await setupToolUsage();
    if (orgScope || model) {
      await orgStub.setThreadRuntimeAgent(threadId, {
        agentId, model: model ?? "openrouter/openai/gpt-4.1", keyScope: orgScope ? `org_${orgId}` : "hosted",
      });
    }
    if (enterprise) await orgStub.updateBillingState({ billing_status: "enterprise" });
    // The platform fee (or, for the BYOK tool, the org's own key at $0).
    expect(event.data.billingMode).toBe("platform");
    const data = toolByok ? { ...event.data, billingMode: "byok", costUsd: 0, cost: { usd: 0, source: "catalog" } } : event.data;
    // A redelivery of the same event id inserts nothing.
    expect((await send({ ...event, data })).status).toBe(204);
    expect((await send({ ...event, data })).status).toBe(204);
    expect((await orgStub.getUsageLog()).entries).toMatchObject([{
      source_id: `v2:${event.id}`, usage_kind: "capability", usage_surface: "agent",
      cost_usd: toolByok ? 0 : 0.00025, credit_chargeable: 0, billing_source: toolByok ? "byok" : "hosted",
    }]);
    expect(await orgStub.getCreditChargeableSpendUsd()).toBe(0);
  });

  it("checks app ownership and records browser fees under the app's billing context", async () => {
    const { event, send, orgStub, orgId, userId, workspaceId } = await setupToolUsage();
    const script = "customer-chat";
    const app = `${script}--${(await orgStub.getInfo())!.slug}`;
    await orgStub.registerWorkerScript(script, workspaceId, userId);
    const context = { org: orgId, workspace: workspaceId, app, key: "visitor", billing: "hosted" };
    const data = {
      agentId: "agt_app", actor: "visitor", context, runId: "run_browser", callId: "call_browser",
      kind: "browser", model: "browser:chromium", provider: "cloudflare", engine: "chromium", browserMs: 500,
      billingMode: "platform", costUsd: 0.001, cost: { usd: 0.001, source: "catalog" },
    };
    const other = await createOrg(testEnv, "Other App Org", userId);
    expect((await send({ ...event, data: { ...data, context: { ...context, org: other.org.id, workspace: other.defaultWorkspaceId } } })).status).toBe(409);
    const otherOrg = testEnv.ORG.get(testEnv.ORG.idFromName(other.org.id));
    expect((await otherOrg.getUsageLog()).entries).toHaveLength(0);
    expect((await orgStub.getUsageLog()).entries).toHaveLength(0);
    for (const billing of ["hosted", "byok"]) {
      const id = eventId();
      // A redelivery of the same event id inserts nothing.
      expect((await send({ ...event, id, data: { ...data, context: { ...context, billing } } })).status).toBe(204);
      expect((await send({ ...event, id, data: { ...data, context: { ...context, billing } } })).status).toBe(204);
      const rows = (await orgStub.getUsageLog()).entries.filter((entry) => entry.source_id === `v2:${id}`);
      expect(rows).toMatchObject([{
        usage_kind: "capability", usage_surface: "app_agent", thread_id: `app:${app}`,
        model: "browser:chromium", cost_usd: 0.001, credit_chargeable: billing === "hosted" ? 1 : 0, billing_source: "hosted",
      }]);
    }
    // Only the hosted app's fee is charged.
    expect(await orgStub.getCreditChargeableSpendUsd()).toBe(0.001);
  });

  it("checks app ownership and bills each app event once without touching the thread", async () => {
    const { orgStub, metadata, runEnv, streaming, userId, workspaceId } = await setup({ v2: true });
    const info = await orgStub.getInfo();
    const script = "customer-chat";
    const app = `${script}--${info!.slug}`;
    await orgStub.registerWorkerScript(script, workspaceId, userId);
    const configured = { ...runEnv, AGENT_RUNTIME_V2_TENANT: tenant, AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: secret };
    const event = { type: "usage.recorded", tenantId: tenant, id: eventId(), createdAt: Date.now(),
      data: { agentId: "agt_app", actor: "visitor", model: "azure/gpt-6.1-terra", kind: "response",
        input: 10, output: 20, cost: { usd: 0.15, source: "catalog" },
        context: { ...metadata, app, billing: "hosted" },
      },
    };
    const send = async (body: object) => (await handleAgentRuntimeV2Events({ req: await signedRequest(body), env: configured })).status;
    expect(await send({ ...event, type: "run.completed", data: { context: { app } } })).toBe(204);
    for (const change of [{ org: "wrong-org" }, { workspace: "wrong-workspace" }, { app: script + "--some-other-org" }]) {
      expect(await send({ ...event, data: { ...event.data, context: { ...event.data.context, ...change } } })).toBe(409);
    }
    expect((await orgStub.getUsageLog()).entries).toHaveLength(0);
    expect(await send(event)).toBe(204);
    expect(await send(event)).toBe(204);
    expect((await orgStub.getUsageLog()).entries).toMatchObject([{
      usage_surface: "app_agent", thread_id: `app:${app}`, workspace_id: workspaceId,
      user_id: "visitor", credit_chargeable: 1, billing_source: "hosted", cost_usd: 0.15, source_id: `v2:${event.id}`,
    }]);
    expect(await send({ ...event, id: eventId(), data: { ...event.data, context: { ...event.data.context, billing: "byok" } } })).toBe(204);
    expect((await orgStub.getUsageLog()).entries).toContainEqual(expect.objectContaining({
      usage_surface: "app_agent", credit_chargeable: 0, billing_source: "byok",
    }));
    await orgStub.updateBillingState({ billing_status: "enterprise" });
    const enterpriseId = eventId();
    expect(await send({ ...event, id: enterpriseId })).toBe(204);
    expect((await orgStub.getUsageLog()).entries).toContainEqual(expect.objectContaining({
      source_id: `v2:${enterpriseId}`, usage_surface: "app_agent", credit_chargeable: 0, billing_source: "hosted",
    }));
    expect(streaming).not.toHaveBeenCalled();
  });

  it("charges the acting user once and rejects unbound or unverified deliveries", async () => {
    const { orgStub, agentId, metadata, runEnv, userId, threadId, workspaceId } = await setup({ v2: true });
    const configured = { ...runEnv, AGENT_RUNTIME_V2_TENANT: tenant, AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: secret };
    const event = {
      id: eventId(),
      tenantId: tenant,
      type: "usage.recorded",
      createdAt: Date.now(),
      data: {
        agentId,
        actor: userId,
        model: "openrouter/openai/gpt-4.1",
        kind: "response",
        input: 100,
        output: 20,
        cost: { usd: 0.00036, source: "catalog" },
        context: metadata,
      },
    };
    const send = async (req: Request) => (await handleAgentRuntimeV2Events({ req, env: configured })).status;
    expect(await send(await signedRequest(event, "incorrect"))).toBe(401);
    expect(await send(await signedRequest(event, secret, Math.floor(Date.now() / 1000) - 600))).toBe(401);
    expect(await send(await signedRequest({ ...event, tenantId: "other" }))).toBe(403);
    expect(await send(await signedRequest({ ...event, data: { ...event.data, actor: null } }))).toBe(400);
    expect(await send(await signedRequest({ ...event, data: { ...event.data, agentId: "agt_other" } }))).toBe(409);
    expect(await send(await signedRequest({ ...event, data: { ...event.data, context: { ...metadata, workspace: "ws_other" } } }))).toBe(409);
    expect((await orgStub.getUsageLog()).entries).toHaveLength(0);
    expect(await send(await signedRequest(event))).toBe(204);
    expect(await send(await signedRequest(event))).toBe(204);
    expect((await orgStub.getUsageLog()).entries).toMatchObject([{
      user_id: userId,
      workspace_id: workspaceId,
      thread_id: threadId,
      provider: "openrouter",
      model: "openai/gpt-4.1",
      credit_chargeable: 1,
      input_tokens: 100,
      output_tokens: 20,
      source_id: `v2:${event.id}`,
    }]);
  });

  it("maps a v2 run's tenant-funding failure for the thread and its scheduled run", async () => {
    const { orgStub, runEnv, agentId, metadata, userId, threadId } = await setup({ source: "scheduled", v2: true });
    const fixture = {
      id: eventId(), tenantId: tenant, type: "run.failed", createdAt: Date.now(),
      data: { agentId, runId: "native_run", actor: userId, context: metadata,
        error: { code: "insufficient_credits", message: "Tenant balance is exhausted. Add credits or configure a BYOK provider key." } },
    };
    const finish = vi.fn(async () => true);
    const configured = {
      ...runEnv,
      AGENT_RUNTIME_V2_TENANT: tenant,
      AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: secret,
      AGENT_RUNTIME_V2_API_TOKEN: "v2-tenant-test",
      WORKSPACE_CRON: { idFromName: (name: string) => name, get: () => ({ finishScheduledRun: finish }) },
    } as unknown as Env;
    const original = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) !== `https://run.camelai.com/v2/agents/${agentId}/runs/native_run`) return original(input, init);
      return Response.json({ id: "native_run", actor: userId, idempotencyKey: "scheduler_request" });
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await handleAgentRuntimeV2Events({ req: await signedRequest(fixture), env: configured })).status).toBe(204);
    const alerts = logged.mock.calls.filter(([line]) => String(line).includes("runtime_tenant_funding_blocked"));
    logged.mockRestore();
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ runId: "scheduler_request", error: RUNTIME_FUNDING_USER_MESSAGE }));
    expect((await orgStub.getThread(threadId))?.last_chat_error_message).toBe(RUNTIME_FUNDING_USER_MESSAGE);
    expect(alerts).toHaveLength(1);
  });

  it("settles the matching scheduled run even when a newer completion is already indexed", async () => {
    const { orgStub, runEnv, agentId, metadata, userId, streaming } = await setup({ source: "scheduled", v2: true });
    const fixture = {
      id: eventId(), tenantId: tenant, type: "run.failed", createdAt: Date.now() - 60_000,
      data: { agentId, runId: "native_run", actor: userId, context: metadata, error: { message: "Model failed" } },
    };
    const finish = vi.fn(async () => true);
    const configured = {
      ...runEnv,
      AGENT_RUNTIME_V2_TENANT: tenant,
      AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: secret,
      AGENT_RUNTIME_V2_API_TOKEN: "v2-tenant-test",
      WORKSPACE_CRON: { idFromName: (name: string) => name, get: () => ({ finishScheduledRun: finish }) },
    } as unknown as Env;
    const original = globalThis.fetch;
    const read = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) !== `https://run.camelai.com/v2/agents/${agentId}/runs/native_run`) return original(input, init);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer v2-tenant-test");
      return Response.json({ id: "native_run", actor: userId, idempotencyKey: "scheduler_request" });
    });
    await orgStub.recordThreadAssistantCompletion(metadata.thread, { completedAt: Date.now(), summary: null });
    expect((await handleAgentRuntimeV2Events({ req: await signedRequest(fixture), env: configured })).status).toBe(204);
    expect(read).toHaveBeenCalledWith(`https://run.camelai.com/v2/agents/${agentId}/runs/native_run`, expect.objectContaining({ method: "GET" }));
    expect(finish).toHaveBeenCalledWith({
      workspaceId: metadata.workspace, threadId: metadata.thread, runId: "scheduler_request",
      error: "Model failed", completedAt: fixture.createdAt,
    });
    expect(streaming).not.toHaveBeenCalled();
  });

  it.each(["scheduled", "channel", undefined] as const)("only declines the current run's pending inputs on unattended %s threads", async (source) => {
    const { runEnv, agentId, metadata, userId } = await setup({ source, v2: true });
    const configured = { ...runEnv, AGENT_RUNTIME_V2_TENANT: tenant, AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: secret, AGENT_RUNTIME_V2_API_TOKEN: "v2-tenant-test" };
    const event = {
      id: eventId(), tenantId: tenant, type: "run.input_required", createdAt: Date.now(),
      data: { agentId, runId: "native_run", actor: userId, context: metadata },
    };
    const path = `https://run.camelai.com/v2/agents/${agentId}`;
    const sent: Array<{ url: string; body: unknown }> = [];
    const original = globalThis.fetch;
    const calls = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith(path)) return original(input, init);
      if (url === `${path}/runs/native_run`) {
        return Response.json({ id: "native_run", actor: userId, inputs: [
          { id: "in_pending", status: "pending" }, { id: "in_answered", status: "answered" },
        ] });
      }
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return sent.length === 1 ? Response.json({ id: "native_run", status: "running" })
        : Response.json({ error: { code: "input_already_resolved" } }, { status: 409 });
    });
    expect((await handleAgentRuntimeV2Events({ req: await signedRequest(event), env: configured })).status).toBe(204);
    expect((await handleAgentRuntimeV2Events({ req: await signedRequest(event), env: configured })).status).toBe(204);
    expect(calls.mock.calls.filter(([input]) => String(input).startsWith(path))).toHaveLength(source ? 4 : 0);
    const decline = { url: `${path}/inputs/in_pending`, body: { actor: userId, approved: false, wait: false } };
    expect(sent).toEqual(source ? [decline, decline] : []);
  });
});

/** The runtime's input routes, as the webhook handler calls them with the tenant token. */
function fakeInputs(inputs: Array<Record<string, unknown>>, failure?: { method: "GET" | "POST"; status: number }) {
  const reads: string[] = [];
  const answers: Array<{ path: string; body: Record<string, unknown> }> = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    if (url.origin !== RUNTIME) return original(request, init);
    const method = init?.method ?? "GET";
    if (method === "GET") reads.push(`${url.pathname}${url.search}`);
    if (method === "POST") answers.push({ path: url.pathname, body: JSON.parse(String(init?.body ?? "{}")) });
    if (method === failure?.method) return Response.json({ error: "Unknown agent route" }, { status: failure.status });
    if (method === "GET") return Response.json(inputs);
    return Response.json({ state: "cancelled" });
  });
  return { answers, reads };
}

describe("input.requested on POST /agent-runtime/events", () => {
  const inputEvent = (agentId: string) => ({
    id: eventId(), type: "input.requested", created: Math.floor(Date.now() / 1000),
    data: { agentId, requestId: "r1", inputId: "in_1", toolCallId: "tc_1", kind: "question", expiresAt: Date.now() + 60_000 },
  });

  it.each(["channel", "scheduled"] as const)(
    "cancels a %s thread's input: nobody is at a computer to answer it",
    async (source) => {
      const { runEnv, agentId, metadata } = await setup({ source });
      await testEnv.APP_KV.put(runtimeAgentThreadKey(agentId), JSON.stringify({ org: metadata.org, workspace: metadata.workspace, thread: metadata.thread }));
      const { answers, reads } = fakeInputs([
        { id: "in_newer", state: "pending", responders: { audience: ["other-owner"] } },
        { id: "in_1", state: "pending", responders: { audience: ["owner-1"] } },
      ]);
      expect((await deliver(runEnv, inputEvent(agentId))).status).toBe(204);
      expect(reads).toEqual([`/v1/agents/${agentId}/inputs?state=pending`]);
      expect(answers).toEqual([{
        path: `/v1/agents/${agentId}/inputs/in_1`,
        body: expect.objectContaining({ action: "cancel", actor: "owner-1" }),
      }]);
    },
  );

  it("leaves a web thread's input to the person watching it", async () => {
    const { runEnv, agentId, metadata } = await setup();
    await testEnv.APP_KV.put(runtimeAgentThreadKey(agentId), JSON.stringify({ org: metadata.org, workspace: metadata.workspace, thread: metadata.thread }));
    const { answers, reads } = fakeInputs([{ id: "in_1", state: "pending", responders: {} }]);
    expect((await deliver(runEnv, inputEvent(agentId))).status).toBe(204);
    expect(answers).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("does not answer an input absent from the pending list", async () => {
    const { runEnv, agentId, metadata } = await setup({ source: "channel" });
    await testEnv.APP_KV.put(runtimeAgentThreadKey(agentId), JSON.stringify({ org: metadata.org, workspace: metadata.workspace, thread: metadata.thread }));
    const { answers } = fakeInputs([{ id: "in_other", state: "pending", responders: {} }]);
    expect((await deliver(runEnv, inputEvent(agentId))).status).toBe(204);
    expect(answers).toEqual([]);
  });

  it.each(["GET", "POST"] as const)("acknowledges a runtime 404 during %s without retrying the event", async (method) => {
    const { runEnv, agentId, metadata } = await setup({ source: "channel" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { answers, reads } = fakeInputs([{ id: "in_1", state: "pending", responders: { audience: ["owner-1"] } }], { method, status: 404 });
    const requested = inputEvent(agentId);
    const event = { ...requested, data: { ...requested.data, metadata } };
    expect((await deliver(runEnv, event)).status).toBe(204);
    expect((await deliver(runEnv, event)).status).toBe(204);
    expect(reads).toEqual([`/v1/agents/${agentId}/inputs?state=pending`]);
    expect(answers).toHaveLength(method === "POST" ? 1 : 0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("nothing to cancel"), { agentId, inputId: "in_1" });
  });

  it.each([409, 500])("handles a cancel returning %s", async (status) => {
    const { runEnv, agentId, metadata } = await setup({ source: "channel" });
    const { answers } = fakeInputs([{ id: "in_1", state: "pending", responders: {} }], { method: "POST", status });
    const requested = inputEvent(agentId);
    const event = { ...requested, data: { ...requested.data, metadata } };
    if (status === 409) {
      expect((await deliver(runEnv, event)).status).toBe(204);
    } else {
      await expect(deliver(runEnv, event)).rejects.toMatchObject({ name: "RuntimeApiError", status });
    }
    expect(answers).toEqual([{ path: `/v1/agents/${agentId}/inputs/in_1`, body: { action: "cancel" } }]);
  });
});

describe("POST /agent-runtime/events", () => {
  it("refuses unsigned or wrongly signed deliveries, and answers 503 without a secret", async () => {
    const { runEnv, agentId, metadata } = await setup();
    const event = { id: eventId(), type: "run.started", created: 1, data: { agentId, requestId: "r", method: "prompt", metadata } };
    expect((await deliver(runEnv, event, "v1,AAAA")).status).toBe(401);
    expect((await deliver({ ...runEnv, AGENT_RUNTIME_EVENTS_WEBHOOK_SECRET: "" } as Env, event)).status).toBe(503);
  });

  it("marks the thread running when a run starts, once per event id", async () => {
    const { runEnv, agentId, metadata, workspaceId, threadId, streaming } = await setup();
    const event = { id: eventId(), type: "run.started", created: Math.floor(Date.now() / 1000), data: { agentId, requestId: "r1", method: "prompt", metadata } };
    expect((await deliver(runEnv, event)).status).toBe(204);
    expect(streaming).toHaveBeenCalledWith(threadId, true, undefined);
    expect(workspaceId).toBeTruthy();
    expect((await deliver(runEnv, event)).status).toBe(204);
    expect(streaming).toHaveBeenCalledTimes(1);
  });

  it("finds the thread of a run no message of ours started, by its agent", async () => {
    const { runEnv, agentId, metadata, threadId, streaming } = await setup();
    await testEnv.APP_KV.put(runtimeAgentThreadKey(agentId), JSON.stringify({ org: metadata.org, workspace: metadata.workspace, thread: metadata.thread }));
    await deliver(runEnv, { id: eventId(), type: "run.started", created: 1, data: { agentId, requestId: "resume1", method: "resume" } });
    expect(streaming).toHaveBeenCalledWith(threadId, true, undefined);
  });

  it("records a completed run: idle, completion time, and the reply read for its summary", async () => {
    const { runEnv, agentId, metadata, threadId, orgStub, streaming } = await setup();
    const reads: string[] = [];
    const original = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== RUNTIME) return original(input, init);
      reads.push(`${url.pathname}${url.search}`);
      if (url.pathname.endsWith("/requests/r2")) return Response.json({ id: "r2", startedAt: 125 });
      return Response.json({ entries: [{ index: 3, message: { role: "assistant", content: [{ type: "text", text: "Deployed the dashboard." }] } }], next: null });
    });
    const created = Math.floor(Date.now() / 1000);
    const response = await deliver(runEnv, {
      id: eventId(), type: "run.completed", created,
      data: { agentId, requestId: "r2", method: "prompt", metadata, replyIndex: 3, messageCount: 4, usage: null },
    });
    expect(response.status).toBe(204);
    expect(reads).toEqual([`/v1/agents/${agentId}/requests/r2`, `/v1/agents/${agentId}/history?limit=1&before=4`]);
    expect((await orgStub.getThreadRuntime(threadId))?.editNoticeSince).toBe(125);
    expect(streaming).toHaveBeenCalledWith(threadId, false, expect.objectContaining({ clearOnlyIfRunning: true }));
    const thread = await orgStub.getThread(threadId);
    expect(thread?.last_assistant_completed_at).toBeGreaterThanOrEqual(created * 1000);
  });

  it("keeps the v1 baseline on stopped runs and warns when a completion has no start", async () => {
    const { runEnv, agentId, metadata, threadId, orgStub } = await setup();
    const writeDataPoint = vi.fn();
    const configured = { ...runEnv, OBSERVABILITY_EVENTS: { writeDataPoint } } as unknown as Env;
    const fetchRun = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id: "req" }));
    const send = (data: object) => deliver(configured, { id: eventId(), type: "run.completed", created: Date.now() / 1000,
      data: { agentId, requestId: "req", metadata, ...data } });
    for (const extra of [{ stopped: "input_required" }, { stopped: "spend_limit" }, { steeredInto: "active" }, { batchedInto: "active" }]) {
      expect((await send({ ...extra, startedAt: 900 })).status).toBe(204);
      expect((await orgStub.getThreadRuntime(threadId))?.editNoticeSince).toBeNull();
    }
    expect((await send({ startedAt: 100 })).status).toBe(204);
    expect(fetchRun).not.toHaveBeenCalled();
    expect((await send({})).status).toBe(204);
    expect((await orgStub.getThreadRuntime(threadId))?.editNoticeSince).toBe(100);
    expect(writeDataPoint.mock.calls.some(([point]) => point.blobs[0] === "runtime_edit_notice_start_missing" && point.blobs[1] === "warn")).toBe(true);
  });

  it("finishes a scheduled prompt's run when its turn ends, and only that run", async () => {
    const { runEnv, agentId, metadata } = await setup({ source: "scheduled" });
    const finishScheduledRun = vi.fn(async () => true);
    const cronEnv = {
      ...runEnv,
      WORKSPACE_CRON: { idFromName: (name: string) => name, get: () => ({ finishScheduledRun }) },
    } as unknown as Env;
    const original = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== RUNTIME) return original(input, init);
      return Response.json({ entries: [], next: null });
    });
    await deliver(cronEnv, {
      id: eventId(), type: "run.failed", created: 1_790_000_000,
      data: { agentId, requestId: "run-7", method: "prompt", metadata: { ...metadata, source: "scheduled prompt" }, error: "Out of credit", usage: null },
    });
    expect(finishScheduledRun).toHaveBeenCalledWith({
      workspaceId: metadata.workspace, runId: "run-7", error: "Out of credit", completedAt: 1_790_000_000_000,
    });
    // A message someone sent in the thread is no scheduled run.
    finishScheduledRun.mockClear();
    await deliver(cronEnv, {
      id: eventId(), type: "run.completed", created: 1_790_000_001,
      data: { agentId, requestId: "cm_1", method: "prompt", metadata, usage: null },
    });
    expect(finishScheduledRun).not.toHaveBeenCalled();
  });

  it("records a failed run's error on the thread", async () => {
    const { runEnv, agentId, metadata, threadId, orgStub } = await setup();
    await deliver(runEnv, {
      id: eventId(), type: "run.failed", created: Math.floor(Date.now() / 1000),
      data: { agentId, requestId: "r3", method: "prompt", metadata, error: "Provider unavailable", usage: null },
    });
    const thread = await orgStub.getThread(threadId);
    expect(thread?.last_chat_error_message).toBe("Provider unavailable");
    expect(thread?.chat_error_count).toBe(1);
  });

  it("shows camelRun's refusal of camelAI's own tenant as a camelAI problem, and alerts", async () => {
    const { runEnv, agentId, metadata, threadId, orgStub } = await setup();
    const alerts: string[] = [];
    const logged = vi.spyOn(console, "error").mockImplementation((line: unknown) => { alerts.push(String(line)); });
    await deliver(runEnv, {
      id: eventId(), type: "run.failed", created: Math.floor(Date.now() / 1000),
      data: { agentId, requestId: "r-cap", method: "prompt", metadata, code: "monthly_cap_exceeded", error: "Monthly spending cap of $5 reached.", usage: null },
    });
    logged.mockRestore();
    const thread = await orgStub.getThread(threadId);
    expect(thread?.last_chat_error_message).toBe(RUNTIME_FUNDING_USER_MESSAGE);
    expect(thread?.last_chat_error_message).not.toContain("$5");
    expect(alerts.some((line) => line.includes('"event":"ops_alert"') && line.includes("runtime_tenant_funding_blocked"))).toBe(true);
  });

  it("refuses a v2 send that camelRun refused for tenant funding with camelAI's message", async () => {
    const original = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (!String(input).startsWith("https://run.camelai.com/v2/agents/a1/runs")) return original(input, init);
      return Response.json({ error: { code: "monthly_cap_exceeded", message: "Monthly spending cap of $5 reached." } }, { status: 402 });
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = await v2Json(
      { ...env, AGENT_RUNTIME_V2_API_TOKEN: "v2-tenant-test" } as never, "/agents/a1/runs", { method: "POST", body: { prompt: "hi" } },
    ).catch((error: unknown) => error);
    logged.mockRestore();
    expect(refused).toBeInstanceOf(RuntimeApiError);
    expect((refused as RuntimeApiError).message).toBe(RUNTIME_FUNDING_USER_MESSAGE);
    expect((refused as RuntimeApiError).status).toBe(402);
    expect((refused as RuntimeApiError).code).toBe("runtime_funding_unavailable");
    // A run's own spend limit is the user's and keeps its words.
    vi.mocked(globalThis.fetch).mockImplementation(async () =>
      Response.json({ error: { code: "spend_limit_exceeded", message: "Run spend limit exceeded" } }, { status: 402 }));
    const limited = await v2Json({ ...env, AGENT_RUNTIME_V2_API_TOKEN: "v2-tenant-test" } as never, "/agents/a1/runs", { method: "POST", body: {} })
      .catch((error: unknown) => error);
    expect((limited as RuntimeApiError).message).toBe("Run spend limit exceeded");
  });

  it.each(["turn_limit", "agent_loop_limit"])("does not record a %s completion as an error or fail its scheduled run", async (stopped) => {
    const { runEnv, agentId, metadata, threadId, orgStub, streaming } = await setup({ source: "scheduled" });
    const finishScheduledRun = vi.fn(async () => true);
    const cronEnv = {
      ...runEnv,
      WORKSPACE_CRON: { idFromName: (name: string) => name, get: () => ({ finishScheduledRun }) },
    } as unknown as Env;
    await deliver(cronEnv, {
      id: eventId(), type: "run.completed", created: 1_790_000_000,
      data: { agentId, requestId: "limited-run", metadata: { ...metadata, source: "scheduled prompt" }, stopped },
    });
    const thread = await orgStub.getThread(threadId);
    expect(thread?.chat_error_count ?? 0).toBe(0);
    expect(thread?.last_chat_error_message ?? null).toBeNull();
    expect(streaming).toHaveBeenCalledWith(threadId, false, expect.objectContaining({ clearOnlyIfRunning: true }));
    expect(finishScheduledRun).toHaveBeenCalledWith(expect.objectContaining({ runId: "limited-run", error: null }));
  });

  it("records paused spend stops as errors and finishes scheduled runs", async () => {
    const { runEnv, agentId, metadata, threadId, orgStub, streaming } = await setup({ source: "scheduled" });
    const finishScheduledRun = vi.fn(async () => true);
    const cronEnv = {
      ...runEnv,
      WORKSPACE_CRON: { idFromName: (name: string) => name, get: () => ({ finishScheduledRun }) },
    } as unknown as Env;
    await deliver(cronEnv, {
      id: eventId(), type: "run.completed", created: 1_790_000_000,
      data: { agentId, requestId: "budget-run", metadata: { ...metadata, source: "scheduled prompt" },
        status: "paused", stoppedReason: "budget_reached", stopped: "spend_limit", code: "spend_limit", limit: 1 },
    });
    expect((await orgStub.getThread(threadId))?.last_chat_error_message).toBe("The run reached its spend limit");
    expect(streaming).toHaveBeenCalledWith(threadId, false, expect.objectContaining({ clearOnlyIfRunning: true }));
    expect(finishScheduledRun).toHaveBeenCalledWith(expect.objectContaining({ runId: "budget-run", error: "The run reached its spend limit" }));
  });

  it("records a stop as no error: the stopped turn goes idle, the runs it cancelled change nothing", async () => {
    const { runEnv, agentId, metadata, threadId, orgStub, streaming } = await setup();
    const created = Math.floor(Date.now() / 1000);
    await deliver(runEnv, {
      id: eventId(), type: "run.failed", created,
      data: { agentId, requestId: "r6", method: "prompt", metadata, error: "The run was aborted", code: "aborted", usage: null },
    });
    expect(streaming).toHaveBeenCalledWith(threadId, false, expect.objectContaining({ clearOnlyIfRunning: true }));
    let thread = await orgStub.getThread(threadId);
    expect(thread?.chat_error_count ?? 0).toBe(0);
    expect(thread?.last_chat_error_message ?? null).toBeNull();
    expect(thread?.last_assistant_completed_at).toBeGreaterThanOrEqual(created * 1000);
    const completedAt = thread?.last_assistant_completed_at;

    // A message queued (or steered and not yet read) behind it, cancelled by the stop.
    streaming.mockClear();
    await deliver(runEnv, {
      id: eventId(), type: "run.failed", created: created + 1,
      data: { agentId, requestId: "r7", method: "prompt", metadata, error: "Cancelled by a stop", code: "cancelled", usage: null },
    });
    expect(streaming).not.toHaveBeenCalled();
    thread = await orgStub.getThread(threadId);
    expect(thread?.chat_error_count ?? 0).toBe(0);
    expect(thread?.last_assistant_completed_at).toBe(completedAt);
  });

  it("finishes a scheduled prompt's run that a stop cancelled", async () => {
    const { runEnv, agentId, metadata, streaming } = await setup({ source: "scheduled" });
    const finishScheduledRun = vi.fn(async () => true);
    const cronEnv = {
      ...runEnv,
      WORKSPACE_CRON: { idFromName: (name: string) => name, get: () => ({ finishScheduledRun }) },
    } as unknown as Env;
    await deliver(cronEnv, {
      id: eventId(), type: "run.failed", created: 1_790_000_000,
      data: { agentId, requestId: "run-8", method: "prompt", metadata: { ...metadata, source: "scheduled prompt" }, error: "Cancelled by a stop", code: "cancelled", usage: null },
    });
    expect(finishScheduledRun).toHaveBeenCalledWith({
      workspaceId: metadata.workspace, runId: "run-8", error: "Cancelled by a stop", completedAt: 1_790_000_000_000,
    });
    expect(streaming).not.toHaveBeenCalled();
  });

  it("only clears running for a turn that waits on input, and ignores a steered message's end", async () => {
    const { runEnv, agentId, metadata, threadId, orgStub, streaming } = await setup();
    await deliver(runEnv, {
      id: eventId(), type: "run.completed", created: Math.floor(Date.now() / 1000),
      data: { agentId, requestId: "r4", method: "prompt", metadata, stopped: "input_required", inputIds: ["in_1"] },
    });
    expect(streaming).toHaveBeenCalledWith(threadId, false, { clearOnlyIfRunning: true });
    expect((await orgStub.getThread(threadId))?.last_assistant_completed_at ?? null).toBeNull();
    streaming.mockClear();
    await deliver(runEnv, {
      id: eventId(), type: "run.completed", created: 1,
      data: { agentId, requestId: "r5", method: "prompt", metadata, steeredInto: "r1" },
    });
    expect(streaming).not.toHaveBeenCalled();
  });

  it("records a handler failure and answers an error, so the runtime delivers the event again", async () => {
    const { runEnv, agentId, metadata } = await setup();
    const writes = { writeDataPoint: vi.fn() };
    const errors = { writeDataPoint: vi.fn() };
    const failing = {
      ...runEnv,
      OBSERVABILITY_EVENTS: writes,
      ERROR_ANALYTICS: errors,
      WORKSPACE: { idFromName: (name: string) => name, get: () => ({ recordThreadStreaming: async () => { throw new Error("workspace unavailable"); } }) },
    } as unknown as Env;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const event = { id: eventId(), type: "run.started", created: 1, data: { agentId, requestId: "r", method: "prompt", metadata } };
    await expect(deliver(failing, event)).rejects.toThrow("workspace unavailable");
    const [{ blobs }] = writes.writeDataPoint.mock.calls[0] as [{ blobs: string[] }];
    expect(blobs.slice(0, 5)).toEqual(["runtime_event_handler_failed", "error", "agent_runtime_events", "run.started", "failed"]);
    expect(errors.writeDataPoint).toHaveBeenCalledTimes(1);
    // Not marked seen: the redelivery is handled.
    expect(await testEnv.APP_KV.get(`agent-runtime:event:${event.id}`)).toBeNull();
  });

  it("records an event for no known runtime thread", async () => {
    const { runEnv, metadata } = await setup();
    const writes = { writeDataPoint: vi.fn() };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await deliver({ ...runEnv, OBSERVABILITY_EVENTS: writes } as unknown as Env, {
      id: eventId(), type: "run.completed", created: 1, data: { agentId: "client_other", requestId: "r", method: "prompt", metadata },
    });
    expect(response.status).toBe(204);
    const [{ blobs }] = writes.writeDataPoint.mock.calls[0] as [{ blobs: string[] }];
    expect(blobs.slice(0, 5)).toEqual(["runtime_event_unknown_thread", "warn", "agent_runtime_events", "run.completed", "unknown_thread"]);
  });

  it("acknowledges events for agents that are not the thread's, without acting", async () => {
    const { runEnv, metadata, streaming } = await setup();
    const response = await deliver(runEnv, {
      id: eventId(), type: "run.started", created: 1, data: { agentId: "client_other", requestId: "r", method: "prompt", metadata },
    });
    expect(response.status).toBe(204);
    expect(streaming).not.toHaveBeenCalled();
  });
});
