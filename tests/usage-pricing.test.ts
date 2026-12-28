import { describe, expect, it } from "vitest";
import {
  calculateEffectiveUsageCostUsd,
  calculateUsageCostUsd,
  lookupPricing,
  lookupPricingOrNull,
} from "@/lib/usage-pricing";

describe("calculateEffectiveUsageCostUsd", () => {
  it("uses total reported cost instead of adding its upstream component", () => {
    expect(
      calculateEffectiveUsageCostUsd({
        model: "anthropic/claude-4.6-sonnet-20260217",
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        reportedCostUsd: 0.0012,
        upstreamInferenceCostUsd: 0.0048,
      }),
    ).toBeCloseTo(0.0012);
  });

  it("falls back to table pricing when reported cost is zero", () => {
    expect(
      calculateEffectiveUsageCostUsd({
        model: "anthropic/claude-4.6-sonnet-20260217",
        inputTokens: 0,
        outputTokens: 1000,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        reportedCostUsd: 0,
      }),
    ).toBeCloseTo(0.015);
  });
});

describe("calculateUsageCostUsd", () => {
  it.each([
    "deepseek-v4.1-flash-1017",
    "deepseek/deepseek-v4.1-flash-1017",
    "deepseek/deepseek-v4.1-flash-1017:nitro",
    "openrouter/deepseek/deepseek-v4.1-flash-1017",
    "openrouter/deepseek/deepseek-v4.1-flash-1017:nitro",
  ])("prices the dated camelCode model %s", (model) => {
    expect(lookupPricingOrNull(model)).toEqual({
      inputPerToken: 0.00000015,
      outputPerToken: 0.0000006,
      cacheReadPerToken: 0.000000003,
    });
    expect(calculateUsageCostUsd({ model, inputTokens: 1_000_000, outputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000, cacheCreationInputTokens: 0 })).toBeCloseTo(0.753);
  });

  it.each(["azure/deepseek-v4.1-flash", "deepseek-v4.1-flash"])("prices camelCode on Azure as %s", (model) => {
    expect(lookupPricingOrNull(model)).toEqual({
      inputPerToken: 0.0000003,
      outputPerToken: 0.0000012,
      cacheReadPerToken: 0.000000006,
    });
    expect(calculateUsageCostUsd({ model, inputTokens: 1_000_000, outputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000, cacheCreationInputTokens: 0 })).toBeCloseTo(1.506);
  });

  it.each(["azure/gpt-6.1-terra", "gpt-6.1-terra"])("prices Azure Terra usage as %s", (model) => {
    const usage = { model, outputTokens: 100, cacheReadInputTokens: 100, cacheCreationInputTokens: 100 };
    expect(lookupPricingOrNull(model)).toMatchObject({ inputPerToken: 0.000001, outputPerToken: 0.000005, cacheReadPerToken: 0.00000005, cacheCreationPerToken: 0.00000125 });
    expect(calculateUsageCostUsd({ ...usage, inputTokens: 100 })).toBeCloseTo(0.00073, 8);
    expect(calculateUsageCostUsd({ ...usage, inputTokens: 300_000 })).toBeCloseTo(0.60101, 8);
  });

  it.each(["azure/gpt-6.2-sol", "gpt-6.2-sol"])("prices Azure Sol usage as %s", (model) => {
    const usage = { model, outputTokens: 100, cacheReadInputTokens: 100, cacheCreationInputTokens: 100 };
    expect(lookupPricingOrNull(model)).toMatchObject({ inputPerToken: 0.000002, outputPerToken: 0.00001 });
    expect(calculateUsageCostUsd({ ...usage, inputTokens: 100 })).toBeCloseTo(0.00146, 8);
    expect(calculateUsageCostUsd({ ...usage, inputTokens: 300_000 })).toBeCloseTo(1.20202, 8);
  });

  it("keeps strict lookup separate from the legacy Sonnet fallback", () => {
    expect(lookupPricingOrNull("camel/anthropic/claude-sonnet-5:nitro")).toEqual(
      lookupPricing("claude-sonnet-5"),
    );
    expect(lookupPricingOrNull("operator/private-model-v9")).toBeNull();
    expect(lookupPricing("operator/private-model-v9")).toBe(
      lookupPricing("claude-sonnet-5-5"),
    );
  });

  it("prices Sonnet 5.5 with the current cached input discount", () => {
    for (const id of [
      "claude-sonnet-5-5",
      "anthropic/claude-sonnet-5.5",
      "anthropic/claude-sonnet-5.5:nitro",
      "anthropic.claude-sonnet-5-5",
      "us.anthropic.claude-sonnet-5-5",
    ]) {
      expect(lookupPricingOrNull(id)).toEqual(lookupPricing("claude-sonnet-5-5"));
    }
    expect(lookupPricing("claude-sonnet-5-5").cacheReadPerToken).toBeCloseTo(0.1e-6, 12);
  });

  it("prices Haiku 5.5 on every provider id with its long-context tier", () => {
    for (const id of [
      "claude-haiku-5-5",
      "anthropic/claude-haiku-5.5",
      "anthropic/claude-haiku-5.5:nitro",
      "anthropic.claude-haiku-5-5",
      "global.anthropic.claude-haiku-5-5",
    ]) {
      const pricing = lookupPricingOrNull(id);
      expect(pricing?.inputPerToken).toBeCloseTo(0.1e-6, 12);
      expect(pricing?.outputPerToken).toBeCloseTo(0.5e-6, 12);
      expect(pricing?.cacheCreationPerToken).toBeCloseTo(0.125e-6, 12);
      expect(pricing?.cacheReadPerToken).toBeCloseTo(0.01e-6, 12);
      expect(pricing?.tiers?.[0].inputTokensAbove).toBe(100_000);
    }
  });

  it("prices global Bedrock profiles at the base price", () => {
    for (const [profile, bare] of [
      ["global.anthropic.claude-opus-5-5", "anthropic.claude-opus-5-5"],
      ["global.anthropic.claude-sonnet-5-5", "anthropic.claude-sonnet-5-5"],
      ["global.anthropic.claude-haiku-5-5", "anthropic.claude-haiku-5-5"],
      ["global.anthropic.claude-fable-5-1", "anthropic.claude-fable-5-1"],
    ]) {
      expect(lookupPricingOrNull(profile)).not.toBeNull();
      expect(lookupPricingOrNull(profile)).toEqual(lookupPricingOrNull(bare));
    }
  });

  it("prices GLM 5.3 aliases while retaining historical GLM 5.2 pricing", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 1_000_000,
    };

    for (const model of ["glm-5.3", "z-ai/glm-5.3", "camel/z-ai/glm-5.3:nitro"]) {
      expect(lookupPricingOrNull(model)).toEqual({
        inputPerToken: expect.closeTo(0.00000045, 15),
        outputPerToken: 0.000002,
        cacheReadPerToken: 0,
      });
      expect(calculateUsageCostUsd({ ...usage, model })).toBeCloseTo(2.45);
    }
    expect(calculateUsageCostUsd({ ...usage, model: "z-ai/glm-5.2" })).toBeCloseTo(5.5);
  });

  it("prices GPT-5.6 aliases and long prompts", () => {
    expect(lookupPricing("openai/gpt-5.6-terra")).toMatchObject({
      inputPerToken: 0.000002,
      outputPerToken: 0.000012,
    });
    expect(lookupPricing("openai/gpt-5.6-luna")).toMatchObject({
      inputPerToken: 0.0000002,
      outputPerToken: 0.0000012,
      cacheReadPerToken: 0.00000002,
    });
    expect(lookupPricing("openai/gpt-5.6-luna:nitro")).toBe(
      lookupPricing("gpt-5.6-luna"),
    );
    // The runtime's free tier.
    expect(lookupPricingOrNull("openai/gpt-6-luna")).toMatchObject({
      inputPerToken: 0.0000001,
      outputPerToken: 0.0000005,
      cacheReadPerToken: 0.00000001,
    });
    expect(lookupPricing("gpt-5.6")).toBe(lookupPricing("gpt-5.6-sol"));
    expect(lookupPricingOrNull("openai.gpt-5.6-sol")).toBe(
      lookupPricing("gpt-5.6-sol"),
    );
    expect(lookupPricingOrNull("openai.gpt-5.6-terra")?.inputPerToken).toBeCloseTo(2.2e-6, 12);
    expect(
      calculateUsageCostUsd({
        model: "gpt-5.6-sol",
        inputTokens: 272_001,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      }),
    ).toBeCloseTo(2.72001);
  });

  it("calculates Fable 5 pricing and hosted prefixes", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
    };

    expect(
      calculateUsageCostUsd({ ...usage, model: "claude-fable-5" }),
    ).toBeCloseTo(73.5);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "anthropic/claude-fable-5",
      }),
    ).toBeCloseTo(73.5);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "camel/anthropic/claude-fable-5:nitro",
      }),
    ).toBeCloseTo(73.5);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "openrouter/anthropic/claude-fable-5",
      }),
    ).toBeCloseTo(73.5);
  });

  it("calculates current Opus 5 pricing across provider spellings", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
    };

    expect(
      calculateUsageCostUsd({ ...usage, model: "claude-opus-5" }),
    ).toBeCloseTo(36.75);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "camel/anthropic/claude-opus-5",
      }),
    ).toBeCloseTo(36.75);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "anthropic.claude-opus-5",
      }),
    ).toBeCloseTo(36.75);
  });

  it("retains historical Opus 4.8 pricing", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
    };

    expect(
      calculateUsageCostUsd({ ...usage, model: "claude-opus-4-8" }),
    ).toBeCloseTo(36.75);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "camel/anthropic/claude-opus-4.8",
      }),
    ).toBeCloseTo(36.75);
  });

  it("calculates Gemini 3.5 Flash fallback pricing exactly from OpenRouter meters", () => {
    expect(
      calculateUsageCostUsd({
        model: "google/gemini-3.5-flash",
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheCreationInputTokens: 1_000_000,
        cacheReadInputTokens: 1_000_000,
      }),
    ).toBeCloseTo(10.733333333333333);
  });

  it("normalizes prefixed Gemini 3.5 Flash model strings to the same pricing", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
    };

    expect(
      calculateUsageCostUsd({ ...usage, model: "gemini-3.5-flash" }),
    ).toBeCloseTo(10.733333333333333);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "camel/google/gemini-3.5-flash",
      }),
    ).toBeCloseTo(10.733333333333333);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "openrouter/google/gemini-3.5-flash",
      }),
    ).toBeCloseTo(10.733333333333333);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "camelai-openrouter/google/gemini-3.5-flash",
      }),
    ).toBeCloseTo(10.733333333333333);
  });

  it("keeps historical Gemini 3.1 Pro Preview pricing available", () => {
    expect(
      calculateUsageCostUsd({
        model: "google/gemini-3.1-pro-preview",
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheCreationInputTokens: 1_000_000,
        cacheReadInputTokens: 1_000_000,
      }),
    ).toBeCloseTo(14.575);
  });

  it("calculates Kimi K2.7 Code pricing and hosted prefixes", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
    };

    expect(
      calculateUsageCostUsd({ ...usage, model: "kimi-k2.7-code" }),
    ).toBeCloseTo(4.39);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "moonshotai/kimi-k2.7-code",
      }),
    ).toBeCloseTo(4.39);
    expect(
      calculateUsageCostUsd({
        ...usage,
        model: "camelai-openrouter/moonshotai/kimi-k2.7-code:nitro",
      }),
    ).toBeCloseTo(4.39);
  });

  it("keeps historical Kimi K2.6 and latest pricing available", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheCreationInputTokens: 1_000_000,
      cacheReadInputTokens: 1_000_000,
    };

    expect(
      calculateUsageCostUsd({ ...usage, model: "moonshotai/kimi-k2.6" }),
    ).toBeCloseTo(5.3998);
    expect(
      calculateUsageCostUsd({ ...usage, model: "~moonshotai/kimi-latest" }),
    ).toBeCloseTo(5.3998);
  });
});

describe("current model list pricing", () => {
  const perMillion = (model: string, at = Date.UTC(2026, 11, 28)) => {
    const pricing = lookupPricingOrNull(model, at);
    if (!pricing) return null;
    return {
      input: +(pricing.inputPerToken * 1e6).toFixed(6),
      output: +(pricing.outputPerToken * 1e6).toFixed(6),
      cacheRead: +((pricing.cacheReadPerToken ?? 0) * 1e6).toFixed(6),
      cacheWrite: +((pricing.cacheCreationPerToken ?? 0) * 1e6).toFixed(6),
    };
  };

  it.each([
    ["openai-codex/gpt-6.3-astra", 8, 40, 0.4, 10],
    ["openrouter/openai/gpt-6.2-sol:nitro", 2, 10, 0.1, 2.5],
    ["openai/gpt-6.1-terra", 1, 5, 0.05, 1.25],
    ["bedrock-openai-us-east-1/openai.gpt-6.3-astra", 8.8, 44, 0.44, 11],
    ["openai.gpt-5.6-terra", 2.2, 13.2, 0.22, 2.75],
    ["bedrock-openai-us-gov-west-1/openai.gpt-5.6-terra", 2.7, 16.2, 0.27, 3.375],
    ["us.anthropic.claude-opus-5-5", 4.4, 22, 0.22, 5.5],
    ["eu.anthropic.claude-opus-5-5", 4.4, 22, 0.22, 5.5],
    ["us.anthropic.claude-fable-5-1", 11, 55, 0.275, 13.75],
    ["openai.gpt-6.2-sol", 2.2, 11, 0.11, 2.75],
    ["gpt-6.1-terra-bedrock", 1.1, 5.5, 0.055, 1.375],
    ["gpt-6-luna-bedrock", 0.11, 0.55, 0.011, 0.1375],
    ["anthropic/claude-opus-5-6", 4, 20, 0.2, 5],
    ["openrouter/anthropic/claude-opus-5.6", 4, 20, 0.2, 5],
    ["amazon-bedrock/us.anthropic.claude-opus-5-6", 4.4, 22, 0.22, 5.5],
    ["amazon-bedrock/global.anthropic.claude-opus-5-6", 4, 20, 0.2, 5],
    ["amazon-bedrock/in.anthropic.claude-sonnet-5-6", 2.2, 11, 0.11, 2.75],
    ["anthropic/claude-sonnet-5.6:nitro", 2, 10, 0.1, 2.5],
    ["amazon-bedrock/eu.anthropic.claude-fable-5-2", 8.8, 44, 0.22, 11],
    ["openrouter/anthropic/claude-fable-5.2:nitro", 8, 40, 0.2, 10],
    ["google/gemini-4-neon", 3, 15, 0.15, 0],
    ["gemini/gemini-4-carbon", 4, 20, 0.2, 0],
    ["openrouter/google/gemini-4-hydrogen", 1.5, 7.5, 0.075, 0],
    ["gemini-helium", 1.5, 7.5, 0.075, 0],
    ["openrouter/deepseek/deepseek-v4.1-flash-1214", 0.02, 0.1, 0.018, 0],
    ["moonshotai/kimi-k3.1-pro:nitro", 0.3, 8, 0.15, 0],
    ["openrouter/moonshotai/kimi-k3.2-flash:nitro", 0.3, 1.2, 0.006, 0],
    ["openrouter/z-ai/glm-5.4:nitro", 1.4, 4.4, 0.26, 0],
  ] as const)("prices the exact route %s", (model, input, output, cacheRead, cacheWrite) => {
    expect(perMillion(model)).toEqual({ input, output, cacheRead, cacheWrite });
  });

  it.each([
    ["gpt-6.3-astra", 272_000, 8, 40, 16, 60],
    ["gpt-6.3-astra-bedrock", 272_000, 8.8, 44, 17.6, 66],
    ["claude-haiku-5-5", 100_000, 0.1, 0.5, 0.5, 2.5],
    ["x-ai/grok-4.7", 200_000, 2, 6, 4, 12],
  ] as const)("applies the %s tier above the prompt threshold, including cached input", (model, threshold, input, output, longInput, longOutput) => {
    const usage = { model, inputTokens: threshold, outputTokens: 1_000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
    expect(calculateUsageCostUsd(usage)).toBeCloseTo((threshold * input + 1_000 * output) / 1e6, 10);
    const cachedRead = lookupPricingOrNull(model)?.tiers?.[0].cacheReadPerToken;
    expect(cachedRead).toBeGreaterThan(0);
    expect(calculateUsageCostUsd({ ...usage, cacheReadInputTokens: 1 })).toBeCloseTo(
      (threshold * longInput + 1_000 * longOutput) / 1e6 + cachedRead!, 10,
    );
  });

  it("keeps the rate in effect at the usage timestamp when Flash's discount ends", () => {
    const cutoff = Date.UTC(2027, 0, 1);
    for (const model of ["google/gemini-3.8-flash", "gemini/gemini-3.8-flash", "openrouter/google/gemini-3.8-flash:nitro"]) {
      expect(perMillion(model, cutoff - 1)).toEqual({ input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.041667 });
      expect(perMillion(model, cutoff)).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0.083333 });
    }
  });

  it.each([
    ["google/gemini-4-neon", 3],
    ["gemini/gemini-4-carbon", 4],
    ["openrouter/google/gemini-4-hydrogen", 1.5],
    ["gemini-helium", 1.5],
  ] as const)("prices reported cache writes on %s from the January cutoff", (model, input) => {
    const cutoff = Date.UTC(2027, 0, 12);
    const usage = {
      model, inputTokens: 1_000_000, outputTokens: 0,
      cacheReadInputTokens: 1_000_000, cacheCreationInputTokens: 1_000_000,
    };
    expect(calculateUsageCostUsd({ ...usage, createdAtMs: cutoff - 1 })).toBeCloseTo(input * 1.05);
    expect(calculateUsageCostUsd({ ...usage, createdAtMs: cutoff })).toBeCloseTo(input * 2.3);
  });

  it("prices every spelling of each new model, not the Sonnet fallback", () => {
    const expected: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
      "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      "anthropic/claude-opus-5.5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      "openrouter/anthropic/claude-opus-5.5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      "anthropic.claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      "amazon-bedrock/us.anthropic.claude-opus-5-5": { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 5.5 },
      "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
      "camel/anthropic/claude-fable-5.1:nitro": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
      "anthropic.claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
      "gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      "openrouter/openai/gpt-6.1-sol:nitro": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      "openai/gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
      "moonshotai/kimi-k3": { input: 0.192, output: 15.9, cacheRead: 0.182, cacheWrite: 0 },
      "kimi-k3": { input: 0.192, output: 15.9, cacheRead: 0.182, cacheWrite: 0 },
      "x-ai/grok-4.7:nitro": { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
      "grok-4.7": { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0 },
      "z-ai/glm-5.3-flash": { input: 0.075, output: 0.25, cacheRead: 0.015, cacheWrite: 0 },
      "glm-5.3-flash": { input: 0.075, output: 0.25, cacheRead: 0.015, cacheWrite: 0 },
      "google/gemini-3.8-flash": { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.041667 },
      "gemini-3.8-flash": { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.041667 },
      "deepseek/deepseek-v4.1-flash": { input: 0.05, output: 0.24, cacheRead: 0.018, cacheWrite: 0 },
      "deepseek-v4.1-flash": { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
    };
    for (const [model, prices] of Object.entries(expected)) {
      expect(perMillion(model), model).toEqual(prices);
    }
  });

  it("keeps retired models on their historical prices", () => {
    expect(perMillion("claude-opus-5")).toEqual({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(perMillion("anthropic/claude-fable-5")).toEqual({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 });
    expect(perMillion("gpt-5.6-terra")?.input).toBe(2);
    expect(perMillion("openai/gpt-6-sol")?.cacheRead).toBe(0.2);
    expect(perMillion("moonshotai/kimi-k2.7-code")?.input).toBe(0.74);
    expect(perMillion("x-ai/grok-4.5")?.input).toBe(2);
    expect(perMillion("google/gemini-3.5-flash")?.input).toBe(1.5);
    expect(perMillion("deepseek/deepseek-v4-flash")?.input).toBe(0.14);
    expect(perMillion("z-ai/glm-5.2")?.input).toBe(1.2);
  });

  it("applies GPT-6.1 Sol's long-context tier", () => {
    const usage = { model: "gpt-6.1-sol", inputTokens: 300_000, outputTokens: 1_000_000, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
    expect(calculateUsageCostUsd(usage)).toBeCloseTo(300_000 * 0.000004 + 1_000_000 * 0.000015);
  });
});
