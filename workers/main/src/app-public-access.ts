/**
 * When "private" returns after the seven-second settle, no host admits a new
 * anonymous request. Open anonymous SSE and WebSocket connections are cut
 * within about ten seconds of the change, one recheck interval after the last
 * pre-change confirmation expires.
 */

/** How long a dispatcher colo may reuse one OrgDO answer about whether an app is public. */
export const APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS = 5_000;
/** Clock skew tolerated between the machines that write and read a confirmation. */
export const APP_PUBLIC_ACCESS_CLOCK_SKEW_MS = 1_000;
/** How often an anonymously admitted stream or WebSocket re-confirms that the app is still public. */
export const APP_PUBLIC_ACCESS_STREAM_RECHECK_MS = 5_000;
/** End anonymous live connections periodically so reconnects get a fresh request budget. */
export const APP_PUBLIC_ACCESS_LIVE_CONNECTION_MAX_MS = 300_000;
/** Bound on one OrgDO visibility read; a slower answer counts as unavailable (fail closed). */
export const APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS = 2_000;
/** In the last part of a confirmation's life, a few requests refresh it in the background. */
export const APP_PUBLIC_ACCESS_EARLY_REFRESH_MS = 1_500;
/** Bound on validating a member's dispatcher session; generous, so a slow but successful check still admits. */
export const APP_SESSION_VALIDATION_TIMEOUT_MS = 15_000;

/** Wait for pre-change confirmations to expire, allowing for clock skew and a one-second margin. */
export const APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS =
  APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS + APP_PUBLIC_ACCESS_CLOCK_SKEW_MS + 1_000;

/** Resolves once no dispatcher can still admit a request publicly on an answer from before the change. */
export function waitForAppPublicAccessRevocation(
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  return sleep(APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS);
}
