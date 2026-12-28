/**
 * The gates before a run of a thread's agent on the hosted runtime, outside
 * any Durable Object (plans/runtime-threads-direct.md §4.2): the model the
 * thread resolves to now (picker, BYOK, gateway, credit fallback), its runtime
 * route, the acting user's limits, the key scope synced, and the spend limit
 * the run may use. ChatThreadDO's `prepareRuntimeRun` does the same for
 * runtime threads it still hosts; the thread-model choice is shared.
 */
import { mintDoRpcCapability } from "../../../../src/lib/do-rpc-capability";
import type { Model } from "@earendil-works/pi-ai";
import {
  CAMEL_CODE_LLM_MODEL,
  CUSTOM_LLM_MODEL,
  getStoredBedrockAwsRegion,
  getVerifiedClaudeModels,
  isBedrockOpenAiModel,
  isBedrockOpenAiModelAllowedInRegion,
  needsClaudeApproval,
  getStoredCustomLlmProviderApi,
  getStoredCustomLlmProviderModelId,
  isCreditFreeHostedModel,
  normalizeLlmModel,
} from "../../../../src/lib/llm-provider-config";
import { getEffectiveLlmProviderConfig, isSelfhostRuntime } from "../../../../src/lib/selfhost-ai-provider";
import { connectionsBindingEnabled } from "../../../../src/lib/connections-binding";
import type { LlmModel, Organization, OrgModelPickerConfig } from "../../../../src/types";
import { readOrgModelPickerConfig } from "../model-picker-config-reader";
import type { ChatContextState, ChatEnv } from "../chat-thread/types";
import type { ThreadRuntimeRecord } from "../identity/org-do";
import {
  checkHostedPiModelAccess,
  HostedModelFallbackRequiredError,
  primaryPiThinkingLevel,
  resolveCurrentByokCredentials,
  resolvePiModelConfig,
  resolvePiRequestConfig,
  type HostedModelFallbackReason,
  type LlmProviderConfigRecord,
  type PiResolvedModelConfig,
} from "../chat-thread/pi-model-config";
import { PiModelMapping } from "../pi-model-resolution";
import { assertUserLlmUsageAccess, UserLlmUsageLimitError } from "../user-llm-usage-policy";
import { sha256Hex } from "../sha256";
import type { WorkspaceSkillMenuItem } from "../../../../src/lib/workspace-skills";
import { fitWorkspaceGuidance, PROMPT_BUDGET_MARGIN_CHARS, V1_SYSTEM_PROMPT_APPEND_MAX_CHARS, WORKSPACE_GUIDANCE_PROMPT_MAX_CHARS } from "./workspace-guidance-prompt";
import { recordErrorEvent, recordObservabilityEvent } from "../observability";
import { createPiSystemPrompt } from "../pi-system-prompt";
import { appAgentsAvailable } from "./app-agents-availability";
import { resolveAgentSkillCatalog } from "../selfhost-agent-pack";
import { RUNTIME_PROMPT_PREAMBLE, RUNTIME_V2_PROMPT_PREAMBLE, type RuntimeRunConfig } from "./runtime-prompt";
import { CAMEL_CODE_RUNTIME_MODEL, PREVIOUS_AZURE_SOL_CAMEL_CODE_RUNTIME_MODEL, runtimeModelRoute, v2RuntimeRouteTarget, type RuntimeModelRoute } from "./model-routes";
import { HOSTED_KEY_SCOPE, ensureHostedKeyScope, hostedModelHeaders, selfhostOperatorEndpointOrigin, syncOrgKeyScope, syncV2OrgKeyScope } from "./key-scopes";
import { codexRoute } from "./codex-forwarder";

type OrgInfoLike = Partial<Organization> | null;

/**
 * The model a thread runs now, from what OrgDO stores: its own model when it
 * has one (normalized for the org's provider), else the org's default; an org
 * that has nothing to pay with defaults to the free model.
 */
export function storedThreadModel(
  env: Parameters<typeof isSelfhostRuntime>[0] & Parameters<typeof getEffectiveLlmProviderConfig>[0],
  input: {
    thread: { model?: unknown; workspace_id?: unknown } | null;
    workspaceId: string;
    llmProviderRecord: LlmProviderConfigRecord;
    orgInfo: OrgInfoLike;
  },
): LlmModel {
  const { thread, workspaceId, orgInfo } = input;
  const threadWorkspaceId = thread && typeof thread === "object" && "workspace_id" in thread
    ? thread.workspace_id
    : null;
  const effectiveLlmProviderRecord = getEffectiveLlmProviderConfig(env, input.llmProviderRecord);
  const customApi = getStoredCustomLlmProviderApi(effectiveLlmProviderRecord);
  const customModelId = getStoredCustomLlmProviderModelId(effectiveLlmProviderRecord);
  const awsRegion = getStoredBedrockAwsRegion(effectiveLlmProviderRecord);
  const billingStatus = orgInfo?.billing_status ?? "inactive";
  const totalCreditsCents =
    (orgInfo?.billing_credit_purchase_total_cents ?? 0) +
    (orgInfo?.billing_credit_grant_total_cents ?? 0);
  const shouldDefaultToCamelCode = Boolean(
    orgInfo &&
      !isSelfhostRuntime(env) &&
      !effectiveLlmProviderRecord &&
      billingStatus !== "enterprise" &&
      billingStatus !== "trialing" &&
      billingStatus !== "active" &&
      totalCreditsCents <= 0,
  );
  const stored = thread && threadWorkspaceId === workspaceId
    ? (thread as { model?: unknown }).model
    : undefined;
  if (stored === CUSTOM_LLM_MODEL) {
    return normalizeLlmModel(stored, effectiveLlmProviderRecord?.provider, { customApi, customModelId });
  }
  if (stored !== undefined) {
    return isSelfhostRuntime(env)
      ? normalizeLlmModel(stored, effectiveLlmProviderRecord?.provider, { customApi, customModelId, awsRegion, allowCamelCode: false })
      : normalizeLlmModel(stored);
  }
  return shouldDefaultToCamelCode
    ? CAMEL_CODE_LLM_MODEL
    : normalizeLlmModel(undefined, effectiveLlmProviderRecord?.provider, { customApi, customModelId, awsRegion });
}

/** A thread's model moved to the free model because hosted access ran out. */
export interface ThreadModelFallback {
  fromModel: string;
  toModel: string;
  reason: HostedModelFallbackReason;
}

export interface ThreadRuntimeRoute {
  /** The thread's model after any credit fallback. */
  threadModel: LlmModel;
  config: PiResolvedModelConfig;
  route: RuntimeModelRoute | null;
  fallback: ThreadModelFallback | null;
  llmProviderRecord: LlmProviderConfigRecord;
  orgInfo: Organization | null;
}

type OrgStub = {
  getModelPickerConfig(): Promise<OrgModelPickerConfig>;
  getThread(id: string): Promise<{ model?: unknown; workspace_id?: unknown } | null>;
  getProviderContext(capability: string): Promise<{ info: Organization | null; llmProviderConfig: LlmProviderConfigRecord }>;
  updateThreadModel(id: string, model: LlmModel, actorId?: string, expectedModel?: LlmModel): Promise<{ model: string } | null>;
  getCreditChargeableSpendUsd(): Promise<number>;
  getUserLlmUsageLimits(userId: string): Promise<{ status: { limits?: Array<{ remaining_usd: number }> } }>;
  checkUserLlmUsageAccess: Parameters<typeof assertUserLlmUsageAccess>[0]["checkUserLlmUsageAccess"];
};

function orgStub(env: ChatEnv, orgId: string): OrgStub {
  return env.ORG.get(env.ORG.idFromName(orgId)) as unknown as OrgStub;
}

/**
 * The model a thread resolves to now and how it runs on the runtime (null
 * route: it cannot). A thread whose hosted access ran out is moved to the free
 * model in OrgDO, as the DO does, unless someone changed its model meanwhile;
 * `persistFallback: false` only asks (the route is then the fallback's).
 */
export async function resolveThreadRuntimeRoute(
  env: ChatEnv,
  context: ChatContextState,
  options: { persistFallback?: boolean; allowFallback?: boolean; configuredModel?: string | null; selectedModel?: LlmModel } = {},
): Promise<ThreadRuntimeRoute> {
  const org = orgStub(env, context.orgId);
  // Use the capability-gated billing + provider snapshot to keep the policy
  // check in the existing parallel round, including on automatic fallback.
  const [thread, { info: orgInfo, llmProviderConfig: llmProviderRecord }, picker] = await Promise.all([
    options.selectedModel ? null : org.getThread(context.threadId),
    org.getProviderContext(await mintDoRpcCapability(env, "OrgDO.getProviderContext")),
    readOrgModelPickerConfig(org),
  ]);
  const allowCamelCode = !!orgInfo && !isSelfhostRuntime(env) && picker.policy?.allow_camel_code !== false;
  let threadModel = options.selectedModel ?? storedThreadModel(env, { thread, workspaceId: context.workspaceId, llmProviderRecord, orgInfo });
  const provider = getEffectiveLlmProviderConfig(env, llmProviderRecord);
  if (needsClaudeApproval(threadModel) && !getVerifiedClaudeModels(provider).includes(threadModel)) {
    throw new RuntimeRunRefused("This Claude model requires approval for the current provider.", "no_route");
  }
  if (isBedrockOpenAiModel(threadModel) && (provider?.provider !== "bedrock" ||
    !isBedrockOpenAiModelAllowedInRegion(threadModel, getStoredBedrockAwsRegion(provider)))) {
    throw new RuntimeRunRefused("This model is unavailable in the configured Bedrock region.", "no_route");
  }
  let fallback: ThreadModelFallback | null = null;
  let ranOn: string | null = null;
  const modelMapping = new PiModelMapping();
  const { getModel } = await import("@earendil-works/pi-ai/compat");
  const config = await resolvePiModelConfig(
    {
      env,
      modelMapping,
      resolveRequestConfig: async (resolved, ctx, requestedModelId) => {
        // Also runs for automatic credit fallback and previously saved chats.
        if (requestedModelId === CAMEL_CODE_LLM_MODEL && !allowCamelCode) {
          throw new RuntimeRunRefused("Your organization has disabled camelCode. Choose another model.", "no_route");
        }
        return resolvePiRequestConfig(
          {
            env,
            modelMapping,
            getChatMetadata: () => context,
            resolveByokCredentials: async (byokContext, options) => {
              const credentials = await resolveCurrentByokCredentials(env, async () => llmProviderRecord, byokContext, options);
              // A damaged Gemini record must never silently route Flash to hosted OpenRouter.
              if (resolved.provider === "google" && llmProviderRecord?.provider === "gemini" &&
                  (typeof credentials?.apiKey !== "string" || !credentials.apiKey.trim())) {
                throw new RuntimeRunRefused("The saved Gemini key is missing. Re-save it in Settings → AI Provider.", "no_route");
              }
              return credentials;
            },
            checkHostedModelAccess: (hostedContext, model) => checkHostedPiModelAccess(env, hostedContext, model),
          },
          resolved,
          ctx,
          requestedModelId,
        );
      },
      onBillingResolved: () => {},
      onHostedModelFallback: async (requestedModel, fallbackModel, reason) => {
        if (options.allowFallback === false) {
          throw new RuntimeRunRefused("The stored model is unavailable at its current credit level", "hosted_access");
        }
        ranOn = fallbackModel;
        if (options.persistFallback === false) {
          fallback = { fromModel: requestedModel, toModel: fallbackModel, reason };
          return;
        }
        const updated = await org.updateThreadModel(
          context.threadId,
          fallbackModel as LlmModel,
          context.userId ?? undefined,
          normalizeLlmModel(requestedModel),
        );
        // Someone chose another model while access was checked: theirs stands
        // for the next run; this one runs on the fallback.
        if (updated) fallback = { fromModel: requestedModel, toModel: fallbackModel, reason };
      },
    },
    context,
    { CHIRIDION_MODEL: threadModel },
    getModel as unknown as (provider: never, modelId: never) => Model<any>,
  );
  if (ranOn) threadModel = ranOn as LlmModel;
  const route = runtimeModelRoute(config, {
    orgId: context.orgId,
    threadModel,
    configuredModel: options.configuredModel,
    freeTier: isCreditFreeHostedModel(threadModel),
    operatorEndpointOrigin: selfhostOperatorEndpointOrigin(env),
  });
  return { threadModel, config, route, fallback, llmProviderRecord, orgInfo };
}

export class RuntimeRunRefused extends Error {
  constructor(message: string, readonly code: "no_route" | "usage_limit" | "hosted_access" | "not_configured") {
    super(message);
    this.name = "RuntimeRunRefused";
  }
}

export interface WorkspaceAgentGuidance {
  instructions: string;
  skills: WorkspaceSkillMenuItem[];
  revision: string | null;
}

export async function loadWorkspaceAgentGuidance(env: ChatEnv, context: ChatContextState): Promise<WorkspaceAgentGuidance> {
  const org = env.ORG.get(env.ORG.idFromName(context.orgId));
  const { instructions, skills, revision: generation } = await org.getWorkspaceAgentGuidance(context.workspaceId);
  // OrgDO orders skills by name. Bodies are read on demand and never affect the prompt.
  const hash = generation || instructions || skills.length
    ? (await sha256Hex(JSON.stringify([instructions, skills.map(({ name, description }) => [name, description])]))).slice(0, 16)
    : null;
  return { instructions, skills, revision: hash ? `${generation}:${hash}` : null };
}

// A new agent still needs the base prompt when guidance is unavailable.
export const UNAVAILABLE_WORKSPACE_GUIDANCE: WorkspaceAgentGuidance = { instructions: "", skills: [], revision: "stale" };

export async function tryLoadWorkspaceAgentGuidance(
  env: ChatEnv, context: ChatContextState, withDeadline?: <T>(read: Promise<T>) => Promise<T>,
): Promise<WorkspaceAgentGuidance | null> {
  try {
    const read = loadWorkspaceAgentGuidance(env, context);
    return await (withDeadline ? withDeadline(read) : read);
  } catch {
    recordErrorEvent(env, {
      event: "workspace_guidance_load_failed", component: "runtime_thread", operation: "prepare", status: "unavailable",
      threadId: context.threadId, workspaceId: context.workspaceId, orgId: context.orgId, userId: context.userId,
      error: "Could not load workspace agent guidance",
    });
    return null;
  }
}

export interface PreparedRuntimeRun extends RuntimeRunConfig {
  workspaceGuidance: WorkspaceAgentGuidance | null;
  threadModel: LlmModel;
  thinkingLevel: RuntimeAgentModel["thinkingLevel"];
  fallback: ThreadModelFallback | null;
  /** The effective route, including credit fallback, uses hosted camelCode. */
  camelCodeHosted: boolean;
  /** Reuse the route's org snapshot for the single allowance admission RPC. */
  orgInfo: Organization | null;
}

/** Milliseconds per step of one send, for its timing event (runtime-thread-telemetry). */
export type SendTimings = Partial<Record<
  "ban" | "prepare" | "route" | "access" | "keyScope" | "credit" | "limits" | "spent"
  | "configure" | "activity" | "patch" | "uploads" | "prompt" | "guidance",
  number
>>;

/** Run `step` and add how long it took to `timings` under `name`. */
export async function timed<T>(timings: SendTimings | undefined, name: keyof SendTimings, step: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    return await step();
  } finally {
    if (timings) timings[name] = (timings[name] ?? 0) + Date.now() - started;
  }
}

/**
 * Before a run, as `userId` (null: nobody's limits apply): the thread's route,
 * then at once the per-user gates, the key scope synced, and the spend limit
 * the run may use, the least of the org's hosted credit left and the user's
 * headroom. Throws RuntimeRunRefused when the run may not start.
 */
export async function prepareThreadRuntimeRun(
  env: ChatEnv,
  context: ChatContextState,
  userId: string | null,
  placement: Pick<ThreadRuntimeRecord, "agentId" | "runtimeVersion" | "model" | "keyScope">,
  timings?: SendTimings,
  allowFallback = true,
): Promise<PreparedRuntimeRun> {
  const { runtimeVersion } = placement;
  let resolved: ThreadRuntimeRoute;
  try {
    resolved = await timed(timings, "route", () => resolveThreadRuntimeRoute(env, context, {
      // A rejected send must preserve the model the user selected. Persist
      // a credit fallback only after the runtime accepts the turn.
      persistFallback: false,
      allowFallback,
      configuredModel: placement.agentId && placement.keyScope === HOSTED_KEY_SCOPE ? placement.model : undefined,
    }));
  } catch (error) {
    if (error instanceof HostedModelFallbackRequiredError) throw new RuntimeRunRefused(error.message, "hosted_access");
    throw error;
  }
  const { route, config, threadModel, fallback } = resolved;
  if (!route) throw new RuntimeRunRefused("This thread's model cannot run on the agent runtime; switch models to continue.", "no_route");
  const org = orgStub(env, context.orgId);
  const access = async () => {
    if (!userId) return;
    // Limits are checked against the model the runtime will call (the free
    // tier's runtime model is not the in-DO loop's dynamic route).
    const slash = route.model.indexOf("/");
    const gated = route.kind === "scope" && route.keyScope === HOSTED_KEY_SCOPE
      ? { provider: route.model.slice(0, slash), model: route.model.slice(slash + 1) }
      : { provider: config.usageProvider || config.model.provider, model: config.model.id };
    try {
      await assertUserLlmUsageAccess(org, {
        env,
        orgId: context.orgId,
        workspaceId: context.workspaceId,
        threadId: context.threadId,
        userId,
        ...gated,
      });
    } catch (error) {
      if (error instanceof UserLlmUsageLimitError) throw new RuntimeRunRefused(error.message, "usage_limit");
      throw error;
    }
  };
  const keyScope = () => runtimeVersion === "v2"
    ? syncV2RouteKeyScope(env, context, resolved)
    : syncRouteKeyScope(env, context, resolved);
  const credit = async () => config.billingSource === "hosted" && config.creditChargeable
    ? await hostedCreditRemainingUsd(org, resolved.orgInfo)
    : null;
  const limits = async () => userId
    ? ((await org.getUserLlmUsageLimits(userId)).status.limits ?? []).map((limit) => limit.remaining_usd)
    : [];
  // These RPCs are independent.
  const [, , creditLeft, userHeadroom, workspaceGuidance] = await Promise.all([
    timed(timings, "access", access),
    timed(timings, "keyScope", keyScope),
    timed(timings, "credit", credit),
    timed(timings, "limits", limits),
    timed(timings, "guidance", () => tryLoadWorkspaceAgentGuidance(env, context)),
  ]);
  const budgets = [...(creditLeft !== null ? [creditLeft] : []), ...userHeadroom];
  return {
    ...runtimeAgentModel(context, route, threadModel, runtimeVersion),
    spendLimitUsd: budgets.length > 0 ? Math.max(0, Math.min(...budgets)) : null,
    threadModel,
    fallback,
    camelCodeHosted: config.billingSource === "hosted" && isCreditFreeHostedModel(threadModel),
    orgInfo: resolved.orgInfo,
    workspaceGuidance,
  };
}

/** How a thread's agent runs its model on the runtime: what a new agent is made with, and a send configures. */
export interface RuntimeAgentModel {
  model: string;
  keyScope: string | null;
  modelHeaders: Record<string, string> | null;
  thinkingLevel: "low" | "medium" | "high";
}

export function runtimeAgentModel(
  context: ChatContextState,
  route: RuntimeModelRoute,
  threadModel: LlmModel,
  runtimeVersion?: "v1" | "v2",
): RuntimeAgentModel {
  const isLowReasoningCamelCode = (model: string) =>
    model === CAMEL_CODE_RUNTIME_MODEL || model === PREVIOUS_AZURE_SOL_CAMEL_CODE_RUNTIME_MODEL;
  if (runtimeVersion === "v2") {
    const target = v2RuntimeRouteTarget(route, context.orgId);
    return {
      model: target.model,
      keyScope: target.keyScope,
      modelHeaders: null,
      thinkingLevel: isLowReasoningCamelCode(target.model) ? "low" : primaryPiThinkingLevel(threadModel),
    };
  }
  return {
    model: route.model,
    keyScope: route.kind === "scope" ? route.keyScope : null,
    modelHeaders: route.kind === "scope" && route.keyScope === HOSTED_KEY_SCOPE ? hostedModelHeaders(context) : null,
    thinkingLevel: isLowReasoningCamelCode(route.model) ? "low" : primaryPiThinkingLevel(threadModel),
  };
}

export async function syncV2RouteKeyScope(
  env: ChatEnv,
  context: ChatContextState,
  { route, config, llmProviderRecord }: Pick<ThreadRuntimeRoute, "route" | "config" | "llmProviderRecord">,
): Promise<void> {
  if (!route) return;
  if (route.kind === "codex") {
    const codex = codexRoute(config);
    if (!codex) throw new RuntimeRunRefused("ChatGPT subscription credentials are unavailable.", "no_route");
    await syncV2OrgKeyScope(env, context.orgId, llmProviderRecord, codex);
    return;
  }
  if (route.keyScope === HOSTED_KEY_SCOPE) {
    // Hosted models on v2 run on the tenant/platform provider credentials (no scoped override).
    return;
  }
  // The scope the route's agent runs under: Bedrock Claude's own, or the org's.
  const { keyScope } = v2RuntimeRouteTarget(route, context.orgId);
  await syncV2OrgKeyScope(env, context.orgId, llmProviderRecord, undefined, keyScope ? { keyScope } : {});
}

/**
 * The runtime's copy of the key scope the thread's route runs under, brought
 * up to date (the hosted scope, or the org's BYOK one); a run or agent create
 * under a scope the runtime lacks is refused. Throws RuntimeRunRefused when
 * hosted models are not configured.
 */
export async function syncRouteKeyScope(
  env: ChatEnv,
  context: ChatContextState,
  { route, llmProviderRecord }: Pick<ThreadRuntimeRoute, "route" | "llmProviderRecord">,
): Promise<void> {
  if (route?.kind !== "scope") return;
  if (route.keyScope === HOSTED_KEY_SCOPE) {
    if (!await ensureHostedKeyScope(env)) throw new RuntimeRunRefused("Hosted models are not configured for the agent runtime.", "not_configured");
  } else {
    await syncOrgKeyScope(env, context.orgId, llmProviderRecord);
  }
}

/**
 * The org's hosted credit left, in USD (checkHostedPiModelAccess's
 * arithmetic); null when unmetered. Spend is OrgDO's running all-time
 * credit-chargeable total, so this is O(1).
 */
async function hostedCreditRemainingUsd(org: OrgStub, info: Organization | null): Promise<number | null> {
  if (!info || info.billing_status === "enterprise") return null;
  const spentUsd = await org.getCreditChargeableSpendUsd();
  const spentCents = Math.round(Number(spentUsd ?? 0) * 100);
  const totalCents = Number(info.billing_credit_purchase_total_cents ?? 0) + Number(info.billing_credit_grant_total_cents ?? 0);
  return Math.max(0, totalCents - spentCents) / 100;
}

/** The instructions a new runtime agent is created with: the runtime preamble, then chiridion's prompt. */
export function runtimeSystemPromptAppend(
  env: ChatEnv, context: ChatContextState, guidance: WorkspaceAgentGuidance, runtimeVersion?: "v2",
): string {
  const catalog = resolveAgentSkillCatalog(env);
  const options = {
    skillNames: catalog.skillNames,
    skillDescriptions: catalog.skillDescriptions,
    promptPrepend: catalog.promptPrepend,
    promptAppend: catalog.promptAppend,
    deployedConnectionsBindingEnabled: connectionsBindingEnabled(env),
    appAgentsEnabled: appAgentsAvailable(env),
  };
  const prefix = (runtimeVersion === "v2" ? RUNTIME_V2_PROMPT_PREAMBLE : RUNTIME_PROMPT_PREAMBLE) + "\n\n";
  const base = prefix + createPiSystemPrompt(context, options);
  const budget = runtimeVersion === "v2" ? WORKSPACE_GUIDANCE_PROMPT_MAX_CHARS
    : Math.max(0, V1_SYSTEM_PROMPT_APPEND_MAX_CHARS - base.length - PROMPT_BUDGET_MARGIN_CHARS);
  const fit = fitWorkspaceGuidance(guidance, budget);
  if (fit.level !== "full") {
    recordObservabilityEvent(env, {
      event: "workspace_guidance_prompt_trimmed", component: "runtime_thread", operation: "prompt",
      status: fit.level, workspaceId: context.workspaceId, orgId: context.orgId, threadId: context.threadId,
      count: fit.omittedSkills, size: budget,
    });
  }
  return fit.sections.instructions || fit.sections.catalog
    ? prefix + createPiSystemPrompt(context, { ...options, workspaceSections: fit.sections }) : base;
}
