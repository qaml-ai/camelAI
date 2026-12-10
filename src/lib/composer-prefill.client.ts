/**
 * A one-shot handoff of composer text to this tab's next new-chat page.
 * Any workspace other than the one it was staged in consumes and drops it.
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
  options: { source?: "code_change"; storage?: StorageLike | null; now?: number } = {},
): boolean {
  try {
    const target = options.storage === undefined ? tabStorage() : options.storage;
    if (!target) return false;
    target.setItem(COMPOSER_PREFILL_KEY, JSON.stringify({ text, workspaceId, at: options.now ?? Date.now(), source: options.source }));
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
    // Code requests include up to 8,000 diff characters plus the display path and app name.
    const maxLength = value?.source === "code_change" ? 20_000 : 2000;
    if (typeof value?.text !== "string" || value.text.length > maxLength ||
        value.workspaceId !== workspaceId ||
        !Number.isFinite(value.at) || now - value.at > COMPOSER_PREFILL_MAX_AGE_MS) {
      return null;
    }
    return value.text;
  } catch {
    return null;
  }
}
