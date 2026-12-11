import { safeRedirectPath } from "./safe-redirect";

export function navigateToRequiredOrgSso(data: { code?: string; redirect?: string | null } | null): boolean {
  if (data?.code !== "org_sso_required") return false;
  const location = safeRedirectPath(data.redirect);
  if (!location.startsWith("/sso/")) return false;
  window.location.assign(location);
  return true;
}
