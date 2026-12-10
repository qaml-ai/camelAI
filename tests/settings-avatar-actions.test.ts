import { beforeEach, describe, expect, it, vi } from "vitest";

const requireAuthContextMock = vi.fn();
const getAuthEnvMock = vi.fn();
const getEnvMock = vi.fn();
const updateUserMock = vi.fn();
const updateWorkspaceMock = vi.fn();
const resetOnboardingForUserMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requireAuthContext: requireAuthContextMock,
  getAuthEnv: getAuthEnvMock,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/auth-do", () => ({
  updateUser: updateUserMock,
  updateWorkspace: updateWorkspaceMock,
  resetOnboardingForUser: resetOnboardingForUserMock,
}));

const profileRoute = await import("@/routes/_app.settings.profile");
const orgRoute = await import("@/routes/_app.settings.organization.general");
const workspaceRoute = await import("@/routes/_app.settings.workspace.general");

function postForm(entries: Record<string, string>, scopeUserId: string | null = "user_1", headers?: HeadersInit) {
  const formData = new FormData();
  if (scopeUserId !== null) formData.set("scopeUserId", scopeUserId);
  formData.set("scopeOrgId", "org_1");
  formData.set("scopeWorkspaceId", "workspace_1");
  for (const [key, value] of Object.entries(entries)) {
    formData.set(key, value);
  }
  return new Request("https://camelai.com/settings", {
    method: "POST",
    body: formData,
    headers,
  });
}

describe("settings avatar action intents", () => {
  const authEnv = {};

  beforeEach(() => {
    vi.clearAllMocks();
    getEnvMock.mockReturnValue({});
    getAuthEnvMock.mockReturnValue(authEnv);
    requireAuthContextMock.mockResolvedValue({
      user: { id: "user_1", is_superuser: false },
      session: { auth_source: null, org_id: "org_1" },
      currentOrg: { id: "org_1" },
      currentWorkspace: { id: "workspace_1", access_level: "full" },
    });
    updateUserMock.mockResolvedValue({});
    updateWorkspaceMock.mockResolvedValue({});
  });

  it.each([null, "other-user"])("refuses headerless native forms rendered for %s before writing", async scopeUserId => {
    for (const action of [profileRoute.action, workspaceRoute.action, orgRoute.action]) {
      const result = await action({
        request: postForm({ name: "Changed" }, scopeUserId),
        context: {}, params: {},
      } as never);
      expect(result).toMatchObject({ init: { status: 409 }, data: { code: "stale_scope" } });
    }
    expect(updateUserMock).not.toHaveBeenCalled();
    expect(updateWorkspaceMock).not.toHaveBeenCalled();
    expect(getAuthEnvMock).not.toHaveBeenCalled();
  });

  it("refuses a stale profile SSO link before minting its link cookie", async () => {
    const origin = "https://camelai.com";
    getEnvMock.mockReturnValue({ WORKER_BASE_URL: origin });
    const { action } = await import("@/routes/api/auth.enterprise-oidc.link");
    const result = await action({
      request: postForm({ org_id: "org_1" }, "previous-user", { Origin: origin }),
      context: {}, params: {},
    } as never);
    expect(result).toMatchObject({ init: { status: 409 }, data: { code: "stale_scope" } });
  });

  it("accepts the matching header on a profile POST without a body scope", async () => {
    const result = await profileRoute.action({
      request: postForm({ intent: "updateProfile", name: "Updated" }, null, { "X-Camel-User": "user_1" }), context: {}, params: {},
    } as never);
    expect(result).toMatchObject({ success: true });
    expect(updateUserMock).toHaveBeenCalledWith(authEnv, "user_1", { name: "Updated" });
  });

  it("updates only the profile avatar without requiring a name", async () => {
    const result = await profileRoute.action({
      request: postForm({
        intent: "updateAvatar",
        avatarColor: "#7c3aed",
        avatarContent: "AB",
      }),
      context: {},
      params: {},
    } as never);

    expect(result).toEqual({
      success: true,
      avatar: { color: "#7C3AED", content: "AB" },
    });
    expect(updateUserMock).toHaveBeenCalledWith(authEnv, "user_1", {
      avatar: { color: "#7C3AED", content: "AB" },
    });
  });

  it("rejects invalid profile avatar values", async () => {
    const result = await profileRoute.action({
      request: postForm({
        intent: "updateAvatar",
        avatarColor: "red",
        avatarContent: "ABC",
      }),
      context: {},
      params: {},
    } as never);

    expect(result).toEqual({ error: "Invalid avatar" });
    expect(updateUserMock).not.toHaveBeenCalled();
  });

  it("keeps profile avatar updates behind auth checks", async () => {
    requireAuthContextMock.mockRejectedValueOnce(new Error("Auth required"));

    await expect(
      profileRoute.action({
        request: postForm({
          intent: "updateAvatar",
          avatarColor: "#7C3AED",
          avatarContent: "AB",
        }),
        context: {},
        params: {},
      } as never),
    ).rejects.toThrow("Auth required");
    expect(updateUserMock).not.toHaveBeenCalled();
  });

  it("does not mutate a global profile through an enterprise session", async () => {
    requireAuthContextMock.mockResolvedValueOnce({
      user: { id: "user_1", is_superuser: false },
      session: { auth_source: "enterprise_oidc", org_id: "org_1" },
      currentOrg: { id: "org_1" },
      currentWorkspace: { id: "workspace_1" },
    });

    const response = await profileRoute.action({
      request: postForm({
        intent: "updateAvatar",
        avatarColor: "#7C3AED",
        avatarContent: "AB",
      }),
      context: {},
      params: {},
    } as never);

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(403);
    expect(updateUserMock).not.toHaveBeenCalled();
  });

  it("updates only the workspace avatar without requiring name or description", async () => {
    const result = await workspaceRoute.action({
      request: postForm({
        intent: "updateAvatar",
        avatarColor: "#10b981",
        avatarContent: "🧠",
      }),
      context: {},
      params: {},
    } as never);

    expect(result).toEqual({
      success: true,
      avatar: { color: "#10B981", content: "🧠" },
    });
    expect(updateWorkspaceMock).toHaveBeenCalledWith(
      authEnv,
      "workspace_1",
      { avatar: { color: "#10B981", content: "🧠" } },
      "user_1",
    );
  });

  it("rejects invalid workspace avatar values", async () => {
    const result = await workspaceRoute.action({
      request: postForm({
        intent: "updateAvatar",
        avatarColor: "#10B981",
        avatarContent: "ABC",
      }),
      context: {},
      params: {},
    } as never);

    expect(result).toEqual({ error: "Invalid avatar" });
    expect(updateWorkspaceMock).not.toHaveBeenCalled();
  });

  it("preserves workspace ownership enforcement in the update path", async () => {
    updateWorkspaceMock.mockRejectedValueOnce(new Error("Workspace access denied"));

    await expect(
      workspaceRoute.action({
        request: postForm({
          intent: "updateAvatar",
          avatarColor: "#10B981",
          avatarContent: "🧠",
        }),
        context: {},
        params: {},
      } as never),
    ).rejects.toThrow("Workspace access denied");
    expect(updateWorkspaceMock).toHaveBeenCalledWith(
      authEnv,
      "workspace_1",
      { avatar: { color: "#10B981", content: "🧠" } },
      "user_1",
    );
  });

  it("blocks workspace metadata and avatar updates for read-only or missing workspace access", async () => {
    for (const currentWorkspace of [
      { id: "workspace_1", access_level: "read" },
      { id: "workspace_1", access_level: "none" },
      null,
    ]) {
      requireAuthContextMock.mockResolvedValueOnce({
        user: { id: "user_1", is_superuser: false },
        session: { auth_source: null, org_id: "org_1" },
        currentOrg: { id: "org_1" },
        currentWorkspace,
      });

      const avatarRes = await workspaceRoute.action({
        request: postForm({
          intent: "updateAvatar",
          avatarColor: "#10B981",
          avatarContent: "🧠",
        }),
        context: {},
        params: {},
      } as never);

      if (currentWorkspace) expect((avatarRes as Response).status).toBe(403);
      else expect(avatarRes).toMatchObject({ init: { status: 409 }, data: { code: "stale_scope" } });

      requireAuthContextMock.mockResolvedValueOnce({
        user: { id: "user_1", is_superuser: false },
        session: { auth_source: null, org_id: "org_1" },
        currentOrg: { id: "org_1" },
        currentWorkspace,
      });

      const metadataRes = await workspaceRoute.action({
        request: postForm({
          intent: "updateWorkspace",
          name: "Renamed Workspace",
          description: "Unauthorized edit",
        }),
        context: {},
        params: {},
      } as never);

      if (currentWorkspace) expect((metadataRes as Response).status).toBe(403);
      else expect(metadataRes).toMatchObject({ init: { status: 409 }, data: { code: "stale_scope" } });
    }

    expect(updateWorkspaceMock).not.toHaveBeenCalled();
  });
});
