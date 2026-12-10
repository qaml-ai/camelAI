import { beforeEach, describe, expect, it, vi } from "vitest";

const getEnvMock = vi.fn();
const getSessionMock = vi.fn();
const requirePathOrgSessionMock = vi.fn();
const createInvitationsMock = vi.fn();
const getInvitationMock = vi.fn();
const deleteInvitationMock = vi.fn();
const getActiveOrgMemberMock = vi.fn();
const r2GetMock = vi.fn();

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/auth.server", () => ({
  getSession: getSessionMock,
  requirePathOrgSession: requirePathOrgSessionMock,
}));

vi.mock("@/lib/auth-do", () => ({
  createInvitations: createInvitationsMock,
  getInvitation: getInvitationMock,
}));

vi.mock("@/lib/email.server", () => ({
  buildInvitationUrl: vi.fn(),
  resolveAppBaseUrl: vi.fn(),
  sendOrgInvitationEmail: vi.fn(),
}));

const { action: invitationAction } = await import(
  "@/routes/api/orgs.$id.invite"
);
const { loader: appPreviewLoader } = await import(
  "@/routes/api/apps.$scriptName.preview"
);

describe("enterprise SSO target organization routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const orgStub = {
      getWorkerScript: vi.fn(),
      deleteInvitation: deleteInvitationMock,
      getInfo: async () => ({ archived: false }),
      getActiveOrgMember: getActiveOrgMemberMock,
    };
    getEnvMock.mockReturnValue({
      USER: {
        idFromName: (id: string) => id,
        get: () => ({ getProfile: async () => ({ email: "member@example.com", email_verified_at: 1 }) }),
      },
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => orgStub),
      },
      WORKSPACE: {},
      SESSIONS: {},
      EMAIL_TO_USER: {},
      APP_KV: { get: async () => null },
      TOKEN_SIGNING_SECRET: "secret",
      R2_BUCKET: { get: r2GetMock },
    });
    getSessionMock.mockResolvedValue({
      session: {
        user_id: "user-1",
        org_id: "org-1",
        auth_source: "enterprise_oidc",
      },
    });
  });

  it("rejects invitation mutations outside the signed SSO organization", async () => {
    requirePathOrgSessionMock.mockRejectedValueOnce(
      Response.json(
        { error: "This SSO session is restricted to its organization" },
        { status: 403 },
      ),
    );

    const response = await invitationAction({
      request: new Request("https://camelai.test/api/orgs/org-2/invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "member@example.com", role: "member" }),
      }),
      context: {},
      params: { id: "org-2" },
    } as never);

    expect(response.status).toBe(403);
    expect(requirePathOrgSessionMock).toHaveBeenCalledWith(expect.any(Request), {}, "org-2", "admin");
    expect(createInvitationsMock).not.toHaveBeenCalled();
    expect(getInvitationMock).not.toHaveBeenCalled();
  });

  it("preserves an invitation addressed to a verified user signed in through another SSO organization", async () => {
    getInvitationMock.mockResolvedValueOnce({ email: "member@example.com" });
    const response = await invitationAction({
      request: new Request("https://camelai.test/api/orgs/org-2/invite", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitation_id: "invitation-1" }),
      }),
      context: {},
      params: { id: "org-2" },
    } as never);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "This SSO session is restricted to its organization" });
    expect(deleteInvitationMock).not.toHaveBeenCalled();
  });

  it("checks private app preview access against the signed SSO organization", async () => {
    getActiveOrgMemberMock.mockResolvedValueOnce(null);

    const response = await appPreviewLoader({
      request: new Request(
        "https://camelai.test/api/apps/private-app.preview",
      ),
      context: {},
      params: { scriptName: "private-app" },
    } as never);

    expect(response.status).toBe(403);
    expect(getActiveOrgMemberMock).toHaveBeenCalledWith(
      "user-1",
    );
    expect(r2GetMock).not.toHaveBeenCalled();
  });
});
