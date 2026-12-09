import { beforeEach, describe, expect, it, vi } from "vitest";

const getEnvMock = vi.fn();
const getSignedSessionMock = vi.fn();
const requireAccessMappedOrgMock = vi.fn();
const validateSessionMapsToOrgMock = vi.fn();
const validateSessionIdentityMapsToOrgMock = vi.fn();
const requireWorkerSessionMock = vi.fn();
const bridgeWorkspaceStatusStreamMock = vi.fn();

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/cookies.server", () => ({
  getSignedSessionFromRequest: getSignedSessionMock,
}));

vi.mock("@/lib/ban.server", () => ({
  redirectIfBannedSession: vi.fn(async () => undefined),
}));

vi.mock("@/lib/cloudflare-access-auth.server", () => ({
  requireAccessMappedOrg: requireAccessMappedOrgMock,
  tryCloudflareAccessSilentLogin: vi.fn(async () => null),
}));

vi.mock("@/lib/pomerium-auth.server", () => ({
  tryPomeriumSilentLogin: vi.fn(async () => null),
}));

vi.mock("@/lib/auth-do", () => ({
  listUserWorkspacesAcrossOrgs: vi.fn(async () => [
    { id: "ws_1", org_id: "org_1", name: "Main", access_level: "full" },
  ]),
  listOrgWorkspaces: vi.fn(async () => []),
  getWorkspace: vi.fn(async () => null),
}));

vi.mock("../workers/main/src/helpers/proxy-auth-providers", () => ({
  isProxyAuthSource: (source?: string | null) => source === "cloudflare_access",
  validateSessionMapsToOrg: validateSessionMapsToOrgMock,
  validateSessionIdentityMapsToOrg: validateSessionIdentityMapsToOrgMock,
}));

vi.mock("../workers/main/src/helpers/proxy-auth-providers.js", () => ({
  isProxyAuthSource: (source?: string | null) => source === "cloudflare_access",
  validateSessionMapsToOrg: validateSessionMapsToOrgMock,
  validateSessionIdentityMapsToOrg: validateSessionIdentityMapsToOrgMock,
}));

vi.mock("../workers/main/src/org-sso", () => ({
  validateOrgSsoSession: vi.fn(async () => true),
}));

vi.mock("../workers/main/src/helpers/auth.js", () => ({
  requireSession: requireWorkerSessionMock,
}));

vi.mock("../workers/main/src/workspace-status-stream.js", () => ({
  bridgeWorkspaceStatusStream: bridgeWorkspaceStatusStreamMock,
}));

const { getAuthContext, requireOrgAdmin } = await import("@/lib/auth.server");
const { handleWorkspaceStatusStream } = await import(
  "../workers/main/src/routes/status-stream"
);

describe("Bug 7a: requireOrgAdmin proxy-org mapping and non-current-org stale-role check", () => {
  const orgIsAdminMocks = new Map<string, ReturnType<typeof vi.fn>>();

  function setupEnv(session: Record<string, unknown>, cachedOrgs: Array<{ org_id: string; role: string }>) {
    orgIsAdminMocks.clear();
    const org1IsAdmin = vi.fn(async () => true);
    const org2IsAdmin = vi.fn(async () => false);
    orgIsAdminMocks.set("org_1", org1IsAdmin);
    orgIsAdminMocks.set("org_2", org2IsAdmin);

    const userStub = {
      getSessionInvalidatedAt: vi.fn(async () => null),
      getAuthBootstrap: vi.fn(async () => ({
        profile: {
          id: "user_1",
          email: "user@example.com",
          name: "User",
          is_superuser: false,
          email_verified_at: Date.now(),
        },
        orgs: cachedOrgs.map((entry) => ({
          ...entry,
          joined_at: Date.now(),
          last_workspace_id: null,
        })),
        onboarding: { completed_at: Date.now() },
        sessionInvalidatedAt: null,
      })),
    };

    const makeOrgStub = (orgId: string) => ({
      isMember: async () => true,
      getWorkspaceAccessContext: async (id: string) => ({
        workspace: { id, org_id: orgId, archived: false }, access: "full",
      }),
      getAuthContextBootstrap: vi.fn(async () => ({
        info: { id: orgId, name: `Org ${orgId}`, slug: orgId, archived: false },
        member: { user_id: "user_1", role: "admin", joined_at: Date.now() },
        workspaces: [{ id: "ws_1", org_id: orgId, name: "Main", access_level: "full" }],
        llmProviderConfig: null,
      })),
      isAdmin: orgIsAdminMocks.get(orgId) ?? vi.fn(async () => false),
    });

    getSignedSessionMock.mockResolvedValue(session);
    getEnvMock.mockReturnValue({
      USER: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => userStub),
      },
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key",
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn((id: string) => makeOrgStub(id)),
      },
      WORKSPACE: {},
      SESSIONS: {},
      EMAIL_TO_USER: {},
      APP_KV: {},
      TOKEN_SIGNING_SECRET: "secret",
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    validateSessionMapsToOrgMock.mockResolvedValue("valid");
    requireAccessMappedOrgMock.mockResolvedValue(null);
  });

  it("uses the cookie default if a validated workspace disappears during bootstrap", async () => {
    setupEnv({ user_id: "user_1", org_id: "org_1", workspace_id: "ws_1", created_at: Date.now() },
      [{ org_id: "org_1", role: "admin" }]);
    // The targeted RPC sees ws_removed. The full bootstrap and subsequent
    // workspace record read see only ws_1, as after a concurrent archival.
    const request = new Request("https://camelai.test/settings", {
      headers: { "X-Camel-Org": "org_1", "X-Camel-Workspace": "ws_removed" },
    });
    const auth = await getAuthContext(request, {} as never);
    expect(auth?.session.workspace_id).toBe("ws_1");
    expect(auth?.currentWorkspace?.id).toBe("ws_1");
    expect(auth?.resignedSessionCookie).toBeUndefined();
  });

  it("enforces requireAccessMappedOrg when targeting a non-current org", async () => {
    setupEnv(
      {
        user_id: "user_1",
        org_id: "org_1",
        workspace_id: "ws_1",
        created_at: Date.now(),
        user_email: "user@example.com",
        auth_source: "cloudflare_access",
      },
      [
        { org_id: "org_1", role: "admin" },
        { org_id: "org_2", role: "admin" },
      ],
    );
    const forbidden = Response.json({ error: "Unmapped org" }, { status: 403 });
    requireAccessMappedOrgMock.mockResolvedValueOnce(forbidden);

    const request = new Request("https://camelai.test/api/orgs/org_2/llm-provider");
    await expect(requireOrgAdmin(request, {} as never, "org_2")).rejects.toBe(
      forbidden,
    );
    expect(requireAccessMappedOrgMock).toHaveBeenCalledWith(
      request,
      expect.any(Object),
      expect.objectContaining({ org_id: "org_1", auth_source: "cloudflare_access" }),
      "org_2",
    );
    expect(orgIsAdminMocks.get("org_2")).not.toHaveBeenCalled();
  });

  it("never short-circuits on stale cached UserDO admin role for a non-current org", async () => {
    setupEnv(
      {
        user_id: "user_1",
        org_id: "org_1",
        workspace_id: "ws_1",
        created_at: Date.now(),
        user_email: "user@example.com",
        auth_source: null,
      },
      [
        { org_id: "org_1", role: "admin" },
        // Stale cached role says admin, but OrgDO org_2.isAdmin returns false
        { org_id: "org_2", role: "admin" },
      ],
    );

    const request = new Request("https://camelai.test/api/orgs/org_2/llm-provider");
    let thrown: unknown;
    try {
      await requireOrgAdmin(request, {} as never, "org_2");
    } catch (err) {
      thrown = err;
    }
    expect(orgIsAdminMocks.get("org_2")).toHaveBeenCalledWith("user_1");
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(302);
  });
});

describe("Bug 7b: status-stream cross-org proxy identity mapping check", () => {
  function makeWorkerEnv(orgId: string) {
    const wsStub = {
      getInfo: vi.fn(async () => ({ id: "ws_2", org_id: orgId, archived: false })),
    };
    const orgStub = {
      getInfo: vi.fn(async () => ({ id: orgId, archived: false })),
      isMember: vi.fn(async () => true),
      getWorkspaceAccess: vi.fn(async () => "full"),
    };
    return {
      WORKSPACE: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => wsStub),
      },
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key",
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => orgStub),
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    requireWorkerSessionMock.mockResolvedValue({
      session: {
        user_id: "user_1",
        org_id: "org_1",
        user_email: "user@example.com",
        auth_source: "cloudflare_access",
      },
    });
    bridgeWorkspaceStatusStreamMock.mockResolvedValue(new Response("ok", { status: 200 }));
  });

  it("returns 403 when cross-org proxy identity validation is invalid", async () => {
    validateSessionIdentityMapsToOrgMock.mockResolvedValueOnce("invalid");
    const env = makeWorkerEnv("org_2");
    const req = new Request("https://camelai.test/api/workspaces/ws_2/status");

    const res = await handleWorkspaceStatusStream({
      req,
      env: env as never,
      url: new URL(req.url),
      match: ["", "ws_2"] as unknown as RegExpMatchArray,
    } as never);

    expect(res.status).toBe(403);
    expect(validateSessionIdentityMapsToOrgMock).toHaveBeenCalledWith(
      req,
      env,
      expect.objectContaining({ org_id: "org_1", auth_source: "cloudflare_access" }),
      "org_2",
    );
    expect(bridgeWorkspaceStatusStreamMock).not.toHaveBeenCalled();
  });

  it("returns 503 when cross-org proxy identity validation is unavailable", async () => {
    validateSessionIdentityMapsToOrgMock.mockResolvedValueOnce("unavailable");
    const env = makeWorkerEnv("org_2");
    const req = new Request("https://camelai.test/api/workspaces/ws_2/status");

    const res = await handleWorkspaceStatusStream({
      req,
      env: env as never,
      url: new URL(req.url),
      match: ["", "ws_2"] as unknown as RegExpMatchArray,
    } as never);

    expect(res.status).toBe(503);
    expect(bridgeWorkspaceStatusStreamMock).not.toHaveBeenCalled();
  });

  it("allows stream when cross-org proxy identity validation is valid", async () => {
    validateSessionIdentityMapsToOrgMock.mockResolvedValueOnce("valid");
    const env = makeWorkerEnv("org_2");
    const req = new Request("https://camelai.test/api/workspaces/ws_2/status");

    const res = await handleWorkspaceStatusStream({
      req,
      env: env as never,
      url: new URL(req.url),
      match: ["", "ws_2"] as unknown as RegExpMatchArray,
    } as never);

    expect(res.status).toBe(200);
    expect(bridgeWorkspaceStatusStreamMock).toHaveBeenCalledOnce();
  });
});
