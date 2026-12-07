'use client';

import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  AutocompleteError,
  createAutocompleteClient,
  type AutocompleteClient,
  type BrowserSession,
} from "@hyperwrite/autocomplete";

export const AUTOCOMPLETE_BASE_URL = "https://autocomplete.dev";
export const AUTOCOMPLETE_SESSION_ENDPOINT = "/api/autocomplete-session";

// Exponential backoff delays (ms) when the session route or autocomplete.dev is
// transiently unreachable (5xx, timeout, network error, 429). Prevents retry
// storms on every keystroke while letting the feature recover once back up.
const TRANSIENT_BACKOFF_SCHEDULE_MS = [15_000, 30_000, 60_000, 120_000] as const;

export class AutocompleteDisabledError extends Error {
  constructor() {
    super("Autocomplete disabled");
    this.name = "AutocompleteDisabledError";
  }
}

// Browser-only page-lifetime state: once the server explicitly reports
// `{ enabled: false }`, stop calling the session route and autocomplete.dev
// for the rest of the page lifetime across all composers.
let disabledForPage = false;
const disabledListeners = new Set<() => void>();

function markAutocompleteDisabledForPage(): void {
  if (disabledForPage) return;
  disabledForPage = true;
  for (const listener of disabledListeners) {
    listener();
  }
}

function subscribeDisabled(listener: () => void): () => void {
  disabledListeners.add(listener);
  return () => {
    disabledListeners.delete(listener);
  };
}

function getDisabledSnapshot(): boolean {
  return disabledForPage;
}

function getDisabledServerSnapshot(): boolean {
  return false;
}

/** Test-only helper to reset page-lifetime disabled state between test cases. */
export function resetAutocompleteDisabledStateForTests(): void {
  disabledForPage = false;
  for (const listener of disabledListeners) {
    listener();
  }
}

// Browser-only registry of active client instances so logout can clear cached
// short-lived browser tokens immediately across all mounted composers.
const activeBrowserClients = new Set<AutocompleteClient>();

export function resetAllAutocompleteSessions(): void {
  if (typeof window === "undefined") return;
  for (const client of activeBrowserClients) {
    client.resetSession();
  }
}

export async function fetchAutocompleteBrowserSession(
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserSession> {
  if (disabledForPage) {
    throw new AutocompleteDisabledError();
  }

  const response = await fetchImpl(AUTOCOMPLETE_SESSION_ENDPOINT, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    throw new Error("Autocomplete session unavailable");
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Autocomplete session unavailable");
  }

  if (
    payload &&
    typeof payload === "object" &&
    (payload as { enabled?: unknown }).enabled === false
  ) {
    markAutocompleteDisabledForPage();
    throw new AutocompleteDisabledError();
  }

  const session = payload as Partial<BrowserSession> | null;
  if (
    !session ||
    typeof session.token !== "string" ||
    session.token.trim().length === 0 ||
    typeof session.expires_at !== "number" ||
    !Number.isFinite(session.expires_at) ||
    session.expires_at <= 0
  ) {
    throw new Error("Autocomplete session unavailable");
  }

  return {
    token: session.token,
    expires_at: session.expires_at,
    ...(typeof session.expires_in === "number" &&
    Number.isFinite(session.expires_in) &&
    session.expires_in > 0
      ? { expires_in: session.expires_in }
      : {}),
  };
}

export interface ResilientAutocompleteClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  getSession?: () => Promise<BrowserSession>;
  nowMs?: () => number;
  onDisabled?: () => void;
}

/**
 * Wraps the SDK's `createAutocompleteClient` so that:
 * - Explicit server `{ enabled: false }` permanently disables calls for the
 *   life of the client/page with zero retries.
 * - Transient session-mint or autocomplete.dev failures (5xx, timeout, network,
 *   429) fail silently (returning `[]`) and back off exponentially instead of
 *   retrying on every keystroke.
 * - SDK credit-pause errors (`credits_*`) still propagate to `core.js` so its
 *   built-in `getAvailability` pause/recovery keeps working.
 */
export function createResilientAutocompleteClient(
  options: ResilientAutocompleteClientOptions = {},
): AutocompleteClient {
  const now = options.nowMs ?? Date.now;
  let disabledForClient = disabledForPage;
  let consecutiveFailures = 0;
  let consecutiveRateLimits = 0;
  let backoffUntilMs = 0;

  const markDisabled = () => {
    disabledForClient = true;
    markAutocompleteDisabledForPage();
    options.onDisabled?.();
  };

  const recordTransientFailure = (retryAfterMs?: number) => {
    const idx = Math.min(
      consecutiveFailures,
      TRANSIENT_BACKOFF_SCHEDULE_MS.length - 1,
    );
    consecutiveFailures += 1;
    const baseDelay = TRANSIENT_BACKOFF_SCHEDULE_MS[idx]!;
    const effectiveDelay =
      typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
        ? Math.min(300_000, Math.max(baseDelay, retryAfterMs))
        : baseDelay;
    backoffUntilMs = now() + effectiveDelay;
  };

  const recordRateLimitBackoff = (retryAfterMs?: number) => {
    // A single brief concurrency 429 (~1s) while another keystroke request is
    // already in flight should not suppress the very next word; back off when
    // Retry-After exceeds 2s or on repeated consecutive 429s.
    consecutiveRateLimits += 1;
    const hasExplicitCooldown =
      typeof retryAfterMs === "number" &&
      Number.isFinite(retryAfterMs) &&
      retryAfterMs > 2_000;
    if (!hasExplicitCooldown && consecutiveRateLimits < 2) {
      return;
    }
    const delay =
      typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
        ? Math.min(60_000, Math.max(1_000, retryAfterMs))
        : 2_000;
    backoffUntilMs = Math.max(backoffUntilMs, now() + delay);
  };

  const resetBackoff = () => {
    consecutiveFailures = 0;
    consecutiveRateLimits = 0;
    backoffUntilMs = 0;
  };

  const getSessionImpl =
    options.getSession ?? (() => fetchAutocompleteBrowserSession(options.fetchImpl));

  const rawClient = createAutocompleteClient({
    baseUrl: options.baseUrl ?? AUTOCOMPLETE_BASE_URL,
    fetch: options.fetchImpl,
    async getSession() {
      if (disabledForClient || disabledForPage) {
        throw new AutocompleteDisabledError();
      }
      if (now() < backoffUntilMs) {
        throw new AutocompleteError("unavailable");
      }
      try {
        const session = await getSessionImpl();
        resetBackoff();
        return session;
      } catch (error) {
        if (error instanceof AutocompleteDisabledError || disabledForPage) {
          markDisabled();
          throw new AutocompleteDisabledError();
        }
        if (
          (error instanceof AutocompleteError && error.code === "aborted") ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          throw error;
        }
        if (error instanceof AutocompleteError && error.code === "rate_limited") {
          recordRateLimitBackoff(error.retryAfterMs);
          throw error;
        }
        recordTransientFailure(
          error instanceof AutocompleteError ? error.retryAfterMs : undefined,
        );
        throw error;
      }
    },
  });

  return {
    async getSuggestions(request) {
      if (disabledForClient || disabledForPage || now() < backoffUntilMs) {
        return [];
      }
      try {
        const suggestions = await rawClient.getSuggestions(request);
        resetBackoff();
        return suggestions;
      } catch (error) {
        if (error instanceof AutocompleteDisabledError || disabledForPage) {
          markDisabled();
          return [];
        }
        if (error instanceof AutocompleteError) {
          if (error.code === "aborted") {
            return [];
          }
          if (error.code.startsWith("credits_")) {
            throw error;
          }
          if (error.code === "rate_limited") {
            recordRateLimitBackoff(error.retryAfterMs);
            return [];
          }
          recordTransientFailure(error.retryAfterMs);
          return [];
        }
        recordTransientFailure();
        return [];
      }
    },
    async getAvailability(availabilityOptions) {
      if (disabledForClient || disabledForPage || now() < backoffUntilMs) {
        return { status: "unavailable", retry_after_seconds: 300 };
      }
      try {
        const availability = await rawClient.getAvailability(availabilityOptions);
        resetBackoff();
        return availability;
      } catch (error) {
        if (error instanceof AutocompleteDisabledError || disabledForPage) {
          markDisabled();
          return { status: "unavailable", retry_after_seconds: 300 };
        }
        if (error instanceof AutocompleteError && error.code === "aborted") {
          return { status: "unavailable", retry_after_seconds: 30 };
        }
        recordTransientFailure(
          error instanceof AutocompleteError ? error.retryAfterMs : undefined,
        );
        return { status: "unavailable", retry_after_seconds: 300 };
      }
    },
    async warmSession() {
      if (disabledForClient || disabledForPage || now() < backoffUntilMs) {
        return;
      }
      try {
        await rawClient.warmSession();
      } catch (error) {
        if (error instanceof AutocompleteDisabledError || disabledForPage) {
          markDisabled();
        }
        // Failures during warmSession are intentionally silent; backoff was
        // recorded inside getSession.
      }
    },
    resetSession() {
      resetBackoff();
      rawClient.resetSession();
    },
    dispose() {
      resetBackoff();
      rawClient.dispose();
    },
  };
}

export interface UseChatAutocompleteOptions {
  userId: string | null;
  enabled: boolean;
}

/**
 * Maintains one stable AutocompleteClient per signed-in user scope, warms
 * sessions only when eligible, disables cleanly for the page lifetime if the
 * server reports `{ enabled: false }`, and uses `resetSession()` (never
 * `dispose()`) in React effect cleanup so StrictMode works cleanly.
 */
export function useChatAutocomplete({
  userId,
  enabled,
}: UseChatAutocompleteOptions): AutocompleteClient | null {
  const isDisabledForPage = useSyncExternalStore(
    subscribeDisabled,
    getDisabledSnapshot,
    getDisabledServerSnapshot,
  );

  const client = useMemo<AutocompleteClient | null>(() => {
    if (!userId || isDisabledForPage) return null;
    return createResilientAutocompleteClient();
  }, [userId, isDisabledForPage]);

  useEffect(() => {
    if (!client) return;
    if (typeof window !== "undefined") {
      activeBrowserClients.add(client);
    }

    if (enabled && !isDisabledForPage) {
      void client.warmSession().catch(() => {});
    } else {
      client.resetSession();
    }

    return () => {
      client.resetSession();
      if (typeof window !== "undefined") {
        activeBrowserClients.delete(client);
      }
    };
  }, [client, enabled, isDisabledForPage]);

  return isDisabledForPage ? null : client;
}
