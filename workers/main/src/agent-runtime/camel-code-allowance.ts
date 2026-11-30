import type { CamelCodeAllowanceSnapshot } from "../../../../src/lib/camel-code-allowance";
import { isSelfhostRuntime } from "../../../../src/lib/selfhost-ai-provider";
import type { ChatContextState, ChatEnv } from "../chat-thread/types";
import type { CamelCodeDailyMessageReservation } from "../identity/org/camel-code-allowance";
import { recordErrorEvent, recordObservabilityEvent } from "../observability";
import { awaitRpc, materializeRpcResult } from "../rpc-result";
import { CamelCodeDailyLimitError } from "../user-llm-usage-policy";

type AllowanceContext = Pick<ChatContextState, "orgId" | "workspaceId" | "userId"> & Partial<Pick<ChatContextState, "threadId">>;

/** Staff/operator orgs are identified by the existing platform superuser flag,
 * never by the ordinary organization admin role (every customer has one). */
async function isExempt(env: ChatEnv, context: AllowanceContext): Promise<boolean> {
  if (isSelfhostRuntime(env)) return true;
  const org = env.ORG.get(env.ORG.idFromName(context.orgId));
  const info = materializeRpcResult(await awaitRpc(org.getInfo()));
  if (info?.billing_status === "enterprise" || info?.billing_plan === "enterprise") return true;
  const users = [...new Set([context.userId, info?.created_by].filter((id): id is string => Boolean(id)))];
  const profiles = await Promise.all(users.map(async (id) =>
    materializeRpcResult(await awaitRpc(env.USER.get(env.USER.idFromName(id)).getProfile()))));
  return profiles.some((profile) => profile?.is_superuser);
}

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
    if (await isExempt(env, context)) return null;
    return materializeRpcResult(await awaitRpc(env.ORG.get(env.ORG.idFromName(context.orgId)).getCamelCodeDailyAllowance()));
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
): Promise<CamelCodeDailyMessageReservation | null> {
  let reservation: CamelCodeDailyMessageReservation;
  try {
    if (await isExempt(env, context)) return null;
    reservation = materializeRpcResult(await awaitRpc(env.ORG.get(env.ORG.idFromName(context.orgId)).reserveCamelCodeDailyMessage({
      threadId: context.threadId,
      clientMessageId,
      observe: env.CAMEL_CODE_DAILY_LIMITS_MODE === "observe",
    })));
  } catch {
    recordCounterFailure(env, context, "reserve");
    return null;
  }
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
): Promise<void> {
  if (!reservation) return;
  try {
    await awaitRpc(env.ORG.get(env.ORG.idFromName(context.orgId)).settleCamelCodeDailyMessage({
      threadId: context.threadId,
      clientMessageId,
      reservationId: reservation.reservationId,
      accepted,
    }));
  } catch {
    recordCounterFailure(env, context, accepted ? "confirm" : "release");
  }
}
