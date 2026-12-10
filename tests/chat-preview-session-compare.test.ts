import { describe, expect, it } from "vitest";
import {
  changedPreviewTargets, initPreview, reducePreview, type SavedPreview,
} from "@/components/chat-preview/preview-session-compare";
import type { PreviewTarget } from "@/types";
import type { PreviewOperation } from "../workers/main/src/chat-thread/preview-state";

const app = (scriptName: string) => ({ kind: "app", scriptName, isPublic: false } as const);
const [a, b, c, d] = ["a", "b", "c", "d"].map(app);
function saved(version: number, tabs: PreviewTarget[], activeTabId = "app:a"): SavedPreview {
  return { previewVersion: version, preview: { tabs, activeTabId } };
}
const initial = initPreview(saved(2, [a, b, c], "app:b"), "ws", "t");

describe("a mounted preview session", () => {
  it("keeps this tab's selection and iframe when another tab selects", () => {
    const next = reducePreview(initial, { type: "broadcast", saved: saved(3, [a, b, c]) });
    expect(next.session.activeTabId).toBe("app:b");
    expect(changedPreviewTargets(initial.session.tabs, next.session.tabs)).toEqual([]);
    const runEnd = reducePreview(next, { type: "runEnd", saved: {
      ...saved(4, [a, b, c]), agentAdditions: { "app:a": 2 },
    } });
    expect(runEnd.session.activeTabId).toBe("app:b");
    expect(runEnd.appRefresh).toBeNull();
  });
  it("falls back to the next surviving neighbor, then the previous one", () => {
    const next = reducePreview(initial, { type: "broadcast", saved: saved(3, [a, c]) });
    expect(next.session.activeTabId).toBe("app:c");
    expect(reducePreview(next, { type: "broadcast", saved: saved(4, [a]) }).session.activeTabId).toBe("app:a");
  });
  it.each([false, true])("focuses and refreshes the newest agent app at run end (previously closed: %s)", closed => {
    const state = closed ? reducePreview(initial, { type: "broadcast", saved: saved(3, [b, c]) }) : initial;
    const snapshot = { ...saved(6, [a, b, c, d], "app:d"), agentAdditions: { "app:a": 5, "app:c": 4 } };
    const next = reducePreview(state, { type: "runEnd", saved: snapshot });
    expect(next.session.activeTabId).toBe("app:a");
    expect(next.appRefresh).toEqual({ tabId: "app:a", version: 5 });
    expect(reducePreview(next, { type: "runEnd", saved: snapshot })).toBe(next);
    const peer = reducePreview(next, { type: "runEnd", saved: { ...snapshot, previewVersion: 7 } });
    expect(peer.appRefresh).toBe(next.appRefresh);
    expect(peer.session.activeTabId).toBe("app:a");
  });
  it("compares the target's payload, independent of activation, order and new ids", () => {
    const changed = { ...a, isPublic: true };
    expect(changedPreviewTargets([a, b], [{ ...b }, d, changed])).toEqual([changed]);
  });
  it("applies a peer's close when the loader seed arrives before its broadcast", () => {
    const closed = saved(3, [{ ...a }, { ...c }]);
    const next = reducePreview(initial, { type: "seed", saved: closed });
    expect(next.session).toEqual({ tabs: [a, c], activeTabId: "app:c" });
    expect(changedPreviewTargets(initial.session.tabs, next.session.tabs)).toEqual([]);
    expect(next.appRefresh).toBeNull();
    expect(reducePreview(next, { type: "broadcast", saved: closed })).toBe(next);
    expect(reducePreview(next, { type: "seed", saved: saved(3, [a, b, c]) })).toBe(next);
  });
  it("reconciles additions, removals and changed targets while preserving the local selection", () => {
    const changed = { ...a, isPublic: true };
    const next = reducePreview(initial, { type: "seed", saved: saved(5, [changed, { ...b }, d], "app:d") });
    expect(next.session).toEqual({ tabs: [changed, b, d], activeTabId: "app:b" });
    expect(changedPreviewTargets(initial.session.tabs, next.session.tabs)).toEqual([changed]);
    for (const type of ["seed", "broadcast", "runEnd", "read"] as const) {
      expect(reducePreview(next, { type, saved: saved(4, [a]) })).toBe(next);
    }
  });
  it("replays outstanding clicks over a newer broadcast and ignores stale acknowledgements", () => {
    const open: PreviewOperation = { op: "open", target: d, activate: true };
    const close: PreviewOperation = { op: "close", tabId: "app:a" };
    let state = reducePreview(initial, { type: "optimistic", operation: open });
    state = reducePreview(state, { type: "optimistic", operation: close });
    state = reducePreview(state, { type: "broadcast", saved: saved(4, [a, b, c, d, app("peer")]) });
    state = reducePreview(state, { type: "ack", operation: open, saved: saved(3, [a, b, c, d]) });
    expect(state.session).toEqual({ tabs: [b, c, d, app("peer")], activeTabId: "app:d" });
    expect(state.version).toBe(4);
  });
});
