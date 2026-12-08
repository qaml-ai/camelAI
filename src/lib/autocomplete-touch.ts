/**
 * Touch-device acceptance for the composer's inline autocomplete.
 *
 * Phones have no Tab or Right Arrow key, so on a coarse pointer the composer
 * also accepts a suggestion by tapping the gray text, by an accept pill, or by
 * pressing space mid-word (iOS-style: space completes the word being typed).
 * These helpers are pure so the decisions can be unit tested without a DOM.
 */

/** Primary-pointer media query used to gate every touch-only behavior. */
export const AUTOCOMPLETE_COARSE_POINTER_QUERY = "(pointer: coarse)";

/** Characters that end a word for space-accept; they are never auto-inserted. */
const WORD_END = /[\s.,!?:;—]/u;

export interface SpaceAcceptInput {
  /** Textarea value before the space is inserted. */
  value: string;
  selectionStart: number;
  selectionEnd: number;
  /** Remaining suggestion text (what is drawn after the caret). */
  suggestion: string;
}

/**
 * Text to insert instead of a typed space, or null to type a plain space.
 *
 * Space accepts only when the caret is collapsed at the end, the draft ends
 * mid-word, and the suggestion continues that same word. It then inserts the
 * rest of the word plus a space, never the following suggested words.
 */
export function getSpaceAcceptText({
  value,
  selectionStart,
  selectionEnd,
  suggestion,
}: SpaceAcceptInput): string | null {
  if (!suggestion || !value) return null;
  if (selectionStart !== selectionEnd || selectionEnd !== value.length) return null;
  if (/\s$/u.test(value)) return null;
  let wordEnd = 0;
  for (const character of suggestion) {
    if (WORD_END.test(character)) break;
    wordEnd += character.length;
  }
  if (wordEnd === 0) return null;
  return `${suggestion.slice(0, wordEnd)} `;
}

export interface VisibleSuggestion {
  /** Draft value while the suggestion was on screen. */
  value: string;
  /** Remaining suggestion shown after that draft. */
  suggestion: string;
  shownAt: number;
}

/** A remembered suggestion is only reused briefly (the SDK's own TTL is 60s). */
export const VISIBLE_SUGGESTION_MAX_AGE_MS = 60_000;

/**
 * The remaining suggestion for `draft`, derived from one the user saw before
 * an IME composition hid it. Android keyboards compose every word, so the
 * SDK hides the ghost mid-word; when the composition commits "word " this lets
 * space still complete a word the user was visibly typing toward.
 */
export function continueVisibleSuggestion(
  visible: VisibleSuggestion | null,
  draft: string,
  now: number,
): string {
  if (!visible || now - visible.shownAt > VISIBLE_SUGGESTION_MAX_AGE_MS) return "";
  if (!draft.startsWith(visible.value)) return "";
  const typedSince = draft.slice(visible.value.length);
  // Only the word currently being composed; never across a typed space.
  if (/\s/u.test(typedSince)) return "";
  const fullText = visible.value + visible.suggestion;
  if (draft.length >= fullText.length) return "";
  if (fullText.slice(0, draft.length).toLowerCase() !== draft.toLowerCase()) return "";
  return fullText.slice(draft.length);
}

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Hit test with a little slop for fingertips. */
export function isPointNearRects(
  rects: Iterable<RectLike>,
  x: number,
  y: number,
  slop = 6,
): boolean {
  for (const rect of rects) {
    if (
      x >= rect.left - slop
      && x <= rect.right + slop
      && y >= rect.top - slop
      && y <= rect.bottom + slop
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Replace [start, end) of a textarea with `text` through the browser's editing
 * path (`execCommand('insertText')`), so the edit lands in the native undo
 * stack and React sees an ordinary input event. Falls back to `setRangeText`
 * plus an `input` event where execCommand is unavailable (jsdom).
 */
export function replaceTextareaRange(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
  text: string,
): void {
  const expected = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  const caret = start + text.length;
  const doc = textarea.ownerDocument;
  if (doc.activeElement !== textarea) textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(start, end);
  let applied = false;
  try {
    applied = typeof doc.execCommand === "function"
      && doc.execCommand(text ? "insertText" : "delete", false, text);
  } catch {
    applied = false;
  }
  if (applied && textarea.value === expected) return;
  // setRangeText edits the DOM value without React's value tracker noticing,
  // so the input event below reaches the host's onChange.
  textarea.setRangeText(text, start, end, "end");
  textarea.setSelectionRange(caret, caret);
  const view = doc.defaultView;
  const event = view && typeof view.InputEvent === "function"
    ? new view.InputEvent("input", {
      bubbles: true,
      inputType: text ? "insertText" : "deleteContentBackward",
      data: text || null,
    })
    : new Event("input", { bubbles: true });
  textarea.dispatchEvent(event);
}
