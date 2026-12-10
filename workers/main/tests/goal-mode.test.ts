import { action as controlGoal, loader as readGoal } from "../../../src/routes/api/threads.$id.goal";
import { action as stopThread } from "../../../src/routes/api/threads.$id.stop";
import { action as sendMessage } from "../../../src/routes/api/threads.$id.messages";
import * as routeLifetime from "../../../src/lib/wait-until";
import { loadRuntimeThreadSeed } from "../../../src/lib/runtime-threads.server";
import { createSignedSession } from "../src/signed-session";
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GOAL_BLOCK_REASON_MAX_CHARS, GOAL_DEFAULT_MAX_ITERATIONS, GOAL_RESUME_EXTRA_ITERATIONS,
  GOAL_SUMMARY_MAX_CHARS, goalMarker, parseGoalAutoMessage, parseGoalMessage, type GoalMessageKind } from "../../../src/lib/thread-goal";
import { RUNTIME_REQUEST_ID } from "../../../src/lib/agent-runtime-shared";
import { getThreadUserMessageSources } from "../../../src/lib/thread-title";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";
import { GoalRetryableError, goalAwareUserTurn, goalPromptBlock, pauseGoalForOtherSender, pauseThreadGoal, resumeThreadGoal, startThreadGoal } from "../src/agent-runtime/goal-mode";
import { startChannelRuntimeTurn } from "../src/agent-runtime/channel-turns";
import { startScheduledRuntimeTurn } from "../src/agent-runtime/scheduled-turns";
import { GOAL_REPLACEMENT_TIMEOUT_MS, GOAL_STALL_MS } from "../src/identity/org/thread-goals";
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

async function setup(version: "v1" | "v2" = "v2", billingPlan: "free" | "team" | "enterprise" = "free") {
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
    cancelError: undefined as { status: number; code: string } | undefined,
    onSubmit: undefined as ((key: string) => Promise<void>) | undefined };
  const acceptedRuns = new Map<string, string>();
  const runs = new Map<string, typeof state.lastRun>();
  const fetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    if (!["run.camelai.com", "v1.test"].includes(url.hostname)) return fetch(request, init);
    const path = url.pathname;
    if (path.endsWith("/history") && init?.method === "GET")
      return Response.json({ messages: [], nextBefore: null });
    if (path.endsWith("/runs") && init?.method === "GET")
      return Response.json({ activeRunId: state.activeRunId, runs: [...runs.values(), state.lastRun] });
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
      if (runtime.cancelError) return Response.json({ error: { code: runtime.cancelError.code, message: "private runtime detail" } },
        { status: runtime.cancelError.status });
      const id = path.split("/").at(-2)!;
      const idempotencyKey = [...acceptedRuns].find(([, run]) => run === id)?.[0];
      return Response.json({ id, idempotencyKey, status: "cancelled" });
    }
    if (path.endsWith("/inputs") && url.searchParams.get("state") === "pending") return Response.json(state.lastRun.inputs);
    if (path.endsWith("/state")) return Response.json({ requests: [] });
    if (path.endsWith("/abort")) { runtime.aborts++; return Response.json({ aborted: true }); }
    if (init?.method === "GET" && path.startsWith(`/v2/agents/${agentId}/runs/`)) {
      const key = decodeURIComponent(path.split("/").pop()!);
      if (url.searchParams.get("by") === "idempotency-key") {
        const id = acceptedRuns.get(key);
        return id ? Response.json({ ...state.lastRun, id, idempotencyKey: key })
          : Response.json({ error: { code: "run_not_found" } }, { status: 404 });
      }
      const run = runs.get(key);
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
    await s.org.recordThreadGoalTurn({ ...key, epoch: resumed!.goal.epoch, runId: "run_resume", kind: "resume" });
    await s.org.claimThreadGoalContinuation({ ...key, epoch: resumed!.goal.epoch, runId: "run_resume" });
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

  it("S1: a v1 deployment refuses /goal without touching goal storage", async () => {
    const s = await setup("v1");
    const calls = countOrgCalls(s);
    const result = await sendMessage(await routeRequest(s, { text: "/goal do it", clientMessageId: "v1_goal" }));
    expect(await result.json()).toEqual({ status: "error", error: "Goals aren't available on self-hosted camelAI yet." });
    expect(calls.filter(name => name.includes("Goal"))).toEqual([]);
    expect(await s.goal()).toBeNull();
    expect(s.submissions).toEqual([]);
  });
});

describe("web goal turns and tools", () => {
  it("exposes authenticated goal controls, validates commands and aborts active goals", async () => {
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
    expect(await (await readGoal(request())).json()).toEqual({ goal: null, possiblyStalled: false });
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

  it("recognizes the author's workspace skill after an active goal reminder", async () => {
    const s = await setup("v2", "team");
    await s.start();
    expect((await s.org.createWorkspaceSkill(s.context.workspaceId, {
      name: "weekly-report", description: "Weekly reports", body: "Write the report.",
    }, s.context.userId)).ok).toBe(true);
    for (const name of ["weekly-report", "unknown"]) {
      const text = `/${name} this week`;
      const row = (await s.org.getThreadRuntime(s.threadId))!;
      expect((await goalAwareUserTurn(s.runEnv, { ...s.input, row, text, source: "web", clientMessageId: name })).status).toBe("accepted");
      const prompt = s.submissions.at(-1)!.prompt;
      expect(parseGoalMessage(prompt)).toEqual({ kind: "reminder" });
      expect(prompt).toContain(text);
      if (name === "weekly-report") expect(prompt).toContain('call `camel__read_skill({ skill: "weekly-report" })`');
      else expect(prompt).not.toContain("camel__read_skill");
      await s.flush();
    }
  });

  it("removes a newly refused start and reuses the original goal on retry after an exception", async () => {
    const s = await setup();
    const input = { ...s.input, text: "/goal " + objective, objective };
    s.runtime.responseStatus = 503;
    await expect(startThreadGoal(s.runEnv, input)).rejects.toThrow("runtime unavailable");
    const original = await s.goal();
    s.runtime.responseStatus = 202;
    expect((await startThreadGoal(s.runEnv, input)).status).toBe("accepted");
    const renewed = (await s.goal())!;
    expect(renewed.createdAt).toBeGreaterThanOrEqual(original!.createdAt);
    expect(renewed).toEqual({ ...original, createdAt: renewed.createdAt, updatedAt: renewed.createdAt });
    await s.flush();
    await s.ban();
    expect((await startThreadGoal(s.runEnv, { ...input, clientMessageId: "refused" })).status).toBe("error");
    expect(await s.goal()).toEqual(renewed);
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

  it.each(["unavailable", "changed"])("rolls back a goal start and returns a retryable 503 when workspace guidance is %s", async failure => {
    const s = await setup();
    const { goal } = await s.start();
    await s.org.setWorkspaceInstructions(s.context.workspaceId, "Team instructions", s.context.userId, null);
    const writer = await s.org.beginGuidanceApply(s.threadId, failure === "unavailable" ? 1 : 0);
    if (!writer.proceed) throw new Error("Expected a competing guidance writer");
    if (failure === "unavailable") overrideOrg(s, { getWorkspaceAgentGuidance: async () => { throw new Error("Guidance outage"); } });
    try {
      const response = await sendMessage(await routeRequest(s, { text: "/goal Replacement", clientMessageId: "replacement" }));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ retryable: true, error: expect.stringContaining(
        failure === "unavailable" ? "Couldn't load this workspace's instructions" : "instructions changed while sending") });
      expect(s.submissions).toEqual([]);
      expect(await s.goal()).toEqual(goal);
      expect(await startReceiptCount(s, "replacement")).toBe(0);
    } finally {
      await s.org.endGuidanceApply(s.threadId, writer.ticket);
    }
  });

  it("keeps the start receipt when a retry fails guidance after the first response was lost", async () => {
    const s = await setup();
    await s.org.setWorkspaceInstructions(s.context.workspaceId, "Team instructions", s.context.userId, null);
    const start = () => startThreadGoal(s.runEnv, { ...s.input, objective, text: "/goal " + objective });
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(start()).rejects.toThrow("response lost");
    expect(s.acceptedRuns.has(s.input.clientMessageId)).toBe(true);
    overrideOrg(s, { getWorkspaceAgentGuidance: async () => { throw new Error("Guidance outage"); } });
    await expect(start()).rejects.toMatchObject({ code: "workspace_guidance_unavailable" });
    expect(await s.goal()).toBeNull();
    expect(await startReceiptCount(s, s.input.clientMessageId)).toBe(1);
    expect(await start()).toMatchObject({ status: "error", error: expect.stringContaining("cancelled or replaced") });
    expect(s.submissions).toHaveLength(1);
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
    // Resume now uses the goal and its new epoch as its server-generated request ID.
    const resumeId = `goal_resume_${result.goal!.id}_${result.goal!.epoch}`;
    expect(s.submissions[0].idempotencyKey).toBe(resumeId);
    s.state.lastRun.id = s.acceptedRuns.get(resumeId)!;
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
    const { goal } = await s.start(0);
    await s.deliver(s.event());
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(resumeThreadGoal(s.runEnv, s.input)).rejects.toThrow("response lost");
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused" });
    s.runtime.onSubmit = undefined;
    expect(await resumeThreadGoal(s.runEnv, s.input)).toMatchObject({
      goal: { status: "active", maxIterations: GOAL_RESUME_EXTRA_ITERATIONS }, turn: { status: "accepted" },
    });
    expect(s.acceptedRuns.size).toBe(1);
    // The retry reuses the server key for the first resume epoch.
    expect(s.submissions.map(b => b.idempotencyKey)).toEqual(Array(2).fill(`goal_resume_${goal.id}_3`));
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
    // A different click ID must still resolve to the original server-issued key.
    const resumeId = `goal_resume_${goal.id}_${paused!.epoch + 1}`;
    const run = s.acceptedRuns.get(resumeId);
    expect(run).toBeDefined();

    s.runtime.onSubmit = undefined;
    const conflict = await resume(paused!.epoch, originalId);
    expect(conflict.status).toBe(409);
    const refreshed = (await conflict.json() as { goal: { epoch: number } }).goal;
    expect(refreshed).toMatchObject({ status: "paused", epoch: paused!.epoch + 2 });
    expect(s.submissions).toHaveLength(1);

    const retry = await resume(refreshed.epoch, "new_resume_id");
    expect(retry.status).toBe(200);
    expect(s.submissions.map(body => body.idempotencyKey)).toEqual([resumeId, resumeId]);
    expect(await retry.json()).toMatchObject({ goal: { status: "active" }, turn: { status: "accepted", runId: run } });
    expect(s.acceptedRuns.size).toBe(1);
    expect(await s.goal()).toMatchObject({ id: goal.id, status: "active" });
    expect(await pendingResumeKey(s)).toBeNull();
  });

  it("uses a fresh resume key when a new owner resumes after a lost response", async () => {
    const s = await setup("v2", "team");
    const { goal } = await s.start();
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(resumeThreadGoal(s.runEnv, s.input)).rejects.toThrow("response lost");
    const previousKey = s.submissions[0].idempotencyKey;
    expect(await pendingResumeKey(s)).toBe(previousKey);

    const { userId } = await createUser(testEnv, `resumer-${crypto.randomUUID()}@example.com`, "password", "New owner");
    await s.org.addMember(userId, "member", s.context.userId);
    s.runtime.onSubmit = undefined;
    const resumed = await resumeThreadGoal(s.runEnv, { ...s.input, context: { ...s.context, userId }, sender: { ...s.input.sender, userId } });
    const key = `goal_resume_${goal.id}_${resumed.goal!.epoch}`;
    expect(key).not.toBe(previousKey);
    expect(s.submissions[1]).toMatchObject({ actor: userId, idempotencyKey: key });
    expect(resumed.turn).toMatchObject({ status: "accepted", runId: "run_" + key });
    expect(await pendingResumeKey(s)).toBeNull();
    await s.flush();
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

async function resumeWithSlippedContinuation(cancelError?: Fixture["runtime"]["cancelError"]) {
  const s = await setup("v2", "team");
  s.runtime.cancelError = cancelError;
  await s.org.updateBillingState({ billing_credit_grant_total_cents: 1000 });
  const owner = await createUser(testEnv, `goal-owner-${crypto.randomUUID()}@example.com`, "password", "Previous owner");
  await s.org.addMember(owner.userId, "member", s.context.userId);
  const { goal } = await s.start(GOAL_DEFAULT_MAX_ITERATIONS, "goal_start", owner.userId);
  const { count: before } = await s.org.getCamelCodeDailyAllowance();
  overrideOrg(s, { resumeThreadGoal: async input => {
    // The open-runs read has returned idle. Deliver the old run's end immediately before the epoch bump.
    await s.deliver(s.event());
    expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(before + 1);
    // The clicker resumes on a paid model so the daily count isolates the continuation's charge.
    await s.org.updateThreadModel(s.threadId, "sonnet", s.context.userId);
    return s.org.resumeThreadGoal(input);
  } });
  const result = await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "resume_click" }, goal);
  await s.flush();
  const continuationKey = `goal_${goal.id}_${goal.epoch}_1_1`;
  const continuationRun = s.acceptedRuns.get(continuationKey)!;
  // Look up the resume run by its server ID even when the click races a continuation.
  const resumeId = `goal_resume_${goal.id}_${goal.epoch + 1}`;
  expect(s.submissions.map(({ actor, idempotencyKey }) => [actor, idempotencyKey])).toEqual([
    [owner.userId, continuationKey], [s.context.userId, resumeId],
  ]);
  expect(result).toMatchObject({ turn: { status: "accepted", runId: s.acceptedRuns.get(resumeId) },
    goal: { status: "active", startedBy: s.context.userId, epoch: goal.epoch + 1 } });
  expect(s.runtime.cancelled).toEqual([`/v2/agents/${agentId}/runs/${continuationRun}/cancel`]);
  return { s, before, continuationRun, continuationKey, resumeId, resumed: result.goal };
}

function countOrgCalls(s: Fixture) {
  const calls: string[] = [];
  const stub = new Proxy(s.org, { get(target, prop) {
    const method = Reflect.get(target, prop);
    if (typeof prop !== "string" || typeof method !== "function") return method;
    return (...args: unknown[]) => {
      calls.push(prop);
      return Reflect.apply(method, target, args);
    };
  } });
  s.runEnv.ORG = { idFromName: (id: string) => id, get: () => stub } as unknown as typeof s.runEnv.ORG;
  return calls;
}

async function routeRequest(s: Fixture, body?: object, userId = s.context.userId) {
  const token = await createSignedSession(s.runEnv.TOKEN_SIGNING_SECRET!, {
    user_id: userId, org_id: s.context.orgId, workspace_id: s.context.workspaceId, created_at: Date.now(),
  });
  return { request: new Request("https://camel.test/api/threads/" + s.threadId, { method: body ? "POST" : "GET",
    headers: { "X-Chiridion-Session-Id": token, "content-type": "application/json" }, body: JSON.stringify(body) }),
    params: { id: s.threadId }, context: { cloudflare: { env: s.runEnv } } } as never;
}

async function startReceiptCount(s: Fixture, clientMessageId: string) {
  return runInDurableObject(s.org, (_instance, ctx) => ctx.storage.sql.exec<{ count: number }>(
    "SELECT COUNT(*) AS count FROM thread_goal_starts WHERE thread_id = ? AND start_message_id = ?",
    s.threadId, clientMessageId).one().count);
}

async function anotherGoal(s: Fixture, startedBy: string) {
  const { id: threadId } = await s.org.createThread(s.context.workspaceId, "Another thread", startedBy);
  await s.org.pinThreadRuntime(threadId, null, "v2");
  const input = { threadId, objective, startedBy, startMessageId: "first", maxIterations: 3, now: Date.now() };
  const { goal } = await s.org.startThreadGoal(input);
  if (!goal) throw new Error("Expected another running goal");
  await s.org.finishThreadGoalStart({ threadId, goalId: goal.id, epoch: goal.epoch, runId, now: Date.now() });
  return input;
}

describe("goal ownership and concurrency", () => {
  it.each(["transient", "no goal", "known goal"])("handles a %s goal-check outage before submitting", async failure => {
    const s = await setup();
    if (failure === "known goal") await s.start();
    const check = vi.fn().mockRejectedValue(new Error("Network connection lost: private detail"));
    if (failure === "transient") check.mockRejectedValueOnce(new Error("Network connection lost")).mockResolvedValue(null);
    overrideOrg(s, { getThreadGoalToPause: check });
    vi.spyOn(routeLifetime, "waitUntil").mockImplementation(s.input.waitUntil);
    const response = await sendMessage(await routeRequest(s, { text: "private message", clientMessageId: "ordinary" }));
    expect(check).toHaveBeenCalledTimes(2);
    if (failure === "known goal") {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ retryable: true });
      expect(s.submissions).toEqual([]);
    } else {
      expect(await response.json()).toMatchObject({ status: "accepted" });
      expect(s.submissions).toHaveLength(1);
    }
    if (failure === "no goal") {
      expect(s.events().map(event => event.blobs[0])).toContain("goal_check_unavailable");
      expect(JSON.stringify(s.events())).not.toContain("private");
    }
    await s.flush();
  });

  it("preserves a later goal when a redelivered request has fallen out of the runs list", async () => {
    const s = await setup("v2", "team");
    vi.spyOn(routeLifetime, "waitUntil").mockImplementation(s.input.waitUntil);
    const send = async () => sendMessage(await routeRequest(s, { text: "Hello", clientMessageId: "redelivered" }));
    s.runtime.onSubmit = async () => { throw new Error("Lost acknowledgement"); };
    expect((await send()).status).toBe(503);
    s.runtime.onSubmit = undefined;
    expect(s.acceptedRuns.has("redelivered")).toBe(true);
    await s.org.addMember("bob", "member", s.context.userId);
    const { goal } = await s.start(3, "bobs_goal", "bob");
    expect(await (await send()).json()).toMatchObject({ status: "accepted" });
    expect(await s.goal()).toEqual(goal);
    await s.flush();
  });

  it("re-reads and pauses a goal resumed between the ownership read and pause", async () => {
    const s = await setup();
    const { goal } = await s.start();
    await s.org.blockThreadGoal({ threadId: s.threadId, runId, reason: "Need input", now: Date.now() });
    const pause = vi.fn((...args: Parameters<typeof s.org.setThreadGoalStatus>) => s.org.setThreadGoalStatus(...args))
      .mockImplementationOnce(async input => {
        await s.org.resumeThreadGoal({ threadId: s.threadId, goalId: goal.id, epoch: input.epoch,
          startedBy: goal.startedBy, now: Date.now() });
        return s.org.setThreadGoalStatus(input);
      });
    overrideOrg(s, { setThreadGoalStatus: pause });
    await pauseGoalForOtherSender(s.runEnv, s.context, null, { agentId, clientMessageId: "fresh", initialGoalId: goal.id });
    expect(pause).toHaveBeenCalledTimes(2);
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "other_sender" });
  });

  it.each([true, false])("uses the initial goal on repeated pause misses or an inconclusive lookup (known: %s)", async known => {
    const s = await setup();
    const { goal } = await s.start();
    const pause = vi.fn().mockResolvedValue(null);
    overrideOrg(s, { setThreadGoalStatus: pause });
    const check = () => pauseGoalForOtherSender(s.runEnv, s.context, null, {
      agentId, clientMessageId: "fresh", initialGoalId: known ? goal.id : null,
    });
    const expectFailurePolicy = async () => {
      if (known) await expect(check()).rejects.toMatchObject({ status: 503, code: "goal_check_unavailable" });
      else {
        const before = s.events().length;
        await check();
        expect(s.events().slice(before).map(event => event.blobs[0])).toEqual(["goal_check_unavailable"]);
      }
    };
    await expectFailurePolicy();
    expect(pause).toHaveBeenCalledTimes(3);
    pause.mockClear();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code: "agent_not_found" } }, { status: 404 }));
    await expectFailurePolicy();
    expect(pause).not.toHaveBeenCalled();
  });

  it.each(["active", "blocked"])("pauses an installer's %s goal only for an unresolved channel sender", async status => {
    const s = await setup();
    await s.start();
    if (status === "blocked") await s.org.blockThreadGoal({ threadId: s.threadId, runId, reason: "Need input", now: Date.now() });
    const channel = { ...s.context, message: "Hello", systemMessage: "" };
    expect(await startChannelRuntimeTurn(s.runEnv, { ...channel, channelKind: "email", goalSenderId: s.context.userId,
      clientMessageId: "email_1" })).toEqual({ status: "accepted" });
    expect(await s.goal()).toMatchObject({ status });
    expect(await startChannelRuntimeTurn(s.runEnv, { ...channel, channelKind: "slack", goalSenderId: null,
      clientMessageId: "slack_1" })).toEqual({ status: "accepted" });
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "other_sender" });
    expect(s.submissions.map(turn => turn.actor)).toEqual([s.context.userId, s.context.userId]);
  });

  it.each(["web", "channel", "scheduled"])("pauses another member's goal started during a %s send", async surface => {
    const s = await setup("v2", "team");
    const owner = "another-member";
    await s.org.addMember(owner, "member", s.context.userId);
    overrideOrg(s, { getWorkspaceAgentGuidance: async (...args) => {
      await s.start(3, "late_start", owner);
      return s.org.getWorkspaceAgentGuidance(...args);
    } });
    s.runtime.onSubmit = async () => {
      expect(await s.goal()).toMatchObject({ startedBy: owner, status: "paused", reason: "other_sender" });
    };
    if (surface === "web") {
      vi.spyOn(routeLifetime, "waitUntil").mockImplementation(s.input.waitUntil);
      const response = await sendMessage(await routeRequest(s, { text: "Hello", clientMessageId: "plain" }));
      expect(await response.json()).toMatchObject({ status: "accepted" });
    } else if (surface === "channel") {
      expect(await startChannelRuntimeTurn(s.runEnv, { ...s.context, channelKind: "slack", systemMessage: "",
        message: "Hello", clientMessageId: "plain" })).toEqual({ status: "accepted" });
    } else {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ activeRunId: null, lastRun: null }));
      expect(await startScheduledRuntimeTurn(s.runEnv, { ...s.context, trigger: "schedule",
        message: "Hello", runId: "plain" })).toEqual({ status: "accepted" });
    }
    expect(s.submissions).toHaveLength(1);
    await s.flush();
  });

  it.each(["active", "paused"])("rechecks ownership before submitting a reply prepared while the goal was %s", async status => {
    const s = await setup("v2", "team");
    const { goal } = await s.start();
    if (status === "paused") await pauseThreadGoal(s.runEnv, s.context, "user", goal);
    const newOwner = "new-owner";
    await s.org.addMember(newOwner, "member", s.context.userId);
    overrideOrg(s, { reserveCamelCodeDailyMessage: async input => {
      const current = (await s.goal())!;
      await s.org.resumeThreadGoal({ threadId: s.threadId, goalId: goal.id, epoch: current.epoch, startedBy: newOwner, now: Date.now() });
      return s.org.reserveCamelCodeDailyMessage(input);
    } });
    s.runtime.onSubmit = async () => {
      expect(await s.goal()).toMatchObject({ startedBy: newOwner, status: "paused", reason: "other_sender" });
    };
    const turn = await goalAwareUserTurn(s.runEnv, { ...s.input, source: "web", text: "My reply", clientMessageId: "reply" });
    expect(turn.status).toBe("accepted");
    expect(parseGoalMessage(s.submissions[0].prompt)).toEqual(status === "active" ? { kind: "reminder" } : null);
    await s.flush();
  });

  it.each(["active", "blocked"])("pauses a goal that is %s just before another member's ordinary message", async status => {
    const s = await setup("v2", "team");
    const { userId } = await createUser(testEnv, `other-${crypto.randomUUID()}@example.com`, "password", "Another member");
    await s.org.addMember(userId, "member", s.context.userId);
    const { goal } = await s.start();
    if (status === "blocked") await s.org.blockThreadGoal({ threadId: s.threadId, runId, reason: "Need input", now: Date.now() });
    vi.spyOn(routeLifetime, "waitUntil").mockImplementation(s.input.waitUntil);
    s.runtime.onSubmit = async () => {
      expect(await s.goal()).toMatchObject({ status: "paused", reason: "other_sender", epoch: goal.epoch + 1, userSeq: 0, detail: null });
    };
    const reply = await sendMessage(await routeRequest(s, { text: "My question", clientMessageId: "other" }, userId));
    expect(await reply.json()).toMatchObject({ status: "accepted" });
    await s.flush();
    expect(await s.org.getThreadGoalToPause(s.threadId, userId)).toBeNull();
    await s.deliver(s.event());
    s.state.lastRun.id = "run_other";
    await s.deliver(s.event("completed", { runId: s.state.lastRun.id }));
    expect(s.submissions).toHaveLength(1);
    expect(s.submissions[0]).toMatchObject({ actor: userId, prompt: "My question" });
    expect(await s.org.getThreadGoal(s.threadId, "run_other")).toBeNull();
    expect(s.runtime.aborts).toBe(0);
    expect(s.runtime.cancelled).toEqual([]);
    expect(s.events().map(p => [p.blobs[0], p.blobs[4]])).toEqual([["goal_paused", "other_sender"]]);
    expect(JSON.stringify(s.events())).not.toContain("My question");
  });

  it("leaves a blocked goal untouched when the other sender fails admission", async () => {
    const s = await setup("v2", "team");
    await s.start();
    const other = "another-member";
    await s.org.addMember(other, "member", s.context.userId);
    await s.org.blockThreadGoal({ threadId: s.threadId, runId, reason: "A question", now: Date.now() });
    const before = await s.goal();
    await s.ban();
    const turn = await goalAwareUserTurn(s.runEnv, { ...s.input, context: { ...s.context, userId: other },
      sender: { ...s.input.sender, userId: other }, source: "web", text: "An answer", clientMessageId: "other" });
    expect(turn).toMatchObject({ status: "error" });
    expect(await s.goal()).toEqual(before);
    expect(s.submissions).toEqual([]);
    expect(s.events()).toEqual([]);
  });

  it("denies viewers' controls and rejects viewer and nonmember owners inside OrgDO", async () => {
    const s = await setup("v2", "team");
    const { userId } = await createUser(testEnv, `viewer-${crypto.randomUUID()}@example.com`, "password", "Viewer");
    await s.org.addMember(userId, "viewer", s.context.userId);
    const { goal } = await s.start();
    const start = await sendMessage(await routeRequest(s, { clientMessageId: "attempt", text: "/goal New" }, userId));
    expect(await start.json()).toEqual({ status: "error", error: "Viewers can't start goals." });
    const calls = countOrgCalls(s);
    for (const action of ["pause", "end", "resume"]) {
      const response = await controlGoal(await routeRequest(s, { action, goalId: goal.id, epoch: goal.epoch, clientMessageId: "click" }, userId));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Viewers can't change goals." });
    }
    expect(calls.filter(name => name.includes("Goal"))).toEqual([]);
    for (const startedBy of [userId, "not-a-member"]) {
      expect(await s.org.startThreadGoal({ threadId: s.threadId, startedBy, startMessageId: "attempt", objective, maxIterations: 1, now: Date.now() }))
        .toMatchObject({ goal: null, error: "Viewers can't start goals." });
      expect(await s.org.resumeThreadGoal({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, startedBy, now: Date.now() }))
        .toMatchObject({ goal, error: "Viewers can't change goals." });
    }
    expect(await startReceiptCount(s, "attempt")).toBe(0);
    expect(await s.goal()).toEqual(goal);
    expect(s.runtime.aborts).toBe(0);
    expect(s.submissions).toEqual([]);
  });

  it.each(["pause", "end", "resume"])("rechecks the clicker's role if demoted during %s", async action => {
    const s = await setup("v2", "team");
    const { userId } = await createUser(testEnv, `member-${crypto.randomUUID()}@example.com`, "password", "Member");
    await s.org.addMember(userId, "member", s.context.userId);
    const { goal } = await s.start();
    overrideOrg(s, { validateChatWebSocketAccess: async (...args) => {
      const before = await s.org.validateChatWebSocketAccess(...args);
      await s.org.updateMemberRole(userId, "viewer", s.context.userId);
      return before;
    } });
    const response = await controlGoal(await routeRequest(s, { action, goalId: goal.id, epoch: goal.epoch, clientMessageId: "click" }, userId));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Viewers can't change goals." });
    expect(await s.goal()).toEqual(goal);
    expect(s.submissions).toEqual([]);
    expect(s.runtime.aborts).toBe(0);
  });

  it.each(["before claim", "after claim"])("refuses an owner demoted to viewer %s", async timing => {
    const s = await setup("v2", "team");
    const owner = "goal-owner";
    await s.org.addMember(owner, "member", s.context.userId);
    const { goal } = await s.start(5, "first", owner);
    const demote = () => s.org.updateMemberRole(owner, "viewer", s.context.userId);
    if (timing === "before claim") await demote();
    else overrideOrg(s, { validateChatWebSocketAccess: async (...args) => {
      await demote();
      return s.org.validateChatWebSocketAccess(...args);
    } });
    await s.deliver(s.event());
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused", iterations: 0,
      detail: "The person who set this goal no longer has access to this chat." });
    expect(s.events().map(p => [p.blobs[0], p.blobs[4]])).toEqual([["goal_refused", "access"]]);
    expect(await s.org.claimThreadGoalContinuation({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch,
      userSeq: 0, runId, now: Date.now() })).toMatchObject({ action: "replay",
        row: { decision: timing === "before claim" ? "access" : "continue", turn_status: "refused" } });
    expect(s.submissions).toEqual([]);
  });

  it.each(["abandoned", "cancelled turn", "archived"])("releases a cap slot (%s)", async reason => {
    const s = await setup();
    const now = Date.now();
    const owner = s.context.userId;
    const workspace = "other-workspace";
    await s.org.addWorkspace(workspace, "Other workspace", now, owner);
    const { id } = await s.org.createThread(workspace, "Other thread", owner);
    await s.org.pinThreadRuntime(id);
    const start = { threadId: id, startedBy: owner, objective, startMessageId: "start", maxIterations: 3, now };
    const { goal } = await s.org.startThreadGoal(start);
    await anotherGoal(s, owner);
    const next = { ...start, threadId: s.threadId };
    expect(await s.org.startThreadGoal(next)).toMatchObject({ code: "goal_limit" });
    const later = now + 10 * 60_000 + 1;
    if (reason === "cancelled turn") {
      await s.org.confirmThreadGoalCancellation({ threadId: id, goalId: goal!.id, epoch: goal!.epoch, runId,
        kind: "start", clientMessageId: start.startMessageId, now });
    }
    if (reason === "archived") {
      // A resume alone keeps a slot even after the unconfirmed-start window.
      await s.org.recordThreadGoalTurn({ threadId: id, goalId: goal!.id, epoch: goal!.epoch, runId, kind: "resume", now });
      expect(await s.org.startThreadGoal({ ...next, now: later })).toMatchObject({ code: "goal_limit" });
      await s.org.archiveWorkspace(workspace);
    }
    expect(await s.org.startThreadGoal({ ...next, now: later })).toMatchObject({ created: true });
  });

  it("renews an expired unconfirmed start only while its cap slot is free", async () => {
    const s = await setup();
    const now = Date.now();
    const start = { threadId: s.threadId, startedBy: s.context.userId, objective, startMessageId: "retry",
      maxIterations: 3, now: now - 11 * 60_000 };
    const { goal } = await s.org.startThreadGoal(start);
    await anotherGoal(s, start.startedBy);
    const other = await anotherGoal(s, start.startedBy);
    expect(await s.org.startThreadGoal({ ...start, now })).toMatchObject({ code: "goal_limit" });
    expect(await s.goal()).toEqual(goal);
    const finished = (await s.org.getThreadGoal(other.threadId))!;
    await s.org.endThreadGoal({ threadId: other.threadId, goalId: finished.id, epoch: finished.epoch });
    expect(await s.org.startThreadGoal({ ...start, now })).toMatchObject({ created: false, goal: { id: goal!.id } });
    expect(await s.org.startThreadGoal({ ...other, startMessageId: "next", now })).toMatchObject({ code: "goal_limit" });
    expect(await s.goal()).toMatchObject({ createdAt: now, updatedAt: now });
  });

  it.each(["user", "org"])("enforces the %s cap on start, resume and continuation claims", async cap => {
    const s = await setup("v2", "team");
    const { goal } = await s.start();
    const blocked = (await s.org.blockThreadGoal({ threadId: s.threadId, runId, reason: "Need input", now: Date.now() }))!.goal;
    const owner = cap === "user" ? s.context.userId : "other-member";
    if (cap === "org") await s.org.addMember(owner, "member", s.context.userId);
    // A team that loses paid billing falls back to the effective payg concurrency limits.
    await s.org.updateBillingState({ billing_status: "canceled" });
    const running = await anotherGoal(s, owner);
    await anotherGoal(s, owner);
    const error = `${cap === "user" ? "You already have" : "This organization already has"} 2 goals running. Pause or finish one, then try again.`;
    const turn = { status: "error", code: "goal_limit", error };
    const start = await sendMessage(await routeRequest(s, { text: "/goal Another", clientMessageId: "new" }));
    expect(await start.json()).toEqual(turn);
    const resume = await controlGoal(await routeRequest(s, { action: "resume", goalId: goal.id, epoch: blocked.epoch, clientMessageId: "resume" }));
    expect(await resume.json()).toEqual({ goal: blocked, turn });
    expect(await s.goal()).toEqual(blocked);
    expect(await startReceiptCount(s, "new")).toBe(0);

    // Replacing an active goal occupies its existing slot even when the org is full.
    expect(await s.org.startThreadGoal({ ...running, startMessageId: "replacement" })).toMatchObject({ created: true });
    // An already-active goal also checks capacity before its next continuation.
    const key = { threadId: s.threadId, goalId: goal.id, epoch: blocked.epoch, runId, now: Date.now() };
    await s.org.setThreadGoalStatus({ ...key, from: ["blocked"], status: "active", reason: null });
    const event = s.event();
    await s.deliver(event);
    await s.deliver(event);
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused", iterations: 0,
      detail: "Too many goals were running at once. Resume this one when another finishes." });
    expect(await s.org.claimThreadGoalContinuation({ ...key, userSeq: 0 })).toMatchObject({
      action: "replay", row: { decision: "goal_limit", turn_status: "refused", iteration: null },
    });
    expect(s.events().filter(p => p.blobs[0] === "goal_refused").map(p => p.blobs[4])).toEqual(["goal_limit"]);
    expect(s.submissions).toEqual([]);

    await runInDurableObject(s.org, (_instance, ctx) => {
      ctx.storage.sql.exec("UPDATE thread_goals SET updated_at = ? WHERE thread_id = ?", Date.now() - 86_400_001, running.threadId);
    });
    expect(await s.org.startThreadGoal({ ...running, threadId: s.threadId, startedBy: s.context.userId, startMessageId: "new", now: Date.now() }))
      .toMatchObject({ created: true });
  });

  it("sends a blocked owner's reply as an ordinary turn when all goal slots are occupied", async () => {
    const s = await setup();
    await s.start();
    await s.org.blockThreadGoal({ threadId: s.threadId, runId, reason: "Need input", now: Date.now() });
    await anotherGoal(s, s.context.userId);
    await anotherGoal(s, s.context.userId);
    const text = "Here is the answer";
    const turn = await goalAwareUserTurn(s.runEnv, { ...s.input, source: "web", text, clientMessageId: "owner_reply" });
    expect(turn.status).toBe("accepted");
    expect(s.submissions.map(submission => submission.prompt)).toEqual([text]);
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "refused",
      detail: "Too many goals were running at once. Resume this one when another finishes." });
    expect(s.events().map(p => [p.blobs[0], p.blobs[4]])).toEqual([["goal_refused", "goal_limit"]]);
    expect(await s.org.getThreadGoal(s.threadId, "run_owner_reply")).toBeNull();
    await s.flush();
  });

  it("sends a demoted owner's reply as an ordinary turn and leaves the goal blocked", async () => {
    const s = await setup("v2", "team");
    const { userId } = await createUser(testEnv, `member-${crypto.randomUUID()}@example.com`, "password", "Member");
    await s.org.addMember(userId, "member", s.context.userId);
    await s.start(3, "first", userId);
    const blocked = await s.org.blockThreadGoal({ threadId: s.threadId, runId, reason: "Need details", now: Date.now() });
    await s.org.updateMemberRole(userId, "viewer", s.context.userId);
    vi.spyOn(routeLifetime, "waitUntil").mockImplementation(s.input.waitUntil);
    const response = await sendMessage(await routeRequest(s, { text: "The details", clientMessageId: "reply" }, userId));
    expect(await response.json()).toMatchObject({ status: "accepted" });
    expect(s.submissions.map(turn => turn.prompt)).toEqual(["The details"]);
    expect(await s.goal()).toEqual(blocked!.goal);
    expect(await s.org.getThreadGoal(s.threadId, "run_reply")).toBeNull();
    await s.flush();
  });

  it.each(["gOaL_mine", "GoAl-resume-mine"])("rejects messages with server-reserved request ID %s", async clientMessageId => {
    const s = await setup();
    const response = await sendMessage(await routeRequest(s, { text: "hello", clientMessageId }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ status: "error", error: expect.any(String) });
    expect(s.submissions).toEqual([]);
  });

  it("reserves the last running slot when two stale goals claim concurrently", async () => {
    const s = await setup();
    const first = (await s.start()).goal;
    const { threadId } = await anotherGoal(s, s.context.userId);
    const second = (await s.org.getThreadGoal(threadId))!;
    await runInDurableObject(s.org, (_instance, ctx) => {
      ctx.storage.sql.exec("UPDATE thread_goals SET updated_at = ?", Date.now() - 86_400_001);
    });
    await anotherGoal(s, s.context.userId);
    const claims = await Promise.all([first, second].map(goal => s.org.claimThreadGoalContinuation({
      threadId: goal.threadId, goalId: goal.id, epoch: goal.epoch, runId, userSeq: 0, now: Date.now(),
    })));
    expect(claims.map(claim => claim.action).sort()).toEqual(["continue", "refused"]);
    expect(claims.find(claim => claim.action === "refused")).toMatchObject({ code: "goal_limit", goal: { iterations: 0 } });
  });

  it("removes a refused start receipt, accepts a retry, and prevents nested replacements", async () => {
    const s = await setup();
    const input = { ...s.input, objective, text: "/goal " + objective };
    await s.ban();
    expect(await startThreadGoal(s.runEnv, input)).toMatchObject({ status: "error" });
    expect(await startReceiptCount(s, input.clientMessageId)).toBe(0);
    await testEnv.APP_KV.delete(getOrgBanIdKey(s.context.orgId));
    const accepted = await startThreadGoal(s.runEnv, input);
    expect(accepted.status).toBe("accepted");
    expect(await startThreadGoal(s.runEnv, input)).toMatchObject({ status: "accepted", runId: "run_start_1" });
    s.runtime.responseStatus = 503;
    await expect(startThreadGoal(s.runEnv, { ...input, clientMessageId: "second" })).rejects.toThrow();
    const current = await s.goal();
    expect(await startThreadGoal(s.runEnv, { ...input, clientMessageId: "third" }))
      .toEqual({ status: "error", error: "The previous goal is still starting. Try again in a moment." });
    expect(await startReceiptCount(s, "third")).toBe(0);
    expect(await s.goal()).toEqual(current);
    expect(s.submissions.map(s => s.idempotencyKey)).toEqual(["start_1", "second"]);
    await s.flush();
  });

  it("protects an unconfirmed first start until timeout and deduplicates its retry after replacement", async () => {
    const s = await setup();
    const input = { ...s.input, objective, text: "/goal " + objective };
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(startThreadGoal(s.runEnv, input)).rejects.toThrow("response lost");
    s.runtime.onSubmit = undefined;
    const current = (await s.goal())!;
    const expiresAt = current.createdAt + GOAL_REPLACEMENT_TIMEOUT_MS;
    const now = vi.spyOn(Date, "now").mockReturnValue(expiresAt - 1);
    expect(await startThreadGoal(s.runEnv, { ...input, clientMessageId: "newer" }))
      .toEqual({ status: "error", error: "The previous goal is still starting. Try again in a moment." });
    expect(await s.goal()).toEqual(current);
    expect(await startReceiptCount(s, "newer")).toBe(0);
    now.mockReturnValue(expiresAt);
    const { goal } = await s.start(3, "newer");
    expect(await startThreadGoal(s.runEnv, input)).toMatchObject({ status: "error", error: expect.stringContaining("cancelled or replaced") });
    expect(await s.goal()).toEqual(goal);
    expect(s.submissions).toHaveLength(1);
  });

  it("records a late accepted start when a concurrent refusal already rolled back its receipt", async () => {
    const s = await setup();
    const input = { threadId: s.threadId, startedBy: s.context.userId, startMessageId: "race", objective, maxIterations: 1, now: Date.now() };
    const { goal } = await s.org.startThreadGoal(input);
    const key = { threadId: s.threadId, goalId: goal!.id, epoch: goal!.epoch, startMessageId: "race", now: Date.now() };
    await s.org.finishThreadGoalStart({ ...key, runId: null, dropReceiptOnRollback: true });
    expect(await startReceiptCount(s, "race")).toBe(0);
    await s.org.finishThreadGoalStart({ ...key, runId });
    expect(await s.org.wasThreadGoalRunCancelled(s.threadId, runId)).toBe(true);
    expect(await s.org.startThreadGoal(input)).toMatchObject({ goal: null, created: false });
  });
});

describe("goal admission and lifecycle isolation", () => {
  it("X1: Resume cancels a continuation that slipped in before its epoch bump and refunds its camelCode message", async () => {
    const { s, before, continuationRun, continuationKey, resumeId, resumed } = await resumeWithSlippedContinuation();
    expect(await s.org.wasThreadGoalRunCancelled(s.threadId, continuationRun)).toBe(true);
    expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(before);
    expect(await s.org.getThreadGoal(s.threadId, s.acceptedRuns.get(resumeId)!)).toMatchObject({ epoch: resumed!.epoch });
    expect(s.events().filter(p => p.blobs[0] === "goal_continuation_superseded").map(p => [p.blobs[4], p.blobs[12]]))
      .toEqual([["resume", continuationRun]]);

    const events = s.events();
    s.state.lastRun = { id: continuationRun, status: "cancelled", inputs: [], idempotencyKey: continuationKey };
    await s.deliver(s.event("cancelled", { runId: continuationRun }));
    expect(await s.goal()).toEqual(resumed);
    expect(s.events()).toEqual(events);
    expect(s.submissions).toHaveLength(2);
    expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(before);
  });

  it("X1: a slipped continuation that already finished is left alone", async () => {
    const { s, before, continuationRun } = await resumeWithSlippedContinuation({ status: 409, code: "run_changed" });
    expect(await s.org.wasThreadGoalRunCancelled(s.threadId, continuationRun)).toBe(false);
    expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(before + 1);
    expect(s.events().map(p => p.blobs[0])).toEqual(["goal_continued", "goal_resumed"]);
  });

  it("X1: a cancel failure records only identifiers and preserves the accepted resume", async () => {
    const { s, before, continuationRun } = await resumeWithSlippedContinuation({ status: 503, code: "unavailable" });
    expect(await s.org.wasThreadGoalRunCancelled(s.threadId, continuationRun)).toBe(false);
    expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(before + 1);
    expect(s.events().filter(p => p.blobs[0] === "goal_resume_cleanup_failed").map(p => p.blobs[12])).toEqual([continuationRun]);
    expect(JSON.stringify(s.events())).not.toContain("private runtime detail");
  });

  it("X1: a continuation settling its allowance after resume cleanup releases its reservation", async () => {
    const s = await setup();
    await s.start();
    const settling = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    overrideOrg(s, { settleCamelCodeDailyMessage: async input => {
      // Hold only the continuation settlement. Resume also has a reserved ID.
      if (input.goalRunId && !input.clientMessageId.startsWith("goal_resume_")) {
        settling.resolve();
        await release.promise;
      }
      return s.org.settleCamelCodeDailyMessage(input);
    } });
    const continuation = s.deliver(s.event());
    await settling.promise;
    try {
      const resume = await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "resume_click" });
      expect(resume.turn.status).toBe("accepted");
      expect(await s.org.wasThreadGoalRunCancelled(s.threadId, s.acceptedRuns.get(s.submissions[0].idempotencyKey)!)).toBe(true);
    } finally {
      release.resolve();
      await continuation;
    }
    await s.flush();
    expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(1);
  });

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

  it.each(["webhook redelivery", "a duplicate start"])("R3: %s recovers a finished continuation after its agent read fails", async recovery => {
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
    else {
      const retry = await startThreadGoal(s.runEnv, { ...s.input, objective, text: "/goal " + objective });
      expect(retry).toMatchObject({ status: "accepted", runId });
    }
    expect(await s.org.getThreadGoalPendingEnds(goalKey)).toEqual([]);
    await s.deliver(event);
    expect(s.submissions.map(s => s.idempotencyKey)).toEqual([key, key, expect.stringMatching(/^goal_/)]);
    expect(s.acceptedRuns.size).toBe(2);
    expect(await s.goal()).toMatchObject({ status: "active", iterations: 2 });
  });

  it.each(["event", "start retry"])("S6: an expired replacement restores its predecessor paused on the next %s", async trigger => {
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
    const replacement = await s.goal();
    expect(await (await readGoal(await routeRequest(s))).json()).toMatchObject({ goal: replacement, possiblyStalled: false });
    s.runtime.responseStatus = 202;
    const retired = { status: "error", error: expect.stringContaining("cancelled or replaced") };
    if (trigger === "event") await s.deliver(event);
    else expect(await replace()).toMatchObject(retired);
    expect(await s.goal()).toMatchObject({ id: goal.id, epoch: goal.epoch + 1, status: "paused", reason: "user", iterations: 0 });
    expect((await s.org.getThreadRuntime(s.threadId))?.goalId).toBe(goal.id);
    await expect(s.tool.callTool("complete_goal", { summary: "Finished A" })).rejects.toThrow("This goal changed");
    expect(await replace()).toMatchObject(retired);
    expect(s.submissions.map(s => s.idempotencyKey)).toEqual(["replace"]);
  });

  it("S4: GET reports possiblyStalled without side effects", async () => {
    const s = await setup();
    await s.start();
    const snapshot = () => runInDurableObject(s.org, (_instance, ctx) =>
      ["thread_goals", "thread_goal_turns", "thread_goal_runs", "thread_goal_starts"].map(table =>
        ctx.storage.sql.exec(`SELECT * FROM ${table} ORDER BY rowid`).toArray()));
    const check = async (possiblyStalled: boolean) => {
      const goal = await s.goal();
      const before = await snapshot();
      expect(await (await readGoal(await routeRequest(s))).json()).toEqual({ goal, possiblyStalled });
      expect(await snapshot()).toEqual(before);
    };
    await check(false);
    await ageGoalActivity(s);
    await check(true);
    await check(true);
    s.state.activeRunId = runId;
    await check(false);
    s.state.activeRunId = null;
    for (const status of ["queued", "running", "input_required"]) {
      s.state.lastRun.status = status;
      await check(false);
    }
    s.state.lastRun.status = "completed";
    s.state.lastRun.startedAt = Date.now();
    await check(false);
    s.state.lastRun.startedAt -= GOAL_STALL_MS + 1;
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await check(false);
    await check(true);
    const goal = (await s.goal())!;
    await s.org.recordThreadGoalTurn({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, runId: "recent", kind: "reminder", now: Date.now() });
    await check(false);
    await ageGoalActivity(s);
    await s.org.claimThreadGoalContinuation({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, userSeq: 0, runId, now: Date.now() });
    await check(false);
    expect(s.submissions).toEqual([]);
  });

  it("S4: Resume on a stalled active goal submits a resume turn; on a running agent it is refused busy", async () => {
    const s = await setup();
    await s.start();
    await ageGoalActivity(s);
    const goal = (await s.goal())!;
    const resume = async () => (await controlGoal(await routeRequest(s, { action: "resume", goalId: goal.id, epoch: goal.epoch, clientMessageId: "resume" }))).json();
    for (const status of ["queued", "running"]) {
      s.state.lastRun.status = status;
      expect(await resume()).toMatchObject({ goal, turn: { status: "busy", error: "camelAI is still working on this goal." } });
      expect(await s.goal()).toEqual(goal);
    }
    s.state.lastRun.status = "cancelled";
    s.runs.set("older", { ...s.state.lastRun, id: "older", status: "queued" });
    expect(await resume()).toMatchObject({ goal, turn: { status: "busy" } });
    s.runs.clear();
    expect(await resume()).toMatchObject({ goal: { status: "active", epoch: goal.epoch + 1 }, turn: { status: "accepted" } });
    expect(s.submissions).toHaveLength(1);
    expect(parseGoalAutoMessage(s.submissions[0].prompt)).toEqual({ kind: "resume" });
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
      expect(await read.json()).toMatchObject({ goal: { status: "active", epoch: goal.epoch }, possiblyStalled: false });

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

  it("N4: a finished resume replay starts one continuation", async () => {
    const s = await setup();
    await s.start();
    await pauseThreadGoal(s.runEnv, s.context, "user");
    s.runtime.onSubmit = async () => { throw new Error("response lost"); };
    await expect(resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "first_resume" })).rejects.toThrow("response lost");
    s.runtime.onSubmit = undefined;
    // A finished replay is identified by the first server-derived resume key.
    const resumeId = `goal_resume_${(await s.goal())!.id}_3`;
    const resumed = s.acceptedRuns.get(resumeId)!;
    s.state.lastRun.id = resumed;
    const end = s.event("completed", { runId: resumed });
    await s.deliver(end);
    expect(s.submissions).toHaveLength(1);
    const retry = await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "second_resume" });
    expect(retry.turn).toMatchObject({ status: "accepted", runId: resumed, runStatus: "completed" });
    expect(retry.goal).toMatchObject({ status: "active", iterations: 1 });
    await s.deliver(end);
    expect(s.submissions.map(body => body.idempotencyKey ?? body.requestId)).toEqual([resumeId, resumeId, expect.stringMatching(/^goal_/)]);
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

  it.each(["start", "continue", "resume"])("charges a superseded %s when cancellation returns run_changed", async kind => {
    const s = await setup();
    if (kind !== "start") await s.start();
    s.runtime.cancelError = { status: 409, code: "run_changed" };
    s.runtime.onSubmit = async () => { await pauseThreadGoal(s.runEnv, s.context, "user"); };
    if (kind === "start") await startThreadGoal(s.runEnv, { ...s.input, objective, text: "/goal " + objective });
    else if (kind === "resume") await resumeThreadGoal(s.runEnv, s.input);
    else await s.deliver(s.event());
    await s.flush();
    expect(s.runtime.cancelled).toHaveLength(1);
    expect(await s.org.getCamelCodeDailyAllowance()).toMatchObject({ count: 1 });
    expect(await s.goal()).toMatchObject({ iterations: 0, reason: "user" });
  });

  it("settles an accepted start as charged when bookkeeping fails before any cancel", async () => {
    const s = await setup();
    overrideOrg(s, { finishThreadGoalStart: async () => { throw new Error("receipt unavailable"); } });
    await expect(startThreadGoal(s.runEnv, { ...s.input, objective, text: "/goal " + objective })).rejects.toThrow("receipt unavailable");
    await s.flush();
    expect(s.runtime.cancelled).toEqual([]);
    const receipt = await runInDurableObject(s.org, (_instance, ctx) => ctx.storage.sql.exec(
      "SELECT accepted FROM camel_code_message_receipts WHERE thread_id = ? AND client_message_id = ?",
      s.threadId, s.input.clientMessageId).one());
    expect(receipt).toEqual({ accepted: 1 });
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

  it.each(["v2", "hosted credits"] as const)("F4: %s spend exhaustion pauses without a fallback run", async source => {
    const s = await setup();
    await s.start();
    let detail = "The run reached its spend limit";
    if (source === "hosted credits") {
      detail = "Your organization is out of hosted credits for this model. Add credits, then resume.";
      await s.org.updateBillingState({ billing_credit_grant_total_cents: 0, billing_credit_purchase_total_cents: 0 });
      await s.org.updateThreadModel(s.threadId, "sonnet");
      await s.deliver(s.event());
    } else {
      s.state.lastRun.status = "failed";
      await s.deliver(s.event("failed", { error: { code: "run_spend_limit_exceeded", message: detail } }));
    }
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
    // A definite refusal rolls back the receipt, so retry reaches the runtime again.
    await expect(startThreadGoal(s.runEnv, input)).rejects.toThrow(RUNTIME_FUNDING_USER_MESSAGE);
    expect(s.submissions).toHaveLength(3);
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
    // The pending key belongs to the resume epoch, independent of the click ID.
    const resumeId = `goal_resume_${(await s.goal())!.id}_3`;
    expect(await pendingResumeKey(s)).toBe(resumeId);
    s.runtime.responseStatus = 402;
    expect(await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "retry" })).toMatchObject({
      goal: { status: "paused", reason: "refused", detail: RUNTIME_FUNDING_USER_MESSAGE, epoch: 6 },
      turn: { status: "error", error: RUNTIME_FUNDING_USER_MESSAGE },
    });
    expect(s.submissions.map(body => body.idempotencyKey)).toEqual([resumeId, resumeId]);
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

  it("S6: Stop fails loudly when the goal can't be paused", async () => {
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
    // A failed goal read now asks the runtime to redeliver the webhook.
    await expect(s.deliver(completed)).rejects.toBeInstanceOf(GoalRetryableError);
    expect((await s.org.getThread(s.threadId))?.last_assistant_completed_at).toBe(completed.createdAt);
    const response = await stopThread(await routeRequest(s, {}));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "camelAI stopped, but the goal couldn't be paused. Pause it from the goal bar." });
    expect(reads).toEqual([0, 1, 1]);
    expect(s.events().map(p => p.blobs[0])).toEqual(["goal_run_event_failed", "goal_stop_pause_failed"]);
    expect(JSON.stringify(s.events())).not.toContain("private storage error");
  });
});

describe("goal mode scope", () => {
  it("S2: the kill switch hides and refuses /goal and stops continuations", async () => {
    const s = await setup();
    const { goal } = await s.start();
    s.runEnv.GOAL_MODE_ENABLED = "0";
    const calls = countOrgCalls(s);
    const error = "Goals are turned off right now.";
    expect(await (await sendMessage(await routeRequest(s, { text: "/goal B", clientMessageId: "replace" }))).json()).toEqual({ status: "error", error });
    expect(await (await controlGoal(await routeRequest(s, { action: "resume", goalId: goal.id, epoch: 1, clientMessageId: "resume" }))).json())
      .toMatchObject({ turn: { status: "error", error } });
    for (const name of ["block_goal", "complete_goal"]) await expect(s.tool.callTool(name, { reason: "help", summary: "done" })).rejects.toThrow(error);
    await s.deliver(s.event());
    const row = (await s.org.getThreadRuntime(s.threadId))!;
    expect((await loadRuntimeThreadSeed(s.runEnv, { ...s.context, row })).seed.goal).toBeNull();
    expect(await (await readGoal(await routeRequest(s))).json()).toEqual({ goal: null, possiblyStalled: false });
    expect(calls.filter(name => name.includes("Goal"))).toEqual([]);
    expect(s.submissions).toEqual([]);
  });

  // Pre-goal OrgDO budgets at de23a98d, including the send's deferred metadata and allowance writes.
  // Web sends also read workspace guidance and check for another sender's goal before submitting.
  it.each([["web send", 14], ["run.started", 2], ["run.completed", 3], ["Stop", 1], ["page seed", 2]] as const)(
    "S3: %s on an ordinary thread stays within its OrgDO budget", async (path, total) => {
      const s = await setup();
      const calls = countOrgCalls(s);
      if (path === "web send") {
        vi.spyOn(routeLifetime, "waitUntil").mockImplementation(s.input.waitUntil);
        expect(await (await sendMessage(await routeRequest(s, { text: "Hello", clientMessageId: "plain" }))).json()).toMatchObject({ status: "accepted" });
        await s.flush();
      } else if (path === "Stop") {
        expect(await (await stopThread(await routeRequest(s, {}))).json()).toEqual({ stopped: true });
      } else if (path === "page seed") {
        const { seed } = await loadRuntimeThreadSeed(s.runEnv, { ...s.context, row: s.input.row });
        expect(seed).toMatchObject({ goal: null, page: { entries: [], next: null } });
      } else await s.deliver(s.event(path.slice(4)));
      expect(calls.filter(name => name.includes("Goal"))).toEqual(path === "web send" ? ["getThreadGoalToPause"] : []);
      expect(calls, calls.join(", ")).toHaveLength(total);
    });

  it.each(["Pause before POST", "Cancel before POST", "Pause during POST", "Cancel during POST"])(
    "S5: Pause or Cancel during the first send's preparation wins (%s)", async race => {
      const s = await setup();
      const stop = async () => {
        const goal = (await s.goal())!;
        if (race.startsWith("Pause")) await pauseThreadGoal(s.runEnv, s.context, "user", goal);
        else await s.org.endThreadGoal({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch });
      };
      if (race.endsWith("before POST")) overrideOrg(s, { reserveCamelCodeDailyMessage: async input => {
        await stop();
        return s.org.reserveCamelCodeDailyMessage(input);
      } });
      else s.runtime.onSubmit = stop;
      const result = await startThreadGoal(s.runEnv, { ...s.input, objective, text: "/goal " + objective });
      expect(result).toEqual({ status: "error", error: "The goal was stopped before it started." });
      await s.flush();
      expect(s.submissions).toHaveLength(race.endsWith("before POST") ? 0 : 1);
      expect(s.runtime.cancelled).toEqual(race.endsWith("before POST") ? [] : [`/v2/agents/${agentId}/runs/run_start_1/cancel`]);
      expect(await startReceiptCount(s, s.input.clientMessageId)).toBe(1);
      expect((await s.org.getCamelCodeDailyAllowance()).count).toBe(0);
      if (race.startsWith("Pause")) expect(await s.goal()).toMatchObject({ status: "paused" });
      else expect(await s.goal()).toBeNull();
    });

  it.each(["agent", "input"] as const)("S6: Cancel aborts a blocked goal's run (%s)", async reason => {
    const s = await setup();
    const { goal } = await s.start();
    await s.org.setThreadGoalStatus({ threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, from: ["active"], status: "blocked", reason, now: Date.now() });
    expect(await (await controlGoal(await routeRequest(s, { action: "end", goalId: goal.id, epoch: goal.epoch }))).json()).toEqual({ goal: null });
    expect(s.runtime.aborts).toBe(1);
    expect((await s.org.getThreadRuntime(s.threadId))?.goalId).toBeNull();
  });

  it("S6: a stopped replacement never restores an active goal", async () => {
    const s = await setup();
    const { goal } = await s.start();
    overrideOrg(s, { finishThreadGoalStart: async input => {
      await stopThread(await routeRequest(s, {}));
      return s.org.finishThreadGoalStart(input);
    } });
    s.runtime.responseStatus = 402;
    await expect(startThreadGoal(s.runEnv, { ...s.input, clientMessageId: "B", objective, text: "/goal B" })).rejects.toThrow();
    expect(await s.goal()).toMatchObject({ id: goal.id, epoch: goal.epoch + 1, status: "paused", reason: "stopped" });
    expect((await s.org.getThreadRuntime(s.threadId))?.goalId).toBe(goal.id);
  });

  it("S4: accepted Resume confirms an unconfirmed replacement", async () => {
    const s = await setup();
    await s.start();
    s.runtime.responseStatus = 503;
    const replacement = { ...s.input, clientMessageId: "B", objective: "B", text: "/goal B" };
    await expect(startThreadGoal(s.runEnv, replacement)).rejects.toThrow();
    const goal = (await s.goal())!;
    s.runtime.responseStatus = 202;
    expect(await resumeThreadGoal(s.runEnv, { ...s.input, clientMessageId: "resume" }, goal)).toMatchObject({
      applied: true, goal: { id: goal.id, epoch: goal.epoch + 1 }, turn: { status: "accepted" },
    });
    await s.flush();
    expect(await runInDurableObject(s.org, (_instance, ctx) => ctx.storage.sql.exec(
      "SELECT replaced_goal_json, replacement_started_at FROM thread_goals").one())).toEqual({
        replaced_goal_json: null, replacement_started_at: null,
      });
    expect((await startThreadGoal(s.runEnv, replacement)).status).toBe("error");
    expect(s.submissions).toHaveLength(2);
  });

  it("S6: Stop retries a lost pause response and still aborts again", async () => {
    const s = await setup();
    await s.start();
    let reads = 0;
    overrideOrg(s, {
      getThreadGoal: (...args) => { reads++; return s.org.getThreadGoal(...args); },
      setThreadGoalStatus: async input => {
        await s.org.setThreadGoalStatus(input);
        throw new Error("lost response");
      },
    });
    expect(await (await stopThread(await routeRequest(s, {}))).json()).toEqual({ stopped: true });
    expect(reads).toBe(2);
    expect(s.runtime.aborts).toBe(2);
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "stopped" });
  });

  it("S3: a completed goal keeps its runtime marker until dismissed", async () => {
    const s = await setup();
    const { goal } = await s.start();
    await s.tool.callTool("complete_goal", { summary: "Done" });
    expect((await s.org.getThreadRuntime(s.threadId))?.goalId).toBe(goal.id);
    await controlGoal(await routeRequest(s, { action: "end", goalId: goal.id, epoch: goal.epoch }));
    expect((await s.org.getThreadRuntime(s.threadId))?.goalId).toBeNull();
  });

  it("S7: two concurrent claims at 19 of 20 admit one continuation", async () => {
    const s = await setup();
    const { goal } = await s.start(20);
    await runInDurableObject(s.org, (_instance, ctx) => ctx.storage.sql.exec("UPDATE thread_goals SET iterations = 19").toArray());
    const key = { threadId: s.threadId, goalId: goal.id, epoch: goal.epoch, userSeq: 0, now: Date.now() };
    await s.org.recordThreadGoalTurn({ ...key, runId: "second", kind: "reminder" });
    const claims = await Promise.all([runId, "second"].map(id => s.org.claimThreadGoalContinuation({ ...key, runId: id })));
    expect(claims.map(claim => claim.action).sort()).toEqual(["capped", "continue"]);
    expect((await claimRows(s)).filter(row => row.turn_status === "pending")).toMatchObject([{ iteration: 20 }]);
    expect(await s.goal()).toMatchObject({ status: "paused", reason: "cap" });
  });
});
