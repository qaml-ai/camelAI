import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionData } from "@/lib/auth-helpers";

const cookiesMocks = vi.hoisted(() => ({
  getSignedSessionFromRequest: vi.fn(),
}));
const cloudflareMocks = vi.hoisted(() => ({
  getEnv: vi.fn(),
}));
const authHelpersMocks = vi.hoisted(() => ({
  getAuthEnv: vi.fn(),
}));
const accessAuthMocks = vi.hoisted(() => ({
  CLOUDFLARE_ACCESS_AUTH_SOURCE: "cloudflare_access",
  tryCloudflareAccessSilentLogin: vi.fn(),
}));
const pomeriumAuthMocks = vi.hoisted(() => ({
  tryPomeriumSilentLogin: vi.fn(),
}));
// auth.server now validates and dispatches through the generic provider
// registry; mock it instead of the Cloudflare-specific validator.
const proxyProviderMocks = vi.hoisted(() => ({
  isProxyAuthSource: vi.fn(),
  validateSessionMapsToOrg: vi.fn(),
  requireProxyMappedOrg: vi.fn(),
}));
const banMocks = vi.hoisted(() => ({
  redirectIfBannedSession: vi.fn(),
}));

vi.mock("@/lib/cookies.server", () => cookiesMocks);
vi.mock("@/lib/cloudflare.server", () => cloudflareMocks);
vi.mock("@/lib/auth-helpers", () => authHelpersMocks);
vi.mock("@/lib/cloudflare-access-auth.server", () => accessAuthMocks);
vi.mock("@/lib/pomerium-auth.server", () => pomeriumAuthMocks);
vi.mock(
  "../workers/main/src/helpers/proxy-auth-providers",
  () => proxyProviderMocks,
);
vi.mock("@/lib/ban.server", () => banMocks);

describe("Cloudflare Access session ban checks", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    cloudflareMocks.getEnv.mockReturnValue({
      TOKEN_SIGNING_SECRET: "secret",
      ORG: { idFromName: (id: string) => id, get: () => ({
        getInfo: async () => ({ archived: false }),
        getSsoConfig: async () => null,
        getActiveOrgMember: async () => ({ role: "member" }),
      }) },
    });
    authHelpersMocks.getAuthEnv.mockReturnValue({});
    cookiesMocks.getSignedSessionFromRequest.mockResolvedValue(null);
    pomeriumAuthMocks.tryPomeriumSilentLogin.mockResolvedValue(null);
    proxyProviderMocks.isProxyAuthSource.mockImplementation(
      (source: string | null | undefined) =>
        source === "cloudflare_access" || source === "pomerium",
    );
    banMocks.redirectIfBannedSession.mockResolvedValue(undefined);
  });

  it("checks bans before returning an Access-created session", async () => {
    const session: SessionData = {
      user_id: "user-1",
      org_id: "org-1",
      workspace_id: "workspace-1",
      created_at: 123,
      last_accessed: 123,
      user_name: "Access User",
      user_email: "access@example.com",
    };
    accessAuthMocks.tryCloudflareAccessSilentLogin.mockResolvedValue({
      session,
      signedToken: "signed-token",
      user: { id: "user-1", email: "access@example.com", name: "Access User" },
      orgs: [{ id: "org-1", name: "Access Org" }],
    });
    const request = new Request("https://app.example.com/private", {
      headers: { "Cf-Access-Jwt-Assertion": "token" },
    });
    const context = {} as never;
    const { getSession } = await import("@/lib/auth.server");

    await expect(getSession(request, context)).resolves.toMatchObject({
      session,
      createdSessionCookie: "signed-token",
    });

    expect(banMocks.redirectIfBannedSession).toHaveBeenCalledWith(
      request,
      context,
      {
        userId: "user-1",
        userEmail: "access@example.com",
        orgId: "org-1",
      },
    );
  });

  it("refreshes Access-created signed sessions that fail revalidation", async () => {
    const refreshedSession: SessionData = {
      user_id: "user-2",
      org_id: "org-2",
      workspace_id: "workspace-2",
      created_at: 456,
      last_accessed: 456,
      user_name: "Current Access User",
      user_email: "current@example.com",
      auth_source: "cloudflare_access",
    };
    cookiesMocks.getSignedSessionFromRequest.mockResolvedValue({
      user_id: "user-1",
      org_id: "org-1",
      workspace_id: "workspace-1",
      created_at: 123,
      user_name: "Access User",
      user_email: "access@example.com",
      auth_source: "cloudflare_access",
    });
    proxyProviderMocks.validateSessionMapsToOrg.mockResolvedValue(
      "invalid",
    );
    accessAuthMocks.tryCloudflareAccessSilentLogin.mockResolvedValue({
      session: refreshedSession,
      signedToken: "refreshed-token",
      user: {
        id: "user-2",
        email: "current@example.com",
        name: "Current Access User",
      },
      orgs: [{ id: "org-2", name: "Current Access Org" }],
    });
    const request = new Request("https://app.example.com/private", {
      headers: { "Cf-Access-Jwt-Assertion": "token" },
    });
    const { getSession } = await import("@/lib/auth.server");

    await expect(getSession(request, {} as never)).resolves.toMatchObject({
      session: refreshedSession,
      createdSessionCookie: "refreshed-token",
    });
    expect(banMocks.redirectIfBannedSession).toHaveBeenCalledWith(
      request,
      {},
      {
        userId: "user-2",
        userEmail: "current@example.com",
        orgId: "org-2",
      },
    );
    expect(accessAuthMocks.tryCloudflareAccessSilentLogin).toHaveBeenCalled();
  });

  it("checks a write against the current proxy identity even when silent login replaces the signed cookie", async () => {
    cookiesMocks.getSignedSessionFromRequest.mockResolvedValue({
      user_id: "previous-user", org_id: "org", auth_source: "cloudflare_access",
    });
    proxyProviderMocks.validateSessionMapsToOrg.mockResolvedValue("invalid");
    accessAuthMocks.tryCloudflareAccessSilentLogin.mockResolvedValue({
      session: { user_id: "current-user", org_id: "org" }, signedToken: "replacement",
    });
    const request = new Request("https://app.example.com/private", {
      method: "POST", headers: { "Cf-Access-Jwt-Assertion": "token", "X-Camel-User": "previous-user" },
    });
    const { getSession } = await import("@/lib/auth.server");
    await expect(getSession(request, {} as never, { cookieOnly: true })).rejects.toMatchObject({ status: 409 });
  });

  it("returns null for invalid Access-created signed sessions when silent login is unavailable", async () => {
    cookiesMocks.getSignedSessionFromRequest.mockResolvedValue({
      user_id: "user-1",
      org_id: "org-1",
      workspace_id: "workspace-1",
      created_at: 123,
      user_name: "Access User",
      user_email: "access@example.com",
      auth_source: "cloudflare_access",
    });
    proxyProviderMocks.validateSessionMapsToOrg.mockResolvedValue(
      "invalid",
    );
    accessAuthMocks.tryCloudflareAccessSilentLogin.mockResolvedValue(null);
    const request = new Request("https://app.example.com/private");
    const { getSession } = await import("@/lib/auth.server");

    await expect(getSession(request, {} as never)).resolves.toBeNull();
    expect(banMocks.redirectIfBannedSession).not.toHaveBeenCalled();
  });

  it("surfaces a 503 when Access revalidation is temporarily unavailable", async () => {
    cookiesMocks.getSignedSessionFromRequest.mockResolvedValue({
      user_id: "user-1",
      org_id: "org-1",
      workspace_id: "workspace-1",
      created_at: 123,
      user_name: "Access User",
      user_email: "access@example.com",
      auth_source: "cloudflare_access",
    });
    proxyProviderMocks.validateSessionMapsToOrg.mockResolvedValue(
      "unavailable",
    );
    const request = new Request("https://app.example.com/private", {
      headers: { "Cf-Access-Jwt-Assertion": "token" },
    });
    const { getSession } = await import("@/lib/auth.server");

    await expect(getSession(request, {} as never)).rejects.toMatchObject({
      status: 503,
    });
    expect(banMocks.redirectIfBannedSession).not.toHaveBeenCalled();
  });

  it.each([[403, 409], [503, 503]])("preserves the cookie identity when a different pinned org fails proxy mapping (%i)", async (status, expected) => {
    const signed = { user_id: "me", org_id: "mapped", workspace_id: "first", created_at: 10, auth_source: "pomerium" };
    cookiesMocks.getSignedSessionFromRequest.mockResolvedValue(signed);
    proxyProviderMocks.validateSessionMapsToOrg.mockResolvedValue("valid");
    proxyProviderMocks.requireProxyMappedOrg.mockResolvedValue(new Response(null, { status }));
    const env = {
      USER: { idFromName: String, get: () => ({ getSessionInvalidatedAt: async () => null }) },
      ORG: { idFromName: String, get: () => ({
        getInfo: async () => ({ archived: false }),
        getActiveOrgMember: async () => ({ role: "member" }),
        getWorkspaceAccessContext: async () => ({ orgAccess: "member", workspace: { id: "second", org_id: "other" }, access: "full" }),
      }) },
      APP_KV: { get: async () => null },
    };
    cloudflareMocks.getEnv.mockReturnValue(env);
    authHelpersMocks.getAuthEnv.mockReturnValue(env);
    const request = new Request("https://app.example.com/settings", {
      method: "POST", headers: { "X-Camel-Org": "other", "X-Camel-Workspace": "second" },
    });
    const { getSession } = await import("@/lib/auth.server");
    await expect(getSession(request, {} as never)).rejects.toMatchObject({ status: expected });
    expect(proxyProviderMocks.requireProxyMappedOrg).toHaveBeenCalledWith(request, env, expect.objectContaining(signed), "other");
  });

  it("accepts Access-created signed sessions that pass read-only revalidation", async () => {
    cookiesMocks.getSignedSessionFromRequest.mockResolvedValue({
      user_id: "user-1",
      org_id: "org-1",
      workspace_id: "workspace-1",
      created_at: 123,
      user_name: "Access User",
      user_email: "access@example.com",
      auth_source: "cloudflare_access",
    });
    proxyProviderMocks.validateSessionMapsToOrg.mockResolvedValue(
      "valid",
    );
    const userStub = {
      getSessionInvalidatedAt: vi.fn(async () => null),
    };
    authHelpersMocks.getAuthEnv.mockReturnValue({
      USER: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => userStub),
      },
    });
    const request = new Request("https://app.example.com/private", {
      headers: { "Cf-Access-Jwt-Assertion": "token" },
    });
    const { getSession } = await import("@/lib/auth.server");

    await expect(getSession(request, {} as never)).resolves.toMatchObject({
      session: {
        user_id: "user-1",
        org_id: "org-1",
        auth_source: "cloudflare_access",
      },
    });
    // The revalidation path must stay read-only: the mutating silent-login
    // provisioning flow runs only when no signed cookie exists.
    expect(accessAuthMocks.tryCloudflareAccessSilentLogin).not.toHaveBeenCalled();
    expect(banMocks.redirectIfBannedSession).toHaveBeenCalledWith(
      request,
      {},
      {
        userId: "user-1",
        userEmail: "access@example.com",
        orgId: "org-1",
      },
    );
  });
});
