/**
 * Threads that run directly on the hosted agent runtime, with no
 * ChatThreadDO (plans/runtime-threads-direct.md §4). Chiridion keeps one
 * OrgDO row per thread (`thread_runtime`: the agent's id and the configuration
 * last applied) and no transcript; the browser reads the agent itself with a
 * short-lived browser token minted here. Every write goes through these
 * functions, which call the runtime's tenant API with chiridion's operator
 * token after the caller checked access.
 */
import { mintDoRpcCapability } from "../../../../src/lib/do-rpc-capability";
import { parseSkillInvocation } from "../../../../src/lib/workspace-skills";
import { resolveMessageAuthorDisplayName } from "../../../../src/lib/message-author";
import {
  RUNTIME_TOOL_PREFIX,
  SCRATCH_MOUNT,
  V2_BROWSER_SESSION,
  runtimeDirectThreadsEnabled as directThreadsEnabled,
  v2RuntimeConfigured,
  type RuntimeInputAnswer,
} from "../../../../src/lib/agent-runtime-shared";
import type { ChatContextState, ChatEnv } from "../chat-thread/types";
import type { OrgDO, ThreadRuntimeAgentUpdate, ThreadRuntimeRecord } from "../identity/org-do";
import { ChatThreadMetadata, type ChatThreadMetadataEnv } from "../chat-thread/metadata";
import { hasInstalledWorkspaceGuidance, RUNTIME_PROMPT_VERSION, runtimePromptConfiguration } from "./runtime-prompt";
import { isOrgBanned } from "../ban-list";
import { injectFileSafetyMessage, isUnsafeUploadPath } from "../file-safety";
import { parseUploadRefs } from "../../../../src/lib/chat-attachment-refs";
import { buildWorkspaceScopedR2Key } from "../../../../src/lib/workspace-r2-paths";
import { applyMentionContext } from "../mention-context";
import { WorkspaceFilesystemClient } from "../workspace-filesystem-do";
import { HOSTED_KEY_SCOPE } from "./key-scopes";
import { CAMEL_CODE_RUNTIME_MODEL, runtimeRunLimits, V2_UNCAPPED_COMPACT_THRESHOLD_TOKENS, v2CompactThresholdTokens, v2WireKeyScope } from "./model-routes";
import { retryTransientDurableObjectRpc } from "../../../../src/lib/do-rpc-retry.server";
import { RuntimeApiError, runtimeApi, runtimeUrl } from "./runtime-api";
import { attachV2Uploads, createV2ThreadAgent, isV2NativeImageContentType, v2AgentPath, v2Json, type V2Run } from "./runtime-v2";
import {
  requireAvailableWorkspaceGuidance,
  tryLoadWorkspaceAgentGuidance,
  UNAVAILABLE_WORKSPACE_GUIDANCE,
  prepareThreadRuntimeRun,
  resolveThreadRuntimeRoute,
  RuntimeRunRefused,
  runtimeSystemPromptAppend,
  timed,
  type PreparedRuntimeRun,
  type SendTimings,
  type WorkspaceAgentGuidance,
  type ThreadModelFallback,
} from "./run-gates";
import { recordRuntimeAgentPrewarm, recordRuntimeSendTiming } from "./runtime-thread-telemetry";
import { recordErrorEvent, recordObservabilityEvent } from "../observability";
import { pinnedV2AgentKey, v2ThreadAgentKey, type DoHistorySeedResult, type HistorySeedRecord } from "./v2-history";
import { recordWorkspaceThreadStreaming } from "../thread-status";
import { reserveCamelCodeRuntimeTurn, settleCamelCodeRuntimeTurn } from "./camel-code-allowance";
import { CamelCodeDailyLimitError } from "../user-llm-usage-policy";
import type { CamelCodeAllowanceSnapshot } from "../../../../src/lib/camel-code-allowance";
import { normalizeLlmModel } from "../../../../src/lib/llm-provider-config";

/** How long a browser token lives; the watcher renews it a minute before. */
export const BROWSER_TOKEN_TTL_SECONDS = 900;

/**
 * The event types a thread viewer's token receives: the ones the watcher
 * folds messages from, plus what the chat shows live (tool progress, inputs,
 * compaction and retries). The runtime's own frames are never sent.
 */
export const BROWSER_TOKEN_EVENTS = [
  "agent_start", "agent_end", "turn_opened", "message_start", "message_update", "message_end",
  "message_retracted", "event_omitted",
  "tool_execution_start", "tool_execution_update", "tool_execution_end",
  "input_required", "input_resolved", "compaction_start", "compaction_end",
  "auto_retry_start", "auto_retry_end",
] as const;

export interface RuntimeThreadSender {
  userId: string;
  userName: string | null;
  userEmail: string | null;
}

type AcceptedRuntimeTurn = {
  status: "accepted"; requestId: string; agentId: string; fallback: ThreadModelFallback | null;
  runId?: string; runStatus?: V2Run["status"];
};
export type V2TurnReceipt = AcceptedRuntimeTurn & { runId: string; runStatus: V2Run["status"] };

export type RuntimeTurnResult =
  | AcceptedRuntimeTurn
  | { status: "busy" | "error"; error: string; code?: string; details?: CamelCodeAllowanceSnapshot };

/** Whether threads run on the runtime here: either CamelRun v2 or self-host v1 is configured. */
export function runtimeDirectThreadsEnabled(env: Partial<ChatEnv>): boolean {
  return directThreadsEnabled(env);
}

/**
 * Pin a new thread to the runtime, when its model has a runtime route. The
 * row is the thread's backend from then on. Null: the thread cannot run (the
 * runtime is not configured, or its model has no route there).
 * `pendingFirstMessage`: the first message the thread's page sends (as its
 * creator), kept on the row until a send is accepted.
 */
export async function pinNewThreadToRuntime(
  env: ChatEnv,
  context: ChatContextState,
  options: { pendingFirstMessage?: string | null } = {},
): Promise<ThreadRuntimeRecord | null> {
  if (!runtimeDirectThreadsEnabled(env)) return null;
  let route: Awaited<ReturnType<typeof resolveThreadRuntimeRoute>>["route"];
  try {
    ({ route } = await resolveThreadRuntimeRoute(env, context, { persistFallback: false }));
  } catch (error) {
    console.warn("[runtime-thread] new thread not pinned: its model did not resolve", error);
    return null;
  }
  if (!route) return null;
  const org = orgStub(env, context.orgId);
  const firstMessage = options.pendingFirstMessage ?? null;
  const pinned = v2RuntimeConfigured(env)
    ? await org.pinThreadRuntime(context.threadId, firstMessage, "v2")
    : await org.pinThreadRuntime(context.threadId, firstMessage);
  if (!pinned) return null;
  return await org.getThreadRuntime(context.threadId);
}

/**
 * Promote a dormant legacy v1 thread row to CamelRun v2 on first open or send,
 * creating a v2 agent and switching OrgDO to it so users never hit retired v1.
 */
export async function ensureLegacyThreadPromotedToV2(
  env: ChatEnv,
  context: ChatContextState,
  row: ThreadRuntimeRecord,
  userId: string | null,
  preparedRun?: PreparedRuntimeRun,
): Promise<ThreadRuntimeRecord> {
  if (row.runtimeVersion === "v2" && row.agentId) return row;
  if (!v2RuntimeConfigured(env)) return row;
  return (await promoteLegacyThread(env, context, row, userId, preparedRun)).row;
}

async function promoteLegacyThread(
  env: ChatEnv, context: ChatContextState, row: ThreadRuntimeRecord, userId: string | null, preparedRun?: PreparedRuntimeRun,
) {
  const org = orgStub(env, context.orgId);
  const thread = await org.getThread(context.threadId).catch(() => null);
  const subject = thread?.created_by?.trim() || userId || context.userId || context.orgId;
  let model = preparedRun?.model ?? null;
  let keyScope = preparedRun ? preparedRun.keyScope : (row.keyScope ?? null);
  let thinkingLevel = preparedRun?.thinkingLevel ?? (typeof row.configured?.thinkingLevel === "string" ? row.configured.thinkingLevel : null);
  if (!preparedRun) {
    try {
      const resolved = await resolveThreadRuntimeRoute(env, context, { persistFallback: false });
      if (resolved.route) {
        model = resolved.route.model;
        keyScope = resolved.route.kind === "scope" ? resolved.route.keyScope : null;
      }
    } catch {
      // Fall back to stored or default hosted model below so the thread still opens cleanly.
    }
  }
  model ||= row.model || CAMEL_CODE_RUNTIME_MODEL;
  thinkingLevel ||= model === CAMEL_CODE_RUNTIME_MODEL ? "low" : "medium";
  const v1AgentId = row.agentId?.startsWith("client_") ? row.agentId : null;
  const agentKey = v1AgentId ? `chiridion-thread-${context.threadId}-v2` : `chiridion-thread-${context.threadId}`;
  const compactThresholdTokens = v2CompactThresholdTokens(model);
  const guidance = preparedRun ? preparedRun.workspaceGuidance : await tryLoadWorkspaceAgentGuidance(env, context);
  await checkInstalledGuidance(env, context, row, guidance);
  let historySeed: HistorySeedRecord | undefined;
  return applyRuntimeGuidance(env, context, guidance, async snapshot => {
    const agentId = await createV2ThreadAgent(
      env, context, subject, model, snapshot ?? UNAVAILABLE_WORKSPACE_GUIDANCE, agentKey, v2WireKeyScope(keyScope),
    );
    // Seed the v2 agent with the history ChatThreadDO still holds from before the move to v1.
    historySeed ??= await seedV2AgentHistory(env, context, agentId, "promote");
    return {
      agentId, model, keyScope, runtimeVersion: "v2",
      configured: {
        thinkingLevel, agentKey, historySeed,
        ...(compactThresholdTokens !== undefined && { compactThresholdTokens }),
        ...(v1AgentId ? { migratedFromV1AgentId: v1AgentId } : {}),
      },
    };
  }, "promote");
}

/**
 * Seed a v2 agent with the history ChatThreadDO holds for its thread
 * (seedRuntimeAgentHistory). Never throws: a seed that failed is recorded on
 * the row (and in ERROR_ANALYTICS) for repairPromotedThreadHistory, and the
 * thread stays usable meanwhile.
 */
export async function seedV2AgentHistory(
  env: ChatEnv,
  context: ChatContextState,
  agentId: string,
  operation: "promote" | "repair",
): Promise<HistorySeedRecord> {
  const at = Date.now();
  const ids = { orgId: context.orgId, workspaceId: context.workspaceId, threadId: context.threadId };
  try {
    const chat = env.CHAT_THREAD.get(env.CHAT_THREAD.idFromName(context.threadId)) as unknown as {
      seedRuntimeAgentHistory(agentId: string): Promise<DoHistorySeedResult>;
    };
    const result = await chat.seedRuntimeAgentHistory(agentId);
    recordObservabilityEvent(env, {
      event: "runtime_v2_history_seed",
      component: "runtime_thread",
      operation,
      ...ids,
      status: result.status,
      count: "messageCount" in result ? result.messageCount : 0,
    });
    switch (result.status) {
      case "seeded":
        return { status: "seeded", source: "do", imported: result.imported, messageCount: result.messageCount, archived: result.archived, at };
      case "already":
        return { status: "already", messageCount: result.messageCount, at };
      case "empty":
        return { status: "empty", at };
      case "too_large":
        return { status: "failed", error: "too_large", at };
    }
  } catch (error) {
    recordErrorEvent(env, { event: "runtime_v2_history_seed_failed", component: "runtime_thread", operation, ...ids, status: "failed", error });
    return { status: "failed", error: error instanceof Error ? error.message : String(error), at };
  }
}

/** What a row's `configured` carries from one configuration to the next: the agent's key, origin and history seed. */
function carriedConfiguration(row: ThreadRuntimeRecord): Record<string, unknown> {
  const carried: Record<string, unknown> = {};
  for (const name of ["agentKey", "migratedFromV1AgentId", "historySeed"]) {
    if (row.configured?.[name] !== undefined) carried[name] = row.configured[name];
  }
  return carried;
}

function orgStub(env: ChatEnv, orgId: string) {
  return env.ORG.get(env.ORG.idFromName(orgId)) as unknown as {
    getThread(id: string): Promise<{ created_by?: string | null } | null>;
    getThreadRuntime(threadId: string): Promise<ThreadRuntimeRecord | null>;
    pinThreadRuntime(threadId: string, pendingFirstMessage?: string | null, version?: "v1" | "v2"): Promise<boolean>;
    clearThreadPendingFirstMessage(threadId: string): Promise<void>;
    getWorkspaceIntegrations(workspaceId: string, capability: string): Promise<Parameters<typeof applyMentionContext>[1]["integrations"]>;
  };
}

/** At most this many uploads are attached to one message (the runtime's limit), and each at most this large. */
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024;

/**
 * The uploads a message references (`(user uploaded file to uploads/…)`), which
 * stay in R2 as their home, streamed to the agent as attachments of this
 * request as well: the runtime shows images and PDFs to the model natively and
 * names the rest. Best effort: a file that is unsafe, missing, too large or
 * fails to upload is only referenced, as before. Retries rewrite the same
 * paths (uploads/<requestId>/<name>).
 */
async function attachUploads(
  env: ChatEnv,
  context: ChatContextState,
  agentId: string,
  requestId: string,
  text: string,
): Promise<Array<{ path: string }>> {
  const refs = parseUploadRefs(text).refs.filter((ref) => ref.kind === "user_upload").slice(0, MAX_ATTACHMENTS);
  const files: Array<{ path: string }> = [];
  for (const ref of refs) {
    if (isUnsafeUploadPath(ref.filename)) continue;
    try {
      const object = await env.R2_BUCKET.get(buildWorkspaceScopedR2Key(context.orgId, context.workspaceId, `user-uploads/${ref.filename}`));
      if (!object) continue;
      if (object.size > MAX_ATTACHMENT_BYTES) {
        await object.body.cancel();
        continue;
      }
      const response = await fetch(
        `${runtimeUrl(env)}/v1/agents/${encodeURIComponent(agentId)}/uploads/${encodeURIComponent(requestId)}/${encodeURIComponent(ref.originalName)}`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${env.AGENT_RUNTIME_API_TOKEN ?? ""}`,
            "Content-Type": object.httpMetadata?.contentType || "application/octet-stream",
            "Content-Length": String(object.size),
          },
          body: object.body,
        },
      );
      const saved = await response.json().catch(() => null) as { path?: unknown } | null;
      if (!response.ok || typeof saved?.path !== "string") {
        console.warn("[runtime-thread] could not attach an upload", { status: response.status, file: ref.filename });
        continue;
      }
      files.push({ path: saved.path });
    } catch (error) {
      console.warn("[runtime-thread] could not attach an upload", { file: ref.filename, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return files;
}

async function withMentions(env: ChatEnv, context: ChatContextState, safe: string): Promise<string> {
  if (!safe.includes("@")) return safe;
  const [integrations, projects] = await Promise.all([
    onceMore("mention_integrations", async () => orgStub(env, context.orgId).getWorkspaceIntegrations(context.workspaceId, await mintDoRpcCapability(env, "OrgDO.getWorkspaceIntegrations"))).catch((error) => {
      console.error("[runtime-thread] getWorkspaceIntegrations for mentions failed", error);
      return [];
    }),
    onceMore("mention_projects", () => new WorkspaceFilesystemClient(env, context.workspaceId).listProjects()).catch((error) => {
      console.error("[runtime-thread] listProjects for mentions failed", error);
      return [];
    }),
  ]);
  return applyMentionContext(safe, { integrations, projects }).content;
}

function modelText(content: string, invocationText: string, guidance: WorkspaceAgentGuidance | null): string {
  const invocation = parseSkillInvocation(invocationText);
  if (!invocation || !guidance?.skills.some(skill => skill.name === invocation.name)) return content;
  const { name } = invocation;
  return [
    content,
    "",
    "<camelai system message>",
    `The user started this message with /${name}, a skill written by this workspace's members. Before doing anything else, call \`${RUNTIME_TOOL_PREFIX}read_skill({ skill: "${name}" })\` and follow it for this request. The rest of the message, if any, is the input for the skill.`,
    "</camelai system message>",
  ].join("\n");
}

/**
 * What chiridion records on a runtime thread's user message (runtime
 * `metadata`, never shown to the model): its source, and the thread it
 * belongs to, so the run's webhook events route without a lookup.
 */
export function runtimeMessageMetadata(context: ChatContextState, source: string): Record<string, string> {
  return { source, org: context.orgId, workspace: context.workspaceId, thread: context.threadId };
}

/** Where a runtime agent's thread is, by agent id: for events of runs no chiridion message started. */
export function runtimeAgentThreadKey(agentId: string): string {
  return `agent-runtime:thread-of:${agentId}`;
}

/** Remember the agent's thread once: an agent keeps its thread, and a key takes one write a second. */
async function rememberAgentThread(env: ChatEnv, agentId: string, context: ChatContextState): Promise<void> {
  const key = runtimeAgentThreadKey(agentId);
  if (await env.APP_KV.get(key).catch(() => null)) return;
  await env.APP_KV.put(key, JSON.stringify({
    org: context.orgId,
    workspace: context.workspaceId,
    thread: context.threadId,
  })).catch((error: unknown) => console.error("[runtime-thread] failed to remember an agent's thread", error));
}

type ConfiguredThreadAgent = { agentId: string; guidance: WorkspaceAgentGuidance | null };
type GuidanceApplyTarget = "create" | "claim" | "promote" | { row: ThreadRuntimeRecord; modelConfigurationChanged: boolean };

async function checkInstalledGuidance(env: ChatEnv, context: ChatContextState, row: ThreadRuntimeRecord | null | undefined,
  guidance: WorkspaceAgentGuidance | null) {
  if (guidance !== null || !row?.agentId) return;
  if (!hasInstalledWorkspaceGuidance(row.configured?.workspaceGuidance)) {
    // Another send may have installed instructions since this caller read its row.
    const latest = await orgStub(env, context.orgId).getThreadRuntime(row.threadId);
    if (latest?.agentId !== row.agentId || !hasInstalledWorkspaceGuidance(latest.configured?.workspaceGuidance)) return;
  }
  requireAvailableWorkspaceGuidance(guidance);
}

// Any write that installs instructions on a shared agent completes its ticket with the row write.
async function applyRuntimeGuidance(
  env: ChatEnv, context: ChatContextState, guidance: WorkspaceAgentGuidance | null,
  write: (guidance: WorkspaceAgentGuidance | null) => Promise<ThreadRuntimeAgentUpdate>,
  target: GuidanceApplyTarget,
): Promise<ConfiguredThreadAgent & { row: ThreadRuntimeRecord }> {
  const org = env.ORG.get(env.ORG.idFromName(context.orgId));
  let row: ThreadRuntimeRecord | null | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) guidance = requireAvailableWorkspaceGuidance(await tryLoadWorkspaceAgentGuidance(env, context));
    if (guidance === null && typeof target === "object") {
      row = target.modelConfigurationChanged
        ? await org.setThreadRuntimeModelConfiguration(context.threadId, await write(null))
        : target.row;
      await checkInstalledGuidance(env, context, row, guidance);
      break;
    }

    // Creates must install the base prompt even when its workspace revision is unknown.
    const generation = guidance ? Number.parseInt(guidance.revision ?? "0", 10) : null;
    const apply = await org.beginGuidanceApply(context.threadId, generation, Boolean(guidance?.instructions || guidance?.skills.length));
    if (!apply.proceed) {
      requireAvailableWorkspaceGuidance(guidance);
      continue;
    }

    let update: ThreadRuntimeAgentUpdate;
    try {
      update = await write(guidance);
    } catch (error) {
      await org.endGuidanceApply(context.threadId, apply.ticket);
      throw error;
    }
    const revision = (guidance ?? UNAVAILABLE_WORKSPACE_GUIDANCE).revision;
    update.configured = { ...update.configured, ...runtimePromptConfiguration(revision) };
    const mode = target === "claim" || target === "promote" ? target : "set";
    const finish = (): Promise<ReturnType<OrgDO["endGuidanceApply"]>> =>
      org.endGuidanceApply(context.threadId, apply.ticket, update, mode);
    const result = target === "promote" ? await onceMore("promote_v2", finish) : await finish();
    if (result.clean) {
      row = result.row;
      // A concurrent promotion may have pinned a different agent.
      if (row?.agentId !== update.agentId) await checkInstalledGuidance(env, context, row, guidance);
      break;
    }
  }
  if (row === undefined) {
    throw new RuntimeApiError("This workspace's instructions changed while sending. Try again.", 503, "workspace_guidance_changed");
  }
  if (!row?.agentId) throw new RuntimeApiError("The chat runtime changed. Refresh and retry the message.", 409, "runtime_changed");
  return { agentId: row.agentId, guidance, row };
}

/**
 * Create the thread's agent, idempotently per thread. The runtime's create is
 * an upsert per Idempotency-Key: the same key always answers the same agent,
 * reconfigured to what this call asks for.
 */
async function createThreadAgent(
  env: ChatEnv,
  context: ChatContextState,
  run: PreparedRuntimeRun,
  runtimeVersion?: "v2",
  claimOnly = false,
): Promise<ConfiguredThreadAgent> {
  const thread = await orgStub(env, context.orgId).getThread(context.threadId);
  const subject = thread?.created_by?.trim() || context.userId || "";
  return applyRuntimeGuidance(env, context, run.workspaceGuidance, async guidance => {
    const made = madeConfiguration(run);
    if (runtimeVersion === "v2") {
      const agentId = await createV2ThreadAgent(env, context, subject, run.model, guidance ?? UNAVAILABLE_WORKSPACE_GUIDANCE, undefined, run.keyScope);
      return { ...made, agentId, runtimeVersion, configured: { ...made.configured, agentKey: v2ThreadAgentKey(context.threadId) } };
    }
    const runLimits = runtimeRunLimits(run.model);
    const created = await runtimeApi(env, "POST", "/v1/agents", {
      definition: env.AGENT_RUNTIME_DEFINITION,
      name: context.threadId,
      type: "camelai-thread",
      ttlSeconds: null,
      model: run.model,
      ...(run.keyScope ? { keyScope: run.keyScope } : {}),
      ...(run.modelHeaders ? { modelHeaders: run.modelHeaders } : {}),
      thinkingLevel: run.thinkingLevel,
      ...(runLimits ? { runLimits } : {}),
      systemPromptAppend: runtimeSystemPromptAppend(env, context, guidance ?? UNAVAILABLE_WORKSPACE_GUIDANCE),
      fileTools: false,
      ...(subject ? { subject } : {}),
      context: { org: context.orgId, workspace: context.workspaceId, thread: context.threadId },
    }, { "Idempotency-Key": `thread_${context.threadId}` }) as { id?: unknown };
    if (typeof created?.id !== "string") throw new Error("Agent runtime returned no agent id");
    return { ...made, agentId: created.id };
  }, claimOnly ? "claim" : "create");
}

/**
 * The configuration recorded for an agent made for `run` (see ensureConfiguredAgent).
 * `compactThresholdTokens` is what a v2 agent was given (createV2ThreadAgent); v1 does not read it.
 */
function madeConfiguration(run: PreparedRuntimeRun) {
  const compactThresholdTokens = v2CompactThresholdTokens(run.model);
  return {
    model: run.model,
    keyScope: run.keyScope,
    configured: {
      thinkingLevel: run.thinkingLevel,
      ...(compactThresholdTokens !== undefined ? { compactThresholdTokens } : {}),
    },
  };
}

/**
 * Create a new thread's agent ahead of its first send, so the send finds it
 * made (plans/runtime-threads-direct.md §4.2: configure is most of a first
 * send). Started by the new-chat action, in the background, as the thread's
 * page loads. It runs the same run gates as a send (as `userId`), and makes
 * nothing when they refuse: the send says why. Creating is idempotent per
 * thread (the agent's Idempotency-Key), so a send that races it makes, or
 * finds, the same agent, and records the same row. Never throws.
 */
export async function prewarmThreadAgent(
  env: ChatEnv,
  context: ChatContextState,
  userId: string | null,
): Promise<string | null> {
  const startedAt = Date.now();
  let createMs = 0;
  try {
    const org = orgStub(env, context.orgId);
    const row = await org.getThreadRuntime(context.threadId);
    if (!row || row.agentId) {
      recordRuntimeAgentPrewarm(env, context, { status: row ? "exists" : "no_row", durationMs: Date.now() - startedAt });
      return row?.agentId ?? null;
    }
    let run: PreparedRuntimeRun;
    try {
      run = await prepareThreadRuntimeRun(env, context, userId, row);
    } catch (error) {
      if (!(error instanceof RuntimeRunRefused)) throw error;
      recordRuntimeAgentPrewarm(env, context, { status: "refused", code: error.code, durationMs: Date.now() - startedAt });
      return null;
    }
    const createStartedAt = Date.now();
    const { agentId } = await onceMore("prewarm_agent", () => createThreadAgent(env, context, run, row.runtimeVersion, true));
    createMs = Date.now() - createStartedAt;
    recordRuntimeAgentPrewarm(env, context, { status: "created", durationMs: Date.now() - startedAt, createMs });
    return agentId;
  } catch (error) {
    console.warn("[runtime-thread] could not create a new thread's agent ahead of its first send", error);
    recordRuntimeAgentPrewarm(env, context, { status: "exception", durationMs: Date.now() - startedAt, createMs, error });
    return null;
  }
}

/** Whether the agent already has `requestId`: a retried send, which changes nothing. */
async function retriedRequest(env: ChatEnv, agentId: string, requestId: string): Promise<boolean> {
  return await runtimeApi(env, "GET", `/v1/agents/${encodeURIComponent(agentId)}/requests/${encodeURIComponent(requestId)}`).then(() => true, (error) => {
    if (error instanceof RuntimeApiError && error.status === 404) return false;
    throw error;
  });
}

/**
 * The thread's agent, created on first use and configured for
 * this send where the model, key scope or instructions changed. The usual
 * send changes none of them and makes no runtime call here. The budget is not
 * the agent's: each prompt carries its run's own spend limit. An agent given a
 * limit of its own by an earlier release has it removed.
 */
async function ensureConfiguredAgent(
  env: ChatEnv,
  context: ChatContextState,
  row: ThreadRuntimeRecord,
  run: PreparedRuntimeRun,
  requestId: string,
  timings: SendTimings,
): Promise<ConfiguredThreadAgent> {
  if (!row.agentId) return createThreadAgent(env, context, run, row.runtimeVersion);
  await checkInstalledGuidance(env, context, row, run.workspaceGuidance);
  const id = row.agentId;
  const current = { agentId: id, guidance: run.workspaceGuidance };
  const promptChanged = run.workspaceGuidance !== null && (row.configured?.promptVersion !== RUNTIME_PROMPT_VERSION
    || (row.configured?.workspaceGuidance ?? null) !== run.workspaceGuidance.revision);
  if (row.runtimeVersion === "v2") {
    // camelCode's context cap (v2CompactThresholdTokens): an agent made before
    // chiridion sent it gets it on its next send; one that leaves camelCode
    // has it lifted, since camelRun keeps a threshold a PUT leaves out.
    const recordedThreshold = typeof row.configured?.compactThresholdTokens === "number" ? row.configured.compactThresholdTokens : undefined;
    const threshold = v2CompactThresholdTokens(run.model);
    const thresholdChanged = recordedThreshold !== threshold;
    const modelConfigurationChanged = row.model !== run.model || (row.keyScope ?? null) !== (run.keyScope ?? null) || thresholdChanged;
    if (modelConfigurationChanged || promptChanged) {
      const clearScope = Boolean(v2WireKeyScope(row.keyScope)) && !v2WireKeyScope(run.keyScope);
      // PUT under the key the agent was made with: the row's, or (a row from
      // before rows recorded it, such as a recovered thread's `-v1rec-<ms>`)
      // the one camelRun reports for the pinned agent. The row then records it.
      const { key, source } = await pinnedV2AgentKey(env, row);
      if (source === "runtime") {
        recordObservabilityEvent(env, {
          event: "runtime_v2_agent_key_resolved",
          component: "runtime_thread",
          operation: "send",
          status: key === v2ThreadAgentKey(context.threadId) ? "default" : "other",
          orgId: context.orgId,
          workspaceId: context.workspaceId,
          threadId: context.threadId,
        });
      }
      return applyRuntimeGuidance(env, context, run.workspaceGuidance, async guidance => {
        const updated = await createV2ThreadAgent(
          env,
          context,
          context.userId ?? context.orgId,
          run.model,
          guidance,
          key,
          clearScope ? null : (v2WireKeyScope(run.keyScope) ?? undefined),
          threshold === undefined && recordedThreshold !== undefined
            ? { compactThresholdTokens: V2_UNCAPPED_COMPACT_THRESHOLD_TOKENS }
            : {},
        );
        if (updated !== id) {
          console.error("[runtime-thread] the v2 key of the thread's agent names another agent", { threadId: context.threadId, key, pinned: id, returned: updated });
          throw new RuntimeApiError("Chiridion's pinned v2 agent changed", 409, "v2_agent_mismatch");
        }
        const made = madeConfiguration(run);
        return {
          agentId: id,
          ...made,
          configured: { ...carriedConfiguration(row), ...made.configured, agentKey: key },
          runtimeVersion: "v2",
        };
      }, { row, modelConfigurationChanged });
    }
    return current;
  }
  const modelChanged = row.model !== run.model;
  // A model with run limits of chiridion's own (camelCode's context cap) sets
  // them; leaving it removes them, so they never outlive the model.
  const limitsChanged = modelChanged && (runtimeRunLimits(run.model) !== null || runtimeRunLimits(row.model) !== null);
  const scopeChanged = (row.keyScope ?? null) !== run.keyScope;
  const { spendLimitUsd: agentLimit, spendLimitSetAt: _setAt, workspaceGuidance: _oldGuidance, ...configured } = row.configured ?? {};
  // A limit an earlier release set on the agent itself (each run carries its own now).
  const limitLeft = agentLimit !== undefined && agentLimit !== null;
  const modelConfigurationChanged = modelChanged || scopeChanged || limitLeft;
  if (!modelConfigurationChanged && !promptChanged) return current;
  if (await timed(timings, "activity", () => retriedRequest(env, id, requestId))) return current;
  return applyRuntimeGuidance(env, context, run.workspaceGuidance, async guidance => {
    await timed(timings, "patch", () => runtimeApi(env, "PATCH", `/v1/agents/${encodeURIComponent(id)}/configuration`, {
      requestId: `run_${crypto.randomUUID()}`,
      ...(limitLeft ? { spendLimit: null } : {}),
      ...(modelChanged ? { model: run.model, thinkingLevel: run.thinkingLevel } : {}),
      ...(limitsChanged ? { runLimits: runtimeRunLimits(run.model) } : {}),
      ...(scopeChanged ? { keyScope: run.keyScope, modelHeaders: run.modelHeaders } : {}),
      ...(guidance && { systemPromptAppend: runtimeSystemPromptAppend(env, context, guidance) }),
    }));
    return {
      agentId: id,
      model: run.model,
      keyScope: run.keyScope,
      configured: {
        ...configured,
        thinkingLevel: modelChanged ? run.thinkingLevel : row.configured?.thinkingLevel ?? run.thinkingLevel,
      },
    };
  }, { row, modelConfigurationChanged });
}

/**
 * Show the thread running from `startedAt`, when the message was taken, ahead
 * of the run's run.started (which keeps this start). True when marked, so a
 * send that fails can take the mark back.
 */
async function markThreadRunning(env: ChatEnv, context: ChatContextState, startedAt: number): Promise<boolean> {
  return await onceMore("mark_thread_running", () =>
    recordWorkspaceThreadStreaming(env, context.workspaceId, context.threadId, true, { startedAt }))
    .then(() => true, (error: unknown) => {
      console.warn("[runtime-thread] could not mark the thread running", error);
      return false;
    });
}

/**
 * A send's idempotent Durable Object work, tried once more when the object
 * was reset under it ("Network connection lost", "Durable Object reset":
 * typically a deploy), and never for anything else.
 */
function onceMore<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  return retryTransientDurableObjectRpc(`runtime_send.${operation}`, fn, { attempts: 2 });
}

/** Take back the running mark this send made, and never another turn's. */
async function unmarkThreadRunning(env: ChatEnv, context: ChatContextState, startedAt: number): Promise<void> {
  await recordWorkspaceThreadStreaming(env, context.workspaceId, context.threadId, false, {
    clearOnlyIfRunning: true,
    clearRunningStartedAt: startedAt,
  }).catch((error: unknown) => console.warn("[runtime-thread] could not clear the thread's running mark", error));
}

export type RuntimeSubmission = { agentId: string; clientMessageId: string; initialGoalId: string | null };

type RuntimeTurnInput = {
  context: ChatContextState;
  row: ThreadRuntimeRecord;
  sender: RuntimeThreadSender;
  text: string;
  invocationText?: string;
  clientMessageId: string;
  source?: string;
  /** Trusted scheduler only: clock-triggered runs have separate plan bounds. */
  skipCamelCodeAllowance?: boolean;
  beforeSubmit?(submission: RuntimeSubmission): Promise<void>;
  /** Release the allowance when the caller cancels a superseded turn. */
  afterAccepted?(result: V2TurnReceipt): Promise<boolean>;
  allowModelFallback?: boolean;
  waitUntil(promise: Promise<unknown>): void;
};

/**
 * Send a user's message to a runtime thread (plans/runtime-threads-direct.md
 * §4.2): the ban check and the run gates as the sender, at once; the thread
 * marked running while the agent is created or configured; then `prompt`
 * with `requestId` = the client's message id, so a retry is the same
 * request. A message sent while a turn runs is queued as the next turn.
 * Thread bookkeeping (last message, title) runs after, in `waitUntil`. Every
 * send records where its time went (runtime_thread_send_timing).
 */
export async function startRuntimeTurn(env: ChatEnv, input: RuntimeTurnInput): Promise<RuntimeTurnResult> {
  const startedAt = Date.now();
  const timings: SendTimings = {};
  let result: RuntimeTurnResult | undefined;
  try {
    result = await sendRuntimeTurn(env, input, startedAt, timings);
    return result;
  } finally {
    recordRuntimeSendTiming(env, input.context, {
      firstSend: !input.row.agentId,
      status: result?.status ?? "exception",
      code: result && result.status !== "accepted" ? result.code : null,
      durationMs: Date.now() - startedAt,
      timings,
    });
  }
}

async function sendRuntimeTurn(
  env: ChatEnv,
  input: RuntimeTurnInput,
  startedAt: number,
  timings: SendTimings,
): Promise<RuntimeTurnResult> {
  const { context, sender } = input;
  const text = input.text.trim();
  if (!text) return { status: "error", error: "Empty message" };
  const [banned, prepared] = await Promise.all([
    timed(timings, "ban", () => isOrgBanned(env.APP_KV, { orgId: context.orgId })),
    timed(timings, "prepare", () => prepareThreadRuntimeRun(env, context, sender.userId, input.row, timings, input.allowModelFallback)).then(
      (run) => ({ run }),
      (error: unknown) => {
        if (error instanceof RuntimeRunRefused) return { refused: error };
        throw error;
      },
    ),
  ]);
  if (banned) return { status: "error", error: "Organization is blocked" };
  if ("refused" in prepared) return { status: "error", error: prepared.refused.message, code: prepared.refused.code };
  const { run } = prepared;
  let allowance: Awaited<ReturnType<typeof reserveCamelCodeRuntimeTurn>> = null;
  if (run.camelCodeHosted && !input.skipCamelCodeAllowance) {
    try {
      allowance = await reserveCamelCodeRuntimeTurn(env, context, input.clientMessageId, run.orgInfo);
    } catch (error) {
      if (error instanceof CamelCodeDailyLimitError) {
        return { status: "error", error: error.message, code: error.code, details: error.details };
      }
      throw error;
    }
  }
  const name = resolveMessageAuthorDisplayName(sender.userName, sender.userEmail);
  // Running from when the message was taken, and before the prompt, so the
  // run's own events can end the mark but a quick run never finds it after.
  const marked = markThreadRunning(env, context, startedAt);
  let agentId: string;
  let request: { runId?: string; runStatus?: V2Run["status"]; id?: unknown; state?: unknown; steeredInto?: unknown };
  let usedV2 = input.row.runtimeVersion === "v2";
  let promptStarted = false;
  try {
    const promoted = input.row.runtimeVersion !== "v2" && v2RuntimeConfigured(env)
      ? await timed(timings, "configure", () => promoteLegacyThread(env, context, input.row, sender.userId, run))
      : null;
    const row = promoted?.row ?? input.row;
    // Promotion may have re-read guidance, or just installed the base prompt for this first send.
    const configuration = promoted ? { ...run, workspaceGuidance: promoted.guidance ?? UNAVAILABLE_WORKSPACE_GUIDANCE } : run;
    // Configuring is idempotent (the agent's Idempotency-Key, PUT/PATCH), so
    // a Durable Object reset under it (a deploy) is ridden out, once.
    const configured = timed(timings, "configure", () =>
      onceMore("configure_agent", () => ensureConfiguredAgent(env, context, row, configuration, input.clientMessageId, timings)));
    // The message's uploads, attached as runtime files too (native images and
    // PDFs); alongside the configuration when the agent already exists.
    const v2 = row.runtimeVersion === "v2";
    usedV2 = v2;
    const attach = v2 ? attachV2Uploads : attachUploads;
    const files = (row.agentId ? Promise.resolve(row.agentId) : configured.then(agent => agent.agentId))
      .then((id) => timed(timings, "uploads", () => attach(env, context, id, input.clientMessageId, text)));
    const [{ agentId: id, guidance }, attached, content] = await Promise.all([
      configured, files, withMentions(env, context, injectFileSafetyMessage(text)), marked,
    ]);
    const promptText = modelText(content, input.invocationText ?? text, guidance);
    agentId = id;
    const wireKeyScope = v2WireKeyScope(run.keyScope);
    const startV2Run = async (runFiles: typeof attached) => {
      await input.beforeSubmit?.({ agentId: id, clientMessageId: input.clientMessageId, initialGoalId: input.row.goalId });
      promptStarted = true;
      return await v2Json<V2Run>(env, v2AgentPath(id) + "/runs", {
        method: "POST",
        body: {
          prompt: promptText,
          actor: sender.userId,
          ...(wireKeyScope ? { keyScope: wireKeyScope } : {}),
          idempotencyKey: input.clientMessageId,
          whileRunning: "queue",
          wait: false,
          ...(runFiles.length > 0 ? { files: runFiles } : {}),
          ...(run.spendLimitUsd === null ? {} : { spendLimitUsd: run.spendLimitUsd }),
        },
      });
    };
    request = v2
      ? await timed(timings, "prompt", async () => {
        try {
          return await startV2Run(attached);
        } catch (error) {
          // Defense-in-depth: if CamelRun v2 still rejects an image attachment as oversized,
          // retry without native image attachments so the user's thread is never permanently bricked
          // (the uploaded files remain in R2 and referenced in promptText).
          if (
            error instanceof RuntimeApiError &&
            error.status === 413 &&
            error.code === "attachment_size" &&
            attached.some((file) => "contentType" in file && typeof file.contentType === "string" && isV2NativeImageContentType(file.contentType))
          ) {
            const nonImageFiles = attached.filter(
              (file) => !("contentType" in file && typeof file.contentType === "string" && isV2NativeImageContentType(file.contentType)),
            );
            console.warn("[runtime-thread] v2 rejected oversized image attachment; retrying without native image attachments", {
              threadId: context.threadId,
              agentId: id,
              droppedImages: attached.length - nonImageFiles.length,
            });
            promptStarted = false;
            return await startV2Run(nonImageFiles);
          }
          throw error;
        }
      }).then((result) => ({
        runId: result.id,
        runStatus: result.status,
        id: result.idempotencyKey ?? result.id,
        state: ["completed", "failed", "cancelled"].includes(result.status) ? "completed" : result.status,
      }))
      : await timed(timings, "prompt", () => {
        promptStarted = true;
        return runtimeApi(env, "POST", `/v1/agents/${encodeURIComponent(id)}/prompt`, {
          text: promptText,
          ...(attached.length > 0 ? { files: attached } : {}),
          from: { id: sender.userId, ...(name ? { name: name.slice(0, 200) } : {}) },
          actor: sender.userId,
          // The run's budget: what the org's and the user's limits leave now. It ends the run that
          // spends it; a message that joins a running turn leaves that turn's budget as it was.
          ...(run.spendLimitUsd !== null ? { spendLimit: { usd: run.spendLimitUsd } } : {}),
          // Echoed on the user message: the page matches its optimistic bubble by it.
          requestId: input.clientMessageId,
          // A message sent while a turn runs joins it, as in the DO's chat; with
          // none running it starts one.
          whileRunning: "steer",
          // On the message and on the run's webhook events (routes/agent-runtime-events.ts).
          metadata: runtimeMessageMetadata(context, input.source ?? "web"),
        });
      }) as { id?: unknown; state?: unknown; steeredInto?: unknown };
  } catch (error) {
    // A failure before sending, or a definite runtime refusal, consumed no
    // user turn. A lost response/5xx may already have accepted it: retain its
    // receipt so a retry under the same id remains free and can settle it.
    if (!promptStarted || (error instanceof RuntimeApiError && error.status >= 400 && error.status < 500)) {
      await settleCamelCodeRuntimeTurn(env, context, input.clientMessageId, allowance, false);
    }
    if (await marked) await unmarkThreadRunning(env, context, startedAt);
    if (error instanceof RuntimeApiError && error.status === 429) {
      return { status: "busy", error: "The agent has too many messages queued; try again when it finishes." };
    }
    throw error;
  }
  const requestId = typeof request?.id === "string" ? request.id : input.clientMessageId;
  const finished = request?.state === "completed" && !request.steeredInto;
  const acceptedTurn: AcceptedRuntimeTurn = { status: "accepted", requestId, agentId, fallback: run.fallback };
  const receipt = usedV2 && request.runId && request.runStatus
    ? { ...acceptedTurn, runId: request.runId, runStatus: request.runStatus } : null;
  // camelRun accepted it. Keep the charge even if goal bookkeeping or cancellation fails.
  let charge = true;
  try {
    if (receipt && input.afterAccepted) charge = await input.afterAccepted(receipt);
  } finally {
    input.waitUntil(settleCamelCodeRuntimeTurn(env, context, input.clientMessageId, allowance, charge,
      input.afterAccepted ? receipt?.runId : undefined));
  }
  // v2 fallbacks are per-turn: preserve the picker so replenished credits
  // restore the chosen model. v1 retains its accepted-fallback persistence.
  const fallback = run.fallback;
  if (fallback && !usedV2) {
    try {
      const org = env.ORG.get(env.ORG.idFromName(context.orgId));
      await org.updateThreadModel(
        context.threadId,
        normalizeLlmModel(fallback.toModel),
        context.userId ?? undefined,
        normalizeLlmModel(fallback.fromModel),
      );
    } catch (error) {
      recordErrorEvent(env, { event: "runtime_thread_fallback_persist_failed", component: "runtime_thread", operation: "send", ...context, error });
    }
  }
  // A retry of a request that already finished starts no run, whose events
  // would end the mark. A steer the running turn already read completes at
  // once while that turn goes on: its events end the mark.
  if (finished && await marked) await unmarkThreadRunning(env, context, startedAt);
  // Running/idle in the sidebar and end-of-turn work come from the runtime's
  // run events (routes/agent-runtime-events.ts), for every run however started;
  // runs no message of ours started (a resume after an input) find the thread here.
  input.waitUntil(rememberAgentThread(env, agentId, context));
  // The thread's first message, kept for its page to send, is sent now (by
  // this send, or superseded by it).
  if (input.row.pendingFirstMessage) {
    input.waitUntil(
      onceMore("clear_pending_first_message", () => orgStub(env, context.orgId).clearThreadPendingFirstMessage(context.threadId))
        .catch((error: unknown) => console.error("[runtime-thread] failed to clear the thread's pending first message", error)),
    );
  }
  if (input.source !== "goal") {
    input.waitUntil(
      threadMetadata(env, context, input.waitUntil).updateThreadMetadataForUserMessage(text, input.source ?? "web").catch((error) => {
        console.error("[runtime-thread] failed to update thread metadata after a user message", error);
      }),
    );
  }
  return receipt ?? acceptedTurn;
}

/** Thread titles and first-message bookkeeping, as ChatThreadDO does them, without its live state. */
function threadMetadata(env: ChatEnv, context: ChatContextState, waitUntil: (promise: Promise<unknown>) => void): ChatThreadMetadata {
  let titleInFlight = false;
  return new ChatThreadMetadata({
    chatContext: () => context,
    env: () => env as unknown as ChatThreadMetadataEnv,
    waitUntil,
    titleGenerationInFlight: () => titleInFlight,
    setTitleGenerationInFlight: (value) => { titleInFlight = value; },
    setAssistantCompletionRecordedAt: () => {},
    setAssistantCompletionSummaryRequestedAt: () => {},
    // The page reads the title from OrgDO; nothing live to update here.
    setTitle: async () => {},
    broadcastChat: () => {},
    recordWorkspaceThreadStreaming: async () => {},
    retryChatDurableObjectRpc: (_operation, fn) => fn(),
    recordChatThreadObservabilityEvent: () => {},
  });
}

export interface BrowserToken {
  token: string;
  expiresAt: number;
  agentId: string;
  url: string;
}

/**
 * A read-only token for one thread's agent, for `userId`'s browser: events,
 * state, history and inputs, for 15 minutes. Hosted-key threads do not show
 * the provider's cost.
 */
export async function mintRuntimeBrowserToken(
  env: ChatEnv,
  row: ThreadRuntimeRecord & { agentId: string },
  userId: string,
  /**
   * Where the browser reads through chiridion instead (runtimeReadProxyBase),
   * used when the runtime's token names no URL: a private runtime (self-host,
   * AGENT_BROWSER_URL empty) that browsers cannot reach.
   */
  readProxy?: string,
  signal?: AbortSignal,
): Promise<BrowserToken> {
  if (row.runtimeVersion === "v2") {
    if (!readProxy) throw new RuntimeApiError("The v2 browser session needs a read proxy", 500);
    return {
      token: V2_BROWSER_SESSION,
      expiresAt: Date.now() + BROWSER_TOKEN_TTL_SECONDS * 1000,
      agentId: row.agentId,
      url: readProxy,
    };
  }
  const minted = await runtimeApi(env, "POST", `/v1/agents/${encodeURIComponent(row.agentId)}/browser-tokens`, {
    ttlSeconds: BROWSER_TOKEN_TTL_SECONDS,
    scopes: ["events", "state", "history", "inputs"],
    events: [...BROWSER_TOKEN_EVENTS],
    ...(row.keyScope === null || row.keyScope === HOSTED_KEY_SCOPE ? { redact: ["usage.cost"] } : {}),
    subject: userId,
  }, {}, undefined, signal) as { token: string; expiresAt: number; url?: string };
  return {
    token: minted.token,
    expiresAt: minted.expiresAt,
    agentId: row.agentId,
    url: (minted.url || readProxy || runtimeUrl(env)).replace(/\/+$/, ""),
  };
}

/**
 * One page of the agent's history, newest first page without `before`.
 * `maxBytes` opts into the runtime's byte cap; older runtimes ignore this
 * unknown query parameter. Omit it to preserve the existing page shape.
 */
export async function runtimeHistoryPage(
  env: ChatEnv,
  agentId: string,
  page: { limit?: number; before?: number | null; maxBytes?: number; signal?: AbortSignal } = {},
): Promise<{ entries: Array<{ index: number; message: unknown }>; next: number | null; total?: number }> {
  const params = new URLSearchParams({ limit: String(page.limit ?? 50) });
  if (typeof page.before === "number") params.set("before", String(page.before));
  if (page.maxBytes !== undefined) params.set("maxBytes", String(page.maxBytes));
  return await runtimeApi(env, "GET", `/v1/agents/${encodeURIComponent(agentId)}/history?${params}`, undefined, {}, undefined, page.signal) as {
    entries: Array<{ index: number; message: unknown }>;
    next: number | null;
    total?: number;
  };
}

/** Answer a human input the agent waits on, as `userId` (the runtime checks they may). */
export async function answerRuntimeInput(
  env: ChatEnv,
  agentId: string,
  inputId: string,
  answer: RuntimeInputAnswer,
  sender: RuntimeThreadSender,
  runtimeVersion?: "v2",
): Promise<{ status: number; body: unknown }> {
  const name = resolveMessageAuthorDisplayName(sender.userName, sender.userEmail);
  try {
    if (runtimeVersion === "v2") {
      let content = answer.content;
      if (answer.action === "accept" && content && typeof content === "object" && "answers" in content &&
          content.answers && typeof content.answers === "object") {
        content = Object.values(content.answers)[0];
      }
      const body = await v2Json(env, v2AgentPath(agentId) + "/inputs/" + encodeURIComponent(inputId), {
        method: "POST",
        body: { actor: sender.userId, approved: answer.action === "accept", answer: content, wait: false },
      });
      return { status: 200, body };
    }
    const body = await runtimeApi(env, "POST", `/v1/agents/${encodeURIComponent(agentId)}/inputs/${encodeURIComponent(inputId)}`, {
      action: answer.action,
      ...(answer.content !== undefined ? { content: answer.content } : {}),
      from: { id: sender.userId, ...(name ? { name: name.slice(0, 200) } : {}) },
    });
    return { status: 200, body };
  } catch (error) {
    if (error instanceof RuntimeApiError && [400, 403, 404, 409, 410].includes(error.status)) {
      return { status: error.status, body: { error: error.message, ...(error.code && { code: error.code }) } };
    }
    throw error;
  }
}

/**
 * Stop the agent's running turn (its tool calls are cancelled; the stream shows
 * the end), and the messages queued behind it: the runtime cancels them too,
 * each ending as run.failed with code "cancelled" (routes/agent-runtime-events.ts).
 */
export async function abortRuntimeThread(env: ChatEnv, agentId: string, runtimeVersion?: "v2"): Promise<void> {
  if (runtimeVersion === "v2") {
    await v2Json(env, v2AgentPath(agentId) + "/abort", { method: "POST", body: {} });
  } else {
    await runtimeApi(env, "POST", `/v1/agents/${encodeURIComponent(agentId)}/abort`);
  }
}

/**
 * The thread's scratch volume: the one its agent mounts at /workspace, read
 * from the runtime once and kept on the thread's row. Null before the agent
 * exists, or when it has no such mount.
 */
export async function threadScratchVolume(
  env: ChatEnv,
  context: ChatContextState,
  row: ThreadRuntimeRecord,
): Promise<string | null> {
  const known = row.configured?.scratchVolumeId;
  if (typeof known === "string" && known) return known;
  if (!row.agentId) return null;
  const agent = await runtimeApi(env, "GET", `/v1/agents/${encodeURIComponent(row.agentId)}`) as {
    mounts?: Array<{ volumeId?: string; path?: string; mode?: string }>;
  };
  const volumeId = agent.mounts?.find((mount) => mount.path === SCRATCH_MOUNT && typeof mount.volumeId === "string")?.volumeId;
  if (!volumeId) return null;
  await env.ORG.get(env.ORG.idFromName(context.orgId)).setThreadScratchVolume(context.threadId, row.agentId, volumeId);
  return volumeId;
}

/** A scratch file's bytes from the runtime, as it answers (200, 206 for a range, 404). */
export async function fetchScratchFile(
  env: ChatEnv,
  volumeId: string,
  volumePath: string,
  range?: string | null,
): Promise<Response> {
  const encoded = volumePath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return await fetch(`${runtimeUrl(env)}/v1/volumes/${encodeURIComponent(volumeId)}/files/${encoded}`, {
    headers: {
      Authorization: `Bearer ${env.AGENT_RUNTIME_API_TOKEN ?? ""}`,
      ...(range ? { Range: range } : {}),
    },
  });
}

/** A short-lived link to a scratch file, which the runtime serves without a token (for import_file). */
export async function scratchFileLink(env: ChatEnv, volumeId: string, volumePath: string, expiresIn = 60): Promise<string> {
  const link = await runtimeApi(env, "POST", `/v1/volumes/${encodeURIComponent(volumeId)}/links`, {
    path: volumePath,
    method: "GET",
    expiresIn,
  }) as { url?: unknown };
  if (typeof link?.url !== "string") throw new Error("Agent runtime returned no link");
  return link.url;
}
