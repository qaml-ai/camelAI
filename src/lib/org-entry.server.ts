import type { AuthEnv, SessionData } from "./auth-helpers";
import { retryTransientDurableObjectRead } from "./do-rpc-retry.server";
import { isOrgBanned } from "../../workers/main/src/ban-list";
import { requireProxyMappedOrg } from "../../workers/main/src/helpers/proxy-auth-providers";
import { checkOrgSsoRequirement, getSafeSsoRedirect, type OrgSsoSession } from "../../workers/main/src/org-sso";

type OrgEnv = Pick<AuthEnv, "ORG">;
type EntryEnv = Pick<AuthEnv, "ORG" | "APP_KV">;
type EntrySession = Pick<SessionData, "user_id" | "org_id"> & OrgSsoSession;

export async function orgSsoRequirementDenial(
  request: Request, env: OrgEnv, session: OrgSsoSession | null, orgId: string, returnTo?: string,
): Promise<Response | null> {
  if (await checkOrgSsoRequirement(env, session, orgId) === "allowed") return null;
  const org = await retryTransientDurableObjectRead("OrgDO.getInfo", () =>
    env.ORG.get(env.ORG.idFromName(orgId)).getInfo());
  return orgSsoRequiredResponse(request, org?.slug, returnTo);
}

export function orgSsoRequiredResponse(request: Request, orgSlug?: string, returnTo?: string): Response {
  const url = new URL(request.url);
  const documentRead = ["GET", "HEAD"].includes(request.method) &&
    !/^\/(?:api|auth|mcp)(?:\/|$)/.test(url.pathname);
  const destination = getSafeSsoRedirect(returnTo ??
    (documentRead ? url.pathname.replace(/\.data$/, "") + url.search : "/"));
  const redirect = orgSlug
    ? `/sso/${encodeURIComponent(orgSlug)}?redirect=${encodeURIComponent(destination)}`
    : null;
  return Response.json({
    error: "Sign in with this organization's SSO provider to continue.",
    code: "org_sso_required",
    redirect,
  }, { status: 403, headers: { "Cache-Control": "no-store", ...(redirect ? { Location: redirect } : {}) } });
}

export function orgSsoNavigationDenial(request: Request, denial: Response): Response {
  const location = denial.headers.get("Location");
  if (location?.startsWith("/sso/") &&
      ["GET", "HEAD"].includes(request.method) &&
      !/^\/(?:api|auth|mcp)(?:\/|$)/.test(new URL(request.url).pathname)) {
    // A React Router client navigation also needs a document request to its SSO loader.
    return new Response(null, {
      status: 302,
      headers: { Location: location, "X-Remix-Reload-Document": "true", "Cache-Control": "no-store" },
    });
  }
  return denial;
}

async function isActiveOrg(env: OrgEnv, orgId: string) {
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const info = await retryTransientDurableObjectRead("OrgDO.getInfo", () => org.getInfo());
  return !!info && !info.archived;
}

export function getActiveOrgMember(env: OrgEnv, userId: string, orgId: string) {
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  return retryTransientDurableObjectRead("OrgDO.getActiveOrgMember", () => org.getActiveOrgMember(userId));
}

export async function isOrgMember(env: OrgEnv, userId: string, orgId: string) {
  return Boolean(await getActiveOrgMember(env, userId, orgId));
}

/**
 * Private-app admission requires current membership in an active org that is not banned.
 * The ban record is read directly: session invalidation at ban time is best-effort.
 */
export async function isAdmittedOrgMember(env: EntryEnv, userId: string, orgId: string): Promise<boolean> {
  if (!orgId) return false;
  // The dispatcher deploys before the main Worker, so it cannot rely on the newer getActiveOrgMember RPC.
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const [active, member, ban] = await Promise.all([
    isActiveOrg(env, orgId),
    retryTransientDurableObjectRead("OrgDO.isMember", () => org.isMember(userId)),
    isOrgBanned(env.APP_KV, { orgId }),
  ]);
  return active && member && !ban;
}

/** Admission to an org, including the checks that precede an invitation creating membership. */
async function checkOrgEntry(
  request: Request, env: EntryEnv, session: EntrySession, orgId: string, orgAvailable: boolean | Promise<boolean>,
  returnTo?: string,
): Promise<Response | null> {
  if (!orgId) return Response.json({ error: "Organization required" }, { status: 403 });
  const [available, ban, mapping] = await Promise.all([
    orgAvailable,
    isOrgBanned(env.APP_KV, { orgId }),
    orgId !== session.org_id ? requireProxyMappedOrg(request, env, session, orgId) : null,
  ]);
  if (mapping) return mapping;
  if (!available) return Response.json({ error: "Organization unavailable" }, { status: 403 });
  if (ban) return Response.json({ error: "This organization has been blocked.", redirect: "/banned" },
    { status: 403, headers: { Location: "/banned" } });
  return orgSsoRequirementDenial(request, env, session, orgId, returnTo);
}

export function orgEntryBeforeMembershipDenial(request: Request, env: EntryEnv, session: EntrySession, orgId: string) {
  return checkOrgEntry(request, env, session, orgId, !!orgId && isActiveOrg(env, orgId));
}

export function orgEntryDenial(
  request: Request, env: EntryEnv, session: EntrySession, orgId: string,
  orgAvailable: boolean | Promise<boolean> = !!orgId && isOrgMember(env, session.user_id, orgId),
  returnTo?: string,
) {
  return checkOrgEntry(request, env, session, orgId, orgAvailable, returnTo);
}
