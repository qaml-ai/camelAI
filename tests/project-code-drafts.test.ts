import { buildApplyEditsDraft, buildChangeRequestDraft } from "@/lib/project-code";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAllCodeDrafts, clearCodeDraft, codeDraftEpoch, loadCodeDraft, onCodeDraftsCleared, saveCodeDraft } from "@/lib/project-code-drafts";

const location = { userId: "user", workspaceId: "w", projectId: "p", createdAt: "2026-10-01", path: "/src/App.tsx" };
const draft = { content: "edit", baseVersion: "v1" };
const marker = "camelai:code-drafts:cleared-at";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.localStorage.removeItem(marker);
});

describe("composer change requests", () => {
  const target = { projectName: "Demo", path: "/src/App.tsx" };
  it("names the file and app or project and leaves the caret after the space", () => {
    expect(buildChangeRequestDraft(target)).toBe("Change \`src/App.tsx\` in the Demo project: ");
    expect(buildChangeRequestDraft({ ...target, path: "/a\nb", appName: "demo" })).toBe("Change \`a[U+000A]b\` in demo: ");
  });

  it("includes unified hunks without file headers and preserves header-like content", () => {
    const draft = buildApplyEditsDraft({ ...target, appName: "demo", saved: "-- old\n", edited: "++ new\n" });
    expect(draft).toBe("Make these changes to \`src/App.tsx\` in demo:\n\n\`\`\`diff\n@@ -1,1 +1,1 @@\n--- old\n+++ new\n\`\`\`");
  });

  it("omits oversized diffs", () => {
    expect(buildApplyEditsDraft({ ...target, saved: "", edited: "x".repeat(8000) })).toBe("Make these changes to \`src/App.tsx\` in the Demo project:");
  });
});

describe("code drafts", () => {
  it("round trips in a scoped session key and clears the draft", () => {
    saveCodeDraft(location, draft);
    expect(JSON.parse(sessionStorage.getItem("camelai:code-draft:v3:user:w:p:2026-10-01:/src/App.tsx")!)).toEqual({
      ...draft,
      savedAt: expect.any(Number),
    });
    expect(loadCodeDraft(location)).toMatchObject(draft);
    expect(loadCodeDraft({ ...location, projectId: "other" })).toBeNull();
    clearCodeDraft(location);
    expect(loadCodeDraft(location)).toBeNull();
  });
  it("purges legacy and other users' drafts on load and preserves unrelated storage", () => {
    sessionStorage.setItem("unrelated", "value");
    sessionStorage.setItem("camelai:code-draft:v2:w:p:2026-10-01:/src/App.tsx", JSON.stringify(draft));
    saveCodeDraft({ ...location, userId: "user2" }, draft);
    saveCodeDraft(location, draft);
    expect(loadCodeDraft(location)).toMatchObject(draft);
    expect(Object.keys(sessionStorage).sort()).toEqual([
      "camelai:code-draft:v3:user:w:p:2026-10-01:/src/App.tsx", "unrelated",
    ]);
  });
  it("invalidates scheduled writes even if they run after storage has been cleared", () => {
    const before = codeDraftEpoch();
    saveCodeDraft(location, draft);
    clearAllCodeDrafts();
    expect(Number(localStorage.getItem(marker))).toBeGreaterThan(0);
    saveCodeDraft(location, draft, before);
    expect(sessionStorage.length).toBe(0);
    saveCodeDraft(location, draft);
    expect(loadCodeDraft(location)).toMatchObject(draft);
  });
  it.each(["load", "flush", "storage event"])("drops stored and pending drafts on the first %s after a missed broadcast", action => {
    clearAllCodeDrafts();
    saveCodeDraft(location, draft);
    const before = codeDraftEpoch();
    const cleared = vi.fn();
    const unsubscribe = onCodeDraftsCleared(cleared);
    try {
      const value = String(Number(localStorage.getItem(marker)) + 1);
      localStorage.setItem(marker, value); // Another tab logged out while this one was suspended.
      if (action === "load") expect(loadCodeDraft(location)).toBeNull();
      if (action === "flush") saveCodeDraft(location, draft, before);
      if (action === "storage event") window.dispatchEvent(new StorageEvent("storage", { key: marker, newValue: value }));
      expect(cleared).toHaveBeenCalledOnce();
      expect(codeDraftEpoch()).toBe(before + 1);
      saveCodeDraft(location, draft, before);
      expect(sessionStorage.length).toBe(0);
      saveCodeDraft(location, draft);
      expect(loadCodeDraft(location)).toMatchObject(draft);
    } finally {
      unsubscribe();
    }
  });
  it("discards pre-logout session storage on a fresh document after visiting another origin", async () => {
    clearAllCodeDrafts();
    saveCodeDraft(location, draft);
    localStorage.setItem(marker, String(Number(localStorage.getItem(marker)) + 1));
    vi.stubGlobal("BroadcastChannel", undefined);
    vi.resetModules();
    const reloaded = await import("@/lib/project-code-drafts");
    expect(reloaded.loadCodeDraft(location)).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });
  it("isolates drafts across project recreation with the same id and path", () => {
    saveCodeDraft(location, draft);
    const replacement = { ...location, createdAt: "2026-12-09" };
    expect(loadCodeDraft(replacement)).toBeNull();
    clearCodeDraft(replacement);
    expect(loadCodeDraft(location)).toMatchObject(draft);
  });
  it("caps UTF-8 bytes, including multibyte text", () => {
    saveCodeDraft(location, { ...draft, content: "é".repeat(524289) });
    expect(loadCodeDraft(location)).toBeNull();
    saveCodeDraft(location, { ...draft, content: "a".repeat(1048576) });
    expect(loadCodeDraft(location)?.content.length).toBe(1048576);
  });
  it("clears local data when BroadcastChannel and session storage are unavailable", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    vi.resetModules();
    const isolated = await import("@/lib/project-code-drafts");
    isolated.saveCodeDraft(location, draft);
    isolated.clearAllCodeDrafts();
    expect(sessionStorage.length).toBe(0);
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => { throw new Error("blocked"); });
    const epoch = isolated.codeDraftEpoch();
    isolated.clearAllCodeDrafts();
    expect(isolated.codeDraftEpoch()).toBe(epoch + 1);
    expect(isolated.loadCodeDraft(location)).toBeNull();
  });
  it("works without window and with blocked storage", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    saveCodeDraft(location, draft);
    vi.stubGlobal("window", undefined);
    expect(loadCodeDraft(location)).toBeNull();
    saveCodeDraft(location, draft);
    clearCodeDraft(location);
  });
});
