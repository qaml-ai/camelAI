import { data } from "react-router";

type EffectiveScope = { orgId: string; workspaceId?: string | null };

export function staleScopeResponse(body: unknown, scope: EffectiveScope) {
  function field(key: string): unknown {
    if (!body || typeof body !== "object") return undefined;
    // A native Request can produce FormData from a different JS realm.
    if ("get" in body && typeof body.get === "function") return body.get(key);
    return (body as Record<string, unknown>)[key];
  }
  if (scope.orgId && field("scopeOrgId") === scope.orgId &&
      (!("workspaceId" in scope) || (scope.workspaceId && field("scopeWorkspaceId") === scope.workspaceId))) {
    return null;
  }
  return data({
    error: "Not saved. This page is out of date. Reload it and try again.",
    code: "stale_scope",
  }, { status: 409 });
}
