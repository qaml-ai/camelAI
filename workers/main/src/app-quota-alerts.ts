/**
 * Periodic fleet-wide hosted app quota monitoring, KV alert summaries, and
 * non-spammy admin email notifications (`near_limit` >=80% and `limit_hit`).
 *
 * Designed to make ONE account-wide Analytics Engine query every 15 minutes
 * (zero per-page-load API overhead) and write lightweight per-org alert
 * summaries to `APP_KV` so the main app layout/sidebar renders alerts in <2ms.
 */

import type { Env } from "./types";
import {
  queryDynamicAppUsage,
  type DynamicAppUsageSummary,
} from "./dynamic-usage-analytics";
import {
  orgBillingToQuotaTier,
  type AppQuotaTier,
} from "./dynamic-worker-registry";
import {
  describeEnforcedLimit,
  evaluateAppQuotaHealth,
  extractShortScriptName,
  formatBytesShort,
  formatCountShort,
  ORG_QUOTA_ALERT_KV_PREFIX,
  QUOTA_EMAIL_SENT_KV_PREFIX,
  quotaTierDisplayLabel,
  resolveAppQuotaAlertTier,
  resolveAppUsageDataset,
  type AppQuotaEvaluation,
  type OrgAppQuotaAlertApp,
  type OrgAppQuotaAlertSummary,
} from "./app-quota-alert-types";
import { sendAppQuotaAlertEmail } from "../../../src/lib/email.server";
import type { AppQuotaAlertEmailItem } from "../../../src/lib/email/templates/app-quota-alert-email";
import { isSelfhostRuntime } from "../../../src/lib/selfhost-runtime";

export {
  describeEnforcedLimit,
  evaluateAppQuotaHealth,
  extractShortScriptName,
  formatBytesShort,
  formatCountShort,
  ORG_QUOTA_ALERT_KV_PREFIX,
  QUOTA_EMAIL_SENT_KV_PREFIX,
  quotaTierDisplayLabel,
  resolveAppQuotaAlertTier,
  resolveAppUsageDataset,
  type AppQuotaEvaluation,
  type OrgAppQuotaAlertApp,
  type OrgAppQuotaAlertSummary,
};

const ALERT_SUMMARY_TTL_SECONDS = 2 * 60 * 60; // 2 hours
const LIMIT_HIT_EMAIL_COOLDOWN_SECONDS = 24 * 60 * 60; // 24 hours
const NEAR_LIMIT_EMAIL_COOLDOWN_SECONDS = 72 * 60 * 60; // 72 hours
const MAX_ADMIN_RECIPIENTS_PER_ORG = 5;

export async function readOrgQuotaAlertSummary(
  kv: KVNamespace | undefined,
  orgId: string,
): Promise<OrgAppQuotaAlertSummary | null> {
  if (!kv || !orgId) return null;
  try {
    const raw = await kv.get(`${ORG_QUOTA_ALERT_KV_PREFIX}${orgId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OrgAppQuotaAlertSummary;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      (!Array.isArray(parsed.trippedApps) && !Array.isArray(parsed.nearLimitApps))
    ) {
      return null;
    }
    if (
      (parsed.trippedApps?.length ?? 0) === 0 &&
      (parsed.nearLimitApps?.length ?? 0) === 0
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function handleAppQuotaAlertsCron(
  env: Env,
  scheduledTime: number = Date.now(),
  options: {
    force?: boolean;
    fetcher?: typeof fetch;
  } = {},
): Promise<{
  orgsEvaluated: number;
  alertsWritten: number;
  emailsSent: number;
}> {
  // Run once every 15 minutes (00, 15, 30, 45) to keep overhead near zero.
  if (!options.force && new Date(scheduledTime).getUTCMinutes() % 15 !== 0) {
    return { orgsEvaluated: 0, alertsWritten: 0, emailsSent: 0 };
  }

  if (isSelfhostRuntime(env)) {
    return { orgsEvaluated: 0, alertsWritten: 0, emailsSent: 0 };
  }

  const dataset = resolveAppUsageDataset(env);
  if (!dataset || !env.CF_ACCOUNT_ID || !env.CF_API_TOKEN || !env.APP_KV) {
    return { orgsEvaluated: 0, alertsWritten: 0, emailsSent: 0 };
  }

  // The shared rollup counts only quota_trip records marked blob6='enforced'.
  // would_block observations must never become customer limit-hit alerts.
  const rows = await queryDynamicAppUsage(
    {
      accountId: env.CF_ACCOUNT_ID,
      apiToken: env.CF_API_TOKEN,
      dataset,
      fetcher: options.fetcher,
    },
    { windowHours: 24, limit: 500 },
  );

  // Group candidate rows by orgId where an app either tripped or is near cap on its observed tier.
  const byOrg = new Map<string, DynamicAppUsageSummary[]>();
  for (const row of rows) {
    if (!row.orgId || !row.dispatchScriptName) continue;
    const observedTier = resolveAppQuotaAlertTier(row.quotaTier);
    const preliminary = evaluateAppQuotaHealth(row, observedTier);
    if (preliminary.status === "ok") continue;
    const list = byOrg.get(row.orgId) ?? [];
    list.push(row);
    byOrg.set(row.orgId, list);
  }

  let alertsWritten = 0;
  let emailsSent = 0;
  const baseUrl = (env.WORKER_BASE_URL?.trim() || "https://camelai.dev").replace(/\/+$/, "");
  const upgradeUrl = `${baseUrl}/settings/organization/billing`;
  const appsUrl = `${baseUrl}/apps`;
  const canSendEmail = Boolean(env.EMAIL && env.EMAIL_FROM_ADDRESS?.trim());

  for (const [orgId, orgRows] of byOrg.entries()) {
    try {
      const orgStub = env.ORG.get(env.ORG.idFromName(orgId));
      const orgInfo = await orgStub.getInfo();
      if (!orgInfo || orgInfo.archived) continue;

      const effectiveTier = orgBillingToQuotaTier(
        orgInfo.billing_plan,
        orgInfo.billing_status,
      );
      if (effectiveTier === "enterprise" || effectiveTier === "exempt") {
        await env.APP_KV.delete(`${ORG_QUOTA_ALERT_KV_PREFIX}${orgId}`);
        continue;
      }

      const trippedApps: OrgAppQuotaAlertApp[] = [];
      const nearLimitApps: OrgAppQuotaAlertApp[] = [];

      for (const row of orgRows) {
        // Check if this specific app has an explicit exempt/override tier in APP_KV.
        let appTier: AppQuotaTier = effectiveTier;
        const kvRaw = await env.APP_KV.get(`script:${row.dispatchScriptName}`);
        if (kvRaw) {
          try {
            const parsed = JSON.parse(kvRaw) as { quota_tier?: string };
            if (parsed.quota_tier === "exempt") continue;
            if (parsed.quota_tier) {
              appTier = resolveAppQuotaAlertTier(parsed.quota_tier);
            }
          } catch {
            // Fall back to org tier.
          }
        }

        // If org/app was already upgraded above the tier that tripped earlier in the 24h window,
        // ignore stale lower-tier trips so upgraded customers don't get false alerts.
        const observedTier = resolveAppQuotaAlertTier(row.quotaTier);
        const tierRank: Record<AppQuotaTier, number> = {
          free: 0,
          starter: 1,
          pro: 2,
          enterprise: 3,
          exempt: 4,
        };
        const adjustedRow =
          tierRank[appTier] > tierRank[observedTier]
            ? { ...row, quotaTrips: 0 }
            : row;

        const evalResult = evaluateAppQuotaHealth(adjustedRow, appTier);
        if (evalResult.status === "ok") continue;

        const item: OrgAppQuotaAlertApp = {
          scriptName: extractShortScriptName(row.dispatchScriptName),
          dispatchScriptName: row.dispatchScriptName,
          status: evalResult.status,
          dbSizeBytes: row.maxDbSizeBytes,
          dbCapBytes: evalResult.dbCapBytes,
          dbPercent: evalResult.dbPercent,
          rowsWritten: row.rowsWritten,
          rowsWrittenCap: evalResult.rowsWrittenCap,
          writesPercent: evalResult.writesPercent,
          quotaTrips: adjustedRow.quotaTrips,
          ...(evalResult.status === "limit_hit" && row.lastLimit
            ? { limitSummary: describeEnforcedLimit(row.lastLimit, row.lastLimitObserved, row.lastLimitCap) }
            : {}),
        };

        if (evalResult.status === "limit_hit") {
          trippedApps.push(item);
        } else {
          nearLimitApps.push(item);
        }
      }

      if (trippedApps.length === 0 && nearLimitApps.length === 0) {
        await env.APP_KV.delete(`${ORG_QUOTA_ALERT_KV_PREFIX}${orgId}`);
        continue;
      }

      const summary: OrgAppQuotaAlertSummary = {
        orgId,
        tier: effectiveTier,
        updatedAt: scheduledTime,
        trippedApps,
        nearLimitApps,
      };
      await env.APP_KV.put(
        `${ORG_QUOTA_ALERT_KV_PREFIX}${orgId}`,
        JSON.stringify(summary),
        { expirationTtl: ALERT_SUMMARY_TTL_SECONDS },
      );
      alertsWritten += 1;

      if (!canSendEmail) continue;

      // Filter to apps whose email cooldown has elapsed.
      const appsToEmail: OrgAppQuotaAlertApp[] = [];
      for (const app of [...trippedApps, ...nearLimitApps]) {
        const dedupeKey = `${QUOTA_EMAIL_SENT_KV_PREFIX}${orgId}:${app.dispatchScriptName}:${app.status}`;
        const alreadySent = await env.APP_KV.get(dedupeKey);
        if (!alreadySent) {
          appsToEmail.push(app);
        }
      }
      if (appsToEmail.length === 0) continue;

      const members = await orgStub.getMembers();
      const adminIds = members
        .filter((m) => m.role === "owner" || m.role === "admin")
        .map((m) => m.user_id)
        .slice(0, MAX_ADMIN_RECIPIENTS_PER_ORG);

      const adminEmails = new Set<string>();
      for (const userId of adminIds) {
        try {
          const userInfo = await env.USER.get(env.USER.idFromName(userId)).getProfile();
          const email = userInfo?.email?.trim().toLowerCase();
          if (email && email.includes("@")) {
            adminEmails.add(email);
          }
        } catch {
          // Skip unreadable user records.
        }
      }
      if (adminEmails.size === 0) continue;

      const severity: "limit_hit" | "near_limit" = appsToEmail.some(
        (a) => a.status === "limit_hit",
      )
        ? "limit_hit"
        : "near_limit";
      const tierLabel = quotaTierDisplayLabel(effectiveTier);
      const emailItems: AppQuotaAlertEmailItem[] = appsToEmail.map((app) => ({
        scriptName: app.scriptName,
        status: app.status,
        dbSizeLabel: formatBytesShort(app.dbSizeBytes),
        dbCapLabel: formatBytesShort(app.dbCapBytes),
        dbPercent: app.dbPercent,
        rowsWrittenLabel: formatCountShort(app.rowsWritten),
        rowsWrittenCapLabel: formatCountShort(app.rowsWrittenCap),
        quotaTrips: app.quotaTrips,
        ...(app.limitSummary ? { limitSummary: app.limitSummary } : {}),
      }));

      let orgEmailDelivered = false;
      for (const to of adminEmails) {
        const res = await sendAppQuotaAlertEmail({
          env,
          to,
          orgName: orgInfo.name,
          tierLabel,
          severity,
          apps: emailItems,
          upgradeUrl,
          appsUrl,
        });
        if (res.status === "sent") {
          orgEmailDelivered = true;
          emailsSent += 1;
        }
      }

      if (orgEmailDelivered) {
        for (const app of appsToEmail) {
          const ttl =
            app.status === "limit_hit"
              ? LIMIT_HIT_EMAIL_COOLDOWN_SECONDS
              : NEAR_LIMIT_EMAIL_COOLDOWN_SECONDS;
          await env.APP_KV.put(
            `${QUOTA_EMAIL_SENT_KV_PREFIX}${orgId}:${app.dispatchScriptName}:${app.status}`,
            String(scheduledTime),
            { expirationTtl: ttl },
          );
          if (app.status === "limit_hit") {
            // Suppress redundant near-limit warning right after a limit_hit alert.
            await env.APP_KV.put(
              `${QUOTA_EMAIL_SENT_KV_PREFIX}${orgId}:${app.dispatchScriptName}:near_limit`,
              String(scheduledTime),
              { expirationTtl: NEAR_LIMIT_EMAIL_COOLDOWN_SECONDS },
            );
          }
        }
      }
    } catch (error) {
      console.error("[app-quota-alerts] Failed processing org", {
        orgId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    orgsEvaluated: byOrg.size,
    alertsWritten,
    emailsSent,
  };
}
