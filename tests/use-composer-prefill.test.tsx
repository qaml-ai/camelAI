import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComposerPrefill } from "@/hooks/use-composer-prefill";
import { draftKey } from "@/hooks/use-draft-persistence";
import { stageComposerPrefill } from "@/lib/composer-prefill.client";

vi.mock("@/hooks/use-auth-data", () => ({
  useAuthData: () => ({ user: { id: "user-1" } }),
}));

function Probe({ workspaceId, locationKey, seen }: { workspaceId: string; locationKey: string; seen: Array<string | null> }) {
  seen.push(useComposerPrefill(workspaceId, locationKey));
  return null;
}

function saveDraft(workspaceId: string, text: string) {
  window.localStorage.setItem(
    draftKey("user-1", workspaceId, null),
    JSON.stringify({ text, attachments: [], savedAt: Date.now() }),
  );
}

describe("useComposerPrefill", () => {
  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it("hands the staged text to the composer for one commit, then drops it", () => {
    stageComposerPrefill("/goal ", "ws-a");
    const seen: Array<string | null> = [];
    const { rerender } = render(<Probe workspaceId="ws-a" locationKey="k1" seen={seen} />);
    expect(seen).toContain("/goal ");
    expect(seen.at(-1)).toBeNull();
    expect(window.sessionStorage.length).toBe(0);

    // A later re-render or workspace switch never brings it back.
    seen.length = 0;
    rerender(<Probe workspaceId="ws-b" locationKey="k1" seen={seen} />);
    rerender(<Probe workspaceId="ws-a" locationKey="k2" seen={seen} />);
    expect(seen.every((value) => value === null)).toBe(true);
  });

  it("only applies in the workspace it was staged in", () => {
    stageComposerPrefill("/goal ", "ws-a");
    const seen: Array<string | null> = [];
    render(<Probe workspaceId="ws-b" locationKey="k1" seen={seen} />);
    expect(seen.every((value) => value === null)).toBe(true);
    expect(window.sessionStorage.length).toBe(0);
  });

  it("never applies over a saved new-chat draft", () => {
    saveDraft("ws-a", "A's draft");
    stageComposerPrefill("/goal ", "ws-a");
    const seen: Array<string | null> = [];
    render(<Probe workspaceId="ws-a" locationKey="k1" seen={seen} />);
    expect(seen.every((value) => value === null)).toBe(true);
    expect(window.sessionStorage.length).toBe(0);
  });
});
