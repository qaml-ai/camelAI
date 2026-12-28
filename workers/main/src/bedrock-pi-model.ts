import type { Model } from "@earendil-works/pi-ai";

import { lookupPricingOrNull } from "../../../src/lib/usage-pricing.js";
import { bedrockInferenceProfileId } from "./bedrock-inference-profiles.js";

const DEFAULT_REGION = "us-east-1";

type AnthropicMantleMetadata = Pick<
  Model<"anthropic-messages">,
  | "name"
  | "compat"
  | "reasoning"
  | "thinkingLevelMap"
  | "input"
  | "contextWindow"
  | "maxTokens"
>;

/** Pi rates use USD per million tokens. Keep the route's pricing in one table. */
export function bedrockModelCost(id: string): Model<"anthropic-messages">["cost"] {
  const pricing = lookupPricingOrNull(id);
  if (!pricing) throw new Error(`Missing Bedrock pricing for ${id}`);
  const perMillion = (usd = 0) => Number((usd * 1e6).toFixed(8));
  const rates = (price: typeof pricing) => ({
    input: perMillion(price.inputPerToken),
    output: perMillion(price.outputPerToken),
    cacheRead: perMillion(price.cacheReadPerToken),
    cacheWrite: perMillion(price.cacheCreationPerToken),
  });
  return {
    ...rates(pricing),
    ...(pricing.tiers && { tiers: pricing.tiers.map(tier => ({
      inputTokensAbove: tier.inputTokensAbove,
      ...rates(tier),
    })) }),
  };
}

/**
 * The AI binding's Bedrock Claude: bedrock-runtime's Anthropic Messages endpoint (x-api-key: the
 * Bedrock API key), by inference-profile id (bedrockInferenceProfileId). bedrock-mantle's, which
 * took the bare id, serves neither Sonnet 5.5, Haiku 5.5 nor Fable 5.1. `region` unset: us-east-1.
 */
export function buildBedrockPiModel(
  modelId: string,
  requestedRegion?: string,
): Model<"anthropic-messages"> {
  // An org or install that set no region runs in us-east-1 (the documented default).
  const region = requestedRegion?.trim() || DEFAULT_REGION;
  if (!/^[a-z0-9-]+$/.test(region)) throw new Error(`The Bedrock region "${region}" is not a valid AWS region`);
  const mantleModelId = toMantleAnthropicModelId(modelId);
  const metadata = anthropicMantleMetadata(mantleModelId);
  const id = bedrockInferenceProfileId(mantleModelId, region);
  return {
    id,
    name: metadata.name,
    api: "anthropic-messages",
    provider: "custom",
    baseUrl: `https://bedrock-runtime.${region}.amazonaws.com/anthropic`,
    reasoning: metadata.reasoning,
    thinkingLevelMap: metadata.thinkingLevelMap,
    input: metadata.input,
    cost: bedrockModelCost(id),
    contextWindow: metadata.contextWindow,
    maxTokens: metadata.maxTokens,
    headers: {
      "anthropic-dangerous-direct-browser-access": "true",
    },
    compat: {
      ...metadata.compat,
      supportsEagerToolInputStreaming: false,
    },
  };
}

function toMantleAnthropicModelId(modelId: string): string {
  const normalized = modelId.trim().toLowerCase();
  const current = /(?:^|[./])(?:claude-)?(opus-5[.-]6|sonnet-5[.-]6|fable-5[.-]2)$/.exec(normalized);
  if (current) return `anthropic.claude-${current[1].replace(".", "-")}`;
  if (normalized.includes("fable-5")) return "anthropic.claude-fable-5-1";
  if (
    normalized.includes("opus-5") ||
    normalized.includes("opus-4-8") ||
    normalized.includes("opus-4.8") ||
    normalized.includes("opus-4-7") ||
    normalized.includes("opus-4.7")
  ) {
    return "anthropic.claude-opus-5-5";
  }
  if (normalized.includes("sonnet-5")) return "anthropic.claude-sonnet-5-5";
  if (normalized.includes("haiku-5-5") || normalized.includes("haiku-5.5")) {
    return "anthropic.claude-haiku-5-5";
  }
  if (normalized.includes("haiku-4-5") || normalized.includes("haiku-4.5")) {
    return "anthropic.claude-haiku-4-5";
  }
  if (normalized.startsWith("anthropic.")) return normalized;
  if (normalized.startsWith("global.anthropic.")) {
    return normalized.slice("global.".length);
  }
  return `anthropic.${modelId}`;
}

function anthropicMantleMetadata(modelId: string): AnthropicMantleMetadata {
  if (modelId.endsWith("claude-opus-5-6") || modelId.endsWith("claude-sonnet-5-6") || modelId.endsWith("claude-fable-5-2")) {
    const opus = modelId.endsWith("opus-5-6");
    const fable = modelId.endsWith("fable-5-2");
    return {
      name: opus ? "Claude Opus 5.6" : fable ? "Claude Fable 5.2" : "Claude Sonnet 5.6",
      compat: { forceAdaptiveThinking: true, supportsTemperature: false },
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    };
  }
  if (modelId.includes("claude-fable-5")) {
    return {
      name: "Claude Fable 5.1",
      compat: { forceAdaptiveThinking: true },
      reasoning: true,
      thinkingLevelMap: { off: null, xhigh: "xhigh" },
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    };
  }
  if (modelId.includes("claude-opus-5")) {
    return {
      name: "Claude Opus 5.5",
      compat: {
        forceAdaptiveThinking: true,
        supportsTemperature: false,
      },
      reasoning: true,
      // `off: null`: the AI binding's requests (thinking off) send no `thinking`. Bedrock refuses
      // `thinking: {type: "disabled"}` for Opus and Sonnet 5.5 (400), on bedrock-runtime and mantle alike.
      thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    };
  }
  if (modelId.includes("claude-haiku-5-5")) {
    return {
      name: "Claude Haiku 5.5",
      compat: {
        forceAdaptiveThinking: true,
        supportsTemperature: false,
      },
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh", max: "max" },
      input: ["text", "image"],
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    };
  }
  if (modelId.includes("claude-haiku-4-5")) {
    return {
      name: "Claude Haiku 4.5",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 64_000,
    };
  }
  return {
    name: "Claude Sonnet 5.5",
    reasoning: true,
    // As Opus 5.5: no `thinking` when off (Bedrock refuses `disabled` for Sonnet 5.5).
    thinkingLevelMap: { off: null },
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  };
}
