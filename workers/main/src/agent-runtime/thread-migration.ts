/**
 * Moving a ChatThreadDO thread to the agent runtime: its pi history becomes
 * the history of a new runtime agent (`initialMessages` on create), its UI
 * state moves to OrgDO, and its thread_runtime row (the commit point: every
 * entry path routes by it) makes it a direct runtime thread. A thread the DO
 * relays to a runtime agent is adopted instead (channel-turns.ts).
 *
 * The DO drives the move itself (chat-thread/runtime-migration.ts), so the
 * transcript never crosses an RPC and an alarm finishes or undoes a move its
 * caller abandoned. This module is the worker's side: which threads may move,
 * who the agent acts for, and turning a DO transcript into a runtime import.
 *
 * Anything the import cannot carry whole (a huge tool result, a stored image,
 * a history over the runtime's cap) is shortened, and the full original
 * transcript is saved to the agent's workspace; the import says where.
 */
import { mintDoRpcCapability } from "../../../../src/lib/do-rpc-capability";
import type { AgentMessage } from "../../../../src/lib/agent-messages.js";
import type { ChatContextState, ChatEnv } from "../chat-thread/types.js";
import type { OrgMember, OrgThread, ThreadRuntimeRecord } from "../identity/org-do.js";
import type { RelayRuntimeAgent } from "./channel-turns.js";
import { RuntimeRunRefused, resolveThreadRuntimeRoute, runtimeAgentModel, syncRouteKeyScope, syncV2RouteKeyScope, type RuntimeAgentModel } from "./run-gates.js";
import { v2RuntimeConfigured } from "../../../../src/lib/agent-runtime-shared.js";
import { runtimeApi } from "./runtime-api.js";
import { runtimeDirectThreadsEnabled } from "./thread-runtime.js";
import { recordRuntimeMigration } from "./runtime-thread-telemetry.js";
import { recordErrorEvent } from "../observability.js";

/** Tool results longer than this are shortened (their head and tail kept). */
export const MAX_TOOL_RESULT_CHARS = 64 * 1024;
/** What the import may send: under the runtime's 16 MB cap, with room for the note. */
export const MAX_IMPORT_BYTES = 15 * 1024 * 1024;
/** Where the full original transcript is saved in the agent's workspace. */
export const ARCHIVE_REQUEST_ID = "camel-migration";
export const ARCHIVE_FILE_NAME = "original-transcript.jsonl";
export const ARCHIVE_PATH = `/workspace/uploads/${ARCHIVE_REQUEST_ID}/${ARCHIVE_FILE_NAME}`;
/**
 * Old tool calls stay calls: the DO's tool names are not the runtime agent's
 * (camel__…), but every provider the runtime reaches takes calls to tools it
 * was not given (checked by the runtime team). True writes them as text.
 */
export const REWRITE_TOOL_CALLS = false;
const SUMMARY_PREFIX = "[Context Summary]";

const ARGS_PREVIEW_CHARS = 500;
const RESULT_PREVIEW_CHARS = 2_000;
const IMPORTED_ROLES = new Set(["user", "assistant", "toolResult"]);

export interface ConvertedTranscript {
  messages: AgentMessage[];
  /** Something was shortened or left out: the original is archived. */
  lossy: boolean;
  /** Not even the newest turn fits the runtime's cap: the thread cannot move. */
  tooLarge: boolean;
  /** normalized: blocks or messages changed or left out to meet the runtime's import validator. */
  stats: { total: number; imported: number; droppedRoles: number; shortenedResults: number; omittedImages: number; normalized: number; tail: boolean };
}

type Block = Record<string, unknown> & { type?: string };

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = (left: number) => `\n\n[… ${left} characters left out; see ${ARCHIVE_PATH} …]\n\n`;
  const half = Math.floor((max - marker(text.length).length) / 2);
  return `${text.slice(0, half)}${marker(text.length - 2 * half)}${text.slice(-half)}`;
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[]).map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : "")).join("");
}

const isObject = (value: unknown): value is Block => !!value && typeof value === "object" && !Array.isArray(value);

type ConvertStats = ConvertedTranscript["stats"];

/**
 * A user message's or tool result's blocks as the runtime's import takes them
 * (its validator: text, and images with their bytes and type). Images the DO
 * keeps in storage (a reference, no bytes) and any other block become a note
 * pointing at the archive.
 */
function inputBlocks(blocks: unknown[], stats: ConvertStats): Block[] {
  return blocks.flatMap((block): Block[] => {
    if (!isObject(block)) {
      stats.normalized++;
      return [];
    }
    if (block.type === "text") {
      if (typeof block.text === "string") return [{ type: "text", text: block.text }];
      stats.normalized++;
      return [];
    }
    if (block.type === "image") {
      if (typeof block.data === "string" && block.data && typeof block.mimeType === "string" && block.mimeType) {
        return [{ type: "image", data: block.data, mimeType: block.mimeType }];
      }
      stats.omittedImages++;
      return [{ type: "text", text: `[image left out of the import; see ${ARCHIVE_PATH}]` }];
    }
    stats.normalized++;
    return [{ type: "text", text: `[${String(block.type ?? "content")} left out of the import; see ${ARCHIVE_PATH}]` }];
  });
}

/** A toolCall's arguments as the runtime takes them: an object (a JSON string parsed, anything else wrapped). */
function toolArguments(value: unknown, stats: ConvertStats): Record<string, unknown> {
  if (isObject(value)) return value;
  stats.normalized++;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isObject(parsed)) return parsed;
    } catch {
      // Not JSON: wrapped below.
    }
  }
  return value === undefined || value === null ? {} : { value };
}

function preview(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

const encoder = new TextEncoder();

function byteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

function findLastIndex<T>(items: T[], test: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index--) if (test(items[index])) return index;
  return -1;
}

const roleOf = (message: AgentMessage | undefined) => (message as { role?: string } | undefined)?.role;
/** Where an import may start: a user message or a summary, never mid-turn (a toolResult whose call is cut off). */
const opensTurn = (message: AgentMessage) => roleOf(message) === "user" || roleOf(message) === "compactionSummary";

/**
 * A DO history as a runtime import: the user, assistant and tool messages
 * (other kinds left out), compaction summaries as the runtime's, thinking
 * unsigned, long tool results shortened, stored images left out (inline ones
 * kept). Over the cap, the model's part (the last summary and what follows)
 * is kept first and the history before it fills what room is left, newest
 * turns first; when the model's part alone is over, it keeps its summary and
 * the newest turns that fit. Deterministic: the same history always converts
 * to the same import.
 */
export function convertTranscript(source: AgentMessage[], options: { rewriteToolCalls?: boolean } = {}): ConvertedTranscript {
  const rewrite = options.rewriteToolCalls ?? REWRITE_TOOL_CALLS;
  const stats: ConvertStats = { total: source.length, imported: 0, droppedRoles: 0, shortenedResults: 0, omittedImages: 0, normalized: 0, tail: false };
  const names = new Map<string, string>();
  const out: AgentMessage[] = [];
  let lastTimestamp = 0;
  for (const raw of source) {
    const message = raw as unknown as Record<string, unknown> & { role?: string; content?: unknown };
    if (!isObject(message) || !IMPORTED_ROLES.has(String(message.role))) {
      stats.droppedRoles++;
      continue;
    }
    if (typeof message.timestamp === "number") lastTimestamp = message.timestamp;
    if (message.role === "user") {
      // The DO's compaction summary, as the runtime's: it stands in for all before it.
      const text = typeof message.content === "string" ? message.content : null;
      if (text?.startsWith(SUMMARY_PREFIX) && text.slice(SUMMARY_PREFIX.length).trim()) {
        out.push({
          role: "compactionSummary",
          summary: text.slice(SUMMARY_PREFIX.length).trim(),
          ...(typeof message.timestamp === "number" ? { timestamp: message.timestamp } : {}),
        } as unknown as AgentMessage);
        continue;
      }
      const content = typeof message.content === "string"
        ? message.content
        : inputBlocks(Array.isArray(message.content) ? message.content : [], stats);
      // A provider refuses an empty message.
      if (typeof content === "string" ? !content.trim() : content.length === 0) {
        stats.normalized++;
        continue;
      }
      out.push({ ...message, content } as unknown as AgentMessage);
      continue;
    }
    if (message.role === "assistant") {
      const blocks: unknown[] = typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : Array.isArray(message.content) ? message.content : [];
      const content = blocks.flatMap((block): Block[] => {
        if (!isObject(block)) {
          stats.normalized++;
          return [];
        }
        if (block.type === "text") {
          if (typeof block.text === "string") return [block];
          stats.normalized++;
          return [];
        }
        if (block.type === "thinking") {
          // A signature is checked by the model that made it, and an import can not
          // vouch for one; unsigned, the thinking reaches the model as text.
          if (block.redacted || typeof block.thinking !== "string") return [];
          const { thinkingSignature: _signature, ...unsigned } = block;
          return [unsigned];
        }
        if (block.type === "toolCall") {
          const name = typeof block.name === "string" && block.name ? block.name : null;
          if (typeof block.id !== "string" || !block.id || !name) {
            stats.normalized++;
            return [{ type: "text", text: `[called ${name ?? "a tool"}]` }];
          }
          names.set(block.id, name);
          if (rewrite) return [{ type: "text", text: `[called ${name}(${preview(block.arguments, ARGS_PREVIEW_CHARS)})]` }];
          return [{ ...block, arguments: toolArguments(block.arguments, stats) }];
        }
        stats.normalized++;
        return [];
      });
      if (content.length === 0) {
        stats.normalized++;
        continue;
      }
      out.push({ ...message, content } as unknown as AgentMessage);
      continue;
    }
    // toolResult
    const text = blockText(message.content);
    const shortened = shorten(text, MAX_TOOL_RESULT_CHARS);
    const toolCallId = typeof message.toolCallId === "string" && message.toolCallId ? message.toolCallId : null;
    const toolName = typeof message.toolName === "string" && message.toolName
      ? message.toolName
      : (toolCallId && names.get(toolCallId)) || "tool";
    if (rewrite) {
      if (Array.isArray(message.content)) stats.omittedImages += (message.content as Block[]).filter((block) => isObject(block) && block.type === "image").length;
      out.push({
        role: "user",
        content: `[${toolName} ${message.isError ? "error" : "result"}] ${preview(shortened, RESULT_PREVIEW_CHARS)}`,
        timestamp: typeof message.timestamp === "number" ? message.timestamp : lastTimestamp,
      } as AgentMessage);
      if (text.length > RESULT_PREVIEW_CHARS) stats.shortenedResults++;
      continue;
    }
    // A result that answers no call cannot be imported as one.
    if (!toolCallId) {
      stats.normalized++;
      continue;
    }
    if (shortened !== text) stats.shortenedResults++;
    const images = Array.isArray(message.content)
      ? inputBlocks((message.content as unknown[]).filter((block) => isObject(block) && block.type === "image"), stats)
      : [];
    out.push({ ...message, toolCallId, toolName, content: [{ type: "text", text: shortened }, ...images] } as unknown as AgentMessage);
  }

  const fitted = fitImport(out);
  if (!fitted) return { messages: [], lossy: true, tooLarge: true, stats: { ...stats, tail: true } };
  stats.tail = fitted.length < out.length;
  stats.imported = fitted.length;
  const lossy = stats.droppedRoles > 0 || stats.shortenedResults > 0 || stats.omittedImages > 0 || stats.normalized > 0 || stats.tail;
  return { messages: fitted, lossy, tooLarge: false, stats };
}

/**
 * The messages that fit MAX_IMPORT_BYTES (the array as JSON), or null when
 * not even the newest turn does. Each message is measured once.
 */
function fitImport(messages: AgentMessage[]): AgentMessage[] | null {
  const sizes = messages.map((message) => byteLength(message));
  // suffix[i]: the JSON bytes of messages[i..] as an array.
  const suffix = Array.from({ length: messages.length + 1 }, () => 2);
  for (let index = messages.length - 1; index >= 0; index--) {
    suffix[index] = suffix[index + 1] + sizes[index] + (index < messages.length - 1 ? 1 : 0);
  }
  if (suffix[0] <= MAX_IMPORT_BYTES) return messages;

  const summaryAt = findLastIndex(messages, (message) => roleOf(message) === "compactionSummary");
  const modelFrom = Math.max(summaryAt, 0);
  if (suffix[modelFrom] <= MAX_IMPORT_BYTES && summaryAt >= 0) {
    // The model's part fits: fill the rest with the newest earlier turns that do.
    let start = modelFrom;
    for (let index = modelFrom - 1; index >= 0; index--) {
      if (suffix[index] > MAX_IMPORT_BYTES) break;
      if (opensTurn(messages[index])) start = index;
    }
    return messages.slice(start);
  }
  // The model's part alone is over: its summary, then the newest turns that fit.
  const summary = summaryAt >= 0 ? messages[summaryAt] : null;
  const budget = MAX_IMPORT_BYTES - (summary ? sizes[summaryAt] + 1 : 0);
  for (let index = modelFrom + (summary ? 1 : 0); index < messages.length; index++) {
    if (opensTurn(messages[index]) && suffix[index] <= budget) {
      return summary ? [summary, ...messages.slice(index)] : messages.slice(index);
    }
  }
  return null;
}

/**
 * The note a moved thread's model reads, after the last compaction summary
 * (or first): the conversation came from the old engine, and where the full
 * original is when the import is not all of it.
 */
export function importNote(archived: boolean, timestamp: number): AgentMessage {
  const text = archived
    ? `[This conversation was moved here from camelAI's previous chat engine. Some of its earlier messages were shortened or left out in the move; the full original transcript is at ${ARCHIVE_PATH}.]`
    : "[This conversation was moved here from camelAI's previous chat engine, with all of its messages.]";
  return { role: "user", content: `<camelai system message>${text}</camelai system message>`, timestamp } as AgentMessage;
}

/** The import with its note, after the last compaction summary; stamped from its neighbours, so it never changes. */
export function withImportNote(messages: AgentMessage[], archived: boolean): AgentMessage[] {
  if (messages.length === 0) return [];
  const noteAt = findLastIndex(messages, (message) => roleOf(message) === "compactionSummary") + 1;
  const neighbour = (messages[noteAt] ?? messages[noteAt - 1]) as { timestamp?: unknown } | undefined;
  const timestamp = typeof neighbour?.timestamp === "number" ? neighbour.timestamp : 0;
  return [...messages.slice(0, noteAt), importNote(archived, timestamp), ...messages.slice(noteAt)];
}

export type RuntimeMigrationResult =
  | { status: "migrated"; row: ThreadRuntimeRecord; stats: ConvertedTranscript["stats"]; archived: boolean; reason?: string }
  | { status: "adopted" | "runtime"; row: ThreadRuntimeRecord }
  | { status: "busy"; reason: string }
  /** retryAt: a backoff's end, when the skip is one. */
  | { status: "skipped"; reason: string; retryAt?: number }
  /** retryAt: when the thread's next attempt is due. */
  | { status: "failed"; error: string; retryAfterMs?: number; retryAt?: number }
  | { status: "dry_run"; stats: ConvertedTranscript["stats"]; lossy: boolean; bytes: number; model?: string; keyScope?: string | null };

/** What ChatThreadDO#migrateToRuntime answers: a result, or "relay" (the worker adopts its agent). */
export type DoMigrationResult = RuntimeMigrationResult | { status: "relay" };

export interface DoMigrationRequest {
  context: ChatContextState;
  /** Who the agent acts for (its `subject`). */
  subject: string | null;
  /** The model the agent runs, as a new thread's agent is made with it (its key scope synced first). */
  agentModel?: RuntimeAgentModel;
  /** Which runtime the agent is made on: camelRun v2 (the default where it is configured) or self-host v1. */
  runtimeVersion?: RuntimeMoveVersion;
  dryRun?: boolean;
}

export type RuntimeMoveVersion = "v1" | "v2";

/**
 * Where a move makes its agent, and what is missing for it: camelRun v2 when
 * its tenant is configured, else self-host v1 (its URL, token, tenant and
 * definition). A thread is asked for nothing (no export) until this is whole.
 */
export function runtimeMoveTarget(env: Partial<ChatEnv>): { version: RuntimeMoveVersion; missing: string | null } {
  if (v2RuntimeConfigured(env)) return { version: "v2", missing: null };
  const missing = (["AGENT_RUNTIME_URL", "AGENT_RUNTIME_API_TOKEN", "AGENT_RUNTIME_TENANT", "AGENT_RUNTIME_DEFINITION"] as const)
    .filter((name) => !env[name]?.trim());
  return { version: "v1", missing: missing.length ? `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not configured` : null };
}

function orgStub(env: ChatEnv, orgId: string) {
  return env.ORG.get(env.ORG.idFromName(orgId)) as unknown as {
    getThread(id: string): Promise<OrgThread | null>;
    getThreadRuntime(threadId: string): Promise<ThreadRuntimeRecord | null>;
    setThreadRuntimeAgent(threadId: string, update: {
      agentId: string;
      model: string | null;
      keyScope: string | null;
      configured?: Record<string, unknown> | null;
    }): Promise<ThreadRuntimeRecord | null>;
    getMember(userId: string): Promise<OrgMember | null>;
    getMembers(): Promise<OrgMember[]>;
    getWorkspaceIntegration(workspaceId: string, integrationId: string, capability: string): Promise<{ created_by?: string | null } | null>;
  };
}

/**
 * The thread's runtime row: its own, or one adopted from the runtime agent
 * ChatThreadDO relays it to (null while that agent's turn runs, or when the
 * thread has none). The adopted row carries no configuration, so the first
 * direct turn configures the agent for the direct path.
 */
export async function directRuntimeRow(
  env: ChatEnv,
  orgId: string,
  threadId: string,
  options: { adopt: boolean },
): Promise<ThreadRuntimeRecord | null> {
  const org = orgStub(env, orgId);
  const row = await org.getThreadRuntime(threadId);
  if (row || !options.adopt) return row;
  const relay = env.CHAT_THREAD.get(env.CHAT_THREAD.idFromName(threadId)) as unknown as {
    relayRuntimeAgent(): Promise<RelayRuntimeAgent | null>;
  };
  const agent = await relay.relayRuntimeAgent();
  if (!agent) return null;
  return await org.setThreadRuntimeAgent(threadId, { ...agent, configured: null });
}

/**
 * Who connected a channel: the OrgDO integration row (where every install and
 * reauth writes), else the WorkspaceDO row a connection installed before OrgDO
 * owned workspace integrations still has.
 */
async function channelConnectionOwner(
  env: ChatEnv,
  org: ReturnType<typeof orgStub>,
  context: ChatContextState,
  connectionId: string,
): Promise<string | null> {
  const scope = { component: "thread_migration", orgId: context.orgId, workspaceId: context.workspaceId, threadId: context.threadId, sampleIndex: connectionId };
  try {
    const owner = (await org.getWorkspaceIntegration(context.workspaceId, connectionId, await mintDoRpcCapability(env, "OrgDO.getWorkspaceIntegration")))?.created_by?.trim();
    if (owner) return owner;
  } catch (error) {
    recordErrorEvent(env, { ...scope, event: "channel_connection_owner_lookup_failed", operation: "org_integration", status: "failed", error });
  }
  if (!env.WORKSPACE) return null;
  try {
    const owner = (await env.WORKSPACE.get(env.WORKSPACE.idFromName(context.workspaceId)).getIntegration(connectionId, await mintDoRpcCapability(env, "WorkspaceDO.getIntegration")))?.created_by?.trim();
    if (owner) return owner;
  } catch (error) {
    recordErrorEvent(env, { ...scope, event: "channel_connection_owner_lookup_failed", operation: "workspace_integration", status: "failed", error });
  }
  return null;
}

/**
 * Who a moved thread's agent acts for: its creator when that is a member;
 * for a channel thread (created by "slack", "telegram", …) the member who
 * connected the channel; else (a "system" scheduled thread) the org's owner.
 */
export async function migrationSubject(env: ChatEnv, thread: OrgThread, context: ChatContextState): Promise<string | null> {
  const org = orgStub(env, context.orgId);
  const creator = thread.created_by?.trim();
  if (creator && await org.getMember(creator)) return creator;
  if (thread.channel_connection_id) {
    const owner = await channelConnectionOwner(env, org, context, thread.channel_connection_id);
    if (owner) return owner;
  }
  const members = await org.getMembers();
  return members.find((member) => member.role === "owner")?.user_id ?? context.userId ?? null;
}

/**
 * Move a thread to the runtime, or say why not. Only a thread of
 * `context.workspaceId` moves; one already on the runtime, or one the DO
 * relays (adopted), needs no import. `dryRun` converts and reports without
 * moving anything.
 */
export async function migrateThreadToRuntime(
  env: ChatEnv,
  context: ChatContextState,
  options: {
    dryRun?: boolean;
    /**
     * A person asked for the thread (opened it, pressed retry): a backoff
     * after a transient failure is ended and the move tried at once. A
     * history the runtime refuses every time keeps its backoff.
     */
    retryBackoff?: boolean;
  } = {},
): Promise<RuntimeMigrationResult> {
  if (!runtimeDirectThreadsEnabled(env)) return { status: "skipped", reason: "the agent runtime is not configured" };
  // Checked before the thread is asked for anything: a move that cannot make
  // its agent must not export the history (up to 12M characters) every time
  // the thread is opened, and it backs off like a refusal, not a blip.
  const target = runtimeMoveTarget(env);
  if (target.missing) return { status: "skipped", reason: `not_configured: ${target.missing}` };
  const org = orgStub(env, context.orgId);
  const thread = await org.getThread(context.threadId);
  if (!thread || thread.workspace_id !== context.workspaceId) return { status: "skipped", reason: "not a thread of this workspace" };
  const existing = await org.getThreadRuntime(context.threadId);
  if (existing) return { status: "runtime", row: existing };
  const chat = env.CHAT_THREAD.get(env.CHAT_THREAD.idFromName(context.threadId)) as unknown as {
    runtimeMigrationStatus(): Promise<{ state: "moving" | "committing" | "moved" | "backoff" | null; retryAt?: number; error?: string }>;
    migrateToRuntime(request: DoMigrationRequest): Promise<DoMigrationResult>;
    clearRuntimeMigrationBackoff(): Promise<boolean>;
  };
  // One cheap question first: a thread moving, moved or backing off needs none of the reads below.
  if (!options.dryRun) {
    const { state, error, retryAt } = await chat.runtimeMigrationStatus();
    // A commit left pending (its alarm lost, say) is finished by whoever opens the thread.
    if (state === "committing") {
      const result = await chat.migrateToRuntime({ context, subject: null });
      return result.status === "relay" ? { status: "busy", reason: "moving" } : result;
    }
    if (state === "moving") return { status: "busy", reason: "moving" };
    if (state === "moved") return { status: "skipped", reason: "moved" };
    if (state === "backoff") {
      const permanent = error !== undefined && KEPT_BACKOFF.test(error);
      if (!options.retryBackoff || permanent || !await chat.clearRuntimeMigrationBackoff()) {
        return { status: "skipped", reason: error ? `backoff: ${error}` : "backoff", ...(retryAt !== undefined ? { retryAt } : {}) };
      }
    }
  }
  // A model the runtime cannot run yet (a custom endpoint, Bedrock's OpenAI models) stays here.
  let resolved: Awaited<ReturnType<typeof resolveThreadRuntimeRoute>>;
  try {
    resolved = await resolveThreadRuntimeRoute(env, context, { persistFallback: false });
  } catch (error) {
    return { status: "skipped", reason: `its model did not resolve: ${error instanceof Error ? error.message : String(error)}` };
  }
  const { route } = resolved;
  if (!route) return { status: "skipped", reason: "no runtime route for its model" };
  // The agent is made on its model's key scope, as a send's would be: the
  // runtime refuses a create under a scope it does not have. Dry runs check it too.
  try {
    if (target.version === "v2") await syncV2RouteKeyScope(env, context, resolved);
    else await syncRouteKeyScope(env, context, resolved);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return error instanceof RuntimeRunRefused
      ? { status: "skipped", reason: `${error.code}: ${message}` }
      : { status: "failed", error: `key scope: ${message}` };
  }
  const agentModel = runtimeAgentModel(context, route, resolved.threadModel, target.version);
  const subject = await migrationSubject(env, thread, context);
  const result = await chat.migrateToRuntime({ context, subject, agentModel, runtimeVersion: target.version, dryRun: options.dryRun });
  if (result.status === "dry_run") return { ...result, model: agentModel.model, keyScope: agentModel.keyScope };
  if (result.status !== "relay") return result;
  if (options.dryRun) return { status: "skipped", reason: "relay (adopted, no import)" };
  const row = await directRuntimeRow(env, context.orgId, context.threadId, { adopt: true });
  return row ? { status: "adopted", row } : { status: "busy", reason: "relay turn running" };
}

/** An attempt's Idempotency-Key: the thread and the attempt's lease, never reused. */
export function runtimeMigrationKey(threadId: string, leaseId: string): string {
  // The runtime takes keys of at most 80 of [A-Za-z0-9_-]: with a UUID thread
  // id, 16 hex characters of the lease leave room (61 in all).
  return `migrate_${threadId}_${leaseId.replace(/-/g, "").slice(0, 16)}`;
}

/** The thread a move's Idempotency-Key names, or null for any other key. */
export function runtimeMigrationKeyThread(key: string | null | undefined): string | null {
  const match = /^migrate_(.+)_[^_]+$/.exec(key ?? "");
  return match ? match[1] : null;
}


/** A runtime agent as GET /v1/agents lists it. */
interface RuntimeAgentSummary {
  id: string;
  key: string | null;
  name: string;
}

export interface OrphanReconcileReport {
  /** Agents made by a move (migrate_ keys) looked at in this page. */
  scanned: number;
  /** Held by their thread's move or runtime row. */
  kept: number;
  /** Held by nothing: deleted, or listed on a dry run. */
  orphans: string[];
  deleted: string[];
  /** Their thread's org is not known here, or a check did not answer: left alone. */
  unverifiable: string[];
  /** Pass as `after` for the next page; null when this was the last. */
  next: string | null;
}

/** Deadline for each call the reconciler makes. */
const RECONCILE_CALL_TIMEOUT_MS = 10_000;

function withDeadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the call timed out")), RECONCILE_CALL_TIMEOUT_MS);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const deadlineFetch: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(RECONCILE_CALL_TIMEOUT_MS) });

/**
 * The backstop against agents a move made and lost track of (a create the
 * runtime finished after chiridion stopped waiting, a cleanup cut off): each
 * tenant agent made under a move's key that neither its thread's move nor its
 * thread's runtime row holds is deleted. A page at a time: at most `limit`
 * move agents (about three calls each) after the agent id `after`, in id
 * order. `dryRun` only lists them.
 */
export async function reconcileRuntimeMigrationOrphans(
  env: ChatEnv,
  options: { dryRun?: boolean; limit?: number; after?: string | null } = {},
): Promise<OrphanReconcileReport> {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const agents = (await runtimeApi(env, "GET", "/v1/agents", undefined, {}, deadlineFetch) as RuntimeAgentSummary[] ?? [])
    .filter((agent) => runtimeMigrationKeyThread(agent.key) && (!options.after || agent.id > options.after))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const page = agents.slice(0, limit);
  const report: OrphanReconcileReport = {
    scanned: 0, kept: 0, orphans: [], deleted: [], unverifiable: [],
    next: agents.length > limit ? page[page.length - 1].id : null,
  };
  for (const agent of page) {
    const threadId = runtimeMigrationKeyThread(agent.key)!;
    report.scanned++;
    const chat = env.CHAT_THREAD.get(env.CHAT_THREAD.idFromName(threadId)) as unknown as {
      runtimeMigrationHolds(agentId: string, key: string | null): Promise<{ holds: boolean; orgId?: string }>;
    };
    try {
      const { holds, orgId } = await withDeadline(chat.runtimeMigrationHolds(agent.id, agent.key));
      if (holds) {
        report.kept++;
        continue;
      }
      if (!orgId) {
        report.unverifiable.push(agent.id);
        continue;
      }
      const row = await withDeadline(orgStub(env, orgId).getThreadRuntime(threadId));
      if (row?.agentId === agent.id) {
        report.kept++;
        continue;
      }
    } catch (error) {
      console.warn("[runtime-migration] could not check an agent a move made", { agentId: agent.id, error });
      report.unverifiable.push(agent.id);
      continue;
    }
    report.orphans.push(agent.id);
    if (options.dryRun) continue;
    await runtimeApi(env, "DELETE", `/v1/agents/${encodeURIComponent(agent.id)}`, undefined, {}, deadlineFetch).then(
      () => report.deleted.push(agent.id),
      (error: unknown) => console.warn("[runtime-migration] could not delete an orphaned agent", { agentId: agent.id, error }),
    );
  }
  return report;
}

/** How long a message waits for a move another request is making (someone opened the thread). */
const MOVING_WAIT_MS = 10_000;
const MOVING_POLL_MS = 500;

/**
 * A backoff a person opening the thread does not end: a refusal the runtime
 * gives this history every time (the DO backs off a day on it), or a runtime
 * that is not configured (nothing a retry changes until it is).
 */
const KEPT_BACKOFF = /^(too_large|invalid_history|not_configured)\b/;

/** Why a thread cannot move for good: it is shown read-only (a channel or schedule re-homes it). */
export type UnmovableReason = "too_large" | "invalid_history" | "no_route";

/**
 * Where a thread's move stands, for a page or a message waiting on it:
 *
 *   runtime   it runs there (the row);
 *   moving    a move is under way (or about to be): wait;
 *   retrying  it failed for now (the runtime, a model that did not resolve,
 *             a backoff): tried again at `retryAt` (null: whenever next asked);
 *   blocked   chiridion cannot move it until something is set up (the
 *             runtime or hosted models not configured, the user's limit or
 *             credits): `message` says what;
 *   readonly  it never will (`reason`): shown read-only;
 *   gone      the result says it moved, or the thread is gone: re-read the row.
 */
export type MoveOutcome =
  | { state: "runtime"; row: ThreadRuntimeRecord }
  | { state: "moving" }
  | { state: "retrying"; retryAt: number | null; error: string }
  | { state: "blocked"; code: string; message: string }
  | { state: "readonly"; reason: UnmovableReason }
  | { state: "gone"; reason: string };

export function classifyMove(result: RuntimeMigrationResult): MoveOutcome {
  if ("row" in result) return { state: "runtime", row: result.row };
  if (result.status === "busy" || result.status === "dry_run") return { state: "moving" };
  if (result.status === "failed") return { state: "retrying", retryAt: result.retryAt ?? null, error: result.error };
  const reason = result.reason.replace(/^backoff: /, "");
  const detail = (text: string) => text.replace(/^[a-z_]+: /, "");
  if (/^too_large\b/.test(reason)) return { state: "readonly", reason: "too_large" };
  if (/^invalid_history\b/.test(reason)) return { state: "readonly", reason: "invalid_history" };
  if (/^(no runtime route\b|no_route: )/.test(reason)) return { state: "readonly", reason: "no_route" };
  if (/^the agent runtime is not configured\b/.test(reason)) {
    return { state: "blocked", code: "not_configured", message: "The agent runtime is not configured on this install, so this conversation cannot move yet." };
  }
  const refused = /^(not_configured|usage_limit|hosted_access): /.exec(reason);
  if (refused) return { state: "blocked", code: refused[1], message: detail(reason) };
  if (reason === "moved" || reason === "thread deleted" || reason === "not a thread of this workspace") return { state: "gone", reason };
  // A backoff after a transient failure, a model that did not resolve just now, anything else.
  return { state: "retrying", retryAt: result.retryAt ?? null, error: reason };
}

/**
 * Move a thread for a message sent to it (a channel's, a schedule's): the
 * runtime row, or where the move stands when there is none yet (waiting a
 * few seconds for a move already under way).
 */
export async function moveThreadForSend(
  env: ChatEnv,
  context: ChatContextState,
): Promise<{ row: ThreadRuntimeRecord } | { row: null; outcome: MoveOutcome }> {
  const result = await migrateThreadToRuntime(env, context).catch((error: unknown): RuntimeMigrationResult => ({
    status: "failed",
    error: error instanceof Error ? error.message : String(error),
  }));
  recordRuntimeMigration(env, context, result);
  const outcome = classifyMove(result);
  if (outcome.state === "runtime") return { row: outcome.row };
  const org = orgStub(env, context.orgId);
  if (outcome.state === "gone") {
    // "moved" between the row read and the DO's answer: the row is there now.
    const row = await org.getThreadRuntime(context.threadId);
    return row ? { row } : { row: null, outcome };
  }
  if (outcome.state !== "moving") return { row: null, outcome };
  for (let waited = 0; waited < MOVING_WAIT_MS; waited += MOVING_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, MOVING_POLL_MS));
    const row = await org.getThreadRuntime(context.threadId);
    if (row) return { row };
  }
  return { row: null, outcome };
}

/**
 * The runtime row for a message on a thread that may still be on
 * ChatThreadDO: moved first. Null when it cannot take the message now (the
 * move is under way elsewhere past a short wait, failed, or cannot happen).
 */
export async function migrateThreadOnSend(env: ChatEnv, context: ChatContextState): Promise<ThreadRuntimeRecord | null> {
  return (await moveThreadForSend(env, context)).row;
}
