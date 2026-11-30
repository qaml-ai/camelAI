import { afterEach, describe, expect, it, vi } from "vitest";
import { createIntegrationOAuthState } from "../src/integration-oauth-state.js";
import { handleSlackOAuthCallback } from "../src/routes/integrations.js";

vi.mock("../src/helpers/auth.js", () => ({
  requireSession: vi.fn(async () => ({ session: { user_id: "user_1" } })),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

function createMockKV(initial: Record<string, string> = {}): KVNamespace {
  const store = new Map<string, string>(Object.entries(initial));

  return {
    async get(key: string, type?: "text" | "json"): Promise<unknown> {
      const value = store.get(key) ?? null;
      return type === "json" && value ? JSON.parse(value) : value;
    },
    async put(key: string, value: string): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

function createEnv() {
  const workspaceStub = {
    getInfo: vi.fn(async () => ({
      id: "ws_1",
      org_id: "org_1",
      archived: false,
    })),
    getMemberAccess: vi.fn(async () => ({ access_level: "full" })),
    getIntegration: vi.fn(async () => null),
    createIntegration: vi.fn(async () => undefined),
    updateIntegration: vi.fn(async () => undefined),
  };
  const orgStub = {
    getWorkspaceRecord: vi.fn(async () => ({
      id: "ws_1",
      org_id: "org_1",
      archived: false,
    })),
    getWorkspaceAccess: vi.fn(async () => "full"),
    isMember: vi.fn(async () => true),
    isAdmin: vi.fn(async () => true),
    getWorkspaceIntegration: vi.fn(async () => null),
    createWorkspaceIntegration: vi.fn(async () => undefined),
    updateWorkspaceIntegration: vi.fn(async () => undefined),
  };
  const slackTeamRegistryStub = {
    listInstallations: vi.fn(async () => [] as Array<{
      workspace_id: string;
      org_id: string;
      integration_id: string;
      team_id: string;
      bot_user_id?: string;
      updated_at: number;
    }>),
    replaceInstallations: vi.fn(async () => undefined),
    upsertInstallation: vi.fn(async () => undefined),
  };

  return {
    env: {
      APP_KV: createMockKV({ "workspace_org:ws_1": "org_1" }),
      SESSIONS: createMockKV(),
      USER: { idFromName: (id: string) => id, get: () => ({ consumeOAuthNonce: async () => true }) },
      SLACK_CLIENT_ID: "slack-client-id",
      SLACK_CLIENT_SECRET: "slack-client-secret",
      INTEGRATION_SECRET_KEY: "integration-secret",
      WORKSPACE: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => workspaceStub),
      },
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => orgStub),
      },
      SLACK_TEAM_REGISTRY: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => slackTeamRegistryStub),
      },
    },
    workspaceStub,
    orgStub,
    slackTeamRegistryStub,
  };
}

describe("handleSlackOAuthCallback", () => {
  it("treats a null Slack bot user id as absent when registering an installation", async () => {
    const { env, workspaceStub, orgStub, slackTeamRegistryStub } = createEnv();
    const state = await createIntegrationOAuthState(
      env.SESSIONS,
      "slack",
      "ws_1",
      "user_1",
      "/connections",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          access_token: "xoxb-token",
          token_type: "bot",
          scope: "chat:write,team:read",
          bot_user_id: null,
          app_id: "A123",
          team: { id: "T123", name: "Acme" },
          authed_user: { id: "U123", access_token: null },
        }),
      ),
    );

    const response = await handleSlackOAuthCallback({
      env,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-1&state=${state}`,
      ),
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://camelai.dev/connections?success=slack_connected",
    );
    expect(env.APP_KV.get).toBeDefined();
    expect(workspaceStub.createIntegration).not.toHaveBeenCalled();
    expect(orgStub.createWorkspaceIntegration).toHaveBeenCalledOnce();
    expect(slackTeamRegistryStub.upsertInstallation).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace_id: "ws_1",
        org_id: "org_1",
        team_id: "T123",
        bot_user_id: undefined,
      }),
    );
  });

  it("rejects cross-org Slack team installation when another org has an active installation", async () => {
    const { env, orgStub, slackTeamRegistryStub } = createEnv();
    const victimOrgStub = {
      getWorkspaceRecord: vi.fn(async () => ({
        id: "ws_victim",
        org_id: "org_victim",
        archived: false,
      })),
      getWorkspaceIntegration: vi.fn(async () => ({
        id: "int_victim",
        integration_type: "slack",
        config: JSON.stringify({ team_id: "T123", team_name: "Acme" }),
      })),
    };
    env.ORG.get = vi.fn((id: string) =>
      id === "org_victim" ? victimOrgStub : orgStub,
    ) as never;
    slackTeamRegistryStub.listInstallations.mockResolvedValue([
      {
        workspace_id: "ws_victim",
        org_id: "org_victim",
        integration_id: "int_victim",
        team_id: "T123",
        bot_user_id: "B_VICTIM",
        updated_at: Date.now() - 1000,
      },
    ]);

    const state = await createIntegrationOAuthState(
      env.SESSIONS,
      "slack",
      "ws_1",
      "user_1",
      "/connections",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          access_token: "xoxb-attacker",
          token_type: "bot",
          scope: "chat:write,team:read",
          bot_user_id: "B_ATTACKER",
          app_id: "A123",
          team: { id: "T123", name: "Acme" },
        }),
      ),
    );

    const response = await handleSlackOAuthCallback({
      env,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-1&state=${state}`,
      ),
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://camelai.dev/connections?error=slack_team_already_connected",
    );
    expect(orgStub.createWorkspaceIntegration).not.toHaveBeenCalled();
    expect(slackTeamRegistryStub.upsertInstallation).not.toHaveBeenCalled();
  });

  it("allows reconnecting the same Slack team in the same org and workspace", async () => {
    const { env, orgStub, slackTeamRegistryStub } = createEnv();
    slackTeamRegistryStub.listInstallations.mockResolvedValue([
      {
        workspace_id: "ws_1",
        org_id: "org_1",
        integration_id: "int_existing",
        team_id: "T123",
        bot_user_id: "B123",
        updated_at: Date.now() - 1000,
      },
    ]);

    const state = await createIntegrationOAuthState(
      env.SESSIONS,
      "slack",
      "ws_1",
      "user_1",
      "/connections",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          access_token: "xoxb-refresh",
          token_type: "bot",
          scope: "chat:write,team:read",
          bot_user_id: "B123",
          app_id: "A123",
          team: { id: "T123", name: "Acme" },
        }),
      ),
    );

    const response = await handleSlackOAuthCallback({
      env,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-1&state=${state}`,
      ),
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://camelai.dev/connections?success=slack_connected",
    );
    expect(orgStub.createWorkspaceIntegration).toHaveBeenCalledOnce();
    expect(slackTeamRegistryStub.upsertInstallation).toHaveBeenCalledOnce();
  });

  it("prunes stale registry entries when a prior org deleted its Slack integration", async () => {
    const { env, orgStub, slackTeamRegistryStub } = createEnv();
    const formerOrgStub = {
      getWorkspaceRecord: vi.fn(async () => ({
        id: "ws_old",
        org_id: "org_old",
        archived: false,
      })),
      getWorkspaceIntegration: vi.fn(async () => null),
    };
    env.ORG.get = vi.fn((id: string) =>
      id === "org_old" ? formerOrgStub : orgStub,
    ) as never;
    slackTeamRegistryStub.listInstallations.mockResolvedValue([
      {
        workspace_id: "ws_old",
        org_id: "org_old",
        integration_id: "int_deleted",
        team_id: "T123",
        bot_user_id: "B_OLD",
        updated_at: Date.now() - 1000,
      },
    ]);

    const state = await createIntegrationOAuthState(
      env.SESSIONS,
      "slack",
      "ws_1",
      "user_1",
      "/connections",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          access_token: "xoxb-new",
          token_type: "bot",
          scope: "chat:write,team:read",
          bot_user_id: "B_NEW",
          app_id: "A123",
          team: { id: "T123", name: "Acme" },
        }),
      ),
    );

    const response = await handleSlackOAuthCallback({
      env,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-1&state=${state}`,
      ),
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://camelai.dev/connections?success=slack_connected",
    );
    expect(slackTeamRegistryStub.replaceInstallations).toHaveBeenCalledWith([]);
    expect(slackTeamRegistryStub.upsertInstallation).toHaveBeenCalledOnce();
  });
});
