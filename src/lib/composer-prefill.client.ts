/**
 * A one-shot handoff of composer text to this tab's next new-chat page (the
 * "What's new" dialog's "Try /goal"). It belongs to the workspace it was
 * staged in: any other workspace consumes and drops it.
 */
const COMPOSER_PREFILL_KEY = "camelai:composer-prefill";
export const COMPOSER_PREFILL_MAX_AGE_MS = 30_000;
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function tabStorage(): Storage | null {
  return typeof window === "undefined" ? null : window.sessionStorage;
}

/** Stage text for the next new-chat composer of `workspaceId` in this tab. Returns false if storage is unavailable. */
export function stageComposerPrefill(
  text: string,
  workspaceId: string,
  storage?: StorageLike | null,
  now = Date.now(),
): boolean {
  try {
    const target = storage === undefined ? tabStorage() : storage;
    if (!target) return false;
    target.setItem(COMPOSER_PREFILL_KEY, JSON.stringify({ text, workspaceId, at: now }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Consume the staged text once: it is removed whatever the outcome. Null when
 * none, staged for another workspace, stale, malformed, oversized, or storage
 * is inaccessible.
 */
export function consumeComposerPrefill(
  workspaceId: string,
  storage?: StorageLike | null,
  now = Date.now(),
): string | null {
  try {
    const target = storage === undefined ? tabStorage() : storage;
    const raw = target?.getItem(COMPOSER_PREFILL_KEY);
    if (raw == null) return null;
    target!.removeItem(COMPOSER_PREFILL_KEY);
    const value = JSON.parse(raw);
    if (typeof value?.text !== "string" || value.text.length > 2000 ||
        value.workspaceId !== workspaceId ||
        !Number.isFinite(value.at) || now - value.at > COMPOSER_PREFILL_MAX_AGE_MS) {
      return null;
    }
    return value.text;
  } catch {
    return null;
  }
}
