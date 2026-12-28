import { env as bindings } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
// Load the model catalog during suite setup so the first upsert measures the request itself.
import "@earendil-works/pi-ai/compat";
import { encryptCredentials } from "../../../src/lib/integration-crypto";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";
import type { OrgModelPickerConfig } from "../../../src/types";
import { CAMEL_CODE_RUNTIME_MODEL } from "../src/agent-runtime/model-routes";
import { RUNTIME_FUNDING_USER_MESSAGE } from "../src/agent-runtime/runtime-funding";
import { DynamicCamelRunService } from "../../dispatcher/src/dynamic/service-proxies";
import { invokeBrokeredVirtualService, type DynamicServiceBroker } from "../src/dynamic-service-broker";
import { createCamelRunAppService } from "../src/camelrun-app-service";
import { appAgentKeyPrefix } from "../src/camelrun-app-routes";
import type { AppAgentSlotReservation } from "../src/identity/org/app-agent-run-slots";
import type { Env } from "../src/types";

const props = { orgId: "org", workspaceId: "ws", appId: "demo--acme" };
const context = { org: "org", workspace: "ws", app: props.appId, key: "chat", billing: "hosted" };
const prefix = "capp.demo--acme.";
const base = "https://run.camelai.com/v2/agents/";
const instance = "c8e1137a-15a6-4df3-b869-6acc4fb34d3b";
const picker: OrgModelPickerConfig = { use_platform_defaults: true, models: [], default_model: null };
function fixture(appInstanceId?: string | null) {
  const getInfo = vi.fn(async () => ({
    billing_status: "active",
    billing_plan: "starter",
    billing_credit_grant_total_cents: 225,
  }));
  const getLlmProviderConfig = vi.fn(async (): Promise<unknown> => null);
  const org = {
    getInfo,
    getLlmProviderConfig,
    getProviderContext: vi.fn(async () => ({
      info: await getInfo(),
      llmProviderConfig: await getLlmProviderConfig(),
    })),
    reserveAppAgentRunSlot: vi.fn(async (): Promise<AppAgentSlotReservation> => ({ ok: true, slotId: "slot" })),
    bindAppAgentRunSlot: vi.fn(async () => {}),
    releaseAppAgentRunSlot: vi.fn(async () => {}),
    getCreditChargeableSpendUsd: vi.fn(async () => 1.5),
    getOpenAiSubscription: vi.fn(async (): Promise<unknown> => null),
    getFreshOpenAiSubscription: vi.fn(async (): Promise<unknown> => null),
    getModelPickerConfig: vi.fn(async () => picker),
  };
  const observe = vi.fn();
  const env = {
    DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
    ORG: { idFromName: (id: string) => id, get: () => org },
    WORKSPACE: {
      idFromName: (id: string) => id,
      get: () => ({ getModelPickerConfig: async () => ({ use_org_defaults: true }) }),
    },
    OBSERVABILITY_EVENTS: { writeDataPoint: observe },
    CF_ACCOUNT_ID: "account",
    CF_GATEWAY_NAME: "gateway",
    CF_GATEWAY_TOKEN: "gateway-token",
    WORKER_BASE_URL: "https://camelai.dev",
    AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "fixture-webhook",
    AGENT_RUNTIME_V2_TENANT: "tenant",
    AGENT_RUNTIME_V2_API_TOKEN: "tenant-test-token",
    INTEGRATION_SECRET_KEY: "test-key",
    APP_KV: { get: async () => null, put: async () => {} },
  } as unknown as Env;
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("Unexpected upstream call");
  });
  const service = createCamelRunAppService({ env, props: appInstanceId === undefined ? props : { ...props, appInstanceId } });
  const call = (method: string, path: string, body?: unknown, headers?: HeadersInit) =>
    service.fetch(
      new Request("https://placeholder.invalid" + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const state = (billing: string, app = appInstanceId ? `${props.appId}@${appInstanceId}` : props.appId, model?: string) =>
    upstream.mockResolvedValueOnce(
      Response.json({
        key: appAgentKeyPrefix(props.appId, appInstanceId) + "chat",
        id: "agt_real",
        model,
        keyScope: billing === "hosted" ? null : "org_org",
        toolIdentity: { subject: "visitor", context: { ...context, app, billing } },
      }),
    );
  const enableByok = async (provider = "openai") => {
    org.getLlmProviderConfig.mockResolvedValue({
      provider,
      config: "{}",
      // A fresh key makes the runtime's cached scope fingerprint distinct for each test.
      credentials_encrypted: await encryptCredentials({ api_key: crypto.randomUUID() }, env.INTEGRATION_SECRET_KEY),
    });
    upstream.mockResolvedValueOnce(Response.json({ ok: true })); // Key scope sync
  };
  return { env, org, upstream, observe, call, state, enableByok };
}
afterEach(() => vi.restoreAllMocks());

describe("CAMELRUN", () => {
  it.each([
    ["", undefined], ["demo.foo", undefined], ["demo@other", undefined],
    ["demo", "a.b"], ["demo", "a@b"], ["demo", "a/b"], ["demo", "a\n"],
  ] as const)("refuses invalid scopes (%j, %j)", (appId, appInstanceId) => {
    expect(() => appAgentKeyPrefix(appId, appInstanceId)).toThrow("Missing app scope");
  });

  it.each([undefined, null, "", instance])("scopes upserts and lists for instance %j", async appInstanceId => {
    const { call, upstream } = fixture(appInstanceId);
    const expectedPrefix = appInstanceId ? `capp.demo--acme@${instance}.` : "capp.demo--acme.";
    upstream.mockResolvedValueOnce(Response.json({ key: expectedPrefix + "chat" }));
    const custom = { appInstance: "app-defined" };
    expect((await call("PUT", "/v2/agents/chat", { toolIdentity: { context: custom } }, { "If-None-Match": "*" })).status).toBe(200);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe(appInstanceId
      ? `https://run.camelai.com/v2/agents/capp.demo--acme%40${instance}.chat`
      : "https://run.camelai.com/v2/agents/capp.demo--acme.chat");
    expect(JSON.parse(String(init?.body)).toolIdentity.context).toStrictEqual({
      ...context, ...custom, app: appInstanceId ? `demo--acme@${instance}` : "demo--acme",
    });
    upstream.mockResolvedValueOnce(Response.json({ agents: [] }));
    expect((await call("GET", "/v2/agents")).status).toBe(200);
    expect(new URL(String(upstream.mock.calls[1][0])).searchParams.get("prefix")).toBe(expectedPrefix);
  });

  it.each(["agt_existing", "capp.someone-else.agent", "chat%20with%20spaces"])(
    "always namespaces %s and replaces app credentials",
    async (segment) => {
      const { call, upstream } = fixture();
      const key = decodeURIComponent(segment);
      upstream.mockResolvedValueOnce(
        Response.json({ id: "agt_native", key: prefix + key, agentToken: "sensitive" }),
      );
      const response = await call("GET", "/v2/agents/" + segment + "?token=ignore", undefined, {
        Authorization: "Bearer placeholder",
      });
      expect(upstream.mock.calls[0][0]).toBe(base + prefix + segment);
      expect(new Headers(upstream.mock.calls[0][1]?.headers).get("Authorization")).toBe(
        "Bearer tenant-test-token",
      );
      expect(await response.json()).toEqual({ id: key, key });
    },
  );
  it.each([
    "/v2/agents/chat/ws",
    "/v2/agents/chat/mcp",
    "/v2/agents/chat/runs/run/files",
    "/v2/definitions",
    "/v2/tokens",
    "/v2/runs",
  ])("denies %s", async (path) => {
    const { call, upstream, observe } = fixture();
    const response = await call("GET", path);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "not_available_in_apps", message: expect.stringContaining(path) },
    });
    expect(upstream).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0][0].blobs.slice(2, 5)).toEqual(["app_agents", "blocked_route", "refused"]);
  });
  it("denies manual compaction, which camelRun does not bill to the org", async () => {
    const { call, upstream } = fixture();
    const response = await call("POST", "/v2/agents/chat/compact", {});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "not_available_in_apps" } });
    expect(upstream).not.toHaveBeenCalled();
  });
  it("lists only its own paginated namespace, including the SDK's unpaginated list", async () => {
    const { call, upstream } = fixture();
    for (const [key, nextCursor] of [
      ["one", "1"],
      ["two", undefined],
    ]) {
      upstream.mockResolvedValueOnce(
        Response.json({
          agents: [{ id: "agt_other", key: prefix + key, agentToken: "token" }],
          nextCursor,
          failures24h: 9876,
        }),
      );
    }
    const response = await call("GET", "/v2/agents?prefix=other");
    expect(await response.json()).toEqual({
      agents: [
        { key: "one", id: "one" },
        { key: "two", id: "two" },
      ],
    });
    expect(upstream.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("prefix"))).toEqual([
      prefix,
      prefix,
    ]);
    expect(new URL(String(upstream.mock.calls[1][0])).searchParams.get("cursor")).toBe("1");
  });
  it("uses the workspace's new-thread default, installs the trusted identity and strips the native token", async () => {
    const { call, org, upstream } = fixture();
    org.getModelPickerConfig.mockResolvedValue({
      use_platform_defaults: false,
      models: [{ id: CAMEL_CODE_LLM_MODEL, added_at: 0 }],
      default_model: CAMEL_CODE_LLM_MODEL,
    } as never);
    upstream.mockResolvedValueOnce(
      Response.json({ key: prefix + "chat", id: "agt_native", agentToken: "not-returned" }, { status: 201 }),
    );
    const response = await call(
      "PUT",
      "/v2/agents/chat",
      {
        instructions: "help",
        toolIdentity: { subject: "customer", context: { team: 1 } },
        builtins: ["web_search", "files"],
        mcpServers: [{ name: "app", url: "https://demo.example/__camelai/agent-tools" }],
      },
      { "If-None-Match": "*" },
    );
    expect(await response.json()).toEqual({ id: "chat", key: "chat" });
    expect(response.status).toBe(201);
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe(base + prefix + "chat");
    expect(init?.method).toBe("PUT");
    expect(new Headers(init?.headers).get("If-None-Match")).toBe("*");
    expect(JSON.parse(String(init?.body))).toEqual({
      model: CAMEL_CODE_RUNTIME_MODEL,
      keyScope: null,
      instructions: "help",
      toolIdentity: { subject: "customer", context: { ...context, team: 1 } },
      builtins: ["web_search", "files"],
      mcpServers: [{ name: "app", url: "https://demo.example/__camelai/agent-tools", auth: { type: "runtime" } }],
    });
  });
  it("creates a missing agent and skips the PUT when the ai-chat config already matches", async () => {
    const { call, upstream } = fixture();
    const server = { name: "app", url: "https://demo.example/__camelai/agent-tools", auth: { type: "runtime" }, deferred: false };
    const config = { instructions: "Offer ***help***", builtins: ["web_search", "web_fetch"], mcpServers: [server] };
    const agent = { key: prefix + "chat", id: "agt_native", agentToken: "sensitive" };
    upstream.mockResolvedValueOnce(new Response(null, { status: 404 }));
    upstream.mockResolvedValueOnce(Response.json(agent, { status: 201 }));
    expect((await call("PUT", "/v2/agents/chat", config)).status).toBe(201);
    expect(upstream.mock.calls.map(([url, init]) => [url, init?.method ?? "GET"])).toEqual([
      [base + prefix + "chat", "GET"], [base + prefix + "chat", "PUT"],
    ]);
    const written = JSON.parse(String(upstream.mock.calls[1][1]?.body));
    const storedConfig = {
      ...written, mcpServers: [{ deferred: false, auth: server.auth, url: server.url, name: server.name }],
      repoId: "repo", language: "en", activeRunId: "run", lastRun: { status: "running", output: "private run output" },
    };
    upstream.mockClear();
    upstream.mockResolvedValueOnce(Response.json({ ...agent, ...storedConfig }));
    const response = await call("PUT", "/v2/agents/chat", config);
    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual({
      id: "chat", key: "chat", repoId: "repo", branch: null, model: written.model,
      effectiveModel: written.model, language: "en", engine: "pi", created: false,
    });
    expect(upstream).toHaveBeenCalledOnce();
    expect(upstream.mock.calls[0][1]?.method ?? "GET").toBe("GET");
  });
  it.each([
    { mcpServers: [{ name: "external", url: "https://example.test/mcp", headers: { Authorization: "***" } }] },
    { tools: [{ name: "lookup", url: "https://example.test/lookup?token=***" }] },
  ])("writes matching tool config containing a redacted credential (%j)", async config => {
    const { call, upstream } = fixture();
    const stored = {
      ...config, id: "agt_native", key: prefix + "chat", model: CAMEL_CODE_RUNTIME_MODEL,
      keyScope: null, toolIdentity: { subject: "chat", context },
    };
    upstream.mockResolvedValueOnce(Response.json(stored));
    upstream.mockResolvedValueOnce(Response.json({ key: stored.key }));
    const response = await call("PUT", "/v2/agents/chat", { ...config, model: CAMEL_CODE_LLM_MODEL });
    expect(response.status).toBe(200);
    expect(upstream.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "PUT"]);
  });
  it.each([
    { instructions: "old" }, { builtins: ["files", "web_search"] }, { model: "previous" }, { keyScope: "previous" },
    { toolIdentity: { subject: "other", context } },
  ])("updates an existing agent with different config %j", async storedChange => {
    const { call, upstream } = fixture();
    const config = { instructions: "help", builtins: ["web_search", "files"], model: CAMEL_CODE_LLM_MODEL };
    const stored = {
      ...config, model: CAMEL_CODE_RUNTIME_MODEL, keyScope: null, toolIdentity: { subject: "chat", context },
      key: prefix + "chat", activeRunId: "run", ...storedChange,
    };
    upstream.mockResolvedValueOnce(Response.json(stored));
    upstream.mockResolvedValueOnce(Response.json({ key: stored.key }));
    expect((await call("PUT", "/v2/agents/chat", config)).status).toBe(200);
    expect(upstream.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "PUT"]);
  });
  it("returns a failed config read without writing", async () => {
    const { call, upstream } = fixture();
    upstream.mockResolvedValueOnce(new Response("try again", { status: 503, headers: { "Retry-After": "10" } }));
    const response = await call("PUT", "/v2/agents/chat", {});
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("10");
    expect(await response.text()).toBe("try again");
    expect(upstream).toHaveBeenCalledOnce();
  });
  it.each([
    ...["thread", "app", "org", "key", "workspace", "billing"].map((field) => [
      { toolIdentity: { context: { [field]: "spoof" } } },
      field,
    ]),
    ...[
      "keyScope",
      "repoId",
      "workspace",
      "sandbox",
      "network",
      "branch",
      "definition",
      "idleTtlSeconds",
      "browser",
      "skills",
      "dreaming",
      "engine",
      "prompt",
      "compactOnIdle",
      "unknown",
    ].map((field) => [{ [field]: true }, field]),
    [{ spendLimitUsd: 1 }, "on each run"],
    [{ builtins: ["bash"] }, "bash"],
    [{ model: "made-up-model" }, "made-up-model"],
  ])("rejects invalid upsert %j", async (body, reason) => {
    const { call, upstream } = fixture(instance);
    const response = await call("PUT", "/v2/agents/chat", body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid_agent_config", message: expect.stringContaining(String(reason)) },
    });
    expect(upstream).not.toHaveBeenCalled();
  });
  it("refuses a missing Gemini key without checking credits or provisioning a hosted agent", async () => {
    const { env, call, org, upstream } = fixture();
    org.getLlmProviderConfig.mockResolvedValue({
      provider: "gemini", config: "{}",
      credentials_encrypted: await encryptCredentials({}, env.INTEGRATION_SECRET_KEY),
    });
    const response = await call("PUT", "/v2/agents/chat", { model: "gemini-3.8-flash" });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Gemini key is missing");
    expect(org.getCreditChargeableSpendUsd).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ["openai", "gpt-6-luna"],
    ["gemini", "gemini-3.8-flash"],
  ])("syncs the org's %s key before provisioning a BYOK agent", async (provider, model) => {
    const { call, upstream, org, enableByok } = fixture();
    await enableByok(provider);
    upstream.mockResolvedValueOnce(new Response(null, { status: 404 }));
    upstream.mockResolvedValueOnce(Response.json({ id: "agt_real", key: prefix + "chat" }));
    const response = await call("PUT", "/v2/agents/chat", { model });
    expect(await response.json()).toEqual({ id: "chat", key: "chat" });
    expect(upstream.mock.calls[0][0]).toBe(`https://run.camelai.com/v2/key-scopes/org_org/providers/${provider}`);
    expect(JSON.parse(String(upstream.mock.calls[2][1]?.body))).toMatchObject({
      keyScope: "org_org",
      model: `${provider}/${model}`,
      toolIdentity: { subject: "chat", context: { ...context, billing: "byok" } },
    });
    expect(org.getCreditChargeableSpendUsd).not.toHaveBeenCalled();
  });
  it.each([
    { activeRunId: "run", lastRun: null },
    { activeRunId: null, lastRun: { status: "queued" } },
    { activeRunId: null, lastRun: { status: "running" } },
    { activeRunId: null, lastRun: { status: "input_required" } },
  ])("refuses a billing change while a run is open (%j)", async run => {
    const { call, upstream, enableByok } = fixture();
    await enableByok();
    upstream.mockResolvedValueOnce(Response.json({ ...run, toolIdentity: { context } }));
    const response = await call("PUT", "/v2/agents/chat", { model: "gpt-6-luna" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "agent_busy" } });
    const agentCalls = upstream.mock.calls.filter(([url]) => url === base + prefix + "chat");
    expect(agentCalls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET"]);
  });
  it("updates hosted billing to BYOK after the last run completes", async () => {
    const { call, upstream, enableByok } = fixture();
    await enableByok();
    upstream.mockResolvedValueOnce(Response.json({ activeRunId: null, lastRun: { status: "completed" }, toolIdentity: { context } }));
    upstream.mockResolvedValueOnce(Response.json({ key: prefix + "chat" }));
    const response = await call("PUT", "/v2/agents/chat", { model: "gpt-6-luna" });
    expect(response.status).toBe(200);
    const [, init] = upstream.mock.calls[2];
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toMatchObject({ keyScope: "org_org", toolIdentity: { context: { billing: "byok" } } });
  });
  it.each(["%2F", "%00", "k".repeat(201)])("rejects invalid keys before contacting camelRun", async (segment) => {
    const { call, upstream } = fixture();
    expect((await call("GET", "/v2/agents/" + segment)).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });
  it.each(["space ", "space ~", "space ~~", "normal~"])(
    "round-trips the key %j through v2's whitespace trimming",
    async (key) => {
      const { call, upstream } = fixture();
      upstream.mockImplementationOnce(async (url) =>
        Response.json({ key: decodeURIComponent(new URL(String(url)).pathname.split("/").at(-1)!).trim() }),
      );
      expect(await (await call("GET", "/v2/agents/" + encodeURIComponent(key))).json()).toEqual({ key, id: key });
    },
  );
  it("refuses the resolved ChatGPT subscription route", async () => {
    const { call, upstream, org } = fixture();
    const claims = btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } }));
    const credentials = await encryptCredentials(
      { account_id: "account", refresh_token: "refresh", access_token: `e30.${claims}.sig` },
      "test-key",
    );
    org.getFreshOpenAiSubscription.mockResolvedValue({ credentials_encrypted: credentials });
    org.getOpenAiSubscription.mockResolvedValue({});
    const response = await call("PUT", "/v2/agents/chat", { model: "gpt-6-luna" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: expect.stringContaining("ChatGPT subscription") },
    });
    expect(upstream).not.toHaveBeenCalled();
  });
  it("rejects disabled camelCode and uses the org preference when an app omits its model", async () => {
    const { call, upstream, org } = fixture();
    org.getModelPickerConfig.mockResolvedValue({
      ...picker, policy: { allow_camel_code: false, default_model: "opus-5.5" },
    });
    const denied = await call("PUT", "/v2/agents/chat", { model: CAMEL_CODE_LLM_MODEL });
    expect(denied.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
    upstream.mockResolvedValueOnce(Response.json({ key: prefix + "chat" }));
    const response = await call("PUT", "/v2/agents/chat", {}, { "If-None-Match": "*" });
    expect(response.status).toBe(200);
    expect(JSON.parse(String(upstream.mock.calls[0][1]?.body)).model).toBe("openrouter/anthropic/claude-opus-5.5");
  });

  it.each([
    ["hosted", CAMEL_CODE_RUNTIME_MODEL],
    ["hosted", "azure/gpt-6.2-sol"],
    ["byok", "amazon-bedrock/us.anthropic.claude-opus-5-6"],
    ["byok", "openrouter/anthropic/claude-fable-5.2:nitro"],
    ["byok", "anthropic/claude-opus-5-6"],
  ])("refuses retained %s agent runs and forks after access to %s is revoked", async (billing, model) => {
    const { call, upstream, org, state } = fixture();
    org.getModelPickerConfig.mockResolvedValue({ ...picker, policy: { allow_camel_code: false } });
    for (const action of ["runs", "fork"]) {
      state(billing, props.appId, model);
      const response = await call("POST", "/v2/agents/chat/" + action, action === "fork" ? { key: "child" } : { prompt: "hi" });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "model_unavailable" } });
    }
    expect(upstream.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET"]);
    expect(org.reserveAppAgentRunSlot).not.toHaveBeenCalled();
  });

  it("allows the verified Claude model only on its original app provider", async () => {
    const { call, upstream, org, state } = fixture();
    org.getLlmProviderConfig.mockResolvedValue({
      provider: "anthropic", config: JSON.stringify({ verified_claude_models: ["opus-5.6"] }),
    });
    state("byok", props.appId, "openrouter/anthropic/claude-opus-5.6");
    expect((await call("POST", "/v2/agents/chat/runs", { prompt: "hi" })).status).toBe(403);
    state("byok", props.appId, "anthropic/claude-opus-5-6");
    upstream.mockResolvedValueOnce(Response.json({ id: "run" }));
    expect((await call("POST", "/v2/agents/chat/runs", { prompt: "hi" })).status).toBe(200);
  });

  it("forces asynchronous queued runs and limits hosted spend to the balance", async () => {
    const { call, state, upstream, org } = fixture();
    state("hosted");
    upstream.mockResolvedValueOnce(Response.json({ id: "run_real" }));
    const response = await call("POST", "/v2/agents/chat/runs", { wait: true, prompt: "hi", spendLimitUsd: 80 });
    expect(await response.json()).toEqual({ id: "run_real" });
    expect(org.reserveAppAgentRunSlot).toHaveBeenCalledWith({ appId: props.appId, agentId: "agt_real" });
    expect(org.bindAppAgentRunSlot).toHaveBeenCalledWith("slot", "run_real");
    expect(org.releaseAppAgentRunSlot).not.toHaveBeenCalled();
    expect(JSON.parse(String(upstream.mock.calls[1][1]?.body))).toEqual({
      wait: false,
      prompt: "hi",
      actor: "app-user",
      whileRunning: "queue",
      keyScope: null,
      spendLimitUsd: 0.75,
    });
  });
  it.each([
    ["byok", 60, 25],
    ["byok", undefined, 1],
    ["hosted", 40, 25],
    ["hosted", 0, 0],
  ] as const)("applies run caps for %s, request %s", async (billing, limit, expected) => {
    const { call, org, state, upstream } = fixture();
    const info = await org.getInfo();
    org.getInfo.mockResolvedValue({ ...info, billing_status: "enterprise" });
    org.getInfo.mockClear();
    org.reserveAppAgentRunSlot.mockResolvedValue({ ok: true, slotId: null });
    state(billing);
    upstream.mockResolvedValueOnce(Response.json({}));
    expect(
      (await call("POST", "/v2/agents/chat/runs", { prompt: "hi", actor: "visitor", spendLimitUsd: limit }))
        .status,
    ).toBe(200);
    expect(JSON.parse(String(upstream.mock.calls[1][1]?.body))).toMatchObject({
      actor: "visitor",
      spendLimitUsd: expected,
    });
    expect(org.getCreditChargeableSpendUsd).not.toHaveBeenCalled();
    if (billing === "byok") expect(org.getInfo).not.toHaveBeenCalled();
  });
  it("refuses at the org cap before starting a run and reports the active count and limit", async () => {
    const { org, state, call, observe, upstream } = fixture();
    state("byok");
    org.reserveAppAgentRunSlot.mockResolvedValue({ ok: false, active: 3, limit: 3 });
    const response = await call("POST", "/v2/agents/chat/runs", { prompt: "hi" });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.json()).toEqual({ error: { code: "app_agent_busy",
      message: "This app already has 3 agent replies in progress, the most its plan allows. Try again in a moment." } });
    expect(upstream).toHaveBeenCalledTimes(1);
    const point = observe.mock.calls.find(([p]) => p.blobs[0] === "app_agent_run_cap")?.[0];
    expect(point.blobs.slice(2, 5)).toEqual(["app_agents", "run_start", "refused"]);
    expect(point.blobs.slice(9, 11)).toEqual(["ws", "org"]);
    expect(point.doubles.slice(3, 5)).toEqual([3, 3]);
    expect(org.releaseAppAgentRunSlot).not.toHaveBeenCalled();
  });

  it.each(["refused", "thrown", "malformed", "bind failed"])("releases its reservation when run start is %s", async (failure) => {
    const { org, state, call, upstream } = fixture();
    state("byok");
    if (failure === "thrown") upstream.mockRejectedValueOnce(new Error("upstream unavailable"));
    if (failure === "refused") upstream.mockResolvedValueOnce(Response.json({}, { status: 400 }));
    if (failure === "malformed") upstream.mockResolvedValueOnce(Response.json({}));
    if (failure === "bind failed") {
      upstream.mockResolvedValueOnce(Response.json({ id: "r" }));
      org.bindAppAgentRunSlot.mockRejectedValueOnce(new Error("unavailable"));
    }
    expect((await call("POST", "/v2/agents/chat/runs", { prompt: "hello" })).status).toBe(failure === "refused" ? 400 : 502);
    expect(org.releaseAppAgentRunSlot).toHaveBeenCalledWith({ slotId: "slot" });
  });

  it("releases the slot at the deadline even when the upstream fetch hangs", async () => {
    const { org, state, env, upstream } = fixture();
    state("byok");
    upstream.mockImplementationOnce(() => new Promise(() => {}));
    const service = createCamelRunAppService({ env, props }, 50);
    const response = await service.fetch(new Request("https://app/v2/agents/chat/runs", { method: "POST", body: "{}" }));
    expect(response.status).toBe(504);
    expect(org.releaseAppAgentRunSlot).toHaveBeenCalledWith({ slotId: "slot" });
  });

  it("releases a late reservation when the caller aborts before admission returns", async () => {
    const { org, state, env, upstream } = fixture();
    state("byok");
    let finish!: (value: AppAgentSlotReservation) => void;
    let started!: () => void;
    const reserving = new Promise<void>(resolve => { started = resolve; });
    org.reserveAppAgentRunSlot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; started(); }));
    const controller = new AbortController();
    const service = createCamelRunAppService({ env, props });
    const response = service.fetch(new Request("https://app/v2/agents/chat/runs", {
      method: "POST", body: "{}", signal: controller.signal,
    }));
    await reserving;
    controller.abort();
    expect((await response).ok).toBe(false);
    finish({ ok: true, slotId: "late-slot" });
    await vi.waitFor(() => expect(org.releaseAppAgentRunSlot).toHaveBeenCalledWith({ slotId: "late-slot" }));
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("admits runs beyond a full starter plan as soon as the org becomes enterprise", async () => {
    const { env, state, upstream, call } = fixture();
    env.ORG = (bindings as unknown as Env).ORG;
    const org = env.ORG.get(env.ORG.idFromName(props.orgId));
    await org.createOrg(props.orgId, "Run cap", "owner");
    await org.updateBillingState({ billing_status: "active", billing_plan: "starter" });
    for (let i = 0; i < 3; i++) {
      state("byok");
      upstream.mockResolvedValueOnce(Response.json({ id: "r" + i }));
      expect((await call("POST", "/v2/agents/chat/runs", { prompt: "hi" })).status).toBe(200);
    }
    state("byok");
    expect((await call("POST", "/v2/agents/chat/runs", { prompt: "hi" })).status).toBe(429);
    await org.updateBillingState({ billing_status: "enterprise" });
    for (let i = 3; i < 8; i++) {
      state("byok");
      upstream.mockResolvedValueOnce(Response.json({ id: "r" + i }));
      expect((await call("POST", "/v2/agents/chat/runs", { prompt: "hi" })).status).toBe(200);
    }
  });

  it("reports the shared credit refusal and passes a missing agent through", async () => {
    const { call, org, state, upstream } = fixture();
    state("hosted");
    org.getCreditChargeableSpendUsd.mockResolvedValue(2.25);
    const denied = await call("POST", "/v2/agents/chat/runs", { prompt: "hi" });
    expect(denied.status).toBe(402);
    expect(await denied.json()).toMatchObject({
      error: { code: "credits_exhausted", message: expect.stringContaining("2.25 of 2.25 credits") },
    });
    const missing = { error: { code: "agent_not_found", message: "Missing agent" } };
    upstream.mockResolvedValueOnce(Response.json(missing, { status: 404 }));
    const absent = await call("POST", "/v2/agents/chat/runs", { prompt: "hi" });
    expect(absent.status).toBe(404);
    expect(await absent.json()).toEqual(missing);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
  it.each([
    { files: [] },
    { keyScope: "mine" },
    { browserCredentials: {} },
    { supersedeInputs: true },
    { extra: {} },
    { whileRunning: "steer" },
    { actor: "" },
    { spendLimitUsd: -1 },
  ])("refuses run field %j", async (body) => {
    const { call, state, upstream, org } = fixture();
    state("hosted");
    expect((await call("POST", "/v2/agents/chat/runs", body)).status).toBe(400);
    expect(org.reserveAppAgentRunSlot).not.toHaveBeenCalled();
    expect(upstream.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });
  it.each([props.appId, `${props.appId}@another`])("refuses scoped runs and forks for stored app %j", async (stored) => {
    const { call, state, upstream, org } = fixture(instance);
    for (const action of ["runs", "fork"]) {
      state("hosted", stored);
      const response = await call("POST", "/v2/agents/chat/" + action, action === "fork" ? { key: "child" } : { prompt: "hi" });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "agent_scope_mismatch" } });
    }
    expect(upstream.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET"]);
    expect(org.reserveAppAgentRunSlot).not.toHaveBeenCalled();
  });
  it.each([undefined, instance])("forks with the new key throughout for instance %j and answers inputs without waiting", async appInstanceId => {
    const { call, state, upstream, org } = fixture(appInstanceId);
    const childKey = (appInstanceId ? `capp.demo--acme@${instance}.` : prefix) + "child";
    state("byok");
    upstream.mockResolvedValueOnce(
      Response.json({ key: childKey, id: "agt_child", agentToken: "secret" }),
    );
    expect(await (await call("POST", "/v2/agents/chat/fork", { key: "child", atSeq: 3 })).json()).toEqual({
      key: "child",
      id: "child",
    });
    expect(JSON.parse(String(upstream.mock.calls[1][1]?.body))).toEqual({
      key: childKey,
      atSeq: 3,
      toolIdentity: { subject: "visitor", context: { ...context, key: "child", billing: "byok", app: appInstanceId ? `${props.appId}@${instance}` : props.appId } },
    });
    upstream.mockResolvedValueOnce(Response.json({}));
    await call("POST", "/v2/agents/chat/inputs/in_1", { approved: true, wait: true });
    expect(org.reserveAppAgentRunSlot).not.toHaveBeenCalled();
    expect(JSON.parse(String(upstream.mock.calls[2][1]?.body))).toEqual({
      approved: true,
      wait: false,
      actor: "app-user",
    });
  });
  it("maps tenant funding to camelAI's message", async () => {
    const { call, upstream } = fixture();
    upstream.mockResolvedValueOnce(
      Response.json({ error: { code: "monthly_cap_exceeded", message: "Internal cap" } }, { status: 402 }),
    );
    const response = await call("GET", "/v2/models");
    expect(await response.json()).toMatchObject({ error: { message: RUNTIME_FUNDING_USER_MESSAGE } });
  });
  it("requires the webhook that records the org's charges", async () => {
    const { call, env, upstream } = fixture();
    delete env.AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET;
    expect((await call("POST", "/v2/agents/chat/runs", { prompt: "hi" })).status).toBe(501);
    expect(upstream).not.toHaveBeenCalled();
  });
  it("returns 501 for every route without v2", async () => {
    const { call, env, upstream } = fixture();
    delete env.AGENT_RUNTIME_V2_TENANT;
    for (const path of ["/v2/models", "/v2/tenants"]) {
      const response = await call("GET", path);
      expect(response.status).toBe(501);
      expect(await response.json()).toEqual({
        error: {
          code: "camelrun_unavailable",
          message: "camelRun agents are not available on this camelAI installation.",
        },
      });
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it("passes SSE through the dispatcher and broker before the producer closes", async () => {
    const { env, upstream, observe } = fixture();
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const waits: Promise<unknown>[] = [];
    upstream.mockResolvedValueOnce(
      new Response(stream.readable, { headers: { "Content-Type": "text/event-stream" } }),
    );
    const waitUntil = (promise: Promise<unknown>) => {
      waits.push(promise);
    };
    const scope = { env, props, waitUntil };
    const receiver = {
      ctx: { props, waitUntil },
      env: {
        MAIN_APP_BROKER: {
          invoke: (...[name, forwardedProps, method, args]: Parameters<DynamicServiceBroker["invoke"]>) =>
            invokeBrokeredVirtualService({ ...scope, props: forwardedProps }, name, method, args),
        },
      },
    } as unknown as DynamicCamelRunService;
    const response = await DynamicCamelRunService.prototype.fetch.call(
      receiver,
      new Request("https://app/v2/agents/chat/events?after=2&runId=r&follow=1&token=bad", {
        headers: { Accept: "text/event-stream", "Last-Event-ID": "2" },
      }),
    );
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe(base + prefix + "chat/events?after=2&runId=r&follow=1");
    expect(new Headers(init?.headers).get("Last-Event-ID")).toBe("2");
    expect(observe).toHaveBeenCalledTimes(1);
    const writer = stream.writable.getWriter();
    const reader = response.body!.getReader();
    const first = reader.read();
    await writer.write(new TextEncoder().encode("data: live\n\n"));
    expect(new TextDecoder().decode((await first).value)).toBe("data: live\n\n");
    await writer.close();
    expect((await reader.read()).done).toBe(true);
    await Promise.all(waits);
  });
});
