import type { WorkspaceAccessLevel } from "@/types";
import type { AuthEnv, SessionData } from "./auth-helpers";
import { TAB_ORG_HEADER, TAB_WORKSPACE_HEADER } from "./tab-workspace";
import { retryTransientDurableObjectRead } from "./do-rpc-retry.server";
import { isOrgBanned } from "../../workers/main/src/ban-list";
import { requireProxyMappedOrg } from "../../workers/main/src/helpers/proxy-auth-providers";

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

type WorkspaceAuthBindings = Pick<AuthEnv, "ORG" | "APP_KV">;

// The Request key scopes cached OrgDO reads to one request; an override must also match all three ids.
const workspaceAccessCache = new WeakMap<Request, {
  orgId: string;
  workspaceId: string;
  userId: string;
  access: Promise<WorkspaceAccessLevel>;
}>();

export function readRequestWorkspaceAccess(
  request: Request,
  env: Pick<AuthEnv, "ORG">,
  orgId: string,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceAccessLevel> {
  const cached = workspaceAccessCache.get(request);
  if (cached && cached.orgId === orgId && cached.workspaceId === workspaceId && cached.userId === userId) {
    return cached.access;
  }
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const access = Promise.all([
    retryTransientDurableObjectRead("OrgDO.isMember", () => org.isMember(userId)),
    retryTransientDurableObjectRead("OrgDO.getWorkspaceAccessContext", () =>
      org.getWorkspaceAccessContext(workspaceId, userId)),
  ]).then(([member, result]) => {
    const workspace = result.workspace;
    return member && workspace?.id === workspaceId && workspace.org_id === orgId && !workspace.archived
      ? result.access : "none";
  });
  workspaceAccessCache.set(request, { orgId, workspaceId, userId, access });
  return access;
}

export async function canSelectTabWorkspace(
  request: Request,
  env: WorkspaceAuthBindings,
  session: SessionData,
  orgId: string,
  workspaceId: string,
): Promise<boolean> {
  const crossOrg = orgId !== session.org_id;
  const [access, denial, ban] = await Promise.all([
    readRequestWorkspaceAccess(request, env, orgId, workspaceId, session.user_id),
    crossOrg ? requireProxyMappedOrg(request, env, session, orgId) : null,
    crossOrg ? isOrgBanned(env.APP_KV, { orgId }) : null,
  ]);
  if (denial?.status === 503) throw denial;
  if (denial || access === "none") return false;
  if (ban) throw new Response(null, { status: 302, headers: { Location: "/banned" } });
  return true;
}

/** Apply only after authenticating the cookie. The original session retains
 * the browser default. Explicit native targets (e.g. OAuth starts) fail closed. */
export async function resolveTabWorkspace(
  request: Request,
  env: WorkspaceAuthBindings,
  session: SessionData,
  explicitTarget?: { orgId: string | null; workspaceId: string },
): Promise<SessionData> {
  const pin = explicitTarget ?? requestTabWorkspace(request);
  if (!pin) return session;
  const { orgId, workspaceId } = pin;
  if (orgId && workspaceId) {
    if (!explicitTarget && orgId === session.org_id && workspaceId === session.workspace_id) return session;
    if (await canSelectTabWorkspace(request, env, session, orgId, workspaceId)) {
      return { ...session, org_id: orgId, workspace_id: workspaceId };
    }
  }
  if (!explicitTarget && (request.method === "GET" || request.method === "HEAD")) return session;
  throw tabWorkspaceUnavailable();
}
