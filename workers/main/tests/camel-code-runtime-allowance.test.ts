import { doCap } from './test-helpers';
import { afterEach, describe, expect, it, vi } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { BillingPlan } from "../../../src/types";
import { encryptCredentials } from "../../../src/lib/integration-crypto";
import { CAMEL_CODE_LLM_MODEL, stringifyStoredLlmProviderConfig } from "../../../src/lib/llm-provider-config";
import type { ChatEnv } from "../src/chat-thread/types";
import { startRuntimeTurn, prewarmThreadAgent } from "../src/agent-runtime/thread-runtime";
import { startChannelRuntimeTurn } from "../src/agent-runtime/channel-turns";
import { startScheduledRuntimeTurn } from "../src/agent-runtime/scheduled-turns";
import { readCamelCodeDailyAllowance, reserveCamelCodeRuntimeTurn } from "../src/agent-runtime/camel-code-allowance";
import { v2RuntimeUrl } from "../src/agent-runtime/runtime-api";
import { createOrg, createUser, updateUserProfile, type TestEnv } from "./test-helpers";
import type { WorkspaceCronDO } from "../src/workspace-cron";

const testEnv = env as unknown as TestEnv;
const RUNTIME = "https://allowance-runtime.test";
const runtimeEnv = {
  ...(env as unknown as ChatEnv),
  AGENT_RUNTIME_URL: RUNTIME,
  AGENT_RUNTIME_API_TOKEN: "test-operator",
  AGENT_RUNTIME_TENANT: "allowance-tests",
  AGENT_RUNTIME_DEFINITION: "def_test",
  CF_ACCOUNT_ID: "test-account",
  CF_GATEWAY_NAME: "test-gateway",
  AI_GATEWAY_AUTH_TOKEN: "test-gateway-token",
} as ChatEnv;
const v2Env = {
  ...runtimeEnv,
  WORKER_BASE_URL: "https://staging.camelai.dev",
  AGENT_RUNTIME_V2_TENANT: "test-tenant",
  AGENT_RUNTIME_V2_API_TOKEN: "test-key",
  AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "test-webhook",
} as ChatEnv;

function fakeRuntime(promptStatus = 202, failFirstPrompt = false) {
  const calls: Array<{ method: string; path: string }> = [];
  let failed = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== RUNTIME && url.origin !== new URL(v2RuntimeUrl(v2Env)).origin) {
      throw new Error(`Unexpected external request: ${url.origin}`);
    }
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname });
    if (method === "POST" && url.pathname === "/v1/agents") {
      return Response.json({ id: "agt_allowance" }, { status: 201 });
    }
    if (method === "PUT" && url.pathname.startsWith("/v2/agents/")) {
      return Response.json({ id: "agt_allowance" });
    }
    if (url.pathname.endsWith("/prompt") || url.pathname.endsWith("/runs")) {
      const body = JSON.parse(String(init?.body));
      if (failFirstPrompt && !failed) {
        failed = true;
        throw new TypeError("Network response was lost");
      }
      return promptStatus === 202
        ? Response.json({ id: body.requestId ?? "run_test", idempotencyKey: body.idempotencyKey, state: "running", status: "queued" }, { status: 202 })
        : Response.json({ error: "Test refusal" }, { status: promptStatus });
    }
    if (url.pathname.endsWith("/state")) return Response.json({ requests: [] });
    return Response.json({});
  });
  return calls;
}

async function fixture(plan: BillingPlan = "payg", runtimeVersion: "v1" | "v2" = "v1") {
  const { userId } = await createUser(testEnv, `runtime-allowance-${crypto.randomUUID()}@example.test`, "password123", "Owner");
  const { org, defaultWorkspaceId } = await createOrg(testEnv, "Runtime allowance", userId, { billingPlan: plan });
  const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
  const thread = await orgStub.createThread(defaultWorkspaceId, "camelCode", userId);
  await orgStub.updateThreadModel(thread.id, CAMEL_CODE_LLM_MODEL);
  await orgStub.pinThreadRuntime(thread.id, null, runtimeVersion);
  return {
    orgStub,
    context: { orgId: org.id, workspaceId: defaultWorkspaceId, threadId: thread.id, userId, userName: "Owner", userEmail: null },
  };
}

async function send(setup: Awaited<ReturnType<typeof fixture>>, id: string, settings = runtimeEnv) {
  const pending: Promise<unknown>[] = [];
  const result = await startRuntimeTurn(settings, {
    context: setup.context,
    row: (await setup.orgStub.getThreadRuntime(setup.context.threadId))!,
    sender: { userId: setup.context.userId, userName: setup.context.userName, userEmail: null },
    text: "Private test message must not appear in telemetry",
    clientMessageId: id,
    waitUntil: (promise) => { pending.push(promise); },
  });
  await Promise.allSettled(pending);
  return result;
}

async function exhaust(setup: Awaited<ReturnType<typeof fixture>>) {
  const allowance = await setup.orgStub.getCamelCodeDailyAllowance();
  await runInDurableObject(setup.orgStub, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT OR REPLACE INTO camel_code_daily_usage (day_key, used) VALUES (?, ?)",
      new Date().toISOString().slice(0, 10), allowance.limit!,
    );
  });
}

function failingCounter(method: "getCamelCodeDailyAllowance" | "reserveCamelCodeDailyMessage" | "settleCamelCodeDailyMessage"): ChatEnv {
  return {
    ...runtimeEnv,
    ORG: {
      idFromName: runtimeEnv.ORG.idFromName.bind(runtimeEnv.ORG),
      get: (id: DurableObjectId) => {
        const stub = runtimeEnv.ORG.get(id);
        return new Proxy(stub, {
          get(target, key) {
            if (key === method) return () => { throw new Error("private storage failure"); };
            const value = Reflect.get(target, key);
            // RPC methods proxy property access too: `.bind` would call a
            // remote method named "bind" rather than bind a local function.
            return typeof value === "function"
              ? (...args: unknown[]) => Reflect.apply(value, target, args)
              : value;
          },
        });
      },
    } as ChatEnv["ORG"],
  };
}

afterEach(() => vi.restoreAllMocks());

describe("camelCode runtime allowance admission", () => {
  it("uses one OrgDO call for each allowance read or prepared admission", async () => {
    const setup = await fixture();
    const orgInfo = await setup.orgStub.getInfo();
    const calls: string[] = [];
    const settings = {
      ...runtimeEnv,
      ORG: {
        idFromName: runtimeEnv.ORG.idFromName.bind(runtimeEnv.ORG),
        get: (id: DurableObjectId) => {
          const stub = runtimeEnv.ORG.get(id);
          return new Proxy(stub, {
            get(target, key) {
              const value = Reflect.get(target, key);
              if (typeof value !== "function") return value;
              return (...args: unknown[]) => {
                calls.push(String(key));
                return Reflect.apply(value, target, args);
              };
            },
          });
        },
      } as ChatEnv["ORG"],
    };
    await readCamelCodeDailyAllowance(settings, setup.context);
    expect(calls).toEqual(["getCamelCodeDailyAllowance"]);
    calls.length = 0;
    await reserveCamelCodeRuntimeTurn(settings, setup.context, "single-rpc", orgInfo);
    expect(calls).toEqual(["reserveCamelCodeDailyMessage"]);
  });

  it("enforces actual hosted v2 run admission with idempotent last-message retries", async () => {
    const setup = await fixture("payg", "v2");
    await runInDurableObject(setup.orgStub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO camel_code_daily_usage (day_key, used) VALUES (?, 24)",
        new Date().toISOString().slice(0, 10),
      );
    });
    const calls = fakeRuntime();
    expect(await send(setup, "v2_last", v2Env)).toMatchObject({ status: "accepted" });
    expect(await send(setup, "v2_last", v2Env)).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(25);
    expect(calls.filter((call) => call.path.endsWith("/runs"))).toHaveLength(2);
    calls.length = 0;
    expect(await send(setup, "v2_over", v2Env)).toMatchObject({ status: "error", code: "camel_code_daily_limit" });
    expect(calls.some((call) => call.path.endsWith("/runs"))).toBe(false);
  });

  it("retains an ambiguous failed send so a successful retry counts only once", async () => {
    const setup = await fixture("payg", "v2");
    fakeRuntime(202, true);
    await expect(send(setup, "ambiguous", v2Env)).rejects.toThrow("Network response was lost");
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(1);
    expect(await send(setup, "ambiguous", v2Env)).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(1);
  });

  it("counts accepted turns once, not prewarming; refuses before prompting at the limit", async () => {
    const setup = await fixture();
    const telemetry = vi.fn();
    const settings = { ...runtimeEnv, OBSERVABILITY_EVENTS: { writeDataPoint: telemetry } as unknown as AnalyticsEngineDataset };
    const calls = fakeRuntime();
    await prewarmThreadAgent(settings, setup.context, setup.context.userId);
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(0);
    expect(await send(setup, "accepted", settings)).toMatchObject({ status: "accepted" });
    expect(await send(setup, "accepted", settings)).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(1);
    await exhaust(setup);
    calls.length = 0;
    expect(await send(setup, "over", settings)).toMatchObject({
      status: "error", code: "camel_code_daily_limit", details: { count: 25, limit: 25, remaining: 0 },
      error: expect.stringContaining("You've used today's 25 free camelCode messages"),
    });
    expect(calls.some((call) => call.path.endsWith("/prompt") || call.path === "/v1/agents")).toBe(false);
    const refusal = telemetry.mock.calls.map(([point]) => point).find((point) => point.blobs[0] === "camel_code_daily_limit");
    expect(refusal.blobs[4]).toBe("refused");
    expect(refusal.blobs[10]).toBe(setup.context.orgId);
    expect(refusal.blobs[14]).toBe("payg");
    expect(refusal.doubles.slice(3, 5)).toEqual([25, 25]);
    expect(JSON.stringify(telemetry.mock.calls)).not.toContain("Private test message");
  });

  it("lets a paid org with usable credits switch to a hosted credit-billed model", async () => {
    const setup = await fixture("starter");
    await setup.orgStub.updateBillingState({ billing_credit_grant_total_cents: 1000 }, await doCap("OrgDO.updateBillingState"));
    const calls = fakeRuntime();
    await exhaust(setup);
    expect(await send(setup, "refused")).toMatchObject({
      status: "error", code: "camel_code_daily_limit",
      error: expect.stringContaining("Pick a different model to keep going on your credits"),
    });
    await setup.orgStub.updateThreadModel(setup.context.threadId, "sonnet");
    expect(await send(setup, "paid-model")).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(150);
    expect(calls.some((call) => call.path.endsWith("/prompt"))).toBe(true);
  });

  it.each(["v1", "v2"] as const)("preserves the chosen model after a %s fallback is refused", async (version) => {
    const setup = await fixture("starter", version);
    await setup.orgStub.updateBillingState({ billing_credit_grant_total_cents: 0, billing_credit_purchase_total_cents: 0 }, await doCap("OrgDO.updateBillingState"));
    await setup.orgStub.updateThreadModel(setup.context.threadId, "sonnet");
    await exhaust(setup);
    const calls = fakeRuntime();
    expect(await send(setup, "no-credits", version === "v2" ? v2Env : runtimeEnv)).toMatchObject({
      status: "error", code: "camel_code_daily_limit",
      details: { plan: "starter", recovery: { kind: "buy_credits", canManageBilling: true, hasByok: false } },
      error: expect.stringContaining("Buy credits"),
    });
    expect((await setup.orgStub.getThread(setup.context.threadId))?.model).toBe("sonnet");
    expect(calls.some((call) => call.path.endsWith("/runs") || call.path.endsWith("/prompt"))).toBe(false);
  });

  it.each(["v1", "v2"] as const)("returns the accepted %s fallback banner and persists only on v1", async (version) => {
    const setup = await fixture("starter", version);
    await setup.orgStub.updateBillingState({ billing_credit_grant_total_cents: 0, billing_credit_purchase_total_cents: 0 }, await doCap("OrgDO.updateBillingState"));
    await setup.orgStub.updateThreadModel(setup.context.threadId, "sonnet");
    fakeRuntime();
    expect(await send(setup, "accepted-fallback", version === "v2" ? v2Env : runtimeEnv)).toMatchObject({
      status: "accepted", fallback: { fromModel: "sonnet", toModel: CAMEL_CODE_LLM_MODEL },
    });
    expect((await setup.orgStub.getThread(setup.context.threadId))?.model)
      .toBe(version === "v2" ? "sonnet" : CAMEL_CODE_LLM_MODEL);
    if (version === "v2") {
      await setup.orgStub.updateBillingState({ billing_credit_grant_total_cents: 1000 }, await doCap("OrgDO.updateBillingState"));
      expect(await send(setup, "credits-restored", v2Env)).toMatchObject({ status: "accepted", fallback: null });
      expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(1);
    }
  });

  it.each(["past_due", "canceled"] as const)("uses the Free allowance and payment recovery for %s billing", async (billingStatus) => {
    const setup = await fixture("pro");
    await setup.orgStub.updateBillingState({ billing_status: billingStatus, billing_credit_grant_total_cents: 1000 }, await doCap("OrgDO.updateBillingState"));
    const model = billingStatus === "canceled" ? CAMEL_CODE_LLM_MODEL : "sonnet";
    await setup.orgStub.updateThreadModel(setup.context.threadId, model);
    await exhaust(setup);
    fakeRuntime();
    expect(await send(setup, "payment-required")).toMatchObject({
      status: "error", code: "camel_code_daily_limit",
      details: { plan: "payg", limit: 25, recovery: { kind: "payment_required" } },
      error: expect.stringContaining("Update your payment method"),
    });
    expect((await setup.orgStub.getThread(setup.context.threadId))?.model).toBe(model);
    await setup.orgStub.updateBillingState({ billing_status: "active", billing_plan: "pro" }, await doCap("OrgDO.updateBillingState"));
    await setup.orgStub.updateThreadModel(setup.context.threadId, "sonnet");
    expect(await send(setup, "payment-recovered")).toMatchObject({ status: "accepted" });
  });

  it("reports a member's existing own-key model without exposing billing actions", async () => {
    const setup = await fixture("team");
    const { userId } = await createUser(testEnv, `allowance-member-${crypto.randomUUID()}@example.test`, "password123", "Member");
    await setup.orgStub.addMember(userId, "member", setup.context.userId, undefined, await doCap("OrgDO.addMember"));
    const encrypted = await encryptCredentials({ api_key: "sk-ant-test" }, testEnv.INTEGRATION_SECRET_KEY ?? "test-secret");
    await setup.orgStub.setLlmProviderConfig("anthropic", encrypted, stringifyStoredLlmProviderConfig({}), setup.context.userId, await doCap("OrgDO.setLlmProviderConfig"));
    setup.context.userId = userId;
    await exhaust(setup);
    fakeRuntime();
    expect(await send(setup, "member-refused")).toMatchObject({
      status: "error", code: "camel_code_daily_limit",
      details: { recovery: { kind: "buy_credits", canManageBilling: false, hasByok: true } },
      error: expect.stringContaining("Switch this thread to your own-key model"),
    });
  });

  it("never counts or blocks BYOK turns at the camelCode limit", async () => {
    const setup = await fixture();
    const encrypted = await encryptCredentials({ api_key: "sk-ant-test" }, testEnv.INTEGRATION_SECRET_KEY ?? "test-secret");
    await setup.orgStub.setLlmProviderConfig("anthropic", encrypted, stringifyStoredLlmProviderConfig({}), setup.context.userId, await doCap("OrgDO.setLlmProviderConfig"));
    await setup.orgStub.updateThreadModel(setup.context.threadId, "sonnet");
    await exhaust(setup);
    fakeRuntime();
    expect(await send(setup, "byok")).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(25);
  });

  it("exempts enterprise", async () => {
    const setup = await fixture("enterprise");
    fakeRuntime();
    expect(await send(setup, "exempt")).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(0);
    expect(await readCamelCodeDailyAllowance(runtimeEnv, setup.context)).toBeNull();
  });

  it("caps a superuser's own org without an explicit org exemption", async () => {
    const setup = await fixture();
    await updateUserProfile(testEnv, setup.context.userId, { is_superuser: true });
    await exhaust(setup);
    fakeRuntime();
    expect(await send(setup, "personal-not-exempt")).toMatchObject({ status: "error", code: "camel_code_daily_limit" });
    expect(await readCamelCodeDailyAllowance(runtimeEnv, setup.context)).toMatchObject({ limit: 25, remaining: 0 });
  });

  it.each(["acting_superuser", "creator_superuser"] as const)("does not exempt a customer org for %s", async (exemption) => {
    const setup = await fixture("team");
    const creatorId = setup.context.userId;
    const { userId } = await createUser(testEnv, `customer-member-${crypto.randomUUID()}@example.test`, "password123", "Member");
    await setup.orgStub.addMember(userId, "member", creatorId, undefined, await doCap("OrgDO.addMember"));
    setup.context.userId = userId;
    await updateUserProfile(testEnv, exemption === "acting_superuser" ? userId : creatorId, { is_superuser: true });
    await exhaust(setup);
    fakeRuntime();
    expect(await send(setup, "not-exempt")).toMatchObject({ status: "error", code: "camel_code_daily_limit" });
    expect(await readCamelCodeDailyAllowance(runtimeEnv, setup.context)).toMatchObject({ limit: 900 });
  });

  it("counts and emits would-block telemetry in observe mode", async () => {
    const setup = await fixture();
    await exhaust(setup);
    const telemetry = vi.fn();
    fakeRuntime();
    expect(await send(setup, "observed", {
      ...runtimeEnv, CAMEL_CODE_DAILY_LIMITS_MODE: "observe",
      OBSERVABILITY_EVENTS: { writeDataPoint: telemetry } as unknown as AnalyticsEngineDataset,
    })).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(26);
    const event = telemetry.mock.calls.map(([point]) => point).find((point) => point.blobs[0] === "camel_code_daily_limit");
    expect(event.blobs[4]).toBe("would_block");
    expect(event.doubles.slice(3, 5)).toEqual([26, 25]);
    expect(await readCamelCodeDailyAllowance({ ...runtimeEnv, CAMEL_CODE_DAILY_LIMITS_MODE: "observe" }, setup.context))
      .toMatchObject({ count: 26, limit: null, remaining: null });
  });

  it.each(["reserveCamelCodeDailyMessage", "settleCamelCodeDailyMessage"] as const)("fails open and records an error when %s fails", async (method) => {
    const setup = await fixture();
    const errors = vi.fn();
    fakeRuntime();
    const settings = { ...failingCounter(method), ERROR_ANALYTICS: { writeDataPoint: errors } as unknown as AnalyticsEngineDataset };
    expect(await send(setup, `failure-${method}`, settings)).toMatchObject({ status: "accepted" });
    expect(errors.mock.calls.some(([point]) => point.blobs[0] === "camel_code_daily_limit_error" && point.blobs[3] === "fail_open")).toBe(true);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("private storage failure");
  });

  it("fails open on allowance reads and releases a definitively rejected prompt", async () => {
    const setup = await fixture();
    const errors = vi.fn();
    const settings = { ...failingCounter("getCamelCodeDailyAllowance"), ERROR_ANALYTICS: { writeDataPoint: errors } as unknown as AnalyticsEngineDataset };
    expect(await readCamelCodeDailyAllowance(settings, setup.context)).toBeNull();
    expect(errors).toHaveBeenCalled();
    fakeRuntime(429);
    expect(await send(setup, "busy")).toMatchObject({ status: "busy" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(0);
  });

  it("counts channel turns but exempts scheduled turns even at the limit", async () => {
    const setup = await fixture();
    fakeRuntime();
    expect(await startChannelRuntimeTurn(runtimeEnv, {
      ...setup.context, channelKind: "slack", systemMessage: "Channel context", message: "hello", clientMessageId: "slack_message",
    })).toMatchObject({ status: "accepted" });
    expect(await startScheduledRuntimeTurn(runtimeEnv, {
      ...setup.context, runId: "scheduled_run", trigger: "schedule", message: "scheduled hello",
    })).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(1);
    await exhaust(setup);
    expect(await startChannelRuntimeTurn(runtimeEnv, {
      ...setup.context, channelKind: "email", systemMessage: "Email context", message: "blocked", clientMessageId: "email_message",
    })).toMatchObject({ status: "error", code: "camel_code_daily_limit", error: expect.stringContaining("25 free camelCode messages") });
    expect(await startScheduledRuntimeTurn(runtimeEnv, {
      ...setup.context, runId: "scheduled_blocked", trigger: "schedule", message: "blocked",
    })).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(25);
  });

  it("counts free manual run-now admissions once by runId and refuses at the daily limit", async () => {
    const setup = await fixture();
    const cronEnv = env as unknown as TestEnv & { WORKSPACE_CRON: DurableObjectNamespace<WorkspaceCronDO> };
    const cron = cronEnv.WORKSPACE_CRON.get(cronEnv.WORKSPACE_CRON.idFromName(setup.context.workspaceId));
    const prompt = await cron.createScheduledPrompt({
      workspaceId: setup.context.workspaceId, name: "Manual digest", prompt: "Summarize.",
      cronExpression: "0 9 * * *", createdBy: setup.context.userId, enabled: false,
    });
    setup.context.threadId = prompt.thread_id;
    await setup.orgStub.updateThreadModel(prompt.thread_id, CAMEL_CODE_LLM_MODEL);
    await setup.orgStub.pinThreadRuntime(prompt.thread_id, null, "v1");
    const calls = fakeRuntime();
    // Exercise the real cron manual entrypoint with a local fake runtime.
    const runNow = () => runInDurableObject(cron, async (instance) => {
      const target = instance as unknown as { env: ChatEnv };
      const original = target.env;
      target.env = runtimeEnv;
      try {
        return await instance.runScheduledPromptNow(setup.context.workspaceId, prompt.id);
      } finally {
        target.env = original;
      }
    });
    expect(await runNow()).toMatchObject({ dispatch: { status: "success" } });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(1);
    const runs = await cron.listAutomationRuns(setup.context.workspaceId, { limitPerAutomation: 5 });
    const run = runs[`scheduled_prompt:${prompt.id}`]![0]!;
    expect(run.trigger).toBe("manual");
    expect(await startScheduledRuntimeTurn(runtimeEnv, {
      ...setup.context, trigger: "manual", runId: run.id, message: "Retry the same manual run.",
    })).toMatchObject({ status: "accepted" });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(1);
    await exhaust(setup);
    calls.length = 0;
    expect(await runNow()).toMatchObject({
      dispatch: { status: "error", error: expect.stringContaining("25 free camelCode messages") },
    });
    expect((await setup.orgStub.getCamelCodeDailyAllowance()).count).toBe(25);
    expect(calls.some((call) => call.path.endsWith("/prompt") || call.path.endsWith("/runs"))).toBe(false);
  });
});
