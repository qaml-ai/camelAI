import type { AuthEnv, SessionData } from "./auth-helpers";
import { retryTransientDurableObjectRead } from "./do-rpc-retry.server";
import { isOrgBanned } from "../../workers/main/src/ban-list";
import { requireProxyMappedOrg } from "../../workers/main/src/helpers/proxy-auth-providers";

type OrgEnv = Pick<AuthEnv, "ORG">;
type EntryEnv = Pick<AuthEnv, "ORG" | "APP_KV">;
type EntrySession = Pick<SessionData, "user_id" | "org_id" | "auth_source" | "user_email">;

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
  return null;
}

export function orgEntryBeforeMembershipDenial(request: Request, env: EntryEnv, session: EntrySession, orgId: string) {
  return checkOrgEntry(request, env, session, orgId, !!orgId && isActiveOrg(env, orgId));
}

export function orgEntryDenial(
  request: Request, env: EntryEnv, session: EntrySession, orgId: string,
  orgAvailable: boolean | Promise<boolean> = !!orgId && isOrgMember(env, session.user_id, orgId),
) {
  return checkOrgEntry(request, env, session, orgId, orgAvailable);
}
