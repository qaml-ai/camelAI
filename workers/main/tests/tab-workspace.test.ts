import { loader as loginLayout } from "../../../src/routes/_auth";
import { loader as inviteLayout } from "../../../src/routes/_invite";
import { getAppIndexDatabase } from "../src/app-index-db";
import { action as createWorkspaceAction } from "../../../src/routes/_app.settings.organization.workspaces";
import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { resolveTabWorkspace } from "../../../src/lib/tab-workspace.server";
import { getAuthContext, getSession, requireAuthContext, requireSessionWorkspaceAccess } from "../../../src/lib/auth.server";
import { TAB_USER_HEADER, tabWorkspaceHeaders } from "../../../src/lib/tab-workspace";
import { requireRuntimeThreadAccess } from "../../../src/lib/runtime-threads.server";
import { createSignedSession, parseSignedSession, ENTERPRISE_OIDC_AUTH_SOURCE } from "../src/signed-session";
import { requireSession } from "../src/helpers/auth";
import { action as writeEnvVars } from "../../../src/routes/api/workspaces.$id.apps.$scriptName.env-vars";
import { loader as readVisibility } from "../../../src/routes/api/workspaces.$id.apps.$scriptName.visibility";
import { action as writeProvider } from "../../../src/routes/api/orgs.$id.llm-provider";
import { action as switchOrg } from "../../../src/routes/api/auth.switch-org";
import { action as switchWorkspace } from "../../../src/routes/api/auth.switch-workspace";
import { action as login } from "../../../src/routes/api/auth.login";
import { action as signup } from "../../../src/routes/api/auth.signup";
import { action as logout } from "../../../src/routes/api/auth.logout";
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
    getSsoConfig: async () => null,
    getActiveOrgMember: vi.fn(async () => options.member === false ? null : { role: "member" }),
    getWorkspaceAccessContext: vi.fn(async (id: string) => ({
      orgAccess: options.member === false ? "nonmember" : "member",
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

it("checks the rendered account on writes in both auth stacks, including cookie-only reads", async () => {
  const { bindings, context, headers, userId } = await setup();
  const request = (method: string, user?: string) => new Request(url, {
    method, headers: user === undefined ? headers : { ...headers, [TAB_USER_HEADER]: user },
  });
  for (const options of [undefined, { cookieOnly: true }] as const) {
    const stale = request("POST", "previous-user");
    const routerError = await getSession(stale, context as never, options).catch(error => error);
    const workerAuth = await requireSession(stale, bindings, options);
    expect(workerAuth).toHaveProperty("error");
    if (!("error" in workerAuth)) throw new Error("Expected the worker to refuse the write");
    for (const response of [routerError, workerAuth.error]) {
      expect(response.status).toBe(409);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        code: "tab_user_changed",
        error: "You're signed in to a different account in another tab. Your change wasn't saved. Reload to continue.",
      });
    }
    for (const allowed of [
      request("POST", userId), request("POST"), request("POST", ""), request("GET", "previous-user"), request("HEAD", "previous-user"),
    ]) {
      await expect(getSession(allowed, context as never, options)).resolves.toMatchObject({ session: { user_id: userId } });
      await expect(requireSession(allowed, bindings, options)).resolves.toMatchObject({ session: { user_id: userId } });
    }
  }
  await expect(requireAuthContext(request("PATCH", "previous-user"), context as never)).rejects.toMatchObject({ status: 409 });
});

it("allows signup and password login with a stale rendered account", async () => {
  const { bindings, headers } = await setup();
  const context = { cloudflare: { env: { ...bindings, NEXTJS_ENV: "development" } } };
  const credentials = { email: `stale-pin-${crypto.randomUUID()}@example.com`, password: "test-password" };
  for (const [name, action] of [["signup", signup], ["login", login]] as const) {
    const request = new Request(`https://camelai.dev/api/auth/${name}`, {
      method: "POST", headers: { ...headers, [TAB_USER_HEADER]: "previous-user", "Content-Type": "application/json" },
      body: JSON.stringify(credentials),
    });
    const response = await action({ request, context } as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
    expect(response.headers.get("Set-Cookie")).toBeTruthy();
  }
});

it("preserves the signed session when logout comes from a different rendered account", async () => {
  const { bindings, context, headers, userId } = await setup();
  const request = new Request("https://camelai.dev/api/auth/logout", {
    method: "POST", headers: {
      Cookie: `__Host-chiridion_session_v3=${headers["X-Chiridion-Session-Id"]}`,
      [TAB_USER_HEADER]: "previous-user",
    },
  });
  const response = await logout({ request, context } as never);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "tab_user_changed" });
  expect(response.headers.has("Set-Cookie")).toBe(false);
  expect(await bindings.USER.getByName(userId).getSessionInvalidatedAt()).toBeNull();
});

it("authorizes a runtime request with a matching cookie pin in the thread RPC", async () => {
  const { bindings, headers, first, userId } = await setup();
  const org = bindings.ORG.getByName(first.org.id);
  const workspaceId = first.defaultWorkspaceId;
  const thread = await org.createThread(workspaceId, "Pinned thread", userId);
  const validate = vi.fn((...args: Parameters<typeof org.validateChatWebSocketAccess>) =>
    org.validateChatWebSocketAccess(...args));
  const context = { cloudflare: { env: { ...bindings, ORG: {
    idFromName: String, get: () => ({
      validateChatWebSocketAccess: validate,
    }),
  } } } };
  const request = () => new Request("https://camelai.dev/api/threads/" + thread.id + "/stop", {
    method: "POST", headers: { ...headers, ...tabWorkspaceHeaders(first.org.id, workspaceId), "Content-Type": "application/json" },
  });
  await expect(requireRuntimeThreadAccess(request(), context as never, thread.id)).resolves.toMatchObject({
    context: { orgId: first.org.id, workspaceId, threadId: thread.id },
  });
  expect(validate).toHaveBeenCalledExactlyOnceWith(userId, workspaceId, thread.id, expect.objectContaining({
    user_id: userId, org_id: first.org.id, workspace_id: workspaceId,
  }));

  await org.archiveOrg(userId);
  await expect(requireRuntimeThreadAccess(request(), { cloudflare: { env: bindings } } as never, thread.id))
    .rejects.toMatchObject({ status: 409 });
});

it("requires the matching OIDC session on the runtime thread's cookie-pin path", async () => {
  const { bindings, context, headers, email, first, userId } = await setup();
  const { id: orgId } = first.org;
  const org = bindings.ORG.getByName(orgId);
  const workspaceId = first.defaultWorkspaceId;
  const thread = await org.createThread(workspaceId, "Pinned thread", userId);
  await org.updateBillingState({ billing_status: "enterprise" });
  const timestamp = Date.now();
  const config = await org.setSsoConfig({
    enabled: true,
    connection_id: crypto.randomUUID(),
    protocol: "oidc",
    issuer: "https://idp.example.com",
    client_id: "synthetic-client",
    client_secret_encrypted: "synthetic-ciphertext",
    client_auth_method: "client_secret_post",
    email_claim: "email",
    email_domains: ["example.com"],
    config_version: 1,
    session_ttl_seconds: 28_800,
    connection_tested_at: timestamp,
    updated_at: timestamp,
    updated_by: userId,
  }, userId);
  await org.setSsoRequirement(true, userId, config.connection_id, config.config_version);
  const request = (token: string) => new Request(`https://camelai.dev/api/threads/${thread.id}/stop`, {
    method: "POST",
    headers: { "X-Chiridion-Session-Id": token, ...tabWorkspaceHeaders(orgId, workspaceId), "Content-Type": "application/json" },
  });

  await expect(requireRuntimeThreadAccess(request(headers["X-Chiridion-Session-Id"]), context as never, thread.id))
    .rejects.toMatchObject({ status: 403 });
  const expiresAt = timestamp + 60_000;
  const ssoToken = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
    user_id: userId, org_id: orgId, workspace_id: workspaceId, created_at: timestamp,
    user_email: email, auth_source: ENTERPRISE_OIDC_AUTH_SOURCE, expires_at: expiresAt,
    sso_connection_id: config.connection_id, sso_config_version: config.config_version,
  });
  await expect(requireRuntimeThreadAccess(request(ssoToken), context as never, thread.id))
    .resolves.toMatchObject({ context: { orgId, workspaceId, threadId: thread.id }, ssoSessionExpiresAt: expiresAt });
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
    body: new URLSearchParams({ scopeUserId: userId, scopeOrgId: first.org.id, scopeWorkspaceId: first.defaultWorkspaceId, intent: "updateWorkspace", name: "Tab A renamed" }),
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
  const stale = new Request(request, { method: "POST", headers: { [TAB_USER_HEADER]: "previous-user" } });
  await expect(getSession(stale, context as never)).rejects.toMatchObject({ status: 409 });
  await expect(requireSession(stale, bindings)).resolves.toMatchObject({ error: { status: 409 } });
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
    .rejects.toMatchObject({ status: 302 });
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
  const { testEnv, headers, context, first, second, bindings, userId } = await setup();
  const org = bindings.ORG.get(bindings.ORG.idFromName(first.org.id));
  const prior = await org.getWorkspaces();
  const request = (body: Record<string, string>) => new Request(url, { method: "POST", headers, body: new URLSearchParams(body) });
  expect(await renameWorkspaceAction({ context, request: request({
    scopeUserId: userId, scopeOrgId: first.org.id, scopeWorkspaceId: second.defaultWorkspaceId, intent: "updateWorkspace", name: "Stale draft",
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

it("honors a workspace link only on headerless page requests", async () => {
  const { headers, context, first, second } = await setup();
  await getAppIndexDatabase(context.cloudflare.env)!.ensureSchema();
  const link = "https://camelai.dev/connections?workspaceId=" + second.defaultWorkspaceId;
  for (const [request, expected] of [
    [new Request(link, { headers }), second.defaultWorkspaceId],
    [new Request(link, { headers: { ...headers, ...tabWorkspaceHeaders(first.org.id, first.defaultWorkspaceId) } }), first.defaultWorkspaceId],
    [new Request(link, { method: "POST", headers }), second.defaultWorkspaceId],
    [new Request(link + "-missing", { headers }), first.defaultWorkspaceId],
    [new Request(link.replace("/connections", "/api/connections"), { headers }), first.defaultWorkspaceId],
  ] as const) {
    const result = await getSession(request, context as never);
    expect(result?.session.workspace_id).toBe(expected);
  }
});

it.each(["workspace", "org"] as const)("switches %s after access to the cookie and pin was revoked", async (kind) => {
  const { bindings, context, testEnv, first, second, userId, headers } = await setup();
  const current = bindings.ORG.get(bindings.ORG.idFromName(first.org.id));
  let workspaceId = second.defaultWorkspaceId;
  let orgId = second.org.id;
  if (kind === "workspace") {
    orgId = first.org.id;
    workspaceId = (await createWorkspace(testEnv, orgId, "Remaining workspace", userId)).id;
    await current.setWorkspaceAccess(first.defaultWorkspaceId, userId, "none", userId);
  } else {
    const successor = await createUser(testEnv, `next-${crypto.randomUUID()}@example.com`, "password", "Next owner");
    await current.addMember(successor.userId, "admin", userId);
    await current.transferOwnership(userId, successor.userId);
    await current.removeMember(userId, successor.userId);
  }
  const request = new Request("https://camelai.dev/api/auth/switch-" + kind, {
    method: "POST",
    headers: { ...headers, ...tabWorkspaceHeaders(first.org.id, first.defaultWorkspaceId), "Content-Type": "application/json" },
    body: JSON.stringify(kind === "workspace" ? { workspaceId } : { orgId }),
  });
  const res = await (kind === "workspace" ? switchWorkspace : switchOrg)({ request, context } as never);
  expect(res.status).toBe(200);
  const cookie = res.headers.get("Set-Cookie")!.split(";")[0];
  expect((await getSession(new Request(url, { headers: { Cookie: cookie } }), context as never))?.session)
    .toMatchObject({ org_id: orgId, workspace_id: workspaceId });
});

it("authorizes app and provider APIs against the path even after the cookie and outgoing pin were archived", async () => {
  const { bindings, headers, first, second, userId, context } = await setup();
  await bindings.ORG.getByName(first.org.id).archiveOrg(userId);
  const org = bindings.ORG.getByName(second.org.id);
  const ws = second.defaultWorkspaceId;
  const app = await org.registerWorkerScript("settings-app", ws, userId);
  const visibility = () => readVisibility({
    request: new Request(`https://camelai.dev/api/workspaces/${ws}/apps/settings-app/visibility`, {
      headers: { ...headers, ...tabWorkspaceHeaders(first.org.id, first.defaultWorkspaceId) },
    }),
    params: { id: ws, scriptName: "settings-app" }, context,
  } as never);
  const visible = await visibility();
  expect(visible.status).toBe(200);
  expect(await visible.json()).toEqual({ script_name: "settings-app", is_public: app.is_public, can_change: true });
  const path = "/api/workspaces/" + ws + "/apps/settings-app/env-vars";
  const request = (path: string, method: string, body: object) => new Request("https://camelai.dev" + path, {
    method, headers: { ...headers, ...tabWorkspaceHeaders(first.org.id, first.defaultWorkspaceId), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const put = () => writeEnvVars({ request: request(path, "PUT", { key: "CHECK", value: "active", isSecret: false }),
    params: { id: ws, scriptName: "settings-app" }, context } as never);
  expect((await put()).status).toBe(200);
  expect(await org.listAppEnvVars("settings-app")).toContainEqual(expect.objectContaining({ key: "CHECK", value: "active" }));
  const post = () => writeProvider({ request: request("/api/orgs/" + second.org.id + "/llm-provider", "POST", { intent: "deleteProvider" }),
    params: { id: second.org.id }, context } as never);
  expect((await post()).status).toBe(200);
  await org.archiveOrg(userId);
  expect((await visibility()).status).toBe(403);
  expect((await put()).status).toBe(403);
  await expect(post()).rejects.toMatchObject({ status: 403 });
});

it("checks native page POST targets and gives the pin precedence", async () => {
  const { headers, first, second, testEnv, context, userId } = await setup();
  await getAppIndexDatabase(context.cloudflare.env)!.ensureSchema();
  const submit = (target: string, pin = {}) => renameWorkspaceAction({
    request: new Request(url + "?workspaceId=" + target, {
      method: "POST", headers: { ...headers, ...pin },
      body: new URLSearchParams({ scopeUserId: userId, intent: "updateWorkspace", scopeOrgId: second.org.id, scopeWorkspaceId: second.defaultWorkspaceId, name: "Native rename" }),
    }), context,
  } as never);
  expect(await submit(second.defaultWorkspaceId)).toMatchObject({ success: true });
  expect((await getWorkspace(testEnv, second.defaultWorkspaceId))?.name).toBe("Native rename");
  expect(await submit(second.defaultWorkspaceId, tabWorkspaceHeaders(first.org.id, first.defaultWorkspaceId)))
    .toMatchObject({ init: { status: 409 }, data: { code: "stale_scope" } });
  await expect(submit("missing")).rejects.toMatchObject({ status: 409 });
  expect((await getWorkspace(testEnv, first.defaultWorkspaceId))?.name).not.toBe("Native rename");
});

it("denies the archived cookie org on APIs and recovers a document with a new signed default", async () => {
  const { bindings, headers, first, second, userId, context } = await setup();
  const org = bindings.ORG.getByName(first.org.id);
  const thread = await org.createThread(first.defaultWorkspaceId, "Ordinary thread", userId);
  const otherThread = await bindings.ORG.getByName(second.org.id).createThread(second.defaultWorkspaceId, "Native file link", userId);
  await org.archiveOrg(userId);
  const api = new Request("https://camelai.dev/api/threads/example/condensed-transcript?groupId=g", { headers });
  await expect(requireSessionWorkspaceAccess(api, context as never)).rejects.toMatchObject({ status: 403 });
  await expect(getSession(api, context as never)).rejects.toMatchObject({ status: 403 });
  await expect(requireRuntimeThreadAccess(api, context as never, thread.id)).rejects.toMatchObject({ status: 404 });
  await expect(requireRuntimeThreadAccess(api, context as never, otherThread.id, second.defaultWorkspaceId))
    .rejects.toMatchObject({ status: 403 });
  expect(await requireSession(api, bindings)).toMatchObject({ error: { status: 403 } });
  const result = await getAuthContext(new Request(url, { headers }), context as never).catch(e => e);
  expect(result.status).toBe(302);
  const cookie = result.headers.get("Set-Cookie").split(";")[0];
  const recovered = await getAuthContext(new Request(url, { headers: { Cookie: cookie } }), context as never);
  expect(recovered?.session).toMatchObject({ org_id: second.org.id, workspace_id: second.defaultWorkspaceId });
  expect(recovered?.resignedSessionCookie).toBeUndefined();
  const original = await parseSignedSession(bindings.TOKEN_SIGNING_SECRET, headers["X-Chiridion-Session-Id"]);
  expect(recovered?.session.created_at).toBe(original?.created_at);
  await expect(getAuthContext(new Request(url, { method: "POST", headers }), context as never)).rejects.toMatchObject({ status: 403 });
  await bindings.ORG.getByName(second.org.id).archiveOrg(userId);
  const next = await requireAuthContext(new Request(url, { headers }), context as never).catch(e => e);
  expect(next.status).toBe(302);
  const login = new URL(next.headers.get("Location"), url);
  expect(login.pathname).toBe("/login");
  expect(await loginLayout({ request: new Request(login, { headers }), context } as never)).toHaveProperty("redirectTo");
  expect(await inviteLayout({ request: new Request("https://camelai.dev/invitations/new/invite", { headers }), context } as never))
    .toMatchObject({ user: { id: userId } });
});

it("opens a local thread independently of the group service and tolerates a failed remote lookup", async () => {
  const org = orgEnv("org");
  const getChatGroup = vi.fn().mockRejectedValue(new Error("offline"));
  const getThread = vi.fn().mockResolvedValueOnce({ id: "thread", workspace_id: "local" }).mockResolvedValue(null);
  const bindings = { ...org, ORG: { ...org.ORG, get: () => ({ ...org.ORG.get(), getThread }) },
    USER: { idFromName: (id: string) => id, get: () => ({ getChatGroup }) } };
  const request = () => new Request("https://camelai.dev/chat/thread?group=group");
  expect(await resolveTabWorkspace(request(), bindings as never, session)).toMatchObject({ workspace_id: "local" });
  expect(getChatGroup).not.toHaveBeenCalled();
  expect(await resolveTabWorkspace(request(), bindings as never, session)).toBe(session);
  expect(getChatGroup).toHaveBeenCalledOnce();
});
