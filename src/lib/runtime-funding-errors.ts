/**
 * camelRun refusals about camelAI's own runtime tenant: its monthly cap or its balance. They are never the user's
 * limit (an org's credit, a user's `spend_limit` stop and camelCode's allowance are enforced by camelAI itself), so
 * a user is told camelAI has a problem and the team is alerted, never "Monthly spending cap of $5 reached."
 *
 * On 2026-12-01 camelRun's 402 `monthly_cap_exceeded` for the camelAI tenant reached users verbatim for two hours.
 */

/** camelRun's tenant-funding error codes (camelRun `FUNDING_BLOCK_CODES`). */
export const RUNTIME_FUNDING_ERROR_CODES = new Set(["monthly_cap_exceeded", "insufficient_credits"]);

/** The code camelAI reports to its own callers in place of the runtime's. */
export const RUNTIME_FUNDING_UNAVAILABLE_CODE = "runtime_funding_unavailable";

export const RUNTIME_FUNDING_TITLE = "camelAI is having a temporary problem";
export const RUNTIME_FUNDING_USER_MESSAGE =
  "camelAI is having a temporary problem; the team has been alerted. Try again in a few minutes.";

/** camelRun's messages for its tenant-funding refusals (v2 and the v1 runtime), for errors that lost their code. */
const RUNTIME_FUNDING_MESSAGES: RegExp[] = [
  /\bmonthly spending cap of \$[\d.,]+ reached\b/i,
  /\btenant balance (?:is exhausted|and infra credit are exhausted|exhausted during)\b/i,
  /\bstarter credit covers only\b/i,
  /\binsufficient platform credit or monthly headroom\b/i,
  /^tenant credit balance is exhausted$/i,
];

/**
 * Whether a camelRun error is about camelAI's runtime tenant's funding. A code decides when there is one; the
 * message is only read for errors stored without it. A run's own spend limit (`spend_limit_exceeded`,
 * `run_spend_limit_exceeded`, a `spend_limit` stop) is not one of these: it is the user's limit.
 */
export function isRuntimeFundingError(code: string | null | undefined, message?: string | null): boolean {
  if (code) return RUNTIME_FUNDING_ERROR_CODES.has(code) || code === RUNTIME_FUNDING_UNAVAILABLE_CODE;
  const text = (message ?? "").trim();
  return text.length > 0 && RUNTIME_FUNDING_MESSAGES.some((pattern) => pattern.test(text));
}

/** The message to show a user for a runtime error: the camelAI-problem message for tenant funding, else unchanged. */
export function userFacingRuntimeError(code: string | null | undefined, message: string): string {
  return isRuntimeFundingError(code, message) ? RUNTIME_FUNDING_USER_MESSAGE : message;
}
