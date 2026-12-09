import { env as cfEnv } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIntegrationOAuthState } from "../src/integration-oauth-state.js";
import { handleSlackOAuthCallback } from "../src/routes/integrations.js";

vi.mock("../src/helpers/auth.js", () => ({
  requireSession: vi.fn(async () => ({ session: { user_id: "user_1", workspace_id: "ws_other" } })),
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
    getWorkspaceAccessContext: vi.fn(async () => ({
      workspace: { id: "ws_1", org_id: "org_1" }, orgAccess: "member", access: "full",
    })),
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
    removeInstallationsByIds: vi.fn(async () => undefined),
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
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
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
      "https://camelai.dev/connections?success=slack_connected&workspaceId=ws_1",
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
      "https://camelai.dev/connections?success=slack_connected&workspaceId=ws_1",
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
      "https://camelai.dev/connections?success=slack_connected&workspaceId=ws_1",
    );
    expect(slackTeamRegistryStub.removeInstallationsByIds).toHaveBeenCalledWith([
      "int_deleted",
    ]);
    expect(slackTeamRegistryStub.replaceInstallations).not.toHaveBeenCalled();
    expect(slackTeamRegistryStub.upsertInstallation).toHaveBeenCalledOnce();
  });

  it("prevents concurrent OAuth callbacks from overwriting each other while pruning a stale entry", async () => {
    const teamId = `T_RACE_${crypto.randomUUID()}`;
    const realRegistry = cfEnv.SLACK_TEAM_REGISTRY.get(
      cfEnv.SLACK_TEAM_REGISTRY.idFromName(teamId),
    );
    await realRegistry.upsertInstallation({
      workspace_id: "ws_stale",
      org_id: "org_stale",
      integration_id: "int_stale",
      team_id: teamId,
      bot_user_id: "B_STALE",
      updated_at: Date.now() - 10_000,
    });

    const orgAStub = {
      getWorkspaceRecord: vi.fn(async () => ({
        id: "ws_a",
        org_id: "org_a",
        archived: false,
      })),
      getWorkspaceAccessContext: vi.fn(async () => ({
        workspace: { id: "ws_a", org_id: "org_a" }, orgAccess: "member", access: "full",
      })),
      isAdmin: vi.fn(async () => true),
      getWorkspaceIntegration: vi.fn(async () => null),
      createWorkspaceIntegration: vi.fn(async () => undefined),
      updateWorkspaceIntegration: vi.fn(async () => undefined),
      deleteWorkspaceIntegration: vi.fn(async () => undefined),
    };
    const orgBStub = {
      getWorkspaceRecord: vi.fn(async () => ({
        id: "ws_b",
        org_id: "org_b",
        archived: false,
      })),
      getWorkspaceAccessContext: vi.fn(async () => ({
        workspace: { id: "ws_b", org_id: "org_b" }, orgAccess: "member", access: "full",
      })),
      isAdmin: vi.fn(async () => true),
      getWorkspaceIntegration: vi.fn(async () => null),
      createWorkspaceIntegration: vi.fn(async () => undefined),
      updateWorkspaceIntegration: vi.fn(async () => undefined),
      deleteWorkspaceIntegration: vi.fn(async () => undefined),
    };

    // Coordinate the interleaving so BOTH Callback A and Callback B read the
    // same stale registry snapshot before either prunes or registers.
    const releases: Array<() => void> = [];
    let notifyBothSnapshotsRead!: () => void;
    const bothSnapshotsRead = new Promise<void>((resolve) => {
      notifyBothSnapshotsRead = resolve;
    });

    const staleOrgStub = {
      getWorkspaceRecord: vi.fn(async () => ({
        id: "ws_stale",
        org_id: "org_stale",
        archived: false,
      })),
      getWorkspaceIntegration: vi.fn(
        () =>
          new Promise<null>((resolve) => {
            releases.push(() => resolve(null));
            if (releases.length === 2) {
              notifyBothSnapshotsRead();
            }
          }),
      ),
    };

    const sessions = createMockKV();
    const sharedEnv = {
      APP_KV: createMockKV({
        "workspace_org:ws_a": "org_a",
        "workspace_org:ws_b": "org_b",
      }),
      SESSIONS: sessions,
      USER: {
        idFromName: (id: string) => id,
        get: () => ({ consumeOAuthNonce: async () => true }),
      },
      SLACK_CLIENT_ID: "slack-client-id",
      SLACK_CLIENT_SECRET: "slack-client-secret",
      INTEGRATION_SECRET_KEY: "integration-secret",
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn((id: string) => {
          if (id === "org_a") return orgAStub;
          if (id === "org_b") return orgBStub;
          if (id === "org_stale") return staleOrgStub;
          throw new Error(`Unexpected org id: ${id}`);
        }),
      },
      SLACK_TEAM_REGISTRY: cfEnv.SLACK_TEAM_REGISTRY,
    };

    const stateA = await createIntegrationOAuthState(
      sessions,
      "slack",
      "ws_a",
      "user_1",
      "/connections",
    );
    const stateB = await createIntegrationOAuthState(
      sessions,
      "slack",
      "ws_b",
      "user_1",
      "/connections",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        const isA = body.includes("code=code-a");
        return Response.json({
          ok: true,
          access_token: isA ? "xoxb-a" : "xoxb-b",
          token_type: "bot",
          scope: "chat:write,team:read",
          bot_user_id: isA ? "B_A" : "B_B",
          app_id: "A123",
          team: { id: teamId, name: "Acme" },
        });
      }),
    );

    const callbackAPromise = handleSlackOAuthCallback({
      env: sharedEnv,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-a&state=${stateA}`,
      ),
    } as never);
    const callbackBPromise = handleSlackOAuthCallback({
      env: sharedEnv,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-b&state=${stateB}`,
      ),
    } as never);

    // Wait until both A and B have read the stale snapshot [int_stale].
    await bothSnapshotsRead;

    // Let Callback A finish pruning int_stale and registering org_a/ws_a.
    releases[0]!();
    const responseA = await callbackAPromise;
    expect(responseA.status).toBe(302);
    expect(responseA.headers.get("Location")).toBe(
      "https://camelai.dev/connections?success=slack_connected&workspaceId=ws_a",
    );

    // Now let Callback B finish its stale check and prune int_stale.
    // B must NOT wipe A's live registration, and B's upsert must fail conflict.
    releases[1]!();
    const responseB = await callbackBPromise;
    expect(responseB.status).toBe(302);
    expect(responseB.headers.get("Location")).toBe(
      "https://camelai.dev/connections?error=slack_team_already_connected",
    );
    expect(orgBStub.deleteWorkspaceIntegration).toHaveBeenCalledOnce();

    const finalRecords = await realRegistry.listInstallations();
    expect(finalRecords).toHaveLength(1);
    expect(finalRecords[0]).toMatchObject({
      org_id: "org_a",
      workspace_id: "ws_a",
      team_id: teamId,
      bot_user_id: "B_A",
    });
  });

  it("allows legitimate reauth when reauth_integration_id matches the workspace's existing Slack integration", async () => {
    const teamId = `T_REAUTH_${crypto.randomUUID()}`;
    const realRegistry = cfEnv.SLACK_TEAM_REGISTRY.get(
      cfEnv.SLACK_TEAM_REGISTRY.idFromName(teamId),
    );
    await realRegistry.upsertInstallation({
      workspace_id: "ws_1",
      org_id: "org_1",
      integration_id: "int_existing",
      team_id: teamId,
      bot_user_id: "B_OLD",
      updated_at: Date.now() - 5_000,
    });

    const { env, orgStub } = createEnv();
    env.SLACK_TEAM_REGISTRY = cfEnv.SLACK_TEAM_REGISTRY as never;
    orgStub.getWorkspaceIntegration.mockResolvedValue({
      id: "int_existing",
      integration_type: "slack",
      name: "Acme",
      config: JSON.stringify({ team_id: teamId, team_name: "Acme", bot_user_id: "B_OLD" }),
      credentials_encrypted: "old-encrypted",
    } as never);

    const state = await createIntegrationOAuthState(
      env.SESSIONS,
      "slack",
      "ws_1",
      "user_1",
      "/connections",
      { reauth_integration_id: "int_existing" },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          access_token: "xoxb-reauthed",
          token_type: "bot",
          scope: "chat:write,team:read",
          bot_user_id: "B_NEW",
          app_id: "A123",
          team: { id: teamId, name: "Acme" },
        }),
      ),
    );

    const response = await handleSlackOAuthCallback({
      env,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-reauth&state=${state}`,
      ),
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://camelai.dev/connections?success=slack_connected&workspaceId=ws_1",
    );
    expect(orgStub.createWorkspaceIntegration).not.toHaveBeenCalled();
    expect(orgStub.updateWorkspaceIntegration).toHaveBeenCalledWith(
      "ws_1",
      "int_existing",
      expect.objectContaining({ name: "Acme" }),
      "user_1",
    );

    const finalRecords = await realRegistry.listInstallations();
    expect(finalRecords).toHaveLength(1);
    expect(finalRecords[0]).toMatchObject({
      org_id: "org_1",
      workspace_id: "ws_1",
      integration_id: "int_existing",
      team_id: teamId,
      bot_user_id: "B_NEW",
    });
  });

  it("rejects reauth that switches to a Slack team owned by another workspace", async () => {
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
        config: JSON.stringify({ team_id: "T_VICTIM", team_name: "Victim" }),
      })),
    };
    env.ORG.get = vi.fn((id: string) =>
      id === "org_victim" ? victimOrgStub : orgStub,
    ) as never;
    orgStub.getWorkspaceIntegration.mockResolvedValue({
      id: "int_existing",
      integration_type: "slack",
      name: "Acme",
      config: JSON.stringify({ team_id: "T_OWN", team_name: "Acme" }),
      credentials_encrypted: "old-encrypted",
    } as never);
    slackTeamRegistryStub.listInstallations.mockResolvedValue([
      {
        workspace_id: "ws_victim",
        org_id: "org_victim",
        integration_id: "int_victim",
        team_id: "T_VICTIM",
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
      { reauth_integration_id: "int_existing" },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          access_token: "xoxb-hijack",
          token_type: "bot",
          scope: "chat:write,team:read",
          bot_user_id: "B_HIJACK",
          app_id: "A123",
          team: { id: "T_VICTIM", name: "Victim" },
        }),
      ),
    );

    const response = await handleSlackOAuthCallback({
      env,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-reauth&state=${state}`,
      ),
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://camelai.dev/connections?error=slack_team_already_connected",
    );
    expect(orgStub.updateWorkspaceIntegration).not.toHaveBeenCalled();
    expect(slackTeamRegistryStub.upsertInstallation).not.toHaveBeenCalled();
  });

  it("does not let a paused reauth (T1->T2) delete a newer concurrent reauth's (T2->T1) fresh T1 record", async () => {
    const team1 = `T_RACE1_${crypto.randomUUID()}`;
    const team2 = `T_RACE2_${crypto.randomUUID()}`;
    const realRegistry1 = cfEnv.SLACK_TEAM_REGISTRY.get(
      cfEnv.SLACK_TEAM_REGISTRY.idFromName(team1),
    );
    const realRegistry2 = cfEnv.SLACK_TEAM_REGISTRY.get(
      cfEnv.SLACK_TEAM_REGISTRY.idFromName(team2),
    );
    await realRegistry1.upsertInstallation({
      workspace_id: "ws_1",
      org_id: "org_1",
      integration_id: "int_existing",
      team_id: team1,
      bot_user_id: "B_INIT",
      updated_at: Date.now() - 5_000,
    });

    let currentIntegration = {
      id: "int_existing",
      integration_type: "slack",
      name: "Team One",
      config: JSON.stringify({ team_id: team1, team_name: "Team One", bot_user_id: "B_INIT" }),
      credentials_encrypted: "init-encrypted",
    };

    const { env, orgStub } = createEnv();
    orgStub.getWorkspaceIntegration.mockImplementation(async () => ({ ...currentIntegration }) as never);
    orgStub.updateWorkspaceIntegration.mockImplementation(
      async (_wsId: string, _intId: string, patch: { name: string; config: string; credentialsEncrypted: string }) => {
        currentIntegration = {
          ...currentIntegration,
          name: patch.name,
          config: patch.config,
          credentials_encrypted: patch.credentialsEncrypted,
        };
      },
    );

    let notifyAReachedCleanup!: () => void;
    const aReachedCleanup = new Promise<void>((resolve) => {
      notifyAReachedCleanup = resolve;
    });
    let releaseACleanup!: () => void;
    const allowACleanup = new Promise<void>((resolve) => {
      releaseACleanup = resolve;
    });
    let pausedOnce = false;

    const team1Id = cfEnv.SLACK_TEAM_REGISTRY.idFromName(team1);
    const team2Id = cfEnv.SLACK_TEAM_REGISTRY.idFromName(team2);
    env.SLACK_TEAM_REGISTRY = {
      idFromName: (name: string) => cfEnv.SLACK_TEAM_REGISTRY.idFromName(name),
      get: (id: DurableObjectId) => {
        if (id.equals(team1Id)) {
          return {
            listInstallations: () => realRegistry1.listInstallations(),
            replaceInstallations: (records: never) => realRegistry1.replaceInstallations(records),
            upsertInstallation: (record: never) => realRegistry1.upsertInstallation(record),
            removeInstallationsByIds: async (
              ids: string[],
              options?: { maxUpdatedAt?: number },
            ) => {
              if (!pausedOnce) {
                pausedOnce = true;
                notifyAReachedCleanup();
                await allowACleanup;
              }
              return realRegistry1.removeInstallationsByIds(ids, options);
            },
          };
        }
        if (id.equals(team2Id)) {
          return realRegistry2;
        }
        return cfEnv.SLACK_TEAM_REGISTRY.get(id);
      },
    } as never;

    const stateA = await createIntegrationOAuthState(
      env.SESSIONS,
      "slack",
      "ws_1",
      "user_1",
      "/connections",
      { reauth_integration_id: "int_existing" },
    );
    const stateB = await createIntegrationOAuthState(
      env.SESSIONS,
      "slack",
      "ws_1",
      "user_1",
      "/connections",
      { reauth_integration_id: "int_existing" },
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = String(init?.body ?? "");
        const isReauthA = body.includes("code=code-a");
        return Response.json({
          ok: true,
          access_token: isReauthA ? "xoxb-t2" : "xoxb-t1-fresh",
          token_type: "bot",
          scope: "chat:write,team:read",
          bot_user_id: isReauthA ? "B_T2" : "B_T1_FRESH",
          app_id: "A123",
          team: isReauthA
            ? { id: team2, name: "Team Two" }
            : { id: team1, name: "Team One" },
        });
      }),
    );

    // Start Reauth A (T1 -> T2); it pauses right before cleaning up T1.
    const callbackAPromise = handleSlackOAuthCallback({
      env,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-a&state=${stateA}`,
      ),
    } as never);
    await aReachedCleanup;

    // While A is paused, Reauth B switches back (T2 -> T1) and completes.
    const responseB = await handleSlackOAuthCallback({
      env,
      url: new URL(
        `https://camelai.dev/api/integrations/slack/callback?code=code-b&state=${stateB}`,
      ),
    } as never);
    expect(responseB.status).toBe(302);
    expect(responseB.headers.get("Location")).toBe(
      "https://camelai.dev/connections?success=slack_connected&workspaceId=ws_1",
    );

    // Resume A's stale T1 cleanup; it must NOT delete B's fresh T1 record.
    releaseACleanup();
    const responseA = await callbackAPromise;
    expect(responseA.status).toBe(302);
    expect(responseA.headers.get("Location")).toBe(
      "https://camelai.dev/connections?success=slack_connected&workspaceId=ws_1",
    );

    const team1Records = await realRegistry1.listInstallations();
    expect(team1Records).toHaveLength(1);
    expect(team1Records[0]).toMatchObject({
      workspace_id: "ws_1",
      org_id: "org_1",
      integration_id: "int_existing",
      team_id: team1,
      bot_user_id: "B_T1_FRESH",
    });

    const team2Records = await realRegistry2.listInstallations();
    expect(team2Records).toHaveLength(0);
  });
});
