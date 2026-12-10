/** Selection that a full-page checkout navigation would otherwise lose. */
type Selection = { projectId: string; createdAt: string; path: string; tabId?: string };
const key = "camelai:code-checkout";

export function rememberCodeCheckout(returnTo: string, userId: string | undefined, workspaceId: string, selection: Selection) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ returnTo, userId, workspaceId, selection }));
  } catch {
    // Checkout still works with browser storage disabled.
  }
}

/** Only an actual subscription checkout can restore a code selection on return. */
export function startCodeCheckout(returnTo: string | undefined) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (saved && saved.returnTo === returnTo) {
      sessionStorage.setItem(key, JSON.stringify({ ...saved, started: true }));
    }
  } catch {
    // The selected file is optional.
  }
}

export function clearCodeCheckout() {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Storage may be disabled.
  }
}

export function readCodeCheckout(location: { pathname: string; search: string; hash: string }, userId: string | undefined, workspaceId: string): Selection | null {
  // Server render: the selection lives in this tab's session storage.
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(location.search);
  const status = params.get("checkout");
  if (status !== "success" && status !== "cancelled") return null;
  params.delete("checkout");
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!saved?.started || saved.userId !== userId || saved.workspaceId !== workspaceId) return null;
    const target = new URL(saved.returnTo, window.location.origin);
    target.searchParams.delete("checkout");
    if (target.pathname !== location.pathname || target.hash !== location.hash || target.searchParams.toString() !== params.toString()) return null;
    return typeof saved.selection?.path === "string" ? saved.selection : null;
  } catch {
    return null;
  }
}
