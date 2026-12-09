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
  if (row.goalId) {
    const org = env.ORG.get(env.ORG.idFromName(threadContext.orgId));
    let sawPausableGoal = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const goal = await org.getThreadGoal(threadContext.threadId);
        if (goal?.status !== "active" && goal?.status !== "blocked") break;
        sawPausableGoal = true;
        if (await pauseThreadGoal(env, threadContext, "stopped", goal)) break;
      } catch {
        // Retry a failed read/write with the latest goal, just like a lost epoch race.
      }
      if (attempt === 1) {
        const { orgId, workspaceId, threadId, userId } = threadContext;
        recordErrorEvent(env, { event: "goal_stop_pause_failed", component: "goal_mode", operation: "stop", status: "failed",
          orgId, workspaceId, threadId, userId, error: null });
        return Response.json({ error: "camelAI stopped, but the goal couldn't be paused. Pause it from the goal bar." }, { status: 500 });
      }
    }
    // Cover a continuation admitted between the abort and the pause.
    if (sawPausableGoal && row.agentId) await abortRuntimeThread(env, row.agentId, row.runtimeVersion);
  }
  return Response.json({ stopped: !!row.agentId });
}
