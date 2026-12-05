/**
 * A ChatThreadDO transcript as camelRun v2 takes it: `POST
 * /v2/agents/:id/import-history` seeds a pi-durable conversation from v2's
 * own stored-message shape (role user/assistant/tool, text, tool calls and
 * their results; images and files are not carried as bytes). The pi messages
 * convertTranscript produces (thread-migration.ts) are mapped here, once, for
 * a thread moving off the DO and for a v1 thread promoted to v2 whose history
 * the DO still holds.
 */
import type { AgentMessage } from "../../../../src/lib/agent-messages.js";
import type { ChatEnv } from "../chat-thread/types.js";
import type { ThreadRuntimeRecord } from "../identity/org-do.js";
import { ARCHIVE_PATH } from "./thread-migration.js";
import { RuntimeApiError } from "./runtime-api.js";
import { v2AgentPath, v2Json } from "./runtime-v2.js";

/** camelRun v2's stored message (v2/worker/src/types.ts StoredMessage), the import's input. */
export interface V2StoredMessage {
  seq: number;
  runId: string | null;
  role: "user" | "assistant" | "tool";
  content: {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; argumentsJson: string; args: Record<string, unknown> }>;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
  };
  tokensEst: number;
  createdAt: number;
}

export interface V2ImportResult {
  imported: number;
  appendedFromSource: number;
  alreadyImported: boolean;
  messageCount: number;
}

/** Where a v2 agent keeps the original transcript (its repo; `fs.readFile` in codemode), when the import is not all of it. */
export const V2_ARCHIVE_DIR = "uploads/camel-migration";

type Block = Record<string, unknown> & { type?: string };
const isObject = (value: unknown): value is Block => !!value && typeof value === "object" && !Array.isArray(value);

function textOf(content: unknown, omitted: { images: number }): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!isObject(block)) return "";
      if (block.type === "text") return typeof block.text === "string" ? block.text : "";
      if (block.type === "image") {
        omitted.images++;
        return `[image left out of the import; see ${ARCHIVE_PATH}]`;
      }
      if (block.type === "thinking") return "";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Pi messages (convertTranscript's output, with its import note) as v2
 * stored messages. Compaction summaries become a user message that says what
 * it is; images become a note (v2's import carries none); thinking is left
 * out (v2 keeps none for imported turns). Tool results keep their call ids,
 * which v2 pairs with the preceding assistant's calls.
 */
export function toV2ImportMessages(messages: AgentMessage[]): { messages: V2StoredMessage[]; omittedImages: number } {
  const out: V2StoredMessage[] = [];
  const omitted = { images: 0 };
  let lastAt = Date.now();
  const stamp = (message: Record<string, unknown>) => {
    const at = message.timestamp;
    if (typeof at === "number" && Number.isFinite(at) && at > 0) lastAt = at;
    return lastAt;
  };
  const push = (role: V2StoredMessage["role"], content: V2StoredMessage["content"], createdAt: number) => {
    out.push({ seq: out.length + 1, runId: null, role, content, tokensEst: Math.ceil(JSON.stringify(content).length / 4), createdAt });
  };
  for (const raw of messages) {
    const message = raw as unknown as Record<string, unknown> & { role?: string; content?: unknown };
    if (!isObject(message)) continue;
    const at = stamp(message);
    if (message.role === "compactionSummary") {
      const summary = typeof message.summary === "string" ? message.summary.trim() : "";
      if (summary) push("user", { text: `<camelai system message>Summary of the conversation so far (from camelAI's previous chat engine):\n\n${summary}</camelai system message>` }, at);
      continue;
    }
    if (message.role === "user") {
      const text = textOf(message.content, omitted);
      if (text.trim()) push("user", { text }, at);
      continue;
    }
    if (message.role === "assistant") {
      const blocks = Array.isArray(message.content) ? message.content : typeof message.content === "string" ? [{ type: "text", text: message.content }] : [];
      const text = textOf(blocks.filter((block) => isObject(block) && block.type !== "toolCall"), omitted);
      const toolCalls = blocks.flatMap((block) => {
        if (!isObject(block) || block.type !== "toolCall" || typeof block.id !== "string" || typeof block.name !== "string") return [];
        const args = isObject(block.arguments) ? block.arguments : {};
        return [{ id: block.id, name: block.name, argumentsJson: JSON.stringify(args), args }];
      });
      if (!text.trim() && toolCalls.length === 0) continue;
      push("assistant", { ...(text.trim() ? { text } : {}), ...(toolCalls.length ? { toolCalls } : {}) }, at);
      continue;
    }
    if (message.role === "toolResult") {
      if (typeof message.toolCallId !== "string" || !message.toolCallId) continue;
      push("tool", {
        toolCallId: message.toolCallId,
        toolName: typeof message.toolName === "string" && message.toolName ? message.toolName : "tool",
        text: textOf(message.content, omitted),
        isError: Boolean(message.isError),
      }, at);
    }
  }
  return { messages: out, omittedImages: omitted.images };
}

/**
 * Seed a v2 agent's history (no append: an agent that already has messages
 * answers `alreadyImported` and is left as it is, so a retry never doubles
 * a history). A 409 means a run is in progress on the agent.
 */
export async function importV2History(
  env: ChatEnv,
  agentId: string,
  messages: V2StoredMessage[],
  options: { signal?: AbortSignal } = {},
): Promise<V2ImportResult> {
  return await v2Json<V2ImportResult>(env, `${v2AgentPath(agentId)}/import-history`, {
    method: "POST",
    body: { messages, append: false },
    signal: options.signal,
  });
}

/** How many messages a v2 agent holds (its state's `messageCount`). */
export async function v2AgentMessageCount(env: ChatEnv, agentId: string): Promise<number> {
  const state = await v2Json<{ messageCount?: number }>(env, v2AgentPath(agentId));
  return Number.isSafeInteger(state.messageCount) ? Number(state.messageCount) : 0;
}

/**
 * The v2 key a new or moved thread's agent is made under:
 * `chiridion-thread-<id>`. A v1 thread promoted to v2 took `-v2`, and a
 * recovered one `-v1rec[-<ms>]`; neither is derivable from the thread, so an
 * existing agent is reconfigured under the key it records or camelRun
 * reports (pinnedV2AgentKey), never under one guessed here.
 */
export function v2ThreadAgentKey(threadId: string): string {
  return `chiridion-thread-${threadId}`;
}

/**
 * The key a thread's pinned v2 agent was made under (what PUT
 * /v2/agents/:key reconfigures), from the row's `configured.agentKey`, else
 * from camelRun: rows promoted or recovered before rows recorded the key
 * cannot say it (a recovery's agent is under `-v1rec-<ms>`), and a PUT under
 * a guessed key makes a second, empty agent there. A pinned agent camelRun
 * no longer has (404), or one that reports another id or no key, fails with
 * a specific error: nothing here makes or adopts another agent.
 */
export async function pinnedV2AgentKey(
  env: ChatEnv,
  row: Pick<ThreadRuntimeRecord, "agentId" | "configured">,
): Promise<{ key: string; source: "recorded" | "runtime" }> {
  const recorded = row.configured?.agentKey;
  if (typeof recorded === "string" && recorded) return { key: recorded, source: "recorded" };
  const agentId = row.agentId;
  if (!agentId) throw new RuntimeApiError("The thread has no pinned v2 agent", 409, "v2_agent_missing");
  let agent: { id?: unknown; key?: unknown };
  try {
    agent = await v2Json<{ id?: unknown; key?: unknown }>(env, v2AgentPath(agentId));
  } catch (error) {
    if (error instanceof RuntimeApiError && error.status === 404) {
      throw new RuntimeApiError(`Chiridion's pinned v2 agent ${agentId} no longer exists on camelRun`, 409, "v2_agent_missing");
    }
    throw error;
  }
  if (agent.id !== agentId || typeof agent.key !== "string" || !agent.key) {
    throw new RuntimeApiError(`camelRun v2 did not report the key of pinned agent ${agentId}`, 502, "v2_agent_key_unknown");
  }
  return { key: agent.key, source: "runtime" };
}

/** What a v2 agent's history was seeded with, recorded on the thread's row (`configured.historySeed`). */
export type HistorySeedRecord =
  | { status: "seeded"; source: "do"; imported: number; messageCount: number; archived: boolean; at: number }
  | { status: "already"; messageCount: number; at: number }
  /** The DO holds no transcript for this thread (it was born on the runtime): nothing to seed. */
  | { status: "empty"; at: number }
  | { status: "failed"; error: string; at: number };

/** The DO's answer to seedRuntimeAgentHistory (chat-thread-do.ts). */
export type DoHistorySeedResult =
  | { status: "seeded"; imported: number; messageCount: number; archived: boolean }
  | { status: "already"; messageCount: number }
  | { status: "empty" }
  | { status: "too_large" };
