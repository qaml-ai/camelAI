import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { WhatsNewDialog, type WhatsNewDismissMethod } from "@/components/whats-new-dialog";
import { isOtherDialogOpen } from "@/lib/announcement-dialog-guard";
import {
  resolveSelectedAnnouncement,
  type Announcement,
  type AnnouncementFeature,
  type SelectedAnnouncement,
} from "@/lib/announcements";
import { reportClientEvent } from "@/lib/client-error-reporting";
import { stageComposerPrefill } from "@/lib/composer-prefill.client";

const ANNOUNCEMENTS_ENDPOINT = "/api/announcements";
const ANNOUNCEMENTS_CHANNEL = "camelai:announcements";
/** Let the page settle (and any dialog it opens on load claim the screen) first. */
export const WHATS_NEW_SETTLE_MS = 1200;

type Shown = { announcement: Announcement; features: AnnouncementFeature[] };
type SeenMessage = { type: "seen"; userId: string; id: string };

function isSeenMessage(value: unknown): value is SeenMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<SeenMessage>;
  return message.type === "seen" && typeof message.userId === "string" && typeof message.id === "string";
}

function report(event: string, announcementId: string, extra: { status?: string; severity?: "info" | "warn" | "error"; count?: number; error?: unknown } = {}) {
  reportClientEvent({ source: "announcement", event, message: announcementId, ...extra });
}

function waitUntilVisible(signal: AbortSignal): Promise<void> {
  if (document.visibilityState === "visible") return Promise.resolve();
  return new Promise((resolve) => {
    const onChange = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", onChange);
      resolve();
    };
    document.addEventListener("visibilitychange", onChange);
    signal.addEventListener("abort", () => document.removeEventListener("visibilitychange", onChange), { once: true });
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
  });
}

/**
 * Shows the newest "What's new" announcement this user has not seen, once per
 * page load at most. It asks the server at show time, which decides
 * eligibility (seen state per user in UserDO, account age, what this
 * deployment offers). It never stacks: if
 * another dialog, popover or menu is open when it is about to show, it skips
 * this load; if one opens on top of it, it steps aside unseen.
 */
export function WhatsNewHost({
  userId,
  workspaceId,
}: {
  userId: string | null;
  /** The tab's workspace: "Try /goal" stages its text for this workspace's new chat only. */
  workspaceId: string | null;
}) {
  const navigate = useNavigate();
  const [shown, setShown] = useState<Shown | null>(null);
  const [open, setOpen] = useState(false);
  const settledRef = useRef(false);
  const shownIdRef = useRef<string | null>(null);
  const seenElsewhereRef = useRef(new Set<string>());
  const channelRef = useRef<BroadcastChannel | null>(null);

  // Another tab of this browser marked it seen: close it here too, unrecorded.
  useEffect(() => {
    if (!userId || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(ANNOUNCEMENTS_CHANNEL);
    channelRef.current = channel;
    channel.onmessage = (event: MessageEvent) => {
      if (!isSeenMessage(event.data) || event.data.userId !== userId) return;
      seenElsewhereRef.current.add(event.data.id);
      if (shownIdRef.current === event.data.id && !settledRef.current) {
        settledRef.current = true;
        setOpen(false);
      }
    };
    return () => {
      channelRef.current = null;
      channel.close();
    };
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let selectedId: string | null = null;
    (async () => {
      // Ask only at show time, once the tab is visible and the page has
      // settled: a response fetched earlier (a background tab, a laptop that
      // slept) could predate a dismissal on another device.
      await waitUntilVisible(signal);
      await delay(WHATS_NEW_SETTLE_MS, signal);
      if (signal.aborted) return;
      const response = await fetch(ANNOUNCEMENTS_ENDPOINT, {
        headers: { accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      if (!response.ok) throw new Error(`GET ${ANNOUNCEMENTS_ENDPOINT} answered ${response.status}`);
      const body = (await response.json()) as { announcement: SelectedAnnouncement | null };
      if (signal.aborted || !body.announcement) return;
      selectedId = body.announcement.id;
      const resolved = resolveSelectedAnnouncement(body.announcement);
      if (!resolved || seenElsewhereRef.current.has(resolved.announcement.id)) return;
      if (isOtherDialogOpen(document)) {
        // Never chain or stack modals: try again on the next page load.
        report("whats_new_skipped", resolved.announcement.id, { status: "other_dialog" });
        return;
      }
      settledRef.current = false;
      shownIdRef.current = resolved.announcement.id;
      setShown(resolved);
      setOpen(true);
      report("whats_new_shown", resolved.announcement.id, { count: resolved.features.length });
    })().catch((error: unknown) => {
      if (signal.aborted) return;
      report("whats_new_load_failed", selectedId ?? "unknown", { severity: "warn", error });
    });
    return () => controller.abort();
  }, [userId]);

  // If something else opens a dialog on top, step aside without marking it seen.
  useEffect(() => {
    if (!open || !shown) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      if (settledRef.current || !isOtherDialogOpen(document)) return;
      settledRef.current = true;
      setOpen(false);
      report("whats_new_yielded", shown.announcement.id, { status: "other_dialog" });
    };
    const observer = new MutationObserver(() => {
      if (!frame) frame = window.requestAnimationFrame(check);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "role", "open", "hidden"],
    });
    return () => {
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [open, shown]);

  const markSeen = useCallback(
    (announcementId: string) => {
      void fetch(ANNOUNCEMENTS_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: announcementId }),
        credentials: "same-origin",
        keepalive: true,
      })
        .then((response) => {
          if (!response.ok) throw new Error(`POST ${ANNOUNCEMENTS_ENDPOINT} answered ${response.status}`);
        })
        .catch((error: unknown) => {
          report("whats_new_mark_seen_failed", announcementId, { severity: "error", error });
        });
      if (userId) {
        channelRef.current?.postMessage({ type: "seen", userId, id: announcementId } satisfies SeenMessage);
      }
    },
    [userId],
  );

  const handleDismiss = useCallback(
    (method: WhatsNewDismissMethod) => {
      setOpen(false);
      if (!shown || settledRef.current) return;
      settledRef.current = true;
      markSeen(shown.announcement.id);
      report("whats_new_dismissed", shown.announcement.id, { status: method });
    },
    [markSeen, shown],
  );

  const handleAction = useCallback(
    (feature: AnnouncementFeature) => {
      if (!shown || settledRef.current) return;
      settledRef.current = true;
      setOpen(false);
      markSeen(shown.announcement.id);
      report("whats_new_action", shown.announcement.id, { status: feature.id });
      const action = feature.action;
      if (action.kind === "composer") {
        if (workspaceId) stageComposerPrefill(action.text, workspaceId);
        navigate("/chat");
      } else {
        navigate(action.href);
      }
    },
    [markSeen, navigate, shown, workspaceId],
  );

  if (!shown) return null;
  return (
    <WhatsNewDialog
      open={open}
      announcement={shown.announcement}
      features={shown.features}
      onDismiss={handleDismiss}
      onAction={handleAction}
    />
  );
}
