import { getAppIndexDatabase } from "../src/app-index-db";
import { action as createWorkspaceAction } from "../../../src/routes/_app.settings.organization.workspaces";
import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { resolveTabWorkspace } from "../../../src/lib/tab-workspace.server";
import { getAuthContext, getSession } from "../../../src/lib/auth.server";
import { tabWorkspaceHeaders } from "../../../src/lib/tab-workspace";
import { createSignedSession, ENTERPRISE_OIDC_AUTH_SOURCE } from "../src/signed-session";
import { requireSession } from "../src/helpers/auth";
import { action as switchOrg } from "../../../src/routes/api/auth.switch-org";
import { action as switchWorkspace } from "../../../src/routes/api/auth.switch-workspace";
// Imported up front: loading the route module inside the test can exceed its timeout under a full parallel run.
import { action as renameWorkspaceAction } from "../../../src/routes/_app.settings.workspace.general";
import { handleSlackOAuthStart } from "../src/routes/integrations";
import type { Env } from "../src/types";
import { createOrg, createUser, createInvitation, acceptInvitation, createWorkspace, getWorkspace, type TestEnv } from "./test-helpers";

const session = { user_id: "user", org_id: "org", workspace_id: "default", created_at: 1, last_accessed: 1 };
const url = "https://camelai.dev/settings/workspace/general";

function orgEnv(orgId: string, options: { archived?: boolean; access?: string; member?: boolean; banned?: boolean } = {}) {
  const org = {
    getInfo: async () => ({ archived: false }),
    isMember: vi.fn(async () => options.member ?? true),
    getWorkspaceAccessContext: vi.fn(async (id: string) => ({
      workspace: { id, org_id: orgId, archived: options.archived ?? false }, access: options.access ?? "full",
    })),
  };
  return {
    ORG: { idFromName: vi.fn((id: string) => id), get: vi.fn(() => org) },
    APP_KV: { get: vi.fn(async () => options.banned ? JSON.stringify({ scope: "org", status: "active", target_id: orgId }) : null) },
  };
}

describe("tab workspace resolution", () => {
  it("skips selection RPCs without a pin", async () => {
    const bindings = orgEnv("org");
    expect(await resolveTabWorkspace(new Request(url), bindings as never, session)).toBe(session);
    expect(bindings.ORG.get).not.toHaveBeenCalled();
    expect(bindings.APP_KV.get).not.toHaveBeenCalled();
  });

  it.each(["org", "another-org"])("validates and switches into %s", async (orgId) => {
    const bindings = orgEnv(orgId);
    const request = new Request(url, { method: "POST", headers: tabWorkspaceHeaders(orgId, "pinned") });
    expect(await resolveTabWorkspace(request, bindings as never, session)).toEqual({ ...session, org_id: orgId, workspace_id: "pinned" });
    expect(session.workspace_id).toBe("default");
  });

  it.each([{ archived: true }, { access: "none" }, { member: false }])("handles revoked access %o without retargeting writes", async (options) => {
    const bindings = orgEnv("other", options);
    const headers = tabWorkspaceHeaders("other", "pinned");
    for (const method of ["GET", "HEAD"]) {
      expect(await resolveTabWorkspace(new Request(url, { method, headers }), bindings as never, session)).toBe(session);
    }
    const res = await resolveTabWorkspace(new Request(url, { method: "POST", headers }), bindings as never, session).catch(e => e);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: "tab_workspace_unavailable", error: "This tab's workspace is no longer available to you. Reload the page to continue." });
  });

  it.each([ENTERPRISE_OIDC_AUTH_SOURCE, "cloudflare_access"] as const)("rejects a cross-org pin outside the %s identity", async (source) => {
    const request = new Request(url, { method: "POST", headers: tabWorkspaceHeaders("other", "pinned") });
    await expect(resolveTabWorkspace(request, orgEnv("other") as never, { ...session, auth_source: source }))
      .rejects.toMatchObject({ status: 409 });
  });

  it("redirects a member of a banned pinned org without changing the shared cookie", async () => {
    const request = new Request(url, { headers: tabWorkspaceHeaders("blocked", "pinned") });
    const res = await resolveTabWorkspace(request, orgEnv("blocked", { banned: true }) as never, session).catch(e => e);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/banned");
    expect(res.headers.has("Set-Cookie")).toBe(false);
  });
});

async function setup() {
  const bindings = env as unknown as Env;
  const testEnv = env as unknown as TestEnv;
  const email = `pin-${crypto.randomUUID()}@example.com`;
  const { userId } = await createUser(testEnv, email, "password", "Member");
  const first = await createOrg(testEnv, "First", userId);
  const second = await createOrg(testEnv, "Second", userId);
  const token = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
    user_id: userId, org_id: first.org.id, workspace_id: first.defaultWorkspaceId, created_at: Date.now(), user_email: email,
  });
  return { bindings, testEnv, email, userId, first, second, headers: { "X-Chiridion-Session-Id": token }, context: { cloudflare: { env: bindings } } };
}

it("resolves the pin in both auth stacks while a fresh tab retains the signed default", async () => {
  const { bindings, headers, context, first, second } = await setup();
  const request = new Request(url, { headers: { ...headers, ...tabWorkspaceHeaders(second.org.id, second.defaultWorkspaceId) } });
  const auth = await getAuthContext(request, context as never);
  expect(auth?.currentOrg.id).toBe(second.org.id);
  expect(auth?.currentWorkspace?.id).toBe(second.defaultWorkspaceId);
  expect(auth?.resignedSessionCookie).toBeUndefined();
  await expect(requireSession(request, bindings)).resolves.toMatchObject({ session: { workspace_id: second.defaultWorkspaceId } });
  await expect(getSession(new Request(url, { headers }), context as never)).resolves.toMatchObject({ session: { workspace_id: first.defaultWorkspaceId } });
});

it("renames the workspace rendered in tab A after tab B changes the shared cookie", async () => {
  const { testEnv, bindings, context, first, userId } = await setup();
  const tabB = await createWorkspace(testEnv, first.org.id, "Tab B", userId);
  const token = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
    user_id: userId, org_id: first.org.id, workspace_id: tabB.id, created_at: Date.now(),
  });
  const request = new Request(url, {
    method: "POST",
    headers: { Cookie: `__Host-chiridion_session_v3=${token}`, ...tabWorkspaceHeaders(first.org.id, first.defaultWorkspaceId) },
    body: new URLSearchParams({ scopeOrgId: first.org.id, scopeWorkspaceId: first.defaultWorkspaceId, intent: "updateWorkspace", name: "Tab A renamed" }),
  });
  expect(await renameWorkspaceAction({ request, context } as never)).toMatchObject({ success: true });
  expect((await getWorkspace(testEnv, tabB.id))?.name).toBe("Tab B");
  expect((await getWorkspace(testEnv, first.defaultWorkspaceId))?.name).toBe("Tab A renamed");
});

it("pins local auth bypass sessions in both auth stacks", async () => {
  const bindings = { ...env as unknown as Env, LOCAL_AUTH_BYPASS: "1" };
  const context = { cloudflare: { env: bindings } };
  const request = new Request("http://localhost/chat");
  const initial = (await getSession(request, context as never))!.session;
  const target = await createWorkspace(bindings as unknown as TestEnv, initial.org_id, "Second local workspace", initial.user_id);
  const pinned = new Request(request, { headers: tabWorkspaceHeaders(initial.org_id, target.id) });
  expect((await getSession(pinned, context as never))?.session.workspace_id).toBe(target.id);
  await expect(requireSession(pinned, bindings)).resolves.toMatchObject({ session: { workspace_id: target.id } });
});

it("sends the cookie and directive together on both explicit switch endpoints", async () => {
  const { headers, context, second } = await setup();
  for (const [action, payload] of [[switchOrg, { orgId: second.org.id }], [switchWorkspace, { workspaceId: second.defaultWorkspaceId }]] as const) {
    const request = new Request(url, { method: "POST", body: JSON.stringify(payload), headers });
    const result = await action({ request, context } as never);
    expect(result.status).toBe(200);
    expect(result.headers.get("Set-Cookie")).toBeTruthy();
    expect(result.headers.get("X-Camel-Org")).toBe(second.org.id);
    expect(result.headers.get("X-Camel-Workspace")).toBe(second.defaultWorkspaceId);
    expect(await result.json()).toMatchObject({ orgId: second.org.id, workspaceId: second.defaultWorkspaceId });
  }
});

it("starts OAuth in the explicitly requested workspace and rejects a workspace the user cannot manage", async () => {
  const { bindings, testEnv, headers, email, userId, second } = await setup();
  const start = (id: string) => {
    const url = new URL(`https://camelai.dev/api/integrations/slack/oauth?workspaceId=${id}`);
    return handleSlackOAuthStart({ req: new Request(url, { headers }), url, env: { ...bindings, SLACK_CLIENT_ID: "test" } } as never);
  };
  const allowed = await start(second.defaultWorkspaceId);
  const state = new URL(allowed.headers.get("Location")!).searchParams.get("state");
  expect(state).toBeTruthy();
  const stored = await bindings.SESSIONS.get(`integration_oauth_state:${state}`, "json");
  expect(stored).toMatchObject({ user_id: userId, workspace_id: second.defaultWorkspaceId });

  const { userId: owner } = await createUser(testEnv, `owner-${crypto.randomUUID()}@example.com`, "password", "Owner");
  const third = await createOrg(testEnv, "Third", owner);
  expect((await start(third.defaultWorkspaceId)).status).toBe(409);
  const invitation = await createInvitation(testEnv, third.org.id, email, "member", owner);
  await acceptInvitation(testEnv, third.org.id, invitation.id, userId);
  const refused = await start(third.defaultWorkspaceId);
  expect(refused.headers.get("Location")).toContain("error=admin_required");
});

it("rejects an archived org on both switch endpoints and falls back only on safe pin requests", async () => {
  const { bindings, headers, context, first, second, userId } = await setup();
  const org = bindings.ORG.get(bindings.ORG.idFromName(second.org.id));
  await org.archiveOrg(userId);
  expect(await org.isMember(userId)).toBe(true);
  for (const workspaceId of [second.defaultWorkspaceId, null]) {
    const pinned = { ...headers, ...tabWorkspaceHeaders(second.org.id, workspaceId) };
    const read = await getSession(new Request(url, { headers: pinned }), context as never);
    expect(read?.session.org_id).toBe(first.org.id);
    await expect(getSession(new Request(url, { method: "POST", headers: pinned }), context as never))
      .rejects.toMatchObject({ status: 409 });
  }
  const archivedCookie = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
    user_id: userId, org_id: second.org.id, workspace_id: second.defaultWorkspaceId, created_at: Date.now(),
  });
  const sameOrgHeaders = { "X-Chiridion-Session-Id": archivedCookie, ...tabWorkspaceHeaders(second.org.id, second.defaultWorkspaceId) };
  await expect(getSession(new Request(url, { method: "POST", headers: sameOrgHeaders }), context as never))
    .rejects.toMatchObject({ status: 409 });
  await expect(getSession(new Request(url, { headers: sameOrgHeaders }), context as never))
    .rejects.toMatchObject({ status: 403 });
  for (const [action, payload] of [[switchOrg, { orgId: second.org.id }], [switchWorkspace, { workspaceId: second.defaultWorkspaceId }]] as const) {
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify(payload) });
    const result = await action({ request, context } as never);
    expect(result.status).toBe(403);
    expect(result.headers.has("Set-Cookie")).toBe(false);
  }
});

it("keeps an org-only selection even when the read bootstrap finds a workspace", async () => {
  const { headers, context, second } = await setup();
  const request = new Request(url, { headers: { ...headers, ...tabWorkspaceHeaders(second.org.id, null) } });
  expect((await getSession(request, context as never))?.session).toMatchObject({ org_id: second.org.id, workspace_id: null });
  const auth = await getAuthContext(request, context as never);
  expect(auth?.currentWorkspace?.id).toBe(second.defaultWorkspaceId);
  expect(auth?.resignedSessionCookie).toBeUndefined();
});

it("creates the first workspace in the org-only pin while another org is the cookie default", async () => {
  const { bindings, headers, context, first, second } = await setup();
  const target = bindings.ORG.get(bindings.ORG.idFromName(second.org.id));
  const cookieOrg = bindings.ORG.get(bindings.ORG.idFromName(first.org.id));
  await target.archiveWorkspace(second.defaultWorkspaceId);
  const before = await cookieOrg.getWorkspaces();
  const request = new Request(url, {
    method: "POST", headers: { ...headers, ...tabWorkspaceHeaders(second.org.id, null) },
    body: new URLSearchParams({ scopeOrgId: second.org.id, intent: "createWorkspace", name: "New workspace" }),
  });
  const result = await createWorkspaceAction({ context, request } as never);
  expect(result).toMatchObject({ success: true });
  expect(await target.getWorkspaces()).toContainEqual(expect.objectContaining({ name: "New workspace" }));
  expect(await cookieOrg.getWorkspaces()).toEqual(before);
});

it("refuses a stale rename and a stale create-workspace before either writes", async () => {
  const { testEnv, headers, context, first, second, bindings } = await setup();
  const org = bindings.ORG.get(bindings.ORG.idFromName(first.org.id));
  const prior = await org.getWorkspaces();
  const request = (body: Record<string, string>) => new Request(url, { method: "POST", headers, body: new URLSearchParams(body) });
  expect(await renameWorkspaceAction({ context, request: request({
    scopeOrgId: first.org.id, scopeWorkspaceId: second.defaultWorkspaceId, intent: "updateWorkspace", name: "Stale draft",
  }) } as never)).toMatchObject({ init: { status: 409 }, data: { code: "stale_scope" } });
  expect(await createWorkspaceAction({ context, request: request({
    scopeOrgId: second.org.id, intent: "createWorkspace", name: "Stale draft",
  }) } as never)).toMatchObject({ init: { status: 409 }, data: { code: "stale_scope" } });
  expect(await org.getWorkspaces()).toEqual(prior);
  expect((await getWorkspace(testEnv, first.defaultWorkspaceId))?.name).not.toBe("Stale draft");
});

it("uses the thread's workspace for document and data requests without changing the saved default", async () => {
  const { bindings, testEnv, headers, context, first, second, userId } = await setup();
  const user = bindings.USER.get(bindings.USER.idFromName(userId));
  const local = await createWorkspace(testEnv, first.org.id, "Thread workspace", userId);
  const homeOrg = bindings.ORG.get(bindings.ORG.idFromName(first.org.id));
  const localThread = await homeOrg.createThread(local.id, "Local thread", userId);
  const otherOrg = bindings.ORG.get(bindings.ORG.idFromName(second.org.id));
  const otherThread = await otherOrg.createThread(second.defaultWorkspaceId, "Other thread", userId);
  const group = await user.createChatGroup(second.org.id, second.defaultWorkspaceId);
  const before = await user.getOrgs();
  for (const [path, target] of [
    [localThread.id, local.id],
    [localThread.id + ".data", local.id],
    [localThread.id + "?group=" + group.id, local.id],
    [otherThread.id + ".data?group=" + group.id, second.defaultWorkspaceId],
  ]) {
    const request = new Request("https://camelai.dev/chat/" + path, { headers });
    const auth = await getAuthContext(request, context as never);
    expect(auth?.currentWorkspace?.id).toBe(target);
    expect(auth?.resignedSessionCookie).toBeUndefined();
  }
  expect(await user.getOrgs()).toEqual(before);
});

it("honors a workspace link only on a headerless page GET", async () => {
  const { headers, context, first, second } = await setup();
  await getAppIndexDatabase(context.cloudflare.env)!.ensureSchema();
  const link = "https://camelai.dev/connections?workspaceId=" + second.defaultWorkspaceId;
  for (const [request, expected] of [
    [new Request(link, { headers }), second.defaultWorkspaceId],
    [new Request(link, { headers: { ...headers, ...tabWorkspaceHeaders(first.org.id, first.defaultWorkspaceId) } }), first.defaultWorkspaceId],
    [new Request(link, { method: "POST", headers }), first.defaultWorkspaceId],
    [new Request(link + "-missing", { headers }), first.defaultWorkspaceId],
    [new Request(link.replace("/connections", "/api/connections"), { headers }), first.defaultWorkspaceId],
  ] as const) {
    const result = await getSession(request, context as never);
    expect(result?.session.workspace_id).toBe(expected);
  }
});
