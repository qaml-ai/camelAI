import { describe, expect, it, vi } from "vitest";
import type { AppLoadContext } from "react-router";
import type { SessionContext } from "@/lib/auth.server";
import type { CloudflareEnv } from "@/lib/cloudflare.server";
import {
  deriveOpaqueAutocompleteUserId,
  handleAutocompleteSessionRequest,
  normalizeConfiguredAutocompleteOrigin,
} from "@/lib/autocomplete-session.server";

function createMemoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
  } as unknown as KVNamespace;
}

function makeEnv(overrides: Partial<CloudflareEnv> = {}): CloudflareEnv {
  return {
    APP_KV: createMemoryKv(),
    AUTOCOMPLETE_API_KEY: "test-server-secret-key",
    AUTOCOMPLETE_WEBSITE_ORIGIN: "http://localhost:3001",
    ...overrides,
  } as unknown as CloudflareEnv;
}

function makeSessionContext(
  overrides: Partial<SessionContext["session"]> = {},
): SessionContext {
  return {
    sessionId: "signed:user-internal-42",
    session: {
      user_id: "user-internal-42",
      org_id: "org-1",
      workspace_id: "ws-1",
      created_at: 1_700_000_000_000,
      last_accessed: 1_700_000_000_000,
      user_name: "Test User",
      user_email: "sensitive@example.com",
      ...overrides,
    },
  };
}

function makePostRequest(
  headers: Record<string, string> = {},
  body?: string,
): Request {
  return new Request("http://localhost:3001/api/autocomplete-session", {
    method: "POST",
    headers: {
      Origin: "http://localhost:3001",
      "Sec-Fetch-Site": "same-origin",
      Cookie: "chiridion_session_v3=secret-cookie",
      ...headers,
    },
    body,
  });
}

const dummyContext = {} as AppLoadContext;

describe("normalizeConfiguredAutocompleteOrigin", () => {
  it("accepts exact HTTPS origins and explicit loopback HTTP origins", () => {
    expect(normalizeConfiguredAutocompleteOrigin("https://camelai.dev")).toBe(
      "https://camelai.dev",
    );
    expect(
      normalizeConfiguredAutocompleteOrigin("https://staging.camelai.dev"),
    ).toBe("https://staging.camelai.dev");
    expect(normalizeConfiguredAutocompleteOrigin("http://localhost:3001")).toBe(
      "http://localhost:3001",
    );
    expect(normalizeConfiguredAutocompleteOrigin("http://127.0.0.1:3001")).toBe(
      "http://127.0.0.1:3001",
    );
  });

  it("rejects wildcards, paths, trailing slashes, queries, fragments, credentials, and non-loopback HTTP", () => {
    expect(normalizeConfiguredAutocompleteOrigin("")).toBeNull();
    expect(normalizeConfiguredAutocompleteOrigin("http://camelai.dev")).toBeNull();
    expect(normalizeConfiguredAutocompleteOrigin("https://*.camelai.dev")).toBeNull();
    expect(normalizeConfiguredAutocompleteOrigin("https://camelai.dev/")).toBeNull();
    expect(
      normalizeConfiguredAutocompleteOrigin("https://camelai.dev/chat"),
    ).toBeNull();
    expect(
      normalizeConfiguredAutocompleteOrigin("https://camelai.dev?a=1"),
    ).toBeNull();
    expect(
      normalizeConfiguredAutocompleteOrigin("https://camelai.dev#frag"),
    ).toBeNull();
    expect(
      normalizeConfiguredAutocompleteOrigin("https://user:pass@camelai.dev"),
    ).toBeNull();
  });
});

describe("deriveOpaqueAutocompleteUserId", () => {
  it("derives a stable opaque SHA-256 hex digest distinct from raw user IDs", async () => {
    const first = await deriveOpaqueAutocompleteUserId("user-internal-42");
    const second = await deriveOpaqueAutocompleteUserId("user-internal-42");
    const other = await deriveOpaqueAutocompleteUserId("user-internal-99");

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first).not.toContain("user-internal-42");
  });
});

describe("POST /api/autocomplete-session", () => {
  it("rejects non-POST methods with 405 and no-store", async () => {
    const req = new Request("http://localhost:3001/api/autocomplete-session", {
      method: "GET",
    });
    const res = await handleAutocompleteSessionRequest(req, dummyContext, {
      getEnv: () => makeEnv(),
      getSession: vi.fn(),
    });

    expect(res.status).toBe(405);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("rejects signed-out callers with 401 and never contacts upstream", async () => {
    const fetchFn = vi.fn();
    const res = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => makeEnv(),
        getSession: vi.fn().mockResolvedValue(null),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn,
      },
    );

    expect(res.status).toBe(401);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects banned users with 403 JSON instead of redirecting", async () => {
    const fetchFn = vi.fn();
    const redirectResponse = new Response(null, {
      status: 302,
      headers: { Location: "/banned" },
    });

    const fromThrow = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => makeEnv(),
        getSession: vi.fn().mockRejectedValue(redirectResponse),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn,
      },
    );
    expect(fromThrow.status).toBe(403);
    expect(fromThrow.headers.get("Cache-Control")).toBe("no-store");

    const fromBanLookup = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => makeEnv(),
        getSession: vi.fn().mockResolvedValue(makeSessionContext()),
        getBan: vi.fn().mockResolvedValue({ reason: "abuse", bannedAt: 1 }),
        fetchFn,
      },
    );
    expect(fromBanLookup.status).toBe(403);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects missing, mismatched, or cross-site Origin requests with 403", async () => {
    const fetchFn = vi.fn();
    const env = makeEnv();

    const wrongOrigin = await handleAutocompleteSessionRequest(
      makePostRequest({ Origin: "http://localhost:3000" }),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(makeSessionContext()),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn,
      },
    );
    expect(wrongOrigin.status).toBe(403);

    const missingOriginReq = new Request(
      "http://localhost:3001/api/autocomplete-session",
      { method: "POST" },
    );
    const missingOrigin = await handleAutocompleteSessionRequest(
      missingOriginReq,
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(makeSessionContext()),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn,
      },
    );
    expect(missingOrigin.status).toBe(403);

    const crossSite = await handleAutocompleteSessionRequest(
      makePostRequest({ "Sec-Fetch-Site": "cross-site" }),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(makeSessionContext()),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn,
      },
    );
    expect(crossSite.status).toBe(403);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("returns explicit 200 { enabled: false } when server autocomplete key or origin is absent, while preserving 401/403", async () => {
    const fetchFn = vi.fn();
    const res = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => makeEnv({ AUTOCOMPLETE_API_KEY: "" }),
        getSession: vi.fn().mockResolvedValue(makeSessionContext()),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn,
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ enabled: false });
    expect(fetchFn).not.toHaveBeenCalled();

    // Wrong origin still returns 403 even when API key is missing.
    const wrongOriginRes = await handleAutocompleteSessionRequest(
      makePostRequest({ Origin: "http://localhost:3000" }),
      dummyContext,
      {
        getEnv: () => makeEnv({ AUTOCOMPLETE_API_KEY: "" }),
        getSession: vi.fn().mockResolvedValue(makeSessionContext()),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn,
      },
    );
    expect(wrongOriginRes.status).toBe(403);
    expect(wrongOriginRes.headers.get("Cache-Control")).toBe("no-store");
  });

  it("issues a short-lived browser session with opaque user ID, fresh headers, transit-adjusted expires_in, and no-store", async () => {
    const env = makeEnv();
    let currentTime = 1_700_000_000_000;
    const nowMs = () => currentTime;

    const fetchFn = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      // Simulate 2.2s broker transit time.
      currentTime += 2_200;
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer test-server-secret-key");
      expect(headers.get("Content-Type")).toBe("application/json");
      expect(headers.get("Origin")).toBeNull();
      expect(headers.get("Cookie")).toBeNull();
      expect(init?.redirect).toBe("manual");

      const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sentBody.origin).toBe("http://localhost:3001");
      expect(sentBody.user_id).toMatch(/^[0-9a-f]{64}$/);
      expect(sentBody.user_id).not.toContain("sensitive@example.com");
      expect(sentBody.user_id).not.toContain("spoofed-id");

      return Response.json({
        token: "ephemeral-browser-token",
        expires_at: 1_700_000_600,
        expires_in: 600,
        extra_debug_field: "must-not-leak",
      });
    });

    const req = makePostRequest(
      {
        Authorization: "Bearer caller-token-must-not-forward",
        "Content-Type": "application/json",
      },
      JSON.stringify({ user_id: "spoofed-id", origin: "https://evil.example" }),
    );

    const res = await handleAutocompleteSessionRequest(req, dummyContext, {
      getEnv: () => env,
      getSession: vi.fn().mockResolvedValue(makeSessionContext()),
      getBan: vi.fn().mockResolvedValue(null),
      fetchFn: fetchFn as unknown as typeof fetch,
      nowMs,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "expires_at",
      "expires_in",
      "token",
    ]);
    expect(body).toEqual({
      token: "ephemeral-browser-token",
      expires_at: 1_700_000_600,
      expires_in: 597,
    });
  });

  it("enforces per-user session broker rate limiting", async () => {
    const kv = createMemoryKv();
    const env = makeEnv({ APP_KV: kv });
    const opaqueId = await deriveOpaqueAutocompleteUserId("user-internal-42");
    const fixedNow = 1_700_000_000_000;
    const bucket = Math.floor(Math.floor(fixedNow / 1000) / 60);
    await kv.put(`autocomplete_session_rl:${opaqueId}:${bucket}`, "20");

    const fetchFn = vi.fn();
    const res = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(makeSessionContext()),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn,
        nowMs: () => fixedNow,
      },
    );

    expect(res.status).toBe(429);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("forwards upstream 429 safely and maps redirects, timeouts, and invalid payloads to safe errors", async () => {
    const env = makeEnv();
    const session = makeSessionContext();

    const rateLimited = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(session),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn: vi.fn().mockResolvedValue(
          new Response("secret upstream error details", {
            status: 429,
            headers: { "Retry-After": "15" },
          }),
        ) as unknown as typeof fetch,
      },
    );
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("Retry-After")).toBe("15");
    expect(await rateLimited.text()).not.toContain("secret upstream");

    const redirected = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(session),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn: vi.fn().mockResolvedValue(
          new Response(null, { status: 302, headers: { Location: "https://other.example" } }),
        ) as unknown as typeof fetch,
      },
    );
    expect(redirected.status).toBe(502);

    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    const timedOut = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(session),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn: vi.fn().mockRejectedValue(abortError) as unknown as typeof fetch,
      },
    );
    expect(timedOut.status).toBe(504);

    const badPayload = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(session),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn: vi.fn().mockResolvedValue(
          Response.json({ token: "", expires_at: 0, expires_in: 0 }),
        ) as unknown as typeof fetch,
      },
    );
    expect(badPayload.status).toBe(502);

    const upstream5xx = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(session),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn: vi.fn().mockResolvedValue(
          new Response("upstream internal stack trace", { status: 503 }),
        ) as unknown as typeof fetch,
      },
    );
    expect(upstream5xx.status).toBe(502);
    expect(upstream5xx.headers.get("Cache-Control")).toBe("no-store");
    expect(await upstream5xx.text()).not.toContain("stack trace");

    const networkErr = await handleAutocompleteSessionRequest(
      makePostRequest(),
      dummyContext,
      {
        getEnv: () => env,
        getSession: vi.fn().mockResolvedValue(session),
        getBan: vi.fn().mockResolvedValue(null),
        fetchFn: vi
          .fn()
          .mockRejectedValue(new TypeError("fetch failed")) as unknown as typeof fetch,
      },
    );
    expect(networkErr.status).toBe(502);
    expect(networkErr.headers.get("Cache-Control")).toBe("no-store");
  });
});
