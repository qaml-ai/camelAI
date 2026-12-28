import { retiredOpenRouterModel } from "../../../src/lib/retired-models";
import { mintDoRpcCapability } from "../../../src/lib/do-rpc-capability";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { OrgDO } from "./auth";
import { decryptCredentials, IntegrationKeyUnavailableError } from "../../../src/lib/integration-crypto";
import {
  CAMEL_CODE_LLM_MODEL,
  DEFAULT_GEMINI_MODEL,
  GEMINI_MODELS,
  getVerifiedClaudeModels,
  isBedrockOpenAiModel,
  isCreditFreeHostedModel,
  isLlmModel,
  needsClaudeApproval,
  parseStoredLlmProviderConfig,
  replaceLegacyClaudeModelId,
  type VerifiedClaudeModel,
} from "../../../src/lib/llm-provider-config";
import { PiModelMapping } from "./pi-model-resolution";
import {
  DEFAULT_CLOUDFLARE_AI_GATEWAY_ORIGIN,
  resolveCloudflareGatewayOrigin,
} from "../../../src/lib/cloudflare-ai-gateway";
import {
  getSelfhostAiProviderCredentials,
  getSelfhostAiProviderStatus,
  type SelfhostAiProviderEnv,
} from "../../../src/lib/selfhost-ai-provider";
import { isSelfhostRuntime } from "../../../src/lib/selfhost-runtime";
import {
  BedrockPiCompletionError,
  chatCompletionToPiCall,
  runBedrockViaPi,
} from "./bedrock-pi-adapter";
import { getHostedVllmPriority } from "./hosted-vllm-priority";
import { awaitRpc, materializeRpcResult } from "./rpc-result";
import { assertUserLlmUsageAccess } from "./user-llm-usage-policy";
import { recordObservabilityEvent } from "./observability";
import type { VirtualServiceScope } from "./virtual-service-scope";

export interface AIVirtualBindingEnv extends SelfhostAiProviderEnv {
  ORG: DurableObjectNamespace<OrgDO>;
  AI?: Ai;
  R2_BUCKET?: R2Bucket;
  CF_GATEWAY_NAME?: string;
  CF_GATEWAY_BASE_URL?: string;
  CF_GATEWAY_TOKEN?: string;
  AI_GATEWAY_AUTH_TOKEN?: string;
  TEST_LLM_REPLAY_URL?: string;
  INTEGRATION_SECRET_KEY?: string;
  // Integration key ring (src/lib/integration-crypto.ts): JSON kid->key secret + write kid var.
  INTEGRATION_KEYRING?: string;
  INTEGRATION_KEY_PRIMARY?: string;
  DO_RPC_CAPABILITY_KEY?: string;
  OBSERVABILITY_EVENTS?: AnalyticsEngineDataset;
}

export interface AIVirtualBindingProps {
  orgId: string;
  workspaceId: string;
  userId?: string;
}

export interface VirtualAiRunScope extends VirtualServiceScope<AIVirtualBindingEnv, AIVirtualBindingProps> {
  runBedrock?: typeof runBedrockViaPi;
}

export type TierName = "cheap" | "fast" | "auto" | "smart";
export type ProviderKind = "openai" | "anthropic" | "bedrock" | "gemini" | "openrouter";
export type GatewayProvider = "compat" | "openrouter";

const TIERS: ReadonlySet<TierName> = new Set(["cheap", "fast", "auto", "smart"]);

const TIER_MODELS: Readonly<Record<ProviderKind, Readonly<Record<TierName, string>>>> = {
  openai: {
    cheap: "gpt-6-luna",
    fast: "gpt-6-luna",
    auto: "gpt-6-luna",
    smart: "gpt-6.2-sol",
  },
  anthropic: {
    cheap: "claude-sonnet-5-5",
    fast: "claude-sonnet-5-5",
    auto: "claude-sonnet-5-5",
    smart: "claude-opus-5-5",
  },
  bedrock: {
    cheap: "anthropic.claude-sonnet-5-5",
    fast: "anthropic.claude-sonnet-5-5",
    auto: "anthropic.claude-sonnet-5-5",
    smart: "anthropic.claude-opus-5-5",
  },
  gemini: {
    cheap: DEFAULT_GEMINI_MODEL,
    fast: DEFAULT_GEMINI_MODEL,
    auto: DEFAULT_GEMINI_MODEL,
    smart: DEFAULT_GEMINI_MODEL,
  },
  openrouter: {
    cheap: "openai/gpt-6-luna",
    fast: "openai/gpt-6-luna",
    auto: "openai/gpt-6-luna",
    smart: "anthropic/claude-sonnet-5.6",
  },
};

// Mantle host region for Bedrock BYOK env.AI.run tier calls.
const DEFAULT_BEDROCK_REGION = "us-east-1";

// Models with no Bedrock route are answered by the auto tier's model; the response's `model` field names it.
const SELFHOST_BEDROCK_DEFAULT_MODEL = TIER_MODELS.bedrock.auto;

// These take a prompt or messages but do not return text, so must not be quietly
// answered by a chat model. Other non-text models are caught by the input check.
const SELFHOST_BEDROCK_NON_TEXT_MODELS = /^(?:@cf\/(?:black-forest-labs|stabilityai|runwayml|bytedance|lykon|leonardo|myshell-ai|deepgram)\/)|stable-diffusion|dall-e|image/;

export function resolveSelfhostBedrockModel(model: string): string {
  if (TIERS.has(model as TierName)) return TIER_MODELS.bedrock[model as TierName];
  const lower = model.toLowerCase();
  if (SELFHOST_BEDROCK_NON_TEXT_MODELS.test(lower)) {
    throw new Error(
      `Model "${model}" isn't available through env.AI on this install. Its AI provider is AWS Bedrock, which serves text generation here (chat messages or a text prompt), and this model makes images, audio or other non-text output.`,
    );
  }
  if (lower.includes("claude")) {
    if (/sonnet-5[.-]6$/.test(lower)) return "anthropic.claude-sonnet-5-6";
    if (lower.includes("fable")) return "anthropic.claude-fable-5-1";
    if (lower.includes("opus")) return "anthropic.claude-opus-5-5";
    if (lower.includes("haiku")) {
      return /haiku-4[-.]5/.test(lower)
        ? "anthropic.claude-haiku-4-5"
        : "anthropic.claude-haiku-5-5";
    }
    return "anthropic.claude-sonnet-5-5";
  }
  return SELFHOST_BEDROCK_DEFAULT_MODEL;
}

export function toSelfhostBedrockInput(
  model: string,
  input: unknown,
): Record<string, unknown> {
  const unsupported = () => new Error(
    `env.AI.run("${model}") needs chat "messages" or a text "prompt" on this install. Its AI provider is AWS Bedrock, which serves text generation here; image, audio, embedding and other non-text inputs aren't supported.`,
  );
  if (!input || typeof input !== "object" || Array.isArray(input)) throw unsupported();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) throw unsupported();
  const obj = input as Record<string, unknown>;
  if ("image" in obj || "audio" in obj || "mask" in obj) throw unsupported();
  if (Array.isArray(obj.messages) && obj.messages.length > 0) return obj;
  if (typeof obj.prompt === "string" && obj.prompt.length > 0) {
    const { prompt, ...rest } = obj;
    return { ...rest, messages: [{ role: "user", content: prompt }] };
  }
  throw unsupported();
}

function selfhostBedrockProvider(
  env: AIVirtualBindingEnv,
): { apiKey: string; awsRegion: string } | null {
  if (!isSelfhostRuntime(env)) return null;
  const status = getSelfhostAiProviderStatus(env);
  if (status.provider !== "bedrock") return null;
  if (!status.valid) {
    throw new Error(status.message ?? "Self-host AI provider is not configured correctly.");
  }
  const creds = getSelfhostAiProviderCredentials(env)!;
  return { apiKey: creds.apiKey, awsRegion: creds.awsRegion ?? DEFAULT_BEDROCK_REGION };
}

/**
 * Back-compat shim for already-deployed user workers that still call the old
 * model strings the pre-tier `resolveModel` accepted. Without this, the
 * pass-through path would turn removed friendly model ids into non-existent
 * OpenRouter ids and `auto_search` into `auto_search:nitro`, breaking those
 * apps on rollout.
 *
 * - The old "auto"-family routes (`dynamic/auto`, `auto_search`) map to the
 *   `auto` tier. Search grounding was removed, so `auto_search` degrades to a
 *   plain completion rather than erroring.
 * - `dynamic/auto_image` maps to the private `auto_image` route (see
 *   executeVirtualAiRun) so image generation keeps working.
 * - Old friendly model names map to their OpenRouter ids; current friendly ids
 *   with hosted routing semantics are resolved explicitly in resolveRouting.
 */
const LEGACY_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "dynamic/auto": "auto",
  auto_search: "auto",
  "dynamic/auto_search": "auto",
  "dynamic/auto_image": "auto_image",
  "gpt-5.5": "openai/gpt-6.1-sol",
  "openai/gpt-5.5": "openai/gpt-6.1-sol",
  "kimi-k2.6": "moonshotai/kimi-k3",
  "kimi-latest": "moonshotai/kimi-k3",
  "kimi-k2.7-code": "moonshotai/kimi-k3",
  "kimi-k3": "moonshotai/kimi-k3",
  opus: "anthropic/claude-opus-5.5",
  "opus-4.7": "anthropic/claude-opus-5.5",
  "opus-4.8": "anthropic/claude-opus-5.5",
  "opus-5": "anthropic/claude-opus-5.5",
  "opus-5.5": "anthropic/claude-opus-5.5",
  "fable-5": "anthropic/claude-fable-5.1",
  "fable-5.1": "anthropic/claude-fable-5.1",
  "grok-4.3": "x-ai/grok-4.7",
  "x-ai/grok-4.3": "x-ai/grok-4.7",
  "grok-latest": "x-ai/grok-4.7",
  "grok-4.5": "x-ai/grok-4.7",
  "grok-4.7": "x-ai/grok-4.7",
  "glm-5.2": "z-ai/glm-5.3",
  "z-ai/glm-5.2": "z-ai/glm-5.3",
  "glm-5.3": "z-ai/glm-5.3",
  "glm-5.3-flash": "z-ai/glm-5.3-flash",
  "glm-latest": "z-ai/glm-5.3",
  "gemini-3.5-flash": "google/gemini-3.8-flash",
  "gemini-3-flash-preview": "google/gemini-3.8-flash",
  "gemini-3.1-pro-preview": "google/gemini-3.8-flash",
  "gemini-3.8-flash": "google/gemini-3.8-flash",
  "deepseek-v4.1-flash": "deepseek/deepseek-v4.1-flash",
};

const DEEPSEEK_V4_VIRTUAL_AI_ROUTES: Readonly<
  Record<
    string,
    {
      nativeOpenRouterModel: string;
      hostedModel: string;
      hostedGatewayProvider: GatewayProvider;
      allowOpenRouterByok: boolean;
    }
  >
> = {
  "deepseek-v4-pro": {
    nativeOpenRouterModel: "deepseek/deepseek-v4-pro",
    hostedModel: "dynamic/deepseek-v4-pro-fallback",
    hostedGatewayProvider: "compat",
    allowOpenRouterByok: true,
  },
  "deepseek-v4-auto": {
    // Backward-compatible public id; hosted execution has moved to Luna.
    nativeOpenRouterModel: "openai/gpt-5.6-luna",
    hostedModel: "openai/gpt-5.6-luna",
    hostedGatewayProvider: "openrouter",
    allowOpenRouterByok: false,
  },
  "deepseek-v4-flash": {
    nativeOpenRouterModel: "deepseek/deepseek-v4-flash",
    hostedModel: "dynamic/deepseek-v4-flash-fallback",
    hostedGatewayProvider: "compat",
    allowOpenRouterByok: true,
  },
};

/**
 * Rewrite a legacy model string to its current equivalent. Idempotent — a
 * value that isn't a legacy alias (including current tier names and OpenRouter
 * ids) passes through unchanged.
 */
export function normalizeLegacyModel(model: string): string {
  const trimmed = model.trim();
  // Keep image calls on OpenRouter so the org's key and billing source survive.
  const id = trimmed.replace(/:nitro$/, "");
  if (/^(?:openai\/)?(?:gpt-image-1(?:-mini|\.5(?:-2025-12-16)?)?|chatgpt-image-latest|dall-e-[23])$/.test(id)) {
    return "openai/gpt-5.4-image-2";
  }
  if (/^(?:google\/)?gemini-3-pro-image-preview$/.test(id)) return "google/gemini-3-pro-image";
  if (/^(?:google\/)?gemini-(?:2\.5-flash|3\.1-flash)-image-preview$/.test(id)) return "google/gemini-3.1-flash-image";
  return LEGACY_MODEL_ALIASES[trimmed] ?? retiredOpenRouterModel(trimmed) ?? trimmed;
}

interface ResolvedRouting {
  /** Provider family used for BYOK compatibility and default usage attribution. */
  provider: ProviderKind;
  /** AI Gateway route family for non-Bedrock requests. */
  gatewayProvider: GatewayProvider;
  /** Provider value stored on usage rows. Defaults to `provider`. */
  usageProvider?: string;
  /** Model id sent to the provider (already :nitro-suffixed for OpenRouter). */
  model: string;
  /** Per-request auth: user's BYOK key, or undefined to use the hosted gateway token. */
  byokKey?: string;
  /** Bedrock-only: region for the Converse URL. */
  awsRegion?: string;
  /** Served by the self-host install's own provider (SELFHOST_AI_*). */
  installProvider?: true;
}

/** Recognize both the picker id and the wire spellings of gated models. */
function bindingPickerId(raw: string, normalized: string) {
  const requested = raw.trim();
  if (isLlmModel(requested)) return requested;
  const native = normalized.toLowerCase().replace(/^openrouter\//, "").replace(/:[^/]+$/, "");
  if (isLlmModel(native)) return native;
  const claude = replaceLegacyClaudeModelId(native.replace(/^anthropic\//, ""));
  if (needsClaudeApproval(claude) || claude === "sonnet-5.6") return claude;
  const google = native.replace(/^google\//, "");
  if (isLlmModel(google) && GEMINI_MODELS.has(google)) return google;
  return null;
}

/**
 * Resolve a model string + the org's BYOK config into a concrete provider route.
 *
 * Friendly tiers (`cheap`/`fast`/`auto`/`smart`) pick a per-provider model based
 * on the org's active BYOK key (Anthropic / OpenAI / Bedrock / Gemini / OpenRouter) —
 * orgs without BYOK get the OpenRouter mapping routed through our hosted credits.
 * Explicit picker IDs use compatible organization keys or the corresponding
 * OpenRouter route. Arbitrary provider slugs keep the existing pass-through.
 *
 * A self-hosted install whose own provider is Bedrock (SELFHOST_AI_PROVIDER)
 * serves every org with that key instead, as its chats do: see
 * resolveSelfhostBedrockModel for the model mapping.
 */
export async function resolveRouting(
  scope: VirtualAiRunScope,
  rawModel: string,
): Promise<ResolvedRouting> {
  const trimmed = normalizeLegacyModel(rawModel);
  const pickerId = bindingPickerId(rawModel, trimmed);
  if (isBedrockOpenAiModel(pickerId)) {
    throw new Error("Bedrock GPT models require the chat runtime's OpenAI Responses route.");
  }
  const installProvider = selfhostBedrockProvider(scope.env);
  if (installProvider) {
    if (needsClaudeApproval(pickerId)) throw new Error("This Claude model requires provider approval.");
    return {
      provider: "bedrock",
      gatewayProvider: "compat",
      model: resolveSelfhostBedrockModel(pickerId === "sonnet-5.6" ? "claude-sonnet-5-6" : trimmed),
      byokKey: installProvider.apiKey,
      awsRegion: installProvider.awsRegion,
      installProvider: true,
    };
  }
  if (pickerId === CAMEL_CODE_LLM_MODEL) {
    const org = scope.env.ORG.get(scope.env.ORG.idFromName(scope.props.orgId));
    const picker = materializeRpcResult(await awaitRpc(org.getModelPickerConfig()));
    if (picker.policy?.allow_camel_code === false) throw new Error("Your organization has disabled camelCode.");
  }
  const byok = await readOrgByok(scope.env, scope.props);
  if (needsClaudeApproval(pickerId) && !byok?.verifiedClaudeModels?.includes(pickerId)) {
    throw new Error("This Claude model requires provider approval.");
  }
  if (pickerId && pickerId !== CAMEL_CODE_LLM_MODEL && pickerId !== "custom") {
    const mapping = new PiModelMapping();
    const reference = mapping.resolvePiModelReference(pickerId);
    if (byok && byok.provider !== "openrouter" && (byok.provider === reference.provider ||
      (byok.provider === "gemini" && GEMINI_MODELS.has(pickerId)) ||
      (byok.provider === "bedrock" && reference.provider === "anthropic"))) {
      const model = byok.provider === "bedrock"
        ? mapping.bedrockClaudeModel(reference.modelId)
        : formatModelForProvider(byok.provider, reference.modelId);
      return {
        provider: byok.provider, gatewayProvider: "compat", model,
        byokKey: byok.apiKey, awsRegion: byok.awsRegion,
      };
    }
    if (reference.hostedGatewayProvider === "openrouter" && reference.hostedModelId) {
      return {
        provider: "openrouter", gatewayProvider: "openrouter", model: reference.hostedModelId,
        byokKey: byok?.provider === "openrouter" ? byok.apiKey : undefined,
      };
    }
  }

  if (TIERS.has(trimmed as TierName)) {
    const tier = trimmed as TierName;
    const provider = byok?.provider ?? "openrouter";
    const preferNewerOpus = tier === "smart" && (provider === "anthropic" || provider === "bedrock")
      && byok?.verifiedClaudeModels?.includes("opus-5.6");
    const baseModel = preferNewerOpus
      ? provider === "bedrock" ? "anthropic.claude-opus-5-6" : "claude-opus-5-6"
      : TIER_MODELS[provider][tier];
    return {
      provider,
      gatewayProvider: provider === "openrouter" ? "openrouter" : "compat",
      model: formatModelForProvider(provider, baseModel),
      byokKey: byok?.apiKey,
      awsRegion: byok?.awsRegion,
    };
  }

  const deepseekRoute = DEEPSEEK_V4_VIRTUAL_AI_ROUTES[trimmed];
  if (deepseekRoute) {
    const usesOpenRouterByok =
      deepseekRoute.allowOpenRouterByok && byok?.provider === "openrouter";
    return {
      provider: "openrouter",
      gatewayProvider: usesOpenRouterByok
        ? "openrouter"
        : deepseekRoute.hostedGatewayProvider,
      usageProvider: usesOpenRouterByok
        ? "openrouter"
        : deepseekRoute.hostedGatewayProvider,
      model: usesOpenRouterByok
        ? appendNitro(deepseekRoute.nativeOpenRouterModel)
        : deepseekRoute.hostedGatewayProvider === "openrouter"
          ? appendNitro(deepseekRoute.hostedModel)
          : deepseekRoute.hostedModel,
      byokKey: usesOpenRouterByok ? byok.apiKey : undefined,
    };
  }

  // Pass-through: always route to OpenRouter. Use org's OpenRouter BYOK only if
  // that's the configured provider; otherwise the hosted gateway token (CF AI
  // Gateway has the OpenRouter key stored at the gateway level).
  return {
    provider: "openrouter",
    gatewayProvider: "openrouter",
    model: appendNitro(trimmed || TIER_MODELS.openrouter.auto),
    byokKey: byok?.provider === "openrouter" ? byok.apiKey : undefined,
  };
}

async function readOrgByok(
  env: AIVirtualBindingEnv,
  props: AIVirtualBindingProps,
): Promise<{ provider: ProviderKind; apiKey: string; awsRegion?: string; verifiedClaudeModels?: readonly VerifiedClaudeModel[] } | null> {
  const orgStub = env.ORG.get(env.ORG.idFromName(props.orgId));
  const record = materializeRpcResult(await awaitRpc(orgStub.getLlmProviderConfig(await mintDoRpcCapability(env, "OrgDO.getLlmProviderConfig"))));
  if (!record) return null;

  // Org has BYOK configured but the worker can't decrypt it (missing secret,
  // rotated key, corrupted record). Surface this loudly — silently falling
  // back to hosted credits would change both billing and the upstream data
  // path without the user noticing.
  let creds: Record<string, string>;
  try {
    creds = await decryptCredentials<Record<string, string>>(record.credentials_encrypted, env, {
      store: "llm_provider_config",
    });
  } catch (error) {
    if (error instanceof IntegrationKeyUnavailableError) {
      throw new Error(
        `BYOK credentials are configured but integration key "${error.kid}" is unavailable in this worker; cannot decrypt your provider key.`,
      );
    }
    console.error("[AIVirtualBinding] failed to decrypt BYOK creds", error);
    throw new Error(
      "Failed to decrypt your stored AI provider credentials. Re-save your key in Settings -> AI Provider to continue using BYOK.",
    );
  }
  const config = parseStoredLlmProviderConfig(record.config);

  const missingKey = (): Error =>
    new Error(
      `Your stored ${record.provider} credentials are missing an API key. Re-save your key in Settings -> AI Provider to continue using BYOK.`,
    );

  switch (record.provider) {
    case "openai":
    case "anthropic":
    case "gemini":
    case "openrouter":
      if (typeof creds.api_key !== "string" || !creds.api_key.trim()) throw missingKey();
      return { provider: record.provider, apiKey: creds.api_key, verifiedClaudeModels: getVerifiedClaudeModels(record) };
    case "bedrock":
      if (!creds.bearer_token) throw missingKey();
      return {
        provider: "bedrock",
        apiKey: creds.bearer_token,
        awsRegion: config.aws_region ?? DEFAULT_BEDROCK_REGION,
        verifiedClaudeModels: getVerifiedClaudeModels(record),
      };
    default:
      // Unknown provider in the record — fall through to hosted rather than
      // failing loudly, because unsupported-but-recorded providers shouldn't
      // brick the worker for the user. Logged for visibility.
      console.warn(
        `[AIVirtualBinding] unknown BYOK provider in record: ${record.provider}`,
      );
      return null;
  }
}

export async function executeVirtualAiRun(
  scope: VirtualAiRunScope,
  model: string,
  input: unknown,
  _options?: unknown,
): Promise<unknown> {
  const { model: inputModel, input: sanitizedInput } = extractModelFromInput(input);
  const pickedModel = pickModel(model, inputModel);
  const requestedModel = normalizeLegacyModel(pickedModel);

  // Internal legacy escape hatch used by generate-image.ts → env.CAMELAI.generateImage.
  // Not a public model name — kept private until image generation moves to a
  // concrete provider model. Always routes through the gateway's compat path
  // on our hosted credits (no BYOK, charges credits). `dynamic/auto_image`
  // (old public string) is normalized to `auto_image` by normalizeLegacyModel.
  if (requestedModel === "auto_image") {
    if (!resolveGatewaySettings(scope.env) && selfhostBedrockProvider(scope.env)) {
      throw new Error(
        "Image generation isn't available on this install yet. Its AI provider is AWS Bedrock, which serves text generation through env.AI.",
      );
    }
    const settings = requireGatewaySettings(scope.env);
    return runLegacyAutoImage(scope, settings, sanitizedInput);
  }

  // Preserve explicit picker IDs until the provider is known. Legacy alias
  // expansion alone would turn "opus-5.5" into an OpenRouter slug on Bedrock.
  const routing = await resolveRouting(scope, pickedModel);
  const providerInput = routing.installProvider
    ? toSelfhostBedrockInput(requestedModel, sanitizedInput)
    : sanitizedInput;
  const usesByok = routing.byokKey !== undefined;
  const access: { creditChargeable: boolean; vllmPriority?: string } = usesByok
    ? { creditChargeable: false }
    : await checkHostedModelAccess(
        scope.env,
        scope.props,
        isCreditFreeHostedModel(requestedModel),
      );
  const billingSource: "byok" | "hosted" = usesByok ? "byok" : "hosted";
  const usageProvider = routing.usageProvider ?? routing.provider;
  // Pricing overrides match the same provider and model as chat and app agents.
  // The google-ai-studio prefix only selects the destination at the gateway.
  const usageModel = routing.provider === "gemini"
    ? routing.model.replace(/^google-ai-studio\//, "")
    : routing.model;
  const requestId = crypto.randomUUID();
  if (scope.props.userId) {
    const orgStub = scope.env.ORG.get(scope.env.ORG.idFromName(scope.props.orgId));
    await assertUserLlmUsageAccess(orgStub, {
      env: scope.env,
      orgId: scope.props.orgId,
      workspaceId: scope.props.workspaceId,
      threadId: "virtual-ai",
      userId: scope.props.userId,
      provider: usageProvider,
      model: usageModel,
    });
  } else if (requestId.charCodeAt(0) % 16 === 0) {
    recordObservabilityEvent(scope.env, {
      event: "virtual_ai_usage_unattributed",
      severity: "warn",
      component: "ai_virtual_binding",
      operation: "execute_virtual_ai_run",
      status: "allowed_unattributed",
      orgId: scope.props.orgId,
      workspaceId: scope.props.workspaceId,
      provider: usageProvider,
      model: usageModel,
      sampleIndex: scope.props.workspaceId,
    });
  }

  const settings = routing.provider === "bedrock"
    ? undefined
    : requireGatewaySettings(scope.env);

  const startedAt = Date.now();
  const fallbackModel = routing.model;
  const record = (usage: ExtractedUsage) =>
    recordVirtualAiUsage(
      scope.env,
      scope.props,
      usage,
      usageProvider,
      usageModel,
      Date.now() - startedAt,
      access.creditChargeable,
      billingSource,
      requestId,
    ).catch((error) => {
      console.error("[AIVirtualBinding] failed to record usage", error);
    });
  let result: unknown;
  try {
    result = routing.provider === "bedrock"
      ? await (scope.runBedrock ?? runBedrockViaPi)({
          call: chatCompletionToPiCall(providerInput),
          modelId: routing.model,
          // Both org BYOK and the install provider require a valid key in resolveRouting.
          bearerToken: routing.byokKey!,
          region: routing.awsRegion,
        })
      : await runViaGatewayHTTP(
          settings!,
          scope.props,
          providerInput,
          routing.model,
          routing.gatewayProvider,
          routing.byokKey,
          routing.model.startsWith("dynamic/deepseek-v4-") && !usesByok
            ? access.vllmPriority
            : undefined,
        );
  } catch (error) {
    if (error instanceof BedrockPiCompletionError) {
      const usage = extractPiAssistantUsage(error.completion, fallbackModel);
      if (usage) await record(usage);
    }
    throw error;
  }
  if (result instanceof ReadableStream) {
    const [clientStream, usageStream] = result.tee();
    scope.waitUntil(
      extractStreamingUsage(usageStream, fallbackModel)
        .then((usage) => usage ? record(usage) : undefined)
        .catch((error) => {
          console.error("[AIVirtualBinding] failed to extract streaming usage", error);
        }),
    );
    return clientStream;
  }
  if (routing.installProvider && result && typeof result === "object") {
    const completion = result as { choices?: { message?: { content?: unknown } }[] };
    const content = completion.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.length > 0) {
      result = { ...result, response: content };
    }
  }
  const usage = extractJsonUsage(result, fallbackModel);
  if (usage) {
    scope.waitUntil(record(usage));
  }
  return result;
}

async function runLegacyAutoImage(
  scope: VirtualAiRunScope,
  settings: GatewaySettings,
  input: unknown,
): Promise<unknown> {
  const access = await checkHostedModelAccess(scope.env, scope.props);
  const startedAt = Date.now();
  const requestId = crypto.randomUUID();
  const result = await runViaGatewayHTTP(
    settings,
    scope.props,
    input,
    "dynamic/auto_image",
    "compat",
    undefined,
  );
  const fallbackModel = "dynamic/auto_image";
  const record = (usage: ExtractedUsage) =>
    recordVirtualAiUsage(
      scope.env,
      scope.props,
      usage,
      "openrouter",
      fallbackModel,
      Date.now() - startedAt,
      access.creditChargeable,
      "hosted",
      requestId,
      "image",
      "auxiliary",
    ).catch((error) => {
      console.error("[AIVirtualBinding] failed to record usage", error);
    });
  if (result instanceof ReadableStream) {
    const [clientStream, usageStream] = result.tee();
    scope.waitUntil(
      extractStreamingUsage(usageStream, fallbackModel)
        .then((usage) => usage ? record(usage) : undefined)
        .catch((error) => {
          console.error("[AIVirtualBinding] failed to extract streaming usage", error);
        }),
    );
    return clientStream;
  }
  const usage = extractJsonUsage(result, fallbackModel);
  if (usage) {
    scope.waitUntil(record(usage));
  }
  return result;
}

export class HostedModelAccessDenied extends Error {
  constructor(message: string, readonly code: "billing_access_required" | "credits_exhausted" = "billing_access_required") {
    super(message);
  }
}

export async function checkHostedModelAccess(
  env: AIVirtualBindingEnv,
  props: AIVirtualBindingProps,
  creditFree = false,
): Promise<{ creditChargeable: boolean; vllmPriority: string; remainingCreditUsd: number | null }> {
  const orgStub = env.ORG.get(env.ORG.idFromName(props.orgId));
  const org = materializeRpcResult(await awaitRpc(orgStub.getInfo()));
  if (!org) {
    throw new Error("Organization not found");
  }
  const status = org.billing_status ?? "inactive";
  const plan = org.billing_plan ?? "payg";
  const vllmPriority = getHostedVllmPriority(org);
  if (status === "enterprise") {
    return { creditChargeable: false, vllmPriority, remainingCreditUsd: null };
  }
  const isPayAsYouGo = plan === "payg";
  if (status === "past_due") {
    throw new HostedModelAccessDenied(
      "Your subscription is past due. Update payment details, switch to Pay as you go in Settings -> Billing, or add your own API key in Settings -> AI Provider to continue.",
    );
  }
  if (status === "canceled") {
    throw new HostedModelAccessDenied(
      "Your subscription was canceled. Start a new subscription, switch to Pay as you go in Settings -> Billing, or add your own API key in Settings -> AI Provider to continue.",
    );
  }
  if (!isPayAsYouGo && status !== "trialing" && status !== "active") {
    throw new HostedModelAccessDenied(
      "Hosted models require billing access. Choose Pay as you go, start a subscription, or add your own API key in Settings -> AI Provider.",
    );
  }
  if (creditFree) return { creditChargeable: false, vllmPriority, remainingCreditUsd: null };
  const spentCents = Math.round(
    Number(await awaitRpc(orgStub.getCreditChargeableSpendUsd())) * 100,
  );
  const totalCreditsCents =
    (org.billing_credit_purchase_total_cents ?? 0) +
    (org.billing_credit_grant_total_cents ?? 0);
  if (totalCreditsCents - spentCents <= 0) {
    throw new HostedModelAccessDenied(
      `Hosted model credits are used up. You have used ${(spentCents / 100).toFixed(2)} of ${(totalCreditsCents / 100).toFixed(2)} credits.`,
      "credits_exhausted",
    );
  }
  return { creditChargeable: true, vllmPriority, remainingCreditUsd: (totalCreditsCents - spentCents) / 100 };
}

async function recordVirtualAiUsage(
  env: AIVirtualBindingEnv,
  props: AIVirtualBindingProps,
  usage: ExtractedUsage,
  provider: string,
  requestedModel: string,
  durationMs: number,
  creditChargeable: boolean,
  billingSource: "byok" | "hosted",
  sourceId: string,
  usageKind: "llm" | "image" = "llm",
  usageSurface: "virtual_ai" | "auxiliary" = "virtual_ai",
): Promise<void> {
  const orgStub = env.ORG.get(env.ORG.idFromName(props.orgId));
  await orgStub.recordUsage({
    workspace_id: props.workspaceId,
    user_id: props.userId ?? "",
    thread_id: "virtual-ai",
    model: requestedModel,
    provider,
    billing_source: billingSource,
    credit_chargeable: creditChargeable,
    usage_kind: usageKind,
    usage_surface: usageSurface,
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_creation_input_tokens: usage.cacheCreationInputTokens,
    cache_read_input_tokens: usage.cacheReadInputTokens,
    reported_cost_usd: usage.reportedCostUsd,
    upstream_inference_cost_usd: usage.upstreamInferenceCostUsd,
    duration_ms: durationMs,
    created_at_ms: Date.now(),
    source: "virtual_ai",
    source_id: sourceId,
  });
}

/**
 * Virtual AI binding for user-uploaded workers.
 *
 * User workers can declare a native `ai` binding, and deploy-time rewriting
 * maps it to this entrypoint for tenant-safe routing through the platform worker.
 */
export class AIVirtualBinding extends WorkerEntrypoint<
  AIVirtualBindingEnv,
  AIVirtualBindingProps
> {
  async run(
    model: string,
    input: unknown,
    options?: unknown,
  ): Promise<unknown> {
    return executeVirtualAiRun(
      {
        env: this.env,
        props: this.ctx.props,
        waitUntil: (promise) => this.ctx.waitUntil(promise),
      },
      model,
      input,
      options,
    );
  }
}

function pickModel(...candidates: (string | undefined)[]): string {
  for (const c of candidates) {
    const trimmed = c?.trim();
    if (trimmed) return trimmed;
  }
  return "auto";
}

export function extractModelFromInput(input: unknown): {
  model: string | undefined;
  input: unknown;
} {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { model: undefined, input };
  }
  const obj = input as Record<string, unknown>;
  if (!("model" in obj)) {
    return { model: undefined, input };
  }

  const { model, ...rest } = obj;
  return { model: typeof model === "string" ? model : undefined, input: rest };
}

export interface GatewaySettings {
  accountID: string;
  gatewayID: string;
  authToken: string;
  origin?: string;
}

function requireGatewaySettings(env: AIVirtualBindingEnv): GatewaySettings {
  const settings = resolveGatewaySettings(env);
  if (!settings) {
    throw new Error("AI Gateway is not configured for virtual AI.");
  }
  return settings;
}

function resolveGatewayAuthToken(
  env: Pick<AIVirtualBindingEnv, "AI_GATEWAY_AUTH_TOKEN" | "CF_GATEWAY_TOKEN">,
): string | undefined {
  const explicitToken = env.AI_GATEWAY_AUTH_TOKEN?.trim();
  if (explicitToken) return explicitToken;

  const cfToken = env.CF_GATEWAY_TOKEN?.trim();
  if (cfToken) return cfToken;

  return undefined;
}

export function resolveGatewaySettings(
  env: Pick<
    AIVirtualBindingEnv,
    | "CF_ACCOUNT_ID"
    | "CF_GATEWAY_NAME"
    | "CF_GATEWAY_BASE_URL"
    | "AI_GATEWAY_AUTH_TOKEN"
    | "CF_GATEWAY_TOKEN"
    | "TEST_LLM_REPLAY_URL"
  >,
): GatewaySettings | undefined {
  // E2E replay routes to a local stub that ignores account/gateway/auth, so the
  // credential-free CI path can stand in dummy values rather than failing the
  // gateway-config check before the origin override (resolveCloudflareGatewayOrigin) applies.
  const replay = env.TEST_LLM_REPLAY_URL?.trim() ? "replay" : undefined;
  const accountID = env.CF_ACCOUNT_ID?.trim() || replay;
  const gatewayID = env.CF_GATEWAY_NAME?.trim() || replay;
  const authToken = resolveGatewayAuthToken(env) || replay;
  if (!accountID || !gatewayID || !authToken) return undefined;

  return {
    accountID,
    gatewayID,
    authToken,
    origin: resolveCloudflareGatewayOrigin(env),
  };
}

function buildGatewayMetadata(props: AIVirtualBindingProps): string {
  const userId = props.userId?.trim();
  const uid = userId
    ? `${props.orgId}:${props.workspaceId}:${userId}`
    : `${props.orgId}:${props.workspaceId}`;
  const chiridion: Record<string, string> = {
    orgId: props.orgId,
    workspaceId: props.workspaceId,
  };
  if (userId) {
    chiridion.userId = userId;
  }
  return JSON.stringify({
    uid,
    chiridion,
  });
}

function buildGatewayURL(
  settings: GatewaySettings,
  provider: GatewayProvider = "compat",
): string {
  const origin = settings.origin || DEFAULT_CLOUDFLARE_AI_GATEWAY_ORIGIN;
  return `${origin}/v1/${encodeURIComponent(settings.accountID)}/${encodeURIComponent(settings.gatewayID)}/${provider}/chat/completions`;
}

/**
 * Format a tier-resolved model id for the destination route.
 *
 * - OpenAI/Anthropic/Gemini compat routing requires `provider/model` (CF AI Gateway's
 *   unified API dispatches on the prefix).
 * - OpenRouter ids stay bare and get `:nitro` appended.
 * - Bedrock ids go in the URL path, not the body, so they're returned as-is.
 */
function formatModelForProvider(
  provider: ProviderKind,
  baseModel: string,
): string {
  switch (provider) {
    case "openai":
      return `openai/${baseModel}`;
    case "anthropic":
      return `anthropic/${baseModel}`;
    case "gemini":
      return `google-ai-studio/${baseModel}`;
    case "bedrock":
      return baseModel;
    case "openrouter":
      return appendNitro(baseModel);
  }
}

export function appendNitro(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return trimmed;
  const lower = trimmed.toLowerCase();
  if (lower === "openai/gpt-5.6-luna" || lower === "openai/gpt-6-luna") return trimmed;
  const lastSegment = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  if (lastSegment.includes(":")) return trimmed;
  return `${trimmed}:nitro`;
}

export async function runViaGatewayHTTP(
  settings: GatewaySettings,
  props: AIVirtualBindingProps,
  input: unknown,
  model: string,
  provider: GatewayProvider = "compat",
  byokKey?: string,
  vllmPriority?: string,
): Promise<unknown> {
  const headers = new Headers();
  headers.set("Authorization", `Bearer ${byokKey ?? settings.authToken}`);
  if (byokKey) {
    headers.set("cf-aig-authorization", `Bearer ${settings.authToken}`);
  }
  headers.set("Content-Type", "application/json");
  headers.set("cf-aig-metadata", buildGatewayMetadata(props));
  if (vllmPriority) {
    headers.set("X-Chiridion-VLLM-Priority", vllmPriority);
  }
  const payload = toGatewayPayload(input, model);

  const resp = await fetch(
    buildGatewayURL(settings, provider),
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    },
  );

  const streamRequested = payload.stream === true;
  if (resp.ok && shouldPassthroughStream(resp, streamRequested)) {
    if (!resp.body) {
      throw new Error("AI Gateway returned an empty streaming response");
    }
    return resp.body;
  }

  const responseText = await resp.text();
  const responsePayload = responseText
    ? safeJsonParse(responseText)
    : undefined;
  if (!resp.ok) {
    const message =
      extractGatewayErrorMessage(responsePayload) ??
      (responseText.trim() || undefined) ??
      `AI Gateway request failed (${resp.status})`;
    throw new Error(message);
  }

  if (responsePayload !== undefined) {
    return responsePayload;
  }

  if (responseText.trim()) {
    throw new Error("AI Gateway returned a non-JSON non-streaming response");
  }
  return {};
}

interface ExtractedUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  reportedCostUsd: number | null;
  upstreamInferenceCostUsd: number | null;
}

function extractPiAssistantUsage(
  message: BedrockPiCompletionError["completion"],
  fallbackModel: string,
): ExtractedUsage | null {
  const inputTokens = Math.max(0, Math.floor(Number(message.usage.input ?? 0)));
  const outputTokens = Math.max(0, Math.floor(Number(message.usage.output ?? 0)));
  const cacheCreationInputTokens = Math.max(
    0,
    Math.floor(Number(message.usage.cacheWrite ?? 0)),
  );
  const cacheReadInputTokens = Math.max(
    0,
    Math.floor(Number(message.usage.cacheRead ?? 0)),
  );
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheCreationInputTokens === 0 &&
    cacheReadInputTokens === 0
  ) {
    return null;
  }
  return {
    model: message.responseModel ?? message.model ?? fallbackModel,
    inputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    reportedCostUsd: null,
    upstreamInferenceCostUsd: null,
  };
}

function extractJsonUsage(payload: unknown, fallbackModel: string): ExtractedUsage | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  return extractUsageFromObject(payload as Record<string, unknown>, fallbackModel);
}

async function extractStreamingUsage(
  stream: ReadableStream,
  fallbackModel: string,
): Promise<ExtractedUsage | null> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lastUsage: ExtractedUsage | null = null;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice("data:".length).trim();
        if (!data || data === "[DONE]") continue;
        const parsed = safeJsonParse(data);
        const usage = extractJsonUsage(parsed, fallbackModel);
        if (usage) lastUsage = usage;
      }
    }
    if (buffer.trim()) {
      const trimmed = buffer.trim();
      if (trimmed.startsWith("data:")) {
        const parsed = safeJsonParse(trimmed.slice("data:".length).trim());
        const usage = extractJsonUsage(parsed, fallbackModel);
        if (usage) lastUsage = usage;
      }
    }
  } catch (error) {
    // Preserve usage that was already observed before a provider truncated the
    // stream. Without this, the billable terminal frame is silently discarded.
    if (!lastUsage) throw error;
    console.warn("[AIVirtualBinding] usage stream ended after terminal usage", error);
  } finally {
    reader.releaseLock();
  }
  return lastUsage;
}

function extractUsageFromObject(
  payload: Record<string, unknown>,
  fallbackModel: string,
): ExtractedUsage | null {
  const usage = payload.usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const usageObj = usage as Record<string, unknown>;
  const costDetails = asRecord(usageObj.cost_details);
  const inputDetails = asRecord(usageObj.input_tokens_details);
  const promptDetails = asRecord(usageObj.prompt_tokens_details);
  const promptTokens = usageNumber(
    usageObj.input_tokens ?? usageObj.prompt_tokens,
  );
  const outputTokens = usageNumber(
    usageObj.output_tokens ?? usageObj.completion_tokens,
  );
  const cacheReadInputTokens = usageNumber(
    inputDetails?.cached_tokens ?? promptDetails?.cached_tokens,
  );
  const cacheCreationInputTokens = usageNumber(
    inputDetails?.cache_write_tokens ??
      inputDetails?.cache_creation_input_tokens ??
      promptDetails?.cache_write_tokens,
  );
  // OpenAI-compatible prompt/input token totals include cache-read and
  // cache-write detail counts. Store the mutually exclusive token classes
  // used by camelAI pricing instead of charging the cached subset twice.
  const inputTokens = Math.max(
    0,
    promptTokens - cacheReadInputTokens - cacheCreationInputTokens,
  );
  const reportedCostUsd = usageCostNumber(usageObj.cost);
  const upstreamInferenceCostUsd = usageCostNumber(
    costDetails?.upstream_inference_cost,
  );
  if (
    inputTokens <= 0 &&
    outputTokens <= 0 &&
    cacheReadInputTokens <= 0 &&
    cacheCreationInputTokens <= 0 &&
    (reportedCostUsd === null || reportedCostUsd <= 0) &&
    (upstreamInferenceCostUsd === null || upstreamInferenceCostUsd <= 0)
  ) {
    return null;
  }
  return {
    model: typeof payload.model === "string" && payload.model.trim()
      ? payload.model.trim()
      : fallbackModel,
    inputTokens,
    outputTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    reportedCostUsd,
    upstreamInferenceCostUsd,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function usageNumber(value: unknown): number {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0;
}

function usageCostNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function toGatewayPayload(
  input: unknown,
  model: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> & { model: string } =
    input && typeof input === "object" && !Array.isArray(input)
      ? { ...(input as Record<string, unknown>), model }
      : { model };
  if (payload.stream === true) {
    const streamOptions = asRecord(payload.stream_options) ?? {};
    return {
      ...payload,
      stream_options: { ...streamOptions, include_usage: true },
    };
  }
  return payload;
}

function shouldPassthroughStream(
  resp: Response,
  streamRequested: boolean,
): boolean {
  if (!streamRequested) return false;
  const contentType = (resp.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) return true;
  return !!resp.body;
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export {
  type AiRunBinding,
  type GeneratedImage,
  type GenerateImageOptions,
  type GenerateImageResult,
  buildGenerateImageMessages,
  generateImage,
  parseGenerateImageResponse,
} from "./generate-image.js";

function extractGatewayErrorMessage(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }

  const error = (payload as { error?: unknown }).error;
  if (error && typeof error === "object" && !Array.isArray(error)) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }

  const errors = (payload as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const message = (first as { message?: unknown }).message;
      if (typeof message === "string" && message.trim()) return message;
    }
  }

  return undefined;
}
