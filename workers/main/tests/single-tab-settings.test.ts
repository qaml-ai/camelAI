// Exercise the client request shapes against the actual actions and DO storage.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import DispatcherEntrypoint from "../../dispatcher/src/index";
import { createSignedSession, ENTERPRISE_OIDC_AUTH_SOURCE } from "../src/signed-session";
import type { Env } from "../src/types";
import { APP_BUILD_ID } from "../../../src/lib/app-build-id";
import { mintDoRpcCapability } from "../../../src/lib/do-rpc-capability";
import { getBillingPlanLimits } from "../../../src/lib/billing-plans";
import { tabWorkspaceHeaders } from "../../../src/lib/tab-workspace";
import { createOrg, createUser, createWorkspace, createWorkspaceIntegration, getWorkspaceIntegrations, type TestEnv } from "./test-helpers";
import { action as createChat } from "../../../src/routes/_app.chat._index";
import {
  handleGoogleAnalyticsOAuthStart, handleGoogleAnalyticsOAuthCallback, handleNotionOAuthStart, handleNotionOAuthCallback,
  handleRemoteMcpOAuthStart, handleRemoteMcpOAuthCallback, handleSalesforceOAuthStart, handleSalesforceOAuthCallback,
  handleSlackOAuthStart, handleSlackOAuthCallback,
} from "../src/routes/integrations";
import { handleDiscordOAuthStart, handleDiscordOAuthCallback } from "../src/routes/discord-integrations";
import { readIntegrationOAuthState } from "../src/integration-oauth-state";
import { handleWorkspaceStatusStream } from "../src/routes/status-stream";
import { action as workspaceGeneral } from "../../../src/routes/_app.settings.workspace.general";
import { action as orgGeneral } from "../../../src/routes/_app.settings.organization.general";
import { action as organizations } from "../../../src/routes/_app.settings.organizations";
import { action as team } from "../../../src/routes/_app.settings.organization.team";
import { action as workspaces } from "../../../src/routes/_app.settings.organization.workspaces";
import { action as models } from "../../../src/routes/_app.settings.organization.models";
import { action as workspaceChats } from "../../../src/routes/_app.settings.workspace.chats";
import { action as workspaceApps } from "../../../src/routes/_app.settings.workspace.apps";
import { action as workspaceConnections } from "../../../src/routes/_app.settings.workspace.connections";
import { action as connections } from "../../../src/routes/_app.connections";
import { action as apps } from "../../../src/routes/_app.apps";
import { action as aiProvider } from "../../../src/routes/_app.settings.organization.ai-provider";
import { action as provider, loader as readProvider } from "../../../src/routes/api/orgs.$id.llm-provider";
import { action as domain, loader as readDomains } from "../../../src/routes/api/orgs.$id.custom-domain";
import { action as sso, loader as readSso } from "../../../src/routes/api/orgs.$id.sso";
import { action as appVars, loader as readVars } from "../../../src/routes/api/workspaces.$id.apps.$scriptName.env-vars";
import { action as billing } from "../../../src/routes/_app.settings.organization.billing";
import { action as usage } from "../../../src/routes/_app.settings.organization.usage";
import { action as credits } from "../../../src/routes/api/billing.credit-packs";
import { action as subscription } from "../../../src/routes/api/billing.start-subscription";
import { loader as thumbnail } from "../../../src/routes/api/apps.$scriptName.preview";
import { action as preview } from "../../../src/routes/api/threads.$id.preview";
import { action as switchWorkspace } from "../../../src/routes/api/auth.switch-workspace";
import { action as switchOrg } from "../../../src/routes/api/auth.switch-org";
import { action as accept, loader as loadInvitation } from "../../../src/routes/api/invitations.$orgId.$invitationId";
import { loader as invitationLayout } from "../../../src/routes/_invite";

import { loader as appLayout } from "../../../src/routes/_app";
import { loader as onboarding } from "../../../src/routes/_onboarding";
import { loader as welcome } from "../../../src/routes/_onboarding.welcome";
import { loader as login } from "../../../src/routes/_auth";
import { action as complete } from "../../../src/routes/api/onboarding.complete";
import { action as resendVerification } from "../../../src/routes/api/auth.verify-email.send";
import { action as manageInvitation } from "../../../src/routes/api/orgs.$id.invite";
import { getSignedSessionFromRequest } from "../src/cookies";
import { ensureDefaultOrgWorkspace } from "../src/services/oauth";
import { getOrgBanIdKey } from "../src/ban-list";
import { handleWorkerAuth } from "../src/routes/worker-auth";
import { handleAdminApi } from "../src/routes/admin/index";
import {
  createAuthState, getAuthState, saveWorkerAuthBrowserBinding, validateAndConsumeAuthToken, WORKER_AUTH_NONCE_COOKIE,
} from "../src/worker-auth";
import { createAccessJwt, createPomeriumJwt } from "../../../tests/helpers/access-jwt";

// Agent creation is an external call. Keep the real model routing, runtime-row pin and group write.
vi.mock("../../../src/lib/runtime-threads.server", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/lib/runtime-threads.server")>(),
  prewarmNewWebThreadAgent: vi.fn(),
}));

const testEnv = env as unknown as TestEnv;
const bindings = env as unknown as Env;
const origin = "https://camelai.test";
const orgSettings = "/settings/organization/";
const wsSettings = "/settings/workspace/";
type Action = (args: never) => Promise<unknown>;

async function user(name: string) {
  const email = crypto.randomUUID() + "@example.com";
  const { userId } = await createUser(testEnv, email, "password", name);
  return { userId, email };
}

async function fixture(pinned: boolean, unassignedAdmin = false) {
  const owner = await user("Owner");
  const { org: { id }, defaultWorkspaceId: ws } = await createOrg(testEnv, "Settings", owner.userId);
  const org = bindings.ORG.getByName(id);
  const workspace = bindings.WORKSPACE.getByName(ws);
  const actor = unassignedAdmin ? await user("Admin") : owner;
  if (unassignedAdmin) {
    await org.addMember(actor.userId, "admin", owner.userId, { workspaceAccessDefault: "none" });
    await bindings.USER.getByName(actor.userId).addOrg(id, "admin", null);
    expect(await org.listUserWorkspaces(actor.userId)).toEqual([]);
  }
  const selected = unassignedAdmin ? null : ws;
  const token = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
    user_id: actor.userId, user_email: actor.email, org_id: id, workspace_id: selected, created_at: Date.now(),
  });
  const headers = { Cookie: "__Host-chiridion_session_v3=" + token, Origin: origin,
    ...(pinned ? tabWorkspaceHeaders(id, selected) : {}) };
  const context = { cloudflare: { env: { ...bindings, WORKER_BASE_URL: origin, EMAIL: undefined,
    CF_API_TOKEN: "test", CF_ZONE_ID: "test", CF_ACCOUNT_ID: "test", CF_DISPATCH_NAMESPACE: "test",
    STRIPE_SECRET_KEY: "sk_test_local", STRIPE_CREDIT_PRICE_ID: "price_pack", STRIPE_CREDIT_PRICE_IDS: "price_pack",
    STRIPE_PRO_PRICE_ID: "price_pro", STRIPE_TEAM_PRICE_ID: "price_team", STRIPE_STARTER_PRICE_ID: "price_starter" } } };
  async function send(action: Action, path: string, init: RequestInit, params: Record<string, string> = {}) {
    const request = new Request(origin + path, { ...init, headers: { ...headers, ...init.headers } });
    const result = await action({ request, context, params } as never);
    if (result instanceof Response) {
      if (result.status >= 300 && result.status < 400) return { location: result.headers.get("Location"), status: result.status };
      const body = await result.json<Record<string, unknown>>();
      expect(result.ok, JSON.stringify(body)).toBe(true);
      return body;
    }
    expect(result).not.toHaveProperty("error");
    expect(result).not.toHaveProperty("data.error");
    return result as Record<string, unknown>;
  }
  const orgScope = { scopeOrgId: id, scopeUserId: actor.userId };
  const wsScope = { ...orgScope, scopeWorkspaceId: ws };
  function form(action: Action, path: string, fields: Record<string, string>, params?: Record<string, string>) {
    return send(action, path, { method: "POST", body: new URLSearchParams(fields) }, params);
  }
  function json(action: Action, path: string, body: unknown, params?: Record<string, string>, method = "POST") {
    return send(action, path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, params);
  }
  return { headers, id, ws, org, workspace, actor, owner, send, form, json, orgScope, wsScope, context };
}

async function inviteFixture(pinned: boolean, verified = true) {
  const invitee = await fixture(pinned);
  if (verified) await bindings.USER.getByName(invitee.actor.userId).markEmailVerified();
  const inviter = await user("Inviter");
  const { org: { id }, defaultWorkspaceId: w1 } = await createOrg(testEnv, "Inviting team", inviter.userId);
  const org = bindings.ORG.getByName(id);
  const w2 = (await createWorkspace(testEnv, id, "Invited workspace", inviter.userId)).id;
  const invite = await org.createInvitation(invitee.actor.email, "member", inviter.userId, { [w1]: "none", [w2]: "full" });
  const params = { orgId: id, invitationId: invite.id };
  const acceptRequest = new Request(origin + `/api/invitations/${id}/${invite.id}`, { method: "POST", headers: invitee.headers });
  return { invitee, inviter, id, w1, w2, org, invite, acceptArgs: { request: acceptRequest, context: invitee.context, params } };
}

function responseCookie(response: Response) {
  const cookie = response.headers.get("Set-Cookie");
  expect(cookie).toBeTruthy();
  return cookie!.split(";", 1)[0];
}

afterEach(() => vi.restoreAllMocks());

it.each(["member", "admin"] as const)("changes an existing viewer to %s through team settings", async (role) => {
  const { id, ws, org, owner, form, orgScope } = await fixture(false);
  const viewer = await user("Existing viewer");
  const viewerStub = bindings.USER.getByName(viewer.userId);
  await org.addMember(viewer.userId, "viewer", owner.userId);
  await viewerStub.addOrg(id, "viewer", ws);

  const result = await form(team, orgSettings + "team", {
    ...orgScope, intent: "updateOrgMemberRole", userId: viewer.userId, role,
  });

  expect(result).toMatchObject({ success: true });
  expect(await org.getMember(viewer.userId)).toMatchObject({ role });
  expect(await viewerStub.getOrgRole(id)).toBe(role);
});

it("repairs a consumed invitation after the UserDO link fails three times", async () => {
  const { invitee, inviter, id, w2, org, invite, acceptArgs } = await inviteFixture(false);
  const actor = invitee.actor;
  const user = bindings.USER.getByName(actor.userId);
  const ensureOrg = vi.fn().mockRejectedValue(new Error("UserDO unavailable"));
  const failedContext = { cloudflare: { env: { ...invitee.context.cloudflare.env, USER: {
    idFromName: String, get: () => ({
      getSessionInvalidatedAt: () => user.getSessionInvalidatedAt(),
      getProfile: () => user.getProfile(), ensureOrg,
    }),
  } } } };
  const first = await accept({ ...acceptArgs, context: failedContext } as never);
  expect(first.status).toBe(500);
  expect(ensureOrg).toHaveBeenCalledTimes(3);
  expect(await org.getInvitation(invite.id)).toBeNull();
  expect(await user.hasOrg(id)).toBe(false);
  await org.updateMemberRole(actor.userId, "admin", inviter.userId);
  const request = new Request(acceptArgs.request.url, { headers: invitee.headers });
  const loaded = await loadInvitation({ ...acceptArgs, request } as never);
  expect(await loaded.json()).toEqual({
    email: actor.email, role: "admin", org: { id, name: "Inviting team" }, alreadyMember: true,
  });
  expect(await user.hasOrg(id)).toBe(false);
  const repaired = await accept(acceptArgs as never);
  expect(await repaired.json()).toEqual({ success: true, org: { id, name: "Inviting team" }, workspace: { id: w2 } });
  for (const [name, value] of Object.entries(tabWorkspaceHeaders(id, w2))) expect(repaired.headers.get(name)).toBe(value);
  const cookieRequest = new Request(origin, { headers: { Cookie: responseCookie(repaired) } });
  expect(await getSignedSessionFromRequest(cookieRequest, bindings.TOKEN_SIGNING_SECRET)).toMatchObject({
    user_id: actor.userId, org_id: id, workspace_id: w2,
  });
  expect(await user.getOrgs()).toContainEqual(expect.objectContaining({ org_id: id, role: "admin", last_workspace_id: w2 }));
});

it("keeps a missing invitation private and denies repair for a banned organization", async () => {
  const { invitee, inviter, id, org, invite, acceptArgs } = await inviteFixture(false);
  await org.deleteInvitation(invite.id);
  const load = (headers?: HeadersInit) => loadInvitation({
    ...acceptArgs, request: new Request(acceptArgs.request.url, { headers }),
  } as never);
  expect((await load()).status).toBe(404);
  expect((await load(invitee.headers)).status).toBe(404);
  expect((await accept(acceptArgs as never)).status).toBe(404);
  await org.addMember(invitee.actor.userId, "member", inviter.userId);
  await bindings.APP_KV.put(getOrgBanIdKey(id), JSON.stringify({ scope: "org", status: "active", target_id: id, purge_status: "pending" }));
  expect((await accept(acceptArgs as never)).status).toBe(403);
  expect((await load(invitee.headers)).status).toBe(403);
  expect(await bindings.USER.getByName(invitee.actor.userId).hasOrg(id)).toBe(false);
});

describe.each([{ pinned: false, mode: "cookie only" }, { pinned: true, mode: "matching tab pin" }])("$mode", ({ pinned }) => {
  it("saves workspace general settings and avatar", async () => {
    const { form, wsScope, workspace } = await fixture(pinned);
    const save = (fields: Record<string, string>) => form(workspaceGeneral, wsSettings + "general", { ...wsScope, ...fields });
    expect(await save({ intent: "updateWorkspace", name: "Engineering", description: "Builds", avatarColor: "#10B981", avatarContent: "WS" })).toMatchObject({ success: true });
    expect(await workspace.getInfo()).toMatchObject({ name: "Engineering", description: "Builds", avatar: { color: "#10B981", content: "WS" } });
    expect(await save({ intent: "updateAvatar", avatarColor: "#10B981", avatarContent: "EN" })).toMatchObject({ success: true });
    expect((await workspace.getInfo())?.avatar).toEqual({ color: "#10B981", content: "EN" });
  });

  it("renames and archives an organization", async () => {
    const { org, form, orgScope, actor } = await fixture(pinned);
    await createOrg(testEnv, "Other membership", actor.userId);
    expect(await form(orgGeneral, orgSettings + "general", { ...orgScope, intent: "updateOrgName", name: "Product" })).toHaveProperty("success", true);
    expect((await org.getInfo())?.name).toBe("Product");
    expect(await form(orgGeneral, orgSettings + "general", { ...orgScope, intent: "archiveOrg" })).toHaveProperty("archived", true);
    expect((await org.getInfo())?.archived).toBe(true);
  });

  it.each([[team, "team", "transferOrgOwnership"], [orgGeneral, "general", "transferOwnership"]] as const)(
    "transfers ownership through %s %s", async (action, page, intent) => {
      const { org, form, orgScope, actor } = await fixture(pinned);
      const { userId } = await user("Next owner");
      await org.addMember(userId, "admin", actor.userId);
      expect(await form(action, orgSettings + page, { ...orgScope, intent, newOwnerId: userId })).toHaveProperty("success", true);
      expect((await org.getMember(userId))?.role).toBe("owner");
    });

  it("creates an organization, accepts an invitation, and leaves the selected membership", async () => {
    const { id, form, send, orgScope, actor } = await fixture(pinned);
    const made = await form(organizations, "/settings/organizations", { intent: "createOrg", name: "Research" });
    expect(await bindings.ORG.getByName(String(made.orgId)).getInfo()).toMatchObject({ name: "Research" });
    const other = await user("Inviter");
    const { org: target } = await createOrg(testEnv, "Inviting team", other.userId);
    const invitedOrg = bindings.ORG.getByName(target.id);
    const invite = await invitedOrg.createInvitation(actor.email, "member", other.userId);
    await bindings.USER.getByName(actor.userId).markEmailVerified();
    const params = { orgId: target.id, invitationId: invite.id };
    expect(await send(accept, `/api/invitations/${target.id}/${invite.id}`, { method: "POST" }, params)).toHaveProperty("success", true);
    expect(await invitedOrg.isMember(actor.userId)).toBe(true);
    expect(await form(organizations, "/settings/organizations", { ...orgScope, intent: "leaveOrg", orgId: target.id })).toHaveProperty("success", true);
    expect(await invitedOrg.isMember(actor.userId)).toBe(false);
    expect(await bindings.ORG.getByName(id).isMember(actor.userId)).toBe(true);
  });

  it("accepts the workspace grant, shows its integrations, and continues to chat", async () => {
    const { invitee, inviter, id, w1, w2, acceptArgs } = await inviteFixture(pinned);
    const { actor, context } = invitee;
    for (const [workspace, name] of [[w1, "Private data"], [w2, "Shared data"]]) {
      await createWorkspaceIntegration(testEnv, workspace, inviter.userId, { integration_type: "postgresql", name, config: {} });
    }
    const accepted = await accept(acceptArgs as never);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ success: true, workspace: { id: w2 } });
    const directive = tabWorkspaceHeaders(id, w2);
    for (const [name, value] of Object.entries(directive)) expect(accepted.headers.get(name)).toBe(value);
    const cookie = responseCookie(accepted);
    const page = new Request(origin + "/onboarding?team=1", { headers: { Cookie: cookie, ...(pinned ? directive : {}) } });
    expect(await getSignedSessionFromRequest(page, bindings.TOKEN_SIGNING_SECRET)).toMatchObject({ workspace_id: w2, org_id: id });
    expect(await bindings.USER.getByName(actor.userId).getOrgs()).toContainEqual(expect.objectContaining({ org_id: id, last_workspace_id: w2 }));
    const pageArgs = { request: page, context } as never;
    const layout = await onboarding(pageArgs);
    expect(layout).toMatchObject({ orgId: id, workspaceId: w2, onboardingComplete: false });
    expect((await welcome(pageArgs)).teamContext.integrations).toEqual(["Shared data"]);

    const completeHeaders = { Cookie: cookie, ...(pinned ? tabWorkspaceHeaders(layout.orgId, layout.workspaceId) : {}) };
    const request = new Request(origin + "/api/onboarding/complete", { method: "POST", headers: completeHeaders });
    const result = await complete({ request, context } as never);
    expect(result.status).toBe(200);
    const completed = await result.json<{ success: boolean; redirectTo: string }>();
    expect(completed).toEqual({ success: true, redirectTo: "/chat" });
    const chat = await appLayout({
      request: new Request(origin + completed.redirectTo, { headers: completeHeaders }), context,
    } as never);
    expect(chat).toMatchObject({ appRouteAccessible: true, authState: {
      currentWorkspace: { id: w2 }, onboarding: { completed_at: expect.any(Number) },
    } });
    if ("chatGroups" in chat) await chat.chatGroups;
  });

  it("accepts without a workspace when the only grant was archived", async () => {
    const { invitee, inviter, id, w2, org, acceptArgs } = await inviteFixture(pinned);
    await org.archiveWorkspaceRecord(w2, inviter.userId);
    const accepted = await accept(acceptArgs as never);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ success: true, workspace: null });
    expect(accepted.headers.get("X-Camel-Workspace")).toBe("");
    const request = new Request(origin + "/onboarding?team=1", {
      headers: { Cookie: responseCookie(accepted), ...(pinned ? tabWorkspaceHeaders(id, null) : {}) },
    });
    expect(await getSignedSessionFromRequest(request, bindings.TOKEN_SIGNING_SECRET)).toMatchObject({ org_id: id, workspace_id: null });
    expect(await onboarding({ request, context: invitee.context } as never)).toMatchObject({ orgId: id, workspaceId: null });
  });

  it("refuses acceptance into a banned org before consuming the invitation or adding membership", async () => {
    const { invitee, org, id, invite, acceptArgs } = await inviteFixture(pinned);
    await bindings.APP_KV.put(getOrgBanIdKey(id), JSON.stringify({ scope: "org", status: "active", target_id: id, purge_status: "pending" }));
    const response = await accept(acceptArgs as never);
    expect(response.status).toBe(403);
    expect(await response.json()).toHaveProperty("redirect", "/banned");
    expect(await org.isMember(invitee.actor.userId)).toBe(false);
    expect(await bindings.USER.getByName(invitee.actor.userId).hasOrg(id)).toBe(false);
    expect(await org.getInvitation(invite.id)).not.toBeNull();
  });

  it.each(["accessible", "archived"])("declines the emailed invitation with an %s cookie org", async status => {
    const { invitee, id, org, invite } = await inviteFixture(pinned);
    if (status === "archived") await invitee.org.archiveOrg(invitee.actor.userId);
    const result = await invitee.json(manageInvitation, `/api/orgs/${id}/invite`, { invitation_id: invite.id }, { id }, "DELETE");
    expect(result).toHaveProperty("success", true);
    expect(await org.getInvitation(invite.id)).toBeNull();
    expect(await org.isMember(invitee.actor.userId)).toBe(false);
  });

  it("requires org-admin access to cancel someone else's invitation", async () => {
    const admin = await fixture(pinned);
    const outsider = await fixture(pinned);
    const invite = await admin.org.createInvitation("someone@example.test", "member", admin.actor.userId);
    const params = { id: admin.id };
    const path = `/api/orgs/${admin.id}/invite`;
    const body = { invitation_id: invite.id };
    const request = new Request(origin + path, { method: "DELETE", headers: outsider.headers, body: JSON.stringify(body) });
    const refused = await manageInvitation({ request, context: outsider.context, params } as never);
    expect(refused.status).toBe(403);
    expect(await admin.org.getInvitation(invite.id)).not.toBeNull();
    expect(await admin.json(manageInvitation, path, body, params, "DELETE")).toHaveProperty("success", true);
    expect(await admin.org.getInvitation(invite.id)).toBeNull();
  });

  it.each(["pomerium", "cloudflare_access"] as const)("resumes private-app sign-in as the new %s identity and requires proof one hour after mint", async source => {
    const { actor: alice, org, id, ws, headers, context } = await fixture(pinned);
    const bob = await user("Bob");
    await bindings.EMAIL_TO_USER.put("email:" + bob.email, bob.userId);
    const allowed = (await createWorkspace(testEnv, id, "Bob's workspace", alice.userId)).id;
    await org.addMember(bob.userId, "member", alice.userId, { workspaceAccessDefault: "none", initialWorkspaceId: allowed });
    await bindings.USER.getByName(bob.userId).addOrg(id, "member", ws); // A stale remembered workspace.
    const host = `${crypto.randomUUID()}.example.test`;
    const pomerium = source === "pomerium";
    const issuer = pomerium ? host : `https://${host}`;
    const jwksUrl = pomerium ? `https://${host}/jwks` : issuer + "/cdn-cgi/access/certs";
    Object.assign(context.cloudflare.env, pomerium ? {
      POMERIUM_ISSUER: issuer, POMERIUM_AUDIENCE: host, POMERIUM_JWKS_URL: jwksUrl, POMERIUM_DEFAULT_ORG_NAME: "Team",
    } : {
      CLOUDFLARE_ACCESS_TEAM_DOMAIN: host, CLOUDFLARE_ACCESS_AUD: host, CLOUDFLARE_ACCESS_DEFAULT_ORG_NAME: "Team",
    });
    await bindings.APP_KV.put(`${source}:org:${issuer}:default:Team`, id);
    const { token, publicJwk } = await (pomerium ? createPomeriumJwt : createAccessJwt)({
      iss: issuer, aud: host, sub: bob.userId, email: bob.email, exp: Math.floor(Date.now() / 1000) + 600,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === jwksUrl) return Response.json({ keys: [publicJwk] });
      if (!pomerium && url === issuer + "/cdn-cgi/access/get-identity") return Response.json({ user_uuid: bob.userId });
      throw new Error("Unexpected proxy URL: " + url);
    });
    const oldSession = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
      auth_source: source, user_email: alice.email, user_id: alice.userId, org_id: id, workspace_id: ws, created_at: Date.now(),
    });
    const proxyHeaders = { ...headers, [pomerium ? "X-Pomerium-Jwt-Assertion" : "Cf-Access-Jwt-Assertion"]: token,
      Cookie: "__Host-chiridion_session_v3=" + oldSession };
    const appOrigin = `https://private--${(await org.getInfo())!.slug}.camelai.app`;
    await org.registerWorkerScript("private", allowed, alice.userId);
    await org.setWorkerScriptPublic("private", false, alice.userId);
    const state = await createAuthState(bindings.APP_KV, { script_name: "private", return_url: appOrigin, required_org_id: id });
    const continuation = "/auth/worker?state=" + state;
    const workerAuth = (req: Request) => handleWorkerAuth({ req, url: new URL(req.url), env: context.cloudflare.env } as never);
    const first = await workerAuth(new Request(origin + continuation, { headers: proxyHeaders }));
    expect(first.status).toBe(302);
    const loginUrl = new URL(first.headers.get("Location")!);
    expect(loginUrl.pathname).toBe("/login");
    expect(loginUrl.searchParams.get("redirect")).toBe(continuation);
    expect(await getAuthState(bindings.APP_KV, state)).toHaveProperty("required_org_id", id);

    const resumed = await login({ request: new Request(loginUrl, { headers: proxyHeaders }), context } as never).catch(error => error);
    expect(resumed).toBeInstanceOf(Response);
    expect(resumed.status).toBe(302);
    expect(resumed.headers.get("Location")).toBe(continuation);
    const next = new Request(origin + continuation, { headers: { ...proxyHeaders, Cookie: responseCookie(resumed) } });
    expect(await getSignedSessionFromRequest(next, bindings.TOKEN_SIGNING_SECRET)).toMatchObject({
      user_id: bob.userId, user_email: bob.email, auth_source: source, org_id: id, workspace_id: allowed,
    });
    expect(await org.getWorkspaceAccess(ws, bob.userId)).toBe("none");
    const mintedAt = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(mintedAt);
    const signedIn = await workerAuth(next);
    expect(signedIn.status).toBe(302);
    const callback = new URL(signedIn.headers.get("Location")!);
    expect(callback.origin + callback.pathname).toBe(appOrigin + "/__chiridion_auth/callback");
    expect(callback.searchParams.get("state")).toBe(state);
    const appToken = callback.searchParams.get("token")!;
    expect(await bindings.APP_KV.get("wauth_token:" + appToken, "json")).toMatchObject({
      user_id: bob.userId, org_id: id, auth_source: source, created_at: mintedAt,
    });
    expect(await getAuthState(bindings.APP_KV, state)).toBeNull();

    const ctx = createExecutionContext();
    const dispatcher = new DispatcherEntrypoint(ctx, {
      ORG: bindings.ORG, USER: bindings.USER, APP_KV: bindings.APP_KV, SESSIONS: bindings.SESSIONS,
      TOKEN_SIGNING_SECRET: bindings.TOKEN_SIGNING_SECRET, CF_ACCOUNT_ID: "selfhost",
      SELFHOST_APP_RUNNER: { idFromName: (id: string) => id, get: () => ({ fetch: async () => new Response("private app") }) },
    } as never);
    const redeemedAt = mintedAt + 30_000;
    clock.mockReturnValue(redeemedAt);
    // The browser that started sign-in carries the nonce the dispatcher bound to its state.
    const nonce = "n".repeat(43);
    await saveWorkerAuthBrowserBinding(bindings.APP_KV, state, nonce);
    const redeemed = await dispatcher.fetch(new Request(callback, { headers: { Cookie: `${WORKER_AUTH_NONCE_COOKIE}=${nonce}` } }));
    expect(redeemed.status).toBe(302);
    const cookie = responseCookie(redeemed);
    expect(await validateAndConsumeAuthToken(bindings.APP_KV, appToken)).toBeNull();
    const session = await bindings.SESSIONS.get("worker_session:" + cookie.split("=")[1], "json");
    expect(session).toMatchObject({ auth_source: source, created_at: mintedAt, last_accessed: redeemedAt });

    const fetchApp = () => dispatcher.fetch(new Request(appOrigin, { headers: { Cookie: cookie, Accept: "application/json" } }));
    const deadline = mintedAt + 60 * 60 * 1000;
    clock.mockReturnValue(deadline - 1);
    expect(await (await fetchApp()).text()).toBe("private app");
    clock.mockReturnValue(deadline);
    expect((await fetchApp()).status).toBe(401);
    await waitOnExecutionContext(ctx);
  });

  it("creates and archives an in-page workspace", async () => {
    const { org, form, orgScope } = await fixture(pinned);
    expect(await form(workspaces, orgSettings + "workspaces", { ...orgScope, intent: "createWorkspace", name: "Analytics" })).toHaveProperty("success", true);
    const created = (await org.getWorkspaces()).find(w => w.name === "Analytics")!;
    expect(created).toBeDefined();
    expect(await form(workspaces, orgSettings + "workspaces", { ...orgScope, intent: "archiveWorkspace", workspaceId: created.id })).toHaveProperty("success", true);
    expect((await org.getWorkspaceInfo(created.id))?.archived).toBe(true);
  });

  it("manages members and invitations for a workspace the org admin is not assigned to", async () => {
    const { org, ws, id, owner, form, orgScope } = await fixture(pinned, true);
    const save = (fields: Record<string, string>) => form(team, orgSettings + "team", { ...orgScope, ...fields });
    const member = await user("Member");
    await org.addMember(member.userId, "member", owner.userId);
    await bindings.USER.getByName(member.userId).addOrg(id, "member", ws);
    const email = crypto.randomUUID() + "@example.com";
    expect(await save({ intent: "createInvitation", emails: email, role: "member" })).toHaveProperty("success", true);
    const invitation = (await org.getInvitations()).find(i => i.email === email)!;
    expect(invitation).toBeDefined();
    expect(await save({ intent: "updateInvitationWorkspaceAccess", invitationId: invitation.id, workspaceId: ws, access: "none" })).toHaveProperty("success", true);
    expect((await org.getInvitation(invitation.id))?.workspace_access?.[ws]).toBe("none");
    expect(await save({ intent: "deleteInvitation", invitationId: invitation.id })).toHaveProperty("success", true);
    expect(await org.getInvitation(invitation.id)).toBeNull();
    expect(await save({ intent: "updateWorkspaceAccess", userId: member.userId, workspaceId: ws, access: "none" })).toHaveProperty("success", true);
    expect(await org.getWorkspaceAccess(ws, member.userId)).toBe("none");
    expect(await save({ intent: "updateOrgMemberRole", userId: member.userId, role: "admin" })).toHaveProperty("success", true);
    expect((await org.getMember(member.userId))?.role).toBe("admin");
    expect(await save({ intent: "removeOrgMember", userId: member.userId })).toHaveProperty("success", true);
    expect(await org.isMember(member.userId)).toBe(false);
  });

  it.each(["org", "ws"])("saves %s model picker settings as an admin without workspace assignments", async scope => {
    const { ws, org, workspace, form, orgScope } = await fixture(pinned, true);
    const store = scope === "org" ? org : workspace;
    const save = (fields: Record<string, string>) => form(models, orgSettings + "models?scope=" + scope,
      { ...orgScope, ...(scope === "ws" ? { workspaceId: ws } : {}), ...fields });
    if (scope === "ws") {
      expect(await save({ intent: "setUseOrgDefaults", useOrgDefaults: "false" })).toHaveProperty("success", true);
      expect(await workspace.getModelPickerConfig()).toHaveProperty("use_org_defaults", false);
    }
    expect(await save({ intent: "setUsePlatformDefaults", usePlatformDefaults: "false" })).toHaveProperty("success", true);
    expect(await store.getModelPickerConfig()).toHaveProperty("use_platform_defaults", false);
    const model = "sonnet";
    if ((await store.getModelPickerConfig()).models.some(entry => entry.id === model)) {
      await save({ intent: "removeModel", model });
    }
    expect((await store.getModelPickerConfig()).models).not.toContainEqual(expect.objectContaining({ id: model }));
    expect(await save({ intent: "addModel", model })).toHaveProperty("success", true);
    expect((await store.getModelPickerConfig()).models).toContainEqual(expect.objectContaining({ id: model }));
    expect(await save({ intent: "setDefault", model })).toHaveProperty("success", true);
    expect((await store.getModelPickerConfig()).default_model).toBe(model);
    expect(await save({ intent: "removeModel", model })).toHaveProperty("success", true);
    expect((await store.getModelPickerConfig()).models).not.toContainEqual(expect.objectContaining({ id: model }));
    expect(await save({ intent: "setUsePlatformDefaults", usePlatformDefaults: "true" })).toHaveProperty("success", true);
    expect(await store.getModelPickerConfig()).toHaveProperty("use_platform_defaults", true);
    if (scope === "ws") {
      expect(await save({ intent: "setUseOrgDefaults", useOrgDefaults: "true" })).toHaveProperty("success", true);
      expect(await workspace.getModelPickerConfig()).toHaveProperty("use_org_defaults", true);
    }
  });

  it("saves app visibility, single and bulk variables, and deletes by query key or JSON key", async () => {
    const { ws, org, actor, wsScope, form, json, send } = await fixture(pinned);
    const scriptName = "example";
    await org.registerWorkerScript(scriptName, ws, actor.userId);
    expect(await form(apps, "/apps", { ...wsScope, intent: "setAppPublic", scriptName, isPublic: "true" })).toHaveProperty("success", true);
    expect((await org.getWorkerScript(scriptName))?.is_public).toBe(true);
    const path = `/api/workspaces/${ws}/apps/${scriptName}/env-vars`;
    const params = { id: ws, scriptName };
    expect(await json(appVars, path, { key: "K", value: "one", isSecret: false }, params, "PUT")).toHaveProperty("ok", true);
    expect(await org.listAppEnvVars(scriptName)).toContainEqual(expect.objectContaining({ key: "K", value: "one" }));
    expect(await json(appVars, path, { vars: [{ key: "BULK", value: "two" }] }, params, "POST")).toHaveProperty("ok", true);
    expect(await org.listAppEnvVars(scriptName)).toHaveLength(2);
    expect((await send(readVars, path, {}, params)).vars).toHaveLength(2);
    expect(await send(appVars, path + "?key=K", { method: "DELETE" }, params)).toHaveProperty("deleted", true);
    expect(await org.listAppEnvVars(scriptName)).toHaveLength(1);
    expect(await json(appVars, path, { key: "BULK" }, params, "DELETE")).toHaveProperty("deleted", true);
    expect(await org.listAppEnvVars(scriptName)).toEqual([]);
  });

  it.each(["/apps", wsSettings + "apps"])("deletes the deployed app through %s", async path => {
    const { org, ws, actor, form, wsScope } = await fixture(pinned);
    await org.registerWorkerScript("to-delete", ws, actor.userId);
    const remove = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ success: true }));
    expect(await form(path === "/apps" ? apps : workspaceApps, path, { ...wsScope, intent: "deleteApp", scriptName: "to-delete" })).toHaveProperty("success", true);
    expect(remove).toHaveBeenCalled();
    expect(await org.getWorkerScript("to-delete")).toBeNull();
  });

  it("deletes a workspace chat and removes its group membership", async () => {
    const { org, ws, id, actor, form, wsScope } = await fixture(pinned);
    const thread = await org.createThread(ws, "To delete", actor.userId);
    const member = bindings.USER.getByName(actor.userId);
    const group = await member.createChatGroup(id, ws);
    await member.addThreadToGroup(group.id, thread.id);
    expect(await form(workspaceChats, wsSettings + "chats", { ...wsScope, intent: "deleteThread", threadId: thread.id, workspaceId: ws })).toHaveProperty("success", true);
    expect(await org.getThread(thread.id)).toBeNull();
    expect((await member.getChatGroupSummary(group.id))?.open_thread_ids ?? []).not.toContain(thread.id);
  });

  it("creates, edits, duplicates and deletes a connection through both management pages", async () => {
    const { id, ws, actor, form, wsScope } = await fixture(pinned);
    const other = await createWorkspace(testEnv, id, "Copy destination", actor.userId);
    const save = (fields: Record<string, string>) => form(connections, "/connections", { ...wsScope, ...fields });
    expect(await save({ intent: "createIntegration", integration_type: "remote_mcp", name: "Docs",
      config: JSON.stringify({ server_url: "https://mcp.example.com/mcp", auth_type: "none" }), credentials: "{}" })).toHaveProperty("success", true);
    const [record] = await getWorkspaceIntegrations(testEnv, ws);
    expect(record.name).toBe("Docs");
    expect(await save({ intent: "updateIntegration", integrationId: record.id, name: "Reference" })).toHaveProperty("success", true);
    expect((await getWorkspaceIntegrations(testEnv, ws))[0].name).toBe("Reference");
    expect(await save({ intent: "duplicateIntegration", integrationId: record.id, targetWorkspaceId: other.id })).toHaveProperty("success", true);
    const [copy] = await getWorkspaceIntegrations(testEnv, other.id);
    expect(copy.name).toBe("Reference");
    expect(await form(workspaceConnections, wsSettings + "connections", { ...wsScope, intent: "deleteIntegration", workspaceId: other.id, integrationId: copy.id })).toHaveProperty("success", true);
    expect(await getWorkspaceIntegrations(testEnv, other.id)).toEqual([]);
    expect(await save({ intent: "deleteIntegration", integrationId: record.id })).toHaveProperty("success", true);
    expect(await getWorkspaceIntegrations(testEnv, ws)).toEqual([]);
  });

  it("assigns and removes a custom domain using path-targeted forms", async () => {
    const { id, org, ws, actor, form, send } = await fixture(pinned);
    await org.registerWorkerScript("web", ws, actor.userId);
    // Hostname ownership is global: each run (a new org) needs its own hostname,
    // since a released hostname is held against other orgs for a few minutes.
    const hostname = `apps-${crypto.randomUUID().slice(0, 8)}.example.com`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ success: true, result: {
      id: "hostname1", hostname, status: "active", ssl: { status: "active" },
    } }));
    const save = (fields: Record<string, string>) => form(domain, `/api/orgs/${id}/custom-domain`, { scriptName: "web", ...fields }, { id });
    expect(await save({ intent: "set", hostname })).toHaveProperty("success", true);
    expect((await org.getWorkerScript("web"))?.custom_domain_hostname).toBe(hostname);
    expect((await send(readDomains, `/api/orgs/${id}/custom-domain`, {}, { id })).domains).toContainEqual(expect.objectContaining({ hostname }));
    expect(await save({ intent: "remove" })).toHaveProperty("success", true);
    expect((await org.getWorkerScript("web"))?.custom_domain_hostname).toBeNull();
  });

  it("sets the org model policy through Settings without accepting Claude approval in a provider form", async () => {
    const { id, org, json, send, form, orgScope } = await fixture(pinned);
    const cap = await mintDoRpcCapability(bindings, "OrgDO.getLlmProviderConfig");
    const path = `/api/orgs/${id}/llm-provider`;
    const fields = { intent: "setProvider", provider: "bedrock", aws_region: "us-east-1", bearer_token: "fixture" };
    await json(provider, path, { ...fields, verified_claude_models: ["opus-5.6"] }, { id });
    const stored = (await org.getLlmProviderConfig(cap))!;
    expect(JSON.parse(stored.config)).toEqual({ aws_region: "us-east-1" });
    const save = (patch: Record<string, string>) =>
      form(models, orgSettings + "models?scope=org", { ...orgScope, ...patch });
    await save({ intent: "setOrgDefault", model: "opus-5.5" });
    await save({ intent: "setAllowCamelCode", allowCamelCode: "false" });
    expect(await org.getModelPickerConfig()).toMatchObject({
      use_platform_defaults: true, policy: { allow_camel_code: false, default_model: "opus-5.5" },
    });
    expect(await org.getLlmProviderConfig(cap)).toEqual(stored);
    await org.setLlmProviderConfig("bedrock", stored.credentials_encrypted,
      JSON.stringify({ aws_region: "us-east-1", verified_claude_models: ["opus-5.6"] }), stored.created_by);
    expect(JSON.stringify(await send(readProvider, path, {}, { id }))).not.toContain("verified_claude_models");
    await json(provider, path, { ...fields, aws_region: "us-west-2", bearer_token: undefined }, { id });
    expect(JSON.parse((await org.getLlmProviderConfig(cap))!.config)).toEqual({ aws_region: "us-west-2" });
  });

  it("rejects malformed Gemini keys before replacing an org's credentials", async () => {
    const { id, org, headers, context } = await fixture(pinned);
    for (const api_key of [null, " ", "tiny", "AIza key with spaces", "sk-or-v1-wrong-provider"]) {
      const request = new Request(`${origin}/api/orgs/${id}/llm-provider`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ intent: "setProvider", provider: "gemini", api_key }),
      });
      const result = await provider({ request, context, params: { id } } as never);
      expect(result.status).toBe(400);
    }
    expect(await org.getLlmProviderConfig(await mintDoRpcCapability(bindings, "OrgDO.getLlmProviderConfig"))).toBeNull();
  });

  it("saves a redacted Gemini key and tests Flash without sending a prompt", async () => {
    const { id, org, json, send, orgScope } = await fixture(pinned);
    const apiKey = "AQ.test-gemini-secret";
    const path = `/api/orgs/${id}/llm-provider`;
    const saved = await json(aiProvider, orgSettings + "ai-provider", {
      ...orgScope, intent: "setProvider", provider: "gemini", api_key: ` ${apiKey} `,
    });
    expect(saved).toEqual({ success: true, key_hint: "AQ.test-..." });
    const record = await org.getLlmProviderConfig(await mintDoRpcCapability(bindings, "OrgDO.getLlmProviderConfig"));
    expect(record?.provider).toBe("gemini");
    expect(JSON.stringify(record)).not.toContain(apiKey);
    const result = await send(readProvider, path, {}, { id });
    expect(result.config).toMatchObject({ provider: "gemini", key_hint: saved.key_hint });
    expect(JSON.stringify(result)).not.toContain(apiKey);

    const probe = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ name: "models/gemini-3.8-flash" }))
      .mockResolvedValueOnce(new Response(apiKey, { status: 403 }))
      .mockRejectedValueOnce(new Error(apiKey));
    const test = () => json(provider, path, { intent: "testProvider" }, { id });
    expect(await test()).toHaveProperty("success", true);
    expect(probe).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash",
      expect.objectContaining({ headers: { "x-goog-api-key": apiKey }, redirect: "error" }),
    );
    expect(probe.mock.calls[0][1]?.body).toBeUndefined();
    const denied = await test();
    expect(denied).toMatchObject({ success: false, message: expect.stringContaining("permissions") });
    expect(JSON.stringify(denied)).not.toContain(apiKey);
    const failed = await test();
    expect(failed).toMatchObject({ success: false });
    expect(JSON.stringify(failed)).not.toContain(apiKey);
  });

  it.each(["page", "api"])("saves and deletes BYOK and disconnects a subscription via the %s", async surface => {
    const { id, org, json, send, orgScope } = await fixture(pinned);
    const save = (fields: Record<string, string>) => surface === "page"
      ? json(aiProvider, orgSettings + "ai-provider", { ...orgScope, ...fields })
      : json(provider, `/api/orgs/${id}/llm-provider`, fields, { id });
    const cap = await mintDoRpcCapability(bindings, "OrgDO.getLlmProviderConfig");
    expect(await save({ intent: "setProvider", provider: "anthropic", api_key: "sk-ant-localfixture" })).toHaveProperty("success", true);
    expect(await org.getLlmProviderConfig(cap)).toMatchObject({ provider: "anthropic" });
    expect(await send(readProvider, `/api/orgs/${id}/llm-provider`, {}, { id })).toMatchObject({ config: { provider: "anthropic" } });
    const probe = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ input_tokens: 1 }));
    expect(await save({ intent: "testProvider" })).toHaveProperty("success", true);
    expect(probe.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages/count_tokens");
    probe.mockRestore();
    const providers: Record<string, string>[] = [
      { provider: "openai", api_key: "sk-localfixture" },
      { provider: "openrouter", api_key: "sk-or-localfixture" },
      { provider: "gemini", api_key: "AIza-localfixture" },
      { provider: "custom", api_key: "fixture", custom_name: "Local", custom_base_url: "https://provider.example.com",
        custom_model_id: "local", custom_auth_type: "bearer", custom_api: "openai-completions" },
      { provider: "bedrock", aws_region: "us-east-1", bearer_token: "fixture" },
    ];
    for (const fields of providers) {
      expect(await save({ intent: "setProvider", ...fields })).toHaveProperty("success", true);
      expect(await org.getLlmProviderConfig(cap)).toMatchObject({ provider: fields.provider });
    }
    const encrypted = (await org.getLlmProviderConfig(cap))?.credentials_encrypted;
    expect(await save({ intent: "setProvider", provider: "bedrock", aws_region: "us-west-2" })).toHaveProperty("success", true);
    const updated = await org.getLlmProviderConfig(cap);
    expect(updated?.credentials_encrypted).toBe(encrypted);
    expect(JSON.parse(updated!.config)).toMatchObject({ aws_region: "us-west-2" });
    expect(await save({ intent: "deleteProvider" })).toHaveProperty("success", true);
    expect(await org.getLlmProviderConfig(cap)).toBeNull();
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ device_auth_id: "device", user_code: "1234" }))
      .mockResolvedValueOnce(Response.json({ authorization_code: "code", code_verifier: "verifier" }))
      .mockResolvedValueOnce(Response.json({
        access_token: "test." + btoa(JSON.stringify({ chatgpt_account_id: "account", email: "person@example.com" })) + ".test",
        refresh_token: "test-refresh",
      }));
    const started = await save({ intent: "startOpenAiSubscription" });
    expect(started).toHaveProperty("status", "pending");
    expect(await save({ intent: "pollOpenAiSubscription", pending_token: String(started.pending_token) })).toHaveProperty("status", "complete");
    expect(await org.getOpenAiSubscription(await mintDoRpcCapability(bindings, "OrgDO.getOpenAiSubscription")))
      .toMatchObject({ account_email: "person@example.com" });
    expect(await save({ intent: "deleteOpenAiSubscription" })).toHaveProperty("success", true);
    expect(await org.getOpenAiSubscription(await mintDoRpcCapability(bindings, "OrgDO.getOpenAiSubscription"))).toBeNull();
  });

  it("tests the connection, requires and recovers SSO, then disables the connection", async () => {
    const { id, ws, org, actor, context, headers, json, send } = await fixture(pinned);
    const path = `/api/orgs/${id}/sso`;
    const requirementBody = (require_sso: boolean) =>
      JSON.stringify({ intent: "set_requirement", require_sso });
    const mutate = (body: string | undefined, cookie = headers.Cookie, method = "POST") => sso({
      request: new Request(origin + path, {
        method, body, headers: { ...headers, Cookie: cookie, "Content-Type": "application/json" },
      }),
      context,
      params: { id },
    } as never);
    expect((await mutate(requirementBody(true))).status).toBe(409);
    const issuer = "https://idp.example.com";
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      if (String(input) === issuer + "/jwks") return Response.json({ keys: [{ kty: "RSA", kid: "test" }] });
      expect(String(input)).toBe(issuer + "/.well-known/openid-configuration");
      return Response.json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/jwks", response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"] });
    });
    const test = await json(sso, path, { intent: "test", issuer, client_id: "local", client_secret: "fixture",
      email_claim: "email", email_domains: ["example.com"], client_auth_method: "client_secret_post",
      session_ttl_hours: 8, jit_provisioning_enabled: false }, { id });
    expect(test).toHaveProperty("success", true);
    const testId = String(test.test_id);
    const pending = await org.getSsoConnectionTest(testId, actor.userId);
    expect(pending?.status).toBe("pending");
    await org.completeSsoConnectionTest(testId, actor.userId, { status: "succeeded",
      checks: { ...pending!.checks, token_exchange_succeeded: true }, identity: null, error: null, completed_at: Date.now() });
    expect(await json(sso, path, { intent: "enable", test_id: testId }, { id })).toHaveProperty("success", true);
    const config = (await org.getSsoConfig())!;
    expect(config).toMatchObject({ enabled: true, issuer, connection_tested_at: expect.any(Number) });
    expect(await send(readSso, path, {}, { id })).toMatchObject({
      configured: true, config: { enabled: true, connection_tested: true, require_sso: false },
    });
    expect((await mutate(requirementBody(true))).status).toBe(403);

    const token = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
      user_id: actor.userId, user_email: actor.email, org_id: id, workspace_id: ws,
      created_at: Date.now(), expires_at: Date.now() + 60_000,
      auth_source: ENTERPRISE_OIDC_AUTH_SOURCE,
      sso_connection_id: config.connection_id, sso_config_version: config.config_version,
    });
    const ssoCookie = "__Host-chiridion_session_v3=" + token;
    const requireSso = () => mutate(requirementBody(true), ssoCookie);
    expect((await requireSso()).status).toBe(200);
    await expect(mutate(requirementBody(false))).rejects.toMatchObject({ status: 403 });
    expect((await mutate(undefined, ssoCookie, "DELETE")).status).toBe(409);
    expect((await mutate(JSON.stringify({ intent: "enable", test_id: testId }), ssoCookie)).status).toBe(409);
    expect((await mutate(requirementBody(false), ssoCookie)).status).toBe(200);
    expect(await send(readSso, path, {}, { id })).toMatchObject({ config: { require_sso: false } });

    expect((await requireSso()).status).toBe(200);
    async function recover(key: string) {
      const url = new URL(`/api/admin/orgs/${id}/sso/clear-requirement`, origin);
      return handleAdminApi({
        req: new Request(url, { method: "POST", headers: { Authorization: `Bearer ${key}` } }),
        env: { ...bindings, ADMIN_API_KEY: "fixture-admin-key" },
        ctx: createExecutionContext(),
        url,
        match: url.pathname.match(/^.*$/)!,
      });
    }
    expect((await recover("wrong-key"))?.status).toBe(401);
    expect(await org.getSsoConfig()).toMatchObject({ require_sso: true, config_version: config.config_version });
    expect((await recover("fixture-admin-key"))?.status).toBe(200);
    expect(await send(readSso, path, {}, { id })).toMatchObject({
      config: { require_sso: false, enabled: true, config_version: config.config_version },
    });
    const audit = await org.getAuditLog();
    expect(audit).toContainEqual(expect.objectContaining({
      action: "sso_requirement_updated", actor_id: "admin-api",
      details: expect.stringContaining('"source":"recovery"'),
    }));
    expect(await send(sso, path, { method: "DELETE" }, { id })).toHaveProperty("success", true);
    expect(await org.getSsoConfig()).toMatchObject({ enabled: false, config_version: 2 });
  });

  it("imports a discovered connection into the rendered workspace", async () => {
    const { ws, org, form, wsScope } = await fixture(pinned);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      openapi: "3.0.3", info: { title: "Inventory API", version: "1" }, servers: [{ url: "https://inventory.example.com" }],
      paths: { "/stock": { get: { operationId: "getStock", responses: { "200": { description: "Stock" } } } } },
    }));
    const fields = { ...wsScope, source_url: "https://inventory.example.com/openapi.json" };
    const discovery = await form(connections, "/connections", { ...fields, intent: "discoverIntegration" });
    expect(discovery).toHaveProperty("success", true);
    expect(await form(connections, "/connections", { ...fields, intent: "createDiscoveredIntegration",
      name: "Inventory", auth_type: "none", auth_header: "", credentials: "{}", surface_variables: "{}",
      operation_policy: "read_only", endpoint_confirmed: "true", surface_slug: "inventory-api" })).toHaveProperty("success", true);
    const [record] = await getWorkspaceIntegrations(testEnv, ws);
    expect(record.name).toBe("Inventory");
    const verified = await form(connections, "/connections", { ...wsScope, intent: "verifyIntegration", integrationId: record.id });
    expect(verified).toMatchObject({ success: true, verification: { ok: true } });
    expect((await org.getWorkspaceIntegration(ws, record.id, await mintDoRpcCapability(bindings, "OrgDO.getWorkspaceIntegration")))?.verification_checked_at).toEqual(expect.any(Number));
  });

  it("opens credit/subscription checkouts and billing portals and persists a plan change", async () => {
    const { id, org, form, send, orgScope } = await fixture(pinned);
    await org.updateBillingState({ billing_status: "inactive", billing_plan: "payg" });
    const sessions: URLSearchParams[] = [];
    const customer = "cus_fixture";
    const checkout = "https://checkout.example.com/session";
    const billingPortalUrl = "https://billing.example.com/session";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/customers") return Response.json({ id: customer });
      if (path.startsWith("/v1/prices/")) {
        const price = path.split("/").pop()!;
        const plan = price.slice("price_".length) as "starter" | "pro" | "team";
        return Response.json({ id: price, active: true, unit_amount: getBillingPlanLimits(plan).monthlyPriceCents,
          product: "prod_" + plan, recurring: { interval: "month" }, currency: "usd" });
      }
      if (path === "/v1/subscriptions/sub_fixture") {
        return Response.json({ id: "sub_fixture", status: "active", customer, metadata: { org_id: id },
          items: { data: [{ id: "si_fixture", quantity: 2, price: { id: "price_team" } }] } });
      }
      if (path.startsWith("/v1/billing_portal/configurations")) return Response.json({ id: "bpc_fixture", active: true });
      if (path === "/v1/checkout/sessions" || path === "/v1/billing_portal/sessions") {
        sessions.push(new URLSearchParams(String(init?.body)));
        return Response.json({ url: path.includes("checkout") ? checkout : billingPortalUrl });
      }
      throw new Error("Unexpected Stripe fixture path " + path);
    });
    for (const [route, path] of [[usage, orgSettings + "usage"], [credits, "/api/billing/credit-packs"]] as const) {
      expect(await form(route, path, { ...orgScope, intent: "buyCredits", priceId: "price_pack", ...(route === credits ? { returnTo: "/chat" } : {}) })).toHaveProperty("checkoutUrl", checkout);
      expect(sessions.at(-1)?.get("metadata[org_id]")).toBe(id);
      expect(sessions.at(-1)?.get("line_items[0][price]")).toBe("price_pack");
      expect((await org.getInfo())?.billing_customer_id).toBe(customer);
    }
    expect(await send(credits, "/api/billing/credit-packs", { method: "POST", headers: { "Sec-Fetch-Mode": "navigate" },
      body: new URLSearchParams({ ...orgScope, intent: "buyCredits", priceId: "price_pack", returnTo: "/chat" }) }))
      .toMatchObject({ status: 303, location: checkout });
    expect(await form(subscription, "/api/billing/start-subscription", { ...orgScope, plan: "starter" })).toHaveProperty("checkoutUrl", checkout);
    expect(sessions.at(-1)?.get("metadata[billing_plan]")).toBe("starter");
    for (const plan of ["starter", "pro", "team"]) {
      expect(await form(billing, orgSettings + "billing", { ...orgScope, intent: "changePlan", plan })).toHaveProperty("checkoutUrl", checkout);
      expect(sessions.at(-1)?.get("metadata[billing_plan]")).toBe(plan);
    }
    await org.updateBillingState({ billing_status: "active", billing_plan: "team", billing_seat_count: 2,
      billing_subscription_id: "sub_fixture", billing_subscription_status: "active" });
    for (const intent of ["manageBilling", "cancelSubscription"]) {
      expect(await form(billing, orgSettings + "billing", { ...orgScope, intent, ...(intent === "manageBilling" ? { plan: "team" } : {}) })).toHaveProperty("billingPortalUrl", billingPortalUrl);
      expect(sessions.at(-1)?.get("customer")).toBe(customer);
    }
    expect(sessions.at(-1)?.get("flow_data[type]")).toBe("subscription_cancel");
    expect(await form(team, orgSettings + "team", { ...orgScope, intent: "buyTeamCapacity", requestedInviteCount: "4" }))
      .toHaveProperty("billingPortalUrl", billingPortalUrl);
    expect(sessions.at(-1)?.get("flow_data[subscription_update_confirm][items][0][quantity]")).toBe("5");
    await org.updateBillingState({ billing_subscription_id: null, billing_subscription_status: null });
    expect(await form(billing, orgSettings + "billing", { ...orgScope, intent: "changePlan", plan: "free" })).toHaveProperty("planChanged", true);
    expect(await org.getInfo()).toMatchObject({ billing_status: "inactive", billing_plan: "payg" });
    expect(await form(billing, orgSettings + "billing", { ...orgScope, intent: "changePlan", plan: "payg" })).toHaveProperty("planChanged", true);
    expect(await org.getInfo()).toMatchObject({ billing_plan: "payg", billing_seat_count: 1 });
  });

  it("switches organizations and workspaces using their JSON destinations", async () => {
    const { actor, json } = await fixture(pinned);
    const other = await createOrg(testEnv, "Destination", actor.userId);
    const next = await createWorkspace(testEnv, other.org.id, "Another workspace", actor.userId);
    expect(await json(switchOrg, "/api/auth/switch-org", { orgId: other.org.id })).toMatchObject({ success: true, orgId: other.org.id });
    expect(await json(switchWorkspace, "/api/auth/switch-workspace", { workspaceId: next.id })).toMatchObject({ success: true, workspaceId: next.id });
    expect(await bindings.USER.getByName(actor.userId).getOrgs()).toContainEqual(
      expect.objectContaining({ org_id: other.org.id, last_workspace_id: next.id }));
  });

  it("opens the URL workspace's status stream with a real WorkspaceDO snapshot", async () => {
    const { ws, headers } = await fixture(pinned);
    const url = new URL(origin + "/api/workspaces/" + ws + "/status/stream");
    const controller = new AbortController();
    const response = await handleWorkspaceStatusStream({ req: new Request(url, { headers, signal: controller.signal }),
      url, env: bindings, match: [url.pathname, ws] } as never);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("thread_status_snapshot");
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
  });

  it("creates a chat and starts another in the open group", async () => {
    const { context, org, ws, actor, form, wsScope } = await fixture(pinned);
    // The hosted model route needs a gateway; CI has no .dev.vars, so supply one here.
    Object.assign(context.cloudflare.env, { AGENT_RUNTIME_V2_TENANT: "fixture", AGENT_RUNTIME_V2_API_TOKEN: "fixture",
      AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "fixture",
      CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "gw-token" });
    const created = await form(createChat, "/chat", { ...wsScope, intent: "createThread", initialTitle: "First" });
    const first = created.thread as { id: string };
    const groupId = String(created.groupId);
    expect(await org.getThread(first.id)).toMatchObject({ workspace_id: ws });
    expect(await org.getThreadRuntime(first.id)).toBeTruthy();
    const started = await form(createChat, "/chat", { ...wsScope, clientBuildId: APP_BUILD_ID, intent: "createThreadAndStart", groupId, firstMessage: "Second" });
    const destination = new URL(String(started.location), origin);
    const second = destination.pathname.slice("/chat/".length);
    expect(destination.searchParams.get("workspaceId")).toBe(ws);
    expect(destination.searchParams.get("group")).toBe(groupId);
    expect(await org.getThreadRuntime(second)).toMatchObject({ pendingFirstMessage: "Second" });
    expect((await bindings.USER.getByName(actor.userId).getChatGroupSummary(groupId))?.open_thread_ids)
      .toEqual(expect.arrayContaining([first.id, second]));
  });

  it("reads a stored app thumbnail and saves and closes the shared thread preview", async () => {
    const { org, ws, actor, json, context, headers } = await fixture(pinned);
    const scriptName = "preview-app";
    const key = ws + "/preview";
    await org.registerWorkerScript(scriptName, ws, actor.userId);
    await bindings.R2_BUCKET.put(key, "image fixture");
    await org.updateWorkerScriptPreview(scriptName, { status: "ready", preview_key: key });
    const image = await thumbnail({ request: new Request(origin + "/api/apps/preview-app/preview", { headers }),
      context, params: { scriptName } } as never);
    expect(image.status).toBe(200);
    expect(new TextDecoder().decode(await image.arrayBuffer())).toBe("image fixture");
    const t = await org.createThread(ws, "Preview", actor.userId);
    await org.pinThreadRuntime(t.id);
    const path = "/api/threads/" + t.id + "/preview";
    const params = { id: t.id };
    const app = { kind: "app", scriptName, isPublic: false };
    await json(preview, path, { tabs: [app], activeTabId: "app:preview-app" }, params, "PUT");
    expect((await org.getThreadUiState(t.id))?.preview?.tabs).toContainEqual(expect.objectContaining(app));
    await json(preview, path, { op: "close", tabId: "app:preview-app" }, params, "PATCH");
    expect((await org.getThreadUiState(t.id))?.preview?.tabs).toEqual([]);
  });

  it.each([
    ["slack", handleSlackOAuthStart, handleSlackOAuthCallback],
    ["notion", handleNotionOAuthStart, handleNotionOAuthCallback],
    ["salesforce", handleSalesforceOAuthStart, handleSalesforceOAuthCallback],
    ["google_analytics", handleGoogleAnalyticsOAuthStart, handleGoogleAnalyticsOAuthCallback],
    ["remote_mcp", handleRemoteMcpOAuthStart, handleRemoteMcpOAuthCallback],
    ["discord", handleDiscordOAuthStart, handleDiscordOAuthCallback],
  ] as const)("completes the %s authorization flow in its workspace", async (provider, start, callback) => {
    const { ws, org, headers, actor, context } = await fixture(pinned);
    const appId = "123456789012345678";
    const guild = { id: "guild", name: "Example" };
    const providerEnv = { ...context.cloudflare.env,
      SLACK_CLIENT_ID: "fixture", SLACK_CLIENT_SECRET: "fixture",
      NOTION_CLIENT_ID: "fixture", NOTION_CLIENT_SECRET: "fixture",
      SALESFORCE_CLIENT_ID: "fixture", SALESFORCE_CLIENT_SECRET: "fixture",
      GOOGLE_ANALYTICS_CLIENT_ID: "fixture", GOOGLE_ANALYTICS_CLIENT_SECRET: "fixture",
      DISCORD_CHANNEL_ENABLED: "true", DISCORD_CLIENT_ID: appId, DISCORD_CLIENT_SECRET: "fixture-client-secret-123",
      DISCORD_BRIDGE: { fetch: async (req: Request) => new URL(req.url).pathname.endsWith("/status")
        ? Response.json({ ok: true, applicationId: appId, botUserId: appId, readiness: { ready: true, reason: "ready" },
          gateway: { state: "ready", lastHeartbeatAckAt: Date.now() } })
        : Response.json({ ok: true, guild, botUserId: appId, contentMode: "mention_only", channels: [] }) },
    };
    const server = "https://mcp.example.com";
    const mcp = server + "/mcp";
    const url = new URL(origin + "/api/integrations/" + provider + "/start");
    url.searchParams.set("workspaceId", ws);
    if (provider === "remote_mcp") {
      const integration = await createWorkspaceIntegration(testEnv, ws, actor.userId, { integration_type: provider,
        name: "Remote MCP", config: { server_url: mcp, auth_type: "oauth" }, auth_method: "oauth" });
      url.searchParams.set("integration_id", integration.id);
    }
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      const target = String(input);
      if (provider === "remote_mcp") {
        if (target === mcp) return new Response(null, { status: 401, headers: {
          "WWW-Authenticate": 'Bearer resource_metadata="' + server + '/.well-known/oauth-protected-resource/mcp"' } });
        if (target.includes("oauth-protected-resource")) return Response.json({ resource: mcp, authorization_servers: [server] });
        if (target.includes("oauth-authorization-server")) return Response.json({ issuer: server,
          authorization_endpoint: server + "/authorize", token_endpoint: server + "/token", registration_endpoint: server + "/register" });
        if (target.endsWith("/register")) return Response.json({ client_id: "fixture", token_endpoint_auth_method: "none" });
      }
      if (target.startsWith("https://analyticsadmin.googleapis.com/")) return Response.json({ accountSummaries: [] });
      if (provider === "slack") return Response.json({ ok: true, access_token: "fixture", team: { id: ws, name: "Team" } });
      return Response.json({ access_token: "fixture", refresh_token: "refresh", token_type: "Bearer", guild, scope: "bot" });
    });
    const authorize = await start({ req: new Request(url, { headers }), url, env: providerEnv } as never);
    expect(authorize.status).toBe(302);
    const state = new URL(authorize.headers.get("Location")!).searchParams.get("state")!;
    expect(await readIntegrationOAuthState(bindings.SESSIONS, state)).toMatchObject({ workspace_id: ws, user_id: actor.userId });
    const returned = new URL(origin + "/api/integrations/" + provider + "/callback");
    returned.searchParams.set("code", "fixture");
    returned.searchParams.set("state", state);
    const response = await callback({ req: new Request(returned, { headers }), url: returned, env: providerEnv } as never);
    expect(response.status).toBe(302);
    const landing = new URL(response.headers.get("Location")!);
    expect(landing.searchParams.get("success"), landing.search).toBe(provider === "discord" ? "discord_installed" : provider + "_connected");
    expect(landing.searchParams.get("workspaceId")).toBe(ws);
    expect(await readIntegrationOAuthState(bindings.SESSIONS, state)).toBeNull();
    const stored = await org.getWorkspaceIntegrations(ws, await mintDoRpcCapability(bindings, "OrgDO.getWorkspaceIntegrations"));
    expect(stored).toContainEqual(expect.objectContaining({
      integration_type: provider === "discord" ? "discord_channel" : provider, credentials_encrypted: expect.stringMatching(/.+/),
    }));
  });

  it("activates and disconnects the workspace Discord channel", async () => {
    const { org, actor, id, ws, wsScope, context, form } = await fixture(pinned);
    const record = await createWorkspaceIntegration(testEnv, ws, actor.userId, {
      integration_type: "discord_channel", name: "Guild", config: { schema_version: 1,
        status: "pending_channel", application_id: "123456789012345678", guild_id: "guild", guild_name: "Guild",
        bot_user_id: "bot", message_content_mode: "full" },
    });
    const binding = { guildId: "guild", parentChannelId: "channel", integrationId: record.id, orgId: id,
      workspaceId: ws, guildName: "Guild", parentChannelName: "builds", version: 1 };
    let active = false;
    Object.assign(context.cloudflare.env, { DISCORD_CHANNEL_ENABLED: "true", DISCORD_CLIENT_ID: "123456789012345678",
      DISCORD_CLIENT_SECRET: "local-fixture-secret", DISCORD_BRIDGE: { fetch: async (request: Request) => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/channels")) return Response.json({ ok: true, guild: { id: "guild", name: "Guild" }, channels: [] });
        if (path.endsWith("/activate")) {
          active = true;
          return Response.json({ ok: true, binding, previousBinding: null, confirmationMessageIds: [] });
        }
        if (request.method === "DELETE" || path.endsWith("/release")) {
          active = false;
          return Response.json({ ok: true, released: true });
        }
        return active ? Response.json({ ok: true, binding }) : Response.json({ error: "binding_not_found" }, { status: 404 });
      } } });
    const save = (fields: Record<string, string>) => form(connections, "/connections", { ...wsScope, integrationId: record.id, ...fields });
    expect(await save({ intent: "discordListChannels" })).toHaveProperty("success", true);
    expect(await save({ intent: "discordActivateChannel", parentChannelId: "channel", securityAcknowledged: "true" })).toHaveProperty("success", true);
    const config = async () => JSON.parse((await org.getWorkspaceIntegration(ws, record.id,
      await mintDoRpcCapability(bindings, "OrgDO.getWorkspaceIntegration")))!.config);
    expect(await config()).toMatchObject({ status: "active", parent_channel_id: "channel" });
    expect(await save({ intent: "discordDisconnect" })).toHaveProperty("success", true);
    expect(await config()).toMatchObject({ status: "disconnected" });
    expect(active).toBe(false);
  });
});

it("recovers onboarding when the rendered workspace is revoked before Continue to chat", async () => {
  const { invitee, inviter, id, w1, w2, org, acceptArgs } = await inviteFixture(true);
  const { actor, context } = invitee;
  const cookie = responseCookie(await accept(acceptArgs as never));
  const loadPage = () => ({ request: new Request(origin + "/onboarding?team=1", { headers: { Cookie: cookie } }), context } as never);
  const initial = await onboarding(loadPage());
  expect(initial.workspaceId).toBe(w2);
  await createWorkspaceIntegration(testEnv, w2, inviter.userId, { integration_type: "postgresql", name: "Now private", config: {} });
  await org.setWorkspaceAccess(w1, actor.userId, "full", inviter.userId);
  await org.setWorkspaceAccess(w2, actor.userId, "none", inviter.userId);
  const post = (path: string, workspaceId: string | null) => ({
    request: new Request(origin + path, { method: "POST", headers: { Cookie: cookie, ...tabWorkspaceHeaders(id, workspaceId) } }), context,
  } as never);
  const refused = await complete(post("/api/onboarding/complete", initial.workspaceId)).catch(error => error);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toHaveProperty("code", "tab_workspace_unavailable");
  // The page reloads with the same signed cookie, which still names the revoked workspace.
  const reloaded = loadPage();
  const layout = await onboarding(reloaded);
  expect(layout.workspaceId).toBe(w1);
  expect((await welcome(reloaded)).teamContext.integrations).toEqual([]);
  const result = await complete(post("/api/onboarding/complete", layout.workspaceId));
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ success: true, redirectTo: "/chat" });
});

it("resends verification for an unverified user whose pinned workspace was revoked", async () => {
  const { actor, org, ws, headers, context } = await fixture(true);
  await org.setWorkspaceAccess(ws, actor.userId, "none", actor.userId);
  const mail = { send: vi.fn(async () => ({ messageId: "test" })) };
  Object.assign(context.cloudflare.env, { EMAIL: mail, EMAIL_FROM_ADDRESS: "verify@example.test" });
  const request = new Request(origin + "/api/auth/verify-email/send", { method: "POST", headers });
  expect((await resendVerification({ request, context } as never)).status).toBe(200);
  expect(mail.send).toHaveBeenCalledWith(expect.objectContaining({ to: actor.email }));
});

it("requires a verified addressee to accept or decline", async () => {
  const { invitee, org, id, invite, acceptArgs } = await inviteFixture(false, false);
  const layout = (headers?: HeadersInit) => invitationLayout({
    request: new Request(origin + `/invitations/${id}/${invite.id}`, { headers }), context: invitee.context,
  } as never);
  expect(await layout()).toMatchObject({ user: null, emailVerified: false });
  expect(await layout(invitee.headers)).toMatchObject({ user: { id: invitee.actor.userId }, emailVerified: false });
  const response = await accept(acceptArgs as never);
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    error: "Verify your email address before accepting this invitation.",
    code: "email_unverified",
  });
  const request = new Request(origin + `/api/orgs/${id}/invite`, {
    method: "DELETE", headers: invitee.headers, body: JSON.stringify({ invitation_id: invite.id }),
  });
  expect((await manageInvitation({ request, context: invitee.context, params: { id } } as never)).status).toBe(403);
  expect(await org.isMember(invitee.actor.userId)).toBe(false);
  expect(await org.getInvitation(invite.id)).not.toBeNull();
  await bindings.USER.getByName(invitee.actor.userId).markEmailVerified();
  expect(await layout(invitee.headers)).toMatchObject({ emailVerified: true });
});

it.each(["banned", "non-admin"])("refuses invitation administration in a %s target org", async (reason) => {
  const caller = await fixture(false);
  const target = await fixture(false);
  await target.org.addMember(caller.actor.userId, reason === "banned" ? "admin" : "member", target.owner.userId);
  if (reason === "banned") {
    await bindings.APP_KV.put(getOrgBanIdKey(target.id), JSON.stringify({ scope: "org", status: "active", target_id: target.id, purge_status: "pending" }));
  }
  const pending = await target.org.createInvitation("pending@example.test", "member", target.owner.userId);
  for (const method of ["POST", "DELETE"]) {
    const body = method === "POST" ? { email: "new@example.test" } : { invitation_id: pending.id };
    const request = new Request(origin + `/api/orgs/${target.id}/invite`, {
      method, headers: caller.headers, body: JSON.stringify(body),
    });
    const response = await manageInvitation({ request, context: caller.context, params: { id: target.id } } as never);
    expect(response.status).toBe(403);
    if (reason === "banned") expect(await response.json()).toHaveProperty("redirect", "/banned");
  }
  expect(await target.org.getInvitationByEmail("new@example.test")).toBeNull();
  expect(await target.org.getInvitation(pending.id)).not.toBeNull();
});

it("selects an accessible workspace on OAuth login when the remembered one was denied", async () => {
  const { id, org, ws, actor } = await fixture(false);
  const next = await createWorkspace(testEnv, id, "Remaining workspace", actor.userId);
  await org.setWorkspaceAccess(ws, actor.userId, "none", actor.userId);
  expect(await ensureDefaultOrgWorkspace(bindings, actor.userId, "Member")).toEqual({ orgId: id, workspaceId: next.id });
  await org.archiveWorkspaceRecord(next.id, actor.userId);
  expect(await ensureDefaultOrgWorkspace(bindings, actor.userId, "Member")).toEqual({ orgId: id, workspaceId: null });
});
