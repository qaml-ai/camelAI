// Models links predate tab landings. Their workspace is the org admin's editing target.
function isModelWorkspaceSelection(url: URL) {
  return /^\/settings\/organization\/models(?:\.data)?\/?$/.test(url.pathname) && url.searchParams.get("scope") === "ws";
}

export function isLegacyModelWorkspaceSelection(url: URL) {
  return isModelWorkspaceSelection(url) && !url.searchParams.has("modelWorkspaceId") && url.searchParams.has("workspaceId");
}

export function workspaceLandingDestination(location: URL, switching = false): string | null {
  const url = new URL(location);
  if (/^\/chat(?:\/|$)/.test(url.pathname)) {
    return switching ? "/chat" : null;
  }
  if (switching && isModelWorkspaceSelection(url)) {
    url.searchParams.delete("scope");
    url.searchParams.delete("modelWorkspaceId");
  } else if (!url.searchParams.has("workspaceId")) {
    return null;
  } else if (isLegacyModelWorkspaceSelection(url)) {
    url.searchParams.set("modelWorkspaceId", url.searchParams.get("workspaceId")!);
  }
  url.searchParams.delete("workspaceId");
  return url.pathname + url.search + url.hash;
}

export function chatGroupHref(threadId: string | undefined | null, groupId?: string | null, workspaceId?: string | null) {
  const path = threadId ? `/chat/${encodeURIComponent(threadId)}` : "/chat";
  const params = new URLSearchParams();
  if (groupId) params.set("group", groupId);
  if (workspaceId) params.set("workspaceId", workspaceId);
  return params.size ? path + "?" + params : path;
}
