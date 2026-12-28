import { waitUntil, WorkerEntrypoint } from "cloudflare:workers";
import { isDeepStrictEqual } from "node:util";
import { v2RuntimeConfigured } from "../../../src/lib/agent-runtime-shared";
import {
  CAMELRUN_APP_TIMEOUT_MS,
  appAgentContextApp,
  appAgentKeyPrefix,
  camelRunUnavailableResponse,
  matchCamelRunAppRoute,
  type AppAgentOperation,
} from "./camelrun-app-routes";
import { getWorkspaceModelPickerStateForOrg, selectNewThreadModel } from "../../../src/lib/chat-do.server";
import { mintDoRpcCapability } from "../../../src/lib/do-rpc-capability";
import { getVerifiedClaudeModels, needsClaudeApproval, replaceLegacyClaudeModelId } from "../../../src/lib/llm-provider-config";
import { APP_AGENT_RESERVED_CONTEXT_KEYS } from "./app-agent-tools";
import { checkHostedModelAccess, HostedModelAccessDenied, type AIVirtualBindingProps } from "./ai-virtual-binding";
import { HostedModelFallbackRequiredError } from "./chat-thread/pi-model-config";
import { orgKeyScope, v2BedrockRuntimeKeyScope } from "./agent-runtime/key-scopes";
import { isAzureCamelCodeModel, v2RuntimeRouteTarget, v2WireKeyScope } from "./agent-runtime/model-routes";
import { resolveThreadRuntimeRoute, RuntimeRunRefused, syncV2RouteKeyScope } from "./agent-runtime/run-gates";
import { RuntimeApiError } from "./agent-runtime/runtime-api";
import {
  isRuntimeFundingError,
  reportRuntimeFundingBlocked,
  RUNTIME_FUNDING_UNAVAILABLE_CODE,
  RUNTIME_FUNDING_USER_MESSAGE,
} from "./agent-runtime/runtime-funding";
import { v2AgentPath, v2Fetch, type V2Agent } from "./agent-runtime/runtime-v2";
import { recordObservabilityEvent } from "./observability";
import { awaitRpc, materializeRpcResult } from "./rpc-result";
import type { AppAgentSlotReservation } from "./identity/org/app-agent-run-slots";
import type { Env } from "./types";
import type { VirtualServiceScope } from "./virtual-service-scope";

const APP_AGENT_DEFAULT_RUN_SPEND_USD = 1;
const APP_AGENT_MAX_RUN_SPEND_USD = 25;
const agentFields = [
  "instructions",
  "language",
  "thinkingLevel",
  "tools",
  "mcpServers",
  "builtins",
  "approvalRequired",
  "queue",
  "compactThresholdTokens",
  // compactOnIdle is not offered: camelRun bills idle and manual compaction
  // to the tenant without a usage event, so the org could not be charged.
  "toolIdentity",
  "model",
];
const runFields = [
  "prompt",
  "actor",
  "idempotencyKey",
  "wait",
  "outputSchema",
  "outputSchemaRetries",
  "maxSteps",
  "spendLimitUsd",
  "whileRunning",
  "outcome",
];
const builtins = ["files", "codemode", "images", "web_search", "web_fetch", "human", "tool_search"];

type Fields = Record<string, unknown>;
type StoredAppAgent = Fields & Pick<V2Agent, "activeRunId" | "lastRun"> & {
  toolIdentity?: { context?: { billing?: string } };
};
export type CamelRunAppServiceProps = AIVirtualBindingProps & { appId?: string; appInstanceId?: string | null };
type Scope = Pick<VirtualServiceScope<Env, CamelRunAppServiceProps>, "env" | "props">;
type Billing = "hosted" | "byok";

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: HeadersInit,
  ) {
    super(message);
  }
}

function invalid(message: string, code = "invalid_request"): never {
  throw new Refusal(400, code, message);
}
function errorResponse(status: number, code: string, message: string, headers?: HeadersInit) {
  return Response.json({ error: { code, message } }, { status, headers });
}
function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validateFields(body: Fields, allowed: string[], code: string) {
  const unsupported = Object.keys(body).filter((field) => !allowed.includes(field));
  if (!unsupported.length) return;
  const hint = unsupported.includes("spendLimitUsd") ? " Set spendLimitUsd on each run." : "";
  invalid(`Fields unavailable in camelAI apps: ${unsupported.join(", ")}.${hint}`, code);
}
function validateAgentKey(value: unknown): string {
  if (typeof value !== "string" || !value.length || [...value].length > 200 || /[\p{Cc}/]/u.test(value)) {
    invalid("Agent keys must be 1–200 characters without slashes or control characters.", "invalid_agent_key");
  }
  return value;
}

// camelRun trims trailing whitespace on PUT and fork. Escape only keys that
// would be trimmed, including a literal run of escapes after that whitespace.
function wireKey(prefix: string, key: string): string {
  return prefix + (/\s~*$/u.test(key) ? key + "~" : key);
}
function publicAgent(agent: unknown, prefix: string) {
  if (!isObject(agent) || typeof agent.key !== "string" || !agent.key.startsWith(prefix)) {
    throw new Error("Invalid scoped agent response");
  }
  const suffix = agent.key.slice(prefix.length);
  const key = /\s~+$/u.test(suffix) ? suffix.slice(0, -1) : suffix;
  const result: Fields = { ...agent, id: key, key };
  delete result.agentToken;
  return result;
}

// What camelRun's PUT answers, so an unchanged upsert looks like a written one.
function unchangedUpsertResponse(stored: Fields) {
  if (typeof stored.id !== "string" || !stored.id) throw new Error("Invalid stored agent id");
  return {
    id: stored.id,
    key: stored.key,
    repoId: stored.repoId ?? null,
    branch: stored.branch ?? null,
    model: stored.model ?? null,
    effectiveModel: stored.model ?? null,
    language: stored.language ?? null,
    engine: "pi",
    created: false,
  };
}

function containsRedactedValue(value: unknown): boolean {
  if (typeof value === "string") return value.includes("***");
  if (Array.isArray(value)) return value.some(containsRedactedValue);
  return isObject(value) && Object.values(value).some(containsRedactedValue);
}

function agentConfigMatches(stored: Fields, upsert: Fields): boolean {
  // camelRun reads back credentials in these fields as "***", so a match there proves nothing.
  if (containsRedactedValue(upsert.mcpServers) || containsRedactedValue(upsert.tools)) return false;
  // v2 merges top-level fields. Within each supplied field the whole value is replaced.
  return Object.entries(upsert).every(([field, value]) => isDeepStrictEqual(value, stored[field]));
}

function rewrittenJson(response: Response, value: unknown) {
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("Content-Encoding");
  headers.delete("ETag");
  return Response.json(value, { status: response.status, statusText: response.statusText, headers });
}

function actor(value: unknown) {
  if (value === undefined) return "app-user";
  if (typeof value !== "string" || !value.trim() || [...value].length > 150)
    invalid("actor must be a nonempty string of at most 150 characters.");
  return value;
}

async function sanitizeUpsert(scope: Scope, key: string, body: Fields) {
  const code = "invalid_agent_config";
  validateFields(body, agentFields, code);
  if (body.builtins !== undefined) {
    if (!Array.isArray(body.builtins)) invalid("builtins must be an array.", code);
    for (const name of body.builtins) {
      if (!builtins.includes(name)) invalid(`${name} is not available to camelAI apps yet`, code);
    }
  }
  const identity = body.toolIdentity === undefined ? {} : body.toolIdentity;
  if (!isObject(identity)) invalid("toolIdentity must be an object.", code);
  validateFields(identity, ["subject", "context"], code);
  const custom = identity.context === undefined ? {} : identity.context;
  if (!isObject(custom)) invalid("toolIdentity.context must be an object.", code);
  for (const field of APP_AGENT_RESERVED_CONTEXT_KEYS) {
    if (Object.hasOwn(custom, field)) invalid(`toolIdentity.context.${field} is reserved by camelAI.`, code);
  }
  if (identity.subject !== undefined && (typeof identity.subject !== "string" || !identity.subject.trim())) {
    invalid("toolIdentity.subject must be a nonempty string.", code);
  }
  if (body.mcpServers !== undefined) {
    if (!Array.isArray(body.mcpServers)) invalid("mcpServers must be an array.", code);
    body.mcpServers = body.mcpServers.map((server: unknown) => {
      if (!isObject(server) || typeof server.url !== "string" || !URL.canParse(server.url))
        invalid("Invalid mcpServers URL.", code);
      return new URL(server.url).pathname === "/__camelai/agent-tools"
        ? { ...server, auth: { type: "runtime" } }
        : server;
    });
  }
  const {
    env,
    props: { orgId, workspaceId, appId, appInstanceId, userId },
  } = scope;
  const picker = await getWorkspaceModelPickerStateForOrg(env, orgId, workspaceId);
  const requested = body.model === undefined ? picker.defaultModel : body.model;
  if (body.model === null) invalid("model must be a string.", code);
  let selectedModel;
  try {
    selectedModel = selectNewThreadModel(picker, requested).model;
  } catch {
    invalid(`Model ${JSON.stringify(requested)} is unavailable for this app.`, code);
  }
  const context = {
    orgId,
    workspaceId,
    threadId: `app:${appId}`,
    userId: userId ?? null,
    userName: null,
    userEmail: null,
  };
  const resolved = await resolveThreadRuntimeRoute(env, context, {
    selectedModel,
    allowFallback: body.model === undefined,
    persistFallback: false,
  }).catch((error) => {
    if (error instanceof RuntimeRunRefused || error instanceof HostedModelFallbackRequiredError) {
      invalid(`Model ${requested} is unavailable for this app. ${error.message}`, code);
    }
    throw error;
  });
  if (!resolved.route) invalid(`Model ${requested} cannot run on camelRun.`, code);
  if (resolved.route.kind === "codex")
    invalid(`Model ${requested} uses a ChatGPT subscription, which is unavailable for app agents.`, code);
  await syncV2RouteKeyScope(env, context, resolved);
  const target = v2RuntimeRouteTarget(resolved.route, orgId);
  const keyScope = v2WireKeyScope(target.keyScope);
  return {
    ...body,
    model: target.model,
    keyScope,
    toolIdentity: {
      // v2 requires a nonblank subject when supplying any context.
      subject: identity.subject ?? (key.trim() ? key : "app-agent"),
      context: {
        ...custom,
        org: orgId,
        workspace: workspaceId,
        app: appAgentContextApp(appId, appInstanceId),
        key,
        billing: keyScope ? "byok" : "hosted",
      },
    },
  };
}

function readAppAgentIdentity(state: unknown, props: CamelRunAppServiceProps, key: string) {
  const identity = isObject(state) ? state.toolIdentity : null;
  const ctx = isObject(identity) ? identity.context : null;
  if (
    !isObject(identity) ||
    !isObject(ctx) ||
    ctx.org !== props.orgId ||
    ctx.workspace !== props.workspaceId ||
    ctx.app !== appAgentContextApp(props.appId, props.appInstanceId) ||
    ctx.key !== key ||
    (ctx.billing !== "hosted" && ctx.billing !== "byok")
  ) {
    throw new Refusal(
      409,
      "agent_scope_mismatch",
      "Agent billing or ownership does not match this app. Upsert the agent before starting a run.",
    );
  }
  // A fork copies its source's model and key scope inside camelRun. Reject an
  // inconsistent snapshot if that source was reconfigured during the fork.
  const keyScope = isObject(state) ? state.keyScope : undefined;
  const validScope =
    ctx.billing === "hosted"
      ? keyScope === null
      : keyScope === orgKeyScope(props.orgId) || keyScope === v2BedrockRuntimeKeyScope(props.orgId);
  if (!validScope)
    throw new Refusal(
      409,
      "agent_scope_mismatch",
      "The agent's key scope does not match its billing context. Upsert the agent again.",
    );
  return { subject: identity.subject, context: ctx, billing: ctx.billing as Billing, keyScope };
}

/** Existing app agents and their forks can outlive the policy used at upsert. */
async function checkStoredAppModel({ env, props }: Scope, agent: Fields, billing: Billing) {
  const model = typeof agent.model === "string" ? agent.model : agent.effectiveModel;
  if (typeof model !== "string") return;
  const org = env.ORG.get(env.ORG.idFromName(props.orgId));
  if (billing === "hosted" && isAzureCamelCodeModel(model)) {
    const picker = materializeRpcResult(await awaitRpc(org.getModelPickerConfig()));
    if (picker.policy?.allow_camel_code === false) {
      throw new Refusal(403, "model_unavailable", "Your organization disabled camelCode. Upsert the agent with another model.");
    }
    return;
  }
  const [route, ...parts] = model.split("/");
  const provider = route === "amazon-bedrock" ? "bedrock" : route;
  if (provider !== "bedrock" && provider !== "anthropic" && provider !== "openrouter") return;
  const claude = replaceLegacyClaudeModelId(parts.at(-1)?.replace(/:nitro$/, "") ?? "");
  if (!needsClaudeApproval(claude)) return;
  const record = materializeRpcResult(await awaitRpc(
    org.getLlmProviderConfig(await mintDoRpcCapability(env, "OrgDO.getLlmProviderConfig")),
  ));
  if (billing !== "byok" || record?.provider !== provider || !getVerifiedClaudeModels(record).includes(claude)) {
    throw new Refusal(403, "model_unavailable", "This Claude model requires approval on the current provider. Upsert the agent with an available model.");
  }
}

async function sanitizeRun(scope: Scope, body: Fields, billing: Billing) {
  validateFields(body, runFields, "invalid_run_config");
  if (body.whileRunning !== undefined && body.whileRunning !== "queue")
    invalid('App runs require whileRunning: "queue".', "invalid_run_config");
  const requested = body.spendLimitUsd === undefined ? APP_AGENT_DEFAULT_RUN_SPEND_USD : body.spendLimitUsd;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested < 0)
    invalid("spendLimitUsd must be a finite non-negative number.", "invalid_run_config");
  const runActor = actor(body.actor);
  const credit =
    billing === "hosted" ? (await checkHostedModelAccess(scope.env, scope.props)).remainingCreditUsd : null;
  if (credit !== null && !Number.isFinite(credit)) throw new Error("Invalid credit balance");
  return {
    ...body,
    actor: runActor,
    wait: false,
    whileRunning: "queue",
    spendLimitUsd: Math.min(requested, APP_AGENT_MAX_RUN_SPEND_USD, credit ?? Infinity),
  };
}

async function jsonBody(request: Request) {
  if (!request.body) return {};
  const value: unknown = await request.json().catch(() => invalid("Expected a JSON object."));
  if (!isObject(value)) invalid("Expected a JSON object.");
  return value;
}

const queryFields: Partial<Record<AppAgentOperation, string[]>> = {
  agent_list: ["cursor", "limit"],
  run_get: ["by"],
  events: ["after", "runId", "follow"],
  history: ["after", "before", "limit"],
};

// The request deadline owns the reservation, including an RPC that is still
// in flight when the upstream request is aborted.
function appRunSlot({ env, props }: Scope) {
  const org = env.ORG.get(env.ORG.idFromName(props.orgId));
  let pending: Promise<AppAgentSlotReservation> | undefined;
  let slotId: string | null = null;
  return {
    async reserve(agentId: string, signal: AbortSignal) {
      signal.throwIfAborted();
      pending = awaitRpc(org.reserveAppAgentRunSlot({
        appId: props.appId!, agentId,
      })).then(result => materializeRpcResult(result));
      const result = await pending;
      pending = undefined;
      if (!result.ok) {
        const { active, limit } = result;
        recordObservabilityEvent(env, { event: "app_agent_run_cap", component: "app_agents",
          operation: "run_start", status: "refused", orgId: props.orgId, workspaceId: props.workspaceId,
          count: active, size: limit });
        throw new Refusal(429, "app_agent_busy",
          `This app already has ${limit} agent replies in progress, the most its plan allows. Try again in a moment.`,
          { "Retry-After": "5" });
      }
      slotId = result.slotId;
      signal.throwIfAborted();
    },
    async bind(response: Response) {
      if (!slotId) return;
      const run = await response.clone().json<{ id?: unknown; status?: string }>();
      if (typeof run?.id !== "string" || !run.id) throw new Error("Missing camelRun run id");
      await awaitRpc(org.bindAppAgentRunSlot(slotId, run.id));
      // An idempotent retry can return an already settled run.
      if (["completed", "failed", "cancelled", "input_required"].includes(run.status ?? "")) {
        await awaitRpc(org.releaseAppAgentRunSlot({ runId: run.id }));
      }
    },
    async release() {
      // If the caller left during admission, let reserve receive the slot id first.
      if (pending) await pending.catch(() => undefined);
      if (slotId) await awaitRpc(org.releaseAppAgentRunSlot({ slotId }));
    },
  };
}

async function proxyRequest(
  scope: Scope,
  request: Request,
  url: URL,
  route: NonNullable<ReturnType<typeof matchCamelRunAppRoute>>,
  slot?: ReturnType<typeof appRunSlot>,
) {
  const { env, props } = scope;
  if (!props.workspaceId || !props.orgId) throw new Error("Missing app scope");
  const { operation, segment, action, id } = route;
  const prefix = appAgentKeyPrefix(props.appId, props.appInstanceId);
  const key = segment ? validateAgentKey(decodeURIComponent(segment)) : "";
  const agentPath = v2AgentPath(wireKey(prefix, key));
  const path = key
    ? [agentPath, action, id && encodeURIComponent(decodeURIComponent(id))].filter(Boolean).join("/")
    : url.pathname.slice("/v2".length);
  const query = new URLSearchParams();
  for (const field of queryFields[operation] ?? []) {
    const value = url.searchParams.get(field);
    if (value !== null) query.set(field, value);
  }
  const headers = new Headers();
  for (const header of operation === "events"
    ? ["Accept", "Last-Event-ID"]
    : operation === "agent_upsert"
      ? ["If-None-Match"]
      : []) {
    const value = request.headers.get(header);
    if (value !== null) headers.set(header, value);
  }
  if (operation === "agent_list") {
    const paged = query.has("limit") || query.has("cursor");
    // Without limit/cursor the upstream returns its whole tenant and ignores prefix.
    if (!query.has("limit")) query.set("limit", paged ? "50" : "200");
    query.set("prefix", prefix);
    const agents: Fields[] = [];
    for (;;) {
      const response = await v2Fetch(env, path + "?" + query, { signal: request.signal });
      if (!response.ok) return response;
      const page = await response.json<{ agents: Fields[]; nextCursor?: string; total: number }>();
      agents.push(...page.agents.map((item) => publicAgent(item, prefix)));
      if (paged) return rewrittenJson(response, { agents, total: page.total, nextCursor: page.nextCursor });
      if (!page.nextCursor) return rewrittenJson(response, { agents });
      if (Number(page.nextCursor) <= Number(query.get("cursor") ?? 0))
        throw new Error("Invalid agent list cursor");
      query.set("cursor", page.nextCursor);
    }
  }

  let body = request.method === "POST" || request.method === "PUT" ? await jsonBody(request) : undefined;
  if (body && operation === "agent_upsert") {
    const upsert = await sanitizeUpsert(scope, key, body);
    if (!headers.has("If-None-Match")) {
      const response = await v2Fetch(env, agentPath, { signal: request.signal });
      if (response.status === 404) {
        await response.body?.cancel();
      } else {
        if (!response.ok) return response;
        const stored = await response.json<StoredAppAgent>();
        // A run pays with the key scope it started with, but camelRun labels its usage with the agent's
        // current context, which is how the org is charged. Keep billing fixed while a run is open.
        const openRun = stored.activeRunId != null || ["queued", "running", "input_required"].includes(stored.lastRun?.status ?? "");
        if (openRun && stored.toolIdentity?.context?.billing !== upsert.toolIdentity.context.billing) {
          throw new Refusal(409, "agent_busy", "The agent's billing changed while a run is in progress. Try again once the run ends.");
        }
        if (agentConfigMatches(stored, upsert)) {
          return rewrittenJson(response, publicAgent(unchangedUpsertResponse(stored), prefix));
        }
      }
    }
    body = upsert;
  }
  if (body && (operation === "run_start" || operation === "fork")) {
    const state = await v2Fetch(env, agentPath, { signal: request.signal });
    if (!state.ok) return state;
    const agent = await state.json<Fields>();
    const identity = readAppAgentIdentity(agent, props, key);
    await checkStoredAppModel(scope, agent, identity.billing);
    if (operation === "run_start") {
      // Pin the scope that admission checked, including null for hosted. An
      // app cannot supply this field or change it while the request is queued.
      body = { ...(await sanitizeRun(scope, body, identity.billing)), keyScope: identity.keyScope };
      if (!slot || typeof agent.id !== "string" || !agent.id) throw new Error("Missing camelRun agent id");
      await slot.reserve(agent.id, request.signal);
    } else {
      validateFields(body, ["key", "atSeq", "atCommit", "forkRepo", "instructions"], "invalid_request");
      const child = validateAgentKey(body.key);
      body = {
        ...body,
        key: wireKey(prefix, child),
        toolIdentity: {
          subject: identity.subject,
          context: { ...identity.context, key: child },
        },
      };
    }
  }
  if (body && operation === "input_answer") {
    validateFields(body, ["approved", "answer", "message", "actor", "wait"], "invalid_request");
    body = { ...body, wait: false, actor: actor(body.actor) };
  }
  if (body) headers.set("Content-Type", "application/json");
  const response = await v2Fetch(env, path + (query.size ? "?" + query : ""), {
    method: request.method,
    headers,
    signal: request.signal,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.ok && ["agent_get", "agent_upsert", "fork"].includes(operation)) {
    return rewrittenJson(response, publicAgent(await response.json(), prefix));
  }
  return response;
}

async function proxyResponse(
  scope: Scope,
  request: Request,
  url: URL,
  route: NonNullable<ReturnType<typeof matchCamelRunAppRoute>>,
  slot?: ReturnType<typeof appRunSlot>,
) {
  const response = await proxyRequest(scope, request, url, route, slot);
  if (response.status === 402) {
    const failure = await response
      .clone()
      .json<{ error?: { code?: string; message?: string } }>()
      .catch(() => null);
    const detail = failure?.error;
    if (isRuntimeFundingError(detail?.code, detail?.message)) {
      reportRuntimeFundingBlocked(
        scope.env,
        { code: detail?.code, message: detail?.message ?? "" },
        {
          operation: route.operation,
          orgId: scope.props.orgId,
          workspaceId: scope.props.workspaceId,
        },
      );
      await response.body?.cancel();
      return errorResponse(402, RUNTIME_FUNDING_UNAVAILABLE_CODE, RUNTIME_FUNDING_USER_MESSAGE);
    }
  }
  if (!slot && (!response.body || response.headers.get("Content-Type")?.split(";")[0].trim() === "text/event-stream")) {
    return response;
  }
  const buffered = new Response(response.body ? await response.arrayBuffer() : null, response);
  if (buffered.ok && slot) await slot.bind(buffered);
  return buffered;
}

export function createCamelRunAppService(scope: Scope, timeoutMs = CAMELRUN_APP_TIMEOUT_MS) {
  return {
    async fetch(request: Request): Promise<Response> {
      const start = Date.now();
      const url = new URL(request.url);
      const route = matchCamelRunAppRoute(request.method, url.pathname);
      const operation = route?.operation ?? "blocked_route";
      const controller = new AbortController();
      const timeout = new Error("camelRun did not respond within the app request deadline.");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const signal = AbortSignal.any([request.signal, controller.signal]);
      let onAbort: (() => void) | undefined;
      let slot: ReturnType<typeof appRunSlot> | undefined;
      let status = "error";
      let statusCode = 502;
      try {
        if (!v2RuntimeConfigured(scope.env)) {
          status = "refused";
          statusCode = 501;
          return camelRunUnavailableResponse();
        }
        if (!route)
          throw new Refusal(
            403,
            "not_available_in_apps",
            `${request.method} ${url.pathname} is not available in camelAI apps.`,
          );
        signal.throwIfAborted();
        if (operation === "run_start") slot = appRunSlot(scope);
        const response = await Promise.race([
          proxyResponse(scope, new Request(request, { signal }), url, route, slot),
          new Promise<never>((_, reject) => {
            onAbort = () => reject(controller.signal.aborted ? timeout : signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
            timer = setTimeout(() => controller.abort(), timeoutMs);
          }),
        ]);
        signal.throwIfAborted();
        statusCode = response.status;
        status = response.ok ? "ok" : `upstream_${statusCode}`;
        return response;
      } catch (error) {
        if (error === timeout) {
          statusCode = 504;
          return errorResponse(statusCode, "runtime_timeout", timeout.message);
        }
        if (error instanceof Refusal || error instanceof HostedModelAccessDenied) {
          status = "refused";
          statusCode = error instanceof Refusal ? error.status : 402;
          return errorResponse(statusCode, error.code, error.message, error instanceof Refusal ? error.headers : undefined);
        }
        if (error instanceof URIError) {
          status = "refused";
          statusCode = 400;
          return errorResponse(400, "invalid_request", "Invalid URL encoding.");
        }
        if (error instanceof RuntimeApiError) {
          statusCode = error.status;
          status = `upstream_${statusCode}`;
          return errorResponse(statusCode, error.code ?? "runtime_error", error.message);
        }
        status = "error";
        statusCode = 502;
        return errorResponse(statusCode, "runtime_error", "camelAI could not complete the camelRun request.");
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
        if (slot && status !== "ok") {
          const cleanup = slot.release().catch(() =>
            console.error("[app_agents] Failed to release run reservation", { orgId: scope.props.orgId }));
          // A pending reserve RPC must not hold the timeout response open.
          if (signal.aborted) waitUntil(cleanup);
          else await cleanup;
        }
        recordObservabilityEvent(scope.env, {
          event: "app_agent_proxy",
          component: "app_agents",
          operation,
          status,
          orgId: scope.props.orgId,
          workspaceId: scope.props.workspaceId,
          durationMs: Date.now() - start,
          statusCode,
        });
      }
    },
  };
}

export class CamelRunAppService extends WorkerEntrypoint<Env, CamelRunAppServiceProps> {
  fetch(request: Request) {
    return createCamelRunAppService({ env: this.env, props: this.ctx.props }).fetch(request);
  }
}
