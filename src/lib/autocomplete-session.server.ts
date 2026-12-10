import type { AppLoadContext } from "react-router";
import { getSession, type SessionContext } from "@/lib/auth.server";
import { getBanForSessionIdentifiers } from "@/lib/ban.server";
import { getEnv, type CloudflareEnv } from "@/lib/cloudflare.server";

const AUTOCOMPLETE_API_BASE_URL = "https://autocomplete.dev";
const AUTOCOMPLETE_SESSION_TIMEOUT_MS = 8_000;
const AUTOCOMPLETE_RATE_LIMIT_WINDOW_SECONDS = 60;
const AUTOCOMPLETE_RATE_LIMIT_MAX_REQUESTS = 20;
const AUTOCOMPLETE_USER_ID_SALT = "camelai:autocomplete:v1:";

export interface AutocompleteBrowserSessionResponse {
  token: string;
  expires_at: number;
  expires_in: number;
}

export interface AutocompleteSessionDependencies {
  getSession?: (
    request: Request,
    context: AppLoadContext,
  ) => Promise<SessionContext | null>;
  getBan?: typeof getBanForSessionIdentifiers;
  getEnv?: (context: AppLoadContext) => CloudflareEnv;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
  baseUrl?: string;
}

function noStoreHeaders(extra?: Record<string, string>): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    Vary: "Origin, Cookie",
  });
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      headers.set(key, value);
    }
  }
  return headers;
}

export function jsonNoStore(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: noStoreHeaders(extraHeaders),
  });
}

/**
 * Validate and normalize a single configured exact browser origin:
 * scheme + hostname + optional port, with no path, trailing slash, query,
 * fragment, credentials, or wildcard.
 * Public origins require HTTPS; HTTP is allowed only for explicit loopback hosts.
 */
export function normalizeConfiguredAutocompleteOrigin(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("*") || /\s/.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
  if (parsed.origin !== trimmed) return null;

  if (parsed.protocol === "https:") {
    return parsed.origin;
  }

  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  ) {
    return parsed.origin;
  }

  return null;
}

/**
 * Derive a stable, opaque per-user identifier from the verified internal user ID.
 * Never derives from email addresses or caller-supplied request JSON.
 */
export async function deriveOpaqueAutocompleteUserId(
  internalUserId: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    `${AUTOCOMPLETE_USER_ID_SALT}${internalUserId}`,
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Fixed-window per-user rate limit stored in APP_KV (no isolate-global state).
 */
export async function checkAutocompleteSessionRateLimit(
  kv: KVNamespace | undefined,
  opaqueUserId: string,
  nowMs: number = Date.now(),
): Promise<{ allowed: boolean; retryAfterSeconds?: number }> {
  if (!kv) {
    return { allowed: true };
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  const windowBucket = Math.floor(
    nowSeconds / AUTOCOMPLETE_RATE_LIMIT_WINDOW_SECONDS,
  );
  const windowEndSeconds =
    (windowBucket + 1) * AUTOCOMPLETE_RATE_LIMIT_WINDOW_SECONDS;
  const retryAfterSeconds = Math.max(1, windowEndSeconds - nowSeconds);
  const key = `autocomplete_session_rl:${opaqueUserId}:${windowBucket}`;

  try {
    const rawCount = await kv.get(key);
    const currentCount = rawCount ? Number.parseInt(rawCount, 10) : 0;
    const count = Number.isFinite(currentCount) && currentCount > 0 ? currentCount : 0;

    if (count >= AUTOCOMPLETE_RATE_LIMIT_MAX_REQUESTS) {
      return { allowed: false, retryAfterSeconds };
    }

    await kv.put(key, String(count + 1), {
      expirationTtl: AUTOCOMPLETE_RATE_LIMIT_WINDOW_SECONDS * 2,
    });
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const parsed = Number.parseInt(headerValue.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.min(parsed, 300);
}

export type UpstreamBrowserSessionResult =
  | { ok: true; session: AutocompleteBrowserSessionResponse }
  | { ok: false; status: 429 | 502 | 504; retryAfterSeconds?: number };

export async function requestAutocompleteBrowserSession(params: {
  apiKey: string;
  origin: string;
  opaqueUserId: string;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
  baseUrl?: string;
}): Promise<UpstreamBrowserSessionResult> {
  const fetchImpl = params.fetchFn ?? fetch;
  const now = params.nowMs ?? Date.now;
  const timeoutMs = params.timeoutMs ?? AUTOCOMPLETE_SESSION_TIMEOUT_MS;
  const baseUrl = (params.baseUrl ?? AUTOCOMPLETE_API_BASE_URL).replace(
    /\/+$/,
    "",
  );

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const startedAtMs = now();

  // Create fresh headers — never forward browser Origin, cookies, or Authorization.
  const upstreamHeaders = new Headers({
    Authorization: `Bearer ${params.apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  });

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetchImpl(`${baseUrl}/v1/browser-sessions`, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify({
        user_id: params.opaqueUserId,
        origin: params.origin,
      }),
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (error) {
    const isAbort =
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError");
    return { ok: false, status: isAbort ? 504 : 502 };
  } finally {
    clearTimeout(timeoutId);
  }

  // Never follow redirects.
  if (
    upstreamResponse.type === "opaqueredirect" ||
    (upstreamResponse.status >= 300 && upstreamResponse.status < 400)
  ) {
    return { ok: false, status: 502 };
  }

  if (upstreamResponse.status === 429) {
    return {
      ok: false,
      status: 429,
      retryAfterSeconds: parseRetryAfterSeconds(
        upstreamResponse.headers.get("Retry-After"),
      ),
    };
  }

  if (!upstreamResponse.ok) {
    return { ok: false, status: 502 };
  }

  let payload: unknown;
  try {
    payload = await upstreamResponse.json();
  } catch {
    return { ok: false, status: 502 };
  }

  if (!payload || typeof payload !== "object") {
    return { ok: false, status: 502 };
  }

  const record = payload as Record<string, unknown>;
  const token = typeof record.token === "string" ? record.token.trim() : "";
  const rawExpiresAt = record.expires_at;
  const rawExpiresIn = record.expires_in;

  if (
    !token ||
    typeof rawExpiresAt !== "number" ||
    !Number.isFinite(rawExpiresAt) ||
    rawExpiresAt <= 0
  ) {
    return { ok: false, status: 502 };
  }

  const completedAtMs = now();
  const transitSeconds = Math.max(0, (completedAtMs - startedAtMs) / 1000);
  const expiresAt = Math.floor(rawExpiresAt);

  let expiresIn: number;
  if (
    typeof rawExpiresIn === "number" &&
    Number.isFinite(rawExpiresIn) &&
    rawExpiresIn > 0
  ) {
    expiresIn = Math.floor(rawExpiresIn - transitSeconds);
  } else {
    expiresIn = Math.floor(expiresAt - completedAtMs / 1000);
  }

  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    return { ok: false, status: 502 };
  }

  return {
    ok: true,
    session: {
      token,
      expires_at: expiresAt,
      expires_in: expiresIn,
    },
  };
}

export async function handleAutocompleteSessionRequest(
  request: Request,
  context: AppLoadContext,
  deps: AutocompleteSessionDependencies = {},
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonNoStore({ error: "Method not allowed" }, 405, { Allow: "POST" });
  }

  const resolveEnv = deps.getEnv ?? getEnv;
  const resolveSession = deps.getSession ?? getSession;
  const resolveBan = deps.getBan ?? getBanForSessionIdentifiers;
  const now = deps.nowMs ?? Date.now;

  // 1. Verify server-side login session (rejects signed-out and invalidated sessions).
  let sessionContext: SessionContext | null;
  try {
    sessionContext = await resolveSession(request, context);
  } catch (thrown) {
    if (thrown instanceof Response) {
      if (thrown.status === 409) return thrown;
      // Ban redirects or proxy-auth errors must return JSON API errors, never 302 redirects.
      const deleteCookie = thrown.headers.get("Set-Cookie");
      const extraHeaders = deleteCookie ? { "Set-Cookie": deleteCookie } : undefined;
      if (thrown.status === 503) {
        return jsonNoStore(
          { error: "Authentication service unavailable" },
          503,
          extraHeaders,
        );
      }
      if (thrown.status >= 300 && thrown.status < 400) {
        return jsonNoStore({ error: "Account not eligible" }, 403, extraHeaders);
      }
      if (thrown.status === 401 || thrown.status === 403) {
        return jsonNoStore(
          { error: thrown.status === 401 ? "Not authenticated" : "Forbidden" },
          thrown.status,
          extraHeaders,
        );
      }
    }
    return jsonNoStore({ error: "Authentication check failed" }, 500);
  }

  if (!sessionContext?.session?.user_id) {
    return jsonNoStore({ error: "Not authenticated" }, 401);
  }

  const session = sessionContext.session;

  // 2. Verify account/org eligibility (ban enforcement).
  const ban = await resolveBan(context, {
    userId: session.user_id,
    userEmail: session.user_email,
    orgId: session.org_id,
  });
  if (ban) {
    return jsonNoStore({ error: "Account not eligible" }, 403);
  }

  // 3. Validate CSRF & exact Origin against server-configured frontend origin
  //    before checking optional API key configuration so wrong-origin/cross-site
  //    requests are always rejected with 403.
  const env = resolveEnv(context);
  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite && secFetchSite !== "same-origin") {
    return jsonNoStore({ error: "Cross-site requests are not allowed" }, 403);
  }

  const configuredOrigin = normalizeConfiguredAutocompleteOrigin(
    env.AUTOCOMPLETE_WEBSITE_ORIGIN,
  );
  const requestOrigin = request.headers.get("Origin");
  if (configuredOrigin) {
    if (!requestOrigin || requestOrigin !== configuredOrigin) {
      return jsonNoStore({ error: "Invalid request origin" }, 403);
    }
  } else if (!requestOrigin) {
    return jsonNoStore({ error: "Invalid request origin" }, 403);
  }

  // 4. Autocomplete is fully optional: when the server key (or valid origin
  //    config) is not set, return an explicit 200 disabled marker instead of 5xx
  //    so the browser stops retrying cleanly with zero console errors.
  const apiKey =
    typeof env.AUTOCOMPLETE_API_KEY === "string"
      ? env.AUTOCOMPLETE_API_KEY.trim()
      : "";
  if (!apiKey || !configuredOrigin) {
    return jsonNoStore({ enabled: false }, 200);
  }

  // 5. Derive stable opaque user ID from verified internal user ID.
  const opaqueUserId = await deriveOpaqueAutocompleteUserId(session.user_id);

  // 6. Per-user session broker rate limit.
  const rateLimit = await checkAutocompleteSessionRateLimit(
    env.APP_KV,
    opaqueUserId,
    now(),
  );
  if (!rateLimit.allowed) {
    return jsonNoStore(
      { error: "Too many autocomplete session requests" },
      429,
      rateLimit.retryAfterSeconds
        ? { "Retry-After": String(rateLimit.retryAfterSeconds) }
        : undefined,
    );
  }

  // 7. Mint short-lived browser session from autocomplete.dev.
  const upstream = await requestAutocompleteBrowserSession({
    apiKey,
    origin: configuredOrigin,
    opaqueUserId,
    fetchFn: deps.fetchFn,
    nowMs: deps.nowMs,
    timeoutMs: deps.timeoutMs,
    baseUrl: deps.baseUrl,
  });

  if (!upstream.ok) {
    if (upstream.status === 429) {
      return jsonNoStore(
        { error: "Autocomplete temporarily rate limited" },
        429,
        upstream.retryAfterSeconds
          ? { "Retry-After": String(upstream.retryAfterSeconds) }
          : undefined,
      );
    }
    return jsonNoStore(
      { error: "Autocomplete session unavailable" },
      upstream.status,
    );
  }

  return jsonNoStore(upstream.session, 200);
}
