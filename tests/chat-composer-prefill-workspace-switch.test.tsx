import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Chat from "@/components/Chat";
import { useComposerPrefill } from "@/hooks/use-composer-prefill";
import { loadDraft, writeDraft } from "@/hooks/use-draft-persistence";
import { stageComposerPrefill } from "@/lib/composer-prefill.client";

vi.mock("react-router", async (importOriginal) => {
  const router = await importOriginal<typeof import("react-router")>();
  const idle = { state: "idle", load: vi.fn(), submit: vi.fn(), revalidate: vi.fn() };
  return {
    ...router,
    useFetcher: () => idle,
    useNavigation: () => idle,
    useRevalidator: () => idle,
    useSubmit: () => idle.submit,
  };
});

vi.mock("@/hooks/use-auth-data", () => ({
  useAuthData: () => ({ user: null, currentOrg: null, currentWorkspace: null, orgs: [] }),
  useOptionalAuthData: () => null,
}));

function Harness({ workspaceId, locationKey }: { workspaceId: string; locationKey: string }) {
  const composerPrefill = useComposerPrefill(workspaceId, locationKey);
  return <Chat workspaceId={workspaceId} initialWelcomeInput={composerPrefill} />;
}

function ChatRoute({ children }: { children: ReactNode }) {
  return <MemoryRouter initialEntries={["/chat"]}>{children}</MemoryRouter>;
}

describe("new-chat composer prefill", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("restores and preserves B's draft when switching from prefilled A on /chat", () => {
    writeDraft("ws-b", null, "B's draft", []);
    stageComposerPrefill("/goal ", "ws-a");
    const { rerender } = render(<Harness workspaceId="ws-a" locationKey="k1" />, { wrapper: ChatRoute });
    expect(screen.getByRole("textbox")).toHaveValue("/goal ");

    rerender(<Harness workspaceId="ws-b" locationKey="k1" />);
    expect(screen.getByRole("textbox")).toHaveValue("B's draft");
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(loadDraft("ws-b", null)?.text).toBe("B's draft");

    // Give A a distinguishable draft so replaying the handoff cannot pass as a restore.
    writeDraft("ws-a", null, "Updated A draft", []);
    rerender(<Harness workspaceId="ws-a" locationKey="k1" />);
    expect(screen.getByRole("textbox")).toHaveValue("Updated A draft");
    expect(sessionStorage.getItem("camelai:composer-prefill")).toBeNull();
  });

  it("keeps the staged workspace's existing draft through autosave", () => {
    writeDraft("ws-a", null, "A's draft", []);
    stageComposerPrefill("/goal ", "ws-a");
    render(<Harness workspaceId="ws-a" locationKey="k1" />, { wrapper: ChatRoute });

    expect(screen.getByRole("textbox")).toHaveValue("A's draft");
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(loadDraft("ws-a", null)?.text).toBe("A's draft");
  });

  it("consumes A's handoff without filling B's empty composer", () => {
    stageComposerPrefill("/goal ", "ws-a");
    render(<Harness workspaceId="ws-b" locationKey="k1" />, { wrapper: ChatRoute });

    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(sessionStorage.getItem("camelai:composer-prefill")).toBeNull();
  });
});
