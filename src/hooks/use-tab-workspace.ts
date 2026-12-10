import { useNavigate, useLocation } from "react-router";
import { workspaceLandingDestination } from "@/lib/workspace-location";
import { useEffect, useRef } from "react";
import { setTabWorkspace } from "@/lib/tab-workspace.client";

export function useTabWorkspaceFromLoader(data: object, orgId?: string | null, workspaceId?: string | null) {
  const lastData = useRef<object | null>(null);
  // Pin before child effects. An unrelated render with the old loader data
  // must not undo a switch directive while its revalidation is in flight.
  if (typeof window !== "undefined" && lastData.current !== data) {
    lastData.current = data;
    setTabWorkspace(orgId, workspaceId);
  }
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    const destination = workspaceLandingDestination(new URL(window.location.href));
    if (destination) void navigate(destination, { replace: true, preventScrollReset: true, state: location.state });
  }, [location, navigate]);
}
