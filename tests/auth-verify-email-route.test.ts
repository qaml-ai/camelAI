import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSignedSession } from "../workers/main/src/signed-session";

const getEnvMock = vi.fn();
const createSessionCookieHeaderMock = vi.fn();
const createSessionMock = vi.fn();
const markEmailVerified = vi.fn();
const getUserOrgsMock = vi.fn();
const listUserWorkspacesMock = vi.fn();
const getSsoConfig = vi.fn();
const getBanForEmailMock = vi.fn();
const validateEmailVerificationTokenMock = vi.fn();

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/cookies.server", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/cookies.server")>(),
  createSessionCookieHeader: createSessionCookieHeaderMock,
}));

vi.mock("@/lib/auth-do", () => ({
  createSession: createSessionMock,
  getUserOrgs: getUserOrgsMock,
  listUserWorkspaces: listUserWorkspacesMock,
}));

vi.mock("@/lib/ban.server", () => ({
  getBanForEmail: getBanForEmailMock,
}));

vi.mock("@/lib/email-verification-token", () => ({
  validateEmailVerificationToken: validateEmailVerificationTokenMock,
}));

const { loader } = await import("@/routes/api/auth.verify-email");

describe("auth verify-email route", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    const userStub = {
      getProfile: vi.fn().mockResolvedValue({
        id: "user-123",
        email: "test@example.com",
        name: "Test User",
      }),
      markEmailVerified,
    };

    getEnvMock.mockReturnValue({
      TOKEN_SIGNING_SECRET: "secret",
      EMAIL_TO_USER: {},
      APP_KV: {},
      ORG: {
        idFromName: (id: string) => id,
        get: (id: string) => ({ getSsoConfig: () => getSsoConfig(id) }),
      },
      WORKSPACE: {},
      SESSIONS: {},
      USER: {
        idFromName: (id: string) => id,
        get: () => userStub,
      },
    });
    getBanForEmailMock.mockResolvedValue(null);
    getUserOrgsMock.mockResolvedValue([{ org_id: "org-123" }]);
    getSsoConfig.mockResolvedValue(null);
    listUserWorkspacesMock.mockResolvedValue([{ id: "workspace-123" }]);
    createSessionMock.mockResolvedValue({ signedToken: "signed-session" });
    createSessionCookieHeaderMock.mockReturnValue(
      "chiridion_session_v3=signed-session; Path=/; HttpOnly",
    );
  });

  it("uses an unrelated organization when the first organization requires SSO", async () => {
    getUserOrgsMock.mockResolvedValue([{ org_id: "sso-org" }, { org_id: "ordinary-org" }]);
    getSsoConfig.mockImplementation(async (id: string) => id === "sso-org" ? { require_sso: true } : null);
    validateEmailVerificationTokenMock.mockResolvedValue({ user_id: "user-123", email: "test@example.com" });

    const response = await loader({
      request: new Request("https://camelai.test/api/auth/verify-email?token=test-token"),
      context: {},
    });

    expect(response.status).toBe(302);
    expect(listUserWorkspacesMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), "user-123", "ordinary-org");
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.anything(), "user-123", "ordinary-org", "workspace-123",
      { name: "Test User", email: "test@example.com" },
    );
  });

  it("redirects to onboarding with emailVerified after verification", async () => {
    validateEmailVerificationTokenMock.mockResolvedValue({
      purpose: "email_verification",
      user_id: "user-123",
      email: "test@example.com",
      iat: Date.now(),
      exp: Date.now() + 60_000,
    });

    const response = await loader({
      request: new Request(
        "https://camelai.dev/api/auth/verify-email?token=test-token",
      ),
      context: {},
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://camelai.dev/onboarding?emailVerified=1",
    );
    expect(response.headers.get("Set-Cookie")).toBe(
      "chiridion_session_v3=signed-session; Path=/; HttpOnly",
    );
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      "user-123",
      "org-123",
      "workspace-123",
      { name: "Test User", email: "test@example.com" },
    );
  });

  it("does not sign in a banned user", async () => {
    validateEmailVerificationTokenMock.mockResolvedValue({
      purpose: "email_verification",
      user_id: "user-123",
      email: "test@example.com",
      iat: Date.now(),
      exp: Date.now() + 60_000,
    });
    getBanForEmailMock.mockResolvedValue({ reason: "blocked" });

    const response = await loader({
      request: new Request(
        "https://camelai.dev/api/auth/verify-email?token=test-token",
      ),
      context: {},
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://camelai.dev/banned",
    );
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it.each([
    ["different-user", "/invitations/org/invite", "/login?emailVerified=1&redirect=%2Finvitations%2Forg%2Finvite"],
    ["different-user", "//outside.example/path", "/login?emailVerified=1"],
    ["user-123", "/invitations/org/invite", "/invitations/org/invite"],
    [null, "/invitations/org/invite", "/invitations/org/invite"],
    [null, "/invitations/org/invite?elsewhere=1", "/onboarding?emailVerified=1"],
    [null, "/invitations/org/../../api/private", "/onboarding?emailVerified=1"],
  ] as const)("handles session %s and next %s", async (sessionUser, next, destination) => {
    validateEmailVerificationTokenMock.mockResolvedValue({ user_id: "user-123", email: "test@example.com" });
    const url = new URL("https://camelai.dev/api/auth/verify-email?token=test-token");
    url.searchParams.set("next", next);
    const headers = new Headers();
    if (sessionUser) {
      const token = await createSignedSession("secret", {
        user_id: sessionUser, org_id: "org", workspace_id: null, created_at: Date.now(),
      });
      headers.set("Cookie", `__Host-chiridion_session_v3=${token}`);
    }
    const response = await loader({ request: new Request(url, { headers }), context: {} } as never);
    expect(response.headers.get("Location")).toBe(`https://camelai.dev${destination}`);
    expect(markEmailVerified).toHaveBeenCalledOnce();
    if (sessionUser === "different-user") {
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(createSessionMock).not.toHaveBeenCalled();
      expect(getUserOrgsMock).not.toHaveBeenCalled();
    } else {
      expect(createSessionMock).toHaveBeenCalledOnce();
      expect(response.headers.get("Set-Cookie")).toContain("signed-session");
    }
  });
});
