/**
 * Hosted camelRun v2 goal mode. GOAL_MODE_ENABLED=0 disables starts, resumes,
 * tools and automatic continuations. OrgDO owns each goal and its run claims.
 * A completed run drives the next turn through the owner's usual admission
 * and billing gates. Idle checks only report possible stalls; the user
 * decides whether to resume or cancel.
 */
import { RUNTIME_TOOL_PREFIX as TOOL_PREFIX, goalModeEnabled, goalUnavailableMessage } from "../../../../src/lib/agent-runtime-shared";
import { GOAL_DEFAULT_MAX_ITERATIONS, goalMarker, sanitizeGoalText, type GoalMessageKind,
  type ThreadGoal, type ThreadGoalReason } from "../../../../src/lib/thread-goal";
import type { ChatContextState, ChatEnv } from "../chat-thread/types";
import type { OrgChatWebSocketAccessResult, ThreadRuntimeRecord } from "../identity/org-do";
import { GOAL_OWNER_ACCESS_ERROR, GOAL_STALL_MS, goalSupersededBy, type GoalEndOutcome } from "../identity/org/thread-goals";
import { recordErrorEvent, recordObservabilityEvent } from "../observability";
import { isMissingRpcMethod } from "../../../../src/lib/missing-rpc-method";
import { isUserBanned } from "../ban-list";
import { RuntimeApiError } from "./runtime-api";
import { RuntimeRunRefused } from "./run-gates";
import { startRuntimeTurn, type RuntimeThreadSender, type RuntimeTurnResult, type V2TurnReceipt } from "./thread-runtime";
import { v2AgentPath, v2Json, type V2Agent, type V2Run } from "./runtime-v2";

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
  channel?: boolean;
  outcome: "started" | "resumed" | "completed" | "failed" | "cancelled" | "input_required" | "spend_limit";
  code?: string;
  detail?: string;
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

const creditsMessage = "Your organization is out of hosted credits for this model. Add credits, then resume.";
const changedMessage = "This goal changed since this turn started (it was paused, resumed, replaced or ended). Don't call goal tools again in this turn.";

type Refused = Extract<RuntimeTurnResult, { error: string }>;
type Accepted = Extract<RuntimeTurnResult, { status: "accepted" }>;

function endOutcome(status?: string): GoalEndOutcome | undefined {
  if (status === "completed" || status === "failed" || status === "cancelled") return status;
}

function goalKey(goal: ThreadGoal) {
  return { threadId: goal.threadId, goalId: goal.id, epoch: goal.epoch };
}

function definiteRefusal(error: unknown): Refused | null {
  if (error instanceof RuntimeRunRefused || (error instanceof RuntimeApiError && error.status >= 400 && error.status < 500)) {
    return { status: "error", code: error.code ?? undefined, error: error.code === "hosted_access" ? creditsMessage : error.message };
  }
  return null;
}

async function submitGoalTurn(env: ChatEnv, input: Parameters<typeof startRuntimeTurn>[1] & { afterAccepted(turn: V2TurnReceipt): Promise<boolean> }) {
  const allowModelFallback = input.allowModelFallback ?? false;
  let receiptFailure: { error: unknown } | undefined;
  const result = await startRuntimeTurn(env, { ...input, allowModelFallback, afterAccepted: async turn => {
    try {
      return await input.afterAccepted(turn);
    } catch (error) {
      // Settle the accepted run's allowance before propagating the bookkeeping failure.
      receiptFailure = { error };
      return true;
    }
  } });
  if (receiptFailure) throw receiptFailure.error;
  return !allowModelFallback && result.status !== "accepted" && result.code === "hosted_access" ? { ...result, error: creditsMessage } : result;
}

export async function startThreadGoal(env: ChatEnv, input: Turn & { objective: string; text: string }): Promise<RuntimeTurnResult> {
  if (!goalModeEnabled(env)) return { status: "error", error: goalUnavailableMessage(env) };
  const { context, sender } = input;
  const org = orgFor(env, context);
  const { goal, created, runId: previousRun, error, code } = await org.startThreadGoal({
    threadId: context.threadId, startedBy: sender.userId, startMessageId: input.clientMessageId,
    objective: input.objective, maxIterations: GOAL_DEFAULT_MAX_ITERATIONS, now: Date.now(),
  });
  if (error) return { status: "error", error, ...(code ? { code } : {}) };
  if (!goal) return { status: "error", error: "That goal was cancelled or replaced, so it wasn't started again." };
  if (previousRun && input.row.agentId) {
    await drivePendingEnds(env, context, goal, input.row.agentId);
    return { status: "accepted", requestId: input.clientMessageId, runId: previousRun, agentId: input.row.agentId, fallback: null };
  }
  const stopped = { status: "error", error: "The goal was stopped before it started." } as const;
  // An unconfirmed first POST belongs to the starting epoch, even on a later retry.
  if (goal.epoch !== 1 || goal.status !== "active") return stopped;
  const finish = (turn: V2TurnReceipt | null) => org.finishThreadGoalStart({ ...goalKey(goal), startMessageId: input.clientMessageId, now: Date.now(),
    dropReceiptOnRollback: created, runId: turn?.runId ?? null, endOutcome: turn ? endOutcome(turn.runStatus) : undefined });
  let retained = false;
  let result: RuntimeTurnResult;
  try {
    result = await submitGoalTurn(env, { ...input, text: message(goal, { kind: "start" }, input.text), source: "web",
      beforeSubmit: async () => {
        const latest = await org.getThreadGoal(context.threadId);
        if (latest?.id !== goal.id || latest.epoch !== goal.epoch || latest.status !== "active")
          throw new GoalTurnSuperseded();
      },
      afterAccepted: async turn => {
        retained = await finish(turn);
        return retained || !await cancelSuperseded(env, context, goal, turn, "start", input.clientMessageId);
      },
    });
  } catch (error) {
    if (error instanceof GoalTurnSuperseded) {
      await finish(null);
      return stopped;
    }
    if (definiteRefusal(error)) await finish(null);
    throw error;
  }
  if (result.status === "accepted" && !retained) return stopped;
  if (result.status !== "accepted") {
    await finish(null);
    record(env, context, goal, "goal_refused", "start", result.code ?? result.status);
  } else {
    if (created) record(env, context, goal, "goal_started", "start", "active");
    await driveFinishedTurn(env, context, goal, result);
  }
  return result;
}

export async function goalAwareUserTurn(env: ChatEnv, input: Turn & { source: string; text: string }): Promise<RuntimeTurnResult> {
  const org = orgFor(env, input.context);
  const reply = await org.beginThreadGoalReply(input.context.threadId, Date.now(), input.sender.userId);
  if (!reply || reply.goal.startedBy !== input.sender.userId) return startRuntimeTurn(env, input);
  const { goal, previous } = reply;
  const restore = async () => {
    if (previous.status === "blocked") await org.setThreadGoalStatus({
      ...goalKey(goal), from: ["active"], fromUpdatedAt: goal.updatedAt, userSeq: goal.userSeq,
      status: "blocked", reason: previous.reason, detail: previous.detail, now: Date.now(),
    });
  };
  let result: RuntimeTurnResult;
  let accepted = false;
  let driveEnd = false;
  try {
    result = await submitGoalTurn(env, { ...input, allowModelFallback: true, invocationText: input.text, text: message(goal, { kind: "reminder" }, input.text),
      afterAccepted: async turn => {
        accepted = true;
        // A continuation already accepted and marked runs first. The runtime queues this message behind it.
        driveEnd = await org.finishThreadGoalReply({ ...goalKey(goal), runId: turn.runId, endOutcome: endOutcome(turn.runStatus), now: Date.now() });
        if (previous.status === "blocked") record(env, input.context, goal, "goal_resumed", "resume", "reply");
        return true;
      },
    });
  } catch (error) {
    if (!accepted) await restore();
    throw error;
  }
  if (result.status !== "accepted") await restore();
  else if (driveEnd) await driveFinishedTurn(env, input.context, goal, result);
  return result;
}

async function eventTransition(env: ChatEnv, event: GoalRunEvent, goal: ThreadGoal & { userSeq: number }, status: "active" | "blocked" | "paused",
  reason: ThreadGoalReason | null) {
  // A delayed v2 input notification can undo a later answer, or a replayed
  // start can reactivate a goal now waiting on input. Check the current run
  // when the event predates the goal state that it would change.
  if (event.createdAt !== undefined && event.createdAt <= goal.updatedAt &&
      (event.outcome === "input_required" || event.outcome === "started" || event.outcome === "resumed")) {
    const { activeRunId, lastRun } = await v2Json<V2Agent>(env, v2AgentPath(event.agentId));
    if (lastRun?.id !== event.runId || (activeRunId && activeRunId !== event.runId)) return;
    const waiting = lastRun.status === "input_required" || lastRun.inputs.some(input => input.status === "pending");
    if (waiting !== (status === "blocked")) return;
  }
  const updated = await orgFor(env, event).setThreadGoalStatus({
    ...goalKey(goal), userSeq: goal.userSeq, from: [goal.status], fromReason: goal.reason, fromUpdatedAt: goal.updatedAt,
    status, reason, detail: event.detail ?? null, now: Date.now(),
    eventRunId: event.runId,
  });
  if (updated) record(env, event, updated, status === "active" ? "goal_resumed" : `goal_${status}`,
    "event", reason ?? "input", event.runId);
  return updated;
}

async function terminalRunState(env: ChatEnv, event: GoalRunEvent, pendingContinuationKey?: string) {
  const { activeRunId, lastRun } = await v2Json<V2Agent>(env, v2AgentPath(event.agentId));
  // The unconfirmed continuation can itself be the latest run. Replay its stored key to recover the receipt.
  if (pendingContinuationKey && lastRun?.idempotencyKey === pendingContinuationKey) return "replay";
  if (lastRun && lastRun.id !== event.runId && activeRunId === null &&
      await orgFor(env, event).wasThreadGoalRunCancelled(event.threadId, lastRun.id)) {
    const ownRun = await v2Json<V2Run>(env, v2AgentPath(event.agentId) + `/runs/${encodeURIComponent(event.runId)}`);
    return ownRun.id === event.runId && ownRun.status === event.outcome && !ownRun.inputs.some(input => input.status === "pending")
      ? "idle" : "busy";
  }
  if (lastRun?.id !== event.runId || (activeRunId && activeRunId !== event.runId)) return "busy";
  if (event.outcome === "completed" && lastRun.inputs.some(input => input.status === "pending")) return "input_required";
  if (activeRunId !== null) return "busy";
  if (event.outcome === "completed") return lastRun.status === "completed" ? "idle" : "busy";
  return lastRun.status === "failed" || lastRun.status === "cancelled" ? "idle" : "busy";
}

export class GoalRetryableError extends Error {}
class GoalTurnSuperseded extends Error {}

async function cancelSuperseded(env: ChatEnv, scope: Scope, goal: ThreadGoal, turn: Pick<V2TurnReceipt, "agentId" | "runId">,
  kind: "start" | "continue" | "resume", requestId?: string) {
  let run;
  try {
    run = await v2Json<V2Run>(env, v2AgentPath(turn.agentId) + `/runs/${encodeURIComponent(turn.runId)}/cancel`, { method: "POST", body: {} });
  } catch (error) {
    if (!(error instanceof RuntimeApiError && error.status === 409 && error.code === "run_changed")) throw error;
    return false;
  }
  if (run.id !== turn.runId || run.status !== "cancelled") return false;
  const clientMessageId = requestId ?? run.idempotencyKey;
  if (!clientMessageId) throw new Error("Missing goal request ID");
  await orgFor(env, scope).cancelThreadGoalContinuation({ ...goalKey(goal), runId: turn.runId, kind, clientMessageId, now: Date.now() });
  return true;
}

function recordRunEventFailure(env: ChatEnv, event: GoalRunEvent) {
  recordErrorEvent(env, { component: "goal_mode", event: "goal_run_event_failed", operation: event.outcome,
    status: "retryable", requestId: event.runId, threadId: event.threadId, workspaceId: event.workspaceId, orgId: event.orgId, error: null });
}

export async function handleGoalRunEvent(env: ChatEnv, event: GoalRunEvent, receiptGoal?: ThreadGoal) {
  if (!event.runId || !goalModeEnabled(env)) return;
  try {
    const current = await orgFor(env, event).getThreadGoal(event.threadId, event.runId);
    if (current && event.createdAt !== undefined && event.createdAt < current.createdAt) return;
    const terminal = endOutcome(event.outcome) || event.outcome === "spend_limit";
    if ((!current || "replacingTurn" in current) && !receiptGoal && terminal && event.createdAt !== undefined && event.userId) {
      let decision;
      try {
        decision = await orgFor(env, event).pauseThreadGoalForOtherSenderRun({
          threadId: event.threadId, runId: event.runId, userId: event.userId, channel: event.channel === true,
          createdAt: event.createdAt, now: Date.now(),
        });
      } catch (error) {
        if (!isMissingRpcMethod(error, "pauseThreadGoalForOtherSenderRun")) throw error;
        recordObservabilityEvent(env, { component: "goal_mode", event: "goal_pause_skipped", operation: event.outcome,
          status: "missing_method", requestId: event.runId, threadId: event.threadId, workspaceId: event.workspaceId, orgId: event.orgId });
        return;
      }
      if (decision && "retry" in decision) throw new GoalRetryableError("Waiting for the goal run's receipt");
      if (decision) {
        record(env, event, decision.paused, "goal_paused", "pause", "other_sender", event.runId);
        await cancelPreviousContinuations(env, event, decision.paused, event, "other_sender");
        return;
      }
    }
    if (!current) return;
    if ("replacingTurn" in current) throw new GoalRetryableError("Waiting for goal replacement");
    if (receiptGoal && (current.id !== receiptGoal.id || current.epoch !== receiptGoal.epoch)) return;
    // A replay's successor can already be lastRun. Recover its receipt before checking the old run's freshness.
    const acceptedReplay = event.outcome === "completed" && "acceptedContinuation" in current && current.acceptedContinuation;
    const result = acceptedReplay ? "accepted_replay" : await driveGoalRunEvent(env, event, current);
    if (result === "busy") return;
    // A duplicate reply may have recorded a pending end while this event was admitting its continuation.
    if (terminal) {
      await orgFor(env, event).finishThreadGoalEnd({ ...goalKey(current), runId: event.runId });
    }
    if (result === "accepted_replay" && !receiptGoal) await drivePendingEnds(env, event, current, event.agentId);
  } catch (error) {
    recordRunEventFailure(env, event);
    throw error instanceof GoalRetryableError ? error : new GoalRetryableError("Could not process the goal run event", { cause: error });
  }
}

async function driveFinishedTurn(env: ChatEnv, scope: Scope, goal: ThreadGoal, turn: Accepted) {
  const outcome = endOutcome(turn.runStatus);
  if (outcome && turn.runId) {
    await handleGoalRunEvent(env, { ...scope, agentId: turn.agentId, runId: turn.runId, outcome }, goal);
  }
}

async function drivePendingEnds(env: ChatEnv, scope: Scope, goal: ThreadGoal, agentId: string) {
  const turns = await orgFor(env, scope).getThreadGoalPendingEnds(goalKey(goal));
  const { threadId, orgId, workspaceId, userId } = scope;
  for (const turn of turns) {
    await handleGoalRunEvent(env, { threadId, orgId, workspaceId, userId, ...turn, agentId }, goal);
  }
}

async function driveGoalRunEvent(env: ChatEnv, event: GoalRunEvent,
  current: ThreadGoal & { userSeq: number; pendingContinuationKey?: string }) {
  const org = orgFor(env, event);
  const { threadId, workspaceId, runId, outcome } = event;
  const waiting = current.status === "blocked" && current.reason === "input";
  if (outcome === "started" || outcome === "resumed") {
    if (waiting) await eventTransition(env, event, current, "active", null);
    return;
  }
  if (current.status !== "active" && !waiting) return;
  if (outcome === "input_required") {
    if (!waiting) await eventTransition(env, event, current, "blocked", "input");
    return;
  }
  if (outcome === "spend_limit") {
    await eventTransition(env, event, current, "paused", "refused");
    return;
  }
  const state = await terminalRunState(env, event, outcome === "completed" ? current.pendingContinuationKey : undefined);
  if (state === "busy") return "busy";
  if (state === "input_required") {
    if (!waiting) await eventTransition(env, event, current, "blocked", "input");
    return;
  }
  if (outcome !== "completed") {
    const cancelled = outcome === "cancelled" || event.code === "aborted" || event.code === "cancelled";
    await eventTransition(env, event, current, "paused", cancelled ? "run_cancelled" : "run_failed");
    return;
  }
  if (waiting) {
    const active = await eventTransition(env, event, current, "active", null);
    if (!active) return;
    current = active;
  }
  const claim = await org.claimThreadGoalContinuation({ ...goalKey(current), userSeq: current.userSeq, runId, now: Date.now() });
  if (claim.action === "not_active") return;
  const { goal } = claim;
  if (claim.action === "replay" && claim.row.turn_status === "accepted") return "accepted_replay";
  if (claim.action === "capped") {
    record(env, event, goal, "goal_capped", "continue", "cap", runId);
    return;
  }
  if (claim.action === "refused") {
    record(env, event, goal, "goal_refused", "continue", claim.code, runId);
    return;
  }
  const continuationKey = claim.action === "continue" ? claim.continuationKey : claim.row.continuation_key;
  const iteration = claim.action === "continue" ? claim.iteration : claim.row.iteration;
  if (!continuationKey || !iteration || (claim.action === "replay" && claim.row.turn_status !== "pending")) return;
  const sender = { userId: goal.startedBy, userName: null, userEmail: null };
  const context = { orgId: event.orgId, threadId, workspaceId, ...sender };
  const key = { ...goalKey(goal), runId, userSeq: goal.userSeq };
  const [access, banned] = await Promise.all([
    org.validateChatWebSocketAccess(sender.userId, workspaceId, threadId) as Promise<OrgChatWebSocketAccessResult>,
    isUserBanned(env.APP_KV, { userId: sender.userId }),
  ]);
  let result: RuntimeTurnResult;
  if (banned) {
    result = { status: "error", code: "user_banned", error: "The person who owns this goal is blocked." };
  } else if (!access.ok || access.role === "viewer" || !access.runtime || access.runtime.agentId !== event.agentId) {
    result = { status: "error", code: "access", error: GOAL_OWNER_ACCESS_ERROR };
  } else {
    const pending: Promise<unknown>[] = [];
    let accepted = false;
    let retained = false;
    try {
      result = await submitGoalTurn(env, {
        context, row: access.runtime, sender, clientMessageId: continuationKey, source: "goal",
        text: message({ ...goal, iterations: iteration }, { kind: "continue", iteration, max: goal.maxIterations }),
        waitUntil: promise => { pending.push(promise); },
        beforeSubmit: async () => {
          const latest = await org.getThreadGoal(threadId).catch((cause: unknown) => {
            throw new GoalRetryableError("Could not check the goal before submission", { cause });
          });
          const stale = goalSupersededBy(latest, key);
          if (stale) throw new GoalTurnSuperseded(stale);
        },
        afterAccepted: async turn => {
          accepted = true;
          const marked = await org.markThreadGoalContinuation({ ...key, acceptedRunId: turn.runId, turnStatus: "accepted",
            endOutcome: endOutcome(turn.runStatus), now: Date.now() });
          if (marked.stale) {
            const cancelled = marked.cancel && await cancelSuperseded(env, context, goal, turn, "continue", continuationKey);
            await org.markThreadGoalContinuation({ ...key, turnStatus: "superseded", now: Date.now() });
            record(env, context, goal, "goal_continuation_superseded", "continue", marked.stale, runId);
            return !cancelled;
          }
          if (marked.changed) record(env, context, { ...goal, iterations: iteration }, "goal_continued", "continue", "accepted", runId);
          retained = true;
          return true;
        },
      });
    } catch (error) {
      if (error instanceof GoalTurnSuperseded) {
        await org.markThreadGoalContinuation({ ...key, turnStatus: "superseded", now: Date.now() });
        record(env, context, goal, "goal_continuation_superseded", "continue", error.message, runId);
        return;
      }
      if (accepted || error instanceof GoalRetryableError) throw error;
      const refusal = definiteRefusal(error);
      if (!refusal) throw new GoalRetryableError("Could not confirm the continuation submission", { cause: error });
      result = refusal;
    } finally {
      await Promise.all(pending);
    }
    if (result.status === "accepted") {
      if (retained) await driveFinishedTurn(env, context, goal, result);
      return;
    }
  }
  const marked = await org.markThreadGoalContinuation({ ...key, turnStatus: "refused", detail: result.error, now: Date.now() });
  if (marked.changed) record(env, context, goal, marked.stale ? "goal_continuation_superseded" : "goal_refused",
    "continue", marked.stale ?? result.code ?? result.status, runId);
}

function runBusy(run: V2Run | null) {
  return !!run && ["queued", "running", "input_required"].includes(run.status);
}

export async function readThreadGoal(env: ChatEnv, context: Scope, row: ThreadRuntimeRecord) {
  if (!row.goalId || !goalModeEnabled(env)) return { goal: null, possiblyStalled: false };
  const org = orgFor(env, context);
  const now = Date.now();
  const { goal, stale } = await org.getThreadGoalView(context.threadId, now);
  if (!stale || !row.agentId) return { goal, possiblyStalled: stale };
  try {
    const { activeRunId, lastRun } = await v2Json<V2Agent>(env, v2AgentPath(row.agentId));
    if (activeRunId) return { goal, possiblyStalled: false };
    const cancelled = lastRun && await org.wasThreadGoalRunCancelled(context.threadId, lastRun.id);
    const possiblyStalled = !!cancelled || (!runBusy(lastRun) && (lastRun?.endedAt ?? lastRun?.startedAt ?? 0) < now - GOAL_STALL_MS);
    return { goal, possiblyStalled };
  } catch {
    return { goal, possiblyStalled: false };
  }
}

export async function pauseThreadGoal(env: ChatEnv, context: Scope, reason: "user" | "stopped", current?: ThreadGoal) {
  const org = orgFor(env, context);
  const goal = current ?? await org.getThreadGoal(context.threadId);
  if (!goal) return null;
  if (goal.status !== "active" && goal.status !== "blocked") return goal;
  const paused = await org.setThreadGoalStatus({ ...goalKey(goal),
    from: ["active", "blocked"], status: "paused", reason, detail: null, now: Date.now() });
  if (paused) record(env, context, paused, "goal_paused", "pause", reason);
  return paused;
}

async function cancelPreviousContinuations(env: ChatEnv, context: Scope, previous: ThreadGoal,
  turn: Pick<V2TurnReceipt, "agentId" | "runId">, reason: "resume" | "other_sender") {
  const failed = (requestId: string) => recordErrorEvent(env, {
    component: "goal_mode", event: reason === "resume" ? "goal_resume_cleanup_failed" : "goal_pause_cleanup_failed", operation: reason, status: "failed",
    threadId: context.threadId, workspaceId: context.workspaceId, orgId: context.orgId, requestId, error: null,
  });
  let runs;
  try {
    runs = await orgFor(env, context).getThreadGoalContinuationRuns(goalKey(previous));
  } catch {
    failed(turn.runId);
    return;
  }
  for (const { runId } of runs) {
    try {
      const cancelled = await cancelSuperseded(env, context, previous, { agentId: turn.agentId, runId }, "continue");
      if (!cancelled) continue;
      record(env, context, previous, "goal_continuation_superseded", "continue", reason, runId);
    } catch {
      failed(runId);
    }
  }
}

export async function resumeThreadGoal(env: ChatEnv, input: Turn, current?: ThreadGoal) {
  const { context } = input;
  if (!goalModeEnabled(env)) return { applied: false, goal: current ?? null,
    turn: { status: "error" as const, error: goalUnavailableMessage(env) } };
  const org = orgFor(env, context);
  const goal = current ?? await org.getThreadGoal(context.threadId);
  if (goal && goal.status !== "completed" && input.row.agentId) {
    // A more recent cancelled run can hide an older queued one in the agent's lastRun.
    const { activeRunId, runs } = await v2Json<{ activeRunId: string | null; runs: V2Run[] }>(env, v2AgentPath(input.row.agentId) + "/runs");
    if (activeRunId || runs.some(runBusy)) return { applied: false, goal,
      turn: { status: "busy" as const, error: "camelAI is still working on this goal." } };
  }
  const resumed = goal && await org.resumeThreadGoal({ ...goalKey(goal), startedBy: input.sender.userId, now: Date.now() });
  if (!resumed) return { goal: await org.getThreadGoal(context.threadId),
    turn: { status: "error" as const, error: "This goal cannot be resumed." }, applied: false };
  if (resumed.error !== undefined) return { goal: resumed.goal, applied: false,
    turn: { status: "error" as const, code: resumed.code, error: resumed.error } };
  const key = { ...goalKey(resumed.goal), userSeq: resumed.goal.userSeq,
    requestId: resumed.pendingResumeKey ?? `goal_resume_${resumed.goal.id}_${resumed.goal.epoch}` };
  const refuse = async (detail: string, status: string, unconfirmed = false) => {
    if ((await org.finishThreadGoalResume({ ...key, detail, unconfirmed, now: Date.now() })).paused)
      record(env, context, resumed.goal, "goal_refused", "resume", status);
  };
  let turn: RuntimeTurnResult;
  let accepted = false;
  let retained = false;
  try {
    turn = await submitGoalTurn(env, { ...input, clientMessageId: key.requestId, source: "goal", text: message(resumed.goal, { kind: "resume" }),
      afterAccepted: async result => {
        accepted = true;
        const marked = await org.finishThreadGoalResume({ ...key, runId: result.runId, endOutcome: endOutcome(result.runStatus), now: Date.now() });
        if (marked.stale) {
          return !await cancelSuperseded(env, context, resumed.goal, result, "resume", key.requestId);
        }
        await cancelPreviousContinuations(env, context, resumed.previous, result, "resume");
        record(env, context, resumed.goal, "goal_resumed", "resume", resumed.previous.reason ?? resumed.previous.status);
        retained = true;
        return true;
      },
    });
  } catch (error) {
    if (accepted) throw error;
    const refusal = definiteRefusal(error);
    if (!refusal) {
      await refuse("Could not confirm that the goal resumed. Try resuming it again.", "exception", true);
      throw error;
    }
    turn = refusal;
  }
  if (turn.status === "accepted") {
    if (retained) await driveFinishedTurn(env, context, resumed.goal, turn);
  } else await refuse(turn.error, turn.code ?? turn.status);
  return { goal: await org.getThreadGoal(context.threadId), turn, applied: true };
}

export async function controlThreadGoal(env: ChatEnv, context: Scope, goalId: string, epoch: number, action: "pause" | "end", userId: string) {
  const org = orgFor(env, context);
  const key = { threadId: context.threadId, goalId, epoch };
  let result;
  try {
    result = await org.controlThreadGoal({ ...key, action, userId, now: Date.now() });
  } catch (error) {
    if (!isMissingRpcMethod(error, "controlThreadGoal")) throw error;
    // The route checked the available role. Use the base goal/epoch checks until this OrgDO updates.
    if (action === "end") {
      const previous = await org.endThreadGoal(key);
      if (!previous) return { status: "conflict" as const, goal: await org.getThreadGoal(key.threadId) };
      result = { status: "changed" as const, previous, goal: null };
    } else {
      const previous = await org.getThreadGoal(key.threadId);
      if (previous?.id !== goalId || previous.epoch !== epoch) return { status: "conflict" as const, goal: previous };
      const goal = await pauseThreadGoal(env, context, "user", previous);
      if (!goal) return { status: "conflict" as const, goal: await org.getThreadGoal(key.threadId) };
      if (goal.epoch === previous.epoch) return { status: "unchanged" as const, goal };
      return { status: "changed" as const, previous, goal };
    }
  }
  if (result.status === "changed") {
    if (action === "end") record(env, context, result.previous, "goal_ended", action, result.previous.status);
    else record(env, context, result.previous, "goal_paused", action, "user");
  }
  return result;
}

export async function goalTool(env: ChatEnv, context: Scope & { runId?: string }, name: "complete_goal" | "block_goal", text: unknown) {
  if (!goalModeEnabled(env)) throw new Error(goalUnavailableMessage(env));
  if (!context.runId) throw new Error(changedMessage);
  if (typeof text !== "string" || !text.trim()) throw new Error(`A non-empty ${name === "complete_goal" ? "summary" : "reason"} is required.`);
  const org = orgFor(env, context);
  const key = { threadId: context.threadId, runId: context.runId, now: Date.now() };
  const completed = name === "complete_goal";
  const result = completed ? await org.completeThreadGoal({ ...key, summary: text })
    : await org.blockThreadGoal({ ...key, reason: text });
  if (!result) throw new Error(changedMessage);
  if (result.changed) record(env, context, result.goal, completed ? "goal_completed" : "goal_blocked",
    "tool", completed ? "completed" : "agent");
  return completed ? { status: "completed", message: "Goal marked done. End your turn with a short summary for the user." }
    : { status: "blocked", message: "Goal paused until the user replies. End your turn and ask the user for what you need." };
}
