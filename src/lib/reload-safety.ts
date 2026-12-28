const reloadSafetyGuards = new Set<() => boolean>();

/**
 * Register a predicate that must return true for a silent reload to be allowed
 * (e.g. "the composer holds no draft and no turn is streaming"). Returns the
 * unregister function; call it on unmount or a stale guard pins the tab.
 */
export function registerReloadSafetyGuard(guard: () => boolean): () => void {
  reloadSafetyGuards.add(guard);
  return () => {
    reloadSafetyGuards.delete(guard);
  };
}

/**
 * True when every registered guard says the tab can be reloaded without losing
 * user state. With no guards registered (a route holding no user state) the
 * answer is true — that is the whole point: those tabs should self-heal.
 */
export function isReloadSafeNow(): boolean {
  for (const guard of reloadSafetyGuards) {
    try {
      if (!guard()) return false;
    } catch {
      // A throwing guard is not evidence of safety.
      return false;
    }
  }
  return true;
}

/**
 * Generic backstop for routes that register no guard of their own: a silent
 * reload must never eat text a user is in the middle of entering. Chat's guard
 * is precise (draft, attachments, in-flight turn); everywhere else this DOM
 * scan is the conservative substitute, and it fails toward "prompt instead of
 * reload", which still heals the tab.
 */
export function documentHoldsUnsavedInput(): boolean {
  if (typeof document === "undefined") return false;
  // An open modal is a task in progress (checkout, rename, confirm): reloading
  // it away is exactly the kind of surprise this guard exists to prevent.
  if (document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]')) {
    return true;
  }
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.isContentEditable) {
    if ((active.textContent ?? "").trim() !== "") return true;
  }
  for (const field of document.querySelectorAll("input, textarea")) {
    if (
      field instanceof HTMLInputElement &&
      // Only free-text entry can hold work in progress; a checkbox or a hidden
      // field is either persisted already or not user-entered at all.
      !["text", "email", "password", "search", "tel", "url", "number"].includes(
        field.type,
      )
    ) {
      continue;
    }
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) {
      continue;
    }
    if (field.disabled || field.readOnly) continue;
    if (field.value.trim() !== "") return true;
  }
  return false;
}

export function resetReloadSafetyGuardsForTests() {
  reloadSafetyGuards.clear();
}
