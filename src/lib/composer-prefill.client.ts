const COMPOSER_PREFILL_KEY = "camelai:composer-prefill";
export const COMPOSER_PREFILL_MAX_AGE_MS = 30_000;
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function tabStorage(): Storage | null {
  return typeof window === "undefined" ? null : window.sessionStorage;
}

/** Stage text for the next new-chat composer in this tab. Returns false if storage is unavailable. */
export function stageComposerPrefill(text: string, storage?: StorageLike | null, now = Date.now()): boolean {
  try {
    const target = storage === undefined ? tabStorage() : storage;
    if (!target) return false;
    target.setItem(COMPOSER_PREFILL_KEY, JSON.stringify({ text, at: now }));
    return true;
  } catch {
    return false;
  }
}

/** Consume staged text once. Missing, stale, malformed, oversized or inaccessible values return null. */
export function consumeComposerPrefill(storage?: StorageLike | null, now = Date.now()): string | null {
  try {
    const target = storage === undefined ? tabStorage() : storage;
    if (!target) return null;
    const raw = target.getItem(COMPOSER_PREFILL_KEY);
    if (raw === null) return null;
    target.removeItem(COMPOSER_PREFILL_KEY);
    const value = JSON.parse(raw);
    if (typeof value?.text !== "string" || value.text.length > 2000 ||
        !Number.isFinite(value.at) || now - value.at > COMPOSER_PREFILL_MAX_AGE_MS) {
      return null;
    }
    return value.text;
  } catch {
    return null;
  }
}
