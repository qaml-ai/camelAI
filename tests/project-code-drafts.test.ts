import { afterEach, describe, expect, it, vi } from "vitest";
import { clearCodeDraft, loadCodeDraft, saveCodeDraft } from "@/lib/project-code-drafts";

const location = { workspaceId: "w", projectId: "p", path: "/src/App.tsx" };
const draft = { content: "edit", baseVersion: "v1" };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe("code drafts", () => {
  it("round trips in a scoped session key and clears the draft", () => {
    saveCodeDraft(location, draft);
    expect(JSON.parse(sessionStorage.getItem("camelai:code-draft:v1:w:p:/src/App.tsx")!)).toEqual({
      ...draft,
      savedAt: expect.any(Number),
    });
    expect(loadCodeDraft(location)).toMatchObject(draft);
    expect(loadCodeDraft({ ...location, projectId: "other" })).toBeNull();
    clearCodeDraft(location);
    expect(loadCodeDraft(location)).toBeNull();
  });
  it("caps UTF-8 bytes, including multibyte text", () => {
    saveCodeDraft(location, { ...draft, content: "é".repeat(524289) });
    expect(loadCodeDraft(location)).toBeNull();
    saveCodeDraft(location, { ...draft, content: "a".repeat(1048576) });
    expect(loadCodeDraft(location)?.content.length).toBe(1048576);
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
