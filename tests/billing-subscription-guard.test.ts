import { afterEach, describe, expect, it, vi } from "vitest";
import {
  syncOrgSubscriptionFromStripe,
  type StripeBillingEnv,
  type StripeSubscription,
} from "@/lib/billing.server";
import type { Organization } from "@/types";

function fixture() {
  const org = {
    id: "org_guard",
    billing_status: "active",
    billing_plan: "team",
    billing_seat_count: 5,
    billing_subscription_id: "sub_current",
    billing_subscription_status: "active",
    billing_credit_grant_total_cents: 4000,
  } as Organization;
  const stub = {
    getInfo: vi.fn(async () => org),
    getMemberCount: vi.fn(),
    syncSubscriptionBillingState: vi.fn(),
  };
  const env = {
    ORG: {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => stub),
    },
    STRIPE_MODE: "test",
    STRIPE_SECRET_KEY: "sk_test_guard",
    STRIPE_TEAM_PRICE_ID: "price_team",
  } as unknown as StripeBillingEnv;
  const subscription: StripeSubscription = {
    id: "sub_other",
    status: "active",
    created: 200,
    customer: "cus_guard",
    metadata: { org_id: org.id, billing_plan: "team", seat_count: "1" },
  };
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  return { env, org, stub, subscription, fetchMock };
}

describe("Stripe subscription selection guard", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    "canceled", "incomplete_expired", "unpaid", "past_due", "incomplete", "paused",
  ])("ignores another subscription's %s state before capacity checks or writes", async (status) => {
    const { env, org, stub, subscription, fetchMock } = fixture();
    const before = structuredClone(org);

    await expect(syncOrgSubscriptionFromStripe(env, { ...subscription, status }))
      .resolves.toEqual(before);

    expect(org).toEqual(before);
    expect(stub.getMemberCount).not.toHaveBeenCalled();
    expect(stub.syncSubscriptionBillingState).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [200, 200],
    [100, 200],
    [undefined, 200],
    [200, undefined],
    [Number.NaN, 200],
  ])("requires a provably newer creation time (%s vs %s)", async (incomingCreated, currentCreated) => {
    const { env, org, stub, subscription, fetchMock } = fixture();
    fetchMock.mockResolvedValue(Response.json({
      id: "sub_current", status: "active", created: currentCreated,
    }));

    await expect(syncOrgSubscriptionFromStripe(env, {
      ...subscription, created: incomingCreated,
    })).resolves.toEqual(org);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stub.getMemberCount).not.toHaveBeenCalled();
    expect(stub.syncSubscriptionBillingState).not.toHaveBeenCalled();
  });

  it.each([404, 503])("retries a failed current-subscription read (%s) without applying the candidate", async (status) => {
    const { env, stub, subscription, fetchMock } = fixture();
    fetchMock.mockResolvedValue(Response.json({ error: { message: "Unavailable" } }, { status }));

    await expect(syncOrgSubscriptionFromStripe(env, subscription)).rejects.toThrow();
    expect(stub.syncSubscriptionBillingState).not.toHaveBeenCalled();
  });

  it.each(["past_due", "unpaid"])("checks whether a cached %s subscription has recovered before replacing it", async (status) => {
    const { env, org, stub, subscription, fetchMock } = fixture();
    org.billing_subscription_status = status;
    fetchMock.mockResolvedValue(Response.json({
      id: "sub_current", status: "active", created: 300,
    }));

    await expect(syncOrgSubscriptionFromStripe(env, subscription)).resolves.toEqual(org);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stub.syncSubscriptionBillingState).not.toHaveBeenCalled();
  });

  it("retries when another delivery changes the subscription before the atomic write", async () => {
    const { env, org, stub, subscription } = fixture();
    org.billing_plan = "starter";
    stub.syncSubscriptionBillingState.mockResolvedValue({
      org, trialCreditGranted: false, subscriptionChanged: true,
    });

    await expect(syncOrgSubscriptionFromStripe(env, {
      ...subscription,
      id: "sub_current",
      metadata: {
        org_id: org.id,
        billing_plan: "starter",
        seat_count: "1",
        subscription_included_credit_cents: "1000",
      },
    })).rejects.toThrow("Stripe subscription changed while billing state was being synchronized");
    expect(stub.syncSubscriptionBillingState).toHaveBeenCalledWith(
      expect.objectContaining({ billing_subscription_id: "sub_current" }),
      expect.any(Number),
      { id: "sub_current", status: "active" },
    );
  });

  it("rejects a current-subscription response for the wrong id", async () => {
    const { env, stub, subscription, fetchMock } = fixture();
    fetchMock.mockResolvedValue(Response.json({ id: "sub_wrong", status: "canceled" }));

    await expect(syncOrgSubscriptionFromStripe(env, subscription))
      .rejects.toThrow("Stripe subscription sub_current read back as sub_wrong");
    expect(stub.syncSubscriptionBillingState).not.toHaveBeenCalled();
  });
});
