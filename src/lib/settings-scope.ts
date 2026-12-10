import { data } from "react-router";
import { TAB_USER_HEADER } from "./tab-workspace";

type EffectiveScope = { orgId: string; workspaceId?: string | null };

function field(body: unknown, key: string): unknown {
  if (!body || typeof body !== "object") return undefined;
  // A native Request can produce FormData from a different JS realm.
  if ("get" in body && typeof body.get === "function") return body.get(key);
  return (body as Record<string, unknown>)[key];
}

export function staleUserResponse(request: Request, body: unknown, userId: string) {
  if (request.headers.get(TAB_USER_HEADER) || field(body, "scopeUserId") === userId) return null;
  return staleScope();
}

export function staleScopeResponse(body: unknown, scope: EffectiveScope) {
  if (scope.orgId && field(body, "scopeOrgId") === scope.orgId &&
      (!("workspaceId" in scope) || (scope.workspaceId && field(body, "scopeWorkspaceId") === scope.workspaceId))) {
    return null;
  }
  return staleScope();
}

function staleScope() {
  return data({
    error: "Not saved. This page is out of date. Reload it and try again.",
    code: "stale_scope",
  }, { status: 409 });
}
