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

function hasMembership(env: OrgEnv, userId: string, orgId: string) {
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  return retryTransientDurableObjectRead("OrgDO.isMember", () => org.isMember(userId));
}

export async function isOrgMember(env: OrgEnv, userId: string, orgId: string) {
  const [active, member] = await Promise.all([isActiveOrg(env, orgId), hasMembership(env, userId, orgId)]);
  return active && member;
}

/** Admission to an org, including the checks that precede an invitation creating membership. */
async function checkOrgEntry(
  request: Request, env: EntryEnv, session: EntrySession, orgId: string, membership: "existing" | "joining",
): Promise<Response | null> {
  if (!orgId) return Response.json({ error: "Organization required" }, { status: 403 });
  const [available, ban, mapping] = await Promise.all([
    membership === "existing" ? isOrgMember(env, session.user_id, orgId) : isActiveOrg(env, orgId),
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
  return checkOrgEntry(request, env, session, orgId, "joining");
}

export function orgEntryDenial(request: Request, env: EntryEnv, session: EntrySession, orgId: string) {
  return checkOrgEntry(request, env, session, orgId, "existing");
}
