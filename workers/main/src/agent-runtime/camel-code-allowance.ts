import type { CamelCodeAllowanceSnapshot } from "../../../../src/lib/camel-code-allowance";
import type { Organization } from "../../../../src/types";
import type { ChatContextState, ChatEnv } from "../chat-thread/types";
import type { CamelCodeDailyMessageReservation } from "../identity/org/camel-code-allowance";
import { recordErrorEvent, recordObservabilityEvent } from "../observability";
import { awaitRpc, materializeRpcResult } from "../rpc-result";
import { CamelCodeDailyLimitError } from "../user-llm-usage-policy";

type AllowanceContext = Pick<ChatContextState, "orgId" | "workspaceId" | "userId"> & Partial<Pick<ChatContextState, "threadId">>;

function recordCounterFailure(env: ChatEnv, context: AllowanceContext, operation: string): void {
  // Deliberately omit the exception's message/stack: RPC errors need not be safe
  // to copy to telemetry. The operation and tenant identify the failing counter.
  recordErrorEvent(env, {
    event: "camel_code_daily_limit_error",
    component: "camel_code_allowance",
    operation,
    status: "fail_open",
    error: new Error("camelCode allowance storage could not be verified"),
    ...context,
  });
}

export async function readCamelCodeDailyAllowance(
  env: ChatEnv,
  context: AllowanceContext,
): Promise<CamelCodeAllowanceSnapshot | null> {
  try {
    const allowance = materializeRpcResult(await awaitRpc(env.ORG.get(env.ORG.idFromName(context.orgId)).getCamelCodeDailyAllowance({
      userId: context.userId ?? undefined,
      workspaceId: context.workspaceId,
      observe: env.CAMEL_CODE_DAILY_LIMITS_MODE === "observe",
    })));
    return allowance.limit === null && env.CAMEL_CODE_DAILY_LIMITS_MODE !== "observe" ? null : allowance;
  } catch {
    recordCounterFailure(env, context, "read");
    return null;
  }
}

/** Called only after all other gates pass and only for the effective hosted
 * camelCode model. Prewarming/reading a thread never consumes its allowance. */
export async function reserveCamelCodeRuntimeTurn(
  env: ChatEnv,
  context: ChatContextState,
  clientMessageId: string,
  orgInfo: Organization | null,
): Promise<CamelCodeDailyMessageReservation | null> {
  let reservation: CamelCodeDailyMessageReservation | null;
  try {
    reservation = materializeRpcResult(await awaitRpc(env.ORG.get(env.ORG.idFromName(context.orgId)).reserveCamelCodeDailyMessage({
      threadId: context.threadId,
      clientMessageId,
      observe: env.CAMEL_CODE_DAILY_LIMITS_MODE === "observe",
      userId: context.userId ?? undefined,
      workspaceId: context.workspaceId,
      orgInfo,
    })));
  } catch {
    recordCounterFailure(env, context, "reserve");
    return null;
  }
  if (!reservation) return null;
  if (reservation.wouldBlock) {
    recordObservabilityEvent(env, {
      event: "camel_code_daily_limit",
      severity: "warn",
      component: "camel_code_allowance",
      operation: "admission",
      status: reservation.allowed ? "would_block" : "refused",
      ...context,
      // blob15=plan, double4=count, double5=limit; no message content.
      model: reservation.plan,
      count: reservation.count,
      size: reservation.limit,
    });
  }
  if (!reservation.allowed) throw new CamelCodeDailyLimitError(reservation);
  return reservation;
}

export async function settleCamelCodeRuntimeTurn(
  env: ChatEnv,
  context: ChatContextState,
  clientMessageId: string,
  reservation: CamelCodeDailyMessageReservation | null,
  accepted: boolean,
  goalRunId?: string,
): Promise<void> {
  if (!reservation) return;
  try {
    await awaitRpc(env.ORG.get(env.ORG.idFromName(context.orgId)).settleCamelCodeDailyMessage({
      threadId: context.threadId,
      clientMessageId,
      reservationId: reservation.reservationId,
      accepted,
      goalRunId,
    }));
  } catch {
    recordCounterFailure(env, context, accepted ? "confirm" : "release");
  }
}
