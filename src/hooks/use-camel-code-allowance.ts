import { useCallback, useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import type { CamelCodeAllowanceSnapshot } from "@/lib/camel-code-allowance";
import { CAMEL_CODE_LLM_MODEL } from "@/lib/llm-provider-config";
import type { LlmModel } from "@/types";

export function useCamelCodeAllowance({
  workspaceId,
  model,
  enabled,
}: {
  workspaceId: string | null | undefined;
  model: LlmModel;
  enabled: boolean;
}) {
  const fetcher = useFetcher<{ workspaceId: string; allowance: CamelCodeAllowanceSnapshot | null }>();
  const [allowance, setAllowance] = useState<CamelCodeAllowanceSnapshot | null>(null);
  const active = enabled && model === CAMEL_CODE_LLM_MODEL && Boolean(workspaceId);
  const fetchState = useRef({ fetcher, active, workspaceId });
  const refreshQueued = useRef(false);
  fetchState.current = { fetcher, active, workspaceId };
  const refresh = useCallback(() => {
    const current = fetchState.current;
    if (!current.active || !current.workspaceId) return;
    if (current.fetcher.state !== "idle") {
      refreshQueued.current = true;
      return;
    }
    refreshQueued.current = false;
    void current.fetcher.load(
      `/api/workspaces/${encodeURIComponent(current.workspaceId)}/camel-code-allowance`,
    );
  }, []);

  useEffect(() => {
    setAllowance(null);
    refreshQueued.current = false;
    if (!active) return;
    refresh();
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [active, workspaceId, refresh]);

  useEffect(() => {
    if (!active || fetcher.state !== "idle") return;
    const data = fetcher.data;
    if (data && data.workspaceId === workspaceId) {
      setAllowance(data.allowance);
    }
    if (refreshQueued.current) refresh();
  }, [active, workspaceId, fetcher.state, fetcher.data, refresh]);

  useEffect(() => {
    if (!active || !allowance) return;
    const delay = allowance.resetsAt - Date.now();
    if (delay <= 0) return;
    const timer = window.setTimeout(() => {
      setAllowance(null);
      refresh();
    }, delay + 1);
    return () => window.clearTimeout(timer);
  }, [active, allowance, refresh]);

  return { allowance: active ? allowance : null, refresh };
}
