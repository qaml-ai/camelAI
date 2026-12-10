import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { announceAccountChange, useAnnounceRenderedAccount, useReloadOnAccountChange } from "@/lib/account-sync.client";
import { getTabUser, setTabUser } from "@/lib/tab-workspace.client";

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
