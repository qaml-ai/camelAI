import { act, render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLoaderData } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import AutomationsClient from "@/components/pages/automations/automations-client";
import { SidebarProvider } from "@/components/ui/sidebar";
import type { AutomationListItem } from "@/lib/automations-shared";

vi.mock("@/hooks/use-auth-data", () => ({
  useAuthData: () => ({ currentOrg: { id: "org_1" }, currentWorkspace: { id: "ws_1" } }),
}));

const runningAutomation: AutomationListItem = {
  id: "automation_1",
  kind: "workflow",
  name: "Daily report",
  cron_expression: "0 9 * * *",
  timezone: "UTC",
  enabled: true,
  can_manage: true,
  body: "Prepare a report",
  body_label: "Description",
  next_run_at: null,
  last_run_at: null,
  last_run_status: "started",
  last_run_error: null,
  runtime_status: "running",
  runtime_message: null,
  runtime_updated_at: null,
  thread_id: null,
  thread_exists: null,
  created_by_id: "user_1",
  created_by_name: null,
  created_by_avatar: null,
  model: null,
  source_version: null,
};

function AutomationsRoute() {
  const automations = useLoaderData<AutomationListItem[]>();
  return (
    <SidebarProvider>
      <AutomationsClient initialAutomations={automations} initialNow={0} />
    </SidebarProvider>
  );
}

describe("automations polling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("pauses while hidden, refreshes on return, and stops when the run finishes", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "hidden";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const setVisibility = (next: DocumentVisibilityState) =>
      act(async () => {
        visibility = next;
        document.dispatchEvent(new Event("visibilitychange"));
      });
    let automations = [runningAutomation];
    const loader = vi.fn(() => automations);
    const runs = vi.fn(() => ({ kind: "workflow", id: runningAutomation.id, runs: [], cursor: null, fromCursor: null }));
    const router = createMemoryRouter([
      { path: "/", loader, Component: AutomationsRoute },
      { path: "/api/automations/:id/runs", loader: runs, shouldRevalidate: () => false },
    ], { initialEntries: [`/?selected=${runningAutomation.id}`] });
    render(<RouterProvider router={router} />);
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(loader).toHaveBeenCalledTimes(1);

    await setVisibility("visible");
    expect(loader).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(9_999));
    expect(loader).toHaveBeenCalledTimes(2);
    automations = [{ ...runningAutomation, runtime_status: "idle", last_run_status: "success" }];
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(loader).toHaveBeenCalledTimes(3);

    await setVisibility("hidden");
    runs.mockClear();
    await setVisibility("visible");
    expect(loader).toHaveBeenCalledTimes(4);
    expect(runs).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(loader).toHaveBeenCalledTimes(4);
    expect(runs).toHaveBeenCalledTimes(1);
  });
});
