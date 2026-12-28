/**
 * The runtime's `usage.recorded` events: one per model response of
 * chiridion's runtime agents, delivered to /agent-runtime/events. Each becomes
 * a usage_log row of the org in the agent's `context`, as the acting user
 * (actor, else subject), idempotent by the event id. Billing follows the key
 * scope: `hosted` is camelAI's (credit-chargeable unless the org is enterprise
 * or it is the free tier's model), an org scope or the Codex forwarder is the
 * org's own (BYOK), its model providers (custom endpoint, Bedrock's OpenAI
 * models) included: their declared price is only the estimate the in-DO loop
 * records too.
 *
 * v2 also reports a tool's own fee in its own event (`usage.tool_recorded`,
 * opt-in: one per answered web search, at its provider's catalog price). Each
 * becomes a `capability` row at that price, charged when the run's model
 * usage would be (toolUsageRowFor).
 */
import type { UsageRecordInput } from "../identity/org-do";
import type { Env } from "../types.js";
import {
  CAMEL_CODE_RUNTIME_MODEL,
  PREVIOUS_CAMEL_CODE_RUNTIME_MODELS,
  RUNTIME_MODEL_ENDPOINT,
} from "./model-routes.js";
import { HOSTED_KEY_SCOPE } from "./key-scopes.js";
import { recordWorkspaceThreadStreaming } from "../thread-status.js";

/** A `usage.recorded` event's `data`. */
export interface RuntimeUsageRecorded {
  /** null for a transcription made alone (POST /v1/transcriptions), which no agent made. */
  agentId: string | null;
  requestId?: string | null;
  subject?: string;
  actor?: string | null;
  context?: Record<string, unknown>;
  keyScope?: string | null;
  provider: string;
  model: string;
  /** `response`, `compaction`, `transcription` (audio a message attached, `audioSeconds` of it, no tokens), or `image` (images generated, `images` of them); later runtimes may add others. */
  kind?: string;
  audioSeconds?: number;
  images?: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  cost?: { usd?: number; source?: "provider" | "catalog" | "openrouter" | "estimate" };
  /**
   * A response that is not the answer: `content_filter`, its provider's content filter blocked it and the runtime made
   * the request again on the fallback model, whose own event follows. Kept for the books; never charged.
   */
  superseded?: string;
  at?: number;
}

/** One per tool fee camelRun reports (`usage.tool_recorded`), never part of `usage.recorded`. */
export interface RuntimeToolUsageRecorded {
  agentId: string;
  actor: string;
  context?: Record<string, unknown>;
  kind: string;
  model: string;
  provider: string;
  billingMode: "platform" | "byok";
  costUsd: number;
  at: number;
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/** usage_log's kind for the runtime's: model responses and compactions are LLM usage (no kind: an older runtime's response). */
function usageKindOf(kind: string | undefined): "llm" | "audio" | "image" | "unknown" {
  if (kind === undefined || kind === "response" || kind === "compaction") return "llm";
  if (kind === "transcription") return "audio";
  if (kind === "image") return "image";
  return "unknown";
}

export interface AppUsageSource {
  appId: string;
  billing: "hosted" | "byok";
}

export type ToolUsagePayer =
  | { thread: { keyScope: string | null; model: string | null } }
  | { app: AppUsageSource };

/** camelCode's free model, or an earlier one (its usage can arrive late): never charged to credits. */
export function isCreditFreeRuntimeModel(runtimeModel: string): boolean {
  const model = runtimeModel.replace(/:nitro$/, "");
  return [CAMEL_CODE_RUNTIME_MODEL, ...PREVIOUS_CAMEL_CODE_RUNTIME_MODELS]
    .some((free) => model === free.replace(/:nitro$/, ""));
}

function modelCostFields(cost: RuntimeUsageRecorded["cost"], preserveZero: boolean) {
  if (typeof cost?.usd !== "number" || !Number.isFinite(cost.usd) || cost.usd < 0) return {};
  // An OpenRouter receipt sets both the credit cost and the per-user meter,
  // even at $0. A pending receipt can also arrive as catalog $0.
  if (cost.source === "openrouter") return { cost_usd: cost.usd, reported_cost_usd: cost.usd };
  if (cost.usd === 0) return preserveZero ? { cost_usd: 0 } : {};
  return cost.source === "provider" ? { reported_cost_usd: cost.usd } : { estimated_cost_usd: cost.usd };
}

/** The usage_log row an event becomes (the provider and model as chiridion names them). */
export function usageRowFor(eventId: string, data: RuntimeUsageRecorded, org: { billing_status?: unknown } | null, app?: AppUsageSource) {
  const hosted = app ? app.billing === "hosted" : data.keyScope === HOSTED_KEY_SCOPE;
  let provider = text(data.provider);
  let model = text(data.model);
  // The Codex forwarder is a tenant endpoint (`chiridion/openai-codex/<model>`), and v2 runs `openai-codex/<model>`.
  if (provider === RUNTIME_MODEL_ENDPOINT && model.startsWith("openai-codex/")) {
    provider = "openai";
    model = model.slice("openai-codex/".length);
  } else if (provider === "openai-codex") {
    provider = "openai";
  }
  // chiridion's usage and pricing name Bedrock `bedrock`, its OpenAI models'
  // scope model providers (`bedrock-openai-<region>`) included.
  const govCloud = /^bedrock-openai-us-gov-(east|west)-1$/.test(provider);
  if (provider === "amazon-bedrock" || provider.startsWith("bedrock-openai-")) provider = "bedrock";
  if (provider === "google" && model.startsWith("gemini-")) provider = "gemini";
  const freeTier = isCreditFreeRuntimeModel(`${provider}/${model}`);
  // A catalog zero can mean a pending generation. Like an estimate it carries
  // no billed amount. Only an OpenRouter receipt confirms a provider zero.
  const unconfirmedOpenRouterCost = provider === "openrouter" && (
    data.cost?.source === "estimate" || (data.cost?.source === "catalog" && data.cost.usd === 0)
  );
  const context = data.context ?? {};
  return {
    workspace_id: text(context.workspace),
    // The runtime reports the agent itself as subject when it has none.
    user_id: text(data.actor) || (text(data.subject) !== text(data.agentId) ? text(data.subject) : ""),
    thread_id: app ? `app:${app.appId}` : text(context.thread),
    model: model || "unknown",
    provider: provider || "unknown",
    ...(govCloud && { bedrock_govcloud: true }),
    billing_source: hosted ? "hosted" : "byok",
    // A superseded response (blocked, and answered by the fallback's) is the platform's cost: the user pays for the answer once.
    credit_chargeable: hosted && (app !== undefined || !freeTier) && !unconfirmedOpenRouterCost &&
      !data.superseded && org?.billing_status !== "enterprise",
    // Audio attached to a runtime message is transcribed for its agent, and its generate_image tool makes
    // images for it: audio and image usage, on the agent's surface (auxiliary when made alone, with no agent).
    // A kind chiridion does not know yet is still recorded, at the runtime's cost, as `unknown`: never
    // repriced as a model response from its tokens.
    usage_kind: usageKindOf(data.kind),
    usage_surface: app ? "app_agent" : data.kind === "compaction" ? "compaction" : usageKindOf(data.kind) !== "llm" && !text(data.agentId) ? "auxiliary" : "agent",
    input_tokens: count(data.input),
    output_tokens: count(data.output),
    cache_creation_input_tokens: count(data.cacheWrite),
    cache_read_input_tokens: count(data.cacheRead),
    ...modelCostFields(data.cost, app !== undefined || provider === "openrouter"),
    duration_ms: 0,
    created_at_ms: typeof data.at === "number" ? data.at : Date.now(),
    source: "agent_runtime",
    source_id: eventId,
  } satisfies UsageRecordInput;
}

/**
 * The usage_log row a tool fee becomes, at camelRun's price (never repriced).
 * `billing_source` says who paid the tool's provider: camelAI's tenant on the
 * platform key (`hosted`) or the org's own key (`byok`, at $0). It is charged
 * to credits only when the run's model usage is: a hosted thread not on
 * camelCode's free model, or a hosted app, and never for enterprise. A BYOK
 * run's platform fee is camelAI's cost, recorded but not charged: BYOK never
 * consumes credits, and nothing would stop its balance from going negative.
 */
export function toolUsageRowFor(eventId: string, data: RuntimeToolUsageRecorded, org: { billing_status?: unknown } | null, payer: ToolUsagePayer) {
  const isApp = "app" in payer;
  const chargeableRun = isApp ? payer.app.billing === "hosted"
    : payer.thread.keyScope === HOSTED_KEY_SCOPE && !isCreditFreeRuntimeModel(payer.thread.model ?? "");
  const context = data.context ?? {};
  return {
    workspace_id: text(context.workspace),
    user_id: text(data.actor),
    thread_id: isApp ? `app:${payer.app.appId}` : text(context.thread),
    model: text(data.model) || "unknown",
    provider: text(data.provider) || "unknown",
    billing_source: data.billingMode === "byok" ? "byok" : "hosted",
    credit_chargeable: data.billingMode === "platform" && chargeableRun && org?.billing_status !== "enterprise",
    usage_kind: "capability",
    usage_surface: isApp ? "app_agent" : "agent",
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cost_usd: data.costUsd,
    duration_ms: 0,
    created_at_ms: data.at,
    source: "agent_runtime",
    source_id: eventId,
  } satisfies UsageRecordInput;
}

/**
 * Record one tool fee; false when it names no org (acknowledged all the same).
 * Unlike a model response it leaves the thread's running lease alone.
 */
export async function recordRuntimeToolUsage(env: Env, eventId: string, data: RuntimeToolUsageRecorded, payer: ToolUsagePayer): Promise<boolean> {
  const orgId = text(data.context?.org);
  if (!orgId) return false;
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const info = await org.getInfo();
  await org.recordUsage(toolUsageRowFor(eventId, data, info, payer));
  return true;
}

/** Record one event's usage; false when it names no org chiridion can bill (acknowledged all the same). */
export async function recordRuntimeUsage(
  env: Env, eventId: string, data: RuntimeUsageRecorded, app?: AppUsageSource, billing?: { billing_status?: unknown },
): Promise<boolean> {
  const orgId = text(data.context?.org);
  if (!orgId) return false;
  const org = env.ORG.get(env.ORG.idFromName(orgId));
  const info = billing ?? await org.getInfo();
  // Idempotent by (source, source_id): a redelivery finds the row and inserts nothing.
  const row = usageRowFor(eventId, data, info, app);
  await org.recordUsage(row);
  if (app) return true;
  // A model response means the run is still going: mark the thread running
  // (5-minute lease), which also brings back a row the sweeper cleared during
  // a long step. A response from before the thread's last completion is a
  // late delivery of a finished run: it only renews a row that is there.
  const running = async () => {
    const thread = row.thread_id ? await org.getThread(row.thread_id) : null;
    const completedAt = thread?.last_assistant_completed_at ?? null;
    // Completion times come from run events' `created`, whole seconds.
    const finished = completedAt !== null && completedAt + 1_000 >= row.created_at_ms;
    // Not known finished yet: its completion may be clearing the thread right
    // now (the runtime delivers a run's last usage and its end together), so a
    // row is only created when no completion at or after this event cleared it.
    await recordWorkspaceThreadStreaming(env, row.workspace_id, row.thread_id, true, finished ? { refresh: true, source: "runtime_usage" } : { eventAt: row.created_at_ms, source: "runtime_usage" });
  };
  await running()
    .catch((error) => console.warn("[agent-runtime-usage] could not renew the thread's running lease", error));
  return true;
}
