import type { AppQuotaTier } from "../../main/src/dynamic-worker-registry.js";
import { QUOTA_LIMITS_BY_TIER } from "../../dispatcher/src/dynamic/quota-policy.js";
import { resolveUsageGuardQuotaTier } from "./quota-tier.js";
import type { ScriptUsage } from "./telemetry.js";

export const USAGE_GUARD_POLICY_VERSION = "2026-12-07-v3-protected-ceiling";

export interface UsageWindow extends ScriptUsage {
  windowMinutes: 15 | 60 | 1440;
  estimatedCostUsd: number;
  runId: string | null;
  windowEnd: number;
}

export type PolicyDecision =
  | { action: "none" }
  | { action: "warn"; reason: string; window: UsageWindow }
  | { action: "suspend"; catastrophic: boolean; reason: string; window: UsageWindow };

/** Free-tier thresholds. They are also the FLOOR for every tier and window. */
const BASE_THRESHOLDS = {
  15: { warn: 0.5, suspend: 1, catastrophic: 5 },
  60: { warn: 1, suspend: 2, catastrophic: 10 },
  1440: { warn: 2.5, suspend: 5, catastrophic: 25 },
} as const;

const BASE_RAW_WRITE_LIMIT_15M = 1_000_000;

export interface Thresholds {
  warn: number;
  suspend: number;
  catastrophic: number;
  /** Rows written in a 15 minute window that suspend regardless of cost. */
  rawWriteLimit: number;
}

/**
 * Tier-aware thresholds.
 *
 * D = the tier's daily quota priced at SQLite rates, from the dispatcher's
 * QUOTA_LIMITS_BY_TIER (the same table that enforces the quota):
 *   D = maxRowsWrittenPerDay / 1e6 * $1 + maxRowsReadPerDay / 1e6 * $0.001
 * (free $0.125, starter $0.625, pro $2.50, enterprise $12.50).
 *
 * 24 h window: warn at 1*D, suspend at 2*D, catastrophic at 10*D, each floored
 * at the free-tier value (2.5 / 5 / 25) so a tier never gets stricter than
 * today's flat policy.
 *
 * Shorter windows: the pure proportional value (24h threshold * window/1440)
 * is always below today's 15m / 60m values, so the floor would win for every
 * tier and short windows would never scale, leaving a burst inside an
 * Enterprise app's own daily limit suspendable at $1 / 15 min. So short
 * windows keep today's values as the floor and are multiplied by the same
 * factor the 24 h window got over its floor:
 *   m_level = max(1, tier24h[level] / free24h[level])
 * and rawWriteLimit (1M rows / 15 min on free) is multiplied by m_suspend.
 * Because every level has the same ratio D / 0.4, the three levels share one
 * m = max(1, D / 2.5) (free/starter/pro 1, enterprise 5).
 *
 * `exempt` has no thresholds (null): never warned or suspended.
 */
export function thresholdsFor(tier: AppQuotaTier, windowMinutes: 15 | 60 | 1440, factor = 1): Thresholds | null {
  if (tier === "exempt") return null;
  if (factor !== 1) {
    // Protected orgs (ceiling) and per-org `Nx` overrides scale every threshold.
    const base = thresholdsFor(tier, windowMinutes)!;
    return {
      warn: base.warn * factor,
      suspend: base.suspend * factor,
      catastrophic: base.catastrophic * factor,
      rawWriteLimit: base.rawWriteLimit * factor,
    };
  }
  const limits = QUOTA_LIMITS_BY_TIER[resolveUsageGuardQuotaTier(tier) as Exclude<AppQuotaTier, "exempt">];
  const dailyUsd = limits.maxRowsWrittenPerDay / 1_000_000 + limits.maxRowsReadPerDay / 1_000_000 * 0.001;
  const free24 = BASE_THRESHOLDS[1440];
  const tier24 = {
    warn: Math.max(free24.warn, dailyUsd),
    suspend: Math.max(free24.suspend, 2 * dailyUsd),
    catastrophic: Math.max(free24.catastrophic, 10 * dailyUsd),
  };
  if (windowMinutes === 1440) return { ...tier24, rawWriteLimit: Number.POSITIVE_INFINITY };
  const base = BASE_THRESHOLDS[windowMinutes];
  return {
    warn: base.warn * (tier24.warn / free24.warn),
    suspend: base.suspend * (tier24.suspend / free24.suspend),
    catastrophic: base.catastrophic * (tier24.catastrophic / free24.catastrophic),
    rawWriteLimit: windowMinutes === 15
      ? BASE_RAW_WRITE_LIMIT_15M * (tier24.suspend / free24.suspend)
      : Number.POSITIVE_INFINITY,
  };
}

export function estimatedSqliteCostUsd(usage: Pick<ScriptUsage, "rowsRead" | "rowsWritten">): number {
  return usage.rowsWritten / 1_000_000 + usage.rowsRead / 1_000_000 * 0.001;
}

export function evaluateUsage(windows: UsageWindow[], tier: AppQuotaTier = "free", factor = 1): PolicyDecision {
  if (tier === "exempt") return { action: "none" };
  let warning: UsageWindow | null = null;
  let suspension: UsageWindow | null = null;
  let catastrophic: UsageWindow | null = null;

  for (const window of windows) {
    const thresholds = thresholdsFor(tier, window.windowMinutes, factor)!;
    if (window.estimatedCostUsd >= thresholds.warn && (!warning || window.estimatedCostUsd > warning.estimatedCostUsd)) {
      warning = window;
    }
    const rawWriteLimit = window.rowsWritten >= thresholds.rawWriteLimit;
    if ((window.estimatedCostUsd >= thresholds.suspend || rawWriteLimit) && (!suspension || window.estimatedCostUsd > suspension.estimatedCostUsd)) {
      suspension = window;
    }
    if (window.estimatedCostUsd >= thresholds.catastrophic && (!catastrophic || window.estimatedCostUsd > catastrophic.estimatedCostUsd)) {
      catastrophic = window;
    }
  }

  if (catastrophic) {
    return { action: "suspend", catastrophic: true, reason: "catastrophic_sqlite_usage", window: catastrophic };
  }
  if (suspension) {
    return { action: "suspend", catastrophic: false, reason: "sustained_sqlite_usage", window: suspension };
  }
  if (warning) return { action: "warn", reason: "elevated_sqlite_usage", window: warning };
  return { action: "none" };
}
