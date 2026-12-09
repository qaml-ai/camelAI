import { useRef } from "react";
import { setTabWorkspace } from "@/lib/tab-workspace.client";

export function useTabWorkspaceFromLoader(data: object, orgId?: string | null, workspaceId?: string | null) {
  const lastData = useRef<object | null>(null);
  // Pin before child effects. An unrelated render with the old loader data
  // must not undo a switch directive while its revalidation is in flight.
  if (typeof window !== "undefined" && lastData.current !== data) {
    lastData.current = data;
    setTabWorkspace(orgId, workspaceId);
  }
}
