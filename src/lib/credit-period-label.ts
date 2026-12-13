import type { StripeSubscriptionSummary } from "@/lib/billing.server";
import type { BillingPlan, BillingStatus } from "@/types";

type CreditPeriodSubscription = Pick<
  StripeSubscriptionSummary,
  | "status"
  | "trial_end_ms"
  | "is_canceling"
  | "cancellation_date_ms"
  | "current_period_end_ms"
>;

type CreditPeriodLabel = {
  kind: "resets" | "trial_ends" | "plan_ends";
  date: string;
};

export function getCreditPeriodLabel(
  billingPlan: BillingPlan,
  billingStatus: BillingStatus,
  subscription: CreditPeriodSubscription | null,
  nowMs: number,
  formatDate: (timestampMs: number) => string,
): CreditPeriodLabel | null {
  if (
    billingStatus === "enterprise" ||
    billingPlan === "enterprise" ||
    billingPlan === "payg" ||
    billingPlan === "free" ||
    !subscription
  ) {
    return null;
  }

  const {
    status,
    trial_end_ms: trialEndMs,
    is_canceling: isCanceling,
    cancellation_date_ms: cancellationDateMs,
    current_period_end_ms: currentPeriodEndMs,
  } = subscription;

  if (status === "trialing" && trialEndMs !== null && trialEndMs > nowMs) {
    return { kind: "trial_ends", date: formatDate(trialEndMs) };
  }
  if (isCanceling && cancellationDateMs !== null && cancellationDateMs > nowMs) {
    return { kind: "plan_ends", date: formatDate(cancellationDateMs) };
  }
  if (
    (status === "active" || status === "past_due") &&
    currentPeriodEndMs !== null &&
    currentPeriodEndMs > nowMs
  ) {
    return { kind: "resets", date: formatDate(currentPeriodEndMs) };
  }
  return null;
}
