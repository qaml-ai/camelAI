import { describe, expect, it, vi } from "vitest";

const getThreadUiState = vi.fn();
const setThreadUiState = vi.fn();
vi.mock("@/lib/runtime-threads.server", () => ({
  requestWorkspaceId: () => null,
  requireRuntimeThread: vi.fn(async () => ({
    env: { ORG: { idFromName: (name: string) => name, get: () => ({ getThreadUiState, setThreadUiState }) } },
    context: { orgId: "org1", workspaceId: "ws1", threadId: "t1" },
  })),
}));

const { action, loader } = await import("@/routes/api/threads.$id.preview");

describe("PUT /api/threads/:id/preview", () => {
  const put = (body: string) => action({
    request: new Request("https://camelai.test/api/threads/t1/preview", { method: "PUT", body }),
    context: {}, params: { id: "t1" },
  } as never);
  it.each(["{", "null", "[]", "42", "{}", '{"tabs":{}}', '{"tabs":[null]}'])("rejects %s before replacing the saved preview", async body => {
    const response = await put(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid preview state" });
    expect(setThreadUiState).not.toHaveBeenCalled();
  });
  it("accepts an explicit empty tab list", async () => {
    expect((await put('{"tabs":[]}')).status).toBe(200);
    expect(setThreadUiState).toHaveBeenCalledWith("t1", expect.objectContaining({ tabs: [] }));
  });
  it("keeps valid tabs when the list also contains a malformed entry", async () => {
    const tab = { kind: "app", scriptName: "shop", isPublic: false };
    expect((await put(JSON.stringify({ tabs: [null, tab] }))).status).toBe(200);
    expect(setThreadUiState).toHaveBeenCalledWith("t1", { tabs: [tab], activeTabId: "app:shop" });
  });
});

describe("GET /api/threads/:id/preview", () => {
  it("answers the thread's saved preview, normalized as stored", async () => {
    getThreadUiState.mockResolvedValue({
      preview: {
        tabs: [
          { kind: "file", source: "project", workspaceId: "ws1", project: "sales", path: "analysis.ipynb" },
          { kind: "app", scriptName: "shop", isPublic: false },
          { kind: "file", source: "workspace", workspaceId: "other", path: "/x" },
        ],
        activeTabId: "app:shop",
      },
      previewVersion: 4,
    });
    const response = await loader({ request: new Request("https://camelai.test/api/threads/t1/preview"), context: {}, params: { id: "t1" } } as never) as Response;
    expect(await response.json()).toEqual({
      preview: {
        tabs: [
          expect.objectContaining({ kind: "file", source: "project", project: "sales", path: "analysis.ipynb" }),
          { kind: "app", scriptName: "shop", isPublic: false },
        ],
        activeTabId: "app:shop",
      },
      previewVersion: 4,
      agentAdditions: {},
    });
  });

  it("answers no tabs for a thread that saved none", async () => {
    getThreadUiState.mockResolvedValue(null);
    const response = await loader({ request: new Request("https://camelai.test/api/threads/t1/preview"), context: {}, params: { id: "t1" } } as never) as Response;
    expect(await response.json()).toEqual({ preview: { tabs: [], activeTabId: null }, previewVersion: 0, agentAdditions: {} });
  });
});
