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
import {
  BEDROCK_OPENAI_BASE_URL,
  CUSTOM_MODEL_PROVIDER,
  HOSTED_KEY_SCOPE,
  bedrockOpenAiModelProvider,
  customEndpointRunsOnRuntime,
  orgKeyScope,
  runtimeModelId,
  v2OrgKeyScope,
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
    return { model: `openai-codex/${modelId}`, keyScope: v2OrgKeyScope(orgId) };
  }
  // Bedrock Claude runs as the inference-profile id runtimeModelRoute names
  // (`us.`/`eu.`/`jp.`/`au.`/`global.`): the scope's amazon-bedrock record is
  // bedrock-runtime's Anthropic endpoint, which takes only those (key-scopes.ts,
  // v2EntriesFromScope). The org's scope is v2's generation of it, whose
  // records are always the shape this id needs.
  const keyScope = route.keyScope === orgKeyScope(orgId) ? v2OrgKeyScope(orgId) : route.keyScope;
  return { model: route.model, keyScope };
}

/** The tenant model endpoint in the runtime that is chiridion's Codex forwarder. */
export const RUNTIME_MODEL_ENDPOINT = "chiridion";

/**
 * GPT-6 Luna, camelCode's runtime model until 2026-10-26 (now
 * CAMEL_CODE_RUNTIME_MODEL): a credit-free compat route that falls through
 * here, and usage.ts still treats its usage as free for runs in flight at the switch.
 */
export const FREE_TIER_RUNTIME_MODEL = "openrouter/openai/gpt-6-luna";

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
] as const;

export function isPreviousCamelCodeRuntimeModel(model: string | null | undefined): model is typeof PREVIOUS_CAMEL_CODE_RUNTIME_MODELS[number] {
  return PREVIOUS_CAMEL_CODE_RUNTIME_MODELS.some((previous) => previous === model);
}

/**
 * The most context one camelCode request carries: the runtime compacts before
 * a request would pass it, below Azure's 272K long-context pricing threshold.
 */
export const CAMEL_CODE_CONTEXT_TOKENS = 262_144;

/** The runtime run limits an agent on `model` gets of chiridion's own: only camelCode has any. */
export function runtimeRunLimits(model: string | null | undefined): { contextTokens: number } | null {
  return model === CAMEL_CODE_RUNTIME_MODEL ||
    model === PREVIOUS_AZURE_SOL_CAMEL_CODE_RUNTIME_MODEL ||
    model === PREVIOUS_AZURE_CAMEL_CODE_RUNTIME_MODEL
    ? { contextTokens: CAMEL_CODE_CONTEXT_TOKENS }
    : null;
}

/**
 * Bedrock's Converse ids for the bare ids chiridion's resolver names (bedrock-mantle's), where they
 * differ: Haiku 4.5 keeps its dated, versioned id there.
 */
const BEDROCK_CONVERSE_IDS: Record<string, string> = {
  "anthropic.claude-haiku-4-5": "anthropic.claude-haiku-4-5-20251001-v1:0",
};

/**
 * The geographic cross-region inference profiles Bedrock offers for each Claude model chiridion
 * resolves, as the runtime's catalog (Pi 0.87.1) lists them and `aws bedrock
 * list-inference-profiles` showed them on 2026-09-28. APAC has no `apac.` profile for any current
 * Claude (only 3.x and Sonnet 4): Tokyo and Osaka have `jp.`, Sydney and Melbourne `au.`, each for
 * some models. A model or region not listed here takes the `global.` profile, which every
 * commercial region offers for every current Claude. Sonnet 5.5 and Haiku 5.5 take it everywhere:
 * Pi 1.1's catalog (the runtime's since 0.6.0) lists geographic profiles for both, priced 10%
 * over global, but Bedrock refused Sonnet 5.5's `us.`/`eu.` ids on 2026-09-28 (#87), so neither
 * moves to them before Bedrock is checked.
 */
const BEDROCK_GEO_PROFILES: Record<string, ReadonlySet<string>> = {
  "anthropic.claude-opus-5-5": new Set(["us", "eu", "jp", "au"]),
  "anthropic.claude-haiku-4-5-20251001-v1:0": new Set(["us", "eu", "jp", "au"]),
  "anthropic.claude-fable-5-1": new Set(["us"]),
};

function bedrockGeo(region: string): string | undefined {
  if (region.startsWith("us-")) return "us";
  if (region.startsWith("eu-")) return "eu";
  if (region === "ap-northeast-1" || region === "ap-northeast-3") return "jp";
  if (region === "ap-southeast-2" || region === "ap-southeast-4") return "au";
  return undefined;
}

/**
 * bedrock-runtime (Converse on v1, its Anthropic Messages endpoint on v2) takes Claude through a
 * cross-region inference profile: the region's geography (`us.`/`eu.`/`jp.`/`au.`) + the model id
 * where Bedrock has one, `global.` otherwise. Bare ids are refused there ("on-demand throughput
 * isn't supported"). The bedrock-mantle endpoint chiridion's own loop uses takes the bare id, and
 * serves neither Sonnet 5.5, Haiku 5.5 nor Fable 5.1.
 */
export function bedrockInferenceProfileId(modelId: string, region: string): string {
  if (/^(us|eu|apac|jp|au|global)\./.test(modelId)) return modelId;
  const id = BEDROCK_CONVERSE_IDS[modelId] ?? modelId;
  const geo = bedrockGeo(region);
  return geo && BEDROCK_GEO_PROFILES[id]?.has(geo) ? `${geo}.${id}` : `global.${id}`;
}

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
  if ((config.usageProvider === "anthropic" || config.usageProvider === "openai") && model.provider === config.usageProvider) {
    return { kind: "scope", model: `${config.usageProvider}/${model.id}`, keyScope: scope };
  }
  return null;
}
