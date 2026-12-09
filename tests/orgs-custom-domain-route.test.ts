import { beforeEach, describe, expect, it, vi } from "vitest";

const requirePathOrgSessionMock = vi.fn();
const getEnvMock = vi.fn();
const listWorkerScriptsMock = vi.fn();
const getWorkerScriptMock = vi.fn();
const listUserWorkspacesMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requirePathOrgSession: requirePathOrgSessionMock,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/auth-do", () => ({
  getWorkerScript: getWorkerScriptMock,
  listUserWorkspaces: listUserWorkspacesMock,
}));

vi.mock("../workers/main/src/cf-api-proxy", () => ({
  createOrRefreshCustomHostname: vi.fn(),
  deleteCustomHostname: vi.fn(),
}));

const { loader } = await import("@/routes/api/orgs.$id.custom-domain");

describe("GET /api/orgs/:id/custom-domain workspace scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const orgStub = {
      listWorkerScripts: listWorkerScriptsMock,
    };
    getEnvMock.mockReturnValue({
      USER: {},
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => orgStub),
      },
      WORKSPACE: {},
      SESSIONS: {},
      EMAIL_TO_USER: {},
      APP_KV: {},
      TOKEN_SIGNING_SECRET: "secret",
    });
    requirePathOrgSessionMock.mockResolvedValue({ user_id: "user_1" });
    listUserWorkspacesMock.mockResolvedValue([
      { id: "ws_full", access_level: "full" },
      { id: "ws_read", access_level: "read" },
      { id: "ws_none", access_level: "none" },
    ]);
  });

  it("filters custom domains to scripts in the caller's accessible workspaces", async () => {
    listWorkerScriptsMock.mockResolvedValueOnce([
      {
        script_name: "app-full",
        workspace_id: "ws_full",
        custom_domain_hostname: "full.example.com",
        custom_domain_status: "active",
        custom_domain_ssl_status: "active",
        custom_domain_error: null,
      },
      {
        script_name: "app-read",
        workspace_id: "ws_read",
        custom_domain_hostname: "read.example.com",
        custom_domain_status: "pending",
        custom_domain_ssl_status: "initializing",
        custom_domain_error: null,
      },
      {
        script_name: "app-none",
        workspace_id: "ws_none",
        custom_domain_hostname: "none.example.com",
        custom_domain_status: "active",
        custom_domain_ssl_status: "active",
        custom_domain_error: null,
      },
      {
        script_name: "app-restricted",
        workspace_id: "ws_other",
        custom_domain_hostname: "secret.example.com",
        custom_domain_status: "active",
        custom_domain_ssl_status: "active",
        custom_domain_error: null,
      },
      {
        script_name: "app-orphan",
        workspace_id: null,
        custom_domain_hostname: "orphan.example.com",
        custom_domain_status: "active",
        custom_domain_ssl_status: "active",
        custom_domain_error: null,
      },
      {
        script_name: "app-no-domain",
        workspace_id: "ws_full",
        custom_domain_hostname: null,
        custom_domain_status: null,
        custom_domain_ssl_status: null,
        custom_domain_error: null,
      },
    ]);

    const res = await loader({
      request: new Request("https://camelai.test/api/orgs/org_1/custom-domain"),
      context: {},
      params: { id: "org_1" },
    } as never);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { domains: Array<{ script_name: string; hostname: string }> };
    expect(body.domains.map((d) => d.script_name)).toEqual(["app-full", "app-read"]);
    expect(body.domains.map((d) => d.hostname)).toEqual(["full.example.com", "read.example.com"]);
  });

  it("propagates an org-entry denial before listing domains", async () => {
    requirePathOrgSessionMock.mockRejectedValueOnce(new Response(null, { status: 403 }));
    await expect(loader({
      request: new Request("https://camelai.test/api/orgs/org_2/custom-domain"),
      context: {},
      params: { id: "org_2" },
    } as never)).rejects.toMatchObject({ status: 403 });
    expect(listWorkerScriptsMock).not.toHaveBeenCalled();
  });
});
