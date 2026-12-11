import type { Route } from "./+types/orgs";
import { requireAuthContext } from "@/lib/auth.server";
import { getUserOrgs } from "@/lib/auth-do";
import { getAuthEnv } from "@/lib/auth-helpers";
import { getEnv } from "@/lib/cloudflare.server";
import { orgSsoRequirementDenial } from "@/lib/org-entry.server";
import { ENTERPRISE_OIDC_AUTH_SOURCE } from "../../../workers/main/src/signed-session";
import { isProxyAuthSource } from "../../../workers/main/src/helpers/proxy-auth-providers";

/**
 * The user's full org list with names + archived filtering — i.e. the per-org
 * ORG.getInfo() fan-out that used to run inside getAuthContext on every page
 * load. It was the dominant auth latency (a single cold OrgDO could stall the
 * request ~1.4s), so it now lives here and is fetched lazily by the workspace
 * switcher, which is the only consumer that needs org names.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const authContext = await requireAuthContext(request, context);
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);
  const orgs = await getUserOrgs(authEnv, authContext.user.id, { d1Read: true });
  const isOrgScopedSession =
    authContext.session.auth_source === ENTERPRISE_OIDC_AUTH_SOURCE ||
    isProxyAuthSource(authContext.session.auth_source);
  if (isOrgScopedSession) {
    return { orgs: orgs.filter((org) => org.org_id === authContext.session.org_id) };
  }
  return {
    orgs: await Promise.all(orgs.map(async (org) => {
      if (org.org_id === authContext.session.org_id) return org;
      const denial = await orgSsoRequirementDenial(request, env, authContext.session, org.org_id);
      return denial
        ? { ...org, last_workspace_id: null, sso_login_url: denial.headers.get("Location") }
        : org;
    })),
  };
}
