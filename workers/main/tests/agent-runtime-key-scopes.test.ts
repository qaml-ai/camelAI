import { describe, expect, it, vi } from "vitest";

import { encryptCredentials } from "../../../src/lib/integration-crypto";
import { LLM_MODEL_OPTIONS, isAnthropicLlmModel } from "../../../src/lib/llm-provider-config";
import { BEDROCK_CLAUDE_MODEL_IDS } from "../src/bedrock-inference-profiles";
import { PiModelMapping } from "../src/pi-model-resolution";
import { runtimeModelRoute } from "../src/agent-runtime/model-routes";
import type { PiResolvedModelConfig } from "../src/chat-thread/pi-model-config";
import { customEndpointRunsOnRuntime, hostedModelHeaders, hostedScopeProviders, orgScopeProviders, selfhostOperatorEndpointOrigin, syncKeyScope, syncOrgKeyScope, syncV2OrgKeyScope, syncV2OrgKeyScopesOnProviderChange, type KeyScopeEnv } from "../src/agent-runtime/key-scopes";

const SECRET = "test-integration-secret-key-for-key-scope-tests";

function memoryKv() {
  const data = new Map<string, string>();
  return {
    data,
    kv: {
      get: async (key: string, type?: string) => {
        const value = data.get(key);
        if (value === undefined) return null;
        return type === "json" ? JSON.parse(value) : value;
      },
      put: async (key: string, value: string) => { data.set(key, value); },
      delete: async (key: string) => { data.delete(key); },
    } as unknown as KVNamespace,
  };
}

function fakeRuntime() {
  const calls: Array<{ method: string; path: string; body?: unknown; auth: string | null }> = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init?.headers).get("authorization") });
    return new Response(null, { status: 204 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

function env(kv: KVNamespace, extra: Record<string, string> = {}): KeyScopeEnv {
  return {
    AGENT_RUNTIME_URL: "https://runtime.test",
    AGENT_RUNTIME_API_TOKEN: "operator",
    APP_KV: kv,
    ORG: {} as DurableObjectNamespace,
    INTEGRATION_SECRET_KEY: SECRET,
    ...extra,
  };
}

const record = async (provider: string, creds: Record<string, string>, config: Record<string, unknown> = {}) => ({
  provider,
  credentials_encrypted: await encryptCredentials(creds, SECRET),
  config: JSON.stringify(config),
});

const LUNA = { contextWindow: 272_000, maxOutputTokens: 128_000, input: ["text", "image"], reasoning: true, pricing: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } };

describe("key scope providers", () => {
  it("builds the hosted scope from the AI Gateway config, or none without it", () => {
    const { kv } = memoryKv();
    expect(hostedScopeProviders(env(kv))).toBeNull();
    expect(hostedScopeProviders(env(kv, { CF_ACCOUNT_ID: "acct", CF_GATEWAY_NAME: "gw", AI_GATEWAY_AUTH_TOKEN: "gw-token" }))).toEqual({
      openrouter: {
        baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/openrouter",
        headers: expect.objectContaining({ "cf-aig-authorization": "Bearer gw-token", "HTTP-Referer": "https://camelai.dev" }),
      },
    });
  });

  it("gives hosted agents the thread's gateway metadata", () => {
    const headers = hostedModelHeaders({ orgId: "o1", workspaceId: "w1", threadId: "t1" });
    expect(JSON.parse(headers["cf-aig-metadata"])).toEqual({ uid: "o1:w1:t1", chiridion: { orgId: "o1", workspaceId: "w1", threadId: "t1" } });
  });

  it("builds an org scope from its BYOK settings", async () => {
    const { kv } = memoryKv();
    expect(await orgScopeProviders(env(kv), await record("gemini", { api_key: "  " }))).toEqual({ providers: {} });
    expect(await orgScopeProviders(env(kv), await record("anthropic", { api_key: "sk-ant" }))).toEqual({ providers: { anthropic: { apiKey: "sk-ant" } } });
    expect(await orgScopeProviders(env(kv), await record("openrouter", { api_key: "sk-or" }))).toMatchObject({ providers: { openrouter: { apiKey: "sk-or" } } });
    expect(await orgScopeProviders(env(kv), await record("custom", { api_key: "k" }))).toEqual({ providers: {}, modelProviders: {} });
    expect(await orgScopeProviders(env(kv), null)).toEqual({ providers: {} });
  });

  it("gives a Bedrock org its key and its OpenAI models over bedrock-mantle", async () => {
    const { kv } = memoryKv();
    expect(await orgScopeProviders(env(kv), await record("bedrock", { bearer_token: "bedrock-key" }, { aws_region: "us-west-2" }))).toEqual({
      providers: { "amazon-bedrock": { apiKey: "bedrock-key", baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com" } },
      modelProviders: {
        "bedrock-openai-us-west-2": {
          type: "openai-responses",
          baseUrl: "https://bedrock-mantle.us-west-2.api.aws/openai/v1",
          apiKey: "bedrock-key",
          headers: null,
          models: [{ id: "openai.gpt-5.6-terra", contextWindow: 272_000, maxOutputTokens: 128_000, input: ["text", "image"], reasoning: true, pricing: expect.any(Object) }],
        },
      },
    });
    // A region Bedrock serves no GPT from: its models come from the first region that does, as the in-DO loop calls them.
    const eu = await orgScopeProviders(env(kv), await record("bedrock", { bearer_token: "bedrock-key" }, { aws_region: "eu-west-1" }));
    expect(eu.providers).toEqual({ "amazon-bedrock": { apiKey: "bedrock-key", baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com" } });
    expect(Object.keys(eu.modelProviders ?? {})).toEqual(["bedrock-openai-us-east-1"]);
    // The route of a thread on Bedrock GPT names that provider's model.
    const { modelId, baseUrl } = new PiModelMapping().bedrockOpenAiModelConfig("gpt-5.6-terra", "eu-west-1")!;
    const route = runtimeModelRoute({
      apiKey: "bedrock-key", billingSource: "byok", creditChargeable: false, usageProvider: "bedrock", provider: "openai", modelId: "gpt-5.6-terra",
      model: { provider: "custom", api: "openai-responses", id: modelId, baseUrl },
    } as unknown as PiResolvedModelConfig, { orgId: "o" });
    expect(route).toEqual({ kind: "scope", model: "bedrock-openai-us-east-1/openai.gpt-5.6-terra", keyScope: "org_o" });
  });

  it("gives a custom endpoint with its own model id one model, looked up as the in-DO loop does", async () => {
    const { kv } = memoryKv();
    const custom = (api: string, extra: Record<string, string> = {}) =>
      record("custom", { api_key: "sk-acme" }, { custom_api: api, custom_base_url: "https://llm.acme.example/v1", custom_model_id: "acme-70b", ...extra });

    expect(await orgScopeProviders(env(kv), await custom("openai-completions"))).toEqual({
      providers: {},
      modelProviders: {
        custom: {
          type: "openai-completions",
          baseUrl: "https://llm.acme.example/v1",
          apiKey: "sk-acme",
          headers: null,
          models: [{ id: "acme-70b", ...LUNA }],
        },
      },
    });
    expect((await orgScopeProviders(env(kv), await custom("openai-responses"))).modelProviders?.custom)
      .toMatchObject({ type: "openai-responses", apiKey: "sk-acme", models: [{ id: "acme-70b", ...LUNA }] });
    // An OpenAI endpoint that takes x-api-key: that header, and no Authorization.
    expect((await orgScopeProviders(env(kv), await custom("openai-completions", { custom_auth_type: "x-api-key" }))).modelProviders?.custom)
      .toMatchObject({ apiKey: null, headers: { "x-api-key": "sk-acme" } });
    // Anthropic Messages with x-api-key, looked up as Sonnet.
    expect((await orgScopeProviders(env(kv), await custom("anthropic-messages", { custom_auth_type: "x-api-key" }))).modelProviders?.custom).toEqual({
      type: "anthropic-messages",
      baseUrl: "https://llm.acme.example/v1",
      apiKey: "sk-acme",
      headers: null,
      models: [{ id: "acme-70b", contextWindow: 1_000_000, maxOutputTokens: 128_000, input: ["text", "image"], reasoning: true, pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } }],
    });
  });

  it("has the runtime send an Anthropic Messages endpoint's key as Bearer unless the org chose x-api-key", async () => {
    const { kv } = memoryKv();
    const custom = (extra: Record<string, string>) =>
      record("custom", { api_key: "sk-acme" }, { custom_api: "anthropic-messages", custom_base_url: "https://llm.acme.example", ...extra });
    // Bearer is the in-DO loop's default for a custom endpoint.
    for (const extra of [{}, { custom_auth_type: "bearer" }]) {
      expect((await orgScopeProviders(env(kv), await custom(extra))).modelProviders?.custom)
        .toMatchObject({ type: "anthropic-messages", apiKey: "sk-acme", headers: null, auth: "bearer" });
    }
    expect((await orgScopeProviders(env(kv), await custom({ custom_auth_type: "x-api-key" }))).modelProviders?.custom)
      .not.toHaveProperty("auth");
  });

  it("has no model provider for a custom endpoint the runtime cannot call", async () => {
    const { kv } = memoryKv();
    const custom = (extra: Record<string, string>) =>
      record("custom", { api_key: "sk-acme" }, { custom_api: "openai-completions", custom_base_url: "https://llm.acme.example/v1", ...extra });
    expect(await orgScopeProviders(env(kv), await custom({ custom_base_url: "http://llm.acme.example/v1" }))).toEqual({ providers: {}, modelProviders: {} });
    expect(await orgScopeProviders(env(kv), await custom({ custom_model_id: "acme 70b" }))).toEqual({ providers: {}, modelProviders: {} });
  });

  it.each(["openai-completions", "openai-responses", "anthropic-messages"] as const)(
    "declares every model a thread on a custom %s endpoint can send",
    async (api) => {
      const { kv } = memoryKv();
      const scope = await orgScopeProviders(env(kv), await record("custom", { api_key: "sk-acme" }, {
        custom_api: api, custom_base_url: "https://llm.acme.example", custom_auth_type: "x-api-key",
      }));
      const declared = scope.modelProviders?.custom?.models.map((model) => model.id) ?? [];
      const mapping = new PiModelMapping();
      // Whatever model a thread has, the in-DO loop sends one of these ids to the endpoint.
      for (const { value } of LLM_MODEL_OPTIONS) {
        if (mapping.resolvePiModelReference(value).byokAllowed === false) continue;
        expect(declared).toContain(mapping.resolveCustomProviderModelReference(api, value, undefined).requestModelId);
      }
      expect(declared).toContain(api === "anthropic-messages" ? "claude-sonnet-5-5" : "gpt-6-luna");
    },
  );
});

describe("syncKeyScope", () => {
  it("keeps a failed v1 removal retryable and accepts a missing provider", async () => {
    const { kv } = memoryKv();
    const runtime = fakeRuntime();
    const keyScope = "org_v1_retry";
    await syncKeyScope(env(kv), keyScope, { providers: { google: { apiKey: "old" } } }, runtime.fetch);
    const next = { providers: { openrouter: { apiKey: "new" } } };
    let status = 500;
    const fetcher = vi.fn(async (url, init) => init?.method === "DELETE"
      ? new Response(null, { status })
      : runtime.fetch(url, init));
    await expect(syncKeyScope(env(kv), keyScope, next, fetcher)).rejects.toMatchObject({ status: 500 });
    status = 404;
    await syncKeyScope(env(kv), keyScope, next, fetcher);
    expect(fetcher.mock.calls.at(-1)?.[0]).toContain("/providers/google");
    fetcher.mockClear();
    await syncKeyScope(env(kv), keyScope, next, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("puts a scope once, rotates it without emptying it, and deletes it when the key is removed", async () => {
    const { kv } = memoryKv();
    const runtime = fakeRuntime();
    const e = env(kv);

    await syncKeyScope(e, "org_1", { providers: { anthropic: { apiKey: "sk-1" } } }, runtime.fetch);
    expect(runtime.calls).toEqual([{ method: "PUT", path: "/v1/key-scopes/org_1/providers/anthropic", body: { apiKey: "sk-1" }, auth: "Bearer operator" }]);

    // Unchanged: nothing sent.
    await syncKeyScope(e, "org_1", { providers: { anthropic: { apiKey: "sk-1" } } }, runtime.fetch);
    expect(runtime.calls).toHaveLength(1);

    // Switched provider: the new entry first, then the old one removed.
    await syncKeyScope(e, "org_1", { providers: { openai: { apiKey: "sk-oa" } } }, runtime.fetch);
    expect(runtime.calls.slice(1).map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/key-scopes/org_1/providers/openai",
      "DELETE /v1/key-scopes/org_1/providers/anthropic",
    ]);

    // Removed: the whole scope goes.
    await syncKeyScope(e, "org_1", { providers: {} }, runtime.fetch);
    expect(runtime.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/v1/key-scopes/org_1" });
  });

  it("puts model providers, skips them unchanged, and deletes them when no longer configured", async () => {
    const { kv, data } = memoryKv();
    const runtime = fakeRuntime();
    const e = env(kv);
    const custom = (baseUrl: string) => ({
      type: "openai-completions" as const, baseUrl, apiKey: "sk-acme", headers: null,
      models: [{ id: "acme-70b", contextWindow: 131_072 }],
    });

    await syncKeyScope(e, "org_mp", { providers: {}, modelProviders: { custom: custom("https://a.example/v1") } }, runtime.fetch);
    expect(runtime.calls).toEqual([{
      method: "PUT", path: "/v1/key-scopes/org_mp/model-providers/custom", body: custom("https://a.example/v1"), auth: "Bearer operator",
    }]);
    expect(JSON.parse(data.get("agent_runtime_key_scope:org_mp")!)).toMatchObject({ providers: [], modelProviders: ["custom"] });

    // Unchanged: nothing sent.
    await syncKeyScope(e, "org_mp", { providers: {}, modelProviders: { custom: custom("https://a.example/v1") } }, runtime.fetch);
    expect(runtime.calls).toHaveLength(1);

    // A new address is a changed fingerprint: put again.
    await syncKeyScope(e, "org_mp", { providers: {}, modelProviders: { custom: custom("https://b.example/v1") } }, runtime.fetch);
    expect(runtime.calls.slice(1).map((call) => `${call.method} ${call.path}`)).toEqual(["PUT /v1/key-scopes/org_mp/model-providers/custom"]);

    // Moved to Anthropic: its key first, then the custom endpoint removed.
    await syncKeyScope(e, "org_mp", { providers: { anthropic: { apiKey: "sk-ant" } }, modelProviders: {} }, runtime.fetch);
    expect(runtime.calls.slice(2).map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/key-scopes/org_mp/providers/anthropic",
      "DELETE /v1/key-scopes/org_mp/model-providers/custom",
    ]);
    expect(JSON.parse(data.get("agent_runtime_key_scope:org_mp")!)).toEqual({ fingerprint: expect.any(String), providers: ["anthropic"] });
  });

  it("prints a scope of keys only as before model providers, so existing scopes do not resync", async () => {
    const { kv, data } = memoryKv();
    const runtime = fakeRuntime();
    await syncKeyScope(env(kv), "org_same", { providers: { anthropic: { apiKey: "sk-1" } } }, runtime.fetch);
    const withEmpty = memoryKv();
    await syncKeyScope(env(withEmpty.kv), "org_same_empty", { providers: { anthropic: { apiKey: "sk-1" } }, modelProviders: {} }, runtime.fetch);
    expect(JSON.parse(withEmpty.data.get("agent_runtime_key_scope:org_same_empty")!).fingerprint)
      .toBe(JSON.parse(data.get("agent_runtime_key_scope:org_same")!).fingerprint);
  });

  it("skips KV for a scope this isolate just synced, until its providers change", async () => {
    const { kv, data } = memoryKv();
    const runtime = fakeRuntime();
    const e = env(kv);
    let reads = 0;
    const get = kv.get.bind(kv);
    (kv as { get: unknown }).get = (...args: Parameters<typeof get>) => { reads += 1; return get(...args); };

    await syncKeyScope(e, "org_memo", { providers: { anthropic: { apiKey: "sk-1" } } }, runtime.fetch);
    expect(reads).toBe(1);
    await syncKeyScope(e, "org_memo", { providers: { anthropic: { apiKey: "sk-1" } } }, runtime.fetch);
    expect(reads).toBe(1);
    expect(runtime.calls).toHaveLength(1);

    // A changed key misses the isolate's memory and syncs as before.
    await syncKeyScope(e, "org_memo", { providers: { anthropic: { apiKey: "sk-2" } } }, runtime.fetch);
    expect(reads).toBe(2);
    expect(runtime.calls).toHaveLength(2);
    expect(JSON.parse(data.get("agent_runtime_key_scope:org_memo")!)).toMatchObject({ providers: ["anthropic"] });
  });

  it("syncs an org scope from the record OrgDO hands it", async () => {
    const { kv } = memoryKv();
    const runtime = fakeRuntime();
    await syncOrgKeyScope(env(kv), "org9", {
      provider: "openai",
      credentials_encrypted: await encryptCredentials({ api_key: "sk-oa" }, SECRET),
      config: "{}",
    }, runtime.fetch);
    expect(runtime.calls).toMatchObject([{ method: "PUT", path: "/v1/key-scopes/org_org9/providers/openai", body: { apiKey: "sk-oa" } }]);
  });

  it("syncs a Bedrock org's key and its OpenAI model provider", async () => {
    const { kv } = memoryKv();
    const runtime = fakeRuntime();
    await syncOrgKeyScope(env(kv), "org10", await record("bedrock", { bearer_token: "bedrock-key" }, { aws_region: "us-east-2" }), runtime.fetch);
    expect(runtime.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "PUT /v1/key-scopes/org_org10/providers/amazon-bedrock",
      "PUT /v1/key-scopes/org_org10/model-providers/bedrock-openai-us-east-2",
    ]);
    expect(runtime.calls[1].body).toMatchObject({ type: "openai-responses", baseUrl: "https://bedrock-mantle.us-east-2.api.aws/openai/v1", apiKey: "bedrock-key" });
  });
});

describe("self-host key scopes", () => {
  const selfhost = (extra: Record<string, string>) => ({ CF_ACCOUNT_ID: "selfhost", CF_DISPATCH_NAMESPACE: "selfhost", ...extra });

  it("syncs every org's scope from the operator's provider (SELFHOST_AI_*), whatever the org stored", async () => {
    const { kv } = memoryKv();
    const runtime = fakeRuntime();
    const stored = await record("openai", { api_key: "sk-org-own" });
    await syncOrgKeyScope(env(kv, selfhost({ SELFHOST_AI_PROVIDER: "anthropic", SELFHOST_AI_API_KEY: "sk-ant-operator" })), "org11", stored, runtime.fetch);
    expect(runtime.calls).toMatchObject([
      { method: "PUT", path: "/v1/key-scopes/org_org11/providers/anthropic", body: { apiKey: "sk-ant-operator" } },
    ]);
  });

  it("declares a self-host custom endpoint on the private network over plain http, which the bundled runtime may call", async () => {
    const { kv } = memoryKv();
    const runtime = fakeRuntime();
    await syncOrgKeyScope(env(kv, selfhost({
      SELFHOST_AI_PROVIDER: "custom",
      SELFHOST_AI_API_KEY: "sk-vllm",
      SELFHOST_AI_BASE_URL: "http://10.1.2.3:8000/v1",
      SELFHOST_AI_MODEL: "qwen-coder",
      SELFHOST_AI_API: "openai-completions",
    })), "org12", null, runtime.fetch);
    expect(runtime.calls).toMatchObject([{ method: "PUT", path: "/v1/key-scopes/org_org12/model-providers/custom" }]);
    expect(runtime.calls[0].body).toMatchObject({ type: "openai-completions", baseUrl: "http://10.1.2.3:8000/v1", apiKey: "sk-vllm" });
    // Outside self-host, custom endpoints still need https.
    expect(await orgScopeProviders(env(kv), await record("custom", { api_key: "k" }, {
      custom_api: "openai-completions", custom_base_url: "http://10.1.2.3:8000/v1", custom_model_id: "qwen-coder",
    }))).toEqual({ providers: {}, modelProviders: {} });
  });

  it("routes an http custom endpoint to the runtime only when it is the operator's own (SELFHOST_AI_*)", () => {
    const config = (baseUrl: string) => ({
      model: { provider: "custom", api: "openai-completions", id: "qwen-coder", baseUrl },
      apiKey: "sk-vllm",
      billingSource: "byok",
      usageProvider: "custom",
      headers: { Authorization: "Bearer sk-vllm" },
    } as unknown as PiResolvedModelConfig);
    const operator = selfhostOperatorEndpointOrigin(selfhost({
      SELFHOST_AI_PROVIDER: "custom", SELFHOST_AI_API_KEY: "sk-vllm", SELFHOST_AI_BASE_URL: "http://10.1.2.3:8000/v1", SELFHOST_AI_MODEL: "qwen-coder",
    }) as never);
    expect(operator).toBe("http://10.1.2.3:8000");
    expect(runtimeModelRoute(config("http://10.1.2.3:8000/v1"), { orgId: "o1", operatorEndpointOrigin: operator }))
      .toEqual({ kind: "scope", model: "custom/qwen-coder", keyScope: "org_o1" });
    // Any other http endpoint (an org's own) is not the operator's.
    expect(runtimeModelRoute(config("http://10.9.9.9:8000/v1"), { orgId: "o1", operatorEndpointOrigin: operator })).toBeNull();
    expect(runtimeModelRoute(config("http://10.1.2.3:8000/v1"), { orgId: "o1" })).toBeNull();
    // Outside self-host there is no operator endpoint.
    expect(selfhostOperatorEndpointOrigin({ SELFHOST_AI_PROVIDER: "custom", SELFHOST_AI_BASE_URL: "http://10.1.2.3:8000/v1" } as never)).toBeNull();
  });

  it("refuses org-supplied endpoints on loopback, even over https, and keeps them to https on self-host", async () => {
    const { kv } = memoryKv();
    for (const baseUrl of ["https://127.0.0.1:8790/v1", "https://localhost/v1", "https://[::1]:3001/v1", "https://api.localhost/v1", "https://0.0.0.0/v1"]) {
      expect(customEndpointRunsOnRuntime("openai-completions", "bearer", baseUrl)).toBe(false);
    }
    expect(customEndpointRunsOnRuntime("openai-completions", "bearer", "https://llm.example.com/v1")).toBe(true);
    // An org's own settings on a self-host install without an operator provider: no plain http.
    expect(await orgScopeProviders(env(kv, selfhost({})), await record("custom", { api_key: "k" }, {
      custom_api: "openai-completions", custom_base_url: "http://10.1.2.3:8000/v1", custom_model_id: "qwen-coder",
    }))).toEqual({ providers: {}, modelProviders: {} });
    // The operator's own endpoint may be on loopback (a vLLM beside the app).
    expect(customEndpointRunsOnRuntime("openai-completions", "bearer", "http://127.0.0.1:8000/v1", "http://127.0.0.1:8000")).toBe(true);
  });
});

/** camelRun v2's key scopes as the sync leaves them: scope -> provider -> record. */
function fakeV2Runtime(onDelete?: (path: string) => Response | undefined) {
  const scopes = new Map<string, Map<string, Record<string, unknown>>>();
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, ...(body ? { body } : {}) });
    const failure = method === "DELETE" && onDelete?.(path);
    if (failure) return failure;
    const [, , , scope, , provider] = path.split("/").map(decodeURIComponent);
    if (method === "PUT" && provider) {
      if (!scopes.has(scope)) scopes.set(scope, new Map());
      scopes.get(scope)!.set(provider, body);
    } else if (method === "DELETE" && provider) {
      scopes.get(scope)?.delete(provider);
    } else if (method === "DELETE") {
      scopes.delete(scope);
    }
    return Response.json({ ok: true });
  });
  const providers = (scope: string) => [...(scopes.get(scope)?.keys() ?? [])].sort();
  return { scopes, calls, providers, restore: () => spy.mockRestore() };
}

const v2EnvOf = (kv: KVNamespace) => ({
  ...env(kv),
  AGENT_RUNTIME_V2_URL: "https://v2.runtime.test",
  AGENT_RUNTIME_V2_API_TOKEN: "v2-token",
}) as never;

/** What v2 is told about Bedrock's GPT: its catalog has no `bedrock-openai-<region>/…` id. */
const GPT_TERRA_V2 = { "openai.gpt-5.6-terra": { contextWindow: 272_000, maxTokens: 128_000, input: ["text", "image"], reasoning: true } };
const CLAUDE_1M = { contextWindow: 1_000_000, maxTokens: 128_000, input: ["text", "image"], reasoning: true };
const HAIKU_4_5 = { contextWindow: 200_000, maxTokens: 64_000, input: ["text", "image"], reasoning: true };
/** Bedrock Claude's declarations on `org_<id>.g2`, by the inference-profile ids of a region. */
const bedrockClaudeV2 = (geo: (id: string) => string) => ({
  [geo("anthropic.claude-opus-5-5")]: CLAUDE_1M,
  [geo("anthropic.claude-sonnet-5-6")]: CLAUDE_1M,
  [geo("anthropic.claude-sonnet-5-5")]: CLAUDE_1M,
  [geo("anthropic.claude-haiku-5-5")]: CLAUDE_1M,
  [geo("anthropic.claude-haiku-4-5-20251001-v1:0")]: HAIKU_4_5,
  [geo("anthropic.claude-fable-5-1")]: CLAUDE_1M,
});
const EU_WEST_1_CLAUDE = bedrockClaudeV2((id) => (/opus|haiku-4-5/.test(id) ? `eu.${id}` : `global.${id}`));

describe("syncV2OrgKeyScope", () => {
  it.each(["replace", "remove"])("retries a failed Gemini deletion on %s without losing the old key record", async action => {
    const { kv, data } = memoryKv();
    const org = `gemini_${action}`;
    const key = `agent_runtime_v2_key_scope:org_${org}`;
    let failures = 2;
    const runtime = fakeV2Runtime(() => failures-- > 0 ? new Response(null, { status: 500 }) : undefined);
    try {
      const sync = (rec: Awaited<ReturnType<typeof record>> | null) =>
        syncV2OrgKeyScopesOnProviderChange(v2EnvOf(kv), org, rec);
      await sync(await record("gemini", { api_key: "old" }));
      const next = action === "replace" ? await record("openrouter", { api_key: "new" }) : null;
      await expect(sync(next)).rejects.toMatchObject({ status: 500 });
      expect(JSON.parse(data.get(key)!).providers).toContain("gemini");
      await sync(next);
      expect(runtime.providers(`org_${org}`)).toEqual(next ? ["openrouter"] : []);
      expect(runtime.calls.filter(c => c.method === "DELETE")).toHaveLength(3);
      expect(data.has(key)).toBe(Boolean(next));
    } finally {
      runtime.restore();
    }
  });

  it("keeps a connected subscription across Gemini turns, rotations and removal until disconnect", async () => {
    const { kv, data } = memoryKv();
    const env = v2EnvOf(kv);
    const org = "gemini_with_subscription";
    const scope = `org_${org}`;
    const runtime = fakeV2Runtime();
    const codex = { credential: "fixture", accountId: "test", upstreamBase: "https://chatgpt.com/backend-api/codex", headers: {} };
    try {
      const gemini = await record("gemini", { api_key: "first" });
      await syncV2OrgKeyScope(env, org, gemini, codex);
      const snapshot = JSON.parse(data.get(`agent_runtime_v2_key_scope:${scope}`)!);
      expect(snapshot.fingerprint).not.toEqual(snapshot.byokFingerprint);
      runtime.calls.length = 0;
      await syncV2OrgKeyScope(env, org, gemini);
      await syncV2OrgKeyScope(env, org, gemini, codex);
      expect(runtime.calls).toEqual([]);
      const rotated = await record("gemini", { api_key: "rotated" });
      await syncV2OrgKeyScopesOnProviderChange(env, org, rotated);
      expect(runtime.providers(scope)).toEqual(["gemini", "openai-codex"]);
      await syncV2OrgKeyScopesOnProviderChange(env, org, null);
      expect(runtime.providers(scope)).toEqual(["openai-codex"]);
      await syncV2OrgKeyScopesOnProviderChange(env, org, null, { subscriptionChanged: true });
      expect(runtime.scopes.has(scope)).toBe(false);
    } finally {
      runtime.restore();
    }
  });

  it("revokes a disconnected subscription even when both caches only know about Gemini", async () => {
    const { kv } = memoryKv();
    const env = v2EnvOf(kv);
    const org = "stale_subscription";
    const scope = `org_${org}`;
    const runtime = fakeV2Runtime();
    try {
      const gemini = await record("gemini", { api_key: "current" });
      await syncV2OrgKeyScope(env, org, gemini);
      // Another isolate added a subscription. Its KV write isn't visible yet.
      runtime.scopes.get(scope)!.set("openai-codex", { apiKey: "revoked" });
      await syncV2OrgKeyScopesOnProviderChange(env, org, gemini, { subscriptionChanged: true });
      expect(runtime.providers(scope)).toEqual(["gemini"]);
      expect(runtime.calls.at(-1)).toMatchObject({
        method: "DELETE", path: `/v2/key-scopes/${scope}/providers/openai-codex`,
      });
    } finally {
      runtime.restore();
    }
  });

  it("declares only in-region GPTs and adds and removes verified Claude models with the key", async () => {
    const { kv } = memoryKv();
    const runtime = fakeV2Runtime();
    const org = "model_policy";
    const v2Env = v2EnvOf(kv);
    const sync = async (key: string, grants: string[]) => {
      const config = await record("bedrock", { bearer_token: key },
        { aws_region: "us-east-1", verified_claude_models: grants });
      await syncV2OrgKeyScopesOnProviderChange(v2Env, org, config);
      return runtime.scopes.get("org_model_policy.g2")!.get("amazon-bedrock")!.models;
    };
    try {
      const initial = await sync("fixture", []);
      expect(initial).toHaveProperty(["us.anthropic.claude-sonnet-5-6"]);
      expect(initial).not.toHaveProperty(["us.anthropic.claude-opus-5-6"]);
      expect(initial).not.toHaveProperty(["us.anthropic.claude-fable-5-2"]);
      const mantles = runtime.scopes.get("org_model_policy")!.get("bedrock-openai-us-east-1")!;
      expect(mantles.models).toEqual({
        ...GPT_TERRA_V2,
        ...Object.fromEntries(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"].map(id =>
          [`openai.${id}`, { contextWindow: 1_050_000, maxTokens: 128_000, input: ["text", "image"], reasoning: true }],
        )),
      });
      const approved = await sync("fixture", ["opus-5.6"]);
      expect(approved).toHaveProperty(["us.anthropic.claude-opus-5-6"]);
      expect(approved).not.toHaveProperty(["us.anthropic.claude-fable-5-2"]);
      const rotated = await sync("replacement", []);
      expect(rotated).not.toHaveProperty(["us.anthropic.claude-opus-5-6"]);
      expect(rotated).toHaveProperty(["us.anthropic.claude-opus-5-5"]);
    } finally {
      runtime.restore();
    }
  });

  it("syncs an org's v2 scope exactly as before, and Bedrock Claude's own scope with bedrock-runtime's record", async () => {
    const { kv } = memoryKv();
    const runtime = fakeV2Runtime();
    try {
      const v2Env = v2EnvOf(kv);
      const bedrock = await record("bedrock", { bearer_token: "bedrock-key" }, { aws_region: "eu-west-1" });
      // `org_<id>`: the records earlier releases wrote, bedrock-mantle's included.
      await syncV2OrgKeyScope(v2Env, "v2org_bedrock", bedrock);
      expect(runtime.calls).toEqual([
        {
          method: "PUT",
          path: "/v2/key-scopes/org_v2org_bedrock/providers/amazon-bedrock",
          body: { apiKey: "bedrock-key", baseUrl: "https://bedrock-mantle.eu-west-1.api.aws/anthropic", apiStyle: "anthropic" },
        },
        {
          method: "PUT",
          path: "/v2/key-scopes/org_v2org_bedrock/providers/bedrock-openai-us-east-1",
          body: { apiKey: "bedrock-key", baseUrl: "https://bedrock-mantle.us-east-1.api.aws/openai/v1", apiStyle: "openai-responses", models: GPT_TERRA_V2 },
        },
      ]);

      runtime.calls.length = 0;
      await syncV2OrgKeyScope(v2Env, "v2org_bedrock", bedrock, undefined, { keyScope: "org_v2org_bedrock.g2" });
      expect(runtime.calls).toEqual([
        {
          method: "PUT",
          path: "/v2/key-scopes/org_v2org_bedrock.g2/providers/amazon-bedrock",
          body: { apiKey: "bedrock-key", baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic", apiStyle: "anthropic", models: EU_WEST_1_CLAUDE },
        },
        {
          method: "PUT",
          path: "/v2/key-scopes/org_v2org_bedrock.g2/providers/bedrock-openai-us-east-1",
          body: { apiKey: "bedrock-key", baseUrl: "https://bedrock-mantle.us-east-1.api.aws/openai/v1", apiStyle: "openai-responses", models: GPT_TERRA_V2 },
        },
      ]);

      runtime.calls.length = 0;
      await syncV2OrgKeyScope(v2Env, "v2org_custom", await record("custom", { api_key: "sk-custom" }, {
        custom_api: "anthropic-messages",
        custom_base_url: "https://llm.acme.example",
        custom_auth_type: "bearer",
      }));
      expect(runtime.calls).toEqual([{
        method: "PUT",
        path: "/v2/key-scopes/org_v2org_custom/providers/custom",
        body: {
          apiKey: "",
          baseUrl: "https://llm.acme.example",
          apiStyle: "anthropic",
          headers: { Authorization: "Bearer sk-custom" },
          // Every Claude a thread of the org can run on its endpoint, by the id the endpoint is sent.
          models: expect.objectContaining({ "claude-opus-5-5": CLAUDE_1M, "claude-sonnet-5-5": CLAUDE_1M }),
        },
      }]);

      runtime.calls.length = 0;
      await syncV2OrgKeyScope(v2Env, "v2org_codex", null, {
        credential: "eyJ.codex.jwt",
        accountId: "acct_123",
        upstreamBase: "https://chatgpt.com/backend-api/codex",
        headers: { "x-extra": "1" },
      });
      expect(runtime.calls).toEqual([{
        method: "PUT",
        path: "/v2/key-scopes/org_v2org_codex/providers/openai-codex",
        body: {
          apiKey: "eyJ.codex.jwt",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          apiStyle: "openai-codex",
          headers: { "x-extra": "1", "chatgpt-account-id": "acct_123" },
        },
      }]);
    } finally {
      runtime.restore();
    }
  });

  it("runs a Bedrock org that never set a region in us-east-1, and refuses a malformed region by name", async () => {
    const { kv } = memoryKv();
    const runtime = fakeV2Runtime();
    try {
      const v2Env = v2EnvOf(kv);
      for (const config of [{}, { aws_region: "" }, { aws_region: "  " }]) {
        expect(await orgScopeProviders(env(kv), await record("bedrock", { bearer_token: "k" }, config)))
          .toMatchObject({ providers: { "amazon-bedrock": { apiKey: "k", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" } } });
      }
      await syncV2OrgKeyScope(v2Env, "noregion", await record("bedrock", { bearer_token: "k" }), undefined, { keyScope: "org_noregion.g2" });
      expect(runtime.scopes.get("org_noregion.g2")?.get("amazon-bedrock"))
        .toMatchObject({ apiKey: "k", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic", apiStyle: "anthropic" });
      await expect(syncV2OrgKeyScope(v2Env, "badregion", await record("bedrock", { bearer_token: "k" }, { aws_region: "us-east-1/../x" }), undefined, { keyScope: "org_badregion.g2" }))
        .rejects.toThrow(/region "us-east-1\/\.\.\/x" is not a valid AWS region/);
      expect(runtime.scopes.has("org_badregion.g2")).toBe(false);
      await expect(syncV2OrgKeyScope(v2Env, "o1", null, undefined, { keyScope: "org_other.g2" })).rejects.toThrow(/not one of the org's v2 key scopes/);
    } finally {
      runtime.restore();
    }
  });

  it.each([
    ["anthropic", { api_key: "sk-ant" }],
    ["openai", { api_key: "sk-oa" }],
    ["openrouter", { api_key: "sk-or" }],
  ])("leaves a %s org's v2 scope as earlier releases synced it: no new PUT, no other scope", async (provider, creds) => {
    const { kv, data } = memoryKv();
    const runtime = fakeV2Runtime();
    try {
      const v2Env = v2EnvOf(kv);
      const org = `nb_${provider}`;
      const rec = await record(provider, creds);
      await syncV2OrgKeyScope(v2Env, org, rec);
      expect(runtime.providers(`org_${org}`)).toEqual([provider]);
      // What an earlier release left in KV is this release's fingerprint: a later sync, in another isolate, sends nothing.
      runtime.calls.length = 0;
      const synced = data.get(`agent_runtime_v2_key_scope:org_${org}`)!;
      const { kv: otherKv, data: otherData } = memoryKv();
      otherData.set(`agent_runtime_v2_key_scope:org_${org}`, synced);
      await syncV2OrgKeyScope(v2EnvOf(otherKv), org, rec);
      await syncV2OrgKeyScopesOnProviderChange(v2EnvOf(otherKv), org, rec);
      expect(runtime.calls).toEqual([]);
      expect([...runtime.scopes.keys()]).toEqual([`org_${org}`]);
    } finally {
      runtime.restore();
    }
  });

  it("keeps every provider of a Bedrock org on both scopes through the move, never deleting one from `org_<id>`", async () => {
    const { kv } = memoryKv();
    const runtime = fakeV2Runtime();
    const codex = { credential: "eyJ.codex.jwt", accountId: "acct_1", upstreamBase: "https://chatgpt.com/backend-api/codex", headers: {} };
    try {
      const v2Env = v2EnvOf(kv);
      const bedrock = await record("bedrock", { bearer_token: "bedrock-key" }, { aws_region: "us-east-1" });
      // An earlier release synced `org_<id>` for a ChatGPT-subscription thread (and Bedrock's GPT).
      await syncV2OrgKeyScope(v2Env, "mv", bedrock, codex);
      const before = runtime.providers("org_mv");
      expect(before).toEqual(["amazon-bedrock", "bedrock-openai-us-east-1", "openai-codex"]);
      const firstGeneration = structuredClone(Object.fromEntries(runtime.scopes.get("org_mv")!));
      runtime.calls.length = 0;
      // This release: the Bedrock Claude thread syncs its own scope; codex and GPT threads sync `org_<id>` as before.
      await syncV2OrgKeyScope(v2Env, "mv", bedrock, undefined, { keyScope: "org_mv.g2" });
      expect(runtime.providers("org_mv")).toEqual(before);
      await syncV2OrgKeyScope(v2Env, "mv", bedrock, codex);
      expect(Object.fromEntries(runtime.scopes.get("org_mv")!)).toEqual(firstGeneration);
      expect(runtime.calls.every((call) => call.method === "PUT" && call.path.startsWith("/v2/key-scopes/org_mv.g2/"))).toBe(true);
      expect(runtime.providers("org_mv.g2")).toEqual(["amazon-bedrock", "bedrock-openai-us-east-1"]);
      expect(runtime.scopes.get("org_mv.g2")!.get("amazon-bedrock")!.baseUrl).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/anthropic");
      expect(runtime.scopes.get("org_mv")!.get("amazon-bedrock")!.baseUrl).toBe("https://bedrock-mantle.us-east-1.api.aws/anthropic");
    } finally {
      runtime.restore();
    }
  });

  it("updates both scopes when a Bedrock org changes its key, and drops Bedrock Claude's when it leaves Bedrock", async () => {
    const { kv } = memoryKv();
    const runtime = fakeV2Runtime();
    try {
      const v2Env = v2EnvOf(kv);
      await syncV2OrgKeyScopesOnProviderChange(v2Env, "chg", await record("bedrock", { bearer_token: "k1" }, { aws_region: "us-west-2" }));
      await syncV2OrgKeyScopesOnProviderChange(v2Env, "chg", await record("bedrock", { bearer_token: "k2" }, { aws_region: "us-west-2" }));
      expect(runtime.scopes.get("org_chg")!.get("amazon-bedrock")!.apiKey).toBe("k2");
      expect(runtime.scopes.get("org_chg.g2")!.get("amazon-bedrock")).toMatchObject({ apiKey: "k2", baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com/anthropic", apiStyle: "anthropic" });
      await syncV2OrgKeyScopesOnProviderChange(v2Env, "chg", await record("anthropic", { api_key: "sk-ant" }));
      expect(runtime.providers("org_chg")).toEqual(["anthropic"]);
      expect(runtime.scopes.has("org_chg.g2")).toBe(false);
      expect(runtime.calls.at(-1)).toEqual({ method: "DELETE", path: "/v2/key-scopes/org_chg.g2" });
    } finally {
      runtime.restore();
    }
  });

  it("declares a custom endpoint's models to v2, which knows no `custom/<id>`", async () => {
    const { kv } = memoryKv();
    const runtime = fakeV2Runtime();
    try {
      await syncV2OrgKeyScope(v2EnvOf(kv), "v2decl", await record("custom", { api_key: "sk-acme" }, {
        custom_api: "openai-responses",
        custom_base_url: "https://llm.acme.example/v1",
        custom_model_id: "acme-70b",
      }));
      const body = runtime.scopes.get("org_v2decl")!.get("custom")!;
      const models = body.models as Record<string, { contextWindow: number; maxTokens: number }>;
      expect(Object.keys(models)).toContain("acme-70b");
      // As camelRun v2 validates them: positive integers, the output limit within the window.
      for (const [id, model] of Object.entries(models)) {
        expect(id).toMatch(/^\S{1,200}$/);
        expect(Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0).toBe(true);
        expect(Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 && model.maxTokens <= model.contextWindow).toBe(true);
      }
    } finally {
      runtime.restore();
    }
  });

  it("declares a GovCloud org's Bedrock Claude by its `us-gov.` ids, which no catalog lists", async () => {
    const { kv } = memoryKv();
    const runtime = fakeV2Runtime();
    try {
      const gov = await record("bedrock", { bearer_token: "gov-key" }, { aws_region: "us-gov-west-1" });
      await syncV2OrgKeyScope(v2EnvOf(kv), "gov", gov, undefined, { keyScope: "org_gov.g2" });
      expect(runtime.scopes.get("org_gov.g2")!.get("amazon-bedrock")).toEqual({
        apiKey: "gov-key",
        baseUrl: "https://bedrock-runtime.us-gov-west-1.amazonaws.com/anthropic",
        apiStyle: "anthropic",
        models: bedrockClaudeV2((id) => `us-gov.${id}`),
      });
    } finally {
      runtime.restore();
    }
  });

  it("declares every Claude a Bedrock org's thread can pick", () => {
    const mapping = new PiModelMapping();
    const picked = LLM_MODEL_OPTIONS.filter(({ value }) => isAnthropicLlmModel(value));
    expect(picked.length).toBeGreaterThan(0);
    for (const { value } of picked) {
      expect(BEDROCK_CLAUDE_MODEL_IDS).toContain(mapping.bedrockClaudeModel(mapping.resolvePiModelReference(value).modelId));
    }
  });
});
