import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Chat from "@/components/Chat";
import { useComposerPrefill } from "@/hooks/use-composer-prefill";
import { loadDraft, writeDraft } from "@/hooks/use-draft-persistence";
import { stageComposerPrefill } from "@/lib/composer-prefill.client";
import { setTabWorkspace } from "@/lib/tab-workspace.client";

const { submit, auth } = vi.hoisted(() => ({
  submit: vi.fn(),
  auth: { user: { id: "user-1" }, currentOrg: { id: "org-a" }, currentWorkspace: null, orgs: [] },
}));

vi.mock("react-router", async (importOriginal) => {
  const router = await importOriginal<typeof import("react-router")>();
  const idle = { state: "idle", load: vi.fn(), submit: vi.fn(), revalidate: vi.fn() };
  return {
    ...router,
    useFetcher: () => idle,
    useNavigation: () => idle,
    useRevalidator: () => idle,
    useSubmit: () => submit,
  };
});

vi.mock("@/hooks/use-auth-data", () => ({
  useAuthData: () => auth,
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
    auth.user.id = "user-1";
    submit.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    setTabWorkspace(null);
  });

  it.each(["ws-a", "ws-b"])("restores a rejected submission to its rendered scope when viewing %s", workspaceId => {
    const { rerender } = render(<Chat workspaceId="ws-a" />, { wrapper: ChatRoute });
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: "My unsent message" } });
    setTabWorkspace("org-b", "ws-b");
    fireEvent.keyDown(composer, { key: "Enter" });

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      intent: "createThreadAndStart",
      scopeOrgId: "org-a",
      scopeWorkspaceId: "ws-a",
      firstMessage: "My unsent message",
    }), { method: "post", action: "/chat" });
    expect(composer).toHaveValue("");

    const error = "Not saved. This page is out of date. Reload it and try again.";
    rerender(<Chat workspaceId={workspaceId} initialError={error} newChatActionError={error} />);
    expect(screen.getByText(error)).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue(workspaceId === "ws-a" ? "My unsent message" : "");
    expect(loadDraft("user-1", "ws-a", null)?.text).toBe("My unsent message");
    expect(loadDraft("user-1", "ws-b", null)).toBeNull();
  });

  it("does not carry pending composer edits into another account in the same workspace", () => {
    const { rerender } = render(<Chat workspaceId="ws-a" />, { wrapper: ChatRoute });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Alice's draft" } });
    auth.user.id = "user-2";
    rerender(<Chat workspaceId="ws-a" />);
    expect(screen.getByRole("textbox")).toHaveValue("");
    act(() => vi.advanceTimersByTime(500));
    expect(loadDraft("user-2", "ws-a", null)).toBeNull();
    expect(loadDraft("user-1", "ws-a", null)?.text).toBe("Alice's draft");
  });

  it("restores and preserves B's draft when switching from prefilled A on /chat", () => {
    writeDraft("user-1", "ws-b", null, "B's draft", []);
    stageComposerPrefill("/goal ", "ws-a");
    const { rerender } = render(<Harness workspaceId="ws-a" locationKey="k1" />, { wrapper: ChatRoute });
    expect(screen.getByRole("textbox")).toHaveValue("/goal ");

    rerender(<Harness workspaceId="ws-b" locationKey="k1" />);
    expect(screen.getByRole("textbox")).toHaveValue("B's draft");
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(loadDraft("user-1", "ws-b", null)?.text).toBe("B's draft");

    // Give A a distinguishable draft so replaying the handoff cannot pass as a restore.
    writeDraft("user-1", "ws-a", null, "Updated A draft", []);
    rerender(<Harness workspaceId="ws-a" locationKey="k1" />);
    expect(screen.getByRole("textbox")).toHaveValue("Updated A draft");
    expect(sessionStorage.getItem("camelai:composer-prefill")).toBeNull();
  });

  it("keeps the staged workspace's existing draft through autosave", () => {
    writeDraft("user-1", "ws-a", null, "A's draft", []);
    stageComposerPrefill("/goal ", "ws-a");
    render(<Harness workspaceId="ws-a" locationKey="k1" />, { wrapper: ChatRoute });

    expect(screen.getByRole("textbox")).toHaveValue("A's draft");
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(loadDraft("user-1", "ws-a", null)?.text).toBe("A's draft");
  });

  it("consumes A's handoff without filling B's empty composer", () => {
    stageComposerPrefill("/goal ", "ws-a");
    render(<Harness workspaceId="ws-b" locationKey="k1" />, { wrapper: ChatRoute });

    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(sessionStorage.getItem("camelai:composer-prefill")).toBeNull();
  });
});
