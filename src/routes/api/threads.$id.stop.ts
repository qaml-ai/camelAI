import type { ActionFunctionArgs } from "react-router";
import { requestWorkspaceId, requireRuntimeThread } from "@/lib/runtime-threads.server";
import { pauseThreadGoal } from "../../../workers/main/src/agent-runtime/goal-mode";
import { abortRuntimeThread } from "../../../workers/main/src/agent-runtime/thread-runtime";
import { actionOnlyLoader } from '@/lib/method-not-allowed';
import { recordErrorEvent } from "../../../workers/main/src/observability";

export const loader = actionOnlyLoader('POST');

/** POST /api/threads/:id/stop: stop the runtime thread's running turn. */
export async function action({ request, context, params }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  const { env, row, context: threadContext } = await requireRuntimeThread(request, context, params.id, requestWorkspaceId(request));
  if (row.agentId) await abortRuntimeThread(env, row.agentId, row.runtimeVersion);
  let paused = false;
  try {
    const goal = await env.ORG.get(env.ORG.idFromName(threadContext.orgId)).getThreadGoal(threadContext.threadId);
    if (goal?.status === "active" || goal?.status === "blocked") {
      paused = !!await pauseThreadGoal(env, threadContext, "stopped", goal);
    }
  } catch {
    const { orgId, workspaceId, threadId, userId } = threadContext;
    recordErrorEvent(env, { event: "goal_stop_pause_failed", component: "goal_mode", operation: "stop", status: "failed",
      orgId, workspaceId, threadId, userId, error: null });
  }
  // A continuation admitted after the first abort can already be running when the goal pauses.
  if (paused && row.agentId) await abortRuntimeThread(env, row.agentId, row.runtimeVersion);
  return Response.json({ stopped: !!row.agentId });
}
