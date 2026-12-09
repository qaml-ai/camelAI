import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { RUNTIME_REQUEST_ID } from "@/lib/agent-runtime-shared";
import { requestWorkspaceId, requireRuntimeThread } from "@/lib/runtime-threads.server";
import type { ThreadGoalAction } from "@/lib/thread-goal";
import { waitUntil } from "@/lib/wait-until";
import { endThreadGoal, pauseThreadGoal, resumeThreadGoal } from "../../../workers/main/src/agent-runtime/goal-mode";
import { abortRuntimeThread } from "../../../workers/main/src/agent-runtime/thread-runtime";

export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const { env, context: scope } = await requireRuntimeThread(request, context, params.id, requestWorkspaceId(request));
  const goal = await env.ORG.get(env.ORG.idFromName(scope.orgId)).getThreadGoal(scope.threadId);
  return Response.json({ goal });
}

export async function action({ request, context, params }: ActionFunctionArgs) {
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });
  const body = await request.json().catch(() => null) as
    { action?: ThreadGoalAction; clientMessageId?: unknown; workspaceId?: unknown } | null;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["action", "clientMessageId", "workspaceId"].includes(key)) ||
      (body.workspaceId !== undefined && typeof body.workspaceId !== "string") ||
      !["pause", "end", "resume"].includes(body.action ?? "") ||
      ((body.action === "resume" || body.clientMessageId !== undefined) &&
       (typeof body.clientMessageId !== "string" || !RUNTIME_REQUEST_ID.test(body.clientMessageId)))) {
    return Response.json({ error: "Invalid goal action or clientMessageId" }, { status: 400 });
  }
  const { env, context: scope, sender, row } = await requireRuntimeThread(request, context, params.id, requestWorkspaceId(request, body));
  const missing = () => Response.json({ error: "No goal in this chat" }, { status: 404 });
  if (body.action === "end") {
    const deleted = await endThreadGoal(env, scope);
    if (!deleted) return missing();
    if (deleted.status === "active" && row.agentId) await abortRuntimeThread(env, row.agentId, row.runtimeVersion);
    return Response.json({ goal: null });
  }
  const previous = await env.ORG.get(env.ORG.idFromName(scope.orgId)).getThreadGoal(scope.threadId);
  if (!previous) return missing();
  if (body.action === "resume") {
    const result = await resumeThreadGoal(env, { context: scope, sender, row, waitUntil, clientMessageId: body.clientMessageId as string }, previous);
    return result.goal ? Response.json(result) : missing();
  }
  const goal = await pauseThreadGoal(env, scope, "user", previous);
  if (!goal) return missing();
  if (previous.status === "active" && goal.id === previous.id && goal.status === "paused" && row.agentId) {
    await abortRuntimeThread(env, row.agentId, row.runtimeVersion);
  }
  return Response.json({ goal });
}
