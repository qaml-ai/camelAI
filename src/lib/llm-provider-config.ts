import { currentCustomModel, retiredChatModel } from "./retired-models";
import type {
  LlmModel,
  LlmProvider,
  LlmProviderConfigPublic,
} from "../types";
import { decryptCredentials, type IntegrationKeyInput } from "./integration-crypto";

// Only unset models fall back to these; stored thread models and configured
// picker defaults keep their explicit choice.
export const DEFAULT_LLM_MODEL: LlmModel = "gpt-6-luna";
export const DEFAULT_OPENAI_MODEL: LlmModel = "gpt-6-luna";
export const DEFAULT_OPENROUTER_MODEL: LlmModel = "gpt-6-luna";
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash" satisfies LlmModel;
/** The default for keys that cannot run Luna (Anthropic, Claude-only Bedrock). */
export const DEFAULT_ANTHROPIC_MODEL: LlmModel = "sonnet";
export const CUSTOM_LLM_MODEL: LlmModel = "custom";
export const CAMEL_CODE_MODEL_DESCRIPTION = "Free coding model. New chats use GPT-6.1 Terra.";
export const THREAD_MODEL_LOCK_MESSAGE =
  "This thread is locked to its original model. Start a new thread to use a different model.";

// Retired models, read as their closest current replacement.
const STORED_LLM_MODEL_REPLACEMENTS: Readonly<Record<string, LlmModel>> = {
  "gemini-3.1-pro-preview": "gemini-3.8-flash",
  "gemini-3.5-flash": "gemini-3.8-flash",
  "gemini-3-flash-preview": "gemini-3.8-flash",
  "deepseek-v4-pro": "deepseek-v4.1-flash",
  "deepseek-v4-flash": "deepseek-v4.1-flash",
  "kimi-k2.6": "kimi-k3",
  "kimi-latest": "kimi-k3",
  "kimi-k2.7-code": "kimi-k3",
  "grok-4.3": "grok-4.7",
  "grok-latest": "grok-4.7",
  "grok-4.5": "grok-4.7",
  "glm-5.2": "glm-5.3",
  "glm-latest": "glm-5.3",
  opus: "opus-5.5",
  "opus-4.7": "opus-5.5",
  "opus-4.8": "opus-5.5",
  "opus-5": "opus-5.5",
  "fable-5": "fable-5.1",
  "gpt-6-sol": "gpt-6.1-sol",
  "gpt-5.6-sol": "gpt-6.1-sol",
  "gpt-5.6-terra": "gpt-6.1-sol",
  "gpt-5.6-luna": "gpt-6-luna",
  "gpt-5.5": "gpt-6.1-sol",
  "gpt-5.4": "gpt-6.1-sol",
  "gpt-5.4-mini": "gpt-6-luna",
  // Haiku 5.5 is a picker model on every key that could run the old Haiku.
  haiku: "haiku-5.5",
};

// Raw Claude API ids (claude-sonnet-4-20250514, claude-3-7-sonnet-20250219,
// claude-opus-4-20250514, claude-3-5-haiku-20241022, Bedrock's
// anthropic.claude-* and us.anthropic.claude-*, ...) that older threads and
// agents still carry. Each family runs as its current picker model, so these
// threads stay on Claude instead of taking the OpenAI default. OpenRouter-style
// "anthropic/claude-*" ids are left alone: Pi routes those through OpenRouter.
const LEGACY_CLAUDE_MODEL_ID = /^(?:[a-z]+\.)?(?:anthropic\.)?claude-[a-z0-9.:@-]+$/;
const LEGACY_CLAUDE_FAMILY_MODELS: ReadonlyArray<readonly [string, LlmModel]> = [
  ["opus", "opus-5.5"],
  ["fable", "fable-5.1"],
  ["haiku", "haiku-5.5"],
  ["sonnet", "sonnet"],
];

/** The current picker model a raw Claude API id runs as, or null if it is not one. */
export function replaceLegacyClaudeModelId(value: string): LlmModel | null {
  const normalized = value.trim().toLowerCase();
  const native = normalized.replace(/^(?:[a-z-]+\.)?anthropic\./, "");
  if (/^claude-opus-5[.-]6$/.test(native)) return "opus-5.6";
  if (/^claude-sonnet-5[.-]6$/.test(native)) return "sonnet-5.6";
  if (/^claude-fable-5[.-]2$/.test(native)) return "fable-5.2";
  if (!LEGACY_CLAUDE_MODEL_ID.test(normalized)) return null;
  return LEGACY_CLAUDE_FAMILY_MODELS.find(([family]) => normalized.includes(family))?.[1] ?? null;
}

// Preserve the historical Terra migration for retired Bedrock threads.
const STORED_BEDROCK_OPENAI_MODELS = new Set([
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.6-sol-bedrock",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.5-bedrock",
  "gpt-5.4-bedrock",
]);

// When adding a model here, also add it to the picker catalog at
// src/lib/model-catalog.ts and the pricing table at src/lib/usage-pricing.ts.
interface LlmModelOption {
  value: LlmModel;
  label: string;
  description: string;
}

export const ANTHROPIC_LLM_MODEL_OPTIONS: readonly LlmModelOption[] = [
  { value: "opus-5.6", label: "Opus 5.6", description: "Advanced coding and long-running projects" },
  { value: "opus-5.5", label: "Opus 5.5", description: "Flagship coding model" },
  { value: "fable-5.2", label: "Fable 5.2", description: "Demanding reasoning and long-running projects" },
  { value: "fable-5.1", label: "Fable 5.1", description: "Complex reasoning and planning" },
  { value: "sonnet-5.6", label: "Sonnet 5.6", description: "Balanced coding and tool use" },
  { value: "sonnet", label: "Sonnet 5.5", description: "Balanced Claude model" },
  { value: "haiku-5.5", label: "Haiku 5.5", description: "Fast, low-cost Claude model" },
];

export const OPENAI_COMPATIBLE_LLM_MODEL_OPTIONS: readonly LlmModelOption[] = [
  { value: "gpt-6.3-astra", label: "GPT-6.3 Astra", description: "Complex coding and research" },
  { value: "gpt-6.2-sol", label: "GPT-6.2 Sol", description: "Everyday coding and writing" },
  { value: "gpt-6.1-sol", label: "GPT-6.1 Sol", description: "High-capability OpenAI model" },
  { value: "gpt-6.1-terra", label: "GPT-6.1 Terra", description: "Visual reasoning and coding" },
  { value: "gpt-6-luna", label: "GPT-6 Luna", description: "Default fast OpenAI reasoning model" },
  { value: "gpt-6.3-astra-bedrock", label: "GPT-6.3 Astra Bedrock", description: "GPT-6.3 Astra through Amazon Bedrock" },
  { value: "gpt-6.2-sol-bedrock", label: "GPT-6.2 Sol Bedrock", description: "GPT-6.2 Sol through Amazon Bedrock" },
  { value: "gpt-6.1-terra-bedrock", label: "GPT-6.1 Terra Bedrock", description: "GPT-6.1 Terra through Amazon Bedrock" },
  { value: "gpt-6-luna-bedrock", label: "GPT-6 Luna Bedrock", description: "GPT-6 Luna through Amazon Bedrock" },
  { value: "gpt-5.6-terra-bedrock", label: "GPT-5.6 Terra Bedrock", description: "GPT-5.6 Terra through Amazon Bedrock" },
  { value: "gemini-4-neon", label: "Gemini 4 Neon", description: "Complex coding and analysis" },
  { value: "gemini-4-carbon", label: "Gemini 4 Carbon", description: "Research and long-running tasks" },
  { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", description: "Fast coding and tool use" },
  { value: "gemini-helium", label: "Gemini Helium", description: "Fast general-purpose Gemini model" },
  { value: "gemini-3.8-flash", label: "Gemini 3.8 Flash", description: "Fast Google coding model" },
  { value: "deepseek-v4-auto", label: "camelCode", description: CAMEL_CODE_MODEL_DESCRIPTION },
  { value: "deepseek-v4.1-flash-1214", label: "DeepSeek V4.1 Flash 1214", description: "December update for coding and parallel tool use" },
  { value: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", description: "Fast, low-cost DeepSeek model" },
  { value: "kimi-k3.1-pro", label: "Kimi K3.1 Pro", description: "Complex coding and reasoning" },
  { value: "kimi-k3.2-flash", label: "Kimi K3.2 Flash", description: "Fast coding and reasoning" },
  { value: "kimi-k3", label: "Kimi K3", description: "General-purpose Kimi model" },
  { value: "grok-4.7", label: "Grok 4.7", description: "OpenRouter/camelAI hosted model" },
  { value: "glm-5.4", label: "GLM 5.4", description: "Coding and tool use" },
  { value: "glm-5.3", label: "GLM 5.3", description: "OpenRouter/camelAI hosted model" },
  { value: "glm-5.3-flash", label: "GLM 5.3 Flash", description: "OpenRouter/camelAI hosted fast and cheap model" },
];

export const CUSTOM_LLM_MODEL_OPTIONS: ReadonlyArray<{
  value: LlmModel;
  label: string;
  description: string;
}> = [
  {
    value: CUSTOM_LLM_MODEL,
    label: "Custom model",
    description: "Model configured on your custom provider",
  },
];

export const LLM_MODEL_OPTIONS: ReadonlyArray<{
  value: LlmModel;
  label: string;
  description: string;
}> = [
  ...ANTHROPIC_LLM_MODEL_OPTIONS,
  ...OPENAI_COMPATIBLE_LLM_MODEL_OPTIONS,
  ...CUSTOM_LLM_MODEL_OPTIONS,
];

// OpenAI-compatible picker entries served through OpenRouter on hosted
// credits. None run on an OpenAI key or subscription. Gemini also has BYOK.
export const GEMINI_MODELS = new Set<LlmModel>([
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gemini-helium",
  DEFAULT_GEMINI_MODEL,
]);

const OPENROUTER_ROUTED_MODELS = new Set<LlmModel>([
  "kimi-k3.1-pro",
  "kimi-k3.2-flash",
  "kimi-k3",
  "grok-4.7",
  "glm-5.4",
  "glm-5.3",
  "glm-5.3-flash",
  ...GEMINI_MODELS,
  "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash",
]);

const CAMELAI_HOSTED_ONLY_MODELS = new Set<LlmModel>([
  "deepseek-v4-auto",
]);

// These hosted models remain metered for operational visibility, but their
// usage does not consume an organization's camelAI credits.
export const CAMEL_CODE_LLM_MODEL = "deepseek-v4-auto" satisfies LlmModel;

const CREDIT_FREE_HOSTED_MODELS = new Set<LlmModel>([
  CAMEL_CODE_LLM_MODEL,
]);

const PINNED_VISIBLE_LLM_MODELS = new Set<LlmModel>([
  CAMEL_CODE_LLM_MODEL,
]);

export function isCreditFreeHostedModel(model: string | null | undefined): boolean {
  return Boolean(model && CREDIT_FREE_HOSTED_MODELS.has(model as LlmModel));
}

function sortVisibleLlmModelOptions<
  T extends { value: LlmModel },
>(options: readonly T[]): T[] {
  return [...options].sort(
    (a, b) =>
      Number(PINNED_VISIBLE_LLM_MODELS.has(b.value)) -
      Number(PINNED_VISIBLE_LLM_MODELS.has(a.value)),
  );
}

// Our GPT integration uses Mantle, not bedrock-runtime cross-region profiles.
// New routes stay in the configured region. Preserve Terra 5.6's legacy US pool.
export const BEDROCK_OPENAI_MODEL_REGIONS: Readonly<Record<string, readonly string[]>> = {
  "gpt-6.3-astra-bedrock": ["us-east-1"],
  "gpt-6.2-sol-bedrock": ["us-east-1"],
  "gpt-6.1-terra-bedrock": ["us-east-1"],
  "gpt-6-luna-bedrock": ["us-east-1"],
  "gpt-5.6-terra-bedrock": ["us-east-1", "us-east-2", "us-west-2"],
};

export function isBedrockOpenAiModel(model: unknown): model is Extract<LlmModel, `${string}-bedrock`> {
  return typeof model === "string" && Object.hasOwn(BEDROCK_OPENAI_MODEL_REGIONS, model);
}

export function getBedrockOpenAiModelRegions(
  model: LlmModel,
  preferredRegion?: string | null,
): readonly string[] {
  const supportedRegions = BEDROCK_OPENAI_MODEL_REGIONS[model] ?? [];
  const normalizedPreferred = preferredRegion?.trim();
  // GovCloud has a separate partition. Never fall through to commercial US.
  if (normalizedPreferred?.startsWith("us-gov-")) {
    return model === "gpt-5.6-terra-bedrock" && /^us-gov-(?:east|west)-1$/.test(normalizedPreferred)
      ? [normalizedPreferred] : [];
  }
  if (model !== "gpt-5.6-terra-bedrock" && normalizedPreferred && !supportedRegions.includes(normalizedPreferred)) return [];
  if (!normalizedPreferred || !supportedRegions.includes(normalizedPreferred)) {
    return supportedRegions;
  }
  return [
    normalizedPreferred,
    ...supportedRegions.filter((region) => region !== normalizedPreferred),
  ];
}

export function isBedrockOpenAiModelAllowedInRegion(
  model: LlmModel,
  awsRegion: string | null | undefined,
): boolean {
  return getBedrockOpenAiModelRegions(model, awsRegion).length > 0;
}

export interface LlmProviderStoredConfig {
  aws_region?: string;
  /** Set only after operator verification for this provider key. Never inferred from region or plan. */
  verified_claude_models?: VerifiedClaudeModel[];
  custom_name?: string;
  custom_base_url?: string;
  custom_auth_type?: "bearer" | "x-api-key";
  custom_api?: "openai-completions" | "openai-responses" | "anthropic-messages";
  custom_model_id?: string;
}

export type CustomLlmProviderApi = NonNullable<
  LlmProviderStoredConfig["custom_api"]
>;

export type VerifiedClaudeModel = "opus-5.6" | "fable-5.2";

export function needsClaudeApproval(model: unknown): model is VerifiedClaudeModel {
  return model === "opus-5.6" || model === "fable-5.2";
}

export function getVerifiedClaudeModels(
  record: Pick<LlmProviderConfigRecord, "provider" | "config"> | null | undefined,
): readonly VerifiedClaudeModel[] {
  if (!record || !["anthropic", "bedrock", "openrouter"].includes(record.provider)) return [];
  return parseStoredLlmProviderConfig(record.config).verified_claude_models ?? [];
}

export interface LlmProviderModelOptions {
  customApi?: CustomLlmProviderApi | null;
  customModelId?: string | null;
  awsRegion?: string | null;
  allowOpenAiSubscription?: boolean;
  allowCamelCode?: boolean;
  verifiedClaudeModels?: readonly VerifiedClaudeModel[];
}

export function getDefaultLlmModel(
  orgProvider?: string | null,
  options?: LlmProviderModelOptions,
): LlmModel {
  if (orgProvider === "openai") return DEFAULT_OPENAI_MODEL;
  if (orgProvider === "openrouter") return DEFAULT_OPENROUTER_MODEL;
  if (orgProvider === "gemini") return DEFAULT_GEMINI_MODEL;
  if (orgProvider === "bedrock") {
    // Do not change another customer's default when applying an org policy.
    return isBedrockOpenAiModelAllowedInRegion("gpt-5.6-terra-bedrock", options?.awsRegion)
      ? "gpt-5.6-terra-bedrock"
      : DEFAULT_ANTHROPIC_MODEL;
  }
  if (orgProvider === "custom" && hasCustomModelId(options?.customModelId)) {
    return CUSTOM_LLM_MODEL;
  }
  if (orgProvider === "custom" && isOpenAiCompatibleCustomApi(options?.customApi)) {
    return DEFAULT_OPENAI_MODEL;
  }
  if (
    orgProvider === "anthropic" ||
    orgProvider === "custom" && options?.customApi === "anthropic-messages"
  ) {
    return DEFAULT_ANTHROPIC_MODEL;
  }
  return DEFAULT_LLM_MODEL;
}

export function getLlmModelOptions(
  orgProvider?: string | null,
  options?: LlmProviderModelOptions,
): ReadonlyArray<{
  value: LlmModel;
  label: string;
  description: string;
}> {
  if (orgProvider === "custom" && hasCustomModelId(options?.customModelId)) {
    return CUSTOM_LLM_MODEL_OPTIONS;
  }
  return LLM_MODEL_OPTIONS.filter(
    (option) => isLlmModelAllowedForOrgProvider(option.value, orgProvider, options),
  );
}

export function isAnthropicLlmModel(model: unknown): model is LlmModel {
  return ANTHROPIC_LLM_MODEL_OPTIONS.some((option) => option.value === model);
}

export function isOpenAiCompatibleLlmModel(model: unknown): model is LlmModel {
  return OPENAI_COMPATIBLE_LLM_MODEL_OPTIONS.some((option) => option.value === model);
}

export function isLlmModelCoveredByOpenAiSubscription(
  model: LlmModel,
): boolean {
  return (
    isOpenAiCompatibleLlmModel(model) &&
    !OPENROUTER_ROUTED_MODELS.has(model) &&
    !isBedrockOpenAiModel(model) &&
    !CAMELAI_HOSTED_ONLY_MODELS.has(model)
  );
}

export function getVisibleLlmModelOptions(
  includeModel?: LlmModel | null,
  options?: LlmProviderModelOptions & { orgProvider?: string | null },
): ReadonlyArray<{
  value: LlmModel;
  label: string;
  description: string;
}> {
  const baseOptions = getLlmModelOptions(options?.orgProvider, options);
  const visibleOptions = sortVisibleLlmModelOptions(baseOptions);

  if (
    !includeModel ||
    visibleOptions.some((option) => option.value === includeModel)
  ) {
    return visibleOptions;
  }

  // Retained thread models may bypass the provider catalog so an existing
  // hosted thread can remain usable after an admin changes picker settings.
  // Runtime exclusions are different: self-host must never re-add camelCode
  // merely because a legacy thread still has it stored.
  if (
    !isLlmModelAllowedForOrgProvider(includeModel, options?.orgProvider, options)
  ) {
    return visibleOptions;
  }

  const fallbackOption = [
    ...OPENAI_COMPATIBLE_LLM_MODEL_OPTIONS,
    ...ANTHROPIC_LLM_MODEL_OPTIONS,
  ].find((option) => option.value === includeModel);

  return fallbackOption
    ? sortVisibleLlmModelOptions([fallbackOption, ...visibleOptions])
    : visibleOptions;
}

export function isLlmModelAllowedForNewThread(
  value: unknown,
  orgProvider: string | null | undefined,
  options?: LlmProviderModelOptions,
): value is LlmModel {
  return (
    isLlmModel(value) &&
    isLlmModelAllowedForOrgProvider(value, orgProvider, options)
  );
}

export function isLlmModel(value: unknown): value is LlmModel {
  return (
    isOpenAiCompatibleLlmModel(value) ||
    isAnthropicLlmModel(value) ||
    value === CUSTOM_LLM_MODEL
  );
}

export function isLlmModelAllowedForOrgProvider(
  model: LlmModel,
  orgProvider?: string | null,
  options?: LlmProviderModelOptions,
): boolean {
  if (needsClaudeApproval(model)) {
    if (orgProvider !== "anthropic" && orgProvider !== "bedrock" && orgProvider !== "openrouter") return false;
    return options?.verifiedClaudeModels?.includes(model) === true;
  }
  if (
    options?.allowOpenAiSubscription &&
    isLlmModelCoveredByOpenAiSubscription(model)
  ) {
    return true;
  }
  if (model === CAMEL_CODE_LLM_MODEL) {
    return options?.allowCamelCode !== false;
  }
  if (CAMELAI_HOSTED_ONLY_MODELS.has(model) && orgProvider) {
    return false;
  }
  if (orgProvider === "gemini") return GEMINI_MODELS.has(model);
  if (orgProvider === "openai") {
    return isOpenAiCompatibleLlmModel(model) &&
      !OPENROUTER_ROUTED_MODELS.has(model) &&
      !isBedrockOpenAiModel(model);
  }
  if (orgProvider === "anthropic") {
    return isAnthropicLlmModel(model);
  }
  if (orgProvider === "bedrock") {
    return isAnthropicLlmModel(model) ||
      isBedrockOpenAiModel(model) &&
        isBedrockOpenAiModelAllowedInRegion(model, options?.awsRegion);
  }
  if (orgProvider === "custom") {
    if (model === CUSTOM_LLM_MODEL) {
      return hasCustomModelId(options?.customModelId);
    }
    if (options?.customApi === "anthropic-messages") {
      return isAnthropicLlmModel(model);
    }
    if (isOpenAiCompatibleCustomApi(options?.customApi)) {
      return isOpenAiCompatibleLlmModel(model) &&
        !OPENROUTER_ROUTED_MODELS.has(model) &&
        !isBedrockOpenAiModel(model);
    }
    return !isBedrockOpenAiModel(model);
  }
  if (isBedrockOpenAiModel(model)) return false;
  if (model === CUSTOM_LLM_MODEL) return false;
  return true;
}

export function isLlmModelCoveredByByokProvider(
  model: LlmModel | null | undefined,
  provider: string | null | undefined,
): boolean {
  if (!provider) return false;
  if (!model) return true;
  if (model === CAMEL_CODE_LLM_MODEL) return false;
  if (provider === "openrouter") return !isBedrockOpenAiModel(model) && model !== CUSTOM_LLM_MODEL;
  if (provider === "gemini") return GEMINI_MODELS.has(model);
  if (provider === "anthropic") {
    return isAnthropicLlmModel(model);
  }
  if (provider === "bedrock") {
    return isAnthropicLlmModel(model) ||
      isBedrockOpenAiModel(model) &&
        isBedrockOpenAiModelAllowedInRegion(model, undefined);
  }
  if (provider === "openai") {
    return isOpenAiCompatibleLlmModel(model) &&
      !OPENROUTER_ROUTED_MODELS.has(model) &&
      !isBedrockOpenAiModel(model);
  }
  if (provider === "custom") return !isBedrockOpenAiModel(model);
  return false;
}

export function normalizeLlmModel(
  value: unknown,
  orgProvider?: string | null,
  options?: LlmProviderModelOptions,
): LlmModel {
  return resolveStoredLlmModel(value, orgProvider, options) ??
    getDefaultLlmModel(orgProvider, options);
}

/** A retired model id's closest replacement; any other value is returned as is. */
export function replaceRetiredLlmModel(
  value: string,
  orgProvider?: string | null,
): string {
  if (value.startsWith("anthropic/")) return value;
  if (
    orgProvider === "bedrock" && STORED_BEDROCK_OPENAI_MODELS.has(value) ||
    value === "gpt-5.6-sol-bedrock" ||
    value === "gpt-5.5-bedrock" ||
    value === "gpt-5.4-bedrock"
  ) {
    return "gpt-5.6-terra-bedrock";
  }
  const retired = retiredChatModel(value);
  if (retired?.provider === "openai" && orgProvider === "bedrock") return "gpt-5.6-terra-bedrock";
  if (retired) return retired.picker;
  return STORED_LLM_MODEL_REPLACEMENTS[value] ??
    replaceLegacyClaudeModelId(value) ??
    value;
}

// Picker rows need the product ID even for qualified OpenRouter Claude references.
export function replaceStoredPickerModel(value: string, orgProvider?: string | null): string {
  if (value.startsWith("anthropic/")) return retiredChatModel(value)?.picker ?? value;
  return replaceRetiredLlmModel(value, orgProvider);
}

export function resolveStoredLlmModel(
  value: unknown,
  orgProvider?: string | null,
  options?: LlmProviderModelOptions,
): LlmModel | null {
  if (typeof value !== "string") return null;

  const replacement = replaceStoredPickerModel(value, orgProvider);

  // A provider-less read is for storage, not admission. Keep scoped IDs until
  // the picker or runtime checks the actual provider, region and approval.
  if (orgProvider === undefined && !options && isLlmModel(replacement)) return replacement;

  return isLlmModel(replacement) &&
      isLlmModelAllowedForOrgProvider(replacement, orgProvider, options)
    ? replacement
    : null;
}

export function isOpenAiCompatibleCustomApi(
  customApi: CustomLlmProviderApi | null | undefined,
): boolean {
  return customApi === "openai-completions" || customApi === "openai-responses";
}

export function hasCustomModelId(customModelId: string | null | undefined): boolean {
  return Boolean(customModelId?.trim());
}

export function parseStoredLlmProviderConfig(
  raw: unknown,
): LlmProviderStoredConfig {
  let config: Record<string, unknown> = {};

  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object") {
        config = parsed as Record<string, unknown>;
      }
    } catch {
      config = {};
    }
  } else if (raw && typeof raw === "object") {
    config = raw as Record<string, unknown>;
  }

  const awsRegion =
    typeof config.aws_region === "string" && config.aws_region.trim()
      ? config.aws_region.trim()
      : undefined;
  const verified = Array.isArray(config.verified_claude_models)
    ? [...new Set(config.verified_claude_models.filter(needsClaudeApproval))]
    : [];
  const customName =
    typeof config.custom_name === "string" && config.custom_name.trim()
      ? config.custom_name.trim().slice(0, 80)
      : undefined;
  const customBaseUrl =
    typeof config.custom_base_url === "string" && config.custom_base_url.trim()
      ? config.custom_base_url.trim().replace(/\/+$/, "")
      : undefined;
  const customAuthType =
    config.custom_auth_type === "bearer" || config.custom_auth_type === "x-api-key"
      ? config.custom_auth_type
      : undefined;
  const customApi =
    config.custom_api === "openai-completions" ||
    config.custom_api === "openai-responses" ||
    config.custom_api === "anthropic-messages"
      ? config.custom_api
      : undefined;
  const customModelId =
    typeof config.custom_model_id === "string" && config.custom_model_id.trim()
      ? currentCustomModel(customBaseUrl, config.custom_model_id.trim().slice(0, 200))
      : undefined;

  return {
    ...(awsRegion ? { aws_region: awsRegion } : {}),
    ...(verified.length ? { verified_claude_models: verified } : {}),
    ...(customName ? { custom_name: customName } : {}),
    ...(customBaseUrl ? { custom_base_url: customBaseUrl } : {}),
    ...(customAuthType ? { custom_auth_type: customAuthType } : {}),
    ...(customApi ? { custom_api: customApi } : {}),
    ...(customModelId ? { custom_model_id: customModelId } : {}),
  };
}

export function stringifyStoredLlmProviderConfig(
  config: Partial<LlmProviderStoredConfig>,
): string {
  const normalized = parseStoredLlmProviderConfig(config);
  return JSON.stringify({
    ...(normalized.aws_region ? { aws_region: normalized.aws_region } : {}),
    ...(normalized.verified_claude_models ? { verified_claude_models: normalized.verified_claude_models } : {}),
    ...(normalized.custom_name ? { custom_name: normalized.custom_name } : {}),
    ...(normalized.custom_base_url ? { custom_base_url: normalized.custom_base_url } : {}),
    ...(normalized.custom_auth_type ? { custom_auth_type: normalized.custom_auth_type } : {}),
    ...(normalized.custom_api ? { custom_api: normalized.custom_api } : {}),
    ...(normalized.custom_model_id ? { custom_model_id: normalized.custom_model_id } : {}),
  });
}

export interface LlmProviderConfigRecord {
  provider: string;
  credentials_encrypted: string;
  config: string;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export function getStoredCustomLlmProviderApi(
  record: Pick<LlmProviderConfigRecord, "provider" | "config"> | null | undefined,
): CustomLlmProviderApi | null {
  if (record?.provider !== "custom") return null;
  return parseStoredLlmProviderConfig(record.config).custom_api ?? null;
}

export function getStoredCustomLlmProviderModelId(
  record: Pick<LlmProviderConfigRecord, "provider" | "config"> | null | undefined,
): string | null {
  if (record?.provider !== "custom") return null;
  return parseStoredLlmProviderConfig(record.config).custom_model_id ?? null;
}

export function getStoredBedrockAwsRegion(
  record: Pick<LlmProviderConfigRecord, "provider" | "config"> | null | undefined,
): string | null {
  if (record?.provider !== "bedrock") return null;
  return parseStoredLlmProviderConfig(record.config).aws_region ?? null;
}

export function keyHint(key: string): string {
  if (key.length <= 8) return `${key.slice(0, 4)}...`;
  return `${key.slice(0, 8)}...`;
}

export async function buildPublicLlmProviderConfig(
  record: LlmProviderConfigRecord,
  integrationKeys: IntegrationKeyInput,
): Promise<LlmProviderConfigPublic> {
  let hint = "********";

  try {
    const creds = await decryptCredentials<Record<string, string>>(
      record.credentials_encrypted,
      integrationKeys,
      { store: "llm_provider_config" },
    );
    const primaryKey = record.provider === "bedrock" ? creds.bearer_token : creds.api_key;
    if (primaryKey) {
      hint = keyHint(primaryKey);
    }
  } catch {
    // Fall back to a generic redacted hint.
  }

  const publicConfig = parseStoredLlmProviderConfig(record.config);
  delete publicConfig.verified_claude_models;
  return {
    provider: record.provider as LlmProvider,
    config: publicConfig,
    key_hint: hint,
    created_by: record.created_by,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}
