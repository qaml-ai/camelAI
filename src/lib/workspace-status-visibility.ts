export const WORKSPACE_STATUS_HIDDEN_GRACE_MS = 30_000;

export function statusStreamRetryDelay(
  attempt: number,
  random: () => number,
): number {
  return random() * Math.min(15_000, 1_000 * 2 ** attempt);
}

export function shouldKeepWorkspaceStatusStreamOpen(
  visibility: DocumentVisibilityState,
  hiddenForMs: number,
): boolean {
  return (
    visibility === "visible" ||
    hiddenForMs < WORKSPACE_STATUS_HIDDEN_GRACE_MS
  );
}

export function isWorkspaceStatusRevalidationReady(
  visibility: DocumentVisibilityState,
  pending: boolean,
): boolean {
  return visibility === "visible" && pending;
}
