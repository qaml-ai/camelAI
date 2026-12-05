/**
 * camelRun refusing work for camelAI's own runtime tenant (its monthly cap or balance): a camelAI problem, never the
 * user's limit. The user is shown `RUNTIME_FUNDING_USER_MESSAGE`; the team is alerted through the error dataset
 * (`recordErrorEvent`, event `runtime_tenant_funding_blocked`, severity error) and a structured `ops_alert` log line.
 * camelRun also pages its own ops receiver (`ops.funding_blocked`) for the same refusal.
 *
 * The user's own limits stay distinct: an org's credit, camelCode's allowance and a run's `spend_limit` stop.
 */
import {
  isRuntimeFundingError,
  RUNTIME_FUNDING_UNAVAILABLE_CODE,
  RUNTIME_FUNDING_USER_MESSAGE,
} from "../../../../src/lib/runtime-funding-errors";
import { recordErrorEvent, type ObservabilityEnv } from "../observability";

export { isRuntimeFundingError, RUNTIME_FUNDING_UNAVAILABLE_CODE, RUNTIME_FUNDING_USER_MESSAGE };

export interface RuntimeFundingContext {
  operation: string;
  orgId?: string | null;
  workspaceId?: string | null;
  threadId?: string | null;
  userId?: string | null;
}

/** Records one tenant-funding refusal as an internal alert. Never throws. */
export function reportRuntimeFundingBlocked(
  env: ObservabilityEnv | undefined,
  refusal: { code: string | null | undefined; message: string },
  context: RuntimeFundingContext,
): void {
  try {
    console.error(JSON.stringify({
      event: "ops_alert",
      eventType: "runtime_tenant_funding_blocked",
      code: refusal.code ?? null,
      runtimeMessage: refusal.message.slice(0, 300),
      operation: context.operation,
      orgId: context.orgId ?? null,
      threadId: context.threadId ?? null,
    }));
    recordErrorEvent(env, {
      event: "runtime_tenant_funding_blocked",
      component: "agent_runtime",
      operation: context.operation,
      status: refusal.code ?? "funding_blocked",
      statusCode: 402,
      orgId: context.orgId ?? null,
      workspaceId: context.workspaceId ?? null,
      threadId: context.threadId ?? null,
      userId: context.userId ?? null,
      error: new Error(refusal.message),
    });
  } catch {
    // Reporting must never change the user's error.
  }
}

/**
 * A run error as the user should see it: the camelAI-problem message (and an alert) for camelRun tenant funding,
 * the runtime's message otherwise.
 */
export function userFacingRunError(
  env: ObservabilityEnv | undefined,
  error: { code?: unknown; message?: unknown } | null | undefined,
  fallback: string,
  context: RuntimeFundingContext,
  /** False where the same run is read again and again (a thread read): the event that ended it already alerted. */
  report = true,
): string {
  const code = typeof error?.code === "string" ? error.code : null;
  const message = typeof error?.message === "string" && error.message.trim() ? error.message : fallback;
  if (!isRuntimeFundingError(code, message)) return message;
  if (report && code !== RUNTIME_FUNDING_UNAVAILABLE_CODE) reportRuntimeFundingBlocked(env, { code, message }, context);
  return RUNTIME_FUNDING_USER_MESSAGE;
}
