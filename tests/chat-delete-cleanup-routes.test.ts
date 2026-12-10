import { beforeEach, describe, expect, it, vi } from "vitest";

const requireAuthContextMock = vi.fn();
const requireOrgAdminMock = vi.fn();
const updateThreadMock = vi.fn();
const deleteThreadMock = vi.fn();
const removeDeletedThreadFromOrgGroupsMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  getAuthEnv: vi.fn(),
  requireAuthContext: requireAuthContextMock,
  requireOrgAdmin: requireOrgAdminMock,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: vi.fn(),
}));

vi.mock("@/lib/chat-do.server", () => ({
  updateThread: updateThreadMock,
  deleteThread: deleteThreadMock,
}));

vi.mock("@/lib/chat-groups.server", () => ({
  removeDeletedThreadFromOrgGroups: removeDeletedThreadFromOrgGroupsMock,
}));

vi.mock("@/components/pages/history/history-client", () => ({
  default: () => null,
}));

vi.mock("@/components/history/history-loading", () => ({
  HistoryLoadingSkeleton: () => null,
}));

vi.mock("@/components/no-workspaces-error", () => ({
  NoWorkspacesError: () => null,
}));

vi.mock("@/lib/history.server", () => ({
  buildHistoryQueryKey: vi.fn(),
  fetchHistoryThreadCreators: vi.fn(),
  fetchHistoryThreadsPage: vi.fn(),
  getHistoryCreatedBy: vi.fn(),
  getHistoryScope: vi.fn(),
  hydrateHistoryThreadCreators: vi.fn(),
  hydrateHistoryThreads: vi.fn(),
}));

const historyRoute = await import("@/routes/_app.history");
const settingsChatsRoute = await import("@/routes/_app.settings.workspace.chats");

function makeDeleteArgs() {
  const formData = new FormData();
  formData.set("scopeOrgId", "org_1");
  formData.set("scopeWorkspaceId", "ws_1");
  formData.set("intent", "deleteThread");
  formData.set("threadId", "thread_1");
  formData.set("workspaceId", "ws_1");
  return {
    request: new Request("https://camelai.test/chat-history", {
      method: "POST",
      body: formData,
    }),
    context: {},
    params: {},
  } as never;
}

describe("chat delete cleanup routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireAuthContextMock.mockResolvedValue({
      currentWorkspace: { id: "ws_1" },
      currentOrg: { id: "org_1" },
      workspaces: [
        { id: "ws_1", access_level: "full" },
        { id: "ws_viewer", access_level: "viewer" },
      ],
    });
    requireOrgAdminMock.mockResolvedValue(undefined);
    updateThreadMock.mockResolvedValue(undefined);
    deleteThreadMock.mockResolvedValue(true);
    removeDeletedThreadFromOrgGroupsMock.mockResolvedValue(undefined);
  });

  it("does not remove org group memberships when history delete is a no-op", async () => {
    deleteThreadMock.mockResolvedValue(false);

    await expect(historyRoute.action(makeDeleteArgs())).resolves.toEqual({
      error: "Thread not found",
    });
    expect(removeDeletedThreadFromOrgGroupsMock).not.toHaveBeenCalled();
  });

  it("cleans org group memberships after a confirmed history delete", async () => {
    await expect(historyRoute.action(makeDeleteArgs())).resolves.toEqual({
      success: true,
    });
    expect(removeDeletedThreadFromOrgGroupsMock).toHaveBeenCalledWith(
      {},
      "org_1",
      "thread_1",
    );
  });

  it("refuses a thread outside the submitted workspace without removing group memberships", async () => {
    deleteThreadMock.mockResolvedValue(false);

    const response = await settingsChatsRoute.action(makeDeleteArgs()) as Response;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden" });
    expect(removeDeletedThreadFromOrgGroupsMock).not.toHaveBeenCalled();
  });

  it("blocks cross-workspace or non-full-access renameThread and deleteThread in history route", async () => {
    for (const workspaceId of ["ws_other", "ws_viewer"]) {
      const renameForm = new FormData();
      renameForm.set("intent", "renameThread");
      renameForm.set("threadId", "thread_1");
      renameForm.set("workspaceId", workspaceId);
      renameForm.set("title", "Hijacked");
      const renameRes = (await historyRoute.action({
        request: new Request("https://camelai.test/chat-history", {
          method: "POST",
          body: renameForm,
        }),
        context: {},
        params: {},
      } as never)) as Response;
      expect(renameRes).toBeInstanceOf(Response);
      expect(renameRes.status).toBe(403);

      const deleteForm = new FormData();
      deleteForm.set("intent", "deleteThread");
      deleteForm.set("threadId", "thread_1");
      deleteForm.set("workspaceId", workspaceId);
      const deleteRes = (await historyRoute.action({
        request: new Request("https://camelai.test/chat-history", {
          method: "POST",
          body: deleteForm,
        }),
        context: {},
        params: {},
      } as never)) as Response;
      expect(deleteRes).toBeInstanceOf(Response);
      expect(deleteRes.status).toBe(403);
    }
    expect(updateThreadMock).not.toHaveBeenCalled();
    expect(deleteThreadMock).not.toHaveBeenCalled();
  });
});
