import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { action, loader } from "../../../src/routes/api/threads.$id.preview";
import { createSignedSession } from "../src/signed-session";
import { MAX_PREVIEW_TABS } from "../src/chat-thread/preview-state";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

async function setup() {
  const bindings = env as unknown as TestEnv & { TOKEN_SIGNING_SECRET: string };
  const { userId } = await createUser(bindings, `${crypto.randomUUID()}@example.test`, "password", "Preview user");
  const { org, defaultWorkspaceId: workspaceId } = await createOrg(bindings, "Preview org", userId);
  const stub = bindings.ORG.get(bindings.ORG.idFromName(org.id));
  const { id } = await stub.createThread(workspaceId, "Preview thread", userId);
  await stub.pinThreadRuntime(id);
  const token = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
    user_id: userId, org_id: org.id, workspace_id: null, created_at: Date.now(),
  });
  async function request(method: string, body?: object) {
    const url = new URL(`https://camelai.dev/api/threads/${id}/preview`);
    if (method === "GET") url.searchParams.set("workspaceId", workspaceId);
    const args = {
      params: { id }, context: { cloudflare: { env: bindings } },
      request: new Request(url, {
        method, headers: { "Content-Type": "application/json", "X-Chiridion-Session-Id": token },
        body: body && JSON.stringify({ workspaceId, ...body }),
      }),
    };
    return method === "GET" ? loader(args as never) : action(args as never);
  }
  return { stub, id, workspaceId, request };
}
const app = (scriptName: string) => ({ kind: "app", scriptName, isPublic: false } as const);

describe("thread preview operations", () => {
  it("PATCH applies open, background open, select, close, and clear to the saved list", async () => {
    const { request } = await setup();
    const patch = async (body: object) => (await request("PATCH", body)).json();
    const a = app("a"), b = app("b");
    expect(await patch({ op: "open", target: a, activate: true })).toEqual({
      changed: true, previewVersion: 1, preview: { tabs: [a], activeTabId: "app:a" },
    });
    expect(await patch({ op: "open", target: b, activate: false })).toEqual({
      changed: true, previewVersion: 2, preview: { tabs: [a, b], activeTabId: "app:a" },
    });
    const selected = { previewVersion: 3, preview: { tabs: [a, b], activeTabId: "app:b" } };
    expect(await patch({ op: "select", tabId: "app:b" })).toEqual({ ...selected, changed: true });
    for (const operation of [
      { op: "select", tabId: "app:b" }, { op: "open", target: b, activate: true },
      { op: "select", tabId: "missing" }, { op: "close", tabId: "missing" },
    ]) expect(await patch(operation)).toEqual({ ...selected, changed: false });
    expect(await patch({ op: "close", tabId: "app:b" })).toEqual({
      changed: true, previewVersion: 4, preview: { tabs: [a], activeTabId: "app:a" },
    });
    expect(await patch({ op: "clear" })).toEqual({ changed: true, previewVersion: 5, preview: { tabs: [], activeTabId: null } });
    expect((await request("PATCH", { op: "bogus" })).status).toBe(400);
    expect((await request("PATCH", { op: "open", target: a })).status).toBe(400);
  });

  it("preserves both opens across concurrent edits and a stale tab's select", async () => {
    const { stub, id } = await setup();
    const deploy = app("agent"), old = app("old"), a = app("first"), b = app("second");
    await stub.upsertThreadPreviewTarget(id, deploy);
    await stub.applyThreadPreviewOperation(id, { op: "open", target: old, activate: true });
    await Promise.all([
      stub.applyThreadPreviewOperation(id, { op: "open", target: a, activate: true }),
      stub.applyThreadPreviewOperation(id, { op: "close", tabId: "app:old" }),
      stub.applyThreadPreviewOperation(id, { op: "open", target: b, activate: true }),
    ]);
    const result = await stub.applyThreadPreviewOperation(id, { op: "select", tabId: "app:agent" });
    expect(result?.previewVersion).toBe(6);
    expect(result?.preview.activeTabId).toBe("app:agent");
    expect(result?.preview.tabs).toHaveLength(3);
    expect(result?.preview.tabs).toEqual(expect.arrayContaining([deploy, a, b]));
    expect((await stub.getThreadUiState(id))?.preview?.agentAdditions).toEqual({ "app:agent": 1 });
  });

  it("normalizes targets and enforces workspace, scratch thread, and tab limits in the DO", async () => {
    const { stub, id, workspaceId } = await setup();
    const open = (target: Parameters<typeof stub.upsertThreadPreviewTarget>[1]) =>
      stub.applyThreadPreviewOperation(id, { op: "open", target, activate: true });
    for (const target of [
      { kind: "file", workspaceId: "other", source: "workspace", path: "f" },
      { kind: "file", workspaceId, source: "scratch", path: "/workspace/f", threadId: "other" },
      { kind: "file", workspaceId, source: "project", path: "f" },
    ] as const) expect((await open(target))?.preview.tabs).toEqual([]);
    expect((await open(app("a!")))?.preview).toEqual({ tabs: [app("a_")], activeTabId: "app:a_" });
    const full = Array.from({ length: MAX_PREVIEW_TABS }, (_, i) => app(String(i)));
    await stub.setThreadUiState(id, { tabs: full, activeTabId: "app:0" });
    expect((await open(app("extra")))?.preview.tabs).toEqual(full);
  });

  it("versions an identical agent re-open so every redeploy is visible on the run-end read", async () => {
    const { stub, id, request } = await setup();
    await stub.upsertThreadPreviewTarget(id, app("shop"));
    await stub.upsertThreadPreviewTarget(id, app("shop"));
    expect(await (await request("GET")).json()).toEqual({
      previewVersion: 2, preview: { tabs: [app("shop")], activeTabId: "app:shop" }, agentAdditions: { "app:shop": 2 },
    });
  });

  it("keeps whole-state PUT and its response compatible with already-loaded pages", async () => {
    const { stub, id, request } = await setup();
    await stub.upsertThreadPreviewTarget(id, app("kept"));
    await stub.upsertThreadPreviewTarget(id, app("gone"));
    const response = await request("PUT", {
      tabs: [app("kept"), { kind: "file", source: "workspace", workspaceId: "other", path: "f" }],
      activeTabId: "invalid",
    });
    expect(await response.json()).toEqual({ previewVersion: 3 });
    expect(await (await request("GET")).json()).toEqual({
      preview: { tabs: [app("kept")], activeTabId: "app:kept" }, previewVersion: 3, agentAdditions: { "app:kept": 1 },
    });
  });
});
