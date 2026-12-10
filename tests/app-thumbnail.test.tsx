import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AppCard } from "@/components/pages/apps/AppCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { WorkerScriptWithCreator } from "@/types";

it("addresses a thumbnail in the org that supplied the app listing", () => {
  const app = {
    org_id: "org A", script_name: "reports", workspace_id: "ws", created_by: "owner", created_at: 1, updated_at: 9,
    preview_status: "ready", preview_key: "thumbnail", is_public: false,
  } as WorkerScriptWithCreator;
  render(<TooltipProvider><AppCard app={app} orgSlug="acme" isAdmin
    hostname="camelai.dev" onOpenSettings={vi.fn()} onStartChat={vi.fn()} /></TooltipProvider>);
  const url = new URL(screen.getByAltText("reports preview").getAttribute("src")!, location.origin);
  expect(url.pathname).toBe("/api/apps/reports/preview");
  expect(Object.fromEntries(url.searchParams)).toEqual({ orgId: "org A", v: "9" });
});
