import { render, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { announceAccountChange, useAnnounceRenderedAccount, useReloadOnAccountChange } from "@/lib/account-sync.client";
import { getTabUser, setTabUser, setTabWorkspace } from "@/lib/tab-workspace.client";
import InviteLayout from "@/routes/_invite";
import OnboardingRoute from "@/routes/_onboarding";

const peers = new Set<Channel>();
class Channel extends EventTarget {
  constructor(readonly name: string) {
    super();
    peers.add(this);
  }
  postMessage(data: unknown) {
    for (const peer of peers) {
      if (peer !== this && peer.name === this.name) peer.dispatchEvent(new MessageEvent("message", { data }));
    }
  }
}

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", Channel);
});

afterEach(() => {
  setTabUser(null);
  setTabWorkspace(null);
  vi.unstubAllGlobals();
});

it("reloads only on another tab's account change and retains the rendered user until reload", () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { ...window.location, reload });
  setTabUser("rendered-user");
  const { unmount } = renderHook(useReloadOnAccountChange);
  const otherTab = new Channel("camelai:account");
  const received = vi.fn();
  otherTab.addEventListener("message", received);
  announceAccountChange();
  expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: { type: "account-changed" } }));
  otherTab.postMessage({ type: "unrelated" });
  expect(reload).not.toHaveBeenCalled();

  otherTab.postMessage({ type: "account-changed" });
  expect(reload).toHaveBeenCalledOnce();
  expect(getTabUser()).toBe("rendered-user");
  unmount();
  otherTab.postMessage({ type: "account-changed" });
  expect(reload).toHaveBeenCalledOnce();
  peers.delete(otherTab);
});

it("announces a document sign-in only when the stored account changes, after storing the new user", () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  const otherTab = new Channel("camelai:account");
  const received = vi.fn(() => stored.get("camelai:last-account"));
  otherTab.addEventListener("message", received);
  const first = renderHook(() => useAnnounceRenderedAccount("first"));
  first.unmount();
  expect(stored.get("camelai:last-account")).toBe("first");
  const { rerender } = renderHook(useAnnounceRenderedAccount, { initialProps: "first" });
  expect(received).not.toHaveBeenCalled();
  rerender("second");
  expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: { type: "account-changed" } }));
  expect(received).toHaveReturnedWith("second");
  peers.delete(otherTab);
});

it.each([
  ["invitation", InviteLayout, { user: { id: "second" } }, "second"],
  ["signed-out invitation", InviteLayout, { user: null }, null],
  ["onboarding", OnboardingRoute, { userId: "second", teamMode: true }, "second"],
] as const)("syncs the account on a direct %s landing", (_name, Component, data, userId) => {
  const reload = vi.fn();
  vi.stubGlobal("location", { ...window.location, reload });
  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { getItem: () => "first", setItem });
  const otherTab = new Channel("camelai:account");
  const received = vi.fn();
  otherTab.addEventListener("message", received);
  const router = createMemoryRouter([{ id: "layout", path: "/", Component }], {
    hydrationData: { loaderData: { layout: data } },
  });
  render(createElement(RouterProvider, { router }));
  if (userId) {
    expect(setItem).toHaveBeenCalledWith("camelai:last-account", userId);
    expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: { type: "account-changed" } }));
  } else {
    expect(setItem).not.toHaveBeenCalled();
    expect(received).not.toHaveBeenCalled();
  }
  otherTab.postMessage({ type: "account-changed" });
  expect(reload).toHaveBeenCalledOnce();
  peers.delete(otherTab);
  router.dispose();
});

it("can render the account when local storage is unavailable", () => {
  vi.stubGlobal("localStorage", { getItem: () => { throw new DOMException("Unavailable", "SecurityError"); } });
  expect(() => renderHook(() => useAnnounceRenderedAccount("first"))).not.toThrow();
});

it("supports browsers without BroadcastChannel", () => {
  vi.stubGlobal("BroadcastChannel", undefined);
  const { unmount } = renderHook(useReloadOnAccountChange);
  expect(announceAccountChange).not.toThrow();
  unmount();
});
