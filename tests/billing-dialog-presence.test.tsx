import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { AppSidebar } from "@/components/sidebar/app-sidebar";
import { ProjectCodeView } from "@/components/project-code/project-code-view";
import { clearCodeDraft, saveCodeDraft } from "@/lib/project-code-drafts";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { describe, expect, it, vi } from "vitest";
import {
  BillingDialogPresenceProvider,
  useBillingDialogPresence,
} from "@/hooks/use-billing-dialog-presence";

vi.mock("@/components/sidebar/workspace-switcher", () => ({ WorkspaceSwitcher: () => null }));
vi.mock("@/components/sidebar/nav-user", () => ({ NavUser: () => null }));
vi.mock("@/components/project-code/code-editor", () => ({ CodeEditor: () => null }));
vi.mock("@/hooks/use-chat-groups", async importOriginal => ({
  ...await importOriginal<typeof import("@/hooks/use-chat-groups")>(),
  useChatGroups: () => ({ groups: [], isLoading: false, activeGroupId: null }),
}));

function UpgradeTrigger() {
  const { openPlanUpgrade } = useBillingDialogPresence();
  return <button onClick={() => openPlanUpgrade("code_editing", { billingMode: "team", returnTo: "/apps/demo/code" })}>Open from Code</button>;
}

function showSidebar(pastDue = false, content = <UpgradeTrigger />) {
  const checkout = vi.fn();
  const router = createMemoryRouter([{
    id: "routes/_app", path: "/",
    loader: () => ({ authState: { user: { id: "u" }, currentOrg: { id: "org" }, currentWorkspace: { id: "w" } } }),
    element: <BillingDialogPresenceProvider>
      <SidebarProvider>
        <AppSidebar orgId="org" isOrgAdmin billingAccessMode="camel_free" billingStatus={pastDue ? "past_due" : "inactive"} />
        <Outlet />
      </SidebarProvider>
    </BillingDialogPresenceProvider>,
    children: [
      { index: true, element: content },
      { path: "settings/organization/billing", element: <p>Billing settings</p> },
    ],
  },
  { path: "/api/billing/start-subscription", action: async ({ request }) => {
    checkout(Object.fromEntries(await request.formData()));
    return {};
  } }]);
  render(<RouterProvider router={router} />);
  return checkout;
}

function PresenceProbe() {
  const { isSidebarBillingDialogOpen, setSidebarBillingDialogOpen } =
    useBillingDialogPresence();

  return (
    <>
      <output>{isSidebarBillingDialogOpen ? "open" : "closed"}</output>
      <button
        type="button"
        onClick={() => setSidebarBillingDialogOpen(true)}
      >
        Open sidebar billing
      </button>
      <button
        type="button"
        onClick={() => setSidebarBillingDialogOpen(false)}
      >
        Close sidebar billing
      </button>
    </>
  );
}

describe("BillingDialogPresenceProvider", () => {
  it.each(["Edit", "held edits"])("returns focus to the %s opener after Escape", async source => {
    const project = { id: "p", name: "Demo", createdAt: "today" };
    const path = "/a.txt";
    const location = { userId: "u", workspaceId: "w", projectId: project.id, createdAt: project.createdAt, path };
    const file = { path, kind: "text", content: "old", version: "1", size: 3, modifiedAt: "today" };
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes("/file?") ? file : {
      project, entries: [{ ...file, type: "file" }], truncated: false, editAccess: "plan",
      canEdit: false, canManageBilling: true, upgradeBillingMode: "individual",
    }));
    try {
      if (source === "held edits") saveCodeDraft(location, { content: "mine", baseVersion: "1" });
      showSidebar(false, <ProjectCodeView workspaceId="w" projectRef="Demo" layout="page" initialPath={path} />);
      const user = userEvent.setup();
      const opener = await screen.findByRole("button", { name: source === "Edit" ? "Edit" : "See plans" });
      await user.click(opener);
      if (source === "Edit") await user.click(screen.getByRole("button", { name: "See plans" }));
      await screen.findByRole("dialog", { name: "Upgrade to edit code" });
      await user.keyboard("{Escape}");
      await waitFor(() => expect(opener).toHaveFocus());
    } finally {
      vi.unstubAllGlobals();
      clearCodeDraft(location);
    }
  });

  it("opens the Team upgrade dialog with the mobile sheet closed and carries the return path into checkout", async () => {
    vi.stubGlobal("innerWidth", 375);
    try {
      const checkout = showSidebar();
      const opener = await screen.findByRole("button", { name: "Open from Code" });
      expect(screen.queryByRole("button", { name: "Upgrade plan" })).toBeNull();
      fireEvent.click(opener);
      const dialog = await screen.findByRole("dialog", { name: "Upgrade to edit code" });
      expect(dialog).toHaveAccessibleDescription("Every paid plan lets you edit and save your apps’ code. Saved edits go live the next time camelCode deploys the app. Paid plans also include monthly model credits, more apps, and automations.");
      expect(within(dialog).getByRole("tab", { name: "Team" })).toHaveAttribute("aria-selected", "true");
      expect(within(dialog).queryByText("Not ready to subscribe?")).toBeNull();
      const team = within(dialog).getByRole("tabpanel", { name: "Team" });
      await userEvent.click(within(team).getByRole("button", { name: "Subscribe" }));
      expect(checkout).toHaveBeenCalledExactlyOnceWith({ scopeOrgId: "org", plan: "team", returnTo: "/apps/demo/code" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["Open from Code", "Fix payment"])("routes a past-due admin to billing from %s", async name => {
    showSidebar(true);
    const fix = await screen.findByRole("button", { name: "Fix payment" });
    expect(fix.querySelector("svg.lucide-credit-card")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Upgrade plan" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name }));
    await screen.findByText("Billing settings");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes the mobile sidebar after Fix payment opens billing settings", async () => {
    vi.stubGlobal("innerWidth", 375);
    try {
      showSidebar(true, <SidebarTrigger />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Toggle Sidebar" }));
      const sheet = await screen.findByRole("dialog", { name: "Sidebar" });
      await user.click(within(sheet).getByRole("button", { name: "Fix payment" }));
      await screen.findByText("Billing settings");
      await waitFor(() => expect(sheet).not.toBeInTheDocument());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens the standard sidebar upgrade on Individual with its alternatives", async () => {
    showSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "Upgrade plan" }));
    const dialog = await screen.findByRole("dialog", { name: "Choose your plan" });
    expect(within(dialog).getByRole("tab", { name: "Individual" })).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByText("Not ready to subscribe?")).toBeInTheDocument();
    const individual = within(dialog).getByRole("tabpanel", { name: "Individual" });
    expect(within(individual).getByText("Most popular")).toBeInTheDocument();
    expect(within(individual).queryByText("Recommended")).toBeNull();
  });

  it("recommends Starter only when the dialog opens from Code view", async () => {
    function IndividualTrigger() {
      const { openPlanUpgrade } = useBillingDialogPresence();
      return <button onClick={() => openPlanUpgrade("code_editing", { billingMode: "individual" })}>Open individual</button>;
    }
    showSidebar(false, <IndividualTrigger />);
    fireEvent.click(await screen.findByRole("button", { name: "Open individual" }));
    const dialog = await screen.findByRole("dialog", { name: "Upgrade to edit code" });
    const individual = within(dialog).getByRole("tabpanel", { name: "Individual" });
    expect(within(individual).getByText("Recommended")).toBeInTheDocument();
    expect(within(individual).queryByText("Most popular")).toBeNull();
  });

  it("shares sidebar billing-dialog presence with Chat consumers", async () => {
    const user = userEvent.setup();
    render(
      <BillingDialogPresenceProvider>
        <PresenceProbe />
      </BillingDialogPresenceProvider>,
    );

    expect(screen.getByText("closed")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Open sidebar billing" }),
    );
    expect(screen.getByText("open")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Close sidebar billing" }),
    );
    expect(screen.getByText("closed")).toBeInTheDocument();
  });
});
