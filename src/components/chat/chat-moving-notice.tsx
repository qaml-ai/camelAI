import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/** How often the page asks whether a move under way has finished. */
export const MOVE_POLL_INTERVAL_MS = 2_000;
/** A failed move with no time for its next attempt is retried after this. */
export const MOVE_RETRY_FALLBACK_MS = 60_000;

/** Where a thread still on the old chat engine stands in its move (GET /api/threads/:id/move). */
export type ThreadMoveStatus =
  | { state: "moving" }
  | { state: "retrying"; retryAt: number | null }
  | { state: "blocked"; message: string };

type Settled = "runtime" | "readonly";
interface MoveView {
  status: ThreadMoveStatus;
  phase: "idle" | "checking" | "failed" | "opening";
}

function parseStatus(body: unknown): ThreadMoveStatus | Settled | null {
  const value = body as { state?: unknown; retryAt?: unknown; message?: unknown } | null;
  switch (value?.state) {
    case "runtime":
    case "readonly":
      return value.state;
    case "moving":
      return { state: "moving" };
    case "retrying":
      return { state: "retrying", retryAt: typeof value.retryAt === "number" ? value.retryAt : null };
    case "blocked":
      return { state: "blocked", message: typeof value.message === "string" ? value.message : "This conversation cannot move yet." };
    default:
      return null;
  }
}

function formatRetryTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/**
 * A conversation still on the old chat engine, moving to the new one as it is
 * opened. While the move runs, it polls GET /api/threads/:id/move; a move that
 * failed says when it is tried again (and tries then), and a move that cannot
 * happen yet says why. Both offer to retry now. Once the thread runs on the
 * runtime (or can only be read), it hands back to the page, which loads it.
 */
export function ChatMovingNotice({
  threadId,
  workspaceId,
  initial = { state: "moving" },
  onSettled,
  intervalMs = MOVE_POLL_INTERVAL_MS,
}: {
  threadId: string;
  workspaceId: string;
  initial?: ThreadMoveStatus;
  onSettled: (state: Settled) => void;
  intervalMs?: number;
}) {
  const [view, setView] = useState<MoveView>({ status: initial, phase: "idle" });
  const { status, phase } = view;
  const request = useRef<AbortController | null>(null);
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [threadId, workspaceId]);

  const check = useCallback(async (retry: boolean) => {
    // A click and the scheduled check can land in the same tick.
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setView(previous => ({ ...previous, phase: "checking" }));
    try {
      const response = await fetch(
        `/api/threads/${encodeURIComponent(threadId)}/move?workspaceId=${encodeURIComponent(workspaceId)}${retry ? "&retry=1" : ""}`,
        {
          headers: { Accept: "application/json" },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        },
      );
      const next = response.ok ? parseStatus(await response.json()) : null;
      if (controller.signal.aborted) return;
      if (next === "runtime" || next === "readonly") {
        setView(previous => ({ ...previous, phase: "opening" }));
        onSettledRef.current(next);
        return;
      }
      setView(previous => ({ status: next ?? previous.status, phase: next ? "idle" : "failed" }));
    } catch {
      if (!controller.signal.aborted) setView(previous => ({ ...previous, phase: "failed" }));
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [threadId, workspaceId]);

  // Schedule from each completed check, even if React batched a fast rejection
  // with "checking" and the visible phase stayed "failed".
  useEffect(() => {
    const { status, phase } = view;
    if (status.state === "blocked" || phase === "checking" || phase === "opening") return;
    const delay = status.state === "moving"
      ? intervalMs
      : status.retryAt !== null
        ? Math.max(intervalMs, status.retryAt - Date.now())
        : MOVE_RETRY_FALLBACK_MS;
    const timer = setTimeout(() => void check(status.state === "retrying"), delay);
    return () => clearTimeout(timer);
  }, [check, intervalMs, view]);

  if (phase === "opening" || status.state === "moving") {
    return (
      <div className="flex flex-1 items-center justify-center p-6" role="status" aria-live="polite">
        <div className="flex max-w-sm flex-col items-center gap-3 text-center">
          <Loader2 className="size-6 motion-safe:animate-spin text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium">{phase === "opening" ? "Opening conversation…" : "Moving this conversation…"}</p>
          {phase !== "opening" && (
            <p className="text-xs text-muted-foreground">
              {phase === "failed" ? "Couldn’t check the move. We’ll check again shortly." : "This chat will open here when the move finishes."}
            </p>
          )}
        </div>
      </div>
    );
  }

  const detail = status.state === "blocked"
    ? status.message
    : status.retryAt !== null
      ? `Retrying at ${formatRetryTime(status.retryAt)}.`
      : "It will be tried again shortly.";
  return (
    <div className="flex flex-1 items-center justify-center p-6" role="status" aria-live="polite">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <AlertCircle className="size-6 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">Couldn't move this conversation yet</p>
        <p className="text-xs text-muted-foreground">{detail}</p>
        {phase === "failed" && <p className="text-xs text-muted-foreground">Couldn’t check the move. Please try again.</p>}
        <Button type="button" variant="outline" size="sm" disabled={phase === "checking"} onClick={() => void check(true)}>
          {phase === "checking" ? "Checking move…" : "Retry now"}
        </Button>
      </div>
    </div>
  );
}

/** What a conversation that could not move says above its read-only history. */
export function readOnlyMoveNotice(reason: string, truncated: boolean): string {
  const why =
    reason === "too_large"
      ? "It is too large to move to camelAI's new chat engine"
      : reason === "invalid_history"
        ? "Its history could not be moved to camelAI's new chat engine"
        : reason === "no_route"
          ? "Its model is not available on camelAI's new chat engine"
          : "It could not be moved to camelAI's new chat engine";
  return `${why}, so it is read-only. Start a new chat to continue.${truncated ? " Only its most recent messages are shown." : ""}`;
}
