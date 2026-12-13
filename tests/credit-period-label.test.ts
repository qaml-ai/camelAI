import { describe, expect, it } from "vitest";
import { getCreditPeriodLabel } from "@/lib/credit-period-label";

const nowMs = Date.UTC(2026, 11, 11);
const periodEndMs = Date.UTC(2027, 0, 1);
const cancellationDateMs = Date.UTC(2026, 11, 28);
const trialEndMs = Date.UTC(2026, 11, 20);
const formatDate = (timestampMs: number) =>
  new Date(timestampMs).toISOString().slice(0, 10);

const activeSubscription = {
  status: "active",
  trial_end_ms: Date.UTC(2026, 3, 30),
  is_canceling: false,
  cancellation_date_ms: null,
  current_period_end_ms: periodEndMs,
};

describe("getCreditPeriodLabel", () => {
  it.each(["payg", "free", "enterprise"] as const)(
    "omits the label on the %s plan even with a stale trial date and future period end",
    (plan) => {
      expect(
        getCreditPeriodLabel(plan, "active", activeSubscription, nowMs, formatDate),
      ).toBeNull();
    },
  );

  it("omits the label for enterprise billing status", () => {
    expect(
      getCreditPeriodLabel("pro", "enterprise", activeSubscription, nowMs, formatDate),
    ).toBeNull();
  });

  it("omits the label when the subscription summary is unavailable", () => {
    expect(getCreditPeriodLabel("pro", "active", null, nowMs, formatDate)).toBeNull();
  });

  it.each(["active", "past_due"])(
    "uses the current period end for a %s subscription with a stale trial date",
    (status) => {
      const subscription = { ...activeSubscription, status };
      expect(getCreditPeriodLabel("pro", "trialing", subscription, nowMs, formatDate))
        .toEqual({ kind: "resets", date: "2027-01-01" });
    },
  );

  it("uses a future trial end before a scheduled cancellation or period end", () => {
    const subscription = {
      ...activeSubscription,
      status: "trialing",
      trial_end_ms: trialEndMs,
      is_canceling: true,
      cancellation_date_ms: cancellationDateMs,
    };
    expect(getCreditPeriodLabel("starter", "active", subscription, nowMs, formatDate))
      .toEqual({ kind: "trial_ends", date: "2026-12-20" });
  });

  it.each(["active", "trialing"])(
    "uses a future cancellation date for a canceling %s subscription with an elapsed trial date",
    (status) => {
      const subscription = {
        ...activeSubscription,
        status,
        is_canceling: true,
        cancellation_date_ms: cancellationDateMs,
      };
      expect(getCreditPeriodLabel("team", "active", subscription, nowMs, formatDate))
        .toEqual({ kind: "plan_ends", date: "2026-12-28" });
    },
  );

  it.each([
    { is_canceling: false, cancellation_date_ms: cancellationDateMs },
    { is_canceling: true, cancellation_date_ms: nowMs - 1 },
    { is_canceling: true, cancellation_date_ms: null },
  ])("uses the period end when cancellation does not qualify ($is_canceling, $cancellation_date_ms)", (cancellation) => {
    const subscription = { ...activeSubscription, ...cancellation };
    expect(getCreditPeriodLabel("pro", "active", subscription, nowMs, formatDate))
      .toEqual({ kind: "resets", date: "2027-01-01" });
  });

  it.each(["canceled", "incomplete", "incomplete_expired", "unpaid", "paused"])(
    "omits the label for a %s subscription",
    (status) => {
      const subscription = {
        ...activeSubscription,
        status,
        is_canceling: status === "canceled",
        cancellation_date_ms: nowMs - 1,
      };
      expect(
        getCreditPeriodLabel("pro", "active", subscription, nowMs, formatDate),
      ).toBeNull();
    },
  );

  describe.each([
    {
      field: "trial_end_ms",
      subscription: { ...activeSubscription, status: "trialing" },
    },
    {
      field: "cancellation_date_ms",
      subscription: {
        ...activeSubscription,
        is_canceling: true,
        current_period_end_ms: null,
      },
    },
    { field: "current_period_end_ms", subscription: activeSubscription },
  ])("$field", ({ field, subscription }) => {
    it.each([
      { timing: "past", date: nowMs - 1 },
      { timing: "current", date: nowMs },
      { timing: "missing", date: null },
    ])("omits a $timing date", ({ date }) => {
      expect(
        getCreditPeriodLabel(
          "pro",
          "active",
          { ...subscription, [field]: date },
          nowMs,
          formatDate,
        ),
      ).toBeNull();
    });
  });
});
