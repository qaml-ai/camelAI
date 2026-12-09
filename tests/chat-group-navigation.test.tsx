import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { ChatTabBar } from "@/components/chat-tab-bar";
import ChatPage from "@/routes/_app.chat.$id";

vi.mock("@/lib/wait-until", () => ({}));
vi.mock("@/lib/runtime-threads.server", () => ({}));
vi.mock("@/lib/auth-do.server", () => ({}));
vi.mock("@/lib/chat-do.server", () => ({}));
vi.mock("@/lib/chat-history.server", () => ({}));
vi.mock("@/lib/chat-groups.server", () => ({}));
vi.mock("@/lib/mention-sources.server", () => ({}));
vi.mock("@/components/Chat", () => ({ default: () => null }));
vi.mock("@/lib/mark-thread-viewed.client", () => ({ markThreadViewed: vi.fn() }));
vi.mock("@/hooks/use-chat-groups", () => ({ useChatGroups: () => ({ groups: [], markThreadIdle: vi.fn() }) }));
vi.mock("@/hooks/use-chat-thread-snapshots", () => ({ useChatThreadSnapshots: () => ({ getSnapshot: () => null }) }));
vi.mock("@/components/chat-tab-bar", () => ({
  ChatTabBar: (props: ComponentProps<typeof ChatTabBar>) => <>
    <button onClick={() => props.onSelectTab?.("two")}>Select</button>
    <button onClick={() => props.onCloseTab("one")}>Close</button>
    <button onClick={() => props.onReopenClosedTab("three")}>Reopen</button>
    <button onClick={props.onNewTab}>New</button>
  </>,
}));

afterEach(() => vi.unstubAllGlobals());

it.each([["Select", "/chat/two"], ["Close", "/chat/two"], ["Reopen", "/chat/three"], ["New", "/chat"]])(
  "%s keeps the group and workspace in the address used on refresh", async (button, path) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    const router = createMemoryRouter([
      { path: "/chat/:id", Component: ChatPage, loader: ({ params }) => ({
        threadId: params.id, workspaceId: "remote", activeGroupId: "g", threadModel: "sonnet",
        activeChatGroup: { id: "g", open_threads: [{ id: "one" }, { id: "two" }], closed_threads: [{ id: "three" }] },
        chatData: { messages: [], todos: [], previewTabs: [], activeTabId: null },
      }) }, { path: "/chat", element: <div /> },
    ], { initialEntries: ["/chat/one?group=g&workspaceId=remote"] });
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByRole("button", { name: button }));
    await waitFor(() => expect(router.state.location.pathname).toBe(path));
    expect(router.state.location.search).toBe("?group=g&workspaceId=remote");
    router.dispose();
  });
