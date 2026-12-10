import type { ActionFunctionArgs } from "react-router";
import { requestWorkspaceId, requireRuntimeThread } from "@/lib/runtime-threads.server";
import { waitUntil } from "@/lib/wait-until";
import { goalModeEnabled, goalUnavailableMessage, RUNTIME_REQUEST_ID } from "@/lib/agent-runtime-shared";
import { isGoalRequestId, parseGoalCommand } from "@/lib/thread-goal";
import { startRuntimeTurn } from "../../../workers/main/src/agent-runtime/thread-runtime";
import { goalAwareUserTurn, pauseGoalForOtherSender, startThreadGoal } from "../../../workers/main/src/agent-runtime/goal-mode";
import { RuntimeApiError } from "../../../workers/main/src/agent-runtime/runtime-api";
import { recordRuntimeSendFailure } from "../../../workers/main/src/agent-runtime/runtime-thread-telemetry";
import { actionOnlyLoader } from '@/lib/method-not-allowed';

export const loader = actionOnlyLoader('POST');

/**
 * POST /api/threads/:id/messages {text, clientMessageId}: send a message to a
 * runtime thread. Answers Chat.tsx's SendMessageResult shape
 * ({status: "accepted" | "busy" | "error"}); a retry with the same
 * clientMessageId is the same request.
 */
export async function action({ request, context, params }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  const body = (await request.json().catch(() => null)) as
    | { text?: unknown; clientMessageId?: unknown; workspaceId?: unknown }
    | null;
  const text = typeof body?.text === "string" ? body.text : "";
  const clientMessageId = typeof body?.clientMessageId === "string" ? body.clientMessageId.trim() : "";
  if (!text.trim()) return Response.json({ status: "error", error: "Empty message" }, { status: 400 });
  // The runtime takes it as the request id, which must match its format.
  if (!RUNTIME_REQUEST_ID.test(clientMessageId)) {
    return Response.json(
      { status: "error", error: "clientMessageId must be 1-80 letters, digits, _ or -" },
      { status: 400 },
    );
  }
  if (isGoalRequestId(clientMessageId)) {
    return Response.json({ status: "error", error: "The goal_ and goal- clientMessageId prefixes are reserved." }, { status: 400 });
  }
  const { env, context: threadContext, sender, row } = await requireRuntimeThread(
    request,
    context,
    params.id,
    requestWorkspaceId(request, body),
  );
  try {
    const command = parseGoalCommand(text);
    const goalsEnabled = goalModeEnabled(env);
    if (command && !goalsEnabled) return Response.json({ status: "error", error: goalUnavailableMessage(env) });
    if (command && "error" in command) {
      const result = { status: "error", error: command.error } as const;
      recordRuntimeSendFailure(env, threadContext, "send", { result });
      return Response.json(result);
    }
    const input = {
      context: threadContext,
      row,
      sender,
      text,
      clientMessageId,
      source: "web",
      waitUntil,
    };
    const result = command ? await startThreadGoal(env, { ...input, objective: command.objective })
      : row.goalId && goalsEnabled ? await goalAwareUserTurn(env, input)
      : await startRuntimeTurn(env, { ...input,
        beforeSubmit: goalsEnabled ? submission => pauseGoalForOtherSender(env, threadContext, sender.userId, submission) : undefined,
      });
    if (result.status !== "accepted") recordRuntimeSendFailure(env, threadContext, "send", { result });
    return Response.json(result);
  } catch (error) {
    console.error("[runtime-thread] send failed", error);
    recordRuntimeSendFailure(env, threadContext, "send", { error });
    const message = error instanceof Error ? error.message : "Failed to send message";
    // The runtime refused the request itself: a resend would be refused too.
    if (error instanceof RuntimeApiError && error.status >= 400 && error.status < 500) {
      return Response.json({ status: "error", error: message });
    }
    // The runtime or the network failed: the message may or may not have been
    // taken. Chat retries it under the same clientMessageId, which the runtime
    // deduplicates, as it does on the DO path.
    return Response.json({ error: message, retryable: true }, { status: 503 });
  }
}
