import { describe, expect, it, vi } from "vitest";
import { ensureOrgMembership } from "../src/lib/org-sso.server";

function authEnvWithWorkspaces(
  workspaces: Array<{ id: string; archived: boolean }>,
  allWorkspaces = workspaces,
  accessByWorkspace: Record<string, "full" | "none"> = {},
) {
  const setOrgLastWorkspace = vi.fn(async () => undefined);
  const setMemberAccess = vi.fn(async () => undefined);
  const orgStub = {
    getMember: vi.fn(async () => ({
      user_id: "user-1",
      role: "member",
      joined_at: Date.now(),
    })),
    listUserWorkspaces: vi.fn(async () => workspaces),
    getWorkspaces: vi.fn(async () => allWorkspaces),
    getWorkspaceAccess: vi.fn(
      async (workspaceId: string) => accessByWorkspace[workspaceId] ?? "full",
    ),
  };
  const userStub = {
    getOrgs: vi.fn(async () => [
      { org_id: "org-1", role: "member", last_workspace_id: "restricted" },
    ]),
    hasOrg: vi.fn(async () => true),
    addOrg: vi.fn(async () => undefined),
    updateOrgRole: vi.fn(async () => undefined),
    setOrgLastWorkspace,
  };
  const namespace = (stub: object) => ({
    idFromName: (id: string) => id,
    get: () => stub,
  });
  return {
    env: {
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key",
      ORG: namespace(orgStub),
      USER: namespace(userStub),
      WORKSPACE: {
        idFromName: (id: string) => id,
        get: () => ({ setMemberAccess }),
      },
    } as never,
    orgStub,
    userStub,
    setOrgLastWorkspace,
    setMemberAccess,
  };
}

describe("enterprise SSO membership reconciliation", () => {
  it("does not restore access to a workspace excluded by the authorization source of truth", async () => {
    const fixture = authEnvWithWorkspaces([]);
    await expect(
      ensureOrgMembership(fixture.env, { id: "org-1" } as never, "user-1"),
    ).resolves.toBeNull();
    expect(fixture.orgStub.listUserWorkspaces).toHaveBeenCalledWith("user-1");
    expect(fixture.setOrgLastWorkspace).not.toHaveBeenCalled();
  });

  it("selects an authorized workspace and heals its WorkspaceDO access mirror", async () => {
    const fixture = authEnvWithWorkspaces(
      [{ id: "allowed", archived: false }],
      [
        { id: "allowed", archived: false },
        { id: "restricted", archived: false },
      ],
      { allowed: "full", restricted: "none" },
    );
    await expect(
      ensureOrgMembership(fixture.env, { id: "org-1" } as never, "user-1"),
    ).resolves.toBe("allowed");
    expect(fixture.setOrgLastWorkspace).toHaveBeenCalledWith(
      "org-1",
      "allowed",
    );
    expect(fixture.setMemberAccess).toHaveBeenCalledTimes(2);
    expect(fixture.setMemberAccess).toHaveBeenNthCalledWith(
      1,
      "user-1",
      "full",
      "enterprise-sso-jit",
      expect.any(String),
    );
    expect(fixture.setMemberAccess).toHaveBeenNthCalledWith(
      2,
      "user-1",
      "none",
      "enterprise-sso-jit",
      expect.any(String),
    );
    expect(fixture.userStub.updateOrgRole).toHaveBeenCalledWith(
      "org-1",
      "member",
    );
  });

  it("provisions a new regular member into only the default workspace when JIT is enabled", async () => {
    const addMember = vi.fn(async () => undefined);
    const setWorkspaceAccess = vi.fn(async () => undefined);
    const orgStub = {
      getMember: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
        user_id: "user-1",
        role: "member",
        joined_at: Date.now(),
      }),
      getWorkspaces: vi.fn(async () => [
        { id: "default", archived: false },
        { id: "archived", archived: true },
      ]),
      addMember,
      setWorkspaceAccess,
    };
    const userStub = {
      hasOrg: vi.fn(async () => false),
      addOrg: vi.fn(async () => undefined),
      updateOrgRole: vi.fn(async () => undefined),
      setOrphaned: vi.fn(async () => undefined),
      setOrgLastWorkspace: vi.fn(async () => undefined),
    };
    const workspaceStub = {
      setMemberAccess: vi.fn(async () => undefined),
    };
    const namespace = (stub: object) => ({
      idFromName: (id: string) => id,
      get: () => stub,
    });
    const authEnv = {
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key",
      ORG: namespace(orgStub),
      USER: namespace(userStub),
      WORKSPACE: namespace(workspaceStub),
    } as never;

    await expect(
      ensureOrgMembership(authEnv, { id: "org-1" } as never, "user-1", {
        jitProvisioningEnabled: true,
      }),
    ).resolves.toBe("default");
    expect(addMember).toHaveBeenCalledWith(
      "user-1",
      "member",
      "enterprise-sso-jit",
      {
        workspaceAccessDefault: "none",
        initialWorkspaceId: "default",
      },
      expect.any(String),
    );
    expect(userStub.addOrg).toHaveBeenCalledWith("org-1", "member", "default");
    expect(setWorkspaceAccess).not.toHaveBeenCalled();
    expect(workspaceStub.setMemberAccess).toHaveBeenCalledWith(
      "user-1",
      "full",
      "enterprise-sso-jit",
      expect.any(String),
    );
  });
});
