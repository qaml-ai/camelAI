/**
 * Goal mode (`/goal <objective>`): the thread keeps working across turns until
 * the agent calls `complete_goal` (done, verified, with a summary) or
 * `block_goal` (it needs the user), or a stop condition pauses it.
 *
 * This module is the only place the loop is decided. The routes, the run
 * webhooks (v1 and v2) and the two tools call in here; OrgDO
 * (`identity/org/thread-goals.ts`) holds the goal and one claim per run end.
 * It is shaped to be replaced by a camelRun-native goal primitive with the
 * same tool names and semantics (qaml-ai/run issue linked from the PR).
 *
 * After a run of the thread completes normally, with the goal `active` and
 * neither tool called, `handleGoalRunEvent` starts a continuation turn through
 * `startRuntimeTurn` as the person who set the goal, so every gate applies
 * and the turn is billed and counted like theirs. It does not continue when:
 * - the run failed or was cancelled, or someone pressed Stop (the goal pauses);
 * - a human input is pending (the goal is blocked until it is answered);
 * - the goal is completed, blocked or paused;
 * - the cap is reached (the goal pauses with reason `cap`);
 * - the turn is refused (credits, spend or daily limits, a ban, lost access:
 *   the goal pauses with reason `refused` and the user-facing message);
 * - another run is queued or running (a user's message wins; its own run end
 *   continues the goal).
 * Run ends are claimed once per (goal, run) in OrgDO and each continuation
 * has a deterministic request id, so redelivered webhooks never double a turn
 * and a continuation whose start failed is retried under the same id.
 *
 * A user message never ends or pauses a goal: it steers it (the goal block is
 * prepended so the agent keeps the goal in view), and a blocked goal is
 * unblocked by the user's reply. Pausing is explicit: Stop, Pause, or End.
 */
import { RUNTIME_TOOL_PREFIX as TOOL_PREFIX } from "../../../../src/lib/agent-runtime-shared";
import { GOAL_DEFAULT_MAX_ITERATIONS, goalMarker, sanitizeGoalText, type GoalMessageKind,
  type ThreadGoal, type ThreadGoalReason } from "../../../../src/lib/thread-goal";
import type { ChatContextState, ChatEnv } from "../chat-thread/types";
import type { OrgChatWebSocketAccessResult, ThreadRuntimeRecord } from "../identity/org-do";
import { recordObservabilityEvent } from "../observability";
import { agentRunning } from "./scheduled-turns";
import { startRuntimeTurn, type RuntimeThreadSender, type RuntimeTurnResult } from "./thread-runtime";
import { v2AgentPath, v2Json, type V2Agent } from "./runtime-v2";

type Scope = Pick<ChatContextState, "threadId" | "workspaceId" | "orgId"> & { userId?: string | null };
type Turn = {
  context: ChatContextState;
  row: ThreadRuntimeRecord;
  sender: RuntimeThreadSender;
  clientMessageId: string;
  waitUntil(promise: Promise<unknown>): void;
};
export type GoalRunEvent = Scope & {
  agentId: string;
  runId: string;
  createdAt?: number;
  runtimeVersion: "v1" | "v2";
  outcome: "started" | "resumed" | "completed" | "failed" | "cancelled" | "input_required";
  code?: string;
};

export function goalPromptBlock(goal: ThreadGoal, kind: GoalMessageKind): string {
  const objective = sanitizeGoalText(goal.objective);
  const ending = {
    start: "The user's /goal message follows. Start now.",
    reminder: `The user's message follows. Handle it, then keep working toward the goal. If they ask you to stop or to drop the goal, call ${TOOL_PREFIX}block_goal and say so.`,
    resume: `The user resumed this goal. Pick up where you left off: check your todo list, do the next step, and verify it. When the goal is done and verified, call ${TOOL_PREFIX}complete_goal. If you need the user, call ${TOOL_PREFIX}block_goal.`,
    continue: `Continue working toward the goal. Pick up where you left off: check your todo list, do the next step, and verify it. When the goal is done and verified, call ${TOOL_PREFIX}complete_goal. If you need the user, call ${TOOL_PREFIX}block_goal.`,
  };
  return `${goalMarker(kind)}
## Goal mode
The user set a goal with /goal. Keep working on it across turns until it is done:

<goal>
${objective}
</goal>

- When you end a turn without calling ${TOOL_PREFIX}complete_goal or ${TOOL_PREFIX}block_goal, camelAI sends you a continuation message and you keep going. Automatic continuations used: ${goal.iterations} of ${goal.maxIterations}.
- Call ${TOOL_PREFIX}complete_goal({ summary }) only when the goal is done and you have verified it. First re-read the goal above, then check the work: run the tests or the build, open or call what you deployed, and make sure your todo list has nothing left open. In the summary, tell the user what you did and how you verified it.
- Call ${TOOL_PREFIX}block_goal({ reason }) when you cannot go further without the user: a decision only they can make, access or a credential you don't have, or a requirement you cannot resolve. Say exactly what you need. Asking with ask_human also pauses the goal until they answer.
- Never end a turn on a plan ("Next, I'll…"). If the next step is clear, do it now.
- Don't call either tool just to end a turn, and don't claim the goal is done when it isn't.

${ending[kind.kind]}`;
}

function message(goal: ThreadGoal, kind: GoalMessageKind, userText?: string) {
  const block = `<camelai system message>${goalPromptBlock(goal, kind)}</camelai system message>`;
  return userText === undefined ? block : `${block}\n\n${userText}`;
}

function orgFor(env: ChatEnv, scope: Scope) {
  return env.ORG.get(env.ORG.idFromName(scope.orgId));
}

function record(env: ChatEnv, scope: Scope, goal: ThreadGoal, event: string, operation: string,
  status: string, requestId?: string) {
  recordObservabilityEvent(env, {
    component: "goal_mode", event, operation, status, requestId, count: goal.iterations,
    orgId: scope.orgId, workspaceId: scope.workspaceId, threadId: scope.threadId, userId: scope.userId,
  });
}

export async function startThreadGoal(env: ChatEnv, input: Turn & { objective: string; text: string }) {
  const { context, sender } = input;
  const org = orgFor(env, context);
  const { goal, created } = await org.startThreadGoal({
    threadId: context.threadId, startedBy: sender.userId, startMessageId: input.clientMessageId,
    objective: input.objective, maxIterations: GOAL_DEFAULT_MAX_ITERATIONS, now: Date.now(),
  });
  const result = await startRuntimeTurn(env, { ...input, text: message(goal, { kind: "start" }, input.text), source: "web" });
  if (result.status !== "accepted") {
    if (created) await org.endThreadGoal({ threadId: context.threadId, goalId: goal.id });
    record(env, context, goal, "goal_refused", "start", result.code ?? result.status);
  } else if (created) {
    record(env, context, goal, "goal_started", "start", "active");
  }
  return result;
}

export async function goalAwareUserTurn(env: ChatEnv, input: Turn & { source: string; text: string }): Promise<RuntimeTurnResult> {
  const { context } = input;
  const org = orgFor(env, context);
  const previous = await org.getThreadGoal(context.threadId);
  if (!previous || previous.status === "completed" || previous.status === "paused") {
    return startRuntimeTurn(env, input);
  }
  if (previous.status === "active") {
    return startRuntimeTurn(env, { ...input, text: message(previous, { kind: "reminder" }, input.text) });
  }
  const resumed = await org.setThreadGoalStatus({
    threadId: context.threadId, goalId: previous.id, from: ["blocked"], status: "active", reason: null, now: Date.now(),
  });
  // A simultaneous reply, pause, or replacement won. Use the new goal's state.
  if (!resumed) return goalAwareUserTurn(env, input);
  const restore = () => org.setThreadGoalStatus({
    threadId: context.threadId, goalId: resumed.id, from: ["active"], fromUpdatedAt: resumed.updatedAt,
    status: "blocked", reason: previous.reason, detail: previous.detail, now: Date.now(),
  });
  let result: RuntimeTurnResult;
  try {
    result = await startRuntimeTurn(env, { ...input, text: message(resumed, { kind: "reminder" }, input.text) });
  } catch (error) {
    await restore();
    throw error;
  }
  if (result.status === "accepted") record(env, context, resumed, "goal_resumed", "resume", "reply");
  else await restore();
  return result;
}

async function eventTransition(env: ChatEnv, event: GoalRunEvent, goal: ThreadGoal, status: "active" | "blocked" | "paused",
  reason: ThreadGoalReason | null) {
  // A delayed v2 input notification can undo a later answer, or a replayed
  // start can reactivate a goal now waiting on input. Check the current run
  // when the event predates the goal state that it would change.
  if (event.runtimeVersion === "v2" && event.createdAt !== undefined && event.createdAt <= goal.updatedAt &&
      (event.outcome === "input_required" || event.outcome === "started" || event.outcome === "resumed")) {
    const { activeRunId, lastRun } = await v2Json<V2Agent>(env, v2AgentPath(event.agentId));
    if (lastRun?.id !== event.runId || (activeRunId && activeRunId !== event.runId)) return;
    const waiting = lastRun.status === "input_required" || lastRun.inputs.some(input => input.status === "pending");
    if (waiting !== (status === "blocked")) return;
  }
  const updated = await orgFor(env, event).setThreadGoalStatus({
    threadId: event.threadId, goalId: goal.id, from: [goal.status], fromReason: goal.reason, fromUpdatedAt: goal.updatedAt,
    status, reason, detail: null, now: Date.now(),
  });
  if (updated) record(env, event, updated, status === "active" ? "goal_resumed" : `goal_${status}`,
    "event", reason ?? "input", event.runId);
}

async function terminalRunState(env: ChatEnv, event: GoalRunEvent) {
  if (event.runtimeVersion === "v1") return await agentRunning(env, event.agentId, "v1") ? "busy" : "idle";
  const { activeRunId, lastRun } = await v2Json<V2Agent>(env, v2AgentPath(event.agentId));
  if (lastRun?.id !== event.runId || (activeRunId && activeRunId !== event.runId)) return "busy";
  if (event.outcome === "completed" && lastRun.inputs.some(input => input.status === "pending")) return "input_required";
  if (activeRunId !== null) return "busy";
  if (event.outcome === "completed") return lastRun.status === "completed" ? "idle" : "busy";
  return lastRun.status === "failed" || lastRun.status === "cancelled" ? "idle" : "busy";
}

export async function handleGoalRunEvent(env: ChatEnv, event: GoalRunEvent, bookkeeping?: Promise<void>) {
  const org = orgFor(env, event);
  const { threadId, workspaceId, runId, outcome } = event;
  const current = await org.getThreadGoal(threadId);
  if (!current || !runId) return;
  // v1 normally acknowledges before completion bookkeeping finishes. Only a
  // goal turn needs its predecessor's running mark cleared before it proceeds.
  if (bookkeeping) await bookkeeping;
  if (outcome === "started" || outcome === "resumed") {
    if (current.status === "blocked" && current.reason === "input") await eventTransition(env, event, current, "active", null);
    return;
  }
  if (current.status !== "active") return;
  if (outcome === "input_required") {
    await eventTransition(env, event, current, "blocked", "input");
    return;
  }
  const state = await terminalRunState(env, event);
  if (state === "busy") return;
  if (state === "input_required") {
    await eventTransition(env, event, current, "blocked", "input");
    return;
  }
  if (outcome !== "completed") {
    const cancelled = outcome === "cancelled" || event.code === "aborted" || event.code === "cancelled";
    await eventTransition(env, event, current, "paused", cancelled ? "run_cancelled" : "run_failed");
    return;
  }

  const claim = await org.claimThreadGoalContinuation({ threadId, goalId: current.id, runId, now: Date.now() });
  if (claim.action === "not_active") return;
  const { goal } = claim;
  if (claim.action === "capped") {
    record(env, event, goal, "goal_capped", "continue", "cap", runId);
    return;
  }
  let continuationKey: string;
  let iteration: number;
  if (claim.action === "replay") {
    const { row } = claim;
    if (goal.status !== "active" || row.decision !== "continue" || row.turn_status !== "pending" ||
        !row.continuation_key || row.iteration === null) return;
    continuationKey = row.continuation_key;
    iteration = row.iteration;
  } else {
    ({ continuationKey, iteration } = claim);
  }
  const sender = { userId: goal.startedBy, userName: null, userEmail: null };
  const context = { orgId: event.orgId, threadId, workspaceId, ...sender };
  const access = await org.validateChatWebSocketAccess(sender.userId, workspaceId, threadId) as OrgChatWebSocketAccessResult;
  let refusal: { status: string; detail: string };
  if (!access.ok) {
    refusal = { status: "access", detail: "The person who set this goal no longer has access to this chat." };
  } else {
    const row = access.runtime;
    if (!row || row.agentId !== event.agentId) return;
    const pending: Promise<unknown>[] = [];
    const result = await startRuntimeTurn(env, {
      context, row, sender, clientMessageId: continuationKey, source: "goal",
      text: message({ ...goal, iterations: iteration }, { kind: "continue", iteration, max: goal.maxIterations }),
      waitUntil: promise => { pending.push(promise); },
    });
    await Promise.all(pending);
    if (result.status === "accepted") {
      if (await org.markThreadGoalContinuation({ goalId: goal.id, runId, turnStatus: "accepted" })) {
        record(env, context, { ...goal, iterations: iteration }, "goal_continued", "continue", "accepted", runId);
      }
      return;
    }
    refusal = { status: result.code ?? result.status, detail: result.error };
  }
  if (await org.markThreadGoalContinuation({
    goalId: goal.id, runId, turnStatus: "refused", refusal: { threadId, detail: refusal.detail, now: Date.now() },
  })) {
    record(env, context, goal, "goal_refused", "continue", refusal.status, runId);
  }
}

export async function pauseThreadGoal(env: ChatEnv, context: Scope, reason: "user" | "stopped",
  current?: ThreadGoal) {
  const org = orgFor(env, context);
  const goal = current ?? await org.getThreadGoal(context.threadId);
  if (!goal) return null;
  const paused = await org.setThreadGoalStatus({ threadId: context.threadId, goalId: goal.id,
    from: ["active", "blocked"], status: "paused", reason, detail: null, now: Date.now() });
  if (paused) record(env, context, paused, "goal_paused", "pause", reason);
  return paused ?? await org.getThreadGoal(context.threadId);
}

export async function resumeThreadGoal(env: ChatEnv, input: Turn, current?: ThreadGoal):
  Promise<{ goal: ThreadGoal | null; turn: RuntimeTurnResult }> {
  const { context } = input;
  const org = orgFor(env, context);
  const goal = current ?? await org.getThreadGoal(context.threadId);
  const resumed = goal && await org.resumeThreadGoal({ threadId: context.threadId, goalId: goal.id, now: Date.now() });
  if (!resumed) return { goal: await org.getThreadGoal(context.threadId),
    turn: { status: "error", error: "Only a paused or blocked goal can be resumed." } };
  const refuse = async (detail: string, status: string) => {
    await org.setThreadGoalStatus({ threadId: context.threadId, goalId: resumed.goal.id, from: ["active"],
      fromUpdatedAt: resumed.goal.updatedAt, status: "paused", reason: "refused", detail, now: Date.now() });
    record(env, context, resumed.goal, "goal_refused", "resume", status);
  };
  let turn: RuntimeTurnResult;
  try {
    turn = await startRuntimeTurn(env, { ...input, source: "goal", text: message(resumed.goal, { kind: "resume" }) });
  } catch (error) {
    // Keep Resume available if the runtime did not confirm the send. A retry
    // uses the same message key and retains any cap extension already granted.
    await refuse("Could not confirm that the goal resumed. Try resuming it again.", "exception");
    throw error;
  }
  if (turn.status === "accepted") {
    record(env, context, resumed.goal, "goal_resumed", "resume", resumed.previous.reason ?? resumed.previous.status);
  } else {
    await refuse(turn.error, turn.code ?? turn.status);
  }
  return { goal: await org.getThreadGoal(context.threadId), turn };
}

export async function endThreadGoal(env: ChatEnv, context: Scope) {
  const goal = await orgFor(env, context).endThreadGoal({ threadId: context.threadId });
  if (goal) record(env, context, goal, "goal_ended", "end", goal.status);
  return goal;
}

export async function goalTool(env: ChatEnv, context: Scope, name: "complete_goal" | "block_goal", text: unknown) {
  if (typeof text !== "string" || !text.trim()) throw new Error(`A non-empty ${name === "complete_goal" ? "summary" : "reason"} is required.`);
  const org = orgFor(env, context);
  const key = { threadId: context.threadId, now: Date.now() };
  const completed = name === "complete_goal";
  const result = completed ? await org.completeThreadGoal({ ...key, summary: text })
    : await org.blockThreadGoal({ ...key, reason: text });
  if (!result) throw new Error("No goal is active in this conversation. Reply normally instead.");
  if (result.changed) record(env, context, result.goal, completed ? "goal_completed" : "goal_blocked",
    "tool", completed ? "completed" : "agent");
  return completed ? { status: "completed", message: "Goal marked done. End your turn with a short summary for the user." }
    : { status: "blocked", message: "Goal paused until the user replies. End your turn and ask the user for what you need." };
}
