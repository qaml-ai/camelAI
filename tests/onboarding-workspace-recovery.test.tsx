import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createBrowserRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import Onboarding from "@/routes/_onboarding";
import Welcome from "@/routes/_onboarding.welcome";
import { getTabWorkspace, setTabWorkspace } from "@/lib/tab-workspace.client";

vi.mock("@/lib/auth.server", () => ({}));
vi.mock("@/lib/auth-do", () => ({}));
vi.mock("@/lib/marketing-attribution.client", () => ({ trackMarketingEventOnce: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
  setTabWorkspace(null);
  vi.unstubAllGlobals();
});

it("reloads the onboarding document when Continue to chat reports a revoked workspace", async () => {
  const workspaceId = "first-grant";
  history.replaceState(null, "", "/onboarding?team=1");
  const reload = vi.spyOn(history, "go").mockImplementation(() => {});
  const submissions: Array<string | null | undefined> = [];
  vi.stubGlobal("fetch", vi.fn(async () => {
    submissions.push(getTabWorkspace()?.workspaceId);
    return Response.json({ code: "tab_workspace_unavailable" }, { status: 409 });
  }));
  const router = createBrowserRouter([
    {
      path: "/onboarding",
      Component: Onboarding,
      HydrateFallback: () => null,
      loader: () => ({ orgId: "team", workspaceId, teamMode: true, onboardingComplete: false,
        billingAccessReady: true, emailVerified: true, emailVerificationRequired: false, userEmail: "invitee@example.test" }),
      children: [{ index: true, Component: Welcome, loader: () => ({
        orgName: "Team", teamContext: { memberCount: 2, appCount: 0, integrations: [] },
      }) }],
    },
    { path: "/chat", element: <p>Chat</p> },
  ]);
  render(<RouterProvider router={router} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Continue to chat" }));
  await waitFor(() => expect(reload).toHaveBeenCalledExactlyOnceWith(0));
  expect(submissions).toEqual(["first-grant"]);
  router.dispose();
});
