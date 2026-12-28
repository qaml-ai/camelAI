import { getModel } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";

import {
  CAMEL_CODE_LLM_MODEL, isBedrockOpenAiModel, isLlmModel, isLlmModelCoveredByOpenAiSubscription,
  normalizeLlmModel, replaceRetiredLlmModel,
} from "../../../src/lib/llm-provider-config";
import { LLM_MODEL_TO_PRICING_KEY, MODEL_CATALOG } from "../../../src/lib/model-catalog";
import { lookupPricingOrNull } from "../../../src/lib/usage-pricing";
import { PiModelMapping } from "../src/pi-model-resolution";

const lookup = getModel as unknown as (provider: string, id: string) => unknown;
const mapping = new PiModelMapping();
const pickerModels = Object.keys(MODEL_CATALOG).filter((id) => id !== "custom");

// chiridion keeps no catalog fallbacks (chat-thread/pi-model-config.ts): every
// model it resolves must be in Pi's catalog, or its threads cannot start.
describe("Pi's catalog", () => {
  it.each(pickerModels.filter(isLlmModel))("matches the provider, subscription and price for %s", id => {
    if (id === CAMEL_CODE_LLM_MODEL) return;
    const ref = mapping.resolvePiModelReference(id);
    if (isLlmModelCoveredByOpenAiSubscription(id)) {
      expect(lookup("openai-codex", ref.modelId), `openai-codex/${ref.modelId}`).toBeTruthy();
    }
    const key = LLM_MODEL_TO_PRICING_KEY[id];
    const native = isBedrockOpenAiModel(id)
      ? lookup("amazon-bedrock", key)
      : lookup(ref.provider, ref.modelId);
    expect(native).toBeTruthy();
    // The 3.8 Flash promotion is time-limited. Pi lists the standard rates.
    if (id === "gemini-3.8-flash") return;
    // Compare against this Pi release's snapshot, before Gemini 4's January change.
    const price = lookupPricingOrNull(key, Date.UTC(2026, 11, 28))!;
    expect(native).toMatchObject({ cost: {
      input: expect.closeTo(price.inputPerToken * 1e6, 7),
      output: expect.closeTo(price.outputPerToken * 1e6, 7),
      cacheRead: expect.closeTo((price.cacheReadPerToken ?? 0) * 1e6, 7),
      cacheWrite: expect.closeTo((price.cacheCreationPerToken ?? 0) * 1e6, 7),
    } });
  });

  it.each(pickerModels)("has %s as chiridion resolves it", (id) => {
    const reference = mapping.resolvePiModelReference(id);
    expect(lookup(reference.provider, reference.modelId), `${reference.provider}/${reference.modelId}`).toBeTruthy();
  });

  it.each(pickerModels)("has hosted %s's OpenRouter model", (id) => {
    const reference = mapping.resolvePiModelReference(id);
    if (reference.hostedGatewayProvider !== "openrouter" || !reference.hostedModelId) return;
    const openRouterId = reference.hostedModelId.replace(/:nitro$/, "");
    expect(lookup("openrouter", openRouterId), `openrouter/${openRouterId}`).toBeTruthy();
  });
});

// Raw Claude API ids that older threads and agents may still carry, and the
// current Claude model each runs as. They take the same route as the picker's
// Claude models (never the OpenAI default), so each must be in Pi's catalog.
const LEGACY_CLAUDE_MODELS: Readonly<Record<string, { model: string; piModel: string; openRouter: string }>> = {
  "claude-sonnet-4-20250514": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "claude-sonnet-4-5-20250929": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "claude-sonnet-4-6": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "claude-sonnet-5-5": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "claude-3-7-sonnet-20250219": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "claude-3-7-sonnet-latest": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "claude-3-5-sonnet-20241022": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "claude-3-5-sonnet-20240620": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "us.anthropic.claude-3-7-sonnet-20250219-v1:0": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "anthropic.claude-sonnet-4-20250514-v1:0": { model: "sonnet", piModel: "claude-sonnet-5-5", openRouter: "anthropic/claude-sonnet-5.5" },
  "claude-opus-4-20250514": { model: "opus-5.5", piModel: "claude-opus-5-5", openRouter: "anthropic/claude-opus-5.5" },
  "claude-opus-4-1-20250805": { model: "opus-5.5", piModel: "claude-opus-5-5", openRouter: "anthropic/claude-opus-5.5" },
  "claude-opus-4-5-20251101": { model: "opus-5.5", piModel: "claude-opus-5-5", openRouter: "anthropic/claude-opus-5.5" },
  "claude-3-opus-20240229": { model: "opus-5.5", piModel: "claude-opus-5-5", openRouter: "anthropic/claude-opus-5.5" },
  "claude-3-5-haiku-20241022": { model: "haiku-5.5", piModel: "claude-haiku-5-5", openRouter: "anthropic/claude-haiku-5.5" },
  "claude-haiku-4-5-20251001": { model: "haiku-5.5", piModel: "claude-haiku-5-5", openRouter: "anthropic/claude-haiku-5.5" },
  "claude-3-haiku-20240307": { model: "haiku-5.5", piModel: "claude-haiku-5-5", openRouter: "anthropic/claude-haiku-5.5" },
  "claude-fable-5": { model: "fable-5.1", piModel: "claude-fable-5-1", openRouter: "anthropic/claude-fable-5.1" },
};

describe("legacy Claude ids", () => {
  it.each(Object.entries(LEGACY_CLAUDE_MODELS))("run %s on Claude", (id, expected) => {
    expect(replaceRetiredLlmModel(id)).toBe(expected.model);
    expect(normalizeLlmModel(id)).toBe(expected.model);
    expect(normalizeLlmModel(id, "anthropic")).toBe(expected.model);
    expect(normalizeLlmModel(id, "bedrock")).toBe(expected.model);
    const reference = mapping.resolvePiModelReference(id);
    expect(reference).toMatchObject({
      provider: "anthropic",
      modelId: expected.piModel,
      hostedGatewayProvider: "openrouter",
    });
    expect(lookup("anthropic", expected.piModel), `anthropic/${expected.piModel}`).toBeTruthy();
    const openRouterId = reference.hostedModelId!.replace(/:nitro$/, "");
    expect(openRouterId).toBe(expected.openRouter);
    expect(lookup("openrouter", openRouterId), `openrouter/${openRouterId}`).toBeTruthy();
  });

  it("leaves OpenRouter Claude ids and other models alone", () => {
    expect(replaceRetiredLlmModel("anthropic/claude-sonnet-4.5")).toBe("anthropic/claude-sonnet-4.5");
    expect(mapping.resolvePiModelReference("anthropic/claude-sonnet-4.5")).toMatchObject({ provider: "openrouter" });
    expect(replaceRetiredLlmModel("claude")).toBe("claude");
    expect(replaceRetiredLlmModel("gpt-6-luna")).toBe("gpt-6-luna");
  });
});

describe("retired provider routes", () => {
  it.each([
    ["anthropic/claude-sonnet-4.5", "anthropic/claude-sonnet-5.5"],
    ["openrouter/openai/gpt-4.1-mini", "openai/gpt-6-luna"],
    ["google/gemini-2.5-pro", "google/gemini-3.8-flash"],
  ])("keeps %s on OpenRouter with a current catalog ID", (oldId, modelId) => {
    expect(mapping.resolvePiModelReference(oldId)).toMatchObject({ provider: "openrouter", modelId });
    expect(lookup("openrouter", modelId)).toBeTruthy();
  });
});
