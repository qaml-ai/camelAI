import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TAB_ORG_HEADER, TAB_USER_HEADER, TAB_WORKSPACE_HEADER, tabWorkspaceHeaders } from "@/lib/tab-workspace";

const nativeFetch = vi.fn<typeof fetch>();
let client: typeof import("@/lib/tab-workspace.client");

beforeEach(async () => {
  vi.resetModules();
  nativeFetch.mockReset().mockResolvedValue(new Response());
  vi.stubGlobal("fetch", nativeFetch);
  client = await import("@/lib/tab-workspace.client");
  client.installTabWorkspaceFetch();
});

afterEach(() => vi.unstubAllGlobals());

describe("tab workspace fetch", () => {
  it("pins same-origin relative and URL inputs and installs only once", async () => {
    const installed = window.fetch;
    client.installTabWorkspaceFetch();
    expect(window.fetch).toBe(installed);
    await fetch("/unscoped");
    expect(nativeFetch).toHaveBeenLastCalledWith("/unscoped", undefined);
    client.setTabWorkspace("org", "ws");
    for (const input of ["./chat.data", new URL("/settings.data", location.href)]) {
      await fetch(input);
      const headers = new Headers(nativeFetch.mock.lastCall?.[1]?.headers);
      expect(headers.get(TAB_ORG_HEADER)).toBe("org");
      expect(headers.get(TAB_WORKSPACE_HEADER)).toBe("ws");
      expect(headers.has(TAB_USER_HEADER)).toBe(false);
    }
  });

  it("leaves a cross-origin request and its response untouched", async () => {
    client.setTabWorkspace("org", "ws");
    client.setTabUser("rendered");
    const response = new Response(null, { headers: tabWorkspaceHeaders("other", "other") });
    nativeFetch.mockResolvedValue(response);
    const input = new Request("https://outside.test/path");
    const init = { headers: [["custom", "value"]] as [string, string][] };
    expect(await fetch(input, init)).toBe(response);
    expect(nativeFetch).toHaveBeenCalledWith(input, init);
    expect(client.getTabWorkspace()).toEqual({ orgId: "org", workspaceId: "ws" });
  });

  it("sends the rendered user without a workspace and never adopts a response's user", async () => {
    client.setTabUser("rendered");
    nativeFetch.mockResolvedValue(new Response(null, { headers: { [TAB_USER_HEADER]: "other" } }));
    await fetch("/settings.data", { method: "POST" });
    expect(new Headers(nativeFetch.mock.lastCall?.[1]?.headers).get(TAB_USER_HEADER)).toBe("rendered");
    expect(client.getTabUser()).toBe("rendered");

    const explicit = new Request(new URL("/settings.data", location.href), { headers: { [TAB_USER_HEADER]: "explicit" } });
    await fetch(explicit);
    expect(new Headers(nativeFetch.mock.lastCall?.[1]?.headers).get(TAB_USER_HEADER)).toBe("explicit");
    client.setTabUser(null);
    await fetch("/after-logout");
    expect(nativeFetch).toHaveBeenLastCalledWith("/after-logout", undefined);
    expect(client.getTabUser()).toBeNull();
  });

  it("preserves Request headers, including existing pins, and respects init overrides", async () => {
    client.setTabWorkspace("org", "ws");
    const input = new Request(new URL("/action", location.href), {
      method: "POST", body: "payload", headers: { "X-Request": "yes", [TAB_ORG_HEADER]: "chosen" },
    });
    await fetch(input);
    let headers = new Headers(nativeFetch.mock.lastCall?.[1]?.headers);
    expect(headers.get(TAB_ORG_HEADER)).toBe("chosen");
    expect(headers.get(TAB_WORKSPACE_HEADER)).toBe("ws");
    expect(headers.get("X-Request")).toBe("yes");
    expect(input.headers.has(TAB_WORKSPACE_HEADER)).toBe(false);
    for (const initHeaders of [
      new Headers({ [TAB_WORKSPACE_HEADER]: "custom" }),
      { [TAB_WORKSPACE_HEADER]: "custom" },
      [[TAB_WORKSPACE_HEADER, "custom"]] as [string, string][],
    ]) {
      await fetch(input, { headers: initHeaders });
      headers = new Headers(nativeFetch.mock.lastCall?.[1]?.headers);
      expect(headers.has("X-Request")).toBe(false);
      expect(headers.get(TAB_ORG_HEADER)).toBe("org");
      expect(headers.get(TAB_WORKSPACE_HEADER)).toBe("custom");
    }
    expect(await input.text()).toBe("payload");
  });

  it("adopts a complete directive before the redirect follow-up and keeps an organization without a workspace", async () => {
    client.setTabWorkspace("old", "before");
    nativeFetch.mockResolvedValueOnce(new Response(null, { status: 202, headers: tabWorkspaceHeaders("new", "after") }));
    await fetch("/chat/thread.data");
    nativeFetch.mockResolvedValueOnce(new Response(null, { headers: { [TAB_ORG_HEADER]: "partial" } }));
    await fetch("/chat/thread.data");
    expect(new Headers(nativeFetch.mock.lastCall?.[1]?.headers).get(TAB_WORKSPACE_HEADER)).toBe("after");
    expect(client.getTabWorkspace()).toEqual({ orgId: "new", workspaceId: "after" });
    nativeFetch.mockResolvedValueOnce(new Response(null, { headers: tabWorkspaceHeaders("empty-org", null) }));
    await fetch("/switch");
    expect(client.getTabWorkspace()).toEqual({ orgId: "empty-org", workspaceId: null });
    await fetch("/settings/organization/workspaces");
    const orgOnly = new Headers(nativeFetch.mock.lastCall?.[1]?.headers);
    expect(orgOnly.get(TAB_ORG_HEADER)).toBe("empty-org");
    expect(orgOnly.get(TAB_WORKSPACE_HEADER)).toBe("");
  });
});
