/**
 * The provider keys runtime agents call providers with, kept in the runtime's
 * key scopes: `hosted` (camelAI's AI Gateway, shared by every hosted thread)
 * and `org_<orgId>` (an org's BYOK key, and the org's own endpoints as the
 * scope's model providers: a custom endpoint, Bedrock's OpenAI models). Synced
 * lazily: before a runtime run, and when an org's AI provider settings change.
 * What was last synced is remembered in APP_KV by fingerprint, and in this
 * isolate once seen, so an unchanged scope costs nothing after its isolate's
 * first send.
 */
import { mintDoRpcCapability } from "../../../../src/lib/do-rpc-capability";
import type { Model } from "@earendil-works/pi-ai";
import { decryptCredentials } from "../../../../src/lib/integration-crypto";
import {
  BEDROCK_OPENAI_MODEL_REGIONS,
  getLlmModelOptions,
  isBedrockOpenAiModelAllowedInRegion,
  needsClaudeApproval,
  parseStoredLlmProviderConfig,
  replaceLegacyClaudeModelId,
  type LlmProviderStoredConfig,
  type VerifiedClaudeModel,
} from "../../../../src/lib/llm-provider-config";
import { buildCloudflareGatewayUrl } from "../../../../src/lib/cloudflare-ai-gateway";
import {
  getSelfhostAiProviderCredentials,
  getSelfhostAiProviderRecord,
  isSelfhostRuntime,
  type SelfhostAiProviderEnv,
} from "../../../../src/lib/selfhost-ai-provider";
import type { LlmModel } from "../../../../src/types";
import { piCatalogModel } from "../chat-thread/pi-model-config";
import { BEDROCK_CLAUDE_MODEL_IDS, bedrockConverseModelId, bedrockInferenceProfileId } from "../bedrock-inference-profiles";
import { PiModelMapping } from "../pi-model-resolution";
import {
  deleteKeyScope,
  deleteKeyScopeModelProvider,
  putKeyScopeModelProvider,
  putKeyScopeProvider,
  runtimeApi,
  RuntimeApiError,
  type KeyScopeModel,
  type KeyScopeModelProvider,
  type KeyScopeProvider,
  type RuntimeApiEnv,
} from "./runtime-api";
import { v2Json } from "./runtime-v2";
import type { ChatEnv } from "../chat-thread/types";
import type { CodexRoute } from "./codex-forwarder";

export const HOSTED_KEY_SCOPE = "hosted";

export function orgKeyScope(orgId: string): string {
  return `org_${orgId}`;
}

/**
 * The scope an org's Bedrock Claude runs under on camelRun v2: `org_<id>.g2`.
 * Its amazon-bedrock record is bedrock-runtime's Anthropic endpoint, run with
 * inference-profile ids. Every other v2 route of every org, Bedrock orgs'
 * included (Bedrock's GPT, a ChatGPT subscription), stays on `org_<id>`, whose
 * records are exactly what earlier releases wrote there: its amazon-bedrock
 * record is bedrock-mantle's, which takes bare ids. Each id works only on its
 * own endpoint, so moving Bedrock Claude to a new scope name, rather than
 * rewriting `org_<id>`, keeps every request consistent: an agent's model and
 * key scope change in one configuration and each run names its scope, so
 * whatever an earlier release still running does meanwhile, a model id never
 * meets the other endpoint, and no other route's providers change at all.
 */
export function v2BedrockRuntimeKeyScope(orgId: string): string {
  return `${orgKeyScope(orgId)}.g2`;
}

/** The scope's records' shape: `org_<id>.g2` is bedrock-runtime's (v2BedrockRuntimeKeyScope), any other the earlier one. */
function bedrockRuntimeScope(scope: string): boolean {
  return /^org_.+\.g2$/.test(scope);
}

export interface KeyScopeEnv extends RuntimeApiEnv, SelfhostAiProviderEnv {
  APP_KV: KVNamespace;
  ORG: DurableObjectNamespace;
  INTEGRATION_SECRET_KEY: string;
  // Integration key ring (src/lib/integration-crypto.ts): JSON kid->key secret + write kid var.
  INTEGRATION_KEYRING?: string;
  INTEGRATION_KEY_PRIMARY?: string;
  DO_RPC_CAPABILITY_KEY?: string;
  CF_ACCOUNT_ID?: string;
  CF_GATEWAY_NAME?: string;
  CF_GATEWAY_BASE_URL?: string;
  AI_GATEWAY_AUTH_TOKEN?: string;
  CF_GATEWAY_TOKEN?: string;
  TEST_LLM_REPLAY_URL?: string;
}

type Providers = Record<string, KeyScopeProvider>;
type ModelProviders = Record<string, KeyScopeModelProvider>;

/** What a key scope holds: keys for built-in providers, and model providers of its own. */
export interface ScopeEntries {
  providers: Providers;
  modelProviders?: ModelProviders;
  verifiedClaudeModels?: readonly VerifiedClaudeModel[];
}

/** The scope model provider an org's custom endpoint is: its agents name `custom/<model id>`. */
export const CUSTOM_MODEL_PROVIDER = "custom";

/**
 * The scope model provider of Bedrock's OpenAI models served from one region
 * (bedrock-mantle's OpenAI Responses API there): `bedrock-openai-<region>`.
 */
export function bedrockOpenAiModelProvider(region: string): string {
  return `bedrock-openai-${region}`;
}

const OPENROUTER_ATTRIBUTION = {
  "HTTP-Referer": "https://camelai.dev",
  "X-OpenRouter-Title": "camelAI",
  "X-OpenRouter-Categories": "cloud-agent,programming-app",
};

/**
 * camelAI's hosted providers: OpenRouter through the AI Gateway, which holds
 * the provider keys and takes its own token as `cf-aig-authorization` (the
 * entry has no key). Null when the gateway is not configured (hosted threads
 * then have no runtime route).
 */
export function hostedScopeProviders(env: KeyScopeEnv): Providers | null {
  const accountId = env.CF_ACCOUNT_ID?.trim();
  const gatewayName = env.CF_GATEWAY_NAME?.trim();
  const token = env.AI_GATEWAY_AUTH_TOKEN?.trim() || env.CF_GATEWAY_TOKEN?.trim();
  if (!accountId || !gatewayName || !token) return null;
  const gateway = buildCloudflareGatewayUrl(
    env,
    `/v1/${encodeURIComponent(accountId)}/${encodeURIComponent(gatewayName)}`,
  );
  return {
    openrouter: {
      baseUrl: `${gateway}/openrouter`,
      headers: { "cf-aig-authorization": `Bearer ${token}`, ...OPENROUTER_ATTRIBUTION },
    },
  };
}

/**
 * The per-agent headers a hosted-scope agent sends on every model call: the
 * thread's AI Gateway metadata, as the in-DO loop sends it (pi-model-config).
 * BYOK and Codex agents send none, so internal ids stay off customers' providers.
 */
export function hostedModelHeaders(thread: { orgId: string; workspaceId: string; threadId: string }): Record<string, string> {
  const { orgId, workspaceId, threadId } = thread;
  return {
    "cf-aig-metadata": JSON.stringify({
      uid: [orgId, workspaceId, threadId].filter(Boolean).join(":"),
      chiridion: { orgId, workspaceId, threadId },
    }),
  };
}

/**
 * An org's key scope, from its AI provider settings: its BYOK key for
 * Anthropic, OpenAI, Gemini, OpenRouter or Bedrock (its API key, at its region's
 * bedrock-runtime), and as model providers of the scope its custom endpoint,
 * or Bedrock's OpenAI models over bedrock-mantle. The ChatGPT subscription has
 * no entry (Codex goes through chiridion's forwarder).
 */
export async function orgScopeProviders(
  env: KeyScopeEnv,
  record: { provider: string; credentials_encrypted: string; config: string } | null,
): Promise<ScopeEntries> {
  if (!record) return { providers: {} };
  const creds = await decryptCredentials<Record<string, string>>(record.credentials_encrypted, env, { store: "llm_provider_config" });
  // An org's own endpoint: https, never loopback, whatever the install.
  return await scopeEntries(record.provider, creds, parseStoredLlmProviderConfig(record.config), { operatorOrigin: null });
}

/**
 * The origin of a self-host operator's own custom endpoint (SELFHOST_AI_* with
 * provider `custom`): the one endpoint the bundled runtime may call over plain
 * `http` or on loopback, because the operator chose it. Null outside self-host
 * or without one. Org-supplied endpoints never get this.
 */
export function selfhostOperatorEndpointOrigin(env: SelfhostAiProviderEnv): string | null {
  if (!isSelfhostRuntime(env)) return null;
  const record = getSelfhostAiProviderRecord(env);
  if (record?.provider !== "custom") return null;
  const baseUrl = parseStoredLlmProviderConfig(record.config).custom_base_url;
  try {
    return baseUrl ? new URL(baseUrl).origin : null;
  } catch {
    return null;
  }
}

/**
 * A self-host install's key scope: the AI provider its operator configured
 * (SELFHOST_AI_*), which every org of the install runs on, as the in-DO loop
 * does (resolvePiRequestConfig prefers it to an org's own settings). Null when
 * none is configured (orgs then use their own settings, or the gateway).
 */
export async function selfhostScopeProviders(env: KeyScopeEnv): Promise<ScopeEntries | null> {
  if (!isSelfhostRuntime(env)) return null;
  const credentials = getSelfhostAiProviderCredentials(env);
  const record = getSelfhostAiProviderRecord(env);
  if (!credentials || !record) return null;
  const creds: Record<string, string> = credentials.provider === "bedrock" ? { bearer_token: credentials.apiKey } : { api_key: credentials.apiKey };
  return await scopeEntries(record.provider, creds, parseStoredLlmProviderConfig(record.config), { operatorOrigin: selfhostOperatorEndpointOrigin(env) });
}

/** The documented default region of a Bedrock org that set none (scopeEntries). */
export const DEFAULT_BEDROCK_SCOPE_REGION = "us-east-1";

function bedrockScopeRegion(config: LlmProviderStoredConfig): string {
  return config.aws_region?.trim() || DEFAULT_BEDROCK_SCOPE_REGION;
}

async function scopeEntries(
  provider: string,
  creds: Record<string, string>,
  config: LlmProviderStoredConfig,
  options: { operatorOrigin: string | null },
): Promise<ScopeEntries> {
  switch (provider) {
    case "anthropic":
    case "openai":
      return { providers: creds.api_key ? { [provider]: { apiKey: creds.api_key } } : {} };
    case "gemini": {
      const apiKey = typeof creds.api_key === "string" ? creds.api_key.trim() : "";
      return { providers: apiKey ? { google: { apiKey } } : {} };
    }
    case "openrouter":
      return { providers: creds.api_key ? { openrouter: { apiKey: creds.api_key, headers: OPENROUTER_ATTRIBUTION } } : {} };
    case "bedrock": {
      // An org that never set a region runs in us-east-1, the region the settings page offers first (a
      // documented default: every Bedrock save through the API names a valid region, so only records
      // older than that check, or a self-host install's without SELFHOST_AI_AWS_REGION, have none). A
      // region that is set but malformed gives no entry here; v2's Bedrock sync refuses it by name
      // (syncV2OrgKeyScope).
      const region = bedrockScopeRegion(config);
      if (!creds.bearer_token || !/^[a-z0-9-]+$/.test(region)) return { providers: {} };
      return {
        providers: { "amazon-bedrock": { apiKey: creds.bearer_token, baseUrl: `https://bedrock-runtime.${region}.amazonaws.com` } },
        modelProviders: await bedrockOpenAiModelProviders(creds.bearer_token, region),
        verifiedClaudeModels: config.verified_claude_models,
      };
    }
    case "custom": {
      const provider = creds.api_key ? await customModelProvider(creds.api_key, config, options.operatorOrigin) : null;
      return { providers: {}, modelProviders: provider ? { [CUSTOM_MODEL_PROVIDER]: provider } : {} };
    }
    default:
      return { providers: {} };
  }
}

type GetModel = (provider: never, modelId: never) => Model<any> | null | undefined;

async function catalogGetModel(): Promise<GetModel> {
  const { getModel } = await import("@earendil-works/pi-ai/compat");
  return getModel as unknown as GetModel;
}

/**
 * A model's declaration as the in-DO loop runs it: the catalog model it is
 * looked up as gives its context window, output limit, reasoning, input and
 * price (pi-model-config's resolvePiModelConfig). The price is the in-DO
 * loop's estimate too (Pi's usage cost, its usage_log `estimated_cost_usd`):
 * it feeds usage rows and per-user spend limits, never credit, since an org
 * scope's runs are BYOK (agent-runtime/usage.ts) and the runtime never charges
 * a tenant's own providers to credit.
 */
function declaredModel(id: string, catalog: Model<any> | null): KeyScopeModel | null {
  if (!catalog || !runtimeModelId(id)) return null;
  const contextWindow = Math.min(Math.max(Math.floor(Number(catalog.contextWindow) || 0), 1024), 10_000_000);
  const maxTokens = Math.floor(Number(catalog.maxTokens) || 0);
  const price = (value: unknown) => {
    const usd = Number(value);
    return Number.isFinite(usd) && usd > 0 ? Math.min(usd, 10_000) : 0;
  };
  const cost = catalog.cost;
  return {
    id,
    contextWindow,
    ...(maxTokens > 0 ? { maxOutputTokens: Math.min(maxTokens, contextWindow) } : {}),
    input: catalog.input?.includes("image") ? ["text", "image"] : ["text"],
    reasoning: Boolean(catalog.reasoning),
    ...(cost
      ? { pricing: { input: price(cost.input), output: price(cost.output), cacheRead: price(cost.cacheRead), cacheWrite: price(cost.cacheWrite) } }
      : {}),
  };
}

/**
 * Whether an org's custom endpoint can be a runtime model provider: the
 * runtime calls only `https` addresses, and sends the key the API's own way
 * (Bearer; x-api-key for Anthropic Messages, or Bearer when the provider
 * says `auth: "bearer"`) or as another header.
 *
 * An org-supplied endpoint must be `https` and not on loopback (the bundled
 * self-host runtime can reach the app and its own API there). Only the
 * endpoint at `operatorOrigin`, a self-host operator's own (SELFHOST_AI_*;
 * selfhostOperatorEndpointOrigin), may be plain `http` or on loopback: the
 * operator allows its origin with SELFHOST_AGENT_RUNTIME_OUTBOUND_ALLOW_ORIGINS.
 */
export function customEndpointRunsOnRuntime(
  api: string | undefined,
  _authType: LlmProviderStoredConfig["custom_auth_type"],
  baseUrl: string | undefined,
  operatorOrigin?: string | null,
): boolean {
  if (!api || !CUSTOM_APIS.has(api) || !baseUrl) return false;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  const operator = Boolean(operatorOrigin) && url.origin === operatorOrigin;
  if (!operator && (url.protocol !== "https:" || loopbackHost(url.hostname))) return false;
  if (operator && url.protocol !== "https:" && url.protocol !== "http:") return false;
  return true;
}

/**
 * localhost names and loopback or unspecified addresses, as URL normalizes a
 * hostname (IPv4 in dotted decimal, IPv6 compressed, IPv4-mapped as `::ffff:7f00:1`).
 */
function loopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^127(\.\d{1,3}){3}$/.test(host) || host === "0.0.0.0") return true;
  if (host === "::1" || host === "::") return true;
  return /^::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)$/.test(host);
}

const CUSTOM_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);

/** A model id the runtime takes: 1-200 characters without spaces. */
export const runtimeModelId = (id: string) => /^\S{1,200}$/.test(id);

/**
 * An org's custom endpoint as a scope model provider, declaring every model a
 * thread of the org can run on it (resolveCustomProviderModelReference over
 * the models the org's picker allows, as the in-DO loop resolves them): its
 * own model id, or chiridion's models of the endpoint's API by the ids the
 * loop sends.
 */
async function customModelProvider(apiKey: string, config: LlmProviderStoredConfig, operatorOrigin: string | null): Promise<KeyScopeModelProvider | null> {
  const { custom_api: api, custom_base_url: baseUrl, custom_auth_type: authType, custom_model_id: customModelId } = config;
  if (!api || !baseUrl || !customEndpointRunsOnRuntime(api, authType, baseUrl, operatorOrigin)) return null;
  const mapping = new PiModelMapping();
  const getModel = await catalogGetModel();
  const models = new Map<string, KeyScopeModel>();
  for (const { value } of getLlmModelOptions("custom", { customApi: api, customModelId })) {
    // A hosted-only route (camelCode) never reaches the org's endpoint.
    if (mapping.resolvePiModelReference(value).byokAllowed === false) continue;
    const reference = mapping.resolveCustomProviderModelReference(api, value, customModelId);
    const model = declaredModel(reference.requestModelId, piCatalogModel(getModel, reference.provider, reference.lookupModelId));
    if (model && !models.has(model.id)) models.set(model.id, model);
  }
  if (models.size === 0) return null;
  // An OpenAI-API endpoint that takes its key as x-api-key gets that header
  // and no Authorization, as the in-DO loop sends it (customProviderAuthHeaders).
  const asHeader = api !== "anthropic-messages" && authType === "x-api-key";
  // Anthropic Messages takes Bearer unless the org chose x-api-key (the in-DO
  // loop's default), which the runtime sends when told: it sets Authorization
  // itself, and headers cannot.
  const bearer = api === "anthropic-messages" && authType !== "x-api-key";
  return {
    type: api,
    baseUrl,
    apiKey: asHeader ? null : apiKey,
    headers: asHeader ? { "x-api-key": apiKey } : null,
    ...(bearer ? { auth: "bearer" as const } : {}),
    models: [...models.values()],
  };
}

/**
 * Bedrock's OpenAI models an org in `region` can run, as one model provider
 * per bedrock-mantle region they are served from (bedrockOpenAiModelConfig,
 * as the in-DO loop picks it), over OpenAI Responses with the Bedrock API key.
 */
async function bedrockOpenAiModelProviders(apiKey: string, region: string): Promise<ModelProviders> {
  const mapping = new PiModelMapping();
  const getModel = await catalogGetModel();
  const providers: ModelProviders = {};
  for (const model of Object.keys(BEDROCK_OPENAI_MODEL_REGIONS) as LlmModel[]) {
    if (!isBedrockOpenAiModelAllowedInRegion(model, region)) continue;
    const reference = mapping.resolvePiModelReference(model);
    const bedrock = mapping.bedrockOpenAiModelConfig(reference.modelId, region);
    const served = bedrock ? BEDROCK_OPENAI_BASE_URL.exec(bedrock.baseUrl)?.[1] : undefined;
    if (!bedrock || !served) continue;
    const declared = declaredModel(bedrock.modelId,
      piCatalogModel(getModel, "amazon-bedrock", bedrock.modelId, bedrock.baseUrl));
    if (!declared) continue;
    const provider = providers[bedrockOpenAiModelProvider(served)] ??=
      { type: "openai-responses", baseUrl: bedrock.baseUrl, apiKey, headers: null, models: [] };
    if (!provider.models.some((entry) => entry.id === declared.id)) provider.models.push(declared);
  }
  return providers;
}

/** bedrock-mantle's OpenAI API in a region (the region captured). */
export const BEDROCK_OPENAI_BASE_URL = /^https:\/\/bedrock-mantle\.([a-z0-9-]+)\.api\.aws\/openai\/v1\/?$/;

const canonicalOf = <T>(entries: Record<string, T>) => Object.keys(entries).sort().map((name) => [name, entries[name]]);

async function fingerprint({ providers, modelProviders = {} }: ScopeEntries): Promise<string> {
  // A scope of keys only prints as it did before scopes had model providers.
  const canonical = JSON.stringify(Object.keys(modelProviders).length
    ? { providers: canonicalOf(providers), modelProviders: canonicalOf(modelProviders) }
    : canonicalOf(providers));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const syncedKey = (scope: string) => `agent_runtime_key_scope:${scope}`;

/**
 * Fingerprints this isolate saw synced, by scope, for a few minutes. A change
 * to a scope's providers changes its fingerprint, which misses here and goes
 * to KV (and the runtime) as before; the expiry bounds how long a scope
 * changed behind KV's back (a failed sync elsewhere) goes unrepaired.
 */
const syncedHere = new Map<string, { print: string; at: number }>();
const SYNCED_HERE_TTL_MS = 5 * 60_000;
const SYNCED_HERE_MAX = 1000;

function syncedRecently(scope: string, print: string): boolean {
  const seen = syncedHere.get(scope);
  return seen?.print === print && Date.now() - seen.at < SYNCED_HERE_TTL_MS;
}

function rememberSynced(scope: string, print: string): void {
  if (syncedHere.size >= SYNCED_HERE_MAX) syncedHere.clear();
  syncedHere.set(scope, { print, at: Date.now() });
}

// A missing key is already removed. Retry transient failures once, then leave
// the old sync record intact so a later sync still knows what to remove.
async function removeRuntimeKey(remove: () => Promise<unknown>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await remove();
      return;
    } catch (error) {
      if (error instanceof RuntimeApiError && error.status === 404) return;
      if (attempt > 0 || (error instanceof RuntimeApiError && error.status < 500 && error.status !== 429)) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/**
 * Make the runtime's scope hold exactly `entries`: put changed entries, then
 * drop ones no longer configured (so a rotation never leaves the scope empty
 * in between). An empty set deletes the scope, its model providers with it.
 */
export async function syncKeyScope(
  env: KeyScopeEnv,
  scope: string,
  entries: ScopeEntries,
  fetcher?: typeof globalThis.fetch,
): Promise<void> {
  const print = await fingerprint(entries);
  if (syncedRecently(scope, print)) return;
  const synced = await env.APP_KV.get<{ fingerprint: string; providers: string[]; modelProviders?: string[] }>(syncedKey(scope), "json");
  if (synced?.fingerprint === print) {
    rememberSynced(scope, print);
    return;
  }
  const { providers, modelProviders = {} } = entries;
  const names = Object.keys(providers);
  const modelNames = Object.keys(modelProviders);
  if (names.length === 0 && modelNames.length === 0) {
    if (synced) await removeRuntimeKey(() => deleteKeyScope(env, scope, fetcher));
    await env.APP_KV.delete(syncedKey(scope));
    rememberSynced(scope, print);
    return;
  }
  for (const name of names) await putKeyScopeProvider(env, scope, name, providers[name], fetcher);
  for (const name of modelNames) await putKeyScopeModelProvider(env, scope, name, modelProviders[name], fetcher);
  for (const stale of synced?.providers ?? []) {
    if (!names.includes(stale)) {
      await removeRuntimeKey(() => runtimeApi(env, "DELETE", `/v1/key-scopes/${encodeURIComponent(scope)}/providers/${encodeURIComponent(stale)}`, undefined, {}, fetcher));
    }
  }
  for (const stale of synced?.modelProviders ?? []) {
    if (!modelNames.includes(stale)) await removeRuntimeKey(() => deleteKeyScopeModelProvider(env, scope, stale, fetcher));
  }
  await env.APP_KV.put(syncedKey(scope), JSON.stringify({
    fingerprint: print,
    providers: names,
    ...(modelNames.length ? { modelProviders: modelNames } : {}),
  }));
  rememberSynced(scope, print);
}

type ProviderRecord = { provider: string; credentials_encrypted: string; config: string } | null;

/**
 * Sync an org's BYOK scope from its current AI provider settings (read from
 * OrgDO unless given); on a self-host install with an operator-configured
 * provider, from that provider, which its threads run on whatever the org set.
 */
export async function syncOrgKeyScope(
  env: KeyScopeEnv,
  orgId: string,
  record?: ProviderRecord,
  fetcher?: typeof globalThis.fetch,
): Promise<void> {
  const selfhost = await selfhostScopeProviders(env);
  if (selfhost) {
    await syncKeyScope(env, orgKeyScope(orgId), selfhost, fetcher);
    return;
  }
  const current = record !== undefined
    ? record
    : await (env.ORG.get(env.ORG.idFromName(orgId)) as unknown as { getLlmProviderConfig(capability: string): Promise<ProviderRecord> })
        .getLlmProviderConfig(await mintDoRpcCapability(env, "OrgDO.getLlmProviderConfig"));
  await syncKeyScope(env, orgKeyScope(orgId), await orgScopeProviders(env, current), fetcher);
}

/** Sync the shared hosted scope; false when the gateway is not configured. */
export async function ensureHostedKeyScope(env: KeyScopeEnv, fetcher?: typeof globalThis.fetch): Promise<boolean> {
  const providers = hostedScopeProviders(env);
  if (!providers) return false;
  await syncKeyScope(env, HOSTED_KEY_SCOPE, { providers }, fetcher);
  return true;
}

/** camelRun v2's declaration of a model its catalog lacks: a provider record's `models[<id>]`. */
type V2DeclaredModel = { contextWindow: number; maxTokens: number; input: Array<"text" | "image">; reasoning: boolean };

type V2ScopeProviderPayload = {
  apiKey: string;
  baseUrl?: string | null;
  headers?: Record<string, string>;
  apiStyle?: "openai-chat" | "openai-responses" | "openai-codex" | "anthropic" | "gemini";
  models?: Record<string, V2DeclaredModel>;
};

/**
 * Declared models as camelRun v2 takes them. v2 runs a model id its catalog lacks only on a declaration
 * (`contextWindow` and `maxTokens`, both required), and otherwise fails the run with `model_context_unknown`:
 * the ids of an org's own providers (`custom/<id>`, `bedrock-openai-<region>/openai.gpt-…`) are never in it.
 * A model without an output limit is left out (v2 refuses it), so a run on it fails by that name.
 */
function v2DeclaredModels(models: readonly KeyScopeModel[]): Record<string, V2DeclaredModel> | undefined {
  const out: Record<string, V2DeclaredModel> = {};
  for (const model of models) {
    if (!model.maxOutputTokens) continue;
    out[model.id] = {
      contextWindow: model.contextWindow,
      maxTokens: model.maxOutputTokens,
      input: model.input?.includes("image") ? ["text", "image"] : ["text"],
      reasoning: Boolean(model.reasoning),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Bedrock Claude by the inference-profile ids it runs as in `region` (bedrockInferenceProfileId), declared from
 * the Pi catalog's bare model: the `us-gov.` ids of GovCloud are in no catalog, so v2 needs them declared. A
 * declaration never overrides v2's catalog, which sizes the ids it lists itself.
 */
async function bedrockClaudeDeclarations(
  region: string,
  verifiedModels: readonly VerifiedClaudeModel[] = [],
): Promise<Record<string, V2DeclaredModel> | undefined> {
  const getModel = await catalogGetModel();
  const models: KeyScopeModel[] = [];
  for (const id of BEDROCK_CLAUDE_MODEL_IDS) {
    const pickerModel = replaceLegacyClaudeModelId(id);
    if (needsClaudeApproval(pickerModel) && !verifiedModels.includes(pickerModel)) continue;
    const profile = bedrockInferenceProfileId(id, region);
    // Runtime-only releases have no bare Mantle catalog entry.
    const declared = declaredModel(profile,
      piCatalogModel(getModel, "amazon-bedrock", profile)
      ?? piCatalogModel(getModel, "amazon-bedrock", bedrockConverseModelId(id))
      ?? piCatalogModel(getModel, "amazon-bedrock", `global.${bedrockConverseModelId(id)}`),
    );
    if (declared) models.push(declared);
  }
  return v2DeclaredModels(models);
}

async function v2EntriesFromScope(
  entries: ScopeEntries,
  codex: CodexRoute | null | undefined,
  bedrockRuntime: boolean,
): Promise<Record<string, V2ScopeProviderPayload>> {
  const out: Record<string, V2ScopeProviderPayload> = {};
  for (const [name, entry] of Object.entries(entries.providers)) {
    if (name === "google") {
      out.gemini = { apiKey: entry.apiKey ?? "", apiStyle: "gemini" };
      continue;
    }
    if (name === "amazon-bedrock") {
      const region = BEDROCK_RUNTIME_BASE_URL.exec(entry.baseUrl ?? "")?.[1];
      if (bedrockRuntime) {
        // bedrock-runtime serves the Anthropic Messages API at /anthropic/v1/messages (x-api-key: the Bedrock
        // API key) for every current Claude, by inference-profile id (bedrockInferenceProfileId). An entry
        // without a base URL is the documented us-east-1 default; one naming no bedrock-runtime region is refused.
        if (entry.baseUrl && !region) throw new Error(`The org's Bedrock key scope entry names no bedrock-runtime region (${entry.baseUrl})`);
        const runtimeRegion = region ?? DEFAULT_BEDROCK_SCOPE_REGION;
        const models = await bedrockClaudeDeclarations(runtimeRegion, entries.verifiedClaudeModels);
        out["amazon-bedrock"] = {
          apiKey: entry.apiKey ?? "",
          baseUrl: `https://bedrock-runtime.${runtimeRegion}.amazonaws.com/anthropic`,
          apiStyle: "anthropic",
          ...(models ? { models } : {}),
        };
      } else {
        // `org_<id>`: bedrock-mantle's Anthropic API, bare ids, exactly as earlier releases wrote it, so this
        // scope's records (and their fingerprint) do not change.
        out["amazon-bedrock"] = {
          apiKey: entry.apiKey ?? "",
          baseUrl: `https://bedrock-mantle.${region ?? DEFAULT_BEDROCK_SCOPE_REGION}.api.aws/anthropic`,
          apiStyle: "anthropic",
        };
      }
      continue;
    }
    const headers = entry.headers && Object.keys(entry.headers).length > 0 ? { ...entry.headers } : undefined;
    const baseUrl = name === "openrouter" && entry.baseUrl && !entry.baseUrl.endsWith("/v1")
      ? `${entry.baseUrl.replace(/\/+$/, "")}/v1`
      : entry.baseUrl ?? null;
    out[name] = {
      apiKey: entry.apiKey ?? "",
      ...(baseUrl ? { baseUrl } : {}),
      ...(headers ? { headers } : {}),
      ...(name === "openrouter" ? { apiStyle: "openai-chat" as const } : {}),
    };
  }
  for (const [name, mp] of Object.entries(entries.modelProviders ?? {})) {
    const apiStyle = mp.type === "anthropic-messages"
      ? "anthropic"
      : mp.type === "openai-responses"
        ? "openai-responses"
        : "openai-chat";
    const headers: Record<string, string> = { ...mp.headers };
    let apiKey = mp.apiKey ?? "";
    if (mp.type === "anthropic-messages" && mp.auth === "bearer" && apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
      apiKey = "";
    }
    const models = v2DeclaredModels(mp.models);
    out[name] = {
      apiKey,
      baseUrl: mp.baseUrl,
      apiStyle,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(models ? { models } : {}),
    };
  }
  if (codex) {
    out["openai-codex"] = {
      apiKey: codex.credential,
      baseUrl: codex.upstreamBase,
      apiStyle: "openai-codex",
      headers: {
        ...codex.headers,
        "chatgpt-account-id": codex.accountId,
      },
    };
  }
  return out;
}

/** bedrock-runtime in a region (the region captured): the org's amazon-bedrock scope entry (scopeEntries). */
const BEDROCK_RUNTIME_BASE_URL = /^https:\/\/bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com\/?$/;

const syncedV2Key = (scope: string) => `agent_runtime_v2_key_scope:${scope}`;
type SyncedV2Scope = { fingerprint: string; providers: string[]; byokFingerprint?: string };
const syncedV2Here = new Map<string, SyncedV2Scope & { at: number }>();

async function fingerprintV2(entries: Record<string, V2ScopeProviderPayload>): Promise<string> {
  const canonical = JSON.stringify(canonicalOf(entries));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function syncV2KeyScope(
  env: ChatEnv,
  scope: string,
  entries: ScopeEntries,
  codex?: CodexRoute | null,
): Promise<boolean> {
  const mapped = await v2EntriesFromScope(entries, codex, bedrockRuntimeScope(scope));
  // Ordinary BYOK turns don't load the subscription. They must leave its
  // credential alone, even when rotating the API key in the same scope.
  // An explicit null clears it on subscription replacement or disconnect.
  const print = await fingerprintV2(mapped);
  const matches = (state: SyncedV2Scope) =>
    codex !== null && (state.fingerprint === print || (codex === undefined && state.byokFingerprint === print));
  const seen = syncedV2Here.get(scope);
  if (seen && matches(seen) && Date.now() - seen.at < SYNCED_HERE_TTL_MS) return false;
  const synced = await env.APP_KV.get<SyncedV2Scope>(syncedV2Key(scope), "json");
  if (synced && matches(synced)) {
    if (syncedV2Here.size >= SYNCED_HERE_MAX) syncedV2Here.clear();
    syncedV2Here.set(scope, { ...synced, at: Date.now() });
    return false;
  }
  const names = Object.keys(mapped);
  const keepCodex = codex === undefined && synced?.providers.includes("openai-codex");
  if (keepCodex) names.push("openai-codex");
  if (names.length === 0) {
    if (synced || codex === null) await removeRuntimeKey(() => v2Json(env, `/key-scopes/${encodeURIComponent(scope)}`, { method: "DELETE" }));
    await env.APP_KV.delete(syncedV2Key(scope));
    syncedV2Here.delete(scope);
    return true;
  }
  for (const name of Object.keys(mapped)) {
    await v2Json(env, `/key-scopes/${encodeURIComponent(scope)}/providers/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: mapped[name],
    });
  }
  // The subscription may have been added by another isolate since our last KV read.
  const previous = new Set(synced?.providers);
  if (codex === null) previous.add("openai-codex");
  for (const stale of previous) {
    if (!names.includes(stale)) {
      await removeRuntimeKey(() => v2Json(env, `/key-scopes/${encodeURIComponent(scope)}/providers/${encodeURIComponent(stale)}`, {
        method: "DELETE",
      }));
    }
  }
  // Preserve the full-scope fingerprint format for older workers. When a
  // rotation retained an unseen subscription, only the BYOK hash is known.
  const state: SyncedV2Scope = { fingerprint: print, providers: names };
  if (keepCodex) {
    state.fingerprint = "partial";
    state.byokFingerprint = print;
  } else if (codex) {
    const { "openai-codex": _subscription, ...byok } = mapped;
    state.byokFingerprint = await fingerprintV2(byok);
  }
  await env.APP_KV.put(syncedV2Key(scope), JSON.stringify(state));
  if (syncedV2Here.size >= SYNCED_HERE_MAX) syncedV2Here.clear();
  syncedV2Here.set(scope, { ...state, at: Date.now() });
  return true;
}

/**
 * Sync one of the org's v2 key scopes: `keyScope` is the scope the route runs
 * under (model-routes.ts, v2RuntimeRouteTarget): `org_<id>` by default, or
 * Bedrock Claude's `org_<id>.g2` (v2BedrockRuntimeKeyScope).
 */
export async function syncV2OrgKeyScope(
  env: ChatEnv,
  orgId: string,
  record?: ProviderRecord,
  codex?: CodexRoute | null,
  options: { keyScope?: string } = {},
): Promise<void> {
  const scope = options.keyScope ?? orgKeyScope(orgId);
  if (scope !== orgKeyScope(orgId) && scope !== v2BedrockRuntimeKeyScope(orgId)) {
    throw new Error(`${scope} is not one of the org's v2 key scopes`);
  }
  const entries = await v2OrgScopeEntries(env, orgId, record);
  if (bedrockRuntimeScope(scope) && !entries.providers["amazon-bedrock"]) {
    throw new Error(entries.invalidBedrockRegion
      ? `The org's Bedrock region "${entries.invalidBedrockRegion}" is not a valid AWS region`
      : "The org has no Bedrock key for Bedrock's Claude models");
  }
  const changed = await syncV2KeyScope(env, scope, entries, codex);
  // `org_<id>` changed and holds no Bedrock key: the org left Bedrock, so its Claude scope goes too.
  if (changed && !bedrockRuntimeScope(scope) && !entries.providers["amazon-bedrock"]) {
    await dropV2BedrockRuntimeScope(env, orgId);
  }
}

/**
 * The org's provider settings changed: bring `org_<id>` up to date, and the
 * Bedrock Claude scope with it (made for a Bedrock org, deleted for any other),
 * so neither keeps a key the org replaced.
 */
export async function syncV2OrgKeyScopesOnProviderChange(
  env: ChatEnv,
  orgId: string,
  record: ProviderRecord,
  options: { subscriptionChanged?: boolean } = {},
): Promise<void> {
  const entries = await v2OrgScopeEntries(env, orgId, record);
  syncedV2Here.delete(orgKeyScope(orgId));
  await syncV2KeyScope(env, orgKeyScope(orgId), entries, options.subscriptionChanged ? null : undefined);
  if (entries.providers["amazon-bedrock"]) await syncV2KeyScope(env, v2BedrockRuntimeKeyScope(orgId), entries);
  else await dropV2BedrockRuntimeScope(env, orgId);
}

async function v2OrgScopeEntries(
  env: ChatEnv,
  orgId: string,
  record: ProviderRecord | undefined,
): Promise<ScopeEntries & { invalidBedrockRegion?: string }> {
  const selfhost = await selfhostScopeProviders(env);
  if (selfhost) return selfhost;
  const current = record !== undefined
    ? record
    : await (env.ORG.get(env.ORG.idFromName(orgId)) as unknown as { getLlmProviderConfig(capability: string): Promise<ProviderRecord> })
        .getLlmProviderConfig(await mintDoRpcCapability(env, "OrgDO.getLlmProviderConfig"));
  const entries = await orgScopeProviders(env, current);
  if (current?.provider === "bedrock" && !entries.providers["amazon-bedrock"]) {
    const region = bedrockScopeRegion(parseStoredLlmProviderConfig(current.config));
    if (!/^[a-z0-9-]+$/.test(region)) return { ...entries, invalidBedrockRegion: region };
  }
  return entries;
}

async function dropV2BedrockRuntimeScope(env: ChatEnv, orgId: string): Promise<void> {
  const scope = v2BedrockRuntimeKeyScope(orgId);
  if (!await env.APP_KV.get(syncedV2Key(scope))) return;
  await removeRuntimeKey(() => v2Json(env, `/key-scopes/${encodeURIComponent(scope)}`, { method: "DELETE" }));
  await env.APP_KV.delete(syncedV2Key(scope));
  syncedV2Here.delete(scope);
}
