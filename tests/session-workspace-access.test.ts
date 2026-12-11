import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSignedSessionCookieHeader } from "@/lib/cookies.server";
import type { SignedSessionData } from "../workers/main/src/signed-session";

const getEnvMock = vi.fn();
const redirectIfBannedSessionMock = vi.fn();

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/ban.server", () => ({
  redirectIfBannedSession: redirectIfBannedSessionMock,
}));

const { requireSessionWorkspaceAccess } = await import("@/lib/auth.server");

const TOKEN_SIGNING_SECRET = "test-session-secret";

async function makeRequest(session: Partial<SignedSessionData> = {}): Promise<Request> {
  const request = new Request("https://camelai.test/api/test");
  const cookie = await createSignedSessionCookieHeader(
    {
      user_id: "user_123",
      org_id: "org_123",
      workspace_id: "ws_123",
      created_at: Date.now(),
      user_name: "Test User",
      user_email: "test@example.com",
      auth_source: null,
      ...session,
    },
    TOKEN_SIGNING_SECRET,
    request,
  );
  return new Request(request, {
    headers: {
      Cookie: cookie.split(";", 1)[0] ?? cookie,
    },
  });
}

describe("requireSessionWorkspaceAccess", () => {
  let userStub: {
    getSessionInvalidatedAt: ReturnType<typeof vi.fn>;
  };
  let orgStub: {
    getInfo: ReturnType<typeof vi.fn>;
    getSsoConfig: ReturnType<typeof vi.fn>;
    getMember: ReturnType<typeof vi.fn>;
    getActiveOrgMember: ReturnType<typeof vi.fn>;
    getWorkspaceAccessContext: ReturnType<typeof vi.fn>;
  };
  let workspaceStub: {
    getInfoAndMemberAccess: ReturnType<typeof vi.fn>;
    getInfo: ReturnType<typeof vi.fn>;
    getMemberAccess: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    userStub = {
      getSessionInvalidatedAt: vi.fn().mockResolvedValue(null),
    };
    orgStub = {
      getInfo: vi.fn(async () => ({ archived: false, slug: "example-org", billing_status: "enterprise" })),
      getSsoConfig: vi.fn().mockResolvedValue(null),
      getMember: vi.fn().mockResolvedValue({ role: "member" }),
      getActiveOrgMember: vi.fn().mockResolvedValue({ role: "member" }),
      getWorkspaceAccessContext: vi.fn().mockResolvedValue({
        orgAccess: "member",
        workspace: {
          id: "ws_123",
          org_id: "org_123",
          archived: false,
        },
        access: "full",
      }),
    };
    workspaceStub = {
      getInfoAndMemberAccess: vi.fn().mockResolvedValue({
        info: {
          id: "ws_123",
          org_id: "org_123",
          archived: false,
        },
        memberAccess: {
          user_id: "user_123",
          access_level: "full",
          granted_by: "owner_123",
          granted_at: 1,
        },
      }),
      getInfo: vi.fn(async () => {
        throw new Error("unexpected workspace info read");
      }),
      getMemberAccess: vi.fn(async () => {
        throw new Error("unexpected member access read");
      }),
    };
    getEnvMock.mockReturnValue({
      TOKEN_SIGNING_SECRET,
      APP_KV: { get: async () => null },
      USER: {
        idFromName: (id: string) => id,
        get: () => userStub,
      },
      ORG: {
        idFromName: (id: string) => id,
        get: () => orgStub,
      },
      WORKSPACE: {
        idFromName: (id: string) => id,
        get: () => workspaceStub,
      },
    });
    redirectIfBannedSessionMock.mockResolvedValue(undefined);
  });

  it("uses the workspace access bootstrap RPC", async () => {
    const request = await makeRequest();

    await expect(
      requireSessionWorkspaceAccess(request, {}),
    ).resolves.toMatchObject({
      orgId: "org_123",
      workspaceId: "ws_123",
      userId: "user_123",
      access: "full",
    });

    expect(orgStub.getActiveOrgMember).not.toHaveBeenCalled();
    expect(orgStub.getInfo).not.toHaveBeenCalled();
    expect(orgStub.getWorkspaceAccessContext).toHaveBeenCalledWith(
      "ws_123",
      "user_123",
    );
    expect(workspaceStub.getInfoAndMemberAccess).not.toHaveBeenCalled();
    expect(workspaceStub.getInfo).not.toHaveBeenCalled();
    expect(workspaceStub.getMemberAccess).not.toHaveBeenCalled();
  });

  it("checks the active signed session against the current organization policy", async () => {
    const ordinaryRequest = await makeRequest();
    orgStub.getSsoConfig.mockResolvedValue({
      enabled: true,
      require_sso: true,
      connection_id: "example-oidc",
      config_version: 2,
      email_domains: ["example.com"],
    });

    await expect(requireSessionWorkspaceAccess(ordinaryRequest, {})).rejects.toMatchObject({ status: 403 });

    const ssoRequest = await makeRequest({
      auth_source: "enterprise_oidc",
      sso_connection_id: "example-oidc",
      sso_config_version: 2,
      expires_at: Date.now() + 60_000,
    });
    await expect(requireSessionWorkspaceAccess(ssoRequest, {})).resolves.toMatchObject({ access: "full" });
  });

  it("reuses the validated pin without reading the other tab's cookie workspace", async () => {
    const request = await makeRequest();
    request.headers.set("X-Camel-Org", "org_123");
    request.headers.set("X-Camel-Workspace", "pinned");
    orgStub.getWorkspaceAccessContext.mockResolvedValue({
      orgAccess: "member", workspace: { id: "pinned", org_id: "org_123", archived: false }, access: "full",
    });
    await expect(requireSessionWorkspaceAccess(request, {})).resolves.toMatchObject({ workspaceId: "pinned" });
    expect(orgStub.getWorkspaceAccessContext).toHaveBeenCalledExactlyOnceWith("pinned", "user_123");
    expect(orgStub.getActiveOrgMember).not.toHaveBeenCalled();
    expect(orgStub.getInfo).not.toHaveBeenCalled();
  });

  it("fails when the workspace access bootstrap RPC is missing", async () => {
    const error = new Error("No such RPC method getWorkspaceAccessContext");
    orgStub.getWorkspaceAccessContext.mockRejectedValueOnce(error);
    const request = await makeRequest();

    await expect(
      requireSessionWorkspaceAccess(request, {}),
    ).rejects.toBe(error);

    expect(workspaceStub.getInfo).not.toHaveBeenCalled();
    expect(workspaceStub.getMemberAccess).not.toHaveBeenCalled();
  });

  it("retries transient workspace access bootstrap RPC failures", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    orgStub.getWorkspaceAccessContext
      .mockRejectedValueOnce(
        new Error("Durable Object reset because its code was updated."),
      )
      .mockResolvedValueOnce({
        orgAccess: "member",
        workspace: {
          id: "ws_123",
          org_id: "org_123",
          archived: false,
        },
        access: "full",
      });
    const request = await makeRequest();

    await expect(
      requireSessionWorkspaceAccess(request, {}),
    ).resolves.toMatchObject({
      access: "full",
    });

    expect(orgStub.getWorkspaceAccessContext).toHaveBeenCalledTimes(2);
    expect(workspaceStub.getInfoAndMemberAccess).not.toHaveBeenCalled();
    expect(workspaceStub.getInfo).not.toHaveBeenCalled();
    expect(workspaceStub.getMemberAccess).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("starts the workspace reads alongside the session checks, and decides nothing until the session is valid", async () => {
    let releaseInvalidation: (value: number | null) => void = () => {};
    userStub.getSessionInvalidatedAt.mockReturnValueOnce(
      new Promise((resolve) => { releaseInvalidation = resolve; }),
    );
    const request = await makeRequest();
    const pending = requireSessionWorkspaceAccess(request, {});
    await vi.waitFor(() => expect(orgStub.getWorkspaceAccessContext).toHaveBeenCalledWith("ws_123", "user_123"));
    // A logout since the cookie was issued still refuses it.
    releaseInvalidation(Date.now() + 60_000);
    await expect(pending).rejects.toMatchObject({ status: 302 });
  });

  it("still redirects a banned session whose workspace reads started early", async () => {
    const banned = new Response(null, { status: 302, headers: { Location: "/banned" } });
    redirectIfBannedSessionMock.mockRejectedValueOnce(banned);
    const request = await makeRequest();
    await expect(requireSessionWorkspaceAccess(request, {})).rejects.toBe(banned);
  });

  it("reports where its time went", async () => {
    const timings: { session?: number; access?: number } = {};
    const request = await makeRequest();
    await requireSessionWorkspaceAccess(request, {}, undefined, { timings });
    expect(timings.session).toBeGreaterThanOrEqual(0);
    expect(timings.access).toBeGreaterThanOrEqual(timings.session!);
  });
});
