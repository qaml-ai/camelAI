"use client";

import { useCallback, useEffect } from "react";
import { toast } from "sonner";
import {
  checkForVersionSkew,
  isReloadSafeNow,
  type VersionSkewTrigger,
} from "@/lib/version-skew";

import { documentHoldsUnsavedInput } from "@/lib/reload-safety";
export { documentHoldsUnsavedInput } from "@/lib/reload-safety";

/**
 * App-shell version-skew watcher.
 *
 * Mounted by ChatGroupsProvider (src/routes/_app.tsx wraps every non-embed
 * page), so the "is this tab running a retired bundle?" check covers settings,
 * connections and the workspace list — not just an open chat thread. That gap
 * is what let a stale tab sit in a permanent transport-failure loop after a
 * transport removal with nothing to heal it.
 *
 * Reload safety is global (`isReloadSafeNow`): Chat registers a guard for its
 * draft/in-flight-turn state, and a route that registers none is by definition
 * safe to reload silently.
 *
 * Returns a runner so a transport can report its own wake-up moments
 * (`status_stream_error`) in addition to the visibility trigger wired here.
 */
export function useVersionSkewWatch(): (trigger: VersionSkewTrigger) => void {
  const runVersionSkewCheck = useCallback((trigger: VersionSkewTrigger) => {
    void checkForVersionSkew({
      trigger,
      safeToReload: () => isReloadSafeNow() && !documentHoldsUnsavedInput(),
      // Same toast id as the chat-route prompt: at most one "update available"
      // toast per tab, whichever trigger noticed first.
      onUpdateAvailable: (reload) => {
        toast("camelAI has been updated", {
          id: "camelai-version-skew",
          description: "Reload to get the latest version.",
          duration: 60_000,
          action: { label: "Reload", onClick: reload },
        });
      },
    });
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        runVersionSkewCheck("visibility");
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [runVersionSkewCheck]);

  return runVersionSkewCheck;
}
