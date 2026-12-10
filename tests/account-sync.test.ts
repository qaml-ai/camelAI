import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { announceAccountChange, useReloadOnAccountChange } from "@/lib/account-sync.client";
import { getTabUser, setTabUser } from "@/lib/tab-workspace.client";

afterEach(() => {
  setTabUser(null);
  vi.unstubAllGlobals();
});

it("reloads only on another tab's account change and retains the rendered user until reload", () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { ...window.location, reload });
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
  vi.stubGlobal("BroadcastChannel", Channel);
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
});

it("supports browsers without BroadcastChannel", () => {
  vi.stubGlobal("BroadcastChannel", undefined);
  const { unmount } = renderHook(useReloadOnAccountChange);
  expect(announceAccountChange).not.toThrow();
  unmount();
});
