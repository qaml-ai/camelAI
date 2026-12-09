import { recordObservabilityEvent } from "../observability.js";

export function runStart(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Missing run metadata keeps the old baseline so a later send can repeat the notice. */
export async function recordCompletedEditBaseline(
  env: Parameters<typeof recordObservabilityEvent>[0],
  org: { recordThreadRunCompleted(id: string, startedAt: number): Promise<void> },
  ids: { orgId: string; workspaceId: string; threadId: string },
  payloadStart: unknown,
  loadStart: () => Promise<unknown>,
) {
  const startedAt = runStart(payloadStart) ?? runStart(await loadStart().catch(() => null));
  if (startedAt !== null) {
    await org.recordThreadRunCompleted(ids.threadId, startedAt);
  } else {
    recordObservabilityEvent(env, { event: "runtime_edit_notice_start_missing", severity: "warn",
      component: "agent_runtime_events", operation: "run.completed", ...ids });
  }
}
