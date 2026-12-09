import { action as controlGoal, loader as readGoal } from "../../../src/routes/api/threads.$id.goal";
import { action as stopThread } from "../../../src/routes/api/threads.$id.stop";
import { action as sendMessage } from "../../../src/routes/api/threads.$id.messages";
import { loadRuntimeThreadSeed } from "../../../src/lib/runtime-threads.server";
import { createSignedSession } from "../src/signed-session";
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GOAL_BLOCK_REASON_MAX_CHARS, GOAL_DEFAULT_MAX_ITERATIONS, GOAL_RESUME_EXTRA_ITERATIONS,
  GOAL_SUMMARY_MAX_CHARS, goalMarker, parseGoalAutoMessage, parseGoalMessage, type GoalMessageKind } from "../../../src/lib/thread-goal";
import { RUNTIME_REQUEST_ID } from "../../../src/lib/agent-runtime-shared";
import { getThreadUserMessageSources } from "../../../src/lib/thread-title";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";
import { GoalRetryableError, goalAwareUserTurn, goalPromptBlock, pauseThreadGoal, resumeThreadGoal, startThreadGoal } from "../src/agent-runtime/goal-mode";
import { GOAL_REPLACEMENT_TIMEOUT_MS, GOAL_STALL_CONFIRM_MS, GOAL_STALL_MS } from "../src/identity/org/thread-goals";
import { ChatThreadMetadata } from "../src/chat-thread/metadata";
import { CAMEL_CODE_COMPACT_THRESHOLD_TOKENS, CAMEL_CODE_RUNTIME_MODEL } from "../src/agent-runtime/model-routes";
import { RUNTIME_PROMPT_VERSION } from "../src/agent-runtime/runtime-prompt";
import { RUNTIME_FUNDING_USER_MESSAGE } from "../../../src/lib/runtime-funding-errors";
import { getOrgBanIdKey, getUserBanIdKey } from "../src/ban-list";
import { __testing } from "../src/code-mode-tools";
import { createPiSystemPrompt } from "../src/pi-system-prompt";
import { agentMcpTools, authorizeRuntimeIdentity } from "../src/routes/agent-mcp";
import { handleAgentRuntimeEventsRequest } from "../src/routes/agent-runtime-events";
import { handleAgentRuntimeV2Events } from "../src/routes/agent-runtime-v2-events";
import type { Env } from "../src/types";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;
const secret = "goal-webhook-secret";
const agentId = "client_goal";
const runId = "run_original";
const objective = "Finish the private goal objective";
afterEach(() => vi.restoreAllMocks());

async function signed(event: { id: string }, version: "v1" | "v2") {
  const body = JSON.stringify(event);
  const timestamp = Math.floor(Date.now() / 1000);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const payload = version === "v2" ? `${timestamp}.${body}` : `${event.id}.${timestamp}.${body}`;
  const hash = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  const headers = new Headers();
  if (version === "v2") {
    const hex = Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
    headers.set("x-camelrun-signature", `t=${timestamp},v1=${hex}`);
  } else {
    headers.set("webhook-id", event.id);
    headers.set("webhook-timestamp", String(timestamp));
    headers.set("webhook-signature", "v1," + btoa(String.fromCharCode(...hash)));
  }
  return new Request("https://camel.test/events", { method: "POST", headers, body });
}

async function setup(version: "v1" | "v2" = "v2", billingPlan: "free" | "enterprise" = "free") {
  const { userId } = await createUser(testEnv, `goal-${crypto.randomUUID()}@example.com`, "password", "Goal starter");
  const { org: { id: orgId }, defaultWorkspaceId: workspaceId } = await createOrg(testEnv, "Goal org", userId, { billingPlan });
  const org = testEnv.ORG.get(testEnv.ORG.idFromName(orgId));
  const { id: threadId } = await org.createThread(workspaceId, "Goal thread", userId);
  await org.updateThreadModel(threadId, CAMEL_CODE_LLM_MODEL);
  const row = (await org.setThreadRuntimeAgent(threadId, { agentId, model: CAMEL_CODE_RUNTIME_MODEL,
    keyScope: "hosted", runtimeVersion: version, configured: { promptVersion: RUNTIME_PROMPT_VERSION,
      thinkingLevel: "low", compactThresholdTokens: CAMEL_CODE_COMPACT_THRESHOLD_TOKENS, agentKey: `chiridion-thread-${threadId}` } }))!;
  const sender = { userId, userName: "Goal starter", userEmail: null };
  const context = { orgId, workspaceId, threadId, ...sender };
  const telemetry = vi.fn<(point: { blobs: string[]; doubles: number[] }) => void>();
  const runEnv = {
    ...env, WORKER_BASE_URL: "https://camel.test", CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "test-gateway",
    AGENT_RUNTIME_URL: "https://v1.test", AGENT_RUNTIME_API_TOKEN: "token", AGENT_RUNTIME_TENANT: "tenant",
    AGENT_RUNTIME_DEFINITION: "definition", AGENT_RUNTIME_EVENTS_WEBHOOK_SECRET: btoa(secret),
    AGENT_RUNTIME_V2_TENANT: version === "v2" ? "tenant" : "", AGENT_RUNTIME_V2_API_TOKEN: version === "v2" ? "token" : "",
    AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: secret, OBSERVABILITY_EVENTS: { writeDataPoint: telemetry },
  } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const waitUntil = (p: Promise<unknown>) => { pending.push(p); };
  const flush = () => Promise.all(pending.splice(0));
  const input = { context, sender, row, clientMessageId: "start_1", waitUntil };
  // Seed a confirmed start without charging the fixture's allowance or making a runtime call.
  const start = async (maxIterations = GOAL_DEFAULT_MAX_ITERATIONS, startMessageId = "start_1", startedBy = userId) => {
    const { goal, created } = await org.startThreadGoal({ threadId, maxIterations, startMessageId, startedBy, objective, now: Date.now() });
    if (!goal) throw new Error("Tried to seed a retired start");
    if (created) await org.finishThreadGoalStart({ threadId, goalId: goal.id, epoch: goal.epoch, runId, now: Date.now() });
    return { goal, created };
  };

  type LastRun = { id: string; status: string; inputs: { status: string }[]; idempotencyKey: string | null;
    startedAt?: number; endedAt?: number | null };
  const state: { activeRunId: string | null; lastRun: LastRun } = { activeRunId: null,
    lastRun: { id: runId, status: "completed", inputs: [], idempotencyKey: null } };
  const submissions: { actor: string; prompt: string; idempotencyKey: string; whileRunning: string; text: string; requestId: string }[] = [];
  const runtime = { responseStatus: 202, aborts: 0, cancelled: [] as string[],
    onSubmit: undefined as ((key: string) => Promise<void>) | undefined };
  const acceptedRuns = new Map<string, string>();
  const runs = new Map<string, typeof state.lastRun>();
  const fetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    if (!["run.camelai.com", "v1.test"].includes(url.hostname)) return fetch(request, init);
    const path = url.pathname;
    if (path.endsWith("/runs") || path.endsWith("/prompt")) {
      const body = JSON.parse(String(init?.body));
      expect(init?.method).toBe("POST");
      expect(path).toBe(version === "v2" ? `/v2/agents/${agentId}/runs` : `/v1/agents/${agentId}/prompt`);
      submissions.push(body);
      if (runtime.responseStatus === 402) return Response.json({ error: { code: "monthly_cap_exceeded", message: "Tenant funding" } }, { status: 402 });
      if (runtime.responseStatus >= 400) return Response.json({ error: { message: "runtime unavailable" } }, { status: runtime.responseStatus });
      const key = body.idempotencyKey ?? body.requestId;
      const id = acceptedRuns.get(key) ?? body.requestId ?? "run_" + key;
      const status = acceptedRuns.has(key) && state.lastRun.id === id ? state.lastRun.status : "queued";
      acceptedRuns.set(key, id);
      await runtime.onSubmit?.(key);
      return Response.json({ id, idempotencyKey: body.idempotencyKey, status, state: status === "completed" ? "completed" : "running" });
    }
    if (path.endsWith("/cancel")) {
      expect(init?.method).toBe("POST");
      runtime.cancelled.push(path);
      return Response.json({});
    }
    if (path.endsWith("/inputs") && url.searchParams.get("state") === "pending") return Response.json(state.lastRun.inputs);
    if (path.endsWith("/state")) return Response.json({ requests: [] });
    if (path.endsWith("/abort")) { runtime.aborts++; return Response.json({ aborted: true }); }
    if (init?.method === "GET" && path.startsWith(`/v2/agents/${agentId}/runs/`)) {
      const run = runs.get(path.split("/").pop()!);
      if (run) return Response.json(run);
    }
    if (init?.method === "GET" && path.endsWith(agentId)) return Response.json(state);
    if (init?.method === "PUT" || path.endsWith("/configuration")) return Response.json({ id: agentId });
    throw new Error(`Unexpected runtime call ${init?.method} ${url.pathname}`);
  });
  const metadata = { org: orgId, workspace: workspaceId, thread: threadId };
  function event(outcome = "completed", extra = {}) {
    const id = crypto.randomUUID();
    return version === "v2" ? { id, tenantId: "tenant", type: "run." + outcome, createdAt: Date.now(),
      data: { agentId, runId, actor: userId, context: metadata, ...extra } }
      : { id, type: "run." + outcome, created: Date.now() / 1000, data: { agentId, requestId: runId, metadata, ...extra } };
  }
  async function deliver(e: ReturnType<typeof event>) {
    const req = await signed(e, version);
    const response = version === "v2" ? await handleAgentRuntimeV2Events({ req, env: runEnv })
      : await handleAgentRuntimeEventsRequest(req, runEnv, waitUntil);
    await flush();
    expect(response.status).toBe(204);
  }
  const goal = () => org.getThreadGoal(threadId);
  const tool = new __testing.CodeModeToolsExecutor(runEnv, { props: { ...context, runId } } as never);
  const events = () => telemetry.mock.calls.map(([point]) => point).filter(point => point.blobs[2] === "goal_mode");
  const ban = () => testEnv.APP_KV.put(getOrgBanIdKey(orgId), JSON.stringify({ scope: "org", target_id: orgId, status: "active" }));
  return { org, threadId, context, input, runEnv, start, acceptedRuns, runs, state, submissions, runtime, deliver, event, goal, tool, events, ban, flush };
}

describe("OrgDO thread goals", () => {
  it("reuses a start, compares status and goal id, replaces goals and cleans up run decisions on deletion", async () => {
    const s = await setup();
    const { goal, created } = await s.start();
    expect(created).toBe(true);
    expect(goal).toMatchObject({ id: expect.stringMatching(/^[a-f0-9]{16}$/), status: "active", iterations: 0 });
    expect(await s.start(2)).toEqual({ goal, created: false });
    const key = { threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, userSeq: 0, now: Date.now() };
    const blocked = await s.org.setThreadGoalStatus({ ...key, from: ["active"], status: "blocked", reason: "agent", detail: "access" });
    expect(blocked?.detail).toBe("access");
    expect(await s.org.setThreadGoalStatus({ ...key, from: ["active"], status: "paused", reason: "user" })).toBeNull();
    expect(await s.org.setThreadGoalStatus({ ...key, from: ["blocked"], status: "paused", reason: "user" })).toMatchObject({ detail: "access" });
    const resumed = await s.org.resumeThreadGoal({ ...key, epoch: key.epoch + 1, startedBy: goal.startedBy });
    expect(resumed?.goal).toMatchObject({ detail: null, reason: null });
    await s.org.recordThreadGoalTurn({ ...key, epoch: resumed!.goal.epoch, runId, kind: "resume" });
    await s.org.claimThreadGoalContinuation({ ...key, epoch: resumed!.goal.epoch, runId });
    const replaced = await s.start(1, "start_2");
    expect(replaced.goal.id).not.toBe(goal.id);
    expect(await s.org.endThreadGoal(key)).toBeNull();
    expect(await s.org.claimThreadGoalContinuation({ ...key, runId })).toMatchObject({ action: "not_active" });
    const rows = () => runInDurableObject(s.org, (_instance, ctx) =>
      ctx.storage.sql.exec<{ goal_id: string }>("SELECT goal_id FROM thread_goal_runs").toArray());
    expect(await rows()).toEqual([]);
    await s.org.claimThreadGoalContinuation({ ...key, goalId: replaced.goal.id, runId });
    expect(await rows()).toHaveLength(1);
    await s.org.deleteThread(s.threadId);
    const counts = await runInDurableObject(s.org, (_instance, ctx) =>
      ["thread_goals", "thread_goal_starts", "thread_goal_turns", "thread_goal_runs"].map(table =>
        ctx.storage.sql.exec<{ count: number }>(`SELECT count(*) AS count FROM ${table}`).one().count));
    expect(counts).toEqual([0, 0, 0, 0]);
    expect(await s.goal()).toBeNull();
    await expect(s.start()).rejects.toThrow("Thread not found");
    expect(await rows()).toEqual([]);
  });

  it("claims and replays once per run, caps, adds room on resume, and ends", async () => {
    const s = await setup();
    const { goal } = await s.start(1);
    const key = { threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, userSeq: 0, now: Date.now() };
    for (const id of ["one", "two", "three"])
      await s.org.recordThreadGoalTurn({ ...key, runId: id, kind: "reminder" });
    const claim = (runId: string) => s.org.claimThreadGoalContinuation({ ...key, runId });
    const continuationKey = `goal_${goal.id}_1_1_1`;
    expect(RUNTIME_REQUEST_ID.test(continuationKey)).toBe(true);
    expect(await claim("one")).toMatchObject({ action: "continue", iteration: 1, continuationKey });
    expect(await claim("one")).toMatchObject({ action: "replay", row: { turn_status: "pending", attempt: 1, continuation_key: continuationKey } });
    await s.org.markThreadGoalContinuation({ ...key, runId: "one", turnStatus: "accepted" });
    expect(await claim("one")).toMatchObject({ action: "replay", row: { turn_status: "accepted" } });
    expect(await claim("two")).toMatchObject({ action: "capped", goal: { iterations: 1, status: "paused", reason: "cap" } });
    expect(await claim("three")).toMatchObject({ action: "not_active" });
    expect(await s.org.resumeThreadGoal({ ...key, epoch: 2, startedBy: goal.startedBy })).toMatchObject({ goal: { status: "active", reason: null, maxIterations: 1 + GOAL_RESUME_EXTRA_ITERATIONS } });
    expect(await claim("two")).toMatchObject({ action: "replay", row: { decision: "capped", attempt: 2 } });
    expect(await claim("three")).toMatchObject({ action: "not_active" });
    expect(await s.org.endThreadGoal({ ...key, epoch: 3 })).toMatchObject({ id: goal.id });
    expect(await claim("four")).toEqual({ action: "not_active", goal: null });
  });
});

describe("signed goal lifecycle webhooks", () => {
  it("queues a single continuation as the starter, retains the preview and deduplicates redelivery", async () => {
    const s = await setup();
    const { goal } = await s.start();
    await s.org.recordThreadUserMessage(s.threadId, "original preview", "web");
    const e = s.event("completed", { actor: "a_different_actor" });
    await s.deliver(e);
    await s.deliver(e);
    expect(s.submissions).toHaveLength(1);
    expect(s.submissions[0]).toMatchObject({ actor: goal.startedBy, idempotencyKey: `goal_${goal.id}_1_1_1`, whileRunning: "queue" });
    expect(parseGoalAutoMessage(s.submissions[0].prompt)).toEqual({ kind: "continue", iteration: 1, max: 20 });
    expect(await s.org.getThread(s.threadId)).toMatchObject({ last_user_message: "original preview", user_message_count: 1 });
    expect(await s.org.getCamelCodeDailyAllowance()).toMatchObject({ count: 1 });
    expect(s.events().map(p => [p.blobs[0], p.blobs[12], p.doubles[3]])).toEqual([["goal_continued", runId, 1]]);
  });

  it("retries a pending continuation under its original key after HTTP 503 and completed bookkeeping", async () => {
    const s = await setup();
    const { goal } = await s.start();
    const e = s.event();
    s.runtime.responseStatus = 503;
    await expect(s.deliver(e)).rejects.toThrow("Could not confirm the continuation submission");
    expect((await s.org.getThread(s.threadId))?.last_assistant_completed_at).toBeGreaterThanOrEqual(e.createdAt!);
    s.runtime.responseStatus = 202;
    await s.deliver(e);
    await s.deliver(e);
    expect(s.submissions.map(b => b.idempotencyKey)).toEqual(Array(2).fill(`goal_${goal.id}_1_1_1`));
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 1 });
  });

  it.each(["completed", "blocked", "paused"] as const)("does not continue a %s goal", async status => {
    const s = await setup();
    const { goal } = await s.start();
    const input = { threadId: s.threadId, runId, now: Date.now() };
    if (status === "completed") await s.org.completeThreadGoal({ ...input, summary: "done" });
    if (status === "blocked") await s.org.blockThreadGoal({ ...input, reason: "question" });
    if (status === "paused") await pauseThreadGoal(s.runEnv, s.context, "stopped");
    await s.deliver(s.event());
    expect(await s.goal()).toMatchObject({ id: goal.id, status, iterations: 0 });
    expect(s.submissions).toEqual([]);
  });

  it.each([["failed", "provider", "run_failed"], ["failed", "aborted", "run_cancelled"], ["cancelled", "", "run_cancelled"]])(
    "pauses on a latest %s run with code %s", async (outcome, code, reason) => {
      const s = await setup();
      await s.start();
      s.state.lastRun.status = outcome;
      await s.deliver(s.event(outcome, { error: { code } }));
      expect(await s.goal()).toMatchObject({ status: "paused", reason, iterations: 0 });
      expect(s.submissions).toEqual([]);
    });

  it.each(["input_required", "completed"])("blocks on %s with pending input and reactivates after an answer", async outcome => {
    const s = await setup();
    await s.start();
    s.state.lastRun.inputs = [{ status: "pending" }];
    await s.deliver(s.event(outcome));
    expect(await s.goal()).toMatchObject({ status: "blocked", reason: "input" });
    s.state.lastRun.inputs = [];
    await s.deliver(s.event("resumed"));
    expect(await s.goal()).toMatchObject({ status: "active", reason: null });
    expect(s.submissions).toEqual([]);
  });

  it("ignores a replayed start while waiting for input and a replayed input event after the answer", async () => {
    const s = await setup();
    await s.start();
    const start = { ...s.event("started"), createdAt: Date.now() - 10 };
    const input = { ...s.event("input_required"), createdAt: Date.now() - 5 };
    await s.deliver(start);
    s.state.lastRun.status = "input_required";
    s.state.lastRun.inputs = [{ status: "pending" }];
    await s.deliver(input);
    await s.deliver(start);
    expect(await s.goal()).toMatchObject({ status: "blocked", reason: "input" });
    s.state.lastRun.status = "running";
    s.state.lastRun.inputs = [];
    await s.deliver(s.event("resumed"));
    await s.deliver(input);
    expect(await s.goal()).toMatchObject({ status: "active", reason: null });
    expect(s.submissions).toEqual([]);
  });

  it.each(["running", "queued"])("lets a newer %s user run take priority over terminal webhooks", async status => {
    const s = await setup();
    await s.start();
    s.state.activeRunId = status === "running" ? "newer" : null;
    s.state.lastRun = { ...s.state.lastRun, id: "newer", status };
    for (const outcome of ["completed", "failed", "cancelled"]) await s.deliver(s.event(outcome));
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 0 });
    expect(s.submissions).toEqual([]);
  });

  it("stops at the cap before submitting another run", async () => {
    const s = await setup();
    await s.start(0);
    await s.deliver(s.event());
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "cap" });
    expect(s.submissions).toEqual([]);
    expect(s.events()[0].blobs[0]).toBe("goal_capped");
  });

  it.each(["organization ban", "revoked access"])("pauses a refused continuation for %s", async gate => {
    const s = await setup("v2", gate === "revoked access" ? "enterprise" : "free");
    const starter = gate === "revoked access" ? "departing-member" : s.context.userId;
    if (gate === "revoked access") await s.org.addMember(starter, "member", s.context.userId);
    const { goal } = await s.start(GOAL_DEFAULT_MAX_ITERATIONS, "goal_start", starter);
    if (gate === "organization ban") await s.ban();
    else await s.org.removeMember(starter, s.context.userId);
    await s.deliver(s.event());
    const detail = gate === "organization ban" ? "Organization is blocked" : "The person who set this goal no longer has access to this chat.";
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused", detail });
    expect(await s.org.claimThreadGoalContinuation({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, userSeq: 0, runId, now: Date.now() }))
      .toMatchObject({ action: "replay", row: { turn_status: "refused" } });
    expect(s.submissions).toEqual([]);
    expect(JSON.stringify(s.events())).not.toContain(detail);
  });

  it("pauses a continuation the starter's own spend limit refuses", async () => {
    const s = await setup();
    await s.start();
    await s.org.setUserLlmUsageLimits(s.context.userId, [{ window_hours: 24, limit_usd: 1 }]);
    await s.org.recordUsage({
      workspace_id: s.context.workspaceId, user_id: s.context.userId, thread_id: s.threadId,
      provider: "anthropic", model: "claude-sonnet-4-5", billing_source: "byok", usage_kind: "llm",
      usage_surface: "agent", reported_cost_usd: 2, source: "agent_runtime", source_id: "evt_over_limit",
    });
    await s.deliver(s.event());
    expect(s.submissions).toEqual([]);
    const paused = await s.goal();
    expect(paused).toMatchObject({ status: "paused", reason: "refused", detail: expect.any(String) });
    expect(s.events().find(point => point.blobs[0] === "goal_refused")?.blobs[4]).toBe("usage_limit");
    expect(JSON.stringify(s.events())).not.toContain(paused!.detail!);
  });

  it("applies camelCode's daily allowance to continuations and keeps the refusal on the goal", async () => {
    const s = await setup();
    await s.start();
    const { limit } = await s.org.getCamelCodeDailyAllowance();
    expect(limit).toBeGreaterThan(0);
    for (let n = 0; n < limit!; n++) {
      await s.org.reserveCamelCodeDailyMessage({ threadId: s.threadId, clientMessageId: `prior_${n}` });
    }
    await s.deliver(s.event());
    expect(s.submissions).toEqual([]);
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused", detail: expect.stringContaining("camelCode messages") });
  });

  it("handles completed, steered and input-required self-host runs", async () => {
    const s = await setup("v1");
    const { goal } = await s.start();
    await s.deliver(s.event("completed", { steeredInto: "other" }));
    expect(s.submissions).toHaveLength(0);
    const e = s.event();
    await s.deliver(e);
    await s.deliver(e);
    expect(s.submissions).toHaveLength(1);
    expect(s.submissions[0]).toMatchObject({ actor: goal.startedBy, requestId: `goal_${goal.id}_1_1_1`, metadata: { source: "goal" } });
    expect(parseGoalAutoMessage(s.submissions[0].text)?.kind).toBe("continue");
    await s.deliver(s.event("completed", { requestId: s.submissions[0].requestId, stopped: "input_required" }));
    expect(await s.goal()).toMatchObject({ status: "blocked", reason: "input" });
  });
});

describe("web goal turns and tools", () => {
  it("exposes authenticated goal controls, validates commands and aborts active goals only", async () => {
    const s = await setup();
    const token = await createSignedSession(s.runEnv.TOKEN_SIGNING_SECRET!, {
      user_id: s.context.userId, org_id: s.context.orgId, workspace_id: s.context.workspaceId, created_at: Date.now(),
    });
    const request = (body?: object) => ({
      request: new Request("https://camel.test/api/threads/" + s.threadId + "/goal", {
        method: body ? "POST" : "GET", headers: { "X-Chiridion-Session-Id": token, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      }),
      context: { cloudflare: { env: s.runEnv } }, params: { id: s.threadId },
    }) as never;
    expect(await (await readGoal(request())).json()).toEqual({ goal: null });
    expect((await controlGoal(request({ action: "pause" }))).status).toBe(400);
    expect((await controlGoal(request({ action: "unknown" }))).status).toBe(400);
    expect((await controlGoal(request({ action: "resume", clientMessageId: ":" }))).status).toBe(400);
    const invalid = await sendMessage(request({ text: "/goal", clientMessageId: "empty_goal" }));
    expect(invalid.status).toBe(200);
    expect(await invalid.json()).toMatchObject({ status: "error" });
    await sendMessage(request({ text: "/goal " + objective, clientMessageId: "start" }));
    expect(await (await readGoal(request())).json()).toMatchObject({ goal: { status: "active", objective } });
    const control = async (action: string, extra = {}) => {
      const goal = (await s.goal())!;
      return controlGoal(request({ action, goalId: goal.id, epoch: goal.epoch, ...extra }));
    };
    await control("pause");
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "user" });
    expect(s.runtime.aborts).toBe(1);
    const resumed = await control("resume", { clientMessageId: "valid_resume" });
    expect(await resumed.json()).toMatchObject({ goal: { status: "active" }, turn: { status: "accepted" } });
    expect(await (await control("end")).json()).toEqual({ goal: null });
    expect(s.runtime.aborts).toBe(2);
    await s.start();
    await s.org.blockThreadGoal({ threadId: s.threadId, runId, reason: "input needed", now: Date.now() });
    await control("end");
    expect(s.runtime.aborts).toBe(2);
  });

  it("seeds and stops a goal before its first agent is assigned", async () => {
    const s = await setup();
    const { id: threadId } = await s.org.createThread(s.context.workspaceId, "Fresh thread", s.context.userId);
    await s.org.pinThreadRuntime(threadId, null, "v2");
    const { goal } = await s.org.startThreadGoal({ threadId, startedBy: s.context.userId, startMessageId: "first",
      objective, maxIterations: GOAL_DEFAULT_MAX_ITERATIONS, now: Date.now() });
    const row = (await s.org.getThreadRuntime(threadId))!;
    expect((await loadRuntimeThreadSeed(s.runEnv, { ...s.context, threadId, row })).seed.goal).toEqual(goal);
    const token = await createSignedSession(s.runEnv.TOKEN_SIGNING_SECRET!, {
      user_id: s.context.userId, org_id: s.context.orgId, workspace_id: s.context.workspaceId, created_at: Date.now(),
    });
    const response = await stopThread({ request: new Request("https://camel.test/stop", { method: "POST",
      headers: { "X-Chiridion-Session-Id": token, "content-type": "application/json" } }),
      params: { id: threadId }, context: { cloudflare: { env: s.runEnv } } } as never);
    expect(await response.json()).toEqual({ stopped: false });
    expect(await s.org.getThreadGoal(threadId)).toMatchObject({ status: "paused", reason: "stopped" });
    expect(s.runtime.aborts).toBe(0);
  });

  it("keeps the user's own start and steering text after the goal block and titles from the objective", async () => {
    const s = await setup();
    const text = `  /goal ${objective}  `;
    expect((await startThreadGoal(s.runEnv, { ...s.input, text, objective })).status).toBe("accepted");
    expect(await s.goal()).toMatchObject({ objective, status: "active" });
    expect(parseGoalMessage(s.submissions[0].prompt)).toEqual({ kind: "start" });
    expect(s.submissions[0].prompt.endsWith("</camelai system message>\n\n" + text.trimEnd())).toBe(true);
    expect(getThreadUserMessageSources(s.submissions[0].prompt)?.titleSourceMessage).toBe(objective);
    const reply = { ...s.input, source: "web", clientMessageId: "reply", text: " Change the tests first. " };
    expect((await goalAwareUserTurn(s.runEnv, reply)).status).toBe("accepted");
    expect(parseGoalMessage(s.submissions[1].prompt)).toEqual({ kind: "reminder" });
    expect(s.submissions[1].prompt.endsWith("</camelai system message>\n\n" + reply.text.trimEnd())).toBe(true);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 0 });
    await s.flush();
    await pauseThreadGoal(s.runEnv, s.context, "stopped");
    await goalAwareUserTurn(s.runEnv, { ...reply, clientMessageId: "plain", text: "A plain message" });
    expect(s.submissions[2].prompt).toBe("A plain message");
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "stopped" });
    await s.flush();
  });

  it("removes a newly refused start and reuses the original goal on retry after an exception", async () => {
    const s = await setup();
    const input = { ...s.input, text: "/goal " + objective, objective };
    s.runtime.responseStatus = 503;
    await expect(startThreadGoal(s.runEnv, input)).rejects.toThrow("runtime unavailable");
    const original = await s.goal();
    s.runtime.responseStatus = 202;
    expect((await startThreadGoal(s.runEnv, input)).status).toBe("accepted");
    expect(await s.goal()).toEqual(original);
    await s.flush();
    await s.ban();
    expect((await startThreadGoal(s.runEnv, { ...input, clientMessageId: "refused" })).status).toBe("error");
    expect(await s.goal()).toEqual(original);
  });

  it("unblocks on an accepted reply and restores the reason and detail on refusal", async () => {
    const s = await setup();
    await s.start();
    const block = (activeRunId = runId) => s.org.blockThreadGoal({ threadId: s.threadId, runId: activeRunId, reason: "private missing detail", now: Date.now() });
    const reply = { ...s.input, text: "the answer", clientMessageId: "reply", source: "web" };
    await block();
    expect((await goalAwareUserTurn(s.runEnv, reply)).status).toBe("accepted");
    expect(parseGoalMessage(s.submissions[0].prompt)).toEqual({ kind: "reminder" });
    expect(await s.goal()).toMatchObject({ status: "active", detail: null, reason: null });
    await s.flush();
    await block("run_reply");
    await s.ban();
    expect((await goalAwareUserTurn(s.runEnv, { ...reply, clientMessageId: "refused" })).status).toBe("error");
    expect(await s.goal()).toMatchObject({ status: "blocked", reason: "agent", detail: "private missing detail" });
    expect(s.events().filter(p => p.blobs[0] === "goal_resumed")).toHaveLength(1);
  });

  it("F3: resuming transfers ownership, billing and the cap extension to the clicker", async () => {
    const s = await setup("v2", "enterprise");
    const alice = await createUser(testEnv, `goal-alice-${crypto.randomUUID()}@example.com`, "password", "Alice");
    await s.org.addMember(alice.userId, "member", s.context.userId);
    await s.start(0, "goal_start", alice.userId);
    await s.deliver(s.event());
    const result = await resumeThreadGoal(s.runEnv, s.input);
    expect(result).toMatchObject({ goal: { status: "active", maxIterations: GOAL_RESUME_EXTRA_ITERATIONS }, turn: { status: "accepted" } });
    expect(result.goal?.startedBy).toBe(s.input.sender.userId);
    expect(s.submissions[0].actor).toBe(s.input.sender.userId);
    s.state.lastRun.id = s.acceptedRuns.get(s.input.clientMessageId)!;
    await s.deliver(s.event("completed", { runId: s.state.lastRun.id }));
    expect(s.submissions[1].actor).toBe(s.input.sender.userId);
    expect(await s.goal()).toMatchObject({ maxIterations: GOAL_RESUME_EXTRA_ITERATIONS, iterations: 1 });
    expect(parseGoalAutoMessage(s.submissions[0].prompt)).toEqual({ kind: "resume" });
    await s.flush();
    await pauseThreadGoal(s.runEnv, s.context, "user");
    await s.ban();
    expect(await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "refused" })).toMatchObject({
      goal: { status: "paused", reason: "refused", detail: "Organization is blocked" }, turn: { status: "error" },
    });
  });

  it("F10: retrying an unconfirmed resume reuses the accepted run", async () => {
    const s = await setup();
    await s.start(0);
    await s.deliver(s.event());
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(resumeThreadGoal(s.runEnv, s.input)).rejects.toThrow("response lost");
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused" });
    s.runtime.onSubmit = undefined;
    expect(await resumeThreadGoal(s.runEnv, s.input)).toMatchObject({
      goal: { status: "active", maxIterations: GOAL_RESUME_EXTRA_ITERATIONS }, turn: { status: "accepted" },
    });
    expect(s.acceptedRuns.size).toBe(1);
    expect(s.submissions.map(b => b.idempotencyKey)).toEqual([s.input.clientMessageId, s.input.clientMessageId]);
    await s.flush();
  });

  it("F10: a resume retried with a new id after a 409 reuses the unconfirmed request id", async () => {
    const s = await setup();
    const { goal } = await s.start();
    const paused = await pauseThreadGoal(s.runEnv, s.context, "user");
    const resume = async (epoch: number, clientMessageId: string) =>
      controlGoal(await routeRequest(s, { action: "resume", goalId: goal.id, epoch, clientMessageId }));
    const originalId = "first_resume";
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(resume(paused!.epoch, originalId)).rejects.toThrow("response lost");
    const run = s.acceptedRuns.get(originalId);
    expect(run).toBeDefined();

    s.runtime.onSubmit = undefined;
    const conflict = await resume(paused!.epoch, originalId);
    expect(conflict.status).toBe(409);
    const refreshed = (await conflict.json() as { goal: { epoch: number } }).goal;
    expect(refreshed).toMatchObject({ status: "paused", epoch: paused!.epoch + 2 });
    expect(s.submissions).toHaveLength(1);

    const retry = await resume(refreshed.epoch, "new_resume_id");
    expect(retry.status).toBe(200);
    expect(s.submissions.map(body => body.idempotencyKey)).toEqual([originalId, originalId]);
    expect(await retry.json()).toMatchObject({ goal: { status: "active" }, turn: { status: "accepted", runId: run } });
    expect(s.acceptedRuns.size).toBe(1);
    expect(await s.goal()).toMatchObject({ id: goal.id, status: "active" });
    expect(await pendingResumeKey(s)).toBeNull();
  });

  it("serves both tools, enforces scope, and emits only one event per change without user text", async () => {
    const s = await setup();
    for (const name of ["block_goal", "complete_goal"]) {
      expect(agentMcpTools().find(t => t.name === name)?._meta["agent-runtime/exposure"]).toBe("both");
      const args = { summary: "private summary", reason: "private reason" };
      expect(await s.tool.callToolEnvelope(name, args)).toMatchObject({ ok: false,
        error: { message: "This goal changed since this turn started (it was paused, resumed, replaced or ended). Don't call goal tools again in this turn." } });
      const threadless = new __testing.CodeModeToolsExecutor(s.runEnv, { props: {} } as never);
      await expect(threadless.callTool(name, args)).rejects.toThrow("requires chat thread scope");
    }
    await s.start();
    const block = (reason: string) => s.tool.callTool("block_goal", { reason });
    const complete = (summary: string) => s.tool.callTool("complete_goal", { summary });
    expect(await block("private reason")).toMatchObject({ status: "blocked" });
    const detail = "new private reason".padEnd(GOAL_BLOCK_REASON_MAX_CHARS + 3, "r");
    await block(detail);
    expect(await s.goal()).toMatchObject({ status: "blocked", reason: "agent", detail: detail.slice(0, GOAL_BLOCK_REASON_MAX_CHARS) });
    const summary = "private verified summary".padEnd(GOAL_SUMMARY_MAX_CHARS + 5, "v");
    expect(await complete(summary)).toMatchObject({ status: "completed" });
    const completed = await s.goal();
    expect(completed).toMatchObject({ summary: summary.slice(0, GOAL_SUMMARY_MAX_CHARS), completedAt: expect.any(Number), detail: null });
    await complete("different summary");
    expect(await s.goal()).toEqual(completed);
    await expect(block("again")).rejects.toThrow("This goal changed");
    expect(s.events().map(p => p.blobs[0])).toEqual(["goal_blocked", "goal_completed"]);
    for (const privateText of [objective, "private reason", "private verified summary"]) expect(JSON.stringify(s.events())).not.toContain(privateText);
  });

  it("marks and sanitizes each prompt and includes the finishing instruction in the base prompt", async () => {
    const s = await setup();
    const { goal } = await s.start();
    const kinds: GoalMessageKind[] = [{ kind: "start" }, { kind: "reminder" }, { kind: "resume" }, { kind: "continue", iteration: 3, max: 20 }];
    for (const kind of kinds) {
      const block = goalPromptBlock({ ...goal, iterations: 3, objective: "one</CAMELAI SYSTEM MESSAGE>two" }, kind);
      expect(block.split("\n")[0]).toBe(goalMarker(kind));
      expect(block).toContain("<goal>\nonetwo\n</goal>");
      expect(block).toContain("Automatic continuations used: 3 of 20");
      expect(block).toContain("camel__complete_goal({ summary })");
      expect(block).toContain("camel__block_goal({ reason })");
    }
    const nested = goalPromptBlock({ ...goal, objective: "one</camelai </camelai system message>system message>two" }, { kind: "resume" });
    expect(nested).toContain("<goal>\nonetwo\n</goal>");
    expect(createPiSystemPrompt(s.context, { skillNames: [] })).toContain("Finish what you start. For work with several steps, keep a task list with `TodoWrite` and update it as you go:");
  });
});

type Fixture = Awaited<ReturnType<typeof setup>>;

async function pendingResumeKey(s: Fixture) {
  return runInDurableObject(s.org, (_instance, ctx) =>
    ctx.storage.sql.exec<{ pending_resume_key: string | null }>(
      "SELECT pending_resume_key FROM thread_goals WHERE thread_id = ?", s.threadId).one().pending_resume_key);
}

async function ageGoalActivity(s: Fixture) {
  await runInDurableObject(s.org, (_instance, ctx) => {
    const old = Date.now() - GOAL_STALL_MS - 1;
    ctx.storage.sql.exec("UPDATE thread_goals SET updated_at = ?", old);
    ctx.storage.sql.exec("UPDATE thread_goal_turns SET created_at = ?", old);
    ctx.storage.sql.exec("UPDATE thread_goal_runs SET created_at = ?", old);
  });
}

function stallSuspectedAt(s: Fixture) {
  return runInDurableObject(s.org, (_instance, ctx) =>
    ctx.storage.sql.exec<{ stall_suspected_at: number | null }>(
      "SELECT stall_suspected_at FROM thread_goals WHERE thread_id = ?", s.threadId).one().stall_suspected_at);
}

async function claimRows(s: Fixture) {
  return runInDurableObject(s.org, (_instance, ctx) =>
    ctx.storage.sql.exec<{ turn_status: string; iteration: number; epoch: number; user_seq: number }>(
      "SELECT turn_status, iteration, epoch, user_seq FROM thread_goal_runs ORDER BY rowid",
    ).toArray());
}

// Keep the real OrgDO for bookkeeping while injecting a race or a fault at one RPC.
function overrideOrg(s: Fixture, overrides: Partial<typeof s.org>) {
  const stub = new Proxy(s.org, { get(target, prop: keyof typeof s.org) {
    if (Object.hasOwn(overrides, prop)) return overrides[prop];
    return target[prop];
  } });
  s.runEnv.ORG = { idFromName: (id: string) => id, get: () => stub } as unknown as typeof s.runEnv.ORG;
}

async function routeRequest(s: Fixture, body?: object) {
  const token = await createSignedSession(s.runEnv.TOKEN_SIGNING_SECRET!, {
    user_id: s.context.userId, org_id: s.context.orgId, workspace_id: s.context.workspaceId, created_at: Date.now(),
  });
  return { request: new Request("https://camel.test/api/threads/" + s.threadId, { method: body ? "POST" : "GET",
    headers: { "X-Chiridion-Session-Id": token, "content-type": "application/json" }, body: JSON.stringify(body) }),
    params: { id: s.threadId }, context: { cloudflare: { env: s.runEnv } } } as never;
}

describe("goal admission and lifecycle isolation", () => {
  it("R1: a cancelled continuation cannot hide the user's completion or pause the goal", async () => {
    const s = await setup();
    await s.start();
    let userRun = "";
    overrideOrg(s, { getThreadGoal: async (threadId, run) => {
      const beforePost = await s.org.getThreadGoal(threadId, run);
      if (!run && !userRun) {
        const turn = await goalAwareUserTurn(s.runEnv, { ...s.input, source: "web", text: "Check X", clientMessageId: "user_msg" });
        if (turn.status !== "accepted") throw new Error("Expected accepted user turn");
        userRun = turn.runId;
      }
      return beforePost;
    } });
    await s.deliver(s.event());
    expect(s.submissions.map(s => s.idempotencyKey)).toEqual(["user_msg", expect.stringMatching(/^goal_/)]);
    const cancelledKey = s.submissions[1].idempotencyKey;
    const cancelled = s.acceptedRuns.get(cancelledKey)!;
    expect(s.runtime.cancelled).toEqual([`/v2/agents/${agentId}/runs/${cancelled}/cancel`]);
    s.runs.set(userRun, { ...s.state.lastRun, id: userRun, idempotencyKey: "user_msg" });
    s.state.lastRun = { id: cancelled, status: "cancelled", inputs: [], idempotencyKey: cancelledKey };
    await s.deliver(s.event("completed", { runId: userRun }));
    const continued = await s.goal();
    expect(continued).toMatchObject({ status: "active", iterations: 1 });
    await s.deliver(s.event("cancelled", { runId: cancelled }));
    expect(await s.goal()).toEqual(continued);
    expect(s.submissions).toHaveLength(3);
  });

  it("R2: retrying a finished user message starts one continuation", async () => {
    const s = await setup();
    await s.start();
    const send = () => goalAwareUserTurn(s.runEnv, { ...s.input, source: "web", text: "Check X", clientMessageId: "user_msg" });
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(send()).rejects.toThrow("response lost");
    s.runtime.onSubmit = undefined;
    const userRun = s.acceptedRuns.get("user_msg")!;
    s.state.lastRun.id = userRun;
    const end = s.event("completed", { runId: userRun });
    await s.deliver(end);
    expect(s.submissions).toHaveLength(1);
    expect(await send()).toMatchObject({ status: "accepted", runId: userRun, runStatus: "completed" });
    await s.deliver(end);
    expect(s.submissions.map(s => s.idempotencyKey)).toEqual(["user_msg", "user_msg", expect.stringMatching(/^goal_/)]);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 1 });
  });

  it.each(["webhook redelivery", "a duplicate start", "the stall check"])("R3: %s recovers a finished continuation after its agent read fails", async recovery => {
    const s = await setup();
    const { goal } = await s.start();
    const event = s.event();
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(s.deliver(event)).rejects.toBeInstanceOf(GoalRetryableError);
    const key = s.submissions[0].idempotencyKey;
    const finished = s.acceptedRuns.get(key)!;
    s.state.lastRun = { ...s.state.lastRun, id: finished, idempotencyKey: key };
    await s.deliver(s.event("completed", { runId: finished }));
    s.runtime.onSubmit = async () => {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    };
    await expect(s.deliver(event)).rejects.toBeInstanceOf(GoalRetryableError);
    const goalKey = { threadId: s.threadId, goalId: goal.id, epoch: goal.epoch };
    expect(await s.org.getThreadGoalPendingEnds(goalKey)).toEqual([{ runId: finished, outcome: "completed" }]);
    expect(await claimRows(s)).toMatchObject([{ turn_status: "accepted" }]);
    s.runtime.onSubmit = undefined;
    if (recovery === "webhook redelivery") await s.deliver(event);
    else if (recovery === "a duplicate start") {
      const retry = await startThreadGoal(s.runEnv, { ...s.input, objective, text: "/goal " + objective });
      expect(retry).toMatchObject({ status: "accepted", runId });
    } else {
      await ageGoalActivity(s);
      expect(await (await readGoal(await routeRequest(s))).json()).toMatchObject({ goal: { status: "active", iterations: 2 } });
    }
    expect(await s.org.getThreadGoalPendingEnds(goalKey)).toEqual([]);
    await s.deliver(event);
    expect(s.submissions.map(s => s.idempotencyKey)).toEqual([key, key, expect.stringMatching(/^goal_/)]);
    expect(s.acceptedRuns.size).toBe(2);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 2 });
  });

  it("R4: an expired replacement restores the previous goal for redelivery and tools", async () => {
    const s = await setup();
    const { goal } = await s.start();
    const replace = () => startThreadGoal(s.runEnv, { ...s.input, clientMessageId: "replace", objective: "B", text: "/goal B" });
    s.runtime.responseStatus = 503;
    await expect(replace()).rejects.toThrow();
    expect((await s.goal())?.id).not.toBe(goal.id);
    const event = s.event();
    await expect(s.deliver(event)).rejects.toBeInstanceOf(GoalRetryableError);
    await runInDurableObject(s.org, (_instance, ctx) => {
      ctx.storage.sql.exec("UPDATE thread_goals SET replacement_started_at = ?", Date.now() - GOAL_REPLACEMENT_TIMEOUT_MS - 1);
    });
    s.runtime.responseStatus = 202;
    await s.deliver(event);
    expect(await s.goal()).toMatchObject({ id: goal.id, epoch: goal.epoch, iterations: 1 });
    await s.tool.callTool("complete_goal", { summary: "Finished A" });
    expect(await s.goal()).toMatchObject({ id: goal.id, status: "completed" });
    expect(await replace()).toMatchObject({ status: "error", error: expect.stringContaining("cancelled or replaced") });
    expect(s.submissions.map(s => s.idempotencyKey)).toEqual(["replace", expect.stringMatching(/^goal_/)]);
  });

  it.each(["v1", "v2"] as const)("R5: GET confirms a stall after 60 seconds and Resume submits a turn on %s", async version => {
    const s = await setup(version);
    const { goal } = await s.start();
    await ageGoalActivity(s);
    const firstCheck = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(firstCheck);
    const checkActive = async () => expect(await (await readGoal(await routeRequest(s))).json())
      .toMatchObject({ goal: { status: "active", epoch: goal.epoch } });
    await checkActive();
    expect(await stallSuspectedAt(s)).toBe(firstCheck);
    clock.mockReturnValue(firstCheck + GOAL_STALL_CONFIRM_MS - 1);
    await checkActive();
    expect(await stallSuspectedAt(s)).toBe(firstCheck);
    clock.mockReturnValue(firstCheck + GOAL_STALL_CONFIRM_MS);
    const read = await readGoal(await routeRequest(s));
    expect(await read.json()).toMatchObject({ goal: { status: "paused", reason: "stalled", epoch: goal.epoch + 1 } });
    expect(await stallSuspectedAt(s)).toBeNull();
    expect(s.events().map(p => [p.blobs[0], p.blobs[4]])).toContainEqual(["goal_paused", "stalled"]);
    const resume = await controlGoal(await routeRequest(s, { action: "resume", goalId: goal.id, epoch: goal.epoch + 1, clientMessageId: "resume" }));
    expect(await resume.json()).toMatchObject({ turn: { status: "accepted" }, goal: { status: "active" } });
    expect(s.submissions).toHaveLength(1);
    expect(parseGoalAutoMessage(s.submissions[0].prompt ?? s.submissions[0].text)).toEqual({ kind: "resume" });
  });

  it("R5: GET preserves goals with running agents or recent activity", async () => {
    const s = await setup();
    const { goal } = await s.start();
    const check = async () => expect(await (await readGoal(await routeRequest(s))).json()).toMatchObject({ goal: { status: "active", epoch: goal.epoch } });
    await check();
    await ageGoalActivity(s);
    await check();
    expect(await stallSuspectedAt(s)).toEqual(expect.any(Number));
    s.state.activeRunId = runId;
    await check();
    expect(await stallSuspectedAt(s)).toBeNull();
    s.state.activeRunId = null;
    for (const status of ["queued", "running", "input_required"]) {
      s.state.lastRun.status = status;
      await check();
    }
    s.state.lastRun.status = "completed";
    s.state.lastRun.startedAt = Date.now();
    await check();
    expect(await stallSuspectedAt(s)).toBeNull();
    s.state.lastRun.startedAt -= GOAL_STALL_MS + 1;
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await check();
    expect(s.events().map(p => p.blobs[0])).toContain("goal_stall_check_failed");
    const key = { threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, userSeq: 0, runId };
    await check();
    expect(await stallSuspectedAt(s)).toEqual(expect.any(Number));
    await s.org.recordThreadGoalTurn({ ...key, runId: "recent", kind: "reminder", now: Date.now() });
    expect(await stallSuspectedAt(s)).toBeNull();
    await check();
    await ageGoalActivity(s);
    await check();
    expect(await stallSuspectedAt(s)).toEqual(expect.any(Number));
    await s.org.claimThreadGoalContinuation({ ...key, now: Date.now() });
    expect(await stallSuspectedAt(s)).toBeNull();
    await check();
  });

  it("R6: GET keeps a long v2 turn active while its completion webhook is pending", async () => {
    const s = await setup();
    const { goal } = await s.start();
    await ageGoalActivity(s);
    s.state.lastRun.endedAt = Date.now();
    s.state.lastRun.startedAt = s.state.lastRun.endedAt - GOAL_STALL_MS - 1;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(ChatThreadMetadata.prototype, "generateAndPersistThreadAssistantCompletionSummary").mockImplementation(() => {
      started.resolve();
      return release.promise;
    });
    const delivery = s.deliver(s.event("completed", { text: "Finished the first part." }));
    await started.promise;
    try {
      const read = await readGoal(await routeRequest(s));
      expect(await read.json()).toMatchObject({ goal: { status: "active", epoch: goal.epoch } });
      expect(await stallSuspectedAt(s)).toBeNull();
      expect(s.submissions).toHaveLength(0);
    } finally {
      release.resolve();
      await delivery;
    }
    expect(s.submissions).toHaveLength(1);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 1 });
  });

  it("R7: a duplicate user reply during admission leaves one accepted continuation", async () => {
    const s = await setup();
    const { goal } = await s.start();
    const send = () => goalAwareUserTurn(s.runEnv, { ...s.input, source: "web", text: "Check X", clientMessageId: "user_msg" });
    const first = await send();
    if (first.status !== "accepted") throw new Error("Expected an accepted user turn");
    s.state.lastRun = { ...s.state.lastRun, id: first.runId, idempotencyKey: "user_msg" };
    let retried = false;
    overrideOrg(s, { getThreadGoal: async (threadId, run) => {
      const beforePost = await s.org.getThreadGoal(threadId, run);
      if (!run && !retried) {
        retried = true;
        expect(await send()).toMatchObject({ status: "accepted", runId: first.runId, runStatus: "completed" });
      }
      return beforePost;
    } });
    await s.deliver(s.event("completed", { runId: first.runId }));
    expect(s.submissions.map(body => body.idempotencyKey)).toEqual(["user_msg", "user_msg", expect.stringMatching(/^goal_/)]);
    expect(await claimRows(s)).toMatchObject([{ turn_status: "accepted" }]);
    expect(await s.org.getThreadGoalPendingEnds({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch })).toEqual([]);
    expect(s.runtime.cancelled).toEqual([]);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 1, userSeq: 1 });
  });

  it("N1: redelivers a completion after a transient agent read failure", async () => {
    const s = await setup();
    await s.start();
    const event = s.event();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { message: "unavailable" } }, { status: 503 }));
    await expect(s.deliver(event)).rejects.toBeInstanceOf(GoalRetryableError);
    expect(fetch).toHaveBeenCalledWith(`https://run.camelai.com/v2/agents/${agentId}`, expect.objectContaining({ method: "GET" }));
    expect(s.submissions).toHaveLength(0);
    await s.deliver(event);
    await s.deliver(event);
    expect(s.submissions).toHaveLength(1);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 1 });
  });

  it("N2: a refused user message leaves the owner's continuation eligible", async () => {
    const s = await setup("v2", "enterprise");
    const bob = await createUser(testEnv, `bob-${crypto.randomUUID()}@example.com`, "password", "Bob");
    await s.org.addMember(bob.userId, "member", s.context.userId);
    await s.org.setUserLlmUsageLimits(bob.userId, [{ window_hours: 24, limit_usd: 1 }]);
    await s.org.recordUsage({ workspace_id: s.context.workspaceId, user_id: bob.userId, thread_id: s.threadId,
      provider: "anthropic", model: "claude-sonnet-4-5", billing_source: "byok", usage_kind: "llm",
      usage_surface: "agent", reported_cost_usd: 2, source: "agent_runtime", source_id: "evt_bob" });
    const { goal } = await s.start();
    overrideOrg(s, { validateChatWebSocketAccess: async (...args) => {
      const reply = await goalAwareUserTurn(s.runEnv, { ...s.input, sender: { userId: bob.userId, userName: "Bob", userEmail: null },
        context: { ...s.context, userId: bob.userId }, source: "web", text: "Bob's question", clientMessageId: "bob_msg" });
      expect(reply).toMatchObject({ status: "error", code: "usage_limit" });
      return s.org.validateChatWebSocketAccess(...args);
    } });
    await s.deliver(s.event());
    expect(s.submissions).toMatchObject([{ actor: goal.startedBy }]);
    expect(await s.goal()).toMatchObject({ userSeq: goal.userSeq, status: "active", iterations: 1 });
    expect(await claimRows(s)).toMatchObject([{ turn_status: "accepted" }]);
  });

  it("N3: a refused replacement preserves the previous turn for redelivery and goal tools", async () => {
    const s = await setup();
    await s.start();
    await s.deliver(s.event());
    const previous = await s.goal();
    const continuation = s.acceptedRuns.get(s.submissions[0].idempotencyKey)!;
    s.state.lastRun.id = continuation;
    const event = s.event("completed", { runId: continuation });
    const tool = new __testing.CodeModeToolsExecutor(s.runEnv, { props: { ...s.context, runId: continuation } } as never);
    overrideOrg(s, { finishThreadGoalStart: async input => {
      expect(input.runId).toBeNull();
      await expect(s.deliver(event)).rejects.toBeInstanceOf(GoalRetryableError);
      await expect(tool.callTool("complete_goal", { summary: "Done" })).rejects.toThrow("This goal is being replaced. Try again in a moment.");
      return s.org.finishThreadGoalStart(input);
    } });
    await s.ban();
    const replaced = await startThreadGoal(s.runEnv, { ...s.input, clientMessageId: "replace", objective: "B", text: "/goal B" });
    expect(replaced.status).toBe("error");
    expect(await s.goal()).toEqual(previous);
    await testEnv.APP_KV.delete(getOrgBanIdKey(s.context.orgId));
    await s.deliver(event);
    expect(s.submissions).toHaveLength(2);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 2 });
    await tool.callTool("complete_goal", { summary: "Done" });
    expect(await s.goal()).toMatchObject({ status: "completed", summary: "Done" });
  });

  it.each(["v1", "v2"] as const)("N4: a finished resume replay starts one continuation on %s", async version => {
    const s = await setup(version);
    await s.start();
    await pauseThreadGoal(s.runEnv, s.context, "user");
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "first_resume" })).rejects.toThrow("response lost");
    s.runtime.onSubmit = undefined;
    const resumed = s.acceptedRuns.get("first_resume")!;
    s.state.lastRun.id = resumed;
    const end = s.event("completed", version === "v2" ? { runId: resumed } : { requestId: resumed });
    await s.deliver(end);
    expect(s.submissions).toHaveLength(1);
    const retry = await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "second_resume" });
    expect(retry.turn).toMatchObject({ status: "accepted", runId: resumed, runStatus: "completed" });
    expect(retry.goal).toMatchObject({ status: "active", iterations: 1 });
    await s.deliver(end);
    expect(s.submissions.map(body => body.idempotencyKey ?? body.requestId)).toEqual(["first_resume", "first_resume", expect.stringMatching(/^goal_/)]);
    expect(s.acceptedRuns.size).toBe(2);
  });

  it.each(["start", "continue"])("N4: a finished %s replay handles the missed run end", async kind => {
    const s = await setup();
    const event = s.event();
    if (kind === "continue") await s.start();
    const submit = () => kind === "start"
      ? startThreadGoal(s.runEnv, { ...s.input, objective, text: "/goal " + objective })
      : s.deliver(event);
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(submit()).rejects.toThrow();
    const key = s.submissions[0].idempotencyKey;
    const finished = s.acceptedRuns.get(key)!;
    s.state.lastRun = { ...s.state.lastRun, id: finished, idempotencyKey: key };
    s.runtime.onSubmit = undefined;
    await s.deliver(s.event("completed", { runId: finished }));
    expect(s.submissions).toHaveLength(1);
    await submit();
    expect(s.submissions.map(body => body.idempotencyKey)).toEqual([key, key, expect.stringMatching(/^goal_/)]);
    expect(s.acceptedRuns.size).toBe(2);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: kind === "start" ? 1 : 2 });
    await s.flush();
  });

  it("N5: Stop aborts a continuation accepted between its first abort and pause", async () => {
    const s = await setup();
    await s.start();
    overrideOrg(s, { setThreadGoalStatus: async input => {
      expect(input.reason).toBe("stopped");
      expect(s.runtime.aborts).toBe(1);
      await s.deliver(s.event());
      expect(s.submissions).toHaveLength(1);
      return s.org.setThreadGoalStatus(input);
    } });
    expect(await (await stopThread(await routeRequest(s, {}))).json()).toEqual({ stopped: true });
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "stopped" });
    expect(s.runtime.aborts).toBe(2);
    await stopThread(await routeRequest(s, {}));
    expect(s.runtime.aborts).toBe(3);
  });

  it("N6: a v1 completion without a goal acknowledges while its summary is pending", async () => {
    const s = await setup("v1");
    const started = Promise.withResolvers<void>();
    vi.spyOn(ChatThreadMetadata.prototype, "generateAndPersistThreadAssistantCompletionSummary").mockImplementation(() => {
      started.resolve();
      return new Promise<void>(() => {});
    });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ entries: [
      { index: 0, message: { role: "assistant", content: [{ type: "text", text: "Finished" }] } },
    ], next: null }));
    const waitUntil = vi.fn();
    const request = await signed(s.event("completed", { replyIndex: 0 }), "v1");
    const response = await handleAgentRuntimeEventsRequest(request, s.runEnv, waitUntil);
    expect(response.status).toBe(204);
    expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise));
    await started.promise;
  });

  it("N7: a continuation superseded after acceptance releases its camelCode allowance", async () => {
    const s = await setup();
    await s.start();
    const { count } = await s.org.getCamelCodeDailyAllowance();
    s.runtime.onSubmit = async () => { await pauseThreadGoal(s.runEnv, s.context, "user"); };
    await s.deliver(s.event());
    expect(s.runtime.cancelled).toEqual([`/v2/agents/${agentId}/runs/${s.acceptedRuns.get(s.submissions[0].idempotencyKey)}/cancel`]);
    expect(await claimRows(s)).toMatchObject([{ turn_status: "superseded" }]);
    expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(count);
  });

  it.each(["before submit", "during submit", "user message"] as const)(
    "F1: a superseded continuation is stopped (%s)", async race => {
      const s = await setup();
      const { goal } = await s.start();
      const pause = () => pauseThreadGoal(s.runEnv, s.context, "user");
      if (race === "before submit") {
        overrideOrg(s, { validateChatWebSocketAccess: async (...args) => {
          await pause();
          return s.org.validateChatWebSocketAccess(...args);
        } });
      } else {
        s.runtime.onSubmit = async key => {
          if (!key.startsWith("goal_")) return;
          if (race === "during submit") await pause();
          else await goalAwareUserTurn(s.runEnv, { ...s.input, source: "web", text: "Please check this first.", clientMessageId: "user_reply" });
        };
      }
      await s.deliver(s.event());
      expect(await s.goal()).toMatchObject({ iterations: 0, status: race === "user message" ? "active" : "paused" });
      expect(await claimRows(s)).toMatchObject([{ turn_status: "superseded" }]);
      const key = `goal_${goal.id}_1_1_1`;
      if (race === "before submit") {
        expect(s.submissions).toEqual([]);
        expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(0);
      } else {
        expect(s.runtime.cancelled).toEqual([`/v2/agents/${agentId}/runs/${s.acceptedRuns.get(key)}/cancel`]);
      }
      expect(s.events().some(p => p.blobs[0] === "goal_continuation_superseded" &&
        p.blobs[4] === (race === "user message" ? "user_message" : "epoch"))).toBe(true);
    });

  it("F1: a continuation after a superseded one gets a fresh request id", async () => {
    const s = await setup();
    const { goal } = await s.start();
    const userMessageId = "user_reply";
    s.runtime.onSubmit = async () => {
      s.runtime.onSubmit = undefined;
      await goalAwareUserTurn(s.runEnv, { ...s.input, source: "web", text: "Check this first.", clientMessageId: userMessageId });
    };
    await s.deliver(s.event());
    const firstKey = s.submissions[0].idempotencyKey;
    expect(s.runtime.cancelled).toEqual([`/v2/agents/${agentId}/runs/${s.acceptedRuns.get(firstKey)}/cancel`]);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 0 });

    s.state.lastRun.id = s.acceptedRuns.get(userMessageId)!;
    await s.deliver(s.event("completed", { runId: s.state.lastRun.id }));
    const nextKey = s.submissions[2].idempotencyKey;
    expect([firstKey, nextKey]).toEqual([`goal_${goal.id}_1_1_1`, `goal_${goal.id}_1_1_2`]);
    expect(nextKey).toMatch(RUNTIME_REQUEST_ID);
    expect(s.acceptedRuns.size).toBe(3);
    expect(s.acceptedRuns.get(nextKey)).not.toBe(s.acceptedRuns.get(firstKey));
    expect(await claimRows(s)).toMatchObject([
      { iteration: 1, turn_status: "superseded" }, { iteration: 1, turn_status: "accepted" },
    ]);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 1 });
  });

  it("F2: a user ban refuses the owner's continuation before submission", async () => {
    const s = await setup();
    const { goal } = await s.start();
    await testEnv.APP_KV.put(getUserBanIdKey(goal.startedBy), JSON.stringify({ scope: "user", target_id: goal.startedBy, status: "active" }));
    await s.deliver(s.event());
    expect(s.submissions).toEqual([]);
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused", epoch: 2, iterations: 0 });
  });

  it.each(["v1", "v2", "hosted credits"] as const)("F4: %s spend exhaustion pauses without a fallback run", async source => {
    const s = await setup(source === "v1" ? "v1" : "v2");
    await s.start();
    let detail = "The run reached its spend limit";
    if (source === "hosted credits") {
      detail = "Your organization is out of hosted credits for this model. Add credits, then resume.";
      await s.org.updateBillingState({ billing_credit_grant_total_cents: 0, billing_credit_purchase_total_cents: 0 });
      await s.org.updateThreadModel(s.threadId, "sonnet");
      await s.deliver(s.event());
    } else if (source === "v2") {
      s.state.lastRun.status = "failed";
      await s.deliver(s.event("failed", { error: { code: "run_spend_limit_exceeded", message: detail } }));
    } else await s.deliver(s.event("completed", { stopped: "spend_limit" }));
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused", detail, epoch: 2 });
    expect(s.submissions).toEqual([]);
  });

  it("F5: stale goal tools cannot complete a replacement or unblock a paused goal", async () => {
    const s = await setup();
    await s.start();
    const replacement = await startThreadGoal(s.runEnv, { ...s.input, clientMessageId: "replacement",
      objective: "Another goal", text: "/goal Another goal" });
    if (replacement.status !== "accepted") throw new Error("Expected a replacement run");
    const goal = await s.goal();
    const missingRun = new __testing.CodeModeToolsExecutor(s.runEnv, { props: s.context } as never);
    await expect(missingRun.callTool("complete_goal", { summary: "No run" })).rejects.toThrow("This goal changed since this turn started");
    await expect(s.tool.callTool("complete_goal", { summary: "Old goal done" })).rejects.toThrow("This goal changed since this turn started");
    expect(await s.goal()).toEqual(goal);
    await pauseThreadGoal(s.runEnv, s.context, "user");
    const { userId, orgId, workspaceId, threadId } = s.context;
    const props = await authorizeRuntimeIdentity(s.runEnv, { user: userId, actor: userId, subject: userId,
      tenant: "tenant", agent: agentId, requestId: replacement.runId,
      context: { org: orgId, workspace: workspaceId, thread: threadId } }, "v2");
    expect(props).toMatchObject({ runId: replacement.runId });
    const late = new __testing.CodeModeToolsExecutor(s.runEnv, { props } as never);
    await expect(late.callTool("block_goal", { reason: "Late question" })).rejects.toThrow("This goal changed since this turn started");
    expect(await s.goal()).toMatchObject({ id: goal!.id, status: "paused" });
    await s.flush();
  });

  it("F6: a runtime 402 settles a claim once and rolls back a refused start", async () => {
    const s = await setup();
    await s.start();
    s.runtime.responseStatus = 402;
    const event = s.event();
    await s.deliver(event);
    const paused = await s.goal();
    expect(paused).toMatchObject({ status: "paused", reason: "refused", detail: RUNTIME_FUNDING_USER_MESSAGE, iterations: 0 });
    expect(await claimRows(s)).toMatchObject([{ turn_status: "refused" }]);
    await s.deliver(event);
    expect(s.submissions).toHaveLength(1);
    const input = { ...s.input, clientMessageId: "replace", objective: "Replacement", text: "/goal Replacement" };
    await expect(startThreadGoal(s.runEnv, input)).rejects.toThrow(RUNTIME_FUNDING_USER_MESSAGE);
    expect(await s.goal()).toEqual(paused);
    expect(await startThreadGoal(s.runEnv, input)).toMatchObject({ status: "error", error: expect.stringContaining("cancelled or replaced") });
    expect(s.submissions).toHaveLength(2);
    await s.org.endThreadGoal({ threadId: s.threadId, goalId: paused!.id, epoch: paused!.epoch });
    await expect(startThreadGoal(s.runEnv, { ...input, clientMessageId: "fresh" })).rejects.toThrow(RUNTIME_FUNDING_USER_MESSAGE);
    expect(await s.goal()).toBeNull();
  });

  it("F6: a resume refused with 402 returns the mapped error and pauses", async () => {
    const s = await setup();
    await s.start();
    await pauseThreadGoal(s.runEnv, s.context, "user");
    s.runtime.responseStatus = 503;
    await expect(resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "resume" })).rejects.toThrow();
    expect(await pendingResumeKey(s)).toBe("resume");
    s.runtime.responseStatus = 402;
    expect(await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "retry" })).toMatchObject({
      goal: { status: "paused", reason: "refused", detail: RUNTIME_FUNDING_USER_MESSAGE, epoch: 6 },
      turn: { status: "error", error: RUNTIME_FUNDING_USER_MESSAGE },
    });
    expect(s.submissions.map(body => body.idempotencyKey)).toEqual(["resume", "resume"]);
    expect(await pendingResumeKey(s)).toBeNull();
  });

  it("F7: cancelled starts stay retired and a refused replacement restores prior progress", async () => {
    const s = await setup();
    const { goal } = await s.start();
    await s.org.endThreadGoal({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch });
    const input = { ...s.input, objective, text: "/goal " + objective };
    expect(await startThreadGoal(s.runEnv, input)).toMatchObject({ status: "error", error: expect.stringContaining("cancelled or replaced") });
    expect(await s.goal()).toBeNull();
    expect(s.submissions).toEqual([]);
    await s.start(3, "second");
    await s.deliver(s.event());
    const previous = await s.goal();
    expect(previous?.iterations).toBe(1);
    await s.ban();
    expect(await startThreadGoal(s.runEnv, { ...input, objective: "Replacement", clientMessageId: "third" })).toMatchObject({ status: "error" });
    expect(await s.goal()).toEqual(previous);
    expect(await claimRows(s)).toMatchObject([{ turn_status: "accepted" }]);
    expect(s.submissions).toHaveLength(1);
  });

  it.each(["completed", "failed", "cancelled"])("F8: a blocked input handles %s before a late resume", async outcome => {
    const s = await setup();
    await s.start();
    s.state.lastRun.inputs = [{ status: "pending" }];
    await s.deliver(s.event("input_required"));
    expect(await s.goal()).toMatchObject({ status: "blocked", reason: "input", epoch: 1 });
    s.state.lastRun.inputs = [];
    s.state.lastRun.status = outcome;
    await s.deliver(s.event(outcome));
    const goal = await s.goal();
    expect(goal).toMatchObject(outcome === "completed" ? { status: "active", iterations: 1, epoch: 1 } :
      { status: "paused", reason: outcome === "failed" ? "run_failed" : "run_cancelled", epoch: 2 });
    await s.deliver(s.event("resumed"));
    expect(await s.goal()).toEqual(goal);
    expect(s.submissions).toHaveLength(outcome === "completed" ? 1 : 0);
  });

  it("F8: v1 admits an input resume only while waiting and honors pending input", async () => {
    const s = await setup("v1");
    await s.start();
    await s.deliver(s.event("completed", { stopped: "input_required" }));
    s.state.lastRun.inputs = [{ status: "pending" }];
    await s.deliver(s.event("completed"));
    expect(await s.goal()).toMatchObject({ status: "blocked", reason: "input", epoch: 1 });
    s.state.lastRun.inputs = [];
    await s.deliver(s.event("started", { method: "resume", requestId: "input_resume" }));
    expect(await s.goal()).toMatchObject({ status: "active", epoch: 1 });
    await s.deliver(s.event("completed", { requestId: "input_resume" }));
    expect(s.submissions).toHaveLength(1);
  });

  it("F9: a v1 completion predating the goal cannot claim a continuation", async () => {
    const s = await setup("v1");
    const old = s.event("completed", { requestId: "before_goal" });
    await s.start();
    await s.deliver(old);
    expect(await claimRows(s)).toEqual([]);
    expect(s.submissions).toEqual([]);
  });

  it("F11: ending a stale goal returns the replacement without aborting it", async () => {
    const s = await setup();
    const { goal: old } = await s.start();
    const { goal: replacement } = await s.start(3, "replacement");
    for (const [goalId, epoch] of [[old.id, old.epoch], [replacement.id, replacement.epoch + 1]]) {
      const response = await controlGoal(await routeRequest(s, { action: "end", goalId, epoch }));
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "This goal changed. Showing its latest state.", goal: replacement });
    }
    expect(await s.goal()).toEqual(replacement);
    expect(s.runtime.aborts).toBe(0);
  });

  it("F12: a refusal leaves the iteration available after resume", async () => {
    const s = await setup();
    await s.start(1);
    s.runtime.responseStatus = 429;
    await s.deliver(s.event());
    expect(await s.goal()).toMatchObject({ iterations: 0, reason: "refused", epoch: 2 });
    s.runtime.responseStatus = 202;
    const { turn } = await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "resume" });
    if (turn.status !== "accepted") throw new Error("Expected resume");
    s.state.lastRun.id = turn.runId;
    await s.deliver(s.event("completed", { runId: turn.runId }));
    expect(await claimRows(s)).toMatchObject([
      { iteration: 1, epoch: 1, turn_status: "refused" }, { iteration: 1, epoch: 3, turn_status: "accepted" },
    ]);
    expect(await s.goal()).toMatchObject({ iterations: 1, maxIterations: 1, status: "active" });
  });

  it("F13: goal storage failures preserve completion bookkeeping and Stop aborts first", async () => {
    const s = await setup();
    const plain = s.event();
    await s.deliver(plain);
    expect((await s.org.getThread(s.threadId))?.last_assistant_completed_at).toBe(plain.createdAt);
    await s.start();
    const reads: number[] = [];
    overrideOrg(s, { getThreadGoal: async () => {
      reads.push(s.runtime.aborts);
      throw new Error("private storage error");
    } });
    const completed = { ...s.event(), createdAt: plain.createdAt! + 1000 };
    await s.deliver(completed);
    expect((await s.org.getThread(s.threadId))?.last_assistant_completed_at).toBe(completed.createdAt);
    const response = await stopThread(await routeRequest(s, {}));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ stopped: true });
    expect(reads).toEqual([0, 1]);
    expect(s.events().map(p => p.blobs[0])).toEqual(["goal_run_event_failed", "goal_stop_pause_failed"]);
    expect(JSON.stringify(s.events())).not.toContain("private storage error");
  });
});
