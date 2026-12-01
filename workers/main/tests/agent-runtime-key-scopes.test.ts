import { describe, expect, it, vi } from "vitest";

import { encryptCredentials } from "../../../src/lib/integration-crypto";
import { LLM_MODEL_OPTIONS } from "../../../src/lib/llm-provider-config";
import { PiModelMapping } from "../src/pi-model-resolution";
import { runtimeModelRoute } from "../src/agent-runtime/model-routes";
import type { PiResolvedModelConfig } from "../src/chat-thread/pi-model-config";
import { customEndpointRunsOnRuntime, hostedModelHeaders, hostedScopeProviders, orgScopeProviders, selfhostOperatorEndpointOrigin, syncKeyScope, syncOrgKeyScope, syncV2OrgKeyScope, type KeyScopeEnv } from "../src/agent-runtime/key-scopes";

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

const record = async (provider: string, creds: Record<string, string>, config: Record<string, string> = {}) => ({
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
      models: [{ id: "acme-70b", contextWindow: 1_000_000, maxOutputTokens: 128_000, input: ["text", "image"], reasoning: true, pricing: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } }],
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

describe("syncV2OrgKeyScope", () => {
  it("syncs Bedrock, custom bearer Anthropic, and Codex credentials to the orgs' v2 key scopes", async () => {
    const { kv } = memoryKv();
    const calls: Array<{ method: string; path: string; body?: unknown; auth: string | null }> = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      calls.push({
        method: init?.method ?? "GET",
        path: url.pathname,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        auth: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({ ok: true });
    });
    try {
      const v2Env = {
        ...env(kv),
        AGENT_RUNTIME_V2_URL: "https://v2.runtime.test",
        AGENT_RUNTIME_V2_API_TOKEN: "v2-token",
      } as never;

      await syncV2OrgKeyScope(v2Env, "v2org_bedrock", await record("bedrock", { bearer_token: "bedrock-key" }, { aws_region: "eu-west-1" }));
      expect(calls).toEqual([
        {
          method: "PUT",
          path: "/v2/key-scopes/org_v2org_bedrock.g2/providers/amazon-bedrock",
          body: { apiKey: "bedrock-key", baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic", apiStyle: "anthropic" },
          auth: "Bearer v2-token",
        },
        {
          method: "PUT",
          path: "/v2/key-scopes/org_v2org_bedrock.g2/providers/bedrock-openai-us-east-1",
          body: { apiKey: "bedrock-key", baseUrl: "https://bedrock-mantle.us-east-1.api.aws/openai/v1", apiStyle: "openai-responses" },
          auth: "Bearer v2-token",
        },
      ]);

      calls.length = 0;
      await syncV2OrgKeyScope(v2Env, "v2org_custom", await record("custom", { api_key: "sk-custom" }, {
        custom_api: "anthropic-messages",
        custom_base_url: "https://llm.acme.example",
        custom_auth_type: "bearer",
      }));
      expect(calls).toEqual([{
        method: "PUT",
        path: "/v2/key-scopes/org_v2org_custom.g2/providers/custom",
        body: {
          apiKey: "",
          baseUrl: "https://llm.acme.example",
          apiStyle: "anthropic",
          headers: { Authorization: "Bearer sk-custom" },
        },
        auth: "Bearer v2-token",
      }]);

      calls.length = 0;
      await syncV2OrgKeyScope(v2Env, "v2org_codex", null, {
        credential: "eyJ.codex.jwt",
        accountId: "acct_123",
        upstreamBase: "https://chatgpt.com/backend-api/codex",
        headers: { "x-extra": "1" },
      });
      expect(calls).toEqual([{
        method: "PUT",
        path: "/v2/key-scopes/org_v2org_codex.g2/providers/openai-codex",
        body: {
          apiKey: "eyJ.codex.jwt",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          apiStyle: "openai-codex",
          headers: { "x-extra": "1", "chatgpt-account-id": "acct_123" },
        },
        auth: "Bearer v2-token",
      }]);
    } finally {
      spy.mockRestore();
    }
  });
  it("retires an org's first-generation v2 scope a day after its second is synced, or at once on a provider change", async () => {
    const { kv, data } = memoryKv();
    const calls: Array<{ method: string; path: string }> = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname });
      return Response.json({ ok: true });
    });
    let now = Date.UTC(2026, 11, 1);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const v2Env = { ...env(kv), AGENT_RUNTIME_V2_URL: "https://v2.runtime.test", AGENT_RUNTIME_V2_API_TOKEN: "v2-token" } as never;
      const bedrock = await record("bedrock", { bearer_token: "bedrock-key" }, { aws_region: "us-east-1" });
      // A release before this one synced the first generation (bedrock-mantle records).
      const legacy = "agent_runtime_v2_key_scope:org_retire1";
      data.set(legacy, JSON.stringify({ fingerprint: "old", providers: ["amazon-bedrock"] }));

      await syncV2OrgKeyScope(v2Env, "retire1", bedrock);
      expect(calls.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([
        "/v2/key-scopes/org_retire1.g2/providers/amazon-bedrock",
        "/v2/key-scopes/org_retire1.g2/providers/bedrock-openai-us-east-1",
      ]);
      expect(calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(JSON.parse(data.get(legacy)!).retireAfter).toBe(now + 24 * 60 * 60_000);

      calls.length = 0;
      now += 23 * 60 * 60_000;
      await syncV2OrgKeyScope(v2Env, "retire1", bedrock);
      expect(calls).toEqual([]);

      now += 2 * 60 * 60_000;
      await syncV2OrgKeyScope(v2Env, "retire1", bedrock);
      expect(calls).toEqual([{ method: "DELETE", path: "/v2/key-scopes/org_retire1" }]);
      expect(data.has(legacy)).toBe(false);

      // A provider change takes the first generation's copy of the old key at once.
      calls.length = 0;
      data.set("agent_runtime_v2_key_scope:org_retire2", JSON.stringify({ fingerprint: "old", providers: ["amazon-bedrock"] }));
      await syncV2OrgKeyScope(v2Env, "retire2", bedrock, undefined, { providerChanged: true });
      expect(calls.filter((c) => c.method === "DELETE")).toEqual([{ method: "DELETE", path: "/v2/key-scopes/org_retire2" }]);
      expect(data.has("agent_runtime_v2_key_scope:org_retire2")).toBe(false);
    } finally {
      clock.mockRestore();
      spy.mockRestore();
    }
  });

  it("never fails a sync over the first generation's retirement", async () => {
    const { kv, data } = memoryKv();
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "DELETE" ? Response.json({ error: { message: "down" } }, { status: 503 }) : Response.json({ ok: true }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const v2Env = { ...env(kv), AGENT_RUNTIME_V2_URL: "https://v2.runtime.test", AGENT_RUNTIME_V2_API_TOKEN: "v2-token" } as never;
      data.set("agent_runtime_v2_key_scope:org_retire3", JSON.stringify({ fingerprint: "old", providers: ["amazon-bedrock"] }));
      await expect(syncV2OrgKeyScope(v2Env, "retire3", await record("bedrock", { bearer_token: "k" }, {}), undefined, { providerChanged: true }))
        .resolves.toBeUndefined();
      expect(data.has("agent_runtime_v2_key_scope:org_retire3")).toBe(true);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      spy.mockRestore();
    }
  });
});
