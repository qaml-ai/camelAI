import { getWorkspaceOrgId } from "./workspace-org.server";
import type { OrgWorkspaceAccessContext } from "../../workers/main/src/identity/org-do";
import type { AuthEnv, OrgThread, SessionData } from "./auth-helpers";
import { isLegacyModelWorkspaceSelection } from "./workspace-location";
import { TAB_ORG_HEADER, TAB_USER_HEADER, TAB_WORKSPACE_HEADER } from "./tab-workspace";
import { retryTransientDurableObjectRead } from "./do-rpc-retry.server";
import { orgEntryDenial, orgSsoNavigationDenial } from "./org-entry.server";

export function requestTabWorkspace(request: Request) {
  const orgId = request.headers.get(TAB_ORG_HEADER);
  const workspaceId = request.headers.get(TAB_WORKSPACE_HEADER);
  return orgId === null && workspaceId === null ? null : { orgId, workspaceId };
}

export function tabWorkspaceUnavailable() {
  return Response.json({
    error: "This tab's workspace is no longer available to you. Reload the page to continue.",
    code: "tab_workspace_unavailable",
  }, { status: 409, headers: { "Cache-Control": "no-store" } });
}

export function tabUserChanged() {
  return Response.json({
    error: "You're signed in to a different account in another tab. Your change wasn't saved. Reload to continue.",
    code: "tab_user_changed",
  }, { status: 409, headers: { "Cache-Control": "no-store" } });
}

export function assertTabUser(request: Request, userId: string) {
  if (request.method === "GET" || request.method === "HEAD") return;
  const renderedUser = request.headers.get(TAB_USER_HEADER);
  if (renderedUser && renderedUser !== userId) throw tabUserChanged();
}

type WorkspaceAuthBindings = Pick<AuthEnv, "ORG" | "APP_KV" | "WORKSPACE" | "USER" | "APP_DB">;

async function canEnterPinnedOrg(
  request: Request, env: WorkspaceAuthBindings, session: SessionData, orgId: string,
  orgAvailable?: Promise<boolean>,
): Promise<boolean> {
  const denial = await orgEntryDenial(request, env, session, orgId, orgAvailable);
  if (denial?.status === 503) throw denial;
  if (denial?.headers.get("Location") === "/banned" && ["GET", "HEAD"].includes(request.method)) {
    throw new Response(null, { status: 302, headers: { Location: "/banned" } });
  }
  if (denial?.headers.get("Location")?.startsWith("/sso/")) {
    throw orgSsoNavigationDenial(request, denial);
  }
  return !denial;
}

// The Request key scopes cached OrgDO reads to one request; an override must also match all three ids.
const workspaceAccessCache = new WeakMap<Request, {
  orgId: string;
  workspaceId: string;
  userId: string;
  access: Promise<OrgWorkspaceAccessContext>;
}>();

export function readRequestWorkspaceAccess(
  request: Request | undefined,
  env: Pick<AuthEnv, "ORG">,
  orgId: string,
  workspaceId: string,
  userId: string,
) {
  const cached = request && workspaceAccessCache.get(request);
  if (cached && cached.orgId === orgId && cached.workspaceId === workspaceId && cached.userId === userId) {
    return cached.access;
  }
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const access = retryTransientDurableObjectRead("OrgDO.getWorkspaceAccessContext", () =>
    org.getWorkspaceAccessContext(workspaceId, userId)).then(result => {
      const { workspace } = result;
      if (!workspace || workspace.id !== workspaceId || workspace.org_id !== orgId || workspace.archived) {
        return { ...result, workspace: null, access: "none" as const };
      }
      return result;
    });
  if (request) workspaceAccessCache.set(request, { orgId, workspaceId, userId, access });
  return access;
}

export async function canSelectTabWorkspace(
  request: Request,
  env: WorkspaceAuthBindings,
  session: SessionData,
  orgId: string,
  workspaceId: string,
): Promise<boolean> {
  const workspace = readRequestWorkspaceAccess(request, env, orgId, workspaceId, session.user_id);
  const allowed = await canEnterPinnedOrg(request, env, session, orgId, workspace.then(result => result.orgAccess === "member"));
  return allowed && (await workspace).access !== "none";
}

const threadCache = new WeakMap<Request, Map<string, { id: string; thread: Promise<OrgThread | null> }>>();

export function readRequestThread(request: Request | undefined, env: Pick<AuthEnv, "ORG">, orgId: string, id: string) {
  const byOrg = request && threadCache.get(request);
  const cached = byOrg?.get(orgId);
  if (cached?.id === id) return cached.thread;

  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const thread = retryTransientDurableObjectRead("OrgDO.getThread", () => org.getThread(id));
  if (request) {
    const entries = byOrg ?? new Map();
    entries.set(orgId, { id, thread });
    threadCache.set(request, entries);
  }
  return thread;
}

/** Apply only after authenticating the cookie. The original session retains
 * the browser default. Explicit native targets (e.g. OAuth starts) fail closed. */
export async function resolveTabWorkspace(
  request: Request,
  env: WorkspaceAuthBindings,
  session: SessionData,
  explicitTarget?: { orgId: string | null; workspaceId: string },
): Promise<SessionData> {
  const url = new URL(request.url);
  const pin = explicitTarget ?? requestTabWorkspace(request);
  let effective = session;
  if (pin) {
    const { orgId, workspaceId } = pin;
    const allowed = orgId && (workspaceId
      ? await canSelectTabWorkspace(request, env, session, orgId, workspaceId)
      : !explicitTarget && workspaceId === "" && await canEnterPinnedOrg(request, env, session, orgId));
    if (orgId && allowed) {
      effective = { ...session, org_id: orgId, workspace_id: workspaceId || null };
    } else if (explicitTarget || !["GET", "HEAD"].includes(request.method)) {
      throw tabWorkspaceUnavailable();
    }
  } else if (!/^\/(?:api|auth|mcp)(?:\/|$)/.test(url.pathname) && url.searchParams.has("workspaceId") &&
      !isLegacyModelWorkspaceSelection(url)) {
    // Cross-site POSTs do not carry our SameSite=Lax session cookie. Honoring
    // a URL-named target adds no CSRF exposure, and the target is access-checked.
    const workspaceId = url.searchParams.get("workspaceId")!;
    const orgId = workspaceId && await getWorkspaceOrgId(env, workspaceId);
    if (orgId && await canSelectTabWorkspace(request, env, session, orgId, workspaceId)) {
      effective = { ...session, org_id: orgId, workspace_id: workspaceId };
    } else if (!["GET", "HEAD"].includes(request.method)) {
      throw tabWorkspaceUnavailable();
    }
  }

  const match = /^\/chat\/([^/]+?)\/?(?:\.data)?$/.exec(url.pathname);
  if (!match || explicitTarget) return effective;
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return effective;
  }
  const thread = await readRequestThread(request, env, effective.org_id, id);
  if (thread) {
    if (thread.workspace_id !== effective.workspace_id &&
        await canSelectTabWorkspace(request, env, session, effective.org_id, thread.workspace_id)) {
      return { ...effective, workspace_id: thread.workspace_id };
    }
    return effective;
  }

  const groupId = url.searchParams.get("group")?.trim();
  if (groupId) {
    const user = env.USER.get(env.USER.idFromName(session.user_id));
    const group = await retryTransientDurableObjectRead("UserDO.getChatGroup", () => user.getChatGroup(groupId))
      .catch(() => {
        console.warn("[auth] chat group lookup failed", { groupId, threadId: id, orgId: effective.org_id });
        return null;
      });
    if (group && group.org_id !== effective.org_id &&
        (await readRequestThread(request, env, group.org_id, id))?.workspace_id === group.workspace_id &&
        await canSelectTabWorkspace(request, env, session, group.org_id, group.workspace_id)) {
      return { ...session, org_id: group.org_id, workspace_id: group.workspace_id };
    }
  }
  return effective;
}
