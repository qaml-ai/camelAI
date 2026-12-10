import { beforeEach, describe, expect, it, vi } from "vitest";
import { ENTERPRISE_OIDC_AUTH_SOURCE } from "../workers/main/src/signed-session";

const requireAuthContextMock = vi.fn();
const requireOrgAdminMock = vi.fn();
const getEnvMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requireAuthContext: requireAuthContextMock,
  requireOrgAdmin: requireOrgAdminMock,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

const { loader } = await import("@/routes/_app.settings.organization.sso");

describe("organization SSO settings authorization", () => {
  const authContext = {
    user: { id: "admin-1" },
    currentOrg: {
      id: "org-1",
      slug: "acme",
      name: "Acme",
      billing_status: "enterprise",
    },
  };
  const orgStub = {
    getSsoConfig: vi.fn(),
    getSsoConnectionTest: vi.fn(),
  };
  const env = {
    WORKER_BASE_URL: "https://camelai.test",
    ORG: {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => orgStub),
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    requireAuthContextMock.mockResolvedValue(authContext);
    requireOrgAdminMock.mockResolvedValue(authContext);
    getEnvMock.mockReturnValue(env);
    orgStub.getSsoConfig.mockResolvedValue(null);
    orgStub.getSsoConnectionTest.mockResolvedValue(null);
  });

  it("loads SSO settings for an organization administrator", async () => {
    const result = await loader({
      request: new Request("https://camelai.test/settings/organization/sso"),
      context: {},
      params: {},
    } as never);

    expect(requireOrgAdminMock).toHaveBeenCalledWith(
      expect.any(Request),
      {},
      "org-1",
    );
    expect(result).toMatchObject({
      org: authContext.currentOrg,
      config: null,
      connectionTest: null,
      callbackUrl: "https://camelai.test/api/auth/enterprise-oidc/callback",
    });
  });

  it("does not read SSO state when administrator authorization fails", async () => {
    requireOrgAdminMock.mockRejectedValueOnce(
      new Response(null, { status: 302 }),
    );

    await expect(
      loader({
        request: new Request("https://camelai.test/settings/organization/sso"),
        context: {},
        params: {},
      } as never),
    ).rejects.toBeInstanceOf(Response);

    expect(orgStub.getSsoConfig).not.toHaveBeenCalled();
    expect(orgStub.getSsoConnectionTest).not.toHaveBeenCalled();
  });

  it("allows changing Require SSO only from a current SSO session on a tested connection", async () => {
    const config = {
      enabled: true,
      connection_tested_at: Date.now(),
      connection_id: "connection-1",
      email_domains: ["example.com"],
      config_version: 2,
    };
    const session = {
      auth_source: ENTERPRISE_OIDC_AUTH_SOURCE,
      org_id: "org-1",
      user_email: "admin@example.com",
      expires_at: Date.now() + 60_000,
      sso_connection_id: "connection-1",
      sso_config_version: 2,
    };
    const read = () => loader({
      request: new Request("https://camelai.test/settings/organization/sso"),
      context: {}, params: {},
    } as never);

    orgStub.getSsoConfig.mockResolvedValue(config);
    requireOrgAdminMock.mockResolvedValue({ ...authContext, session: { org_id: "org-1" } });
    expect(await read()).toMatchObject({ canChangeRequirement: false });

    requireOrgAdminMock.mockResolvedValue({ ...authContext, session });
    expect(await read()).toMatchObject({ canChangeRequirement: true });

    orgStub.getSsoConfig.mockResolvedValue({ ...config, connection_tested_at: undefined });
    expect(await read()).toMatchObject({ canChangeRequirement: false });
  });
});
