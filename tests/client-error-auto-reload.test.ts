import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scheduleClientErrorReload } from "@/lib/client-error-reporting";
import { registerReloadSafetyGuard, resetReloadSafetyGuardsForTests } from "@/lib/reload-safety";

describe("scheduleClientErrorReload", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.clearAllTimers();
    resetReloadSafetyGuardsForTests();
    vi.useRealTimers();
  });

  it("does not reload on recoverable hydration mismatches (React #418)", () => {
    expect(
      scheduleClientErrorReload({
        error: new Error(
          "Minified React error #418; visit https://react.dev/errors/418?args[]=text for the full message",
        ),
      }),
    ).toBe(false);
    expect(
      scheduleClientErrorReload({
        error: new Error(
          "Hydration failed because the server rendered text didn't match the client.",
        ),
      }),
    ).toBe(false);
  });

  it("still reloads once for asset-load failures", () => {
    const chunkError = new Error("Loading chunk 42 failed.");
    chunkError.name = "ChunkLoadError";
    expect(scheduleClientErrorReload({ error: chunkError })).toBe(true);
    const timers = vi.getTimerCount();
    expect(scheduleClientErrorReload({ error: chunkError })).toBe(false);
    expect(scheduleClientErrorReload({ error: new Error("Loading chunk 43 failed.") })).toBe(false);
    expect(vi.getTimerCount()).toBe(timers);
  });

  it("leaves render failures for the error boundary without an automatic reload", () => {
    const domError = new Error(
      "Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.",
    );
    domError.name = "NotFoundError";
    const timers = vi.getTimerCount();

    expect(scheduleClientErrorReload({ error: domError })).toBe(false);
    expect(vi.getTimerCount()).toBe(timers);
  });

  it("leaves drafts and active turns alone even for a missing asset", () => {
    const error = new Error("Loading chunk 42 failed.");
    const unregister = registerReloadSafetyGuard(() => false);
    expect(scheduleClientErrorReload({ error })).toBe(false);
    unregister();
    const draft = document.createElement("textarea");
    document.body.appendChild(draft);
    try {
      draft.value = "still writing";
      expect(scheduleClientErrorReload({ error })).toBe(false);
      draft.value = "";
      expect(scheduleClientErrorReload({ error })).toBe(true);
      const guard = vi.fn(() => false);
      registerReloadSafetyGuard(guard);
      vi.advanceTimersByTime(500);
      expect(guard).toHaveBeenCalledOnce();
    } finally {
      draft.remove();
    }
  });
});
