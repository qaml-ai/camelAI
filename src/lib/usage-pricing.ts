export interface ModelPricing {
  inputPerToken: number;
  outputPerToken: number;
  cacheCreationPerToken?: number;
  cacheReadPerToken?: number;
  tiers?: readonly ModelPricingTier[];
}

export interface ModelPricingTier {
  inputTokensAbove: number;
  inputPerToken: number;
  outputPerToken: number;
  cacheCreationPerToken?: number;
  cacheReadPerToken?: number;
}

export interface UsageTokens {
  model: string;
  createdAtMs?: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  reportedCostUsd?: number | null;
  upstreamInferenceCostUsd?: number | null;
}

const SONNET_FALLBACK_MODEL = "claude-sonnet-5-5";

const GPT_SOL_STANDARD_PRICING: ModelPricing = {
  inputPerToken: 0.000002,
  outputPerToken: 0.00001,
  cacheCreationPerToken: 0.0000025,
  cacheReadPerToken: 0.0000001,
  tiers: [
    {
      inputTokensAbove: 272_000,
      inputPerToken: 0.000004,
      outputPerToken: 0.000015,
      cacheCreationPerToken: 0.000005,
      cacheReadPerToken: 0.0000002,
    },
  ],
};

const GPT_TERRA_STANDARD_PRICING: ModelPricing = {
  inputPerToken: 0.000001,
  outputPerToken: 0.000005,
  cacheCreationPerToken: 0.00000125,
  cacheReadPerToken: 0.00000005,
  tiers: [
    {
      inputTokensAbove: 272_000,
      inputPerToken: 0.000002,
      outputPerToken: 0.0000075,
      cacheCreationPerToken: 0.0000025,
      cacheReadPerToken: 0.0000001,
    },
  ],
};

// Prices in provider docs are per million tokens. Receipts always take
// precedence over this fallback, in particular for variable OpenRouter routes.
function rates(input: number, output: number, read: number, write = 0): ModelPricing {
  return {
    inputPerToken: input / 1e6,
    outputPerToken: output / 1e6,
    cacheReadPerToken: read / 1e6,
    ...(write ? { cacheCreationPerToken: write / 1e6 } : {}),
  };
}

function tiered(base: ModelPricing, inputTokensAbove: number, long: ModelPricing): ModelPricing {
  return { ...base, tiers: [{ inputTokensAbove, ...long }] };
}

const HAIKU_55 = tiered(rates(0.1, 0.5, 0.01, 0.125), 100_000, rates(0.5, 2.5, 0.05, 0.625));
const GROK_47 = tiered(rates(2, 6, 0.5), 200_000, rates(4, 12, 1));
const SONNET_55 = rates(2, 10, 0.1, 2.5);
// Keep the existing five-minute storage estimate for explicit Flash cache
// creations. Google's hourly storage rate doubles when the promotion ends.
const GEMINI_FLASH_38_STANDARD = rates(1.50, 7.50, 0.15, 1 / 12);
const GEMINI_FLASH_38_PROMO = rates(0.75, 3.75, 0.075, 1 / 24);

/** Google's published 50% discount runs through 2026-12-31. */
function geminiFlash38Discounted(atMs = Date.now()): boolean {
  return atMs < Date.UTC(2027, 0, 1);
}

const modelPricingTable: Record<string, ModelPricing> = {
  // December 2026. The Bedrock Mantle in-region prices differ from OpenAI's.
  "gpt-6.3-astra": tiered(rates(8, 40, 0.4, 10), 272_000, rates(16, 60, 0.8, 20)),
  "openai.gpt-5.6-terra": tiered(rates(2.2, 13.2, 0.22, 2.75), 272_000, rates(4.4, 19.8, 0.44, 5.5)),
  "us-gov.openai.gpt-5.6-terra": tiered(rates(2.7, 16.2, 0.27, 3.375), 272_000, rates(5.4, 24.3, 0.54, 6.75)),
  "openai.gpt-6.3-astra": tiered(rates(8.8, 44, 0.44, 11), 272_000, rates(17.6, 66, 0.88, 22)),
  "openai.gpt-6.2-sol": tiered(rates(2.2, 11, 0.11, 2.75), 272_000, rates(4.4, 16.5, 0.22, 5.5)),
  "openai.gpt-6.1-terra": tiered(rates(1.1, 5.5, 0.055, 1.375), 272_000, rates(2.2, 8.25, 0.11, 2.75)),
  "openai.gpt-6-luna": tiered(rates(0.11, 0.55, 0.011, 0.1375), 272_000, rates(0.22, 0.825, 0.022, 0.275)),
  "claude-opus-5-6": rates(4, 20, 0.2, 5),
  "claude-sonnet-5-6": rates(2, 10, 0.1, 2.5),
  "claude-fable-5-2": rates(8, 40, 0.2, 10),
  "google/gemini-4-neon": rates(3, 15, 0.15),
  "google/gemini-4-carbon": rates(4, 20, 0.2),
  "google/gemini-4-hydrogen": rates(1.5, 7.5, 0.075),
  "google/gemini-helium": rates(1.5, 7.5, 0.075),
  // OpenRouter catalog estimates for the exact deployed slugs, not the
  // direct DeepSeek API's peak / off-peak rates or the old 1017 release.
  "deepseek/deepseek-v4.1-flash-1214": rates(0.02, 0.10, 0.018),
  "moonshotai/kimi-k3.1-pro": rates(0.30, 8, 0.15),
  "moonshotai/kimi-k3.2-flash": rates(0.30, 1.20, 0.006),
  "z-ai/glm-5.4": rates(1.4, 4.4, 0.26),

  // OpenRouter /api/v1/models and runtime catalog pricing, 2026-09-28.
  "claude-fable-5-1": {
    inputPerToken: 0.00001,
    outputPerToken: 0.00005,
    cacheCreationPerToken: 0.0000125,
    cacheReadPerToken: 0.00000025,
  },
  "anthropic/claude-fable-5.1": {
    inputPerToken: 0.00001,
    outputPerToken: 0.00005,
    cacheCreationPerToken: 0.0000125,
    cacheReadPerToken: 0.00000025,
  },
  "anthropic/claude-fable-5-1": {
    inputPerToken: 0.00001,
    outputPerToken: 0.00005,
    cacheCreationPerToken: 0.0000125,
    cacheReadPerToken: 0.00000025,
  },
  "anthropic.claude-fable-5-1": {
    inputPerToken: 0.00001,
    outputPerToken: 0.00005,
    cacheCreationPerToken: 0.0000125,
    cacheReadPerToken: 0.00000025,
  },
  "claude-opus-5-5": {
    inputPerToken: 0.000004,
    outputPerToken: 0.00002,
    cacheCreationPerToken: 0.000005,
    cacheReadPerToken: 0.0000002,
  },
  "anthropic/claude-opus-5.5": {
    inputPerToken: 0.000004,
    outputPerToken: 0.00002,
    cacheCreationPerToken: 0.000005,
    cacheReadPerToken: 0.0000002,
  },
  "anthropic/claude-opus-5-5": {
    inputPerToken: 0.000004,
    outputPerToken: 0.00002,
    cacheCreationPerToken: 0.000005,
    cacheReadPerToken: 0.0000002,
  },
  "anthropic.claude-opus-5-5": {
    inputPerToken: 0.000004,
    outputPerToken: 0.00002,
    cacheCreationPerToken: 0.000005,
    cacheReadPerToken: 0.0000002,
  },
  "claude-fable-5": {
    inputPerToken: 0.00001,
    outputPerToken: 0.00005,
    cacheCreationPerToken: 0.0000125,
    cacheReadPerToken: 0.000001,
  },
  "anthropic/claude-fable-5": {
    inputPerToken: 0.00001,
    outputPerToken: 0.00005,
    cacheCreationPerToken: 0.0000125,
    cacheReadPerToken: 0.000001,
  },
  "claude-sonnet-5-5": SONNET_55,
  "anthropic/claude-sonnet-5.5": SONNET_55,
  "anthropic/claude-sonnet-5-5": SONNET_55,
  "anthropic.claude-sonnet-5-5": SONNET_55,
  "claude-haiku-5-5": HAIKU_55,
  "anthropic/claude-haiku-5.5": HAIKU_55,
  "anthropic/claude-haiku-5-5": HAIKU_55,
  "anthropic.claude-haiku-5-5": HAIKU_55,
  "claude-sonnet-5": {
    inputPerToken: 0.000002,
    outputPerToken: 0.00001,
    cacheCreationPerToken: 0.0000025,
    cacheReadPerToken: 0.0000002,
  },
  "anthropic/claude-sonnet-5": {
    inputPerToken: 0.000002,
    outputPerToken: 0.00001,
    cacheCreationPerToken: 0.0000025,
    cacheReadPerToken: 0.0000002,
  },
  "claude-opus-5": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "anthropic/claude-opus-5": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "anthropic.claude-opus-5": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "claude-opus-4-8": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "anthropic/claude-opus-4.8": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "anthropic/claude-opus-4-8": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "claude-opus-4-7": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "anthropic/claude-opus-4.7": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "anthropic/claude-opus-4-7": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "claude-opus-4-6": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "anthropic/claude-opus-4.6": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "anthropic/claude-opus-4-6": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "claude-sonnet-4-6": {
    inputPerToken: 0.000003,
    outputPerToken: 0.000015,
    cacheCreationPerToken: 0.00000375,
    cacheReadPerToken: 0.0000003,
  },
  "anthropic/claude-sonnet-4.6": {
    inputPerToken: 0.000003,
    outputPerToken: 0.000015,
    cacheCreationPerToken: 0.00000375,
    cacheReadPerToken: 0.0000003,
  },
  "claude-opus-4-5-20251101": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "claude-sonnet-4-5-20250929": {
    inputPerToken: 0.000003,
    outputPerToken: 0.000015,
    cacheCreationPerToken: 0.00000375,
    cacheReadPerToken: 0.0000003,
  },
  "claude-haiku-4-5-20251001": {
    inputPerToken: 0.000001,
    outputPerToken: 0.000005,
    cacheCreationPerToken: 0.00000125,
    cacheReadPerToken: 0.0000001,
  },
  "anthropic/claude-haiku-4.5": {
    inputPerToken: 0.000001,
    outputPerToken: 0.000005,
    cacheCreationPerToken: 0.00000125,
    cacheReadPerToken: 0.0000001,
  },
  "claude-sonnet-4-20250514": {
    inputPerToken: 0.000003,
    outputPerToken: 0.000015,
    cacheCreationPerToken: 0.00000375,
    cacheReadPerToken: 0.0000003,
  },
  "claude-opus-4-20250514": {
    inputPerToken: 0.000005,
    outputPerToken: 0.000025,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
  },
  "claude-3-5-sonnet-20241022": {
    inputPerToken: 0.000003,
    outputPerToken: 0.000015,
    cacheCreationPerToken: 0.00000375,
    cacheReadPerToken: 0.0000003,
  },
  "claude-3-5-haiku-20241022": {
    inputPerToken: 0.000001,
    outputPerToken: 0.000005,
    cacheCreationPerToken: 0.00000125,
    cacheReadPerToken: 0.0000001,
  },
  "gpt-5.5": {
    inputPerToken: 0.000005,
    outputPerToken: 0.00003,
    cacheReadPerToken: 0.0000005,
    tiers: [
      {
        inputTokensAbove: 272_000,
        inputPerToken: 0.00001,
        outputPerToken: 0.000045,
        cacheReadPerToken: 0.000001,
      },
    ],
  },
  "gpt-5.6-sol": {
    inputPerToken: 0.000005,
    outputPerToken: 0.00003,
    cacheCreationPerToken: 0.00000625,
    cacheReadPerToken: 0.0000005,
    tiers: [
      {
        inputTokensAbove: 272_000,
        inputPerToken: 0.00001,
        outputPerToken: 0.000045,
        cacheCreationPerToken: 0.0000125,
        cacheReadPerToken: 0.000001,
      },
    ],
  },
  "gpt-5.6-terra": {
    inputPerToken: 0.000002,
    outputPerToken: 0.000012,
    cacheCreationPerToken: 0.0000025,
    cacheReadPerToken: 0.0000002,
    tiers: [
      {
        inputTokensAbove: 272_000,
        inputPerToken: 0.000004,
        outputPerToken: 0.000018,
        cacheCreationPerToken: 0.000005,
        cacheReadPerToken: 0.0000004,
      },
    ],
  },
  // OpenRouter list prices, 2026-10-08: GPT-6 Sol's, with cache reads halved.
  "gpt-6.1-sol": GPT_SOL_STANDARD_PRICING,
  // Microsoft Foundry Global Standard list prices, 2026-11-22.
  "azure/gpt-6.1-terra": GPT_TERRA_STANDARD_PRICING,
  "gpt-6.1-terra": GPT_TERRA_STANDARD_PRICING,
  // Microsoft Foundry Global Standard list prices, 2026-11-17 (historical camelCode).
  "azure/gpt-6.2-sol": GPT_SOL_STANDARD_PRICING,
  "gpt-6.2-sol": GPT_SOL_STANDARD_PRICING,
  // OpenRouter list prices, 2026-09-28; the long-context tier follows GPT-6 Luna.
  "gpt-6-sol": {
    inputPerToken: 0.000002,
    outputPerToken: 0.00001,
    cacheCreationPerToken: 0.0000025,
    cacheReadPerToken: 0.0000002,
    tiers: [
      {
        inputTokensAbove: 272_000,
        inputPerToken: 0.000004,
        outputPerToken: 0.000015,
        cacheCreationPerToken: 0.000005,
        cacheReadPerToken: 0.0000004,
      },
    ],
  },
  // OpenRouter list prices; the default model and the free tier's model on the
  // hosted agent runtime.
  "gpt-6-luna": {
    inputPerToken: 0.0000001,
    outputPerToken: 0.0000005,
    cacheCreationPerToken: 0.000000125,
    cacheReadPerToken: 0.00000001,
    tiers: [
      {
        inputTokensAbove: 272_000,
        inputPerToken: 0.0000002,
        outputPerToken: 0.00000075,
        cacheCreationPerToken: 0.00000025,
        cacheReadPerToken: 0.00000002,
      },
    ],
  },
  "gpt-5.6-luna": {
    inputPerToken: 0.0000002,
    outputPerToken: 0.0000012,
    cacheCreationPerToken: 0.00000025,
    cacheReadPerToken: 0.00000002,
    tiers: [
      {
        inputTokensAbove: 272_000,
        inputPerToken: 0.0000004,
        outputPerToken: 0.0000018,
        cacheCreationPerToken: 0.0000005,
        cacheReadPerToken: 0.00000004,
      },
    ],
  },
  "custom": {
    inputPerToken: 0,
    outputPerToken: 0,
    cacheReadPerToken: 0,
  },
  // OpenRouter estimates for the current Pi provider catalog, December 2026.
  "moonshotai/kimi-k3": rates(0.192, 15.9, 0.182),
  "kimi-k3": rates(0.192, 15.9, 0.182),
  "x-ai/grok-4.7": GROK_47,
  "grok-4.7": GROK_47,
  "z-ai/glm-5.3-flash": rates(0.075, 0.25, 0.015),
  "glm-5.3-flash": rates(0.075, 0.25, 0.015),
  "google/gemini-3.8-flash": GEMINI_FLASH_38_STANDARD,
  "gemini-3.8-flash": GEMINI_FLASH_38_STANDARD,
  "deepseek/deepseek-v4.1-flash-1017": {
    inputPerToken: 0.00000015,
    outputPerToken: 0.0000006,
    cacheReadPerToken: 0.000000003,
  },
  "deepseek-v4.1-flash-1017": {
    inputPerToken: 0.00000015,
    outputPerToken: 0.0000006,
    cacheReadPerToken: 0.000000003,
  },
  "deepseek/deepseek-v4.1-flash": rates(0.05, 0.24, 0.018),
  // Historical camelCode on camelRun's platform Azure deployment.
  "azure/deepseek-v4.1-flash": {
    inputPerToken: 0.0000003,
    outputPerToken: 0.0000012,
    cacheReadPerToken: 0.000000006,
  },
  "deepseek-v4.1-flash": {
    inputPerToken: 0.0000003,
    outputPerToken: 0.0000012,
    cacheReadPerToken: 0.000000006,
  },
  "moonshotai/kimi-k2.7-code": {
    inputPerToken: 0.00000074,
    outputPerToken: 0.0000035,
    cacheReadPerToken: 0.00000015,
  },
  "kimi-k2.7-code": {
    inputPerToken: 0.00000074,
    outputPerToken: 0.0000035,
    cacheReadPerToken: 0.00000015,
  },
  "~moonshotai/kimi-latest": {
    inputPerToken: 0.0000007448,
    outputPerToken: 0.000004655,
  },
  "moonshotai/kimi-k2.6": {
    inputPerToken: 0.0000007448,
    outputPerToken: 0.000004655,
  },
  "kimi-k2.6": {
    inputPerToken: 0.0000007448,
    outputPerToken: 0.000004655,
  },
  "x-ai/grok-4.5": {
    inputPerToken: 0.000002,
    outputPerToken: 0.000006,
    cacheReadPerToken: 0.0000005,
  },
  "grok-4.5": {
    inputPerToken: 0.000002,
    outputPerToken: 0.000006,
    cacheReadPerToken: 0.0000005,
  },
  // GLM 5.3 uses the current router estimate. Preserve 5.2 for historical usage.
  "z-ai/glm-5.3": rates(0.45, 2, 0),
  "glm-5.3": rates(0.45, 2, 0),
  "z-ai/glm-5.2": {
    inputPerToken: 0.0000012,
    outputPerToken: 0.0000041,
    cacheReadPerToken: 0.0000002,
  },
  "glm-5.2": {
    inputPerToken: 0.0000012,
    outputPerToken: 0.0000041,
    cacheReadPerToken: 0.0000002,
  },
  "google/gemini-3-flash-preview": {
    inputPerToken: 0.0000005,
    outputPerToken: 0.000003,
    cacheCreationPerToken: 0.00000008333333333333334,
    cacheReadPerToken: 0.00000005,
  },
  "gemini-3-flash-preview": {
    inputPerToken: 0.0000005,
    outputPerToken: 0.000003,
    cacheCreationPerToken: 0.00000008333333333333334,
    cacheReadPerToken: 0.00000005,
  },
  "google/gemini-3.5-flash": {
    inputPerToken: 0.0000015,
    outputPerToken: 0.000009,
    cacheCreationPerToken: 0.00000008333333333333334,
    cacheReadPerToken: 0.00000015,
  },
  "gemini-3.5-flash": {
    inputPerToken: 0.0000015,
    outputPerToken: 0.000009,
    cacheCreationPerToken: 0.00000008333333333333334,
    cacheReadPerToken: 0.00000015,
  },
  "google/gemini-3.1-pro-preview": {
    inputPerToken: 0.000002,
    outputPerToken: 0.000012,
    cacheCreationPerToken: 0.000000375,
    cacheReadPerToken: 0.0000002,
  },
  "gemini-3.1-pro-preview": {
    inputPerToken: 0.000002,
    outputPerToken: 0.000012,
    cacheCreationPerToken: 0.000000375,
    cacheReadPerToken: 0.0000002,
  },
  "deepseek/deepseek-v4-pro": {
    inputPerToken: 0.000000435,
    outputPerToken: 0.00000087,
    cacheReadPerToken: 0.000000003625,
  },
  "deepseek-v4-pro": {
    inputPerToken: 0.000000435,
    outputPerToken: 0.00000087,
    cacheReadPerToken: 0.000000003625,
  },
  "deepseek-v4-auto": {
    inputPerToken: 0.000000435,
    outputPerToken: 0.00000087,
    cacheReadPerToken: 0.000000003625,
  },
  "deepseek/deepseek-v4-flash": {
    inputPerToken: 0.00000014,
    outputPerToken: 0.00000028,
    cacheReadPerToken: 0.0000000028,
  },
  "deepseek-v4-flash": {
    inputPerToken: 0.00000014,
    outputPerToken: 0.00000028,
    cacheReadPerToken: 0.0000000028,
  },
};

// Geographic profiles have their own rates. Bare ids and global profiles
// keep the base price. Receipts take precedence for account-specific rates.
const bedrockGeoRates: Readonly<Record<string, ModelPricing>> = {
  "opus-5-6": rates(4.4, 22, 0.22, 5.5),
  "opus-5-5": rates(4.4, 22, 0.22, 5.5),
  "sonnet-5-6": rates(2.2, 11, 0.11, 2.75),
  "fable-5-2": rates(8.8, 44, 0.22, 11),
  "fable-5-1": rates(11, 55, 0.275, 13.75),
  "haiku-4-5-20251001-v1:0": rates(1.1, 5.5, 0.11, 1.375),
};

export function normalizePricingModel(model: string): string {
  let normalized = model.trim()
    .replace(/^bedrock-openai-us-gov-(?:east|west)-1\//, "us-gov.")
    .replace(/^(?:amazon-bedrock|bedrock|bedrock-openai-[a-z0-9-]+|openai-codex|gemini)\//, "")
    .replace(/^(gpt-(?:6[^/]+|5\.6-terra))-bedrock$/, "openai.$1");
  normalized = normalized.endsWith(":nitro")
    ? normalized.slice(0, -":nitro".length)
    : normalized;
  while (true) {
    if (Object.hasOwn(modelPricingTable, normalized)) return normalized;
    const before = normalized;
    for (const prefix of [
      "camel/",
      "camelai-openrouter/",
      "openrouter/",
      "openai/",
      "openai.",
    ]) {
      if (normalized.startsWith(prefix)) {
        normalized = normalized.slice(prefix.length);
      }
    }
    if (normalized === before) return normalized;
  }
}

export function lookupPricing(model: string, atMs?: number): ModelPricing {
  return lookupPricingOrNull(model, atMs) ?? modelPricingTable[SONNET_FALLBACK_MODEL];
}

/**
 * Resolve pricing only when the model is explicitly known. Unlike
 * `lookupPricing`, this helper never applies the compatibility Sonnet fallback
 * and is therefore safe to use as an accounting authority for hard limits.
 */
export function lookupPricingOrNull(model: string, atMs?: number): ModelPricing | null {
  const normalized = normalizePricingModel(model);
  if (normalized.includes("gemini-3.8-flash")) {
    return geminiFlash38Discounted(atMs) ? GEMINI_FLASH_38_PROMO : GEMINI_FLASH_38_STANDARD;
  }
  // Gemini 4 charges for cache writes from January 12. Only bill tokens
  // reported as cache creations, never infer a write from ordinary input.
  if (/^(?:google\/)?gemini-(?:4-(?:neon|carbon|hydrogen)|helium)$/.test(normalized)) {
    const price = modelPricingTable[normalized.startsWith("google/") ? normalized : `google/${normalized}`];
    return (atMs ?? Date.now()) >= Date.UTC(2027, 0, 12)
      ? { ...price, cacheCreationPerToken: price.inputPerToken * 1.25 }
      : price;
  }
  if (Object.hasOwn(modelPricingTable, normalized)) return modelPricingTable[normalized];

  // Match current versions before older family-level fallbacks.
  const geo = /^(?:us|eu|in|jp|au|us-gov)\.anthropic\.claude-(.+)$/.exec(normalized);
  if (geo && Object.hasOwn(bedrockGeoRates, geo[1])) return bedrockGeoRates[geo[1]];
  const claude = /^(?:global\.)?(?:anthropic[./])?(?:claude-)?(opus-5[.-]6|sonnet-5[.-]6|fable-5[.-]2)$/.exec(normalized);
  if (claude) return modelPricingTable[`claude-${claude[1].replace(".", "-")}`];
  if (normalized.startsWith("gpt-6.3-astra-")) return modelPricingTable["gpt-6.3-astra"];
  if (normalized.startsWith("gpt-6.2-sol-")) return modelPricingTable["gpt-6.2-sol"];
  if (normalized.startsWith("gemini-") && Object.hasOwn(modelPricingTable, `google/${normalized}`)) {
    return modelPricingTable[`google/${normalized}`];
  }
  if (normalized === "deepseek-v4.1-flash-1214") return modelPricingTable["deepseek/deepseek-v4.1-flash-1214"];
  if (normalized === "deepseek-v4.1-flash-1017") return modelPricingTable["deepseek/deepseek-v4.1-flash-1017"];
  if (normalized === "kimi-k3.1-pro" || normalized === "kimi-k3.2-flash") return modelPricingTable[`moonshotai/${normalized}`];
  if (normalized === "glm-5.4") return modelPricingTable["z-ai/glm-5.4"];

  if (normalized.startsWith("gpt-5.6-terra")) {
    return modelPricingTable["gpt-5.6-terra"];
  }
  if (normalized.startsWith("gpt-6.1-terra")) {
    return modelPricingTable["gpt-6.1-terra"];
  }
  if (normalized.startsWith("gpt-6.1-sol")) {
    return modelPricingTable["gpt-6.1-sol"];
  }
  if (normalized.startsWith("gpt-6-sol")) {
    return modelPricingTable["gpt-6-sol"];
  }
  if (normalized.startsWith("gpt-6-luna")) {
    return modelPricingTable["gpt-6-luna"];
  }
  if (normalized.startsWith("gpt-5.6-luna")) {
    return modelPricingTable["gpt-5.6-luna"];
  }
  if (normalized.startsWith("gpt-5.6-sol") || normalized === "gpt-5.6") {
    return modelPricingTable["gpt-5.6-sol"];
  }
  if (normalized.startsWith("gpt-5.5")) return modelPricingTable["gpt-5.5"];
  if (normalized.startsWith("gpt-5.4")) {
    return modelPricingTable["gpt-5.6-terra"];
  }
  if (
    normalized.includes("claude-fable-5.1") ||
    normalized.includes("claude-fable-5-1")
  ) {
    return modelPricingTable["claude-fable-5-1"];
  }
  if (
    normalized.includes("claude-opus-5.5") ||
    normalized.includes("claude-opus-5-5")
  ) {
    return modelPricingTable["claude-opus-5-5"];
  }
  if (normalized.includes("claude-fable-5")) {
    return modelPricingTable["claude-fable-5"];
  }
  if (
    normalized.includes("claude-sonnet-5.5") ||
    normalized.includes("claude-sonnet-5-5")
  ) {
    return modelPricingTable["claude-sonnet-5-5"];
  }
  if (normalized.includes("claude-sonnet-5")) {
    return modelPricingTable["claude-sonnet-5"];
  }
  if (normalized.includes("claude-opus-5")) {
    return modelPricingTable["claude-opus-5"];
  }
  if (
    normalized.includes("claude-opus-4.8") ||
    normalized.includes("claude-opus-4-8")
  ) {
    return modelPricingTable["claude-opus-4-8"];
  }
  if (
    normalized.includes("claude-opus-4.7") ||
    normalized.includes("claude-opus-4-7")
  ) {
    return modelPricingTable["claude-opus-4-7"];
  }
  if (
    normalized.includes("claude-opus-4.6") ||
    normalized.includes("claude-opus-4-6")
  ) {
    return modelPricingTable["claude-opus-4-6"];
  }
  if (
    normalized.includes("claude-sonnet-4.6") ||
    normalized.includes("claude-sonnet-4-6")
  ) {
    return modelPricingTable["claude-sonnet-4-6"];
  }
  if (normalized.includes("kimi-k3")) {
    return modelPricingTable["moonshotai/kimi-k3"];
  }
  if (normalized.includes("kimi-k2.7-code")) {
    return modelPricingTable["moonshotai/kimi-k2.7-code"];
  }
  if (normalized.includes("kimi-k2.6") || normalized.includes("kimi-latest")) {
    return modelPricingTable["~moonshotai/kimi-latest"];
  }
  if (normalized.includes("grok-4.7")) return modelPricingTable["x-ai/grok-4.7"];
  if (normalized.includes("grok-4.5")) return modelPricingTable["x-ai/grok-4.5"];
  if (normalized.includes("grok-4.3")) return modelPricingTable["x-ai/grok-4.5"];
  if (normalized.includes("glm-5.3-flash")) {
    return modelPricingTable["z-ai/glm-5.3-flash"];
  }
  if (normalized.includes("glm-5.3")) return modelPricingTable["z-ai/glm-5.3"];
  if (normalized.includes("glm-5.2")) return modelPricingTable["z-ai/glm-5.2"];
  if (normalized.includes("deepseek-v4-auto")) {
    return modelPricingTable["deepseek-v4-auto"];
  }
  if (normalized.includes("deepseek-v4.1-flash")) {
    return modelPricingTable["deepseek/deepseek-v4.1-flash"];
  }
  if (normalized.includes("deepseek-v4-pro")) {
    return modelPricingTable["deepseek/deepseek-v4-pro"];
  }
  if (normalized.includes("deepseek-v4-flash")) {
    return modelPricingTable["deepseek/deepseek-v4-flash"];
  }
  if (
    normalized.includes("claude-haiku-5.5") ||
    normalized.includes("claude-haiku-5-5")
  ) {
    return modelPricingTable["claude-haiku-5-5"];
  }
  if (
    normalized.includes("claude-haiku-4.5") ||
    normalized.includes("claude-haiku-4-5")
  ) {
    return modelPricingTable["anthropic/claude-haiku-4.5"];
  }
  if (normalized.includes("gemini-3.5-flash")) {
    return modelPricingTable["google/gemini-3.5-flash"];
  }
  if (normalized.includes("gemini-3.1-pro-preview")) {
    return modelPricingTable["google/gemini-3.1-pro-preview"];
  }
  if (normalized.includes("gemini-3-flash-preview")) {
    return modelPricingTable["google/gemini-3-flash-preview"];
  }
  return null;
}

export function calculateUsageCostUsd(usage: UsageTokens): number {
  const basePricing = lookupPricing(usage.model, usage.createdAtMs);
  const totalPromptTokens =
    Math.max(0, usage.inputTokens) +
    Math.max(0, usage.cacheCreationInputTokens) +
    Math.max(0, usage.cacheReadInputTokens);
  const pricing =
    basePricing.tiers
      ?.filter((tier) => totalPromptTokens > tier.inputTokensAbove)
      .sort((a, b) => b.inputTokensAbove - a.inputTokensAbove)[0] ??
    basePricing;
  return (
    Math.max(0, usage.inputTokens) * pricing.inputPerToken +
    Math.max(0, usage.outputTokens) * pricing.outputPerToken +
    Math.max(0, usage.cacheCreationInputTokens) *
      (pricing.cacheCreationPerToken ?? 0) +
    Math.max(0, usage.cacheReadInputTokens) * (pricing.cacheReadPerToken ?? 0)
  );
}

export function calculateEffectiveUsageCostUsd(usage: UsageTokens): number {
  if (
    usage.reportedCostUsd !== null &&
    usage.reportedCostUsd !== undefined &&
    usage.reportedCostUsd > 0
  ) {
    return usage.reportedCostUsd;
  }
  if (
    usage.upstreamInferenceCostUsd !== null &&
    usage.upstreamInferenceCostUsd !== undefined &&
    usage.upstreamInferenceCostUsd > 0
  ) {
    return usage.upstreamInferenceCostUsd;
  }
  return calculateUsageCostUsd(usage);
}
