import { useMemo, useRef, useState } from "react";
import type { Attachment } from "@/components/attachment-list";
import type { Message } from "@/types";

export interface SubmittedDraft {
  text: string;
  attachments: Attachment[];
}

interface Delivery {
  message: Message;
  draft?: SubmittedDraft;
  phase: "queued" | "sending" | "retrying" | "paused" | "accepted";
  attempts: number;
  autoRetry: boolean;
}

// An ambiguous POST can already have reached the runtime. Keep its original
// request id through two automatic retries, then leave the choice to the user.
const MAX_ATTEMPTS = 3;

/**
 * One tab-local queue for both the optimistic rows and dispatch. Read it
 * synchronously on Enter, reconnect and Stop, even between React commits.
 * A turn ending says nothing about delivery of a follow-up.
 */
export function useChatDelivery() {
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const current = useRef(deliveries);
  const queue = useMemo(() => {
    function publish(next: Delivery[]) {
      current.current = next;
      setDeliveries(next);
    }
    function get(id: string) {
      return current.current.find(entry => entry.message.id === id);
    }
    function update(entry: Delivery, patch: Partial<Delivery>) {
      const next = { ...entry, ...patch };
      publish(current.current.map(item => item === entry ? next : item));
      return next;
    }

    return {
      get,
      all: () => current.current,
      add(message: Message, draft?: SubmittedDraft, phase: "queued" | "paused" = "queued") {
        if (get(message.id)) return;
        publish([...current.current, { message, draft, phase, attempts: phase === "paused" ? 1 : 0, autoRetry: true }]);
      },
      begin(id: string, manual: boolean) {
        const entry = get(id);
        if (!entry) return;
        const eligible = manual ? entry.phase === "paused" : entry.phase === "queued" || entry.phase === "retrying";
        if (!eligible) return;
        return update(entry, {
          phase: "sending",
          attempts: entry.attempts + 1,
          // A manual retry is one attempt, even after navigating away and back.
          autoRetry: !manual,
        });
      },
      lost(id: string) {
        const entry = get(id);
        if (entry?.phase !== "sending") return false;
        const retry = entry.autoRetry && entry.attempts < MAX_ATTEMPTS;
        update(entry, { phase: retry ? "retrying" : "paused" });
        return retry;
      },
      pause() {
        publish(current.current.map(entry => {
          if (entry.phase === "accepted") return entry;
          if (entry.phase === "sending") return { ...entry, autoRetry: false };
          return { ...entry, phase: "paused" };
        }));
      },
      accept(id: string) {
        const entry = get(id);
        if (!entry || entry.phase === "accepted") return;
        // An accepted, queued follow-up can still be aborted before it runs.
        // Keep its editable draft until the corresponding history echo.
        update(entry, { phase: "accepted" });
        return entry;
      },
      remove(id: string) {
        const entry = get(id);
        if (entry) publish(current.current.filter(item => item !== entry));
        return entry;
      },
    };
  }, []);
  const messages = useMemo(() => deliveries.map(entry => entry.message), [deliveries]);
  const waiting = deliveries.some(entry => entry.phase !== "accepted" && entry.phase !== "paused");
  const retrying = deliveries.some(entry => entry.phase === "retrying" || (entry.phase === "sending" && entry.attempts > 1));
  const paused = deliveries.filter(entry => entry.phase === "paused");
  return { queue, messages, waiting, retrying, paused };
}
