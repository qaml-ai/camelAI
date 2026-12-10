import { beforeEach, describe, expect, it, vi } from "vitest";

const requireAuthContextMock = vi.fn();
const requireOrgAdminMock = vi.fn();
const getEnvMock = vi.fn();
const createSubscriptionCheckoutSessionMock = vi.fn();
const getBillableTeamSeatCountForOrgMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requireAuthContext: requireAuthContextMock,
  requireOrgAdmin: requireOrgAdminMock,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/billing.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing.server")>();
  return {
    ...actual,
    createSubscriptionCheckoutSession: createSubscriptionCheckoutSessionMock,
    getBillableTeamSeatCountForOrg: getBillableTeamSeatCountForOrgMock,
  };
});

const { action } = await import("@/routes/api/billing.start-subscription");

describe("billing start-subscription route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getEnvMock.mockReturnValue({ STRIPE_MODE: "test" });
    requireAuthContextMock.mockResolvedValue({
      user: { id: "user_123", email: "owner@example.com" },
      currentOrg: {
        id: "org_123",
        name: "Org",
        slug: "org",
        billing_status: "inactive",
        billing_plan: "free",
      },
    });
    requireOrgAdminMock.mockResolvedValue(undefined);
    createSubscriptionCheckoutSessionMock.mockResolvedValue(
      "https://billing.stripe.test/checkout",
    );
    getBillableTeamSeatCountForOrgMock.mockResolvedValue(3);
  });

  it("creates checkout with chat return URLs for the takeover flow", async () => {
    const formData = new FormData();
    formData.set("scopeOrgId", "org_123");
    formData.set("plan", "team");

    const response = await action({
      request: new Request(
        "https://camelai.test/api/billing/start-subscription",
        {
          method: "POST",
          body: formData,
        },
      ),
      context: {},
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      checkoutUrl: "https://billing.stripe.test/checkout",
    });
    expect(getBillableTeamSeatCountForOrgMock).toHaveBeenCalledWith(
      { STRIPE_MODE: "test" },
      "org_123",
    );
    expect(createSubscriptionCheckoutSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        customerEmail: "owner@example.com",
        successUrl: "https://camelai.test/chat?checkout=success",
        cancelUrl: "https://camelai.test/chat?checkout=cancelled",
        plan: "team",
        seatCount: 3,
      }),
    );
  });

  it.each([
    ["//evil.com", "/chat?checkout=success"],
    ["https://evil.com/x", "/chat?checkout=success"],
    ["/\\evil", "/chat?checkout=success"],
    ["relative", "/chat?checkout=success"],
    ["/\t/evil.com", "/chat?checkout=success"],
    ["/apps/demo/code?file=x&checkout=old#editor", "/apps/demo/code?file=x&checkout=success#editor"],
  ])("validates and preserves the checkout return path %j", async (returnTo, expected) => {
    const body = new URLSearchParams({ scopeOrgId: "org_123", plan: "starter", returnTo });
    const request = new Request("https://camelai.test/api/billing/start-subscription", { method: "POST", body });
    expect((await action({ request, context: {} } as never)).status).toBe(200);
    expect(createSubscriptionCheckoutSessionMock).toHaveBeenCalledWith(expect.objectContaining({
      successUrl: "https://camelai.test" + expected,
      cancelUrl: "https://camelai.test" + expected.replace("checkout=success", "checkout=cancelled"),
    }));
  });

  it("rejects non-subscription plans", async () => {
    const formData = new FormData();
    formData.set("scopeOrgId", "org_123");
    formData.set("plan", "free");

    const response = await action({
      request: new Request(
        "https://camelai.test/api/billing/start-subscription",
        {
          method: "POST",
          body: formData,
        },
      ),
      context: {},
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Choose Starter, Pro, or Team to start a subscription.",
    });
    expect(createSubscriptionCheckoutSessionMock).not.toHaveBeenCalled();
  });

  it("enforces requireOrgAdmin before creating a subscription checkout", async () => {
    const redirectResponse = new Response(null, {
      status: 302,
      headers: { Location: "/" },
    });
    requireOrgAdminMock.mockRejectedValueOnce(redirectResponse);

    const formData = new FormData();
    formData.set("scopeOrgId", "org_123");
    formData.set("plan", "team");
    const request = new Request(
      "https://camelai.test/api/billing/start-subscription",
      {
        method: "POST",
        body: formData,
      },
    );

    await expect(
      action({ request, context: {} } as never),
    ).rejects.toBe(redirectResponse);
    expect(requireOrgAdminMock).toHaveBeenCalledWith(request, {}, "org_123");
    expect(createSubscriptionCheckoutSessionMock).not.toHaveBeenCalled();
  });
});
