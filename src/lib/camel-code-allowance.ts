import type { BillingPlan, Organization } from "@/types";
import {
  BILLING_PLAN_LIMITS,
  getOrgBillingPlan,
  getOrgSeatCount,
} from "./billing-plans";
import { nextUtcDayStart } from "./capability-allowances";

export interface CamelCodeAllowanceSnapshot {
  plan: BillingPlan;
  count: number;
  limit: number | null;
  remaining: number | null;
  /** The next midnight UTC, as milliseconds since the Unix epoch. */
  resetsAt: number;
}

export function camelCodeDailyLimitMessage(
  allowance: CamelCodeAllowanceSnapshot,
  now = Date.now(),
): string {
  const hours = Math.max(1, Math.ceil((allowance.resetsAt - now) / 3_600_000));
  const isFree = allowance.plan === "free" || allowance.plan === "payg";
  const message = `You've used today's ${allowance.limit} ${isFree ? "free " : ""}camelCode messages. They reset at midnight UTC (in ${hours}h).`;
  return isFree
    ? message
    : `${message} Upgrade your plan, or pick a different model to keep going on your credits.`;
}

type AllowanceOrg = Pick<
  Organization,
  "billing_plan" | "billing_status" | "billing_seat_count"
>;

export function getCamelCodeDailyLimit(org: AllowanceOrg): number | null {
  const limits = BILLING_PLAN_LIMITS[getOrgBillingPlan(org)];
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
    plan: getOrgBillingPlan(org),
    count,
    limit,
    remaining: limit === null ? null : Math.max(0, limit - count),
    resetsAt: nextUtcDayStart(nowMs),
  };
}
