import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createOrg, createUser, type TestEnv } from "./test-helpers";
import {
  evaluateAppQuotaHealth,
  handleAppQuotaAlertsCron,
  ORG_QUOTA_ALERT_KV_PREFIX,
  QUOTA_EMAIL_SENT_KV_PREFIX,
  readOrgQuotaAlertSummary,
} from "../src/app-quota-alerts";
import type { Env } from "../src/types";

const testEmail = () =>
  `quota-alert-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

describe("hosted app quota alerts & email notifications", () => {
  const testEnv = env as unknown as TestEnv;

  // Skipped: app quota enforcement is off (APP_QUOTA_ENFORCEMENT = false in quota-policy.ts, 2026-11-29), so no limit alerts are sent. Re-enable with it.
  it.skip("evaluates app health across free, starter, pro, enterprise, and exempt tiers", () => {
    // 410 MiB is >= 80% of 500 MiB Free -> near_limit
    expect(
      evaluateAppQuotaHealth(
        { maxDbSizeBytes: 410 * 1024 * 1024, rowsWritten: 100, quotaTrips: 0 },
        "free",
      ),
    ).toMatchObject({ status: "near_limit", dbPercent: 82 });

    // Same 410 MiB on Starter (1 GiB cap) -> ok (40%)
    expect(
      evaluateAppQuotaHealth(
        { maxDbSizeBytes: 410 * 1024 * 1024, rowsWritten: 100, quotaTrips: 0 },
        "starter",
      ),
    ).toMatchObject({ status: "ok", dbPercent: 40 });

    // 85k writes on Free (100k cap) -> near_limit
    expect(
      evaluateAppQuotaHealth(
        { maxDbSizeBytes: 10 * 1024 * 1024, rowsWritten: 85_000, quotaTrips: 0 },
        "free",
      ),
    ).toMatchObject({ status: "near_limit", writesPercent: 85 });

    // Any quotaTrips > 0 -> limit_hit
    expect(
      evaluateAppQuotaHealth(
        { maxDbSizeBytes: 10 * 1024 * 1024, rowsWritten: 5_000, quotaTrips: 3 },
        "free",
      ),
    ).toMatchObject({ status: "limit_hit" });

    // Exempt tier never alerts
    expect(
      evaluateAppQuotaHealth(
        { maxDbSizeBytes: 9 * 1024 * 1024 * 1024, rowsWritten: 50_000_000, quotaTrips: 1 },
        "exempt",
      ),
    ).toMatchObject({ status: "ok" });
  });

  // Skipped: app quota enforcement is off (APP_QUOTA_ENFORCEMENT = false in quota-policy.ts, 2026-11-29), so no limit alerts are sent. Re-enable with it.
  it.skip("writes KV alert summary, emails org admins once per cooldown, ignores stale trips after upgrade, and clears KV alert on upgrade", async () => {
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

    const mockAeFetcher = vi.fn(async () =>
      Response.json({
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
      }),
    );

    const cronEnv = {
      ...testEnv,
      CF_ACCOUNT_ID: "acc_test",
      CF_API_TOKEN: "tok_test",
      CF_DISPATCH_NAMESPACE: "chiridion-platform",
      WORKER_BASE_URL: "https://camelai.dev",
      EMAIL_FROM_ADDRESS: "no-reply@mail.camelai.com",
      EMAIL: mockEmailBinding,
    } as unknown as Env;

    // 1. First run writes KV alert summary and emails org admin
    const run1 = await handleAppQuotaAlertsCron(cronEnv, Date.now(), {
      force: true,
      fetcher: mockAeFetcher as unknown as typeof fetch,
    });
    expect(run1).toEqual({
      orgsEvaluated: 1,
      alertsWritten: 1,
      emailsSent: 1,
    });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].to).toBe(ownerEmail);
    expect(sentEmails[0].subject).toContain("pdf-tool");
    expect(sentEmails[0].subject).toContain("hit its Free limit");

    const kvSummary = await readOrgQuotaAlertSummary(testEnv.APP_KV, org.id);
    expect(kvSummary?.trippedApps).toHaveLength(1);
    expect(kvSummary?.trippedApps[0]).toMatchObject({
      scriptName: "pdf-tool",
      status: "limit_hit",
      quotaTrips: 4,
    });

    // Dedupe keys are recorded for both limit_hit and near_limit
    expect(
      await testEnv.APP_KV.get(`${QUOTA_EMAIL_SENT_KV_PREFIX}${org.id}:${dispatchName}:limit_hit`),
    ).toBeTruthy();
    expect(
      await testEnv.APP_KV.get(`${QUOTA_EMAIL_SENT_KV_PREFIX}${org.id}:${dispatchName}:near_limit`),
    ).toBeTruthy();

    // 2. Second run inside cooldown keeps KV summary fresh but sends 0 duplicate emails
    const run2 = await handleAppQuotaAlertsCron(cronEnv, Date.now(), {
      force: true,
      fetcher: mockAeFetcher as unknown as typeof fetch,
    });
    expect(run2).toEqual({
      orgsEvaluated: 1,
      alertsWritten: 1,
      emailsSent: 0,
    });
    expect(sentEmails).toHaveLength(1);

    // 3. Upgrading the org immediately clears the KV alert summary
    await orgStub.updateBillingState({
      billing_plan: "pro",
      billing_status: "active",
    });
    expect(await testEnv.APP_KV.get(`${ORG_QUOTA_ALERT_KV_PREFIX}${org.id}`)).toBeNull();

    // 4. Subsequent cron run seeing stale Free-tier AE rows from earlier in the 24h window
    //    does NOT re-alert because the app is now on Pro (4 GiB cap, 2M writes/day).
    const run3 = await handleAppQuotaAlertsCron(cronEnv, Date.now(), {
      force: true,
      fetcher: mockAeFetcher as unknown as typeof fetch,
    });
    expect(run3).toEqual({
      orgsEvaluated: 1,
      alertsWritten: 0,
      emailsSent: 0,
    });
    expect(await testEnv.APP_KV.get(`${ORG_QUOTA_ALERT_KV_PREFIX}${org.id}`)).toBeNull();
  });
});
