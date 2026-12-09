/**
 * Dispatchers may reuse a signed OrgDO visibility check for five seconds.
 * A private save waits out that window plus clock skew so earlier public
 * confirmations have expired everywhere when the caller sees success.
 */

/** How long a dispatcher colo may reuse one OrgDO answer about whether an app is public. */
export const APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS = 5_000;
/** Clock skew tolerated between the machines that write and read a confirmation. */
export const APP_PUBLIC_ACCESS_CLOCK_SKEW_MS = 1_000;
/** After an app is made private, every confirmation issued before the change has expired once this has passed. */
export const APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS =
  APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS + APP_PUBLIC_ACCESS_CLOCK_SKEW_MS;

/** Resolves once no dispatcher can still admit a request publicly on an answer from before the change. */
export function waitForAppPublicAccessRevocation(
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  return sleep(APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS);
}
