import { env as cfEnv } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireSession } from "../src/helpers/auth.js";
import { createIntegrationOAuthState } from "../src/integration-oauth-state.js";
import {
  handleGoogleAnalyticsOAuthCallback,
  handleNotionOAuthCallback,
  handleRemoteMcpOAuthCallback,
  handleSalesforceOAuthCallback,
  integrationOAuthCallbackUrl,
  verifyWorkspaceManageConnectionsAccess,
} from "../src/routes/integrations.js";

vi.mock("../src/helpers/auth.js", () => ({
  requireSession: vi.fn(async () => ({ session: { user_id: "user_1", workspace_id: "ws_other" } })),
}));

function makeEnv({
  isAdmin,
  accessLevel = "full",
  isMember = true,
  archived = false,
}: {
  isAdmin: boolean;
  accessLevel?: "full" | "none";
  isMember?: boolean;
  archived?: boolean;
}) {
  const workspaceStub = {
    getInfo: vi.fn(async () =>
      archived ? { id: "ws_1", org_id: "org_1", archived: true } : { id: "ws_1", org_id: "org_1", archived: false },
    ),
    getMemberAccess: vi.fn(async () => ({ access_level: accessLevel })),
  };
  const orgStub = {
    getWorkspaceRecord: vi.fn(async () =>
      archived ? { id: "ws_1", org_id: "org_1", archived: true } : { id: "ws_1", org_id: "org_1", archived: false },
    ),
    getWorkspaceAccess: vi.fn(async () => accessLevel),
    isMember: vi.fn(async () => isMember),
    isAdmin: vi.fn(async () => isAdmin),
  };

  return {
    APP_KV: {
      get: vi.fn(async (key: string) =>
        key === "workspace_org:ws_1" ? "org_1" : null,
      ),
      put: vi.fn(async () => undefined),
    },
    WORKSPACE: {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => workspaceStub),
    },
    ORG: {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => orgStub),
    },
    workspaceStub,
    orgStub,
  };
}

describe("verifyWorkspaceManageConnectionsAccess", () => {
  it("rejects archived workspaces", async () => {
    const env = makeEnv({ archived: true, isAdmin: true });

    await expect(
      verifyWorkspaceManageConnectionsAccess(env as never, "ws_1", "user_1"),
    ).resolves.toEqual({ ok: false, error: "workspace_not_found" });

    expect(env.orgStub.isMember).not.toHaveBeenCalled();
    expect(env.workspaceStub.getMemberAccess).not.toHaveBeenCalled();
    expect(env.orgStub.isAdmin).not.toHaveBeenCalled();
  });

  it("rejects users who are no longer org members", async () => {
    const env = makeEnv({ isAdmin: true, isMember: false });

    await expect(
      verifyWorkspaceManageConnectionsAccess(env as never, "ws_1", "user_1"),
    ).resolves.toEqual({ ok: false, error: "access_denied" });

    expect(env.workspaceStub.getMemberAccess).not.toHaveBeenCalled();
    expect(env.orgStub.isAdmin).not.toHaveBeenCalled();
  });

  it('rejects users with workspace access_level "none"', async () => {
    const env = makeEnv({ isAdmin: true, accessLevel: "none" });

    await expect(
      verifyWorkspaceManageConnectionsAccess(env as never, "ws_1", "user_1"),
    ).resolves.toEqual({ ok: false, error: "access_denied" });

    expect(env.orgStub.isAdmin).not.toHaveBeenCalled();
  });

  it("rejects full-access workspace members who are not org admins", async () => {
    const env = makeEnv({ isAdmin: false });

    await expect(
      verifyWorkspaceManageConnectionsAccess(env as never, "ws_1", "user_1"),
    ).resolves.toEqual({ ok: false, error: "admin_required" });

    expect(env.orgStub.isMember).toHaveBeenCalledWith("user_1");
    expect(env.orgStub.getWorkspaceAccess).toHaveBeenCalledWith("ws_1", "user_1");
    expect(env.workspaceStub.getMemberAccess).not.toHaveBeenCalled();
    expect(env.orgStub.isAdmin).toHaveBeenCalledWith("user_1");
  });

  it("allows org admins with full workspace access", async () => {
    const env = makeEnv({ isAdmin: true });

    await expect(
      verifyWorkspaceManageConnectionsAccess(env as never, "ws_1", "user_1"),
    ).resolves.toEqual({ ok: true, orgId: "org_1" });
  });
});

describe("integrationOAuthCallbackUrl", () => {
  it("derives the public callback origin from the incoming request URL", () => {
    expect(
      integrationOAuthCallbackUrl(
        new URL("https://staging.camelai.dev/api/integrations/google_analytics/oauth?redirect=/connections"),
        "google_analytics",
      ),
    ).toBe("https://staging.camelai.dev/api/integrations/google_analytics/callback");
  });

  it("preserves local ports and safely encodes the integration type", () => {
    expect(
      integrationOAuthCallbackUrl(new URL("http://localhost:3001/connections"), "custom provider"),
    ).toBe("http://localhost:3001/api/integrations/custom%20provider/callback");
  });
});

describe("integration OAuth success redirects", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { provider: "remote_mcp", callback: handleRemoteMcpOAuthCallback },
    { provider: "notion", callback: handleNotionOAuthCallback },
    { provider: "salesforce", callback: handleSalesforceOAuthCallback },
    { provider: "google_analytics", callback: handleGoogleAnalyticsOAuthCallback },
  ])("returns $provider to the state workspace and preserves the return URL", async ({ provider, callback }) => {
    const base = makeEnv({ isAdmin: true });
    Object.assign(base.orgStub, {
      getWorkspaceIntegration: vi.fn(async () => ({ integration_type: "remote_mcp", name: "Remote MCP" })),
      updateWorkspaceIntegration: vi.fn(async () => undefined),
      createWorkspaceIntegration: vi.fn(async () => undefined),
    });
    const env = {
      ...base,
      SESSIONS: cfEnv.SESSIONS,
      USER: { idFromName: (id: string) => id, get: () => ({ consumeOAuthNonce: async () => true }) },
      INTEGRATION_SECRET_KEY: "integration-secret",
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      NOTION_CLIENT_ID: "notion-client-id",
      NOTION_CLIENT_SECRET: "notion-client-secret",
      SALESFORCE_CLIENT_ID: "salesforce-client-id",
      SALESFORCE_CLIENT_SECRET: "salesforce-client-secret",
      GOOGLE_ANALYTICS_CLIENT_ID: "analytics-client-id",
      GOOGLE_ANALYTICS_CLIENT_SECRET: "analytics-client-secret",
    };
    const state = await createIntegrationOAuthState(
      env.SESSIONS,
      provider,
      "ws_1",
      "user_1",
      "/connections?source=setup&workspaceId=ws_other#providers",
      provider === "remote_mcp" ? {
        reauth_integration_id: "integration_1",
        code_verifier: "verifier",
        oauth_client_id: "client-id",
        oauth_token_endpoint: "https://mcp.example.com/token",
        oauth_resource: "https://mcp.example.com/mcp",
      } : undefined,
    );
    vi.stubGlobal("fetch", vi.fn(async (input: string) => input.startsWith("https://analyticsadmin.googleapis.com/")
      ? Response.json({ accountSummaries: [] })
      : Response.json({ access_token: "access-token" })));

    const url = new URL(`https://camelai.dev/api/integrations/${provider}/callback?code=code-1&state=${state}`);
    const req = new Request(url);
    const response = await callback({ req, env, url } as never);

    expect(requireSession).toHaveBeenCalledWith(req, env, { explicitWorkspaceId: "ws_1" });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      `https://camelai.dev/connections?source=setup&workspaceId=ws_1&success=${provider}_connected#providers`,
    );
  });
});
