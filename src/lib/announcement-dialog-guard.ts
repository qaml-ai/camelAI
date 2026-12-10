/** Marks the announcement's own dialog so the guard ignores it. */
export const ANNOUNCEMENT_DIALOG_ATTRIBUTE = "data-announcement-dialog";

/**
 * Whether another dialog, sheet, alert dialog, popover, open menu or listbox is visible.
 * Radix leaves closed content mounted during its exit animation.
 */
export function isOtherDialogOpen(root: ParentNode): boolean {
  const candidates = root.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], dialog[open]');
  for (const element of candidates) {
    if (element.getAttribute("data-state") !== "closed" &&
        !element.closest(`[${ANNOUNCEMENT_DIALOG_ATTRIBUTE}], [hidden]`)) {
      return true;
    }
  }
  return false;
}
