import { useNavigate, useLocation } from "react-router";
import { workspaceLandingDestination } from "@/lib/workspace-location";
import { useEffect, useLayoutEffect, useRef } from "react";
import { setTabUser, setTabWorkspace } from "@/lib/tab-workspace.client";

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function useTabUserFromLoader(userId: string | null | undefined) {
  useIsomorphicLayoutEffect(() => {
    setTabUser(userId ?? null);
  }, [userId]);
}

export function useTabWorkspaceFromLoader(
  data: object,
  orgId: string | null | undefined,
  workspaceId: string | null | undefined,
  userId: string | null | undefined,
) {
  const lastData = useRef<object | null>(null);
  // Pin before child effects. An unrelated render with the old loader data
  // must not undo a switch directive while its revalidation is in flight.
  if (typeof window !== "undefined" && lastData.current !== data) {
    lastData.current = data;
    setTabWorkspace(orgId, workspaceId);
  }
  useTabUserFromLoader(userId);
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    const destination = workspaceLandingDestination(new URL(window.location.href));
    if (destination) void navigate(destination, { replace: true, preventScrollReset: true, state: location.state });
  }, [location, navigate]);
}
