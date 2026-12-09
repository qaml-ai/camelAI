import type { AuthEnv, SessionData } from "./auth-helpers";
import { retryTransientDurableObjectRead } from "./do-rpc-retry.server";
import { isOrgBanned } from "../../workers/main/src/ban-list";
import { requireProxyMappedOrg } from "../../workers/main/src/helpers/proxy-auth-providers";

export async function isOrgMember(env: Pick<AuthEnv, "ORG">, userId: string, orgId: string) {
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const [info, member] = await Promise.all([
    retryTransientDurableObjectRead("OrgDO.getInfo", () => org.getInfo()),
    retryTransientDurableObjectRead("OrgDO.isMember", () => org.isMember(userId)),
  ]);
  return !!info && !info.archived && member;
}

/** Return a denial that both native routes and React Router can deliver directly. */
export async function orgEntryDenial(
  request: Request, env: Pick<AuthEnv, "ORG" | "APP_KV">, session: SessionData, orgId: string,
): Promise<Response | null> {
  if (!orgId) return Response.json({ error: "Organization required" }, { status: 403 });
  const [activeMember, ban, mapping] = await Promise.all([
    isOrgMember(env, session.user_id, orgId),
    isOrgBanned(env.APP_KV, { orgId }),
    orgId !== session.org_id ? requireProxyMappedOrg(request, env, session, orgId) : null,
  ]);
  if (mapping) return mapping;
  if (!activeMember) {
    return Response.json({ error: "Organization unavailable" }, { status: 403 });
  }
  if (ban) return Response.json({ error: "This organization has been blocked.", redirect: "/banned" },
    { status: 403, headers: { Location: "/banned" } });
  return null;
}
