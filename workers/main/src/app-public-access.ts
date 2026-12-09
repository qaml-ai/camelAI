/**
 * Timing for the dispatcher's public-access gate (workers/dispatcher/src/public-access.ts).
 *
 * An app is served to an anonymous visitor only on an OrgDO answer that is at
 * most CONFIRMATION_TTL old, and an open anonymous stream or WebSocket is
 * rechecked every STREAM_RECHECK. So once REVOCATION_SETTLE has passed after
 * "private" is committed, no host admits a new anonymous request and every
 * anonymous connection has been cut. Callers that report "private" to a person
 * (the Apps action, the agent tool, the admin API) wait that long first.
 */

/** How long a dispatcher colo may reuse one OrgDO answer about whether an app is public. */
export const APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS = 5_000;
/** Clock skew tolerated between the machines that write and read a confirmation. */
export const APP_PUBLIC_ACCESS_CLOCK_SKEW_MS = 1_000;
/** How often an anonymously admitted stream or WebSocket re-confirms that the app is still public. */
export const APP_PUBLIC_ACCESS_STREAM_RECHECK_MS = 1_000;
/** Bound on one OrgDO visibility read; a slower answer counts as unavailable (fail closed). */
export const APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS = 2_000;
/** In the last part of a confirmation's life, a few requests refresh it in the background. */
export const APP_PUBLIC_ACCESS_EARLY_REFRESH_MS = 1_500;
/** Bound on validating a member's dispatcher session before admitting them. */
export const APP_SESSION_VALIDATION_TIMEOUT_MS = 5_000;

/** After "private" is committed, nothing admitted on an earlier answer can still be served once this has passed. */
export const APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS =
  APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS + APP_PUBLIC_ACCESS_STREAM_RECHECK_MS + APP_PUBLIC_ACCESS_CLOCK_SKEW_MS;

/** Resolves once no dispatcher can still admit a request publicly on an answer from before the change. */
export function waitForAppPublicAccessRevocation(
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  return sleep(APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS);
}
