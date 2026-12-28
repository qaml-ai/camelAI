import type {
  LlmModel,
  LlmProvider,
} from "../types";
import {
  CAMEL_CODE_LLM_MODEL,
  CUSTOM_LLM_MODEL,
  LLM_MODEL_OPTIONS,
  getVisibleLlmModelOptions,
  type LlmProviderModelOptions,
} from "./llm-provider-config";
import type { EffectiveModelPickerConfig } from "./model-picker-config";
import { lookupPricingOrNull } from "./usage-pricing";

// Adding a new model - checklist
//
// 1. Add the canonical ID to LLM_MODELS in src/types.ts.
// 2. Add model visibility/routing branches in src/lib/llm-provider-config.ts:
//    isLlmModel, isLlmModelAllowedForOrgProvider, and the model option lists.
// 3. Add per-token pricing in src/lib/usage-pricing.ts.
// 4. Add a MODEL_CATALOG entry below with a version-qualified label, logo type,
//    provider order, intelligence, and speed. Cost follows the pricing table.
// 5. Add or update catalog tests so model picker platform defaults include it.
// 6. Add or update the catalog tests so the TS catalog, logos, and pricing do
//    not drift apart.

export type ProviderLogoType =
  | "camelai"
  | "claude"
  | "openai"
  | "kimi"
  | "grok"
  | "glm"
  | "gemini"
  | "deepseek";
export type CostBucket = "Free" | "$" | "$$" | "$$$" | "$$$$" | "$$$$$";
export const COST_BUCKET_MAX = 5;
// Half-step rating, 0.5 through 5.0. Used for both intelligence and speed.
// Renders as 5 circles in the model picker hover tooltip.
export type RatingScore =
  | 0.5
  | 1
  | 1.5
  | 2
  | 2.5
  | 3
  | 3.5
  | 4
  | 4.5
  | 5;

export interface ModelCatalogEntry {
  id: LlmModel;
  label: string;
  providerLogo: ProviderLogoType;
  providerOrder: number;
  modelOrder: number;
  cost: CostBucket;
  intelligence: RatingScore;
  speed: RatingScore;
}

export const LLM_MODEL_TO_PRICING_KEY: Readonly<Record<LlmModel, string>> = {
  "opus-5.6": "claude-opus-5-6",
  "opus-5.5": "claude-opus-5-5",
  "fable-5.2": "claude-fable-5-2",
  "fable-5.1": "claude-fable-5-1",
  "sonnet-5.6": "claude-sonnet-5-6",
  "sonnet": "claude-sonnet-5-5",
  "haiku-5.5": "claude-haiku-5-5",
  "gpt-6.3-astra": "gpt-6.3-astra",
  "gpt-6.2-sol": "gpt-6.2-sol",
  "gpt-6.1-sol": "gpt-6.1-sol",
  "gpt-6.1-terra": "gpt-6.1-terra",
  "gpt-6-luna": "gpt-6-luna",
  "gpt-6.3-astra-bedrock": "openai.gpt-6.3-astra",
  "gpt-6.2-sol-bedrock": "openai.gpt-6.2-sol",
  "gpt-6.1-terra-bedrock": "openai.gpt-6.1-terra",
  "gpt-6-luna-bedrock": "openai.gpt-6-luna",
  "gpt-5.6-terra-bedrock": "openai.gpt-5.6-terra",
  "custom": "custom",
  "gemini-4-neon": "google/gemini-4-neon",
  "gemini-4-carbon": "google/gemini-4-carbon",
  "gemini-4-hydrogen": "google/gemini-4-hydrogen",
  "gemini-helium": "google/gemini-helium",
  "gemini-3.8-flash": "google/gemini-3.8-flash",
  "deepseek-v4-auto": "deepseek-v4-auto",
  "deepseek-v4.1-flash-1214": "deepseek/deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash": "deepseek/deepseek-v4.1-flash",
  "kimi-k3.1-pro": "moonshotai/kimi-k3.1-pro",
  "kimi-k3.2-flash": "moonshotai/kimi-k3.2-flash",
  "kimi-k3": "moonshotai/kimi-k3",
  "grok-4.7": "x-ai/grok-4.7",
  "glm-5.4": "z-ai/glm-5.4",
  "glm-5.3": "z-ai/glm-5.3",
  "glm-5.3-flash": "z-ai/glm-5.3-flash",
};

// The picker shows the entry rate per million tokens, before long-context tiers.
function modelCost(id: LlmModel): CostBucket {
  if (id === CAMEL_CODE_LLM_MODEL) return "Free";
  const price = lookupPricingOrNull(LLM_MODEL_TO_PRICING_KEY[id]);
  if (!price) throw new Error(`Missing model price for ${id}`);
  const input = price.inputPerToken * 1e6;
  const output = price.outputPerToken * 1e6;
  if (input < 0.5 && output < 1) return "$";
  if (input < 1.5 && output < 6) return "$$";
  if (input < 4 && output < 20) return "$$$";
  if (input < 10 && output < 50) return "$$$$";
  return "$$$$$";
}

function entry(
  id: LlmModel,
  providerLogo: ProviderLogoType,
  providerOrder: number,
  modelOrder: number,
  intelligence: RatingScore,
  speed: RatingScore,
): ModelCatalogEntry {
  const option = LLM_MODEL_OPTIONS.find((item) => item.value === id);
  if (!option) throw new Error(`Missing model option for ${id}`);
  return {
    id, label: option.label, providerLogo, providerOrder, modelOrder, intelligence, speed,
    get cost() { return modelCost(id); },
  };
}

export const MODEL_CATALOG: Readonly<Record<LlmModel, ModelCatalogEntry>> = {
  "opus-5.6": entry("opus-5.6", "claude", 0, 0, 5, 2),
  "opus-5.5": entry("opus-5.5", "claude", 0, 1, 4.5, 2),
  "fable-5.2": entry("fable-5.2", "claude", 0, 2, 5, 2),
  "fable-5.1": entry("fable-5.1", "claude", 0, 3, 5, 2),
  "sonnet-5.6": entry("sonnet-5.6", "claude", 0, 4, 4.5, 3.5),
  "sonnet": entry("sonnet", "claude", 0, 5, 4, 3.5),
  "haiku-5.5": entry("haiku-5.5", "claude", 0, 6, 3.5, 4.5),
  "gpt-6.3-astra": entry("gpt-6.3-astra", "openai", 1, 0, 5, 2),
  "gpt-6.2-sol": entry("gpt-6.2-sol", "openai", 1, 1, 5, 3.5),
  "gpt-6.1-sol": entry("gpt-6.1-sol", "openai", 1, 2, 5, 3.5),
  "gpt-6.1-terra": entry("gpt-6.1-terra", "openai", 1, 3, 4.5, 4),
  "gpt-6-luna": entry("gpt-6-luna", "openai", 1, 4, 4, 4.5),
  "gpt-6.3-astra-bedrock": entry("gpt-6.3-astra-bedrock", "openai", 1, 5, 5, 2),
  "gpt-6.2-sol-bedrock": entry("gpt-6.2-sol-bedrock", "openai", 1, 6, 5, 3.5),
  "gpt-6.1-terra-bedrock": entry("gpt-6.1-terra-bedrock", "openai", 1, 7, 4.5, 4),
  "gpt-6-luna-bedrock": entry("gpt-6-luna-bedrock", "openai", 1, 8, 4, 4.5),
  "gpt-5.6-terra-bedrock": entry("gpt-5.6-terra-bedrock", "openai", 1, 9, 4.5, 3.5),
  "custom": entry("custom", "openai", 1, 10, 3, 3),
  "gemini-4-neon": entry("gemini-4-neon", "gemini", 2, 0, 5, 3.5),
  "gemini-4-carbon": entry("gemini-4-carbon", "gemini", 2, 1, 5, 2),
  "gemini-4-hydrogen": entry("gemini-4-hydrogen", "gemini", 2, 2, 4.5, 4.5),
  "gemini-helium": entry("gemini-helium", "gemini", 2, 3, 4.5, 4.5),
  "gemini-3.8-flash": entry("gemini-3.8-flash", "gemini", 2, 4, 4, 4.5),
  "deepseek-v4-auto": entry("deepseek-v4-auto", "camelai", 3, 0, 3, 3.5),
  "deepseek-v4.1-flash-1214": entry("deepseek-v4.1-flash-1214", "deepseek", 3, 1, 4, 5),
  "deepseek-v4.1-flash": entry("deepseek-v4.1-flash", "deepseek", 3, 2, 2, 5),
  "kimi-k3.1-pro": entry("kimi-k3.1-pro", "kimi", 4, 0, 4.5, 3),
  "kimi-k3.2-flash": entry("kimi-k3.2-flash", "kimi", 4, 1, 4, 4.5),
  "kimi-k3": entry("kimi-k3", "kimi", 4, 2, 4, 3),
  "grok-4.7": entry("grok-4.7", "grok", 5, 0, 4, 4.5),
  "glm-5.4": entry("glm-5.4", "glm", 6, 0, 4, 3.5),
  "glm-5.3": entry("glm-5.3", "glm", 6, 1, 3.5, 3),
  "glm-5.3-flash": entry("glm-5.3-flash", "glm", 6, 2, 2.5, 4.5),
};

export const ALL_LLM_MODELS = Object.keys(MODEL_CATALOG) as LlmModel[];

export interface ResolvedModelCatalogEntry extends ModelCatalogEntry {
  addedAt: number;
}

const PINNED_MODEL_IDS = new Set<LlmModel>(["deepseek-v4-auto"]);

export function compareModelCatalogEntries(
  a: ModelCatalogEntry,
  b: ModelCatalogEntry,
): number {
  return (
    Number(PINNED_MODEL_IDS.has(b.id)) - Number(PINNED_MODEL_IDS.has(a.id)) ||
    a.providerOrder - b.providerOrder ||
    a.modelOrder - b.modelOrder ||
    a.label.localeCompare(b.label)
  );
}

export function resolveModelPickerCatalog(args: LlmProviderModelOptions & {
  effectiveConfig: EffectiveModelPickerConfig;
  orgProvider?: LlmProvider | string | null;
}): ResolvedModelCatalogEntry[] {
  const visibleModelIds = new Set(
    getVisibleLlmModelOptions(null, {
      ...args,
      allowCamelCode: args.allowCamelCode !== false && args.effectiveConfig.policy?.allow_camel_code !== false,
    }).map((option) => option.value),
  );

  const sourceModels =
    args.effectiveConfig.use_platform_defaults === false
      ? args.effectiveConfig.models
      : [...visibleModelIds].map((id) => ({ id, added_at: Date.now() }));

  const entries = sourceModels
    .filter((model) => visibleModelIds.has(model.id))
    .map((model) => ({
      ...MODEL_CATALOG[model.id],
      addedAt: model.added_at,
    }))
    .sort(compareModelCatalogEntries);

  if (
    entries.length === 0 &&
    args.effectiveConfig.use_platform_defaults !== false &&
    visibleModelIds.has(CUSTOM_LLM_MODEL)
  ) {
    return [{ ...MODEL_CATALOG[CUSTOM_LLM_MODEL], addedAt: Date.now() }];
  }

  return entries;
}

export function modelCatalogEntriesForIds(
  ids: readonly LlmModel[],
): ModelCatalogEntry[] {
  return ids.map((id) => MODEL_CATALOG[id]).filter(Boolean);
}

export function sortAdditionalModelCatalogEntries(
  entries: readonly ModelCatalogEntry[],
): ModelCatalogEntry[] {
  return [...entries].sort(compareModelCatalogEntries);
}
