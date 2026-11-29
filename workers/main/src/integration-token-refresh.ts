import type { WorkspaceIntegrationRecord } from './workspace';

export const BIGQUERY_INTEGRATION_TYPE = 'bigquery';
export const TOKEN_REFRESH_BUFFER_MS = 10 * 60_000;

/**
 * Consecutive refresh failures after which a connection is marked
 * `needs_reauth` instead of being retried again. With the backoff below that
 * is roughly a day of a provider refusing or failing to refresh.
 */
export const TOKEN_REFRESH_MAX_CONSECUTIVE_FAILURES = 8;
export const TOKEN_REFRESH_BACKOFF_MAX_MS = 6 * 60 * 60_000;

/**
 * The `token_expires_at` to store so that a retry happens AT `retryAtMs`.
 *
 * The refresh alarm fires at `token_expires_at - TOKEN_REFRESH_BUFFER_MS`, and
 * the on-demand path refreshes once `token_expires_at <= now + buffer`. Storing
 * a retry time directly in the column therefore fired the retry ten minutes
 * EARLY: a 15-minute retry became 5, and a Retry-After under ten minutes
 * became an alarm one second out — the refresh loop.
 */
export function tokenExpiryForRetryAt(retryAtMs: number): number {
  return retryAtMs + TOKEN_REFRESH_BUFFER_MS;
}

/** Exponential backoff for the Nth consecutive failure (1-based), capped. */
export function tokenRefreshBackoffMs(consecutiveFailures: number, baseMs: number): number {
  const exponent = Math.max(0, Math.min(consecutiveFailures, 30) - 1);
  return Math.min(TOKEN_REFRESH_BACKOFF_MAX_MS, baseMs * 2 ** exponent);
}

export function needsIntegrationTokenRefresh(
  record: Pick<WorkspaceIntegrationRecord, 'integration_type' | 'auth_method' | 'token_expires_at'>,
  credentials?: Record<string, unknown>,
): boolean {
  const { integration_type: type, auth_method: authMethod, token_expires_at: expiresAt } = record;
  const expiring = expiresAt != null && expiresAt <= Date.now() + TOKEN_REFRESH_BUFFER_MS;
  if (type === BIGQUERY_INTEGRATION_TYPE) {
    return expiresAt == null || expiring || (credentials !== undefined && !credentials.access_token);
  }
  return expiring && (authMethod === 'oauth2' || type === 'notion' || type === 'google_analytics' || type === 'remote_mcp');
}
