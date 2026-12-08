import { doCap } from './test-helpers';
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { STRIPE_API_VERSION } from "../../../src/lib/billing.server";
import { handleStripeWebhook } from "../src/routes/billing";
import type { Env } from "../src/types";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

async function stripeSignature(payload: string, secret: string): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${payload}`),
  );
  const digest = Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestamp},v1=${digest}`;
}

async function sendWebhook(args: {
  eventType: "invoice.paid" | "invoice.payment_succeeded";
  secret: string;
  next?: boolean;
  invoiceId?: string;
  envOverrides?: Partial<Env>;
}) {
  const invoiceId = args.invoiceId ?? "in_webhook_test";
  const payload = JSON.stringify({
    id: `evt_${args.eventType.replaceAll(".", "_")}`,
    type: args.eventType,
    data: { object: { id: invoiceId } },
  });
  const url = new URL(
    `https://camelai.test/api/billing/stripe/webhook${args.next ? "?version=next" : ""}`,
  );
  const req = new Request(url, {
    method: "POST",
    headers: {
      "stripe-signature": await stripeSignature(payload, args.secret),
    },
    body: payload,
  });
  return handleStripeWebhook({
    req,
    url,
    env: {
      ...(env as unknown as Env),
      STRIPE_MODE: "test",
      STRIPE_SECRET_KEY: "sk_test_webhook",
      STRIPE_WEBHOOK_SECRET: "whsec_current",
      STRIPE_WEBHOOK_SECRET_NEXT: "whsec_next",
      ...args.envOverrides,
    },
    ctx: {} as ExecutionContext,
    match: [] as unknown as RegExpMatchArray,
  });
}

describe("Stripe paid-invoice webhook routing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["invoice.paid", "whsec_current", false],
    ["invoice.payment_succeeded", "whsec_next", true],
  ] as const)("routes %s through canonical invoice retrieval", async (eventType, secret, next) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect((init?.headers as Headers).get("Stripe-Version")).toBe(STRIPE_API_VERSION);
      if (url.endsWith("/invoices/in_webhook_test")) {
        return Response.json({
          id: "in_webhook_test",
          status: "paid",
          subscription: "sub_ignored",
          billing_reason: "manual",
        });
      }
      if (url.includes("/invoices/in_webhook_test/lines?")) {
        return Response.json({ data: [], has_more: false });
      }
      throw new Error(`Unexpected Stripe request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await sendWebhook({ eventType, secret, next });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns 500 when canonical Stripe retrieval fails so Stripe retries", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("temporary failure", { status: 503 })),
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await sendWebhook({
      eventType: "invoice.paid",
      secret: "whsec_current",
    });

    expect(response.status).toBe(500);
    consoleError.mockRestore();
  });

  it("returns 200 and grants a delayed retired-price initial invoice", async () => {
    const testEnv = env as unknown as TestEnv;
    const { userId } = await createUser(
      testEnv,
      `billing-initial-${crypto.randomUUID()}@example.com`,
      "password",
      "Billing Owner",
    );
    const { org } = await createOrg(
      testEnv,
      `Billing Initial ${crypto.randomUUID()}`,
      userId,
      { billingPlan: "payg" },
    );
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    await orgStub.updateBillingState({
      billing_status: "active",
      billing_plan: "pro",
      billing_seat_count: 1,
      billing_customer_id: "cus_webhook_initial",
      billing_subscription_id: "sub_webhook_initial",
      billing_subscription_status: "active",
      billing_credit_grant_total_cents: 0,
    },
    await doCap("OrgDO.updateBillingState"),);
    const invoiceId = `in_webhook_initial_${crypto.randomUUID()}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/invoices/${invoiceId}`)) {
          return Response.json({
            id: invoiceId,
            status: "paid",
            customer: "cus_webhook_initial",
            billing_reason: "subscription_create",
            parent: {
              subscription_details: {
                subscription: "sub_webhook_initial",
                metadata: {
                  org_id: org.id,
                  billing_plan: "pro",
                  seat_count: "1",
                  subscription_included_credit_cents: "3000",
                  initial_included_credit_cents: "3000",
                },
              },
            },
          });
        }
        if (url.includes(`/invoices/${invoiceId}/lines?`)) {
          return Response.json({
            data: [
              {
                id: "line_webhook_initial_pro",
                amount: 3000,
                quantity: 1,
                price: "price_1TS5SoGvliMKf4vHmzDcxSXF",
                type: "subscription",
              },
            ],
            has_more: false,
          });
        }
        if (
          url.endsWith("/subscriptions/sub_webhook_initial") &&
          init?.method === "GET"
        ) {
          return Response.json({
            id: "sub_webhook_initial",
            status: "active",
            customer: "cus_webhook_initial",
            metadata: {
              org_id: org.id,
              billing_plan: "pro",
              seat_count: "1",
              subscription_included_credit_cents: "4000",
            },
            items: {
              data: [
                {
                  id: "si_webhook_initial_pro",
                  quantity: 1,
                  price: "price_webhook_pro",
                },
              ],
            },
          });
        }
        if (url.includes("/prices/") && init?.method === "GET") {
          const priceId = url.split("/prices/")[1];
          const amount =
            priceId === "price_webhook_starter"
              ? 1000
              : priceId === "price_webhook_pro"
                ? 4000
                : 5000;
          return Response.json({
            id: priceId,
            active: true,
            product: `prod_${priceId}`,
            unit_amount: amount,
            currency: "usd",
            recurring: { interval: "month", interval_count: 1 },
          });
        }
        throw new Error(
          `Unexpected Stripe request: ${init?.method ?? "GET"} ${url}`,
        );
      }),
    );
    const consoleInfo = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);

    const response = await sendWebhook({
      eventType: "invoice.paid",
      secret: "whsec_current",
      invoiceId,
      envOverrides: {
        STRIPE_STARTER_PRICE_ID: "price_webhook_starter",
        STRIPE_PRO_PRICE_ID: "price_webhook_pro",
        STRIPE_TEAM_PRICE_ID: "price_webhook_team",
      },
    });

    expect(response.status).toBe(200);
    expect(consoleInfo).toHaveBeenCalledWith(
      "[billing] paid invoice webhook processed",
      expect.objectContaining({
        eventType: "invoice.paid",
        outcome: "processed",
        grantCents: 3000,
      }),
    );
    await expect(orgStub.getInfo()).resolves.toMatchObject({
      billing_plan: "pro",
      billing_seat_count: 1,
      billing_credit_grant_total_cents: 3000,
    });
    await expect(
      orgStub.getSubscriptionInvoiceGrant(invoiceId),
    ).resolves.toMatchObject({
      source: "initial",
      plan: "pro",
      amount_cents: 3000,
    });
    consoleInfo.mockRestore();
  });

  it("retries failed migration cleanup on the duplicate paid-event alias", async () => {
    const testEnv = env as unknown as TestEnv;
    const { userId } = await createUser(
      testEnv,
      `billing-webhook-${crypto.randomUUID()}@example.com`,
      "password",
      "Billing Owner",
    );
    const { org } = await createOrg(
      testEnv,
      `Billing Webhook ${crypto.randomUUID()}`,
      userId,
      { billingPlan: "payg" },
    );
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    await orgStub.updateBillingState({
      billing_status: "active",
      billing_plan: "pro",
      billing_seat_count: 1,
      billing_customer_id: "cus_webhook_migration",
      billing_subscription_id: "sub_webhook_migration",
      billing_subscription_status: "active",
      billing_credit_grant_total_cents: 0,
    },
    await doCap("OrgDO.updateBillingState"),);
    const invoiceId = `in_webhook_migration_${crypto.randomUUID()}`;
    const customerMetadata: Record<string, string> = {
      org_id: org.id,
      v2_mig_org: org.id,
      v2_mig_sub: "sub_webhook_migration",
      v2_mig_plan: "pro",
      v2_mig_seats: "1",
      v2_mig_credits: "4000",
      v2_mig_price: "price_1QIfnqGvliMKf4vHaDTMG2Mu",
      pending_legacy_migration_org_id: org.id,
      pending_legacy_migration_subscription_id: "sub_webhook_migration",
      pending_legacy_migration_target_plan: "pro",
      pending_legacy_migration_seat_count: "1",
      pending_legacy_migration_included_credit_cents: "4000",
      pending_legacy_migration_source_price_id:
        "price_1QIfnqGvliMKf4vHaDTMG2Mu",
    };
    let customerGetCount = 0;
    let customerCleanupAttemptCount = 0;
    let successfulCleanupBody: URLSearchParams | null = null;
    let priceGetCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/invoices/${invoiceId}`)) {
          return Response.json({
            id: invoiceId,
            status: "paid",
            customer: "cus_webhook_migration",
            billing_reason: "subscription_update",
            parent: {
              subscription_details: {
                subscription: "sub_webhook_migration",
                metadata: { org_id: org.id },
              },
            },
          });
        }
        if (url.includes(`/invoices/${invoiceId}/lines?`)) {
          return Response.json({
            data: [
              {
                id: "line_legacy_debit",
                amount: -500,
                quantity: 1,
                price: "price_1QIfnqGvliMKf4vHaDTMG2Mu",
                proration: true,
              },
              {
                id: "line_pro_credit",
                amount: 1000,
                quantity: 1,
                price: "price_webhook_pro",
                proration: true,
              },
            ],
            has_more: false,
          });
        }
        if (
          url.endsWith("/subscriptions/sub_webhook_migration") &&
          init?.method === "GET"
        ) {
          return Response.json({
            id: "sub_webhook_migration",
            status: "active",
            customer: "cus_webhook_migration",
            metadata: {
              org_id: org.id,
              billing_plan: "pro",
              seat_count: "1",
              subscription_included_credit_cents: "4000",
            },
            items: {
              data: [
                {
                  id: "si_webhook_pro",
                  quantity: 1,
                  price: "price_webhook_pro",
                },
              ],
            },
          });
        }
        if (
          url.endsWith("/customers/cus_webhook_migration") &&
          init?.method === "GET"
        ) {
          customerGetCount += 1;
          return Response.json({
            id: "cus_webhook_migration",
            metadata: customerMetadata,
          });
        }
        if (
          url.endsWith("/customers/cus_webhook_migration") &&
          init?.method === "POST"
        ) {
          customerCleanupAttemptCount += 1;
          if (customerCleanupAttemptCount === 1) {
            return new Response("temporary cleanup failure", { status: 503 });
          }
          successfulCleanupBody = new URLSearchParams(init.body as string);
          for (const [field, value] of successfulCleanupBody) {
            const match = /^metadata\[(.+)]$/.exec(field);
            if (!match) continue;
            if (value === "") delete customerMetadata[match[1]];
            else customerMetadata[match[1]] = value;
          }
          return Response.json({
            id: "cus_webhook_migration",
            metadata: customerMetadata,
          });
        }
        if (url.includes("/prices/") && init?.method === "GET") {
          priceGetCount += 1;
          const priceId = url.split("/prices/")[1];
          const amount =
            priceId === "price_webhook_starter"
              ? 1000
              : priceId === "price_webhook_pro"
                ? 4000
                : 5000;
          return Response.json({
            id: priceId,
            active: true,
            product: `prod_${priceId}`,
            unit_amount: amount,
            currency: "usd",
            recurring: { interval: "month", interval_count: 1 },
          });
        }
        throw new Error(
          `Unexpected Stripe request: ${init?.method ?? "GET"} ${url}`,
        );
      }),
    );
    const envOverrides = {
      STRIPE_STARTER_PRICE_ID: "price_webhook_starter",
      STRIPE_PRO_PRICE_ID: "price_webhook_pro",
      STRIPE_TEAM_PRICE_ID: "price_webhook_team",
    };
    const consoleInfo = vi
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const first = await sendWebhook({
      eventType: "invoice.payment_succeeded",
      secret: "whsec_current",
      invoiceId,
      envOverrides,
    });
    const second = await sendWebhook({
      eventType: "invoice.paid",
      secret: "whsec_current",
      invoiceId,
      envOverrides,
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(customerMetadata).toEqual({ org_id: org.id });
    expect(customerGetCount).toBe(2);
    expect(customerCleanupAttemptCount).toBe(2);
    expect(priceGetCount).toBe(3);
    expect(successfulCleanupBody).not.toBeNull();
    for (const key of [
      "v2_mig_org",
      "v2_mig_sub",
      "v2_mig_plan",
      "v2_mig_seats",
      "v2_mig_credits",
      "v2_mig_price",
      "pending_legacy_migration_org_id",
      "pending_legacy_migration_subscription_id",
      "pending_legacy_migration_target_plan",
      "pending_legacy_migration_seat_count",
      "pending_legacy_migration_included_credit_cents",
      "pending_legacy_migration_source_price_id",
    ]) {
      expect(successfulCleanupBody?.get(`metadata[${key}]`)).toBe("");
    }
    expect(consoleInfo).toHaveBeenCalledWith(
      "[billing] paid invoice webhook processed",
      expect.objectContaining({
        eventType: "invoice.payment_succeeded",
        outcome: "processed",
        grantCents: 4000,
      }),
    );
    expect(consoleInfo).toHaveBeenCalledWith(
      "[billing] paid invoice webhook processed",
      expect.objectContaining({
        eventType: "invoice.paid",
        outcome: "duplicate",
        grantCents: 0,
      }),
    );
    await expect(orgStub.getInfo()).resolves.toMatchObject({
      billing_credit_grant_total_cents: 4000,
    });
    await expect(
      orgStub.getSubscriptionInvoiceGrant(invoiceId),
    ).resolves.toMatchObject({
      source: "legacy_migration",
      amount_cents: 4000,
    });
    consoleInfo.mockRestore();
    consoleError.mockRestore();
  });

  it("acks unlinked legacy/API renewals instead of failing the webhook", async () => {
    const invoiceId = `in_webhook_orphan_${crypto.randomUUID()}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/invoices/${invoiceId}`)) {
          return Response.json({
            id: invoiceId,
            status: "paid",
            customer: "cus_legacy_orphan",
            subscription: "sub_legacy_orphan",
            billing_reason: "subscription_cycle",
          });
        }
        if (url.includes(`/invoices/${invoiceId}/lines?`)) {
          return Response.json({ data: [], has_more: false });
        }
        if (url.endsWith("/subscriptions/sub_legacy_orphan")) {
          return Response.json({
            id: "sub_legacy_orphan",
            status: "active",
            customer: "cus_legacy_orphan",
            metadata: { lookup_key: "api_standard_monthly" },
          });
        }
        if (url.endsWith("/customers/cus_legacy_orphan")) {
          return Response.json({
            id: "cus_legacy_orphan",
            metadata: { user_id: "101" },
          });
        }
        throw new Error(
          `Unexpected Stripe request: ${init?.method ?? "GET"} ${url}`,
        );
      }),
    );
    const consoleWarn = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const response = await sendWebhook({
      eventType: "invoice.payment_succeeded",
      secret: "whsec_current",
      invoiceId,
    });

    expect(response.status).toBe(200);
    expect(consoleError).not.toHaveBeenCalledWith(
      "[billing] webhook processing failed",
      expect.anything(),
    );
    expect(consoleWarn).toHaveBeenCalledWith(
      "[billing] paid invoice ignored (no platform organization)",
      expect.objectContaining({
        invoiceId,
        outcome: "ignored",
        reason: "organization_not_resolved",
        subscriptionId: "sub_legacy_orphan",
      }),
    );
    consoleWarn.mockRestore();
    consoleError.mockRestore();
  });
});

describe("Stripe subscription webhook ordering", () => {
  afterEach(() => vi.unstubAllGlobals());

  function subscription(orgId: string, id: string, status: string, created = 1_790_000_000) {
    return {
      id,
      status,
      created,
      customer: "cus_order_test",
      metadata: { org_id: orgId, billing_plan: "starter", seat_count: "1" },
      items: { data: [{ id: "si_order_test", quantity: 1, price: { id: "price_starter_test", unit_amount: 2000, currency: "usd" } }] },
    };
  }

  /** Stripe as the webhook sees it: `live` answers GET /subscriptions/:id (a Response for an error). */
  function stubStripe(live: object | Response, otherSubscriptions: Record<string, object | Response> = {}) {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/subscriptions/") && (init?.method ?? "GET") === "GET") {
        const id = new URL(url).pathname.split("/").at(-1) ?? "";
        const result = otherSubscriptions[id] ?? live;
        return result instanceof Response ? result.clone() : Response.json(result);
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  async function sendSubscriptionEvent(args: { type: string; object: object; eventId?: string; envOverrides?: Partial<Env> }) {
    const payload = JSON.stringify({ id: args.eventId ?? `evt_${crypto.randomUUID()}`, type: args.type, data: { object: args.object } });
    const url = new URL("https://camelai.test/api/billing/stripe/webhook");
    const req = new Request(url, {
      method: "POST",
      headers: { "stripe-signature": await stripeSignature(payload, "whsec_current") },
      body: payload,
    });
    return handleStripeWebhook({
      req,
      url,
      env: {
        ...(env as unknown as Env),
        STRIPE_MODE: "test",
        STRIPE_SECRET_KEY: "sk_test_webhook",
        STRIPE_WEBHOOK_SECRET: "whsec_current",
        STRIPE_STARTER_PRICE_ID: "price_starter_test",
        ...args.envOverrides,
      },
      ctx: {} as ExecutionContext,
      match: [] as unknown as RegExpMatchArray,
    });
  }

  async function activeStarterOrg() {
    const testEnv = env as unknown as TestEnv;
    const { userId } = await createUser(testEnv, `billing-order-${crypto.randomUUID()}@example.com`, "password", "Billing Owner");
    const { org } = await createOrg(testEnv, `Billing Order ${crypto.randomUUID()}`, userId, { billingPlan: "payg" });
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    const subscriptionId = `sub_order_${crypto.randomUUID()}`;
    await orgStub.updateBillingState({
      billing_status: "active",
      billing_plan: "starter",
      billing_seat_count: 1,
      billing_customer_id: "cus_order_test",
      billing_subscription_id: subscriptionId,
      billing_subscription_status: "active",
    },
    await doCap("OrgDO.updateBillingState"),);
    return { org, orgStub, subscriptionId };
  }

  function observabilityCapture() {
    const writeDataPoint = vi.fn();
    return {
      writeDataPoint,
      envOverrides: {
        OBSERVABILITY_EVENTS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
      },
    };
  }

  function expectIgnoredEvent(
    writeDataPoint: ReturnType<typeof vi.fn>,
    args: { orgId: string; eventType: string; incomingId: string; currentId: string; reason: string },
  ) {
    const ignored = writeDataPoint.mock.calls
      .map(([point]) => point)
      .filter((point) => point.blobs[0] === "stripe_subscription_event_ignored");
    expect(ignored.length).toBeGreaterThan(0);
    expect(ignored.at(-1).blobs).toEqual(expect.arrayContaining([
      args.orgId, args.eventType, args.incomingId, args.currentId, args.reason,
    ]));
  }

  it.each(["first subscription", "trial to active", "missing current subscription"])(
    "settles concurrent subscription and paid-invoice events once for %s",
    async (scenario) => {
      const testEnv = env as unknown as TestEnv;
      const { userId } = await createUser(testEnv, `billing-race-${crypto.randomUUID()}@example.com`, "password", "Billing Owner");
      const { org } = await createOrg(testEnv, `Billing Race ${crypto.randomUUID()}`, userId, { billingPlan: "payg" });
      const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
      const subscriptionId = `sub_race_${crypto.randomUUID()}`;
      const missingId = `sub_missing_${crypto.randomUUID()}`;
      const invoiceId = `in_race_${crypto.randomUUID()}`;
      if (scenario !== "first subscription") {
        await orgStub.updateBillingState({
          billing_status: scenario === "trial to active" ? "trialing" : "active",
          billing_plan: "starter",
          billing_subscription_id: scenario === "trial to active" ? subscriptionId : missingId,
          billing_subscription_status: scenario === "trial to active" ? "trialing" : "active",
        },
        await doCap("OrgDO.updateBillingState"),);
      }
      const initial = await orgStub.getInfo();
      const incoming = {
        ...subscription(org.id, subscriptionId, "active"),
        metadata: {
          org_id: org.id,
          billing_plan: "starter",
          seat_count: "1",
          subscription_included_credit_cents: "1000",
        },
      };
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/subscriptions/${missingId}`)) {
          return Response.json({ error: { code: "resource_missing" } }, { status: 404 });
        }
        if (url.endsWith(`/subscriptions/${subscriptionId}`) && init?.method === "GET") {
          return Response.json(incoming);
        }
        if (url.endsWith(`/invoices/${invoiceId}`)) {
          return Response.json({
            id: invoiceId,
            status: "paid",
            customer: incoming.customer,
            billing_reason: "subscription_create",
            subscription: subscriptionId,
          });
        }
        if (url.includes(`/invoices/${invoiceId}/lines?`)) {
          return Response.json({
            data: [{ id: "line_race", amount: 1000, quantity: 1, price: "price_starter_test", type: "subscription" }],
            has_more: false,
          });
        }
        if (url.includes("/prices/")) {
          const priceId = url.split("/prices/")[1];
          return Response.json({
            id: priceId,
            active: true,
            product: `prod_${priceId}`,
            unit_amount: priceId === "price_starter_test" ? 1000 : priceId === "price_pro_test" ? 4000 : 5000,
            currency: "usd",
            recurring: { interval: "month", interval_count: 1 },
          });
        }
        throw new Error(`Unexpected Stripe request: ${init?.method ?? "GET"} ${url}`);
      }));

      // Hold all first attempts until every handler has read the same state.
      // The real OrgDO then serializes writes and its real ledger deduplicates.
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      let arrivals = 0;
      let conflicts = 0;
      const firstExpectations: unknown[] = [];
      const guardedStub = {
        getInfo: () => orgStub.getInfo(),
        getSubscriptionInvoiceGrant: (id: string) => orgStub.getSubscriptionInvoiceGrant(id),
        applySubscriptionInvoiceGrant: (...args: Parameters<typeof orgStub.applySubscriptionInvoiceGrant>) => orgStub.applySubscriptionInvoiceGrant(...args),
        syncSubscriptionBillingState: async (...args: Parameters<typeof orgStub.syncSubscriptionBillingState>) => {
          if (arrivals < 3) {
            firstExpectations.push(args[2]);
            arrivals += 1;
            if (arrivals === 3) release();
            await barrier;
          }
          const result = await orgStub.syncSubscriptionBillingState(...args);
          if (result?.subscriptionChanged) conflicts += 1;
          return result;
        },
      };
      const envOverrides = {
        ORG: {
          idFromName: (name: string) => testEnv.ORG.idFromName(name),
          get: () => guardedStub,
        } as unknown as Env["ORG"],
        STRIPE_STARTER_PRICE_ID: "price_starter_test",
        STRIPE_PRO_PRICE_ID: "price_pro_test",
        STRIPE_TEAM_PRICE_ID: "price_team_test",
      };
      const responses = await Promise.all([
        sendSubscriptionEvent({ type: "customer.subscription.created", object: incoming, envOverrides }),
        sendWebhook({ eventType: "invoice.paid", secret: "whsec_current", invoiceId, envOverrides }),
        sendWebhook({ eventType: "invoice.payment_succeeded", secret: "whsec_current", invoiceId, envOverrides }),
      ]);

      expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
      expect(firstExpectations).toEqual(Array.from({ length: 3 }, () => ({
        id: initial?.billing_subscription_id ?? null,
        status: initial?.billing_subscription_status ?? null,
        subscriptionId,
      })));
      expect(conflicts).toBe(scenario === "missing current subscription" ? 0 : 2);
      await expect(orgStub.getInfo()).resolves.toMatchObject({
        billing_status: "active",
        billing_subscription_id: subscriptionId,
        billing_credit_grant_total_cents: 1000,
        billing_last_included_credit_invoice_id: invoiceId,
      });
      await expect(orgStub.getSubscriptionInvoiceGrant(invoiceId)).resolves.toMatchObject({
        amount_cents: 1000,
        source: "initial",
      });
    },
  );

  it("ignores an old subscription deletion and its replay after an upgrade", async () => {
    const { org, orgStub, subscriptionId } = await activeStarterOrg();
    await orgStub.updateBillingState({
      billing_credit_purchase_total_cents: 1700,
      billing_credit_grant_total_cents: 2100,
    },
    await doCap("OrgDO.updateBillingState"),);
    const before = await orgStub.getInfo();
    const oldId = `sub_old_${crypto.randomUUID()}`;
    const oldSubscription = subscription(org.id, oldId, "canceled");
    const fetchMock = stubStripe(oldSubscription);
    const { writeDataPoint, envOverrides } = observabilityCapture();
    const eventId = `evt_replayed_${crypto.randomUUID()}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await sendSubscriptionEvent({
        type: "customer.subscription.deleted",
        object: oldSubscription,
        eventId,
        envOverrides,
      });
      expect(response.status).toBe(200);
      await expect(orgStub.getInfo()).resolves.toEqual(before);
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expectIgnoredEvent(writeDataPoint, {
      orgId: org.id,
      eventType: "customer.subscription.deleted",
      incomingId: oldId,
      currentId: subscriptionId,
      reason: "non_current_terminal",
    });
    expect(writeDataPoint.mock.calls.filter(([point]) => point.blobs[0] === "stripe_subscription_event_ignored")).toHaveLength(2);
    expect(writeDataPoint.mock.calls.filter(([point]) => point.blobs[0] === "stripe_subscription_event").every(([point]) => point.blobs[4] === "ignored")).toBe(true);
  });

  it.each([
    ["customer.subscription.updated", "canceled", "canceled"],
    ["customer.subscription.updated", "incomplete_expired", "incomplete_expired"],
    ["customer.subscription.updated", "unpaid", "unpaid"],
    ["customer.subscription.updated", "past_due", "past_due"],
    ["customer.subscription.deleted", "canceled", "active"],
    ["customer.subscription.updated", "past_due", "active"],
  ])("ignores non-current %s with payload %s and live status %s", async (eventType, payloadStatus, liveStatus) => {
    const { org, orgStub, subscriptionId } = await activeStarterOrg();
    const before = await orgStub.getInfo();
    const oldId = `sub_old_${crypto.randomUUID()}`;
    const fetchMock = stubStripe(subscription(org.id, oldId, liveStatus));
    const { writeDataPoint, envOverrides } = observabilityCapture();

    const response = await sendSubscriptionEvent({
      type: eventType,
      object: subscription(org.id, oldId, payloadStatus),
      envOverrides,
    });

    expect(response.status).toBe(200);
    await expect(orgStub.getInfo()).resolves.toEqual(before);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectIgnoredEvent(writeDataPoint, {
      orgId: org.id, eventType, incomingId: oldId, currentId: subscriptionId,
      reason: "non_current_terminal",
    });
  });

  it.each(["active", "trialing"])("ignores an out-of-order %s update from an older subscription", async (status) => {
    const { org, orgStub, subscriptionId } = await activeStarterOrg();
    const before = await orgStub.getInfo();
    const oldId = `sub_old_${crypto.randomUUID()}`;
    const old = subscription(org.id, oldId, status, 1_790_000_000);
    stubStripe(old, {
      [subscriptionId]: subscription(org.id, subscriptionId, "active", 1_790_000_100),
    });
    const { writeDataPoint, envOverrides } = observabilityCapture();

    const response = await sendSubscriptionEvent({
      type: "customer.subscription.updated", object: old, envOverrides,
    });

    expect(response.status).toBe(200);
    await expect(orgStub.getInfo()).resolves.toEqual(before);
    expectIgnoredEvent(writeDataPoint, {
      orgId: org.id, eventType: "customer.subscription.updated", incomingId: oldId,
      currentId: subscriptionId, reason: "subscription_not_newer",
    });
  });

  it.each(["active", "trialing"])("makes a newer %s subscription current", async (status) => {
    const { org, orgStub, subscriptionId } = await activeStarterOrg();
    const newId = `sub_new_${crypto.randomUUID()}`;
    const incoming = subscription(org.id, newId, status, 1_790_000_100);
    stubStripe(incoming, {
      [subscriptionId]: subscription(org.id, subscriptionId, "active", 1_790_000_000),
    });

    const response = await sendSubscriptionEvent({
      type: "customer.subscription.created", object: incoming,
    });

    expect(response.status).toBe(200);
    await expect(orgStub.getInfo()).resolves.toMatchObject({
      billing_status: status,
      billing_plan: "starter",
      billing_subscription_id: newId,
      billing_subscription_status: status,
    });
  });

  it.each(["canceled", "incomplete_expired", "unpaid", "past_due"])("makes an active subscription current when the prior one is %s", async (status) => {
    const { org, orgStub, subscriptionId } = await activeStarterOrg();
    const newId = `sub_new_${crypto.randomUUID()}`;
    const incoming = subscription(org.id, newId, "active", 1_790_000_000);
    stubStripe(incoming, {
      [subscriptionId]: subscription(org.id, subscriptionId, status, 1_790_000_100),
    });

    const response = await sendSubscriptionEvent({
      type: "customer.subscription.updated", object: incoming,
    });

    expect(response.status).toBe(200);
    await expect(orgStub.getInfo()).resolves.toMatchObject({
      billing_status: "active",
      billing_subscription_id: newId,
      billing_subscription_status: "active",
    });
  });

  it("applies Stripe's live state, so a late updated{active} after deleted does not re-open access", async () => {
    const { org, orgStub, subscriptionId } = await activeStarterOrg();
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = stubStripe(subscription(org.id, subscriptionId, "canceled"));

    const response = await sendSubscriptionEvent({ type: "customer.subscription.updated", object: subscription(org.id, subscriptionId, "active") });

    expect(response.status).toBe(200);
    expect(fetchMock.mock.calls.some(([input]) => String(input instanceof Request ? input.url : input).endsWith(`/subscriptions/${subscriptionId}`))).toBe(true);
    const info = await orgStub.getInfo();
    expect(info?.billing_status).toBe("inactive");
    expect(info?.billing_subscription_id).toBeNull();
    expect(consoleWarn).toHaveBeenCalledWith(
      "[billing] subscription webhook payload was stale; applied live state",
      expect.objectContaining({ eventStatus: "active", liveStatus: "canceled" }),
    );
    consoleWarn.mockRestore();
  });

  it("applies a current payload as before when the live read agrees", async () => {
    const { org, orgStub, subscriptionId } = await activeStarterOrg();
    stubStripe(subscription(org.id, subscriptionId, "canceled"));

    const response = await sendSubscriptionEvent({ type: "customer.subscription.deleted", object: subscription(org.id, subscriptionId, "canceled") });

    expect(response.status).toBe(200);
    const info = await orgStub.getInfo();
    expect(info?.billing_status).toBe("inactive");
    expect(info?.billing_plan).toBe("payg");
  });

  it("accepts a terminal payload when the subscription no longer exists at Stripe, and retries any other", async () => {
    const { org, orgStub, subscriptionId } = await activeStarterOrg();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    stubStripe(new Response(JSON.stringify({ error: { code: "resource_missing" } }), { status: 404 }));

    const stale = await sendSubscriptionEvent({ type: "customer.subscription.updated", object: subscription(org.id, subscriptionId, "active") });
    expect(stale.status).toBe(500);
    expect((await orgStub.getInfo())?.billing_status).toBe("active");

    const deleted = await sendSubscriptionEvent({ type: "customer.subscription.deleted", object: subscription(org.id, subscriptionId, "canceled") });
    expect(deleted.status).toBe(200);
    expect((await orgStub.getInfo())?.billing_status).toBe("inactive");
    consoleError.mockRestore();
  });
});
