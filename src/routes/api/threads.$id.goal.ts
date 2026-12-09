import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { goalModeEnabled, goalUnavailableMessage, RUNTIME_REQUEST_ID } from "@/lib/agent-runtime-shared";
import { requestWorkspaceId, requireRuntimeThread } from "@/lib/runtime-threads.server";
import type { ThreadGoal, ThreadGoalAction } from "@/lib/thread-goal";
import { waitUntil } from "@/lib/wait-until";
import { endThreadGoal, readThreadGoal, pauseThreadGoal, resumeThreadGoal } from "../../../workers/main/src/agent-runtime/goal-mode";
import { abortRuntimeThread } from "../../../workers/main/src/agent-runtime/thread-runtime";

export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const { env, context: scope, row } = await requireRuntimeThread(request, context, params.id, requestWorkspaceId(request));
  return Response.json(await readThreadGoal(env, scope, row));
}

export async function action({ request, context, params }: ActionFunctionArgs) {
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });
  const body = await request.json().catch(() => null) as
    { action?: ThreadGoalAction; goalId?: unknown; epoch?: number; clientMessageId?: unknown; workspaceId?: unknown } | null;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["action", "goalId", "epoch", "clientMessageId", "workspaceId"].includes(key)) ||
      typeof body.goalId !== "string" || !Number.isInteger(body.epoch) ||
      (body.workspaceId !== undefined && typeof body.workspaceId !== "string") ||
      !["pause", "end", "resume"].includes(body.action ?? "") ||
      ((body.action === "resume" || body.clientMessageId !== undefined) &&
       (typeof body.clientMessageId !== "string" || !RUNTIME_REQUEST_ID.test(body.clientMessageId)))) {
    return Response.json({ error: "Invalid goal action, goalId, epoch or clientMessageId" }, { status: 400 });
  }
  const { env, context: scope, sender, row } = await requireRuntimeThread(request, context, params.id, requestWorkspaceId(request, body));
  const org = env.ORG.get(env.ORG.idFromName(scope.orgId));
  const conflict = (goal: ThreadGoal | null) =>
    Response.json({ error: "This goal changed. Showing its latest state.", goal }, { status: 409 });
  if (body.action === "resume" && !goalModeEnabled(env))
    return Response.json({ goal: null, turn: { status: "error", error: goalUnavailableMessage(env) } });
  if (!row.goalId) return conflict(null);
  if (body.action === "end") {
    const deleted = await endThreadGoal(env, scope, body.goalId, body.epoch!);
    if (!deleted) return conflict(await org.getThreadGoal(scope.threadId));
    if ((deleted.status === "active" || deleted.status === "blocked") && row.agentId) await abortRuntimeThread(env, row.agentId, row.runtimeVersion);
    return Response.json({ goal: null });
  }
  const previous = await org.getThreadGoal(scope.threadId);
  if (!previous || previous.id !== body.goalId || previous.epoch !== body.epoch) return conflict(previous);
  if (body.action === "resume") {
    const { applied, goal, turn } = await resumeThreadGoal(env, { context: scope, sender, row, waitUntil, clientMessageId: body.clientMessageId as string }, previous);
    if (!applied && (goal?.id !== previous.id || goal.epoch !== previous.epoch)) return conflict(goal);
    return Response.json({ goal, turn });
  }
  const goal = await pauseThreadGoal(env, scope, "user", previous);
  if (!goal) return conflict(await org.getThreadGoal(scope.threadId));
  if (previous.status === "active" && goal.status === "paused" && row.agentId) {
    await abortRuntimeThread(env, row.agentId, row.runtimeVersion);
  }
  return Response.json({ goal });
}
