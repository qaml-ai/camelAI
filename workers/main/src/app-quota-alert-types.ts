/**
 * Client-safe types and pure evaluation/formatting helpers for hosted app
 * quota health and alert summaries.
 */

import type { AppQuotaTier } from "./dynamic-worker-registry";
import { quotaLimitsForTier } from "../../dispatcher/src/dynamic/quota-policy";

export const ORG_QUOTA_ALERT_KV_PREFIX = "quota_alert_org:";
export const QUOTA_EMAIL_SENT_KV_PREFIX = "quota_email_sent:";
export const NEAR_LIMIT_PERCENT_THRESHOLD = 80;

export interface OrgAppQuotaAlertApp {
  scriptName: string;
  dispatchScriptName: string;
  status: "limit_hit" | "near_limit";
  dbSizeBytes: number;
  dbCapBytes: number;
  dbPercent: number;
  rowsWritten: number;
  rowsWrittenCap: number;
  writesPercent: number;
  quotaTrips: number;
  /** Owner-facing line naming the limit that was enforced, its usage and reset (limit_hit only). */
  limitSummary?: string;
}

export interface OrgAppQuotaAlertSummary {
  orgId: string;
  tier: AppQuotaTier;
  updatedAt: number;
  trippedApps: OrgAppQuotaAlertApp[];
  nearLimitApps: OrgAppQuotaAlertApp[];
}

export interface AppQuotaEvaluation {
  status: "ok" | "near_limit" | "limit_hit";
  dbCapBytes: number;
  dbPercent: number;
  rowsWrittenCap: number;
  writesPercent: number;
}

export function resolveAppUsageDataset(
  env: { CF_DISPATCH_NAMESPACE?: string },
): string | null {
  const ns = env.CF_DISPATCH_NAMESPACE?.trim().toLowerCase();
  if (ns === "chiridion-platform") return "chiridion_app_usage_prod";
  if (ns === "chiridion-platform-staging") return "chiridion_app_usage_staging";
  if (ns === "chiridion-platform-evals") return "chiridion_app_usage_evals";
  return null;
}

export function quotaTierDisplayLabel(tier: AppQuotaTier): string {
  if (tier === "starter") return "Starter";
  if (tier === "pro") return "Pro";
  if (tier === "enterprise") return "Enterprise";
  if (tier === "exempt") return "Exempt";
  return "Free";
}

/** Alert metadata keeps its existing Free fallback; dispatcher admission is stricter. */
export function resolveAppQuotaAlertTier(tier: string | undefined): AppQuotaTier {
  if (tier === "starter" || tier === "pro" || tier === "enterprise" || tier === "exempt") {
    return tier;
  }
  return "free";
}

export function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 * 1024 ? 0 : 1)} GB`;
  }
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function formatCountShort(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
  return String(Math.round(count));
}

export function extractShortScriptName(dispatchScriptName: string): string {
  const sepIdx = dispatchScriptName.lastIndexOf("--");
  return sepIdx > 0 ? dispatchScriptName.slice(0, sepIdx) : dispatchScriptName;
}

export function evaluateAppQuotaHealth(
  usage: { maxDbSizeBytes: number; rowsWritten: number; quotaTrips: number },
  tier: AppQuotaTier,
): AppQuotaEvaluation {
  const limits = quotaLimitsForTier(tier);
  if (!limits) {
    return {
      status: "ok",
      dbCapBytes: 0,
      dbPercent: 0,
      rowsWrittenCap: 0,
      writesPercent: 0,
    };
  }

  const dbCapBytes = limits.maxDbSizeBytes;
  const rowsWrittenCap = limits.maxRowsWrittenPerDay;
  const dbPercent =
    dbCapBytes > 0 ? Math.min(999, Math.round((usage.maxDbSizeBytes / dbCapBytes) * 100)) : 0;
  const writesPercent =
    rowsWrittenCap > 0 ? Math.min(999, Math.round((usage.rowsWritten / rowsWrittenCap) * 100)) : 0;

  if (usage.quotaTrips > 0) {
    return {
      status: "limit_hit",
      dbCapBytes,
      dbPercent,
      rowsWrittenCap,
      writesPercent,
    };
  }

  // Only emit proactive near-limit warnings on self-serve upgradeable tiers.
  if (
    (tier === "free" || tier === "starter" || tier === "pro") &&
    (dbPercent >= NEAR_LIMIT_PERCENT_THRESHOLD ||
      writesPercent >= NEAR_LIMIT_PERCENT_THRESHOLD)
  ) {
    return {
      status: "near_limit",
      dbCapBytes,
      dbPercent,
      rowsWrittenCap,
      writesPercent,
    };
  }

  return {
    status: "ok",
    dbCapBytes,
    dbPercent,
    rowsWrittenCap,
    writesPercent,
  };
}

/** One line for the dashboard and email: which limit, how far, when it resets. */
export function describeEnforcedLimit(limit: string, observed: number, cap: number): string {
  const hours = (ms: number) => `${(ms / 3_600_000).toFixed(1)} h`;
  switch (limit) {
    case "active_hours":
      return `Always-on limit: ${hours(observed)} of ${hours(cap)} Durable Object awake time today. Its Durable Objects are paused until 00:00 UTC.`;
    case "daily_rows_written":
      return `Daily database write limit: ${formatCountShort(observed)} of ${formatCountShort(cap)} rows. Resets at 00:00 UTC.`;
    case "daily_rows_read":
      return `Daily database read limit: ${formatCountShort(observed)} of ${formatCountShort(cap)} rows. Resets at 00:00 UTC.`;
    case "db_size_bytes":
      return `Database storage limit: ${formatBytesShort(observed)} of ${formatBytesShort(cap)}. Free up space to resume writes.`;
    case "subrequests":
      return `Outbound request limit: ${formatCountShort(observed)} of ${formatCountShort(cap)} in one request.`;
    case "usage_guard":
      return "Paused by the usage guard for very high database usage. Redeploy the app to resume it.";
    default:
      return `Limit reached: ${limit}.`;
  }
}
