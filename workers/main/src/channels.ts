import { mintDoRpcCapability } from "../../../src/lib/do-rpc-capability";
import type {
  InitialUserMessageRequest,
  InitialUserMessageResult,
} from "./chat-thread/types.js";
import { getOrgStub, getWorkspaceStub } from "./helpers/stubs.js";
import {
  getDefaultLlmModel,
  getStoredBedrockAwsRegion,
  getVerifiedClaudeModels,
  getStoredCustomLlmProviderApi,
  getStoredCustomLlmProviderModelId,
} from "../../../src/lib/llm-provider-config.js";
import { resolveModelPickerCatalog } from "../../../src/lib/model-catalog.js";
import {
  resolveDefaultModelForChat,
  resolveEffectivePickerConfig,
} from "../../../src/lib/model-picker-config.js";
import { retryTransientDurableObjectRead } from "../../../src/lib/do-rpc-retry.server.js";
import { getEffectiveLlmProviderConfig } from "../../../src/lib/selfhost-ai-provider.js";
import { isSelfhostRuntime } from "../../../src/lib/selfhost-runtime.js";
import type { LlmModel } from "../../../src/types.js";
import type { Env } from "./types.js";
import type { ChatEnv } from "./chat-thread/types.js";
import { RUNTIME_TOOL_PREFIX } from "../../../src/lib/agent-runtime-shared.js";
import { startChannelRuntimeTurn } from "./agent-runtime/channel-turns.js";
import { pinNewThreadToRuntime } from "./agent-runtime/thread-runtime.js";
import { recordErrorEvent, recordObservabilityEvent } from "./observability.js";
import {
  readOrgModelPickerConfig,
  readWorkspaceModelPickerConfig,
} from "./model-picker-config-reader.js";

export type ChannelKind = "email" | "slack" | "telegram" | "discord" | (string & {});

export interface ChannelAddress {
  kind: ChannelKind;
  workspaceId: string;
  orgId: string;
  remoteConversationId: string;
  connectionId?: string | null;
}

export interface ChannelThreadInput extends ChannelAddress {
  title: string;
  createdBy?: string | null;
  firstUserMessage?: string | null;
  firstRemoteMessageId?: string | null;
  mapTtlSeconds?: number;
  inbound?: boolean;
}

export interface ChannelThreadResolution {
  threadId: string;
  title: string;
  created: boolean;
}

const CHANNEL_THREAD_MAP_PREFIX = "channel_thread:";
const EMAIL_REPLY_REFERENCE_PREFIX = "email_reply_ref:";
const EMAIL_THREAD_REFERENCES_PREFIX = "email_thread_refs:";
export const EMAIL_REPLY_REFERENCE_TTL_SECONDS = 180 * 24 * 60 * 60;
export const EMAIL_THREAD_REFERENCE_LIMIT = 20;
export const EMAIL_HEADER_VALUE_MAX_BYTES = 2048;
const CHANNEL_REPLY_TOOLS: Record<string, string> = {
  email: "send_email",
  slack: "send_slack_message",
  telegram: "send_telegram_message",
  discord: "send_discord_message",
};
const MAX_CHANNEL_KEY_PART_LENGTH = 96;

function hashChannelKeyPart(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function safeChannelKeyPart(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:@/-]/g, "_");
  if (normalized.length <= MAX_CHANNEL_KEY_PART_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, 80)}.${hashChannelKeyPart(normalized)}`;
}

export function getChannelThreadMapKey(address: ChannelAddress): string {
  const kind = safeChannelKeyPart(address.kind) || "unknown";
  const workspaceId = safeChannelKeyPart(address.workspaceId) || "workspace";
  const connectionId =
    safeChannelKeyPart(address.connectionId || "") || "connection";
  const remoteId =
    safeChannelKeyPart(address.remoteConversationId) || "conversation";
  return `${CHANNEL_THREAD_MAP_PREFIX}${kind}:${workspaceId}:${connectionId}:${remoteId}`;
}

export function getChannelDedupeKey(
  kind: ChannelKind,
  workspaceId: string,
  remoteMessageId: string,
): string {
  const safeKind = safeChannelKeyPart(kind) || "unknown";
  const safeWorkspace = safeChannelKeyPart(workspaceId) || "workspace";
  const safeMessage = safeChannelKeyPart(remoteMessageId) || "message";
  return `channel_event:${safeKind}:${safeWorkspace}:${safeMessage}`;
}

/** A quota refusal is a terminal channel delivery, even if its notice fails. */
export async function handleTerminalChannelRefusal(
  env: Env,
  input: {
    result: InitialUserMessageResult;
    kind: ChannelKind;
    orgId: string;
    workspaceId: string;
    messageId: string;
    reply: (text: string) => Promise<unknown>;
  },
): Promise<boolean> {
  if (input.result.code !== "camel_code_daily_limit") return false;
  try {
    // A single OrgDO claim makes concurrent queue redeliveries one notice.
    const claimed = await getOrgStub(env, input.orgId).claimCamelCodeLimitNotice({
      kind: input.kind,
      workspaceId: input.workspaceId,
      messageId: input.messageId,
    });
    if (!claimed) return true;
    const billingUrl = new URL("/settings/organization/billing", env.WORKER_BASE_URL || "https://camelai.dev").toString();
    await input.reply(`${input.result.error || "You've used today's camelCode messages. They reset at midnight UTC."}\n\n${billingUrl}`);
  } catch (error) {
    recordErrorEvent(env, {
      event: "channel_daily_limit_notice_failed",
      component: "channel",
      operation: input.kind,
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      error,
    });
  }
  return true;
}

export function normalizeEmailReplyMessageId(messageId: string): string | null {
  const trimmed = messageId.replace(/[\r\n]+/g, " ").trim();
  if (!trimmed) return null;
  const bracketed = trimmed.match(/^<([^>]+)>$/);
  return (bracketed ? bracketed[1] : trimmed).trim() || null;
}

export function getEmailReplyReferenceKey(
  workspaceId: string,
  messageId: string,
): string {
  const normalizedMessageId = normalizeEmailReplyMessageId(messageId) ?? messageId;
  const safeWorkspaceId = safeChannelKeyPart(workspaceId) || "workspace";
  const safeMessageId = safeChannelKeyPart(normalizedMessageId) || "message";
  return `${EMAIL_REPLY_REFERENCE_PREFIX}${safeWorkspaceId}:${safeMessageId}`;
}

export function getEmailThreadReferencesKey(
  workspaceId: string,
  threadId: string,
): string {
  const safeWorkspaceId = safeChannelKeyPart(workspaceId) || "workspace";
  const safeThreadId = safeChannelKeyPart(threadId) || "thread";
  return `${EMAIL_THREAD_REFERENCES_PREFIX}${safeWorkspaceId}:${safeThreadId}`;
}

export function appendEmailThreadReferenceIds(
  existing: Array<string | null | undefined>,
  ...nextIds: Array<string | null | undefined>
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  for (const value of [...existing, ...nextIds]) {
    if (!value) continue;
    const normalized = normalizeEmailReplyMessageId(value);
    if (!normalized) continue;
    const dedupeKey = normalized.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(normalized);
  }

  return result.slice(-EMAIL_THREAD_REFERENCE_LIMIT);
}

export function formatEmailMessageIdHeader(
  messageId: string | null | undefined,
): string | null {
  if (!messageId) return null;
  const normalized = normalizeEmailReplyMessageId(messageId);
  if (!normalized) return null;
  const safe = normalized
    .replace(/[<>\r\n]+/g, "")
    .replace(/\s+/g, "")
    .trim();
  return safe ? `<${safe}>` : null;
}

function emailHeaderValueByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function trimEmailHeaderValuesByByteLength(values: string[]): string[] {
  let startIndex = 0;
  while (
    startIndex < values.length &&
    emailHeaderValueByteLength(values.slice(startIndex).join(" ")) >
      EMAIL_HEADER_VALUE_MAX_BYTES
  ) {
    startIndex += 1;
  }
  return values.slice(startIndex);
}

export function buildEmailReplyHeaders(args: {
  inReplyToMessageId?: string | null;
  referenceMessageIds?: Array<string | null | undefined>;
}): Record<string, string> | undefined {
  const inReplyTo = formatEmailMessageIdHeader(args.inReplyToMessageId);
  const references = appendEmailThreadReferenceIds(
    args.referenceMessageIds || [],
    args.inReplyToMessageId,
  )
    .map(formatEmailMessageIdHeader)
    .filter((value): value is string => Boolean(value));
  const trimmedReferences = trimEmailHeaderValuesByByteLength(references);

  const headers: Record<string, string> = {};
  if (
    inReplyTo &&
    emailHeaderValueByteLength(inReplyTo) <= EMAIL_HEADER_VALUE_MAX_BYTES
  ) {
    headers["In-Reply-To"] = inReplyTo;
  }
  if (trimmedReferences.length > 0) {
    headers.References = trimmedReferences.join(" ");
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

export function getChannelReplyToolName(kind: ChannelKind): string | null {
  return CHANNEL_REPLY_TOOLS[safeChannelKeyPart(kind)] ?? null;
}

export function buildChannelReplySystemMessage(
  kind: ChannelKind,
  request: Pick<InitialUserMessageRequest, "userEmail">,
  options: { runtime?: boolean } = {},
): string {
  const safeKind = safeChannelKeyPart(kind) || "unknown";
  const localToolName = getChannelReplyToolName(kind);
  // The agent runtime names chiridion's tools camel__<tool>, in code too.
  const toolName = localToolName && options.runtime ? `${RUNTIME_TOOL_PREFIX}${localToolName}` : localToolName;
  const emailHint =
    safeKind === "email" && request.userEmail?.trim()
      ? ` The sender email is ${request.userEmail.trim()}; use it as the to value if replying to the sender.`
      : "";
  const routingHint =
    safeKind === "slack" || safeKind === "telegram" || safeKind === "discord"
      ? " You do not need to provide the channel/chat id because the tool is already scoped to the originating conversation."
      : "";
  const replyInstruction = toolName
    ? `To reply externally, call your code tool and from inside that JavaScript call await tools.${toolName}(...).${emailHint}${routingHint}`
    : "No outbound tool is configured for this channel yet; do not claim you replied externally unless you call a provider-specific send tool from your code tool.";

  return [
    "<camelai system message>",
    `This user message came from the ${safeKind} channel. Final assistant text is internal and will not be sent to the external channel automatically. ${replyInstruction}`,
    "</camelai system message>",
  ].join("");
}

export async function resolveDefaultChannelThreadModel(
  env: Env,
  args: { orgId: string; workspaceId: string },
): Promise<{ model: LlmModel }> {
  const orgStub = getOrgStub(env, args.orgId);
  const workspaceStub = getWorkspaceStub(env, args.workspaceId);
  const [
    llmProviderConfig,
    orgPickerConfig,
    workspacePickerConfig,
  ] = await Promise.all([
    retryTransientDurableObjectRead("OrgDO.getLlmProviderConfig", async () =>
      orgStub.getLlmProviderConfig(await mintDoRpcCapability(env, "OrgDO.getLlmProviderConfig")),
    ),
    readOrgModelPickerConfig(orgStub),
    readWorkspaceModelPickerConfig(workspaceStub),
  ]);
  const effectiveLlmProviderConfig = getEffectiveLlmProviderConfig(
    env,
    llmProviderConfig,
  );
  const customApi = getStoredCustomLlmProviderApi(effectiveLlmProviderConfig);
  const customModelId = getStoredCustomLlmProviderModelId(effectiveLlmProviderConfig);
  const awsRegion = getStoredBedrockAwsRegion(effectiveLlmProviderConfig);
  const effectiveConfig = resolveEffectivePickerConfig(
    orgPickerConfig,
    workspacePickerConfig,
  );
  const visibleCatalog = resolveModelPickerCatalog({
    effectiveConfig,
    orgProvider: effectiveLlmProviderConfig?.provider,
    customApi,
    customModelId,
    awsRegion,
    allowCamelCode: !isSelfhostRuntime(env),
    verifiedClaudeModels: getVerifiedClaudeModels(effectiveLlmProviderConfig),
  });
  const model = resolveDefaultModelForChat({
    effectiveDefaultModel: effectiveConfig.default_model,
    pickerDefault: effectiveConfig.pickerDefault,
    fallbackModel: getDefaultLlmModel(effectiveLlmProviderConfig?.provider, {
      customApi,
      customModelId,
      awsRegion,
    }),
    visibleCatalog,
  });
  if (!model) {
    throw new Error("No models are available");
  }
  return { model };
}

export async function getOrCreateChannelThread(
  env: Env,
  input: ChannelThreadInput,
): Promise<ChannelThreadResolution> {
  const mapKey = getChannelThreadMapKey(input);

  const existingThreadId = await env.APP_KV.get(mapKey);
  if (existingThreadId) {
    const thread = await getOrgStub(env, input.orgId).getThread(
      existingThreadId,
    );
    if (thread) {
      return {
        threadId: existingThreadId,
        title: thread.title || input.title || "Conversation",
        created: false,
      };
    }
    await env.APP_KV.delete(mapKey);
  }

  const { model } = await resolveDefaultChannelThreadModel(env, input);
  const thread = await getOrgStub(env, input.orgId).createThread(
    input.workspaceId,
    input.title.trim().slice(0, 100) || "Conversation",
    input.createdBy?.trim() || input.kind,
    input.firstUserMessage?.trim() || undefined,
    model,
    {
      source: "channel",
      channelKind: input.kind,
      channelConnectionId: input.connectionId,
      channelConversationId: input.remoteConversationId,
      channelMessageId: input.firstRemoteMessageId,
    },
  );

  // A new channel thread runs on the runtime.
  await pinNewThreadToRuntime(env as unknown as ChatEnv, {
    orgId: input.orgId,
    workspaceId: input.workspaceId,
    threadId: thread.id,
    userId: null,
    userName: null,
    userEmail: null,
  }).catch((error) => console.warn("[channels] could not pin a new channel thread to the agent runtime", error));
  await env.APP_KV.put(mapKey, thread.id, ttlOptions(input.mapTtlSeconds));

  return {
    threadId: thread.id,
    title: thread.title,
    created: true,
  };
}

function ttlOptions(
  ttlSeconds: number | undefined,
): KVNamespacePutOptions | undefined {
  return ttlSeconds ? { expirationTtl: ttlSeconds } : undefined;
}

type ChannelInitialUserMessageRequest = InitialUserMessageRequest & {
  threadId: string;
  channelKind: ChannelKind;
  /** The channel's integration, whose creator acts for senders who are no member. */
  connectionId?: string;
};

/**
 * The member who connected the channel. Discord, Slack and Telegram senders
 * are no org members, and a turn needs one to act as: the runtime authorizes
 * each tool call (the reply's send tool included) as its acting member.
 */
async function channelConnectionOwner(
  env: Env,
  orgId: string | undefined,
  workspaceId: string | undefined,
  connectionId: string | undefined,
): Promise<string | null> {
  if (!workspaceId || !connectionId) return null;
  const scope = { component: "channels", orgId: orgId ?? null, workspaceId, sampleIndex: connectionId };
  // Every install and reauth path writes the connection to OrgDO
  // (getWorkspaceIntegration); that is where a current connection lives.
  if (orgId) {
    try {
      const integration = await getOrgStub(env, orgId).getWorkspaceIntegration(workspaceId, connectionId, await mintDoRpcCapability(env, "OrgDO.getWorkspaceIntegration"));
      const owner = integration?.created_by?.trim();
      if (owner) return owner;
    } catch (error) {
      recordErrorEvent(env, { ...scope, event: "channel_connection_owner_lookup_failed", operation: "org_integration", status: "failed", error });
    }
  }
  // Legacy rows: a connection installed before OrgDO owned workspace
  // integrations has only a WorkspaceDO row.
  if (env.WORKSPACE) {
    try {
      const integration = await env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId)).getIntegration(connectionId, await mintDoRpcCapability(env, "WorkspaceDO.getIntegration"));
      const owner = integration?.created_by?.trim();
      if (owner) return owner;
    } catch (error) {
      recordErrorEvent(env, { ...scope, event: "channel_connection_owner_lookup_failed", operation: "workspace_integration", status: "failed", error });
    }
  }
  // Without an owner the turn fails downstream ("No workspace member to act
  // for this channel message"); this is the countable signal for that.
  recordObservabilityEvent(env, { ...scope, event: "channel_connection_owner_missing", severity: "warn", operation: "resolve_owner", status: "missing" });
  return null;
}

/** Where a conversation that had to leave a thread (it could never move to the runtime) continues. */
function rehomedThreadKey(threadId: string): string {
  return `channel_thread_rehomed:${threadId}`;
}

/** The thread a re-homed conversation continues in, when it still exists. */
async function rehomedThreadId(env: Env, orgId: string, threadId: string): Promise<string | null> {
  if (!env.APP_KV) return null;
  const next = await env.APP_KV.get(rehomedThreadKey(threadId));
  if (!next) return null;
  return await getOrgStub(env, orgId).getThread(next) ? next : null;
}

/**
 * A channel conversation whose thread can never move to the agent runtime
 * (too large, a history it refuses, a model it cannot run) continues in a
 * new runtime thread: the channel's mapping points at it from now on (and
 * the old thread redirects to it, for mappings keyed otherwise: an email's
 * reply references), and the old thread stays readable, read-only.
 */
async function rehomeChannelThread(
  env: Env,
  input: { orgId: string; workspaceId: string; threadId: string; channelKind: ChannelKind },
): Promise<{ threadId: string; oldTitle: string }> {
  const old = await getOrgStub(env, input.orgId).getThread(input.threadId);
  const kind = old?.channel_kind || input.channelKind;
  const address: ChannelAddress = {
    kind,
    workspaceId: input.workspaceId,
    orgId: input.orgId,
    connectionId: old?.channel_connection_id ?? null,
    remoteConversationId: old?.channel_conversation_id || `rehomed:${input.threadId}`,
  };
  const mapKey = getChannelThreadMapKey(address);
  if (await env.APP_KV.get(mapKey) === input.threadId) await env.APP_KV.delete(mapKey);
  const title = old?.title || "Conversation";
  const created = await getOrCreateChannelThread(env, {
    ...address,
    title,
    createdBy: old?.created_by || kind,
    ...(kind === "email" ? { mapTtlSeconds: EMAIL_REPLY_REFERENCE_TTL_SECONDS } : {}),
  });
  await env.APP_KV.put(rehomedThreadKey(input.threadId), created.threadId);
  return { threadId: created.threadId, oldTitle: title };
}

/** The note a re-homed conversation's first message carries, linking the old thread. */
export function rehomedThreadNote(oldThreadId: string, oldTitle: string, reason: string): string {
  const why = reason === "too_large"
    ? "it was too large"
    : reason === "invalid_history"
      ? "its history could not be imported"
      : "its model is not available there";
  return `<camelai system message>This conversation continues from the earlier thread "${oldTitle}" (${oldThreadId}), which could not move to camelAI's new chat engine (${why}). That thread stays readable, read-only, at /chat/${oldThreadId}; its history is not in this conversation.</camelai system message>`;
}

/**
 * Start a channel message's turn on the agent runtime
 * (agent-runtime/channel-turns.ts); a thread still on ChatThreadDO moves
 * there first, and a conversation whose thread never can continues in a new
 * one (rehomeChannelThread).
 */
export async function enqueueChannelMessage(
  env: Env,
  request: ChannelInitialUserMessageRequest,
): Promise<InitialUserMessageResult> {
  const { channelKind, connectionId, ...messageRequest } = request;
  if (!messageRequest.userId) {
    const owner = await channelConnectionOwner(env, messageRequest.orgId, messageRequest.workspaceId, connectionId);
    if (owner) messageRequest.userId = owner;
  }
  const runtimeSystemMessage = buildChannelReplySystemMessage(channelKind, request, { runtime: true });

  const start = async (threadId: string, note?: string) => {
    if (!messageRequest.workspaceId || !messageRequest.orgId) return null;
    return await startChannelRuntimeTurn(env as unknown as ChatEnv, {
      threadId,
      workspaceId: messageRequest.workspaceId,
      orgId: messageRequest.orgId,
      channelKind,
      userId: messageRequest.userId ?? null,
      userName: messageRequest.userName,
      userEmail: messageRequest.userEmail,
      systemMessage: note ? `${note}\n\n${runtimeSystemMessage}` : runtimeSystemMessage,
      message: request.message ?? "",
      clientMessageId: messageRequest.clientMessageId,
    });
  };
  const answer = (direct: Awaited<ReturnType<typeof start>>): InitialUserMessageResult => {
    if (!direct) return { status: "error", error: "This conversation could not move to the new chat engine; try again in a moment." };
    if (direct.status === "unmovable") return { status: "error", error: "This conversation could not move to the new chat engine." };
    return direct.status === "accepted" ? { status: "accepted" } : { status: direct.status, error: direct.error, code: direct.code };
  };

  try {
    const orgId = messageRequest.orgId;
    const workspaceId = messageRequest.workspaceId;
    const rehomed = orgId ? await rehomedThreadId(env, orgId, request.threadId) : null;
    const direct = await start(rehomed ?? request.threadId);
    if (direct?.status !== "unmovable" || !orgId || !workspaceId) return answer(direct);
    const next = await rehomeChannelThread(env, { orgId, workspaceId, threadId: rehomed ?? request.threadId, channelKind });
    return answer(await start(next.threadId, rehomedThreadNote(rehomed ?? request.threadId, next.oldTitle, direct.reason)));
  } catch (error) {
    return {
      status: "error",
      error:
        error instanceof Error ? error.message : "Chat thread rejected message",
    };
  }
}
