import type { BillingPlan, Organization } from "@/types";
import {
  BILLING_PLAN_LIMITS,
  getOrgBillingPlan,
  getOrgSeatCount,
} from "./billing-plans";
import { nextUtcDayStart } from "./capability-allowances";

export interface CamelCodeAllowanceRecovery {
  kind: "free" | "switch_model" | "buy_credits" | "payment_required";
  canManageBilling: boolean;
  hasByok: boolean;
}

export interface CamelCodeAllowanceSnapshot {
  plan: BillingPlan;
  count: number;
  limit: number | null;
  remaining: number | null;
  /** The next midnight UTC, as milliseconds since the Unix epoch. */
  resetsAt: number;
  /** Current billing/key state, attached by admission when refusing a turn. */
  recovery?: CamelCodeAllowanceRecovery;
}

export function camelCodeDailyLimitMessage(
  allowance: CamelCodeAllowanceSnapshot,
  now = Date.now(),
): string {
  const hours = Math.max(1, Math.ceil((allowance.resetsAt - now) / 3_600_000));
  const isFree = allowance.plan === "free" || allowance.plan === "payg";
  const message = `You've used today's ${allowance.limit} ${isFree ? "free " : ""}camelCode messages. They reset at midnight UTC (in ${hours}h).`;
  const recovery = allowance.recovery;
  if (!recovery) return message;

  const isTeam = allowance.plan === "team";
  const nextSteps: string[] = [];
  switch (recovery.kind) {
    case "free":
      if (!recovery.canManageBilling) nextSteps.push("Ask an org admin to upgrade.");
      break;
    case "switch_model":
      nextSteps.push("Pick a different model to keep going on your credits.");
      if (isTeam) {
        nextSteps.push(recovery.canManageBilling ? "You can also buy credits." : "Ask an org admin to buy credits.");
      } else if (!recovery.canManageBilling) {
        nextSteps.push("Ask an org admin to upgrade.");
      }
      break;
    case "buy_credits":
      nextSteps.push(recovery.canManageBilling
        ? `Buy credits${isTeam ? "" : " or upgrade your plan"} to keep going with a different model.`
        : `Ask an org admin to ${isTeam ? "buy credits" : "upgrade or buy credits"}.`);
      break;
    case "payment_required":
      nextSteps.push(recovery.canManageBilling
        ? "Update your payment method to use credit-billed models."
        : "Ask an org admin to update the payment method.");
      break;
  }
  if (recovery.hasByok) {
    nextSteps.push("Switch this thread to your own-key model to keep going.");
  }
  return [message, ...nextSteps].join(" ");
}

type AllowanceOrg = Pick<
  Organization,
  "billing_plan" | "billing_status" | "billing_seat_count"
>;

/** A stale paid plan must not retain its allowance after billing stops. */
export function getCamelCodeAllowancePlan(org: AllowanceOrg): BillingPlan {
  if (org.billing_status === "enterprise") return "enterprise";
  if (!["active", "trialing", "paying"].includes(org.billing_status)) return "payg";
  const plan = getOrgBillingPlan(org);
  // As with hosted capabilities, only an enterprise billing status grants
  // the enterprise allowance; a stale enterprise plan is insufficient.
  return plan === "enterprise" ? "payg" : plan;
}

export function getCamelCodeDailyLimit(org: AllowanceOrg): number | null {
  const limits = BILLING_PLAN_LIMITS[getCamelCodeAllowancePlan(org)];
  return limits.camelCodeDailyMessagesPerSeat === null
    ? limits.camelCodeDailyMessages
    : limits.camelCodeDailyMessagesPerSeat * getOrgSeatCount(org);
}

export function camelCodeAllowanceSnapshot(
  org: AllowanceOrg,
  count: number,
  nowMs: number,
): CamelCodeAllowanceSnapshot {
  const limit = getCamelCodeDailyLimit(org);
  return {
    plan: getCamelCodeAllowancePlan(org),
    count,
    limit,
    remaining: limit === null ? null : Math.max(0, limit - count),
    resetsAt: nextUtcDayStart(nowMs),
  };
}
