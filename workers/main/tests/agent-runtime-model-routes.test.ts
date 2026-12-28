import { describe, expect, it, vi } from "vitest";

import {
  CAMEL_CODE_COMPACT_THRESHOLD_TOKENS,
  CAMEL_CODE_CONTEXT_TOKENS,
  CAMEL_CODE_RUNTIME_MODEL,
  runtimeModelRoute,
  runtimeRunLimits,
  v2CompactThresholdTokens,
  v2RuntimeRouteTarget,
  v2WireKeyScope,
} from "../src/agent-runtime/model-routes";
import { CAMEL_CODE_LLM_MODEL } from "../../../src/lib/llm-provider-config";
import { encryptCredentials } from "../../../src/lib/integration-crypto";
import type { LlmModel } from "../../../src/types";
import { PiModelMapping } from "../src/pi-model-resolution";
import type { PiResolvedModelConfig } from "../src/chat-thread/pi-model-config";
import { resolveThreadRuntimeRoute, runtimeAgentModel, syncV2RouteKeyScope } from "../src/agent-runtime/run-gates";

const b64url = (value: unknown) => btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const CODEX_TOKEN = `${b64url({})}.${b64url({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })}.sig`;

function config(overrides: { model: Record<string, unknown>; billingSource?: "hosted" | "byok"; usageProvider: string; apiKey?: string }): PiResolvedModelConfig {
  return {
    apiKey: overrides.apiKey ?? "key",
    billingSource: overrides.billingSource ?? "byok",
    creditChargeable: overrides.billingSource === "hosted",
    usageProvider: overrides.usageProvider,
    provider: "anthropic",
    modelId: "m",
    model: overrides.model,
  } as unknown as PiResolvedModelConfig;
}

const GATEWAY = "https://gateway.ai.cloudflare.com/v1/acct/gw";
const org = { orgId: "org1" };

describe("provider and organization gates before a runtime request", () => {
  const context = { orgId: "org1", workspaceId: "ws1", threadId: "t1" } as Parameters<typeof resolveThreadRuntimeRoute>[1];
  async function fixture(model: LlmModel, provider?: string, config: Record<string, unknown> = {}) {
    const key = "fixture-integration-secret-for-model-routing";
    const credentials = provider === "bedrock" ? { bearer_token: "test-bedrock" } : { api_key: "test-key" };
    const record = provider && {
      provider, config: JSON.stringify(config),
      credentials_encrypted: await encryptCredentials(credentials, key),
    };
    const stub = {
      getThread: async () => ({ model, workspace_id: "ws1" }),
      getModelPickerConfig: vi.fn().mockResolvedValue({ policy: { allow_camel_code: false } }),
      getInfo: async () => ({ billing_status: "inactive", billing_plan: "payg" }),
      getProviderContext: async () => ({ info: await stub.getInfo(), llmProviderConfig: record ?? null }),
      getFreshOpenAiSubscription: vi.fn().mockResolvedValue(null),
      getCreditChargeableSpendUsd: async () => 0,
      updateThreadModel: vi.fn(),
    };
    const env = {
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      INTEGRATION_SECRET_KEY: key,
      CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "token",
      ORG: { idFromName: (id: string) => id, get: () => stub },
    } as unknown as Parameters<typeof resolveThreadRuntimeRoute>[0];
    return { env, stub };
  }

  it.each([CAMEL_CODE_LLM_MODEL, "sonnet"] as const)("refuses disabled camelCode for stored %s before saving any fallback", async model => {
    const { env, stub } = await fixture(model);
    await expect(resolveThreadRuntimeRoute(env, context)).rejects.toMatchObject({ code: "no_route" });
    await expect(resolveThreadRuntimeRoute(env, context, { selectedModel: CAMEL_CODE_LLM_MODEL })).rejects.toMatchObject({ code: "no_route" });
    expect(stub.updateThreadModel).not.toHaveBeenCalled();
    stub.getModelPickerConfig.mockRejectedValue(new Error("Policy unavailable"));
    await expect(resolveThreadRuntimeRoute(env, context)).rejects.toThrow("Policy unavailable");
    expect(stub.updateThreadModel).not.toHaveBeenCalled();
  });

  it.each(["opus-5.6", "fable-5.2"] as const)("refuses unverified %s on a Bedrock key", async model => {
    const { env } = await fixture(model, "bedrock", { aws_region: "us-east-1" });
    await expect(resolveThreadRuntimeRoute(env, context)).rejects.toMatchObject({ code: "no_route" });
  });

  it.each([
    ["opus-5.5", "us-east-1", "us.anthropic.claude-opus-5-5"],
    ["opus-5.6", "us-east-1", "us.anthropic.claude-opus-5-6"],
    ["sonnet-5.6", "ap-south-1", "in.anthropic.claude-sonnet-5-6"],
    ["fable-5.2", "eu-west-1", "eu.anthropic.claude-fable-5-2"],
  ] as const)("routes authorized %s in %s via the Bedrock Claude scope", async (model, region, profile) => {
    const { env } = await fixture(model, "bedrock", { aws_region: region, verified_claude_models: [model] });
    const { route, config } = await resolveThreadRuntimeRoute(env, context);
    expect(config).toMatchObject({ usageProvider: "bedrock", billingSource: "byok", creditChargeable: false });
    expect(v2RuntimeRouteTarget(route!, context.orgId)).toEqual({
      model: `amazon-bedrock/${profile}`, keyScope: "org_org1.g2",
    });
  });

  it.each([
    ["us-west-2", 2.2, 13.2], ["us-gov-east-1", 2.7, 16.2],
  ] as const)("preserves the legacy Terra cap and the Mantle price for %s", async (region, input, output) => {
    const { env } = await fixture("gpt-5.6-terra-bedrock", "bedrock", { aws_region: region });
    const { config, route } = await resolveThreadRuntimeRoute(env, context);
    expect(config.model).toMatchObject({ contextWindow: 272_000, cost: { input, output } });
    expect(route).toMatchObject({ model: `bedrock-openai-${region}/openai.gpt-5.6-terra` });
  });

  it.each(["gpt-6.3-astra-bedrock", "gpt-6.2-sol-bedrock", "gpt-6.1-terra-bedrock", "gpt-6-luna-bedrock"] as const)(
    "keeps %s on the Bedrock key and refuses unsupported regions", async model => {
      const { env, stub } = await fixture(model, "bedrock", { aws_region: "us-east-1" });
      const { config, route } = await resolveThreadRuntimeRoute(env, context);
      expect(stub.getFreshOpenAiSubscription).not.toHaveBeenCalled();
      expect(config).toMatchObject({ usageProvider: "bedrock", billingSource: "byok", creditChargeable: false });
      expect(route).toEqual({ kind: "scope", keyScope: "org_org1", model: `bedrock-openai-us-east-1/openai.${model.slice(0, -8)}` });
      const west = await fixture(model, "bedrock", { aws_region: "us-west-2" });
      await expect(resolveThreadRuntimeRoute(west.env, context)).rejects.toMatchObject({ code: "no_route" });
      const wrongKey = await fixture(model, "openai");
      await expect(resolveThreadRuntimeRoute(wrongKey.env, context)).rejects.toMatchObject({ code: "no_route" });
    },
  );

  it.each([
    ["gemini-4-carbon", "gemini", "gemini/gemini-4-carbon"],
    ["gemini-4-neon", "gemini", "gemini/gemini-4-neon"],
    ["gpt-6.3-astra", "openai", "openai/gpt-6.3-astra"],
    ["deepseek-v4.1-flash-1214", "openrouter", "openrouter/deepseek/deepseek-v4.1-flash-1214"],
    ["sonnet-5.6", "anthropic", "anthropic/claude-sonnet-5-6"],
  ] as const)("keeps %s on its native %s key", async (model, provider, expected) => {
    const { env } = await fixture(model, provider);
    const { config, route } = await resolveThreadRuntimeRoute(env, context);
    expect(config).toMatchObject({ usageProvider: provider, billingSource: "byok", creditChargeable: false });
    expect(v2RuntimeRouteTarget(route!, context.orgId)).toEqual({ model: expected, keyScope: "org_org1" });
  });
});

describe("runtimeModelRoute", () => {
  it.each([true, false])("runs camelCode on GPT-6.1 Terra on the platform's Azure deployment (free tier: %s)", async (freeTier) => {
    const orgStub = {
      getModelPickerConfig: async () => ({}),
      getThread: async () => ({ model: "deepseek-v4-auto", workspace_id: "ws1" }),
      getInfo: async () => ({ billing_status: freeTier ? "inactive" : "active", billing_plan: "payg" }),
      getProviderContext: async () => ({ info: await orgStub.getInfo(), llmProviderConfig: null }),
    };
    const env = {
      CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "token",
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: { idFromName: (id: string) => id, get: () => orgStub },
    } as unknown as Parameters<typeof resolveThreadRuntimeRoute>[0];
    const context = { orgId: "org1", workspaceId: "ws1", threadId: "t1" } as Parameters<typeof resolveThreadRuntimeRoute>[1];
    const { config: resolved, route, threadModel } = await resolveThreadRuntimeRoute(env, context);
    // The legacy resolver config remains separate from the runtime route.
    expect(resolved.model.id).toBe("dynamic/luna-muse-fallback");
    expect(resolved.usageProvider).toBe("compat");
    expect(threadModel).toBe("deepseek-v4-auto");
    expect(resolved.creditChargeable).toBe(false);
    expect(route).toEqual({ kind: "scope", model: "azure/gpt-6.1-terra", keyScope: "hosted" });
    expect(runtimeAgentModel(context, route!, threadModel)).toMatchObject({ thinkingLevel: "low" });
    expect(runtimeAgentModel(context, route!, threadModel, "v2")).toMatchObject({ model: "azure/gpt-6.1-terra", thinkingLevel: "low" });
  });

  // camelCode's in-DO resolution is GPT-5.6 Luna over the gateway's
  // dynamic/luna-muse-fallback route, which has no context cap and a 272K
  // long-context price tier. That config is never a request: the in-DO loop is
  // gone (#137) and every camelCode thread, including one that falls back to
  // camelCode when its hosted credits run out, runs the capped runtime route.
  it.each([
    ["a camelCode thread", "deepseek-v4-auto", 1_000],
    ["a free-tier camelCode thread", "deepseek-v4-auto", 0],
    ["a hosted thread out of credits, falling back to camelCode", "sonnet", 0],
  ])("never sends %s at the in-DO route's uncapped context: every request stays within 262,144 input tokens", async (_name, storedModel, creditCents) => {
    const orgStub = {
      getModelPickerConfig: async () => ({}),
      getThread: async () => ({ model: storedModel, workspace_id: "ws1" }),
      getInfo: async () => ({
        billing_status: creditCents ? "active" : "inactive", billing_plan: "payg",
        billing_credit_purchase_total_cents: creditCents, billing_credit_grant_total_cents: 0,
      }),
      getProviderContext: async () => ({ info: await orgStub.getInfo(), llmProviderConfig: null }),
      getCreditChargeableSpendUsd: async () => 0,
      updateThreadModel: async () => true,
    };
    const env = {
      CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "token",
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: { idFromName: (id: string) => id, get: () => orgStub },
    } as unknown as Parameters<typeof resolveThreadRuntimeRoute>[0];
    const context = { orgId: "org1", workspaceId: "ws1", threadId: "t1" } as Parameters<typeof resolveThreadRuntimeRoute>[1];
    const { config: resolved, route, threadModel } = await resolveThreadRuntimeRoute(env, context);

    expect(threadModel).toBe(CAMEL_CODE_LLM_MODEL);
    expect(resolved.model.id).toBe("dynamic/luna-muse-fallback");
    expect(route).toEqual({ kind: "scope", model: CAMEL_CODE_RUNTIME_MODEL, keyScope: "hosted" });
    // v1 refuses any request above the cap; v2 compacts a round of tool results below it.
    expect(runtimeRunLimits(route!.model)).toEqual({ contextTokens: CAMEL_CODE_CONTEXT_TOKENS });
    expect(v2CompactThresholdTokens(route!.model)).toBe(CAMEL_CODE_COMPACT_THRESHOLD_TOKENS);
    expect(CAMEL_CODE_CONTEXT_TOKENS).toBe(262_144);
    expect(CAMEL_CODE_COMPACT_THRESHOLD_TOKENS).toBeLessThan(CAMEL_CODE_CONTEXT_TOKENS);
    // Both stay below Azure's and OpenAI's 272K long-context tier.
    expect(CAMEL_CODE_CONTEXT_TOKENS).toBeLessThan(272_000);
  });

  it("runs hosted models with the hosted key scope and their OpenRouter id", () => {
    expect(runtimeModelRoute(config({
      billingSource: "hosted", usageProvider: "openrouter",
      model: { provider: "cloudflare-ai-gateway", id: "anthropic/claude-sonnet-5.5:nitro", baseUrl: `${GATEWAY}/openrouter` },
    }), org)).toEqual({ kind: "scope", model: "openrouter/anthropic/claude-sonnet-5.5:nitro", keyScope: "hosted" });
  });

  it.each([
    ["sonnet-5.6", "openrouter/anthropic/claude-sonnet-5.6:nitro"],
    ["gpt-6.3-astra", "openrouter/openai/gpt-6.3-astra:nitro"],
    ["gpt-6.2-sol", "openrouter/openai/gpt-6.2-sol:nitro"],
    ["gpt-6.1-terra", "openrouter/openai/gpt-6.1-terra:nitro"],
    ["gemini-4-neon", "openrouter/google/gemini-4-neon"],
    ["gemini-4-carbon", "openrouter/google/gemini-4-carbon"],
    ["gemini-4-hydrogen", "openrouter/google/gemini-4-hydrogen"],
    ["gemini-helium", "openrouter/google/gemini-helium"],
    ["deepseek-v4.1-flash-1214", "openrouter/deepseek/deepseek-v4.1-flash-1214"],
    ["kimi-k3.1-pro", "openrouter/moonshotai/kimi-k3.1-pro:nitro"],
    ["kimi-k3.2-flash", "openrouter/moonshotai/kimi-k3.2-flash:nitro"],
    ["glm-5.4", "openrouter/z-ai/glm-5.4:nitro"],
    ["sonnet", "openrouter/anthropic/claude-sonnet-5.5:nitro"],
    ["opus-5.5", "openrouter/anthropic/claude-opus-5.5"],
    ["fable-5.1", "openrouter/anthropic/claude-fable-5.1:nitro"],
    ["haiku", "openrouter/anthropic/claude-haiku-5.5:nitro"],
    ["haiku-5.5", "openrouter/anthropic/claude-haiku-5.5:nitro"],
    ["gpt-6.1-sol", "openrouter/openai/gpt-6.1-sol:nitro"],
    ["gpt-6-luna", "openai/gpt-6-luna"],
    ["gemini-3.8-flash", "openrouter/google/gemini-3.8-flash"],
    ["deepseek-v4.1-flash", "openrouter/deepseek/deepseek-v4.1-flash"],
    ["kimi-k3", "openrouter/moonshotai/kimi-k3:nitro"],
    ["grok-4.7", "openrouter/x-ai/grok-4.7:nitro"],
    ["glm-5.3", "openrouter/z-ai/glm-5.3:nitro"],
    ["glm-5.3-flash", "openrouter/z-ai/glm-5.3-flash:nitro"],
  ])("runs hosted %s on the runtime as %s", (threadModel, runtimeModel) => {
    const { hostedModelId } = new PiModelMapping().resolvePiModelReference(threadModel);
    expect(runtimeModelRoute(config({
      billingSource: "hosted", usageProvider: "openrouter",
      model: { provider: "cloudflare-ai-gateway", id: hostedModelId, baseUrl: `${GATEWAY}/openrouter` },
    }), org)).toEqual({ kind: "scope", model: runtimeModel, keyScope: "hosted" });
  });

  it("runs the free tier as GPT-6 Luna, and no other dynamic route", () => {
    const free = config({ billingSource: "hosted", usageProvider: "compat", model: { provider: "cloudflare-ai-gateway", id: "dynamic/luna-muse-fallback", baseUrl: `${GATEWAY}/compat` } });
    expect(runtimeModelRoute(free, { ...org, freeTier: true })).toEqual({ kind: "scope", model: "openai/gpt-6-luna", keyScope: "hosted" });
    expect(runtimeModelRoute(free, org)).toBeNull();
  });

  it("runs BYOK models with the org's key scope", () => {
    const scope = "org_org1";
    expect(runtimeModelRoute(config({ usageProvider: "anthropic", model: { provider: "anthropic", id: "claude-opus-5-5", baseUrl: "https://api.anthropic.com" } }), org))
      .toEqual({ kind: "scope", model: "anthropic/claude-opus-5-5", keyScope: scope });
    expect(runtimeModelRoute(config({ usageProvider: "openai", model: { provider: "openai", id: "gpt-6.1-sol", baseUrl: "https://api.openai.com/v1" } }), org))
      .toEqual({ kind: "scope", model: "openai/gpt-6.1-sol", keyScope: scope });
    expect(runtimeModelRoute(config({ usageProvider: "openrouter", model: { provider: "anthropic", id: "anthropic/claude-sonnet-5.5:nitro", baseUrl: "https://openrouter.ai/api" } }), org))
      .toEqual({ kind: "scope", model: "openrouter/anthropic/claude-sonnet-5.5:nitro", keyScope: scope });
    expect(runtimeModelRoute(config({ usageProvider: "bedrock", model: { provider: "custom", api: "anthropic-messages", id: "anthropic.claude-sonnet-5-5", baseUrl: "https://bedrock-mantle.eu-west-1.api.aws/anthropic" } }), org))
      .toEqual({ kind: "scope", model: "amazon-bedrock/global.anthropic.claude-sonnet-5-5", keyScope: scope });
    expect(runtimeModelRoute(config({ usageProvider: "bedrock", model: { provider: "custom", api: "anthropic-messages", id: "anthropic.claude-opus-5-5", baseUrl: "https://bedrock-mantle.eu-west-1.api.aws/anthropic" } }), org))
      .toEqual({ kind: "scope", model: "amazon-bedrock/eu.anthropic.claude-opus-5-5", keyScope: scope });
  });

  // Each id is one the runtime's catalog (Pi 0.87.1) lists and Bedrock serves in that region (2026-09-28).
  it.each([
    ["us-east-1", "anthropic.claude-opus-5-5", "us.anthropic.claude-opus-5-5"],
    ["us-west-2", "anthropic.claude-fable-5-1", "us.anthropic.claude-fable-5-1"],
    ["us-east-1", "anthropic.claude-haiku-4-5", "us.anthropic.claude-haiku-4-5-20251001-v1:0"],
    ["eu-west-1", "anthropic.claude-opus-5-5", "eu.anthropic.claude-opus-5-5"],
    ["eu-central-1", "anthropic.claude-haiku-4-5", "eu.anthropic.claude-haiku-4-5-20251001-v1:0"],
    ["eu-west-1", "anthropic.claude-fable-5-1", "global.anthropic.claude-fable-5-1"],
    ["ap-northeast-1", "anthropic.claude-opus-5-5", "jp.anthropic.claude-opus-5-5"],
    ["ap-northeast-3", "anthropic.claude-haiku-4-5", "jp.anthropic.claude-haiku-4-5-20251001-v1:0"],
    ["ap-northeast-1", "anthropic.claude-fable-5-1", "global.anthropic.claude-fable-5-1"],
    ["ap-southeast-2", "anthropic.claude-opus-5-5", "au.anthropic.claude-opus-5-5"],
    ["ap-southeast-4", "anthropic.claude-haiku-4-5", "au.anthropic.claude-haiku-4-5-20251001-v1:0"],
    ["ap-southeast-1", "anthropic.claude-opus-5-5", "global.anthropic.claude-opus-5-5"],
    ["ap-south-1", "anthropic.claude-haiku-4-5", "global.anthropic.claude-haiku-4-5-20251001-v1:0"],
    ["ap-northeast-1", "anthropic.claude-sonnet-5-5", "global.anthropic.claude-sonnet-5-5"],
    ["us-east-1", "anthropic.claude-sonnet-5-5", "global.anthropic.claude-sonnet-5-5"],
    // Haiku 5.5 (Pi 1.1, the runtime's catalog since 0.6.0): global everywhere for now.
    ["us-east-1", "anthropic.claude-haiku-5-5", "global.anthropic.claude-haiku-5-5"],
    ["eu-west-1", "anthropic.claude-haiku-5-5", "global.anthropic.claude-haiku-5-5"],
    ["sa-east-1", "anthropic.claude-opus-5-5", "global.anthropic.claude-opus-5-5"],
    // GovCloud: its own `us-gov.` geography, never `us.` nor `global.` (neither is offered there).
    ["us-gov-west-1", "anthropic.claude-opus-5-5", "us-gov.anthropic.claude-opus-5-5"],
    ["us-gov-east-1", "anthropic.claude-sonnet-5-5", "us-gov.anthropic.claude-sonnet-5-5"],
    ["us-gov-west-1", "anthropic.claude-haiku-4-5", "us-gov.anthropic.claude-haiku-4-5-20251001-v1:0"],
    ["us-gov-west-1", "us-gov.anthropic.claude-opus-5-5", "us-gov.anthropic.claude-opus-5-5"],
  ])("runs Bedrock in %s: %s as %s", (region, id, profile) => {
    expect(runtimeModelRoute(config({ usageProvider: "bedrock", model: { provider: "custom", api: "anthropic-messages", id, baseUrl: `https://bedrock-mantle.${region}.api.aws/anthropic` } }), org))
      .toEqual({ kind: "scope", model: `amazon-bedrock/${profile}`, keyScope: "org_org1" });
  });

  it("sends the ChatGPT subscription through chiridion's Codex forwarder", () => {
    expect(runtimeModelRoute(config({ usageProvider: "openai", apiKey: CODEX_TOKEN, model: { provider: "openai-codex", id: "gpt-6-luna", baseUrl: "https://chatgpt.com/backend-api/codex" } }), org))
      .toEqual({ kind: "codex", model: "chiridion/openai-codex/gpt-6-luna" });
  });

  it.each(["openai-completions", "openai-responses", "anthropic-messages"])("runs a custom %s endpoint as the org scope's custom provider", (api) => {
    const custom = (headers?: Record<string, string | null>) => ({
      ...config({ usageProvider: "custom", model: { provider: "custom", api, id: "acme-70b", baseUrl: "https://llm.acme.example/v1" } }),
      headers,
    }) as PiResolvedModelConfig;
    expect(runtimeModelRoute(custom(), org)).toEqual({ kind: "scope", model: "custom/acme-70b", keyScope: "org_org1" });
    // Anthropic Messages behind Authorization: Bearer (the provider's `auth: "bearer"`).
    if (api === "anthropic-messages") {
      expect(runtimeModelRoute(custom({ "x-api-key": null, Authorization: "Bearer key" }), org)).toEqual({ kind: "scope", model: "custom/acme-70b", keyScope: "org_org1" });
    }
    // An OpenAI endpoint that takes x-api-key gets it as a header.
    if (api !== "anthropic-messages") {
      expect(runtimeModelRoute(custom({ Authorization: null, "x-api-key": "key" }), org)).toEqual({ kind: "scope", model: "custom/acme-70b", keyScope: "org_org1" });
    }
  });

  it("keeps custom endpoints the runtime cannot call on the in-DO loop", () => {
    const custom = (model: Record<string, unknown>, headers?: Record<string, string | null>) => ({
      ...config({ usageProvider: "custom", model: { provider: "custom", api: "openai-completions", id: "acme-70b", baseUrl: "https://llm.acme.example/v1", ...model } }),
      headers,
    }) as PiResolvedModelConfig;
    // Not https.
    expect(runtimeModelRoute(custom({ baseUrl: "http://llm.acme.example/v1" }), org)).toBeNull();
    // A model id the runtime refuses.
    expect(runtimeModelRoute(custom({ id: "acme 70b" }), org)).toBeNull();
    // Without a key, or not BYOK.
    expect(runtimeModelRoute(config({ usageProvider: "custom", apiKey: "", model: { provider: "custom", api: "openai-completions", id: "m", baseUrl: "https://llm.acme.example/v1" } }), org)).toBeNull();
    expect(runtimeModelRoute(config({ billingSource: "hosted", usageProvider: "custom", model: { provider: "custom", api: "openai-completions", id: "m", baseUrl: "https://llm.acme.example/v1" } }), org)).toBeNull();
  });

  it("runs Bedrock's OpenAI models as the org scope's provider for their bedrock-mantle region", () => {
    const { modelId, baseUrl } = new PiModelMapping().bedrockOpenAiModelConfig("gpt-5.6-terra", "us-west-2")!;
    expect(runtimeModelRoute(config({ usageProvider: "bedrock", model: { provider: "custom", api: "openai-responses", id: modelId, baseUrl } }), org))
      .toEqual({ kind: "scope", model: "bedrock-openai-us-west-2/openai.gpt-5.6-terra", keyScope: "org_org1" });
    // Not BYOK (no key): no route.
    expect(runtimeModelRoute(config({ usageProvider: "bedrock", apiKey: "", model: { provider: "custom", api: "openai-responses", id: modelId, baseUrl } }), org)).toBeNull();
    // Another address (the E2E replay stub): no route.
    expect(runtimeModelRoute(config({ usageProvider: "bedrock", model: { provider: "custom", api: "openai-responses", id: modelId, baseUrl: "http://127.0.0.1:8788" } }), org)).toBeNull();
  });
});

describe("v2 BYOK and Codex routing", () => {
  it("runs Bedrock Claude on v2 as its inference profile under its own scope, and every other route as before", () => {
    expect(v2RuntimeRouteTarget({ kind: "codex", model: "chiridion/openai-codex/gpt-6-luna" }, "org1"))
      .toEqual({ model: "openai-codex/gpt-6-luna", keyScope: "org_org1" });
    expect(v2RuntimeRouteTarget({ kind: "scope", model: "amazon-bedrock/us.anthropic.claude-opus-5-5", keyScope: "org_org1" }, "org1"))
      .toEqual({ model: "amazon-bedrock/us.anthropic.claude-opus-5-5", keyScope: "org_org1.g2" });
    expect(v2RuntimeRouteTarget({ kind: "scope", model: "amazon-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0", keyScope: "org_org1" }, "org1"))
      .toEqual({ model: "amazon-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0", keyScope: "org_org1.g2" });
    for (const model of ["bedrock-openai-us-east-1/gpt-5.6-terra", "anthropic/claude-opus-5-5", "openai/gpt-6.1-sol", "openrouter/anthropic/claude-sonnet-5.5:nitro", "custom/acme-70b"]) {
      expect(v2RuntimeRouteTarget({ kind: "scope", model, keyScope: "org_org1" }, "org1")).toEqual({ model, keyScope: "org_org1" });
    }
    expect(v2RuntimeRouteTarget({ kind: "scope", model: "azure/gpt-6.1-terra", keyScope: "hosted" }, "org1"))
      .toEqual({ model: "azure/gpt-6.1-terra", keyScope: "hosted" });
    expect(v2WireKeyScope("hosted")).toBeNull();
    expect(v2WireKeyScope("org_org1.g2")).toBe("org_org1.g2");
    expect(v2WireKeyScope("org_org1")).toBe("org_org1");
    expect(v2WireKeyScope(null)).toBeNull();
  });

  // The ids a us-east-1 Bedrock org's v2 agents run, each verified through camelRun v2 against
  // bedrock-runtime's Anthropic endpoint on 2026-12-01 (none is served by bedrock-mantle but Opus 5.5).
  it.each([
    ["us-east-1", "claude-opus-5-5", "us.anthropic.claude-opus-5-5"],
    ["us-east-1", "claude-sonnet-5-5", "global.anthropic.claude-sonnet-5-5"],
    ["us-east-1", "claude-haiku-5-5", "global.anthropic.claude-haiku-5-5"],
    ["us-east-1", "claude-fable-5-1", "us.anthropic.claude-fable-5-1"],
    ["eu-west-1", "claude-opus-5-5", "eu.anthropic.claude-opus-5-5"],
    ["eu-west-1", "claude-sonnet-5-5", "global.anthropic.claude-sonnet-5-5"],
    ["eu-west-1", "claude-fable-5-1", "global.anthropic.claude-fable-5-1"],
    ["ap-northeast-1", "claude-opus-5-5", "jp.anthropic.claude-opus-5-5"],
    ["ap-southeast-2", "claude-haiku-5-5", "global.anthropic.claude-haiku-5-5"],
  ])("gives a v2 agent in %s on %s the model %s", (region, picked, profile) => {
    const mapping = new PiModelMapping();
    const route = runtimeModelRoute(config({
      usageProvider: "bedrock",
      model: { provider: "custom", api: "anthropic-messages", id: mapping.bedrockClaudeModel(picked), baseUrl: mapping.bedrockAnthropicMessagesBaseUrl(region) },
    }), org);
    expect(route).not.toBeNull();
    expect(runtimeAgentModel({ orgId: "org1" } as never, route!, "opus-5.5" as never, "v2")).toMatchObject({
      model: `amazon-bedrock/${profile}`,
      keyScope: "org_org1.g2",
    });
    // v1 runs the same id on the org's scope.
    expect(runtimeAgentModel({ orgId: "org1", workspaceId: "w", threadId: "t" } as never, route!, "opus-5.5" as never, "v1")).toMatchObject({
      model: `amazon-bedrock/${profile}`,
      keyScope: "org_org1",
    });
  });

  it("syncs the scope each route's agent runs under before the run", async () => {
    const { encryptCredentials } = await import("../../../src/lib/integration-crypto");
    const secret = "test-integration-secret-key-for-route-sync";
    const data = new Map<string, string>();
    const kv = {
      get: async (key: string, type?: string) => (data.has(key) ? (type === "json" ? JSON.parse(data.get(key)!) : data.get(key)) : null),
      put: async (key: string, value: string) => { data.set(key, value); },
      delete: async (key: string) => { data.delete(key); },
    };
    const paths: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      paths.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      return Response.json({ ok: true });
    });
    try {
      const env = { APP_KV: kv, ORG: {}, INTEGRATION_SECRET_KEY: secret, AGENT_RUNTIME_V2_URL: "https://v2.test", AGENT_RUNTIME_V2_API_TOKEN: "t" } as never;
      const llmProviderRecord = { provider: "bedrock", credentials_encrypted: await encryptCredentials({ bearer_token: "k" }, secret), config: JSON.stringify({ aws_region: "us-east-1" }) };
      await syncV2RouteKeyScope(env, { orgId: "rs" } as never, { route: { kind: "scope", model: "amazon-bedrock/us.anthropic.claude-opus-5-5", keyScope: "org_rs" }, config: {} as never, llmProviderRecord });
      expect(paths).toEqual(["PUT /v2/key-scopes/org_rs.g2/providers/amazon-bedrock", "PUT /v2/key-scopes/org_rs.g2/providers/bedrock-openai-us-east-1"]);
      paths.length = 0;
      await syncV2RouteKeyScope(env, { orgId: "rs" } as never, { route: { kind: "scope", model: "bedrock-openai-us-east-1/openai.gpt-5.6-terra", keyScope: "org_rs" }, config: {} as never, llmProviderRecord });
      expect(paths).toEqual(["PUT /v2/key-scopes/org_rs/providers/amazon-bedrock", "PUT /v2/key-scopes/org_rs/providers/bedrock-openai-us-east-1"]);
    } finally {
      spy.mockRestore();
    }
  });
});
