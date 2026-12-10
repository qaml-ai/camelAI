import { useEffect, useState } from "react";
import { consumeComposerPrefill } from "@/lib/composer-prefill.client";
import { isComposerVisiblyEmpty, loadDraft } from "@/hooks/use-draft-persistence";

/**
 * Text staged for this tab's new-chat composer (`stageComposerPrefill`), as
 * the `initialWelcomeInput` to hand to `Chat`. It is applied at most once:
 * - only in the workspace it was staged for;
 * - never when that workspace already has a saved new-chat draft;
 * - for one commit only: `Chat` applies it in its own effect, which runs
 *   before this hook's (child effects run first), and it is then dropped, so
 *   a later workspace switch or re-render can never write it again.
 */
export function useComposerPrefill(workspaceId: string | null, locationKey: string): string | null {
  const [prefill, setPrefill] = useState<{ text: string; workspaceId: string } | null>(null);

  useEffect(() => {
    if (!workspaceId) return;
    const text = consumeComposerPrefill(workspaceId);
    if (!text) return;
    const saved = loadDraft(workspaceId, null);
    if (saved && !isComposerVisiblyEmpty(saved.text, saved.attachments)) return;
    setPrefill({ text, workspaceId });
  }, [locationKey, workspaceId]);

  useEffect(() => {
    if (prefill) setPrefill(null);
  }, [prefill]);

  return prefill && prefill.workspaceId === workspaceId ? prefill.text : null;
}
