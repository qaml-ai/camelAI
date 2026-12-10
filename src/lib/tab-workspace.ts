import { isRouteErrorResponse, type HeadersFunction } from "react-router";

export const TAB_ORG_HEADER = "X-Camel-Org";
export const TAB_WORKSPACE_HEADER = "X-Camel-Workspace";
export const TAB_USER_HEADER = "X-Camel-User";

export interface TabWorkspace {
  orgId: string;
  workspaceId: string | null;
}

export function tabWorkspaceHeaders(orgId: string, workspaceId: string | null) {
  // An explicit switch into an org with no workspaces retains an org-only pin.
  return { [TAB_ORG_HEADER]: orgId, [TAB_WORKSPACE_HEADER]: workspaceId ?? "" };
}

export const tabWorkspaceActionHeaders: HeadersFunction = ({ parentHeaders, actionHeaders }) => {
  const headers = new Headers(parentHeaders);
  for (const name of [TAB_ORG_HEADER, TAB_WORKSPACE_HEADER]) {
    const value = actionHeaders.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
};

function isTabConflict(error: unknown, code: string): boolean {
  if (!isRouteErrorResponse(error) || error.status !== 409) return false;
  const data: unknown =
    typeof error.data === "string"
      ? (() => {
          try {
            return JSON.parse(error.data);
          } catch {
            return null;
          }
        })()
      : error.data;
  return (
    !!data &&
    typeof data === "object" &&
    (data as { code?: unknown }).code === code
  );
}

/** The server refused a write because this tab's workspace is no longer available (409). */
export function isTabWorkspaceUnavailable(error: unknown): boolean {
  return isTabConflict(error, "tab_workspace_unavailable");
}

export function isTabUserChanged(error: unknown): boolean {
  return isTabConflict(error, "tab_user_changed");
}
