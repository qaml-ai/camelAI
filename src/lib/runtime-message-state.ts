import type { Message } from '../types';

/**
 * Merge by message identity. The runtime view can arrive before the
 * optimistic prompt's echo. A prompt belongs above its streaming answer,
 * while follow-ups sent during that answer belong below it.
 *
 * The server builds the active turn's messages whole and the browser replaces
 * (not accumulates) its overlay on every Agent-state update, so a streaming
 * message that gets re-id'd at turn/completed simply replaces its earlier entry
 * here instead of duplicating it. Matching keys on id/clientMessageId; the
 * overlay entry wins.
 *
 * New overlay entries (the live assistant turn) are inserted *above* any
 * optimistic steering echoes — the trailing run of `sentDuringStreaming` user
 * messages the browser appended while the turn was streaming. Those echoes were
 * sent to steer the in-flight assistant, so they must render below it, not
 * above. This also keeps the turn-end fold consistent.
 */
export function mergeOverlay(base: Message[], overlay: Message[]): Message[] {
  if (overlay.length === 0) return base;
  const next = [...base];
  const additions: Message[] = [];
  for (const message of overlay) {
    const index = next.findIndex(
      (existing) =>
        existing.id === message.id ||
        (message.clientMessageId &&
          existing.clientMessageId === message.clientMessageId)
    );
    if (index === -1) {
      additions.push(message);
    } else {
      next[index] = { ...next[index], ...message };
    }
  }
  if (additions.length === 0) return next;

  const tail = next.at(-1);
  if (tail?.role === "assistant" && tail.isStreaming && additions.every(item => item.role === "user")) {
    next.splice(next.length - 1, 0, ...additions.filter(item => !item.sentDuringStreaming));
    next.push(...additions.filter(item => item.sentDuringStreaming));
    return next;
  }

  let insertAt = next.length;
  while (insertAt > 0 && next[insertAt - 1].sentDuringStreaming === true) {
    insertAt -= 1;
  }
  next.splice(insertAt, 0, ...additions);
  return next;
}
