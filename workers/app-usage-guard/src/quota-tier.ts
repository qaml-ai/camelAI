import type { AppQuotaTier } from "../../main/src/dynamic-worker-registry.js";

/**
 * Preserve the usage guard's original Free fallback for registry metadata.
 * Dispatcher tier gates intentionally use a different, fail-open policy.
 */
export function resolveUsageGuardQuotaTier(tier: string | undefined): AppQuotaTier {
  if (tier === "starter" || tier === "pro" || tier === "enterprise" || tier === "exempt") {
    return tier;
  }
  return "free";
}
