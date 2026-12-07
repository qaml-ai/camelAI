import type { ChatMessage } from "@hyperwrite/autocomplete";
import type { ContentBlock, Message } from "@/types";

const DEFAULT_MAX_AUTOCOMPLETE_MESSAGES = 12;
const MAX_MESSAGE_CONTENT_CHARS = 4_000;

function stripUnpairedSurrogates(value: string): string {
  return value.replace(/\p{Cs}/gu, "");
}

function extractVisibleText(content: string | ContentBlock[]): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      const trimmed = block.text.trim();
      if (trimmed) {
        parts.push(trimmed);
      }
    }
  }
  return parts.join("\n").trim();
}

/**
 * Convert recent completed chat transcript messages into the minimal
 * `{ role, content }` turns accepted by HyperWrite Autocomplete.
 * Excludes streaming messages, meta/compaction system recaps, empty turns,
 * tool payloads, and never includes the user's current unfinished draft.
 */
export function buildAutocompleteMessages(
  messages: readonly Message[],
  maxMessages: number = DEFAULT_MAX_AUTOCOMPLETE_MESSAGES,
): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0 || maxMessages <= 0) {
    return [];
  }

  const completed: ChatMessage[] = [];
  for (const message of messages) {
    if (
      (message.role !== "user" && message.role !== "assistant") ||
      message.isStreaming ||
      message.isMeta ||
      message.isCompactSummary
    ) {
      continue;
    }

    const text = stripUnpairedSurrogates(extractVisibleText(message.content));
    if (!text) continue;

    completed.push({
      role: message.role,
      content:
        text.length > MAX_MESSAGE_CONTENT_CHARS
          ? text.slice(0, MAX_MESSAGE_CONTENT_CHARS)
          : text,
    });
  }

  return completed.length > maxMessages
    ? completed.slice(completed.length - maxMessages)
    : completed;
}
