import { TAB_ORG_HEADER, TAB_USER_HEADER, TAB_WORKSPACE_HEADER, type TabWorkspace } from "./tab-workspace";

let pin: TabWorkspace | null = null;
let tabUser: string | null = null;
let installed = false;

export function setTabWorkspace(orgId?: string | null, workspaceId?: string | null) {
  if (pin?.orgId === orgId && pin?.workspaceId === workspaceId) return;
  pin = orgId ? { orgId, workspaceId: workspaceId || null } : null;
}

export function getTabWorkspace() {
  return pin;
}

export function setTabUser(userId: string | null) {
  tabUser = userId;
}

export function getTabUser() {
  return tabUser;
}

export function installTabWorkspaceFetch() {
  if (installed) return;
  const fetch = window.fetch.bind(window);
  // React Router's fetchAndDecodeViaTurboStream calls global fetch at request
  // time for .data loaders and actions, including fetchers and revalidation.
  window.fetch = async (input, init) => {
    // Request objects can also come from another same-origin window.
    const request = typeof input === "object" && "url" in input ? input : null;
    const url = new URL(request?.url ?? input.toString(), window.location.href);
    if (url.origin !== window.location.origin) return fetch(input, init);

    if (pin || tabUser) {
      // Fetch uses init.headers in place of Request.headers when supplied.
      const headers = new Headers(init?.headers ?? request?.headers);
      if (pin) {
        if (!headers.has(TAB_ORG_HEADER)) headers.set(TAB_ORG_HEADER, pin.orgId);
        if (!headers.has(TAB_WORKSPACE_HEADER)) headers.set(TAB_WORKSPACE_HEADER, pin.workspaceId ?? "");
      }
      if (tabUser && !headers.has(TAB_USER_HEADER)) headers.set(TAB_USER_HEADER, tabUser);
      init = { ...init, headers };
    }

    const response = await fetch(input, init);
    if (!response.url || new URL(response.url).origin === url.origin) {
      const org = response.headers.get(TAB_ORG_HEADER);
      const workspace = response.headers.get(TAB_WORKSPACE_HEADER);
      if (org !== null && workspace !== null) setTabWorkspace(org, workspace);
    }
    return response;
  };
  installed = true;
}
