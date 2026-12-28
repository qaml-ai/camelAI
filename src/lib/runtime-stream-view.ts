import type { AgentView, AssistantMessage } from "@camelai/run/watch";

// The v2 read route tags the start of a text step. The SDK carries the
// fields forward as it folds deltas. v1 partials need no translation.
type Step = AssistantMessage & { streamStep?: string; streamRunId?: string };

// Key local-only text by the history entry immediately before it. Never put
// a provisional answer in the SDK's authoritative history or cursor.
export type RuntimeFrame = AgentView & { interrupted?: ReadonlyMap<number, AssistantMessage> };

function textOf(partial: Step): string {
  const block = partial.content[0];
  return block?.type === "text" ? block.text : "";
}

/**
 * Capture the SDK's mutable view synchronously. While a history read awaits,
 * the SDK may already have cleared its partial or changed its running flag.
 * Never let an animation frame render that half-applied snapshot.
 *
 * A v2 reconnect opens a new message_start for the suffix after Last-Event-ID.
 * Keep only the prefix for the same run/step on the same history tail. The
 * SDK still owns delta accumulation and indexes. Scope this to one agent.
 */
export function createRuntimeFrameReader() {
  let partial: Step | null = null;
  let prefix: Step | null = null;
  let after: number | undefined;
  let interrupted = new Map<number, AssistantMessage>();

  return (state: AgentView): RuntimeFrame => {
    if (!state.loaded) return { ...state };
    const raw = state.partial as Step | null;
    const index = state.indexes.at(-1) ?? -1;
    if (after !== index) {
      after = index;
      partial = prefix = null;
      if (interrupted.size) {
        // A delayed durable reply supersedes the provisional text. A new
        // prompt instead leaves that text with the turn where it was seen.
        interrupted = new Map([...interrupted].filter(([anchor]) => {
          const position = state.indexes.indexOf(anchor);
          const next = state.messages[position + 1];
          return position < 0 || !next || next.role === "user";
        }));
      }
    }

    if (!raw?.streamStep) {
      prefix = null;
      if (partial && !raw && textOf(partial)) {
        if (state.running) return { ...state, partial, interrupted };
        interrupted = new Map(interrupted).set(index, partial);
      }
      partial = null;
      return { ...state, interrupted };
    }

    const tail = state.messages.at(-1) as Step | undefined;
    // A history read can race ahead of the buffered events that triggered it.
    // Once the authoritative answer is present, do not append its replay.
    if (tail?.role === "assistant" && tail.stopReason === "stop" &&
        (raw.streamRunId && tail.streamRunId
          ? tail.streamRunId === raw.streamRunId
          : tail.timestamp >= raw.timestamp && textOf(tail).startsWith(textOf(raw)))) {
      partial = prefix = null;
      return { ...state, partial: null, interrupted };
    }

    if (raw.content.length === 0) {
      prefix = partial?.streamStep === raw.streamStep ? partial : null;
      // A start frame has no content to show. Keep a resumed prefix, but
      // only mount a new answer once the first token actually arrives.
      partial = prefix;
      return { ...state, partial, interrupted };
    }
    partial = prefix ? {
      ...prefix,
      content: [{ type: "text", text: textOf(prefix) + textOf(raw) }],
    } : raw;
    return { ...state, partial, interrupted };
  };
}
