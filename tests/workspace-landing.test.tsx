import { act, render, waitFor } from "@testing-library/react";
import { startTransition, Suspense, use, useEffect } from "react";
import { createBrowserRouter, createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { useTabWorkspaceFromLoader } from "@/hooks/use-tab-workspace";
import { getTabUser, getTabWorkspace, setTabUser, setTabWorkspace } from "@/lib/tab-workspace.client";
import { workspaceLandingDestination } from "@/lib/workspace-location";
import InviteLayout from "@/routes/_invite";

const loaderData = { workspaceId: "workspace-A" };
function Landing() {
  useTabWorkspaceFromLoader(loaderData, "org", loaderData.workspaceId, "user-A");
  return null;
}
afterEach(() => {
  setTabWorkspace(null);
  setTabUser(null);
  window.history.replaceState(null, "", "/");
});

it("consumes an OAuth landing after installing its pin and preserves history state, hash and the other parameters", async () => {
  window.history.replaceState({ usr: { fromDiscord: true }, idx: 7, key: "landing" }, "", "/connections?workspaceId=workspace-A&provider=discord#connected");
  const router = createBrowserRouter([{ path: "/connections", Component: Landing }]);
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(window.location.search).toBe("?provider=discord"));
  expect(getTabWorkspace()).toEqual({ orgId: "org", workspaceId: "workspace-A" });
  expect(getTabUser()).toBe("user-A");
  expect(router.state.location).toMatchObject({ hash: "#connected", state: { fromDiscord: true } });
  expect(window.history.state.idx).toBe(7);
  router.dispose();
});

it("retains chat location on hydration and clears the old target when switching", () => {
  const chat = new URL("https://camelai.test/chat/t?group=g&workspaceId=A");
  expect(workspaceLandingDestination(chat)).toBeNull();
  expect(workspaceLandingDestination(chat, true)).toBe("/chat");
  const models = new URL("https://camelai.test/settings/organization/models?scope=ws&workspaceId=B");
  expect(workspaceLandingDestination(models)).toBe("/settings/organization/models?scope=ws&modelWorkspaceId=B");
  models.searchParams.set("modelWorkspaceId", "editing");
  expect(workspaceLandingDestination(models)).toBe("/settings/organization/models?scope=ws&modelWorkspaceId=editing");
  expect(workspaceLandingDestination(models, true)).toBe("/settings/organization/models");
});

it("keeps the committed user pinned while a workspace loader render suspends", async () => {
  const pending = Promise.withResolvers<void>();
  function Account({ userId }: { userId: string }) {
    useTabWorkspaceFromLoader({ userId }, "org", userId + "-workspace", userId);
    if (userId === "second") use(pending.promise);
    return <span>{userId}</span>;
  }
  const page = (userId: string) => (
    <MemoryRouter><Suspense fallback={null}><Account userId={userId} /></Suspense></MemoryRouter>
  );
  const view = render(page("first"));
  await act(async () => startTransition(() => view.rerender(page("second"))));
  expect(getTabWorkspace()?.workspaceId).toBe("second-workspace");
  expect(view.getByText("first")).toBeInTheDocument();
  expect(getTabUser()).toBe("first");
  await act(async () => pending.resolve());
  expect(view.getByText("second")).toBeInTheDocument();
  expect(getTabUser()).toBe("second");
});

it.each(["invitee", null])("pins the invitation layout's rendered user (%s) before child passive effects", userId => {
  setTabUser("previous-user");
  setTabWorkspace("org-A", "workspace-A");
  const observePin = vi.fn();
  function Child() {
    useEffect(() => { observePin(getTabUser()); }, []);
    return null;
  }
  const router = createMemoryRouter([{
    id: "invite", Component: InviteLayout,
    children: [{ index: true, Component: Child }],
  }], { hydrationData: { loaderData: { invite: { user: userId && { id: userId } } } } });
  render(<RouterProvider router={router} />);
  expect(observePin).toHaveBeenCalledWith(userId);
  expect(getTabWorkspace()).toEqual({ orgId: "org-A", workspaceId: "workspace-A" });
  router.dispose();
});
