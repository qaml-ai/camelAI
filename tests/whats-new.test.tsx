import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WhatsNewDialog } from "@/components/whats-new-dialog";
import { WHATS_NEW_SETTLE_MS, WhatsNewHost } from "@/components/whats-new-host";
import { ANNOUNCEMENTS, type SelectedAnnouncement } from "@/lib/announcements";
import { consumeComposerPrefill } from "@/lib/composer-prefill.client";

vi.mock("@/components/wave-ribbon", () => ({ WaveRibbon: () => null }));

const reportClientEvent = vi.fn();
vi.mock("@/lib/client-error-reporting", () => ({
  reportClientEvent: (...args: unknown[]) => reportClientEvent(...args),
}));

const announcement = ANNOUNCEMENTS[0];

function selected(featureIds: string[]): SelectedAnnouncement {
  return { id: announcement.id, featureIds };
}

let posts: Array<{ id: string; userId: string }> = [];
let gets = 0;
let serverAnnouncement: SelectedAnnouncement | null = null;

function installFetch() {
  posts = [];
  gets = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("/api/announcements");
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true });
      }
      gets += 1;
      return Response.json({ announcement: serverAnnouncement });
    }),
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

function renderHost() {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <>
            <WhatsNewHost userId="user-1" workspaceId="ws-a" />
            <LocationProbe />
          </>
        ),
      },
    ],
    { initialEntries: ["/chat/thread-1"] },
  );
  return render(<RouterProvider router={router} />);
}

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(WHATS_NEW_SETTLE_MS + 50);
  });
}

function events(): string[] {
  return reportClientEvent.mock.calls.map(([input]) => (input as { event: string }).event);
}

describe("WhatsNewDialog", () => {
  it("renders the title, intro, the given features with their actions, and the quiet note", () => {
    const features = announcement.features.filter((feature) => feature.id !== "goals");
    render(
      <WhatsNewDialog
        open
        announcement={announcement}
        features={features}
        onDismiss={vi.fn()}
        onAction={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: announcement.title });
    expect(dialog).toHaveAttribute("data-announcement-dialog");
    expect(screen.getByText(announcement.intro)).toBeInTheDocument();
    for (const feature of features) {
      expect(screen.getByText(feature.title)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: feature.action.label })).toBeInTheDocument();
    }
    expect(screen.queryByText("Goals")).not.toBeInTheDocument();
    if (announcement.note) expect(screen.getByText(announcement.note.text)).toBeInTheDocument();
    // Focus lands on the dialog itself, so a stray Enter never navigates away.
    expect(dialog).toHaveFocus();
  });

  it("reports how it was dismissed", () => {
    const onDismiss = vi.fn();
    const { rerender } = render(
      <WhatsNewDialog open announcement={announcement} features={announcement.features} onDismiss={onDismiss} onAction={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(onDismiss).toHaveBeenLastCalledWith("done");

    rerender(<WhatsNewDialog open={false} announcement={announcement} features={announcement.features} onDismiss={onDismiss} onAction={vi.fn()} />);
    rerender(<WhatsNewDialog open announcement={announcement} features={announcement.features} onDismiss={onDismiss} onAction={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onDismiss).toHaveBeenLastCalledWith("escape");

    rerender(<WhatsNewDialog open={false} announcement={announcement} features={announcement.features} onDismiss={onDismiss} onAction={vi.fn()} />);
    rerender(<WhatsNewDialog open announcement={announcement} features={announcement.features} onDismiss={onDismiss} onAction={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onDismiss).toHaveBeenLastCalledWith("close");
  });
});

describe("WhatsNewHost", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    reportClientEvent.mockClear();
    window.sessionStorage.clear();
    serverAnnouncement = selected(["skills", "goals"]);
    installFetch();
  });

  afterEach(() => {
    cleanup();
    for (const node of document.body.querySelectorAll("[data-test-other-dialog]")) node.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows only after the page settles, with only the features the server allows", async () => {
    serverAnnouncement = selected(["skills"]);
    renderHost();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WHATS_NEW_SETTLE_MS - 100);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(gets).toBe(0);

    await settle();
    expect(screen.getByRole("dialog", { name: announcement.title })).toBeInTheDocument();
    expect(screen.getByText("Skills", { selector: "p" })).toBeInTheDocument();
    expect(screen.queryByText("Goals")).not.toBeInTheDocument();
    expect(events()).toEqual(["whats_new_shown"]);
    expect(posts).toEqual([]);
  });

  it("asks the server at show time: a dismissal on another device during the settle delay wins", async () => {
    renderHost();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WHATS_NEW_SETTLE_MS - 100);
    });
    serverAnnouncement = null; // dismissed on another device meanwhile
    await settle();
    expect(gets).toBe(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(events()).toEqual([]);
  });

  it("a tab that was hidden when the announcement was eligible asks again once it is shown", async () => {
    let visibility: DocumentVisibilityState = "hidden";
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    try {
      renderHost();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(gets).toBe(0);

      serverAnnouncement = null; // dismissed on another device while this tab sat in the background
      await act(async () => {
        visibility = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await settle();
      expect(gets).toBe(1);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
      if (descriptor) expect(document.visibilityState).toBe("visible");
    }
  });

  it("shows nothing when the server has nothing for this user", async () => {
    serverAnnouncement = null;
    renderHost();
    await settle();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(events()).toEqual([]);
  });

  it("never stacks: skips this load when another dialog is already open", async () => {
    const other = document.createElement("div");
    other.setAttribute("role", "dialog");
    other.setAttribute("data-state", "open");
    other.setAttribute("data-test-other-dialog", "");
    document.body.appendChild(other);

    renderHost();
    await settle();
    expect(screen.queryByRole("dialog", { name: announcement.title })).not.toBeInTheDocument();
    expect(events()).toEqual(["whats_new_skipped"]);
    expect(posts).toEqual([]);
  });

  it("never stacks: steps aside unseen when another dialog opens on top", async () => {
    renderHost();
    await settle();
    expect(screen.getByRole("dialog", { name: announcement.title })).toBeInTheDocument();

    const other = document.createElement("div");
    other.setAttribute("role", "alertdialog");
    other.setAttribute("data-state", "open");
    other.setAttribute("data-test-other-dialog", "");
    await act(async () => {
      document.body.appendChild(other);
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(null)));
    });
    expect(screen.queryByRole("dialog", { name: announcement.title })).not.toBeInTheDocument();
    expect(events()).toEqual(["whats_new_shown", "whats_new_yielded"]);
    expect(posts).toEqual([]);
  });

  it("marks it seen when dismissed", async () => {
    renderHost();
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    });
    expect(posts).toEqual([{ id: announcement.id, userId: "user-1" }]);
    expect(events()).toEqual(["whats_new_shown", "whats_new_dismissed"]);
    expect(reportClientEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: "announcement", status: "done", message: announcement.id }),
    );
  });

  it.each([200, 409])("waits for the dismissal response and only broadcasts a saved change (HTTP %i)", async status => {
    const postMessage = vi.fn();
    vi.stubGlobal("BroadcastChannel", class {
      postMessage = postMessage;
      close() {}
    });
    renderHost();
    await settle();
    const response = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(response.promise);
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(postMessage).not.toHaveBeenCalled();

    await act(async () => response.resolve(new Response(null, { status })));
    if (status === 200) {
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "seen", id: announcement.id, userId: "user-1" });
    } else {
      expect(postMessage).not.toHaveBeenCalled();
      expect(events()).toContain("whats_new_mark_seen_failed");
    }
  });

  it("marks it seen and navigates when an action is clicked", async () => {
    renderHost();
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Skills" }));
    });
    expect(posts).toEqual([{ id: announcement.id, userId: "user-1" }]);
    expect(screen.getByTestId("location")).toHaveTextContent("/settings/workspace/skills");
    expect(reportClientEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ event: "whats_new_action", status: "skills" }),
    );
    expect(screen.queryByRole("dialog", { name: announcement.title })).not.toBeInTheDocument();
  });

  it("puts /goal in a new chat's composer", async () => {
    renderHost();
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try /goal" }));
    });
    expect(posts).toEqual([{ id: announcement.id, userId: "user-1" }]);
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/chat$/);
    // Staged for the workspace it was clicked in, and no other.
    expect(consumeComposerPrefill("ws-a")).toBe("/goal ");
  });
});
