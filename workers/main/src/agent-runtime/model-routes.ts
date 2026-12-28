/**
 * How a thread's resolved model (chiridion's resolver: picker, BYOK, hosted
 * gateway, credit fallback) runs on the hosted agent runtime:
 *
 * - `scope`: the runtime calls the provider itself, with a normal Pi model id
 *   and the keys of a key scope (`hosted`, or the org's `org_<id>`), and
 *   reports usage back as `usage.recorded` webhook events (agent-runtime/usage.ts);
 * - `codex`: the org's ChatGPT subscription, which only chiridion can
 *   authenticate: `chiridion/openai-codex/<model>` through chiridion's
 *   forwarder (agent-runtime/codex-forwarder.ts);
 * - null: no runtime route (the gateway's other dynamic routes, a custom
 *   endpoint the runtime cannot call: not `https` outside self-host). Such a
 *   thread cannot run (a new one is refused; an old one opens read-only). A self-host install's operator provider (SELFHOST_AI_*)
 *   routes as the BYOK provider it is, with the org's scope holding its key
 *   (key-scopes.ts, selfhostScopeProviders).
 *
 * An org's own endpoints are model providers of its key scope (key-scopes.ts):
 * its custom endpoint `custom/<model id>`, Bedrock's OpenAI models
 * `bedrock-openai-<region>/<model id>`.
 */
import type { PiResolvedModelConfig } from "../chat-thread/pi-model-config";
import { CAMEL_CODE_LLM_MODEL } from "../../../../src/lib/llm-provider-config";
import { codexRoute } from "./codex-forwarder";
import { bedrockInferenceProfileId } from "../bedrock-inference-profiles";
import {
  BEDROCK_OPENAI_BASE_URL,
  CUSTOM_MODEL_PROVIDER,
  HOSTED_KEY_SCOPE,
  bedrockOpenAiModelProvider,
  customEndpointRunsOnRuntime,
  orgKeyScope,
  runtimeModelId,
  v2BedrockRuntimeKeyScope,
} from "./key-scopes";

export type RuntimeModelRoute =
  | { kind: "scope"; model: string; keyScope: string }
  | { kind: "codex"; model: string };

export function v2WireKeyScope(keyScope: string | null | undefined): string | null {
  return keyScope && keyScope !== HOSTED_KEY_SCOPE ? keyScope : null;
}

export function v2RuntimeRouteTarget(
  route: RuntimeModelRoute,
  orgId: string,
): { model: string; keyScope: string | null } {
  if (route.kind === "codex") {
    const prefix = `${RUNTIME_MODEL_ENDPOINT}/openai-codex/`;
    const modelId = route.model.startsWith(prefix) ? route.model.slice(prefix.length) : route.model;
    return { model: `openai-codex/${modelId}`, keyScope: orgKeyScope(orgId) };
  }
  // Pi/v1 calls the native provider google. v2 uses gemini for both
  // the model prefix and the org's provider record (key-scopes.ts).
  if (route.model.startsWith("google/")) {
    return { model: `gemini/${route.model.slice("google/".length)}`, keyScope: route.keyScope };
  }
  // Bedrock Claude runs as the inference-profile id runtimeModelRoute names
  // (`us.`/`eu.`/`jp.`/`au.`/`global.`), under the org's Bedrock Claude scope,
  // whose amazon-bedrock record is bedrock-runtime's Anthropic endpoint, which
  // takes only those (key-scopes.ts, v2BedrockRuntimeKeyScope). Every other
  // route keeps its scope.
  if (route.model.startsWith("amazon-bedrock/") && route.keyScope === orgKeyScope(orgId)) {
    return { model: route.model, keyScope: v2BedrockRuntimeKeyScope(orgId) };
  }
  return { model: route.model, keyScope: route.keyScope };
}

/** The tenant model endpoint in the runtime that is chiridion's Codex forwarder. */
export const RUNTIME_MODEL_ENDPOINT = "chiridion";

/**
 * GPT-6 Luna, camelCode's runtime model until 2026-10-26 (now
 * CAMEL_CODE_RUNTIME_MODEL): a credit-free compat route that falls through
 * here, and usage.ts still treats its usage as free for runs in flight at the switch.
 */
export const FREE_TIER_RUNTIME_MODEL = "openai/gpt-6-luna";

/**
 * GPT-6 Luna runs on camelRun's platform OpenAI credential, not through
 * OpenRouter: hosted threads that pick it and the free tier both route here.
 * The OpenRouter route stays listed so late usage from runs started on it
 * stays credit-free.
 */
export const LUNA_RUNTIME_MODEL = FREE_TIER_RUNTIME_MODEL;
export const PREVIOUS_FREE_TIER_RUNTIME_MODEL = "openrouter/openai/gpt-6-luna";

/**
 * camelCode uses camelRun's platform Azure deployment. The hosted key scope
 * holds no `azure` entry, so camelRun uses its platform credential.
 */
export const CAMEL_CODE_RUNTIME_MODEL = "azure/gpt-6.1-terra";

/** Prior Azure camelCode routes, retained for existing camelCode agents. */
export const PREVIOUS_AZURE_SOL_CAMEL_CODE_RUNTIME_MODEL = "azure/gpt-6.2-sol";
export const PREVIOUS_AZURE_CAMEL_CODE_RUNTIME_MODEL = "azure/deepseek-v4.1-flash";

/**
 * camelCode's prior OpenRouter model and the legacy Azure DeepSeek route's
 * content-filter fallback. Delayed usage on that route stays credit-free.
 */
export const PREVIOUS_CAMEL_CODE_RUNTIME_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1017:nitro";

export const PREVIOUS_CAMEL_CODE_RUNTIME_MODELS = [
  PREVIOUS_AZURE_SOL_CAMEL_CODE_RUNTIME_MODEL,
  PREVIOUS_AZURE_CAMEL_CODE_RUNTIME_MODEL,
  PREVIOUS_CAMEL_CODE_RUNTIME_MODEL,
  FREE_TIER_RUNTIME_MODEL,
  PREVIOUS_FREE_TIER_RUNTIME_MODEL,
] as const;

export function isPreviousCamelCodeRuntimeModel(model: string | null | undefined): model is typeof PREVIOUS_CAMEL_CODE_RUNTIME_MODELS[number] {
  return PREVIOUS_CAMEL_CODE_RUNTIME_MODELS.some((previous) => previous === model);
}

/**
 * The most context one camelCode request carries: the runtime compacts before
 * a request would pass it, below Azure's 272K long-context pricing threshold.
 */
export const CAMEL_CODE_CONTEXT_TOKENS = 262_144;

/** These Azure deployments identify camelCode unambiguously. Luna also has a paid picker ID. */
export function isAzureCamelCodeModel(model: string | null | undefined): boolean {
  return model === CAMEL_CODE_RUNTIME_MODEL ||
    model === PREVIOUS_AZURE_SOL_CAMEL_CODE_RUNTIME_MODEL ||
    model === PREVIOUS_AZURE_CAMEL_CODE_RUNTIME_MODEL;
}

/** The runtime run limits an agent on `model` gets of chiridion's own: only camelCode has any. */
export function runtimeRunLimits(model: string | null | undefined): { contextTokens: number } | null {
  return isAzureCamelCodeModel(model) ? { contextTokens: CAMEL_CODE_CONTEXT_TOKENS } : null;
}

/**
 * camelRun v2 has no `runLimits`: the cap is its compaction threshold instead
 * (`compactThresholdTokens`). camelCode compacts once its context passes this,
 * leaving a round of tool results' room so the next request stays within
 * CAMEL_CODE_CONTEXT_TOKENS. Without it a v2 camelCode agent compacted at 85%
 * of Terra's 1.05M window, so its requests passed the 272K price tier.
 */
export const CAMEL_CODE_COMPACT_THRESHOLD_TOKENS = CAMEL_CODE_CONTEXT_TOKENS - 32_768;

/**
 * The `compactThresholdTokens` a v2 agent on `model` is configured with: only
 * camelCode has one of chiridion's own.
 */
export function v2CompactThresholdTokens(model: string | null | undefined): number | undefined {
  return runtimeRunLimits(model) ? CAMEL_CODE_COMPACT_THRESHOLD_TOKENS : undefined;
}

/**
 * camelRun v2 cannot remove an agent's `compactThresholdTokens` (a PUT without
 * it keeps it; null is refused), and it clamps one to 80% of the model's
 * window. An agent that leaves camelCode gets this instead, which the runtime
 * clamps to that 80%: near its default of 85%, not camelCode's cap.
 */
export const V2_UNCAPPED_COMPACT_THRESHOLD_TOKENS = 100_000_000;

export { bedrockInferenceProfileId } from "../bedrock-inference-profiles";

export function runtimeModelRoute(
  config: PiResolvedModelConfig,
  context: {
    orgId: string;
    freeTier?: boolean;
    /** Persisted picker id, after any hosted-credit fallback. */
    threadModel?: string;
    /** Model of an already configured hosted agent. */
    configuredModel?: string | null;
    /**
     * The origin of a self-host operator's own custom endpoint
     * (key-scopes.ts, selfhostOperatorEndpointOrigin), the one endpoint the
     * bundled runtime may call over `http` or on loopback.
     */
    operatorEndpointOrigin?: string | null;
  },
): RuntimeModelRoute | null {
  const { model } = config;
  if (model.provider === "cloudflare-ai-gateway") {
    if (context.threadModel === CAMEL_CODE_LLM_MODEL) {
      // Every camelCode thread runs the current route, including agents configured on a
      // previous one: the next turn reconfigures them (thread-runtime.ts, modelChanged).
      // The previous routes stay listed only so usage reported for runs in flight at a
      // switch is still billed as camelCode (usage.ts).
      return { kind: "scope", model: CAMEL_CODE_RUNTIME_MODEL, keyScope: HOSTED_KEY_SCOPE };
    }
    if (context.freeTier && config.usageProvider === "compat") {
      return { kind: "scope", model: FREE_TIER_RUNTIME_MODEL, keyScope: HOSTED_KEY_SCOPE };
    }
    // The hosted scope holds OpenRouter through the gateway.
    if (config.usageProvider !== "openrouter") return null;
    if (model.id === "openai/gpt-6-luna") return { kind: "scope", model: LUNA_RUNTIME_MODEL, keyScope: HOSTED_KEY_SCOPE };
    return { kind: "scope", model: `openrouter/${model.id}`, keyScope: HOSTED_KEY_SCOPE };
  }
  if (config.billingSource !== "byok" || !config.apiKey) return null;
  const scope = orgKeyScope(context.orgId);
  if (model.provider === "openai-codex") {
    return codexRoute(config) ? { kind: "codex", model: `${RUNTIME_MODEL_ENDPOINT}/openai-codex/${model.id}` } : null;
  }
  if (config.usageProvider === "bedrock") {
    // GPT over bedrock-mantle's OpenAI API: the scope's model provider for that region.
    const served = model.api === "openai-responses" ? BEDROCK_OPENAI_BASE_URL.exec(model.baseUrl)?.[1] : undefined;
    if (served) return { kind: "scope", model: `${bedrockOpenAiModelProvider(served)}/${model.id}`, keyScope: scope };
    const region = /^https:\/\/bedrock-mantle\.([a-z0-9-]+)\.api\.aws\/anthropic\/?$/.exec(model.baseUrl)?.[1];
    if (!region || model.api !== "anthropic-messages") return null;
    return { kind: "scope", model: `amazon-bedrock/${bedrockInferenceProfileId(model.id, region)}`, keyScope: scope };
  }
  if (config.usageProvider === "custom") {
    // The key's header as the in-DO loop sends it (customProviderAuthHeaders):
    // Anthropic Messages takes x-api-key unless the org chose Bearer.
    const bearer = typeof config.headers?.Authorization === "string";
    const authType = model.api === "anthropic-messages" && !bearer ? "x-api-key" : "bearer";
    if (model.provider !== "custom" || !runtimeModelId(model.id) || !customEndpointRunsOnRuntime(model.api, authType, model.baseUrl, context.operatorEndpointOrigin)) return null;
    return { kind: "scope", model: `${CUSTOM_MODEL_PROVIDER}/${model.id}`, keyScope: scope };
  }
  if (config.usageProvider === "openrouter") {
    if (!/^https:\/\/openrouter\.ai\/api(\/v1)?\/?$/.test(model.baseUrl)) return null;
    return { kind: "scope", model: `openrouter/${model.id}`, keyScope: scope };
  }
  if (config.usageProvider === "gemini" && model.provider === "google" && model.api === "google-generative-ai") {
    return { kind: "scope", model: `google/${model.id}`, keyScope: scope };
  }
  if ((config.usageProvider === "anthropic" || config.usageProvider === "openai") && model.provider === config.usageProvider) {
    return { kind: "scope", model: `${config.usageProvider}/${model.id}`, keyScope: scope };
  }
  return null;
}
