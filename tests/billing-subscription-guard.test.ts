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
    DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key",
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

function starterFixture() {
  const result = fixture();
  result.org.billing_plan = "starter";
  result.org.billing_seat_count = 1;
  result.env.STRIPE_STARTER_PRICE_ID = "price_starter";
  result.stub.syncSubscriptionBillingState.mockImplementation(
    async (updates: Partial<Organization>) => {
      Object.assign(result.org, updates);
      return { org: result.org, trialCreditGranted: false };
    },
  );
  return {
    ...result,
    subscription: {
      ...result.subscription,
      id: "sub_current",
      metadata: {
        org_id: result.org.id,
        billing_plan: "starter",
        seat_count: "1",
        subscription_included_credit_cents: "1000",
      },
    },
  };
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

  it("propagates a failed current-subscription read without applying the candidate", async () => {
    const { env, stub, subscription, fetchMock } = fixture();
    fetchMock.mockResolvedValue(Response.json({ error: { message: "Unavailable" } }, { status: 503 }));

    await expect(syncOrgSubscriptionFromStripe(env, subscription)).rejects.toThrow();
    expect(stub.syncSubscriptionBillingState).not.toHaveBeenCalled();
  });

  it("replaces a current subscription that no longer exists", async () => {
    const { env, org, subscription, fetchMock } = starterFixture();
    fetchMock.mockResolvedValue(Response.json({ error: { code: "resource_missing" } }, { status: 404 }));

    await expect(syncOrgSubscriptionFromStripe(env, {
      ...subscription, id: "sub_new",
    })).resolves.toMatchObject({
      billing_subscription_id: "sub_new", billing_status: "active",
    });
    expect(org.billing_subscription_id).toBe("sub_new");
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

  it("stops after three atomic conflicts instead of retrying indefinitely", async () => {
    const { env, org, stub, subscription, fetchMock } = starterFixture();
    stub.syncSubscriptionBillingState.mockResolvedValue({
      org, trialCreditGranted: false, subscriptionChanged: true,
    });
    fetchMock.mockImplementation(async () => Response.json(subscription));

    await expect(syncOrgSubscriptionFromStripe(env, subscription))
      .rejects.toThrow("Stripe subscription changed while billing state was being synchronized");
    expect(stub.getInfo).toHaveBeenCalledTimes(3);
    expect(stub.syncSubscriptionBillingState).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stub.syncSubscriptionBillingState).toHaveBeenCalledWith(
      expect.objectContaining({ billing_subscription_id: "sub_current" }),
      expect.any(Number),
      { id: "sub_current", status: "active", subscriptionId: "sub_current" },
      expect.any(String),
    );
  });

  it("refreshes a stale trialing snapshot before retrying a status conflict", async () => {
    const { env, org, stub, subscription, fetchMock } = starterFixture();
    org.billing_status = "trialing";
    org.billing_subscription_status = "trialing";
    stub.syncSubscriptionBillingState.mockImplementationOnce(async () => {
      org.billing_status = "active";
      org.billing_subscription_status = "active";
      return { org, trialCreditGranted: false, subscriptionChanged: true };
    });
    fetchMock.mockResolvedValue(Response.json(subscription));

    await expect(syncOrgSubscriptionFromStripe(env, {
      ...subscription, status: "trialing",
    })).resolves.toMatchObject({ billing_status: "active" });
    expect(stub.getInfo).toHaveBeenCalledTimes(2);
    expect(stub.syncSubscriptionBillingState).toHaveBeenLastCalledWith(
      expect.objectContaining({ billing_status: "active" }),
      expect.any(Number),
      { id: "sub_current", status: "active", subscriptionId: "sub_current" },
      expect.any(String),
    );
  });

  it("reruns selection after a conflict and ignores a now older subscription", async () => {
    const { env, org, stub, subscription, fetchMock } = starterFixture();
    stub.syncSubscriptionBillingState.mockImplementationOnce(async () => {
      org.billing_subscription_id = "sub_newer";
      return { org, trialCreditGranted: false, subscriptionChanged: true };
    });
    fetchMock.mockImplementation(async (url: string) => Response.json(
      url.endsWith("/sub_newer")
        ? { ...subscription, id: "sub_newer", created: 300 }
        : subscription,
    ));

    await expect(syncOrgSubscriptionFromStripe(env, subscription))
      .resolves.toMatchObject({ billing_subscription_id: "sub_newer" });
    expect(stub.getInfo).toHaveBeenCalledTimes(2);
    expect(stub.syncSubscriptionBillingState).toHaveBeenCalledTimes(1);
  });

  it("rejects a current-subscription response for the wrong id", async () => {
    const { env, stub, subscription, fetchMock } = fixture();
    fetchMock.mockResolvedValue(Response.json({ id: "sub_wrong", status: "canceled" }));

    await expect(syncOrgSubscriptionFromStripe(env, subscription))
      .rejects.toThrow("Stripe subscription sub_current read back as sub_wrong");
    expect(stub.syncSubscriptionBillingState).not.toHaveBeenCalled();
  });
});
