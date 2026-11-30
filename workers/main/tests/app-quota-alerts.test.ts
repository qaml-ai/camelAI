import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createOrg, createUser, type TestEnv } from "./test-helpers";
import {
  evaluateAppQuotaHealth,
  handleAppQuotaAlertsCron,
  ORG_QUOTA_ALERT_KV_PREFIX,
  QUOTA_EMAIL_SENT_KV_PREFIX,
  readOrgQuotaAlertSummary,
  resolveAppQuotaAlertTier,
} from "../src/app-quota-alerts";
import type { Env } from "../src/types";

const testEmail = () =>
  `quota-alert-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

describe("hosted app quota alerts & email notifications", () => {
  const testEnv = env as unknown as TestEnv;

  it("preserves alert metadata's Free fallback independently of dispatcher admission", () => {
    for (const tier of [undefined, "", "free", "FREE", " pro", "future-plan"]) {
      expect(resolveAppQuotaAlertTier(tier)).toBe("free");
    }
    for (const tier of ["starter", "pro", "enterprise", "exempt"] as const) {
      expect(resolveAppQuotaAlertTier(tier)).toBe(tier);
    }
  });

  it("never evaluates an app as near or at a customer-facing limit (shard caps are reference data)", () => {
    for (const tier of ["free", "starter", "pro", "enterprise", "exempt"] as const) {
      expect(
        evaluateAppQuotaHealth(
          { maxDbSizeBytes: 9 * 1024 * 1024 * 1024, rowsWritten: 50_000_000, quotaTrips: 3 },
          tier,
        ),
      ).toMatchObject({ status: "ok" });
    }
  });

  it("sends no customer quota emails and writes no KV alert even when AE shows trips and heavy usage", async () => {
    const ownerEmail = testEmail();
    const { userId: ownerId } = await createUser(
      testEnv,
      ownerEmail,
      "password",
      "Alert Owner",
    );
    const { org } = await createOrg(testEnv, "Alert Test Org", ownerId, {
      billingPlan: "payg",
    });
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    await orgStub.registerWorkerScript("pdf-tool", "ws-1", ownerId, false);
    const dispatchName = `pdf-tool--${org.slug}`;
    await testEnv.APP_KV.put(
      `script:${dispatchName}`,
      JSON.stringify({
        org_id: org.id,
        org_slug: org.slug,
        is_public: false,
        runtime_mode: "dynamic",
        quota_tier: "free",
      }),
    );

    const sentEmails: Array<{ to: string; subject: string }> = [];
    const mockEmailBinding = {
      send: vi.fn(async (msg: { to: string | string[]; subject?: string }) => {
        sentEmails.push({
          to: Array.isArray(msg.to) ? msg.to[0] : msg.to,
          subject: msg.subject ?? "",
        });
        return { messageId: `msg_${sentEmails.length}` };
      }),
    };

    const mockAeFetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      // Alert generation must consume enforcement-only trips, even with
      // advisory trip and quota-abort records in the same source dataset.
      expect(String(init?.body)).toContain("blob3 = 'quota_trip' AND blob6 = 'enforced'");
      expect(String(init?.body)).not.toContain("sum(double6 * _sample_interval)");
      expect(String(init?.body)).toContain("if(blob3 != 'quota_trip', double2 * _sample_interval, 0)");
      return Response.json({
        data: [
          {
            dispatchScriptName: dispatchName,
            orgId: org.id,
            quotaTier: "free",
            httpRequests: 50,
            assetRequests: 10,
            doEvents: 25,
            rowsRead: 500_000,
            rowsWritten: 120_000,
            totalDurationMs: 2_000,
            maxDbSizeBytes: 520 * 1024 * 1024,
            quotaTrips: 4,
            lazyMigrationHits: 0,
          },
        ],
      });
    });

    const cronEnv = {
      ...testEnv,
      CF_ACCOUNT_ID: "acc_test",
      CF_API_TOKEN: "tok_test",
      CF_DISPATCH_NAMESPACE: "chiridion-platform",
      WORKER_BASE_URL: "https://camelai.dev",
      EMAIL_FROM_ADDRESS: "no-reply@mail.camelai.com",
      EMAIL: mockEmailBinding,
    } as unknown as Env;

    const run1 = await handleAppQuotaAlertsCron(cronEnv, Date.now(), {
      force: true,
      fetcher: mockAeFetcher as unknown as typeof fetch,
    });
    expect(run1).toMatchObject({ alertsWritten: 0, emailsSent: 0 });
    expect(sentEmails).toHaveLength(0);
    expect(await readOrgQuotaAlertSummary(testEnv.APP_KV, org.id)).toBeNull();
    expect(
      await testEnv.APP_KV.get(`${QUOTA_EMAIL_SENT_KV_PREFIX}${org.id}:${dispatchName}:limit_hit`),
    ).toBeNull();
    expect(await testEnv.APP_KV.get(`${ORG_QUOTA_ALERT_KV_PREFIX}${org.id}`)).toBeNull();
  });
});
