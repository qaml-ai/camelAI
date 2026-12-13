import { defaultReactRouterScaffoldFiles, replaceScaffoldFile, updateScaffoldJson, type ProjectScaffoldFile } from "./project-scaffold";
import { SHADCN_NPM_PACKAGE_VERSIONS, SHADCN_REGISTRY } from "./shadcn-registry.generated";

// shadcn/ui chat primitives the chat UI is built from, on top of the seeded defaults.
const CHAT_SHADCN_COMPONENTS = ["bubble", "empty", "input-group", "marker", "message", "message-scroller", "spinner"];

function addShadcnComponents(files: ProjectScaffoldFile[], names: string[]): void {
  const dependencies = new Set<string>();
  const seen = new Set<string>();
  const queue = [...names];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const item = SHADCN_REGISTRY[name];
    if (!item) throw new Error(`The ai-chat scaffold requires the bundled shadcn component "${name}"`);
    queue.push(...item.registryDependencies);
    for (const dependency of item.dependencies) dependencies.add(dependency);
    for (const registryFile of item.files) replaceScaffoldFile(files, registryFile.path, registryFile.content);
  }
  updateScaffoldJson(files, "/package.json", (pkg) => {
    const packageDependencies = pkg.dependencies as Record<string, string>;
    for (const name of dependencies) {
      if (packageDependencies[name]) continue;
      const version = SHADCN_NPM_PACKAGE_VERSIONS[name];
      if (!version) throw new Error(`Missing bundled version for shadcn dependency ${name}`);
      packageDependencies[name] = version;
    }
  });
}

export function aiChatScaffoldFiles(projectName: string, scriptName: string): ProjectScaffoldFile[] {
  const files = defaultReactRouterScaffoldFiles(projectName, scriptName);
  const file = (path: string, content: string) => replaceScaffoldFile(files, path, content);
  updateScaffoldJson(files, "/package.json", (pkg) => {
    (pkg.dependencies as Record<string, string>)["@camelai/run"] = "2.0.1";
  });
  addShadcnComponents(files, CHAT_SHADCN_COMPONENTS);

  file("/workers/camelrun-binding.ts", `export interface CamelRunBinding {
  fetch(request: Request): Promise<Response>;
}`);

  file("/workers/app.ts", `import { createRequestHandler } from "react-router";
import { handleAgentToolsRequest } from "../app/lib/agent-tools.server";
import type { CamelAiBinding } from "./camelai-binding";
import type { CamelRunBinding } from "./camelrun-binding";

export interface Env {
  ASSETS?: { fetch(request: Request): Promise<Response> | Response };
  CAMELAI: CamelAiBinding;
  CAMELRUN: CamelRunBinding;
}

declare module "react-router" {
  interface AppLoadContext {
    cloudflare: { env: Env; ctx: ExecutionContext };
  }
}

const requestHandler = createRequestHandler(() => import("virtual:react-router/server-build"), import.meta.env.MODE);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { pathname } = new URL(request.url);
    if (pathname === "/__camelai/agent-tools") return handleAgentToolsRequest(request, env);
    if (env.ASSETS && (request.method === "GET" || request.method === "HEAD") &&
        (pathname.startsWith("/assets/") || pathname.includes("."))) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return asset;
    }
    return requestHandler(request, { cloudflare: { env, ctx } });
  },
} satisfies ExportedHandler<Env>;`);

  file("/app/lib/camelrun.server.ts", `import { CamelRun, CamelRunError } from "@camelai/run";
import type { Env } from "../../workers/app";
import { AppAgentBusy } from "./chat-state";

const baseUrl = "https://camelrun.internal";

export function camelRun(env: Env) {
  return new CamelRun({
    baseUrl,
    apiKey: "camelai-app",
    // SDK 2.0.1 types allow generic Uint8Array bodies. These v2 requests carry JSON strings.
    fetch: async (input, init) => {
      const request = new Request(input, init as RequestInit);
      const response = await env.CAMELRUN.fetch(request);
      // SDK 2.0.1 drops response headers when constructing a CamelRunError.
      if (response.status === 429 && request.method === "POST" && new URL(request.url).pathname.endsWith("/runs")) {
        const detail = await response.clone().json<{ error?: { code?: string; message: string } }>().catch(() => null);
        if (detail?.error?.code === "app_agent_busy") {
          throw new AppAgentBusy(detail.error.message, response.headers.get("Retry-After"));
        }
      }
      return response;
    },
  });
}

// SDK 2.0.1 exposes decoded events, but the browser needs the original SSE bytes.
// The runs and inputs collections and the events page cursor also require raw GETs.
export async function agentRead(env: Env, key: string, path: string, init?: RequestInit) {
  const response = await env.CAMELRUN.fetch(new Request(baseUrl + "/v2/agents/" + encodeURIComponent(key) + "/" + path, init));
  if (!response.ok) {
    const text = await response.text();
    let detail;
    try { detail = JSON.parse(text); } catch { /* Non-JSON upstream error. */ }
    const error = detail?.error;
    const message = typeof error === "string" ? error : error?.message ?? detail?.message;
    throw new CamelRunError(message || text || response.statusText, {
      code: error?.code ?? "http_" + response.status, status: response.status,
    });
  }
  return response;
}`);

  file("/app/lib/agent.server.ts", `import type { AgentConfig } from "@camelai/run";
import type { Env } from "../../workers/app";
import { appToolsServer } from "./agent-tools.server";
import { camelRun } from "./camelrun.server";

// The app's agent. It runs on camelRun; every conversation uses this configuration.
// Write the instructions for the product: who the agent works for, what it helps with,
// and when to use which tool. Leave model out to use the workspace's default model.
export const AGENT = {
  instructions: [
    "You are a friendly, capable assistant. Answer clearly and concisely, and use Markdown when it helps.",
    "Use get_current_time for the current date or time anywhere. Search the web when a question needs current information, and say where it came from.",
  ].join(" "),
  builtins: ["web_search", "web_fetch"],
} satisfies AgentConfig;

export const agentKey = (conversationId: string) => "chat-" + conversationId;
export const actorFor = (conversationId: string) => "visitor-" + conversationId;

const cookieName = "__Host-agent_conversation";
const uuid = /^[\\da-f]{8}-[\\da-f]{4}-4[\\da-f]{3}-[89ab][\\da-f]{3}-[\\da-f]{12}$/i;

export function readConversationId(request: Request): string | null {
  for (const pair of (request.headers.get("Cookie") ?? "").split(";")) {
    const equals = pair.indexOf("=");
    if (equals < 0 || pair.slice(0, equals).trim() !== cookieName) continue;
    const value = pair.slice(equals + 1).trim();
    if (uuid.test(value)) return value;
  }
  return null;
}

export function conversation(current: string | null, fresh: boolean) {
  const id = (!fresh && current) || crypto.randomUUID();
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (id !== current) headers.set("Set-Cookie", cookieName + "=" + id + "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000");
  return { id, headers };
}

export function ensureAgent(env: Env, request: Request, conversationId: string) {
  return camelRun(env).agents.upsert(agentKey(conversationId), { ...AGENT, mcpServers: [appToolsServer(request)] });
}`);

  file("/app/lib/agent-tool-labels.ts", `// Use the qualified MCP name (<server>__<tool>) for app tool labels.
export const toolLabels = {
  app__get_current_time: "Checking the time",
  codemode: "Running tools",
  web_search: "Searching the web",
  web_fetch: "Reading a web page",
} satisfies Record<string, string>;

export function toolLabel(name: string) {
  if (Object.hasOwn(toolLabels, name)) return toolLabels[name as keyof typeof toolLabels];
  const words = (name.split("__").pop() || name).replace(/[_-]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}`);

  file("/app/lib/agent-tools.server.ts", `import type { McpServerConfig } from "@camelai/run";
import type { Env } from "../../workers/app";

export interface AgentToolIdentity {
  agent: string;
  subject: string | null;
  actor: string | null;
  context: Record<string, unknown>;
  runId: string | null;
  toolCallId: string | null;
  approval: { input: string; by: Record<string, unknown>; at: number } | null;
  origin: Record<string, unknown> | null;
}

type Fields = Record<string, unknown>;
type Tool = {
  description: string;
  inputSchema: { type: "object"; properties: Fields; required?: string[]; additionalProperties?: boolean };
  run(args: Fields, context: { env: Env; identity: AgentToolIdentity }): unknown;
};

export function defineTools<T extends Record<string, Tool>>(definitions: T): T {
  return definitions;
}

// The agent's tools. The model sees each one as app__<name>; give it a label in
// agent-tool-labels.ts. camelAI verifies every call comes from this app's own agent:
// authorize from \`identity\` (who the agent works for and who is asking), never from arguments.
const tools: Record<string, Tool> = defineTools({
  get_current_time: {
    description: "Get the current date and time, in an optional IANA time zone (defaults to UTC).",
    inputSchema: {
      type: "object",
      properties: { timeZone: { type: "string", description: "IANA time zone, for example America/Chicago" } },
      additionalProperties: false,
    },
    run({ timeZone = "UTC" }) {
      if (typeof timeZone !== "string") throw new Error("timeZone must be an IANA time zone string.");
      const now = new Date();
      const formatter = new Intl.DateTimeFormat("en-US", { timeZone, dateStyle: "full", timeStyle: "long" });
      return { iso: now.toISOString(), timeZone: formatter.resolvedOptions().timeZone, localTime: formatter.format(now) };
    },
  },
});

export function appToolsServer(request: Request): McpServerConfig {
  const url = new URL("/__camelai/agent-tools", request.url);
  url.protocol = "https:";
  return { name: "app", url: url.href, auth: { type: "runtime" }, deferred: false };
}

function object(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readIdentity(header: string | null): AgentToolIdentity | null {
  if (!header || !/^[A-Za-z0-9_-]+={0,2}$/.test(header)) return null;
  try {
    const bytes = Uint8Array.from(atob(header.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const id = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (object(id) && typeof id.agent === "string" && id.agent && object(id.context) &&
        ["subject", "actor", "runId", "toolCallId"].every((k) => id[k] === null || typeof id[k] === "string") &&
        [id.approval, id.origin].every((value) => value == null || object(value))) {
      return { ...id, approval: id.approval ?? null, origin: id.origin ?? null } as unknown as AgentToolIdentity;
    }
  } catch { /* Invalid encoding or JSON. */ }
  return null;
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function dispatch(call: unknown, env: Env, identity: AgentToolIdentity) {
  if (!object(call) || call.jsonrpc !== "2.0" || typeof call.method !== "string" ||
      (call.id != null && typeof call.id !== "number" && typeof call.id !== "string")) {
    return rpcError(null, -32600, "Invalid JSON-RPC request.");
  }
  const id = call.id ?? null;
  const params = object(call.params) ? call.params : {};
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  if (call.method.startsWith("notifications/") || call.id === undefined) return null;
  switch (call.method) {
    case "initialize":
      return ok({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "app", version: "1.0.0" } });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) });
    case "tools/call": {
      if (typeof params.name !== "string" || !Object.hasOwn(tools, params.name)) return rpcError(id, -32602, "Unknown tool.");
      const tool = tools[params.name];
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!object(args)) return rpcError(id, -32602, "Expected a tool arguments object.");
      for (const field of tool.inputSchema.required ?? []) {
        if (!Object.hasOwn(args, field)) return rpcError(id, -32602, "Missing required argument " + field);
      }
      if (tool.inputSchema.additionalProperties === false && Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key))) {
        return rpcError(id, -32602, "Unexpected tool argument.");
      }
      try {
        const value = await tool.run(args, { env, identity });
        return ok({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) ?? "null" }],
          ...(object(value) ? { structuredContent: value } : {}) });
      } catch (error) {
        return ok({ content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, "Method not found.");
  }
}

export async function handleAgentToolsRequest(request: Request, env: Env) {
  const identity = readIdentity(request.headers.get("x-camelai-agent-identity"));
  if (!identity) return Response.json(rpcError(null, -32001, "Missing or invalid agent identity."), { status: 401 });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  let body: unknown;
  try { body = await request.json(); } catch { return Response.json(rpcError(null, -32700, "Invalid JSON."), { status: 400 }); }
  const batch = Array.isArray(body);
  const calls: unknown[] = Array.isArray(body) ? body : [body];
  if (!calls.length) return Response.json(rpcError(null, -32600, "Empty batch."), { status: 400 });
  const replies = (await Promise.all(calls.map((item) => dispatch(item, env, identity)))).filter(Boolean);
  if (!replies.length) return new Response(null, { status: 202 });
  return Response.json(batch ? replies : replies[0]);
}`);

  file("/app/lib/chat-state.ts", `import type { AgentEvent, HumanInput, RunRecord } from "@camelai/run";
import { toolLabel } from "./agent-tool-labels";

export class AppAgentBusy extends Error {
  constructor(message: string, readonly retryAfter: string | null) { super(message); }
}

export type ToolActivity = { id: string; name: string; label: string; status: "running" | "done" | "error"; parentId?: string };
export type ChatMessage =
  | { id: string; role: "user"; text: string; pending?: boolean }
  | { id: string; role: "assistant"; text: string; streaming: boolean; tools: ToolActivity[]; error?: string; stopped?: boolean };
export type PendingInput = { id: string; kind: "question" | "approval"; question: string; options: string[]; toolName: string | null };
export type ChatStatus = "loading" | "idle" | "submitting" | "thinking" | "streaming" | "waiting_for_input" | "error";
export type ChatSnapshot = {
  conversationId: string;
  messages: ChatMessage[];
  cursor: number;
  activeRun: Pick<RunRecord, "id" | "status"> | null;
  pendingInput: PendingInput | null;
};
export type LiveChat = {
  messages: ChatMessage[];
  cursor: number;
  openRuns: string[];
  inputRunId: string | null;
  pendingInput: PendingInput | null;
  error: string | null;
};

export const eventTypes = ["run_queued", "run_started", "run_resumed", "thinking_start", "text_delta",
  "tool_call_start", "tool_call_end", "input_required", "input_resolved", "run_completed", "run_failed", "run_cancelled"];

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function mapInput(input: Pick<HumanInput, "id" | "kind" | "prompt">): PendingInput | null {
  if (input.kind !== "question" && input.kind !== "approval") return null;
  const prompt = object(input.prompt);
  const toolName = typeof prompt.tool === "string" ? prompt.tool : null;
  const question = prompt.question ?? prompt.message ?? input.prompt;
  return { id: input.id, kind: input.kind === "approval" ? "approval" : "question", toolName,
    question: typeof question === "string" ? question : (input.kind === "approval" ? "Approve this tool call?" : "Your answer"),
    options: Array.isArray(prompt.options) ? prompt.options.filter((v): v is string => typeof v === "string") : [],
  };
}

export function failureMessage(error: unknown) {
  const message = typeof error === "string" ? error : object(error).message;
  return typeof message === "string" && message ? message : "Please try again.";
}

export function assistantMessage(id: string): Extract<ChatMessage, { role: "assistant" }> {
  return { id, role: "assistant", text: "", streaming: true, tools: [] };
}

export function updateTool(tools: ToolActivity[], id: string, name: string, status: ToolActivity["status"], parentId?: string) {
  const existing = tools.find((t) => t.id === id);
  const resolvedParent = parentId ?? existing?.parentId;
  const activity: ToolActivity = { id, name, label: toolLabel(name), status, ...(resolvedParent ? { parentId: resolvedParent } : {}) };
  return existing ? tools.map((t) => t.id === id ? activity : t) : [...tools, activity];
}

export function fromSnapshot(snapshot: ChatSnapshot): LiveChat {
  const latest = snapshot.messages.at(-1);
  const openRuns = snapshot.messages.filter((m) => m.role === "assistant" && m.streaming).map((m) => m.id);
  if (snapshot.activeRun && !openRuns.includes(snapshot.activeRun.id)) openRuns.push(snapshot.activeRun.id);
  return {
    messages: snapshot.messages, cursor: snapshot.cursor, openRuns,
    pendingInput: snapshot.pendingInput, inputRunId: snapshot.pendingInput ? snapshot.activeRun?.id ?? null : null,
    error: latest?.role === "assistant" ? latest.error ?? null : null,
  };
}

// Runtime event sequence numbers and history sequence numbers are independent.
// Live assistant messages and their history snapshot share a stable id (the run id).
export function reduceChatEvent(state: LiveChat, event: AgentEvent): LiveChat {
  if (event.seq <= state.cursor) return state;
  const next = { ...state, cursor: event.seq };
  const id = event.runId;
  if (!id || !eventTypes.includes(event.type)) return next;
  const data = object(event.data);
  const messages = [...state.messages];
  const index = messages.findIndex((m) => m.id === id && m.role === "assistant");
  const existing = messages[index];
  // History can already contain a run started just after the snapshot cursor.
  // Replay that run from its start, retaining the same message position and id.
  const startsAfterSnapshot = (event.type === "run_queued" || event.type === "run_started") &&
    existing?.role === "assistant" && !existing.streaming && !state.openRuns.includes(id);
  const message = existing?.role === "assistant" && !startsAfterSnapshot ? { ...existing } : assistantMessage(id);
  if (event.type === "run_started" && typeof data.prompt === "string" && !messages.some((m) => m.id === "user-" + id)) {
    const user = { role: "user" as const, id: "user-" + id, text: data.prompt };
    const optimistic = messages.findIndex((m) => m.role === "user" && m.pending && m.text === data.prompt);
    if (optimistic !== -1) messages[optimistic] = user;
    else messages.splice(index < 0 ? messages.length : index, 0, user);
  }
  switch (event.type) {
    case "text_delta":
      if (typeof data.delta === "string") message.text += data.delta;
      break;
    case "tool_call_start":
    case "tool_call_end":
      if (typeof data.callId === "string" && typeof data.name === "string") {
        const parentId = typeof data.parentCallId === "string" && data.parentCallId ? data.parentCallId : undefined;
        if (parentId) {
          message.tools = message.tools.filter((t) => t.id !== parentId);
        } else if (data.name === "codemode" && message.tools.some((t) => t.parentId === data.callId)) {
          break;
        }
        message.tools = updateTool(
          message.tools,
          data.callId,
          data.name,
          event.type === "tool_call_start" ? "running" : data.ok === false || data.isError ? "error" : "done",
          parentId,
        );
      }
      break;
    case "input_required": {
      const input = object(data.input);
      const inputId = input.id ?? data.inputId;
      if (typeof inputId === "string") {
        next.pendingInput = mapInput({ id: inputId, kind: String(input.kind ?? data.kind), prompt: object(input.prompt ?? data.prompt) });
        next.inputRunId = next.pendingInput ? id : null;
      }
      break;
    }
    case "input_resolved":
      if (next.pendingInput?.id === data.id) {
        next.pendingInput = null;
        next.inputRunId = null;
      }
      break;
    case "run_completed":
      if (typeof data.text === "string") message.text = data.text;
      message.streaming = false;
      break;
    case "run_failed":
      message.error = next.error = failureMessage(data.error);
      message.streaming = false;
      break;
    case "run_cancelled":
      message.stopped = true;
      message.streaming = false;
      break;
  }
  if (message.streaming) {
    if (!next.openRuns.includes(id)) next.openRuns = [...next.openRuns, id];
  } else {
    next.openRuns = next.openRuns.filter((run) => run !== id);
    if (next.inputRunId === id) {
      next.pendingInput = null;
      next.inputRunId = null;
    }
    message.tools = message.tools.map((tool) => tool.status === "running" ? { ...tool, status: message.error || message.stopped ? "error" : "done" } : tool);
  }
  const position = messages.findIndex((m) => m.id === id && m.role === "assistant");
  if (position === -1) messages.push(message);
  else messages[position] = message;
  return { ...next, messages };
}`);

  file("/app/lib/chat-api.server.ts", `import { CamelRunError, type HistoryMessage, type RunRecord } from "@camelai/run";
import type { AppLoadContext } from "react-router";
import type { Env } from "../../workers/app";
import { actorFor, agentKey, conversation, ensureAgent, readConversationId } from "./agent.server";
import { agentRead, camelRun } from "./camelrun.server";
import { AppAgentBusy, assistantMessage, failureMessage, mapInput, object, updateTool, type ChatMessage, type ChatSnapshot } from "./chat-state";

type Context = { env: Env; request: Request; id: string; params: Record<string, string | undefined> };
type RouteArgs = { request: Request; context: AppLoadContext; params: Context["params"] };
type Handler = (ctx: Context) => Promise<Response> | Response;

export function chatRoute(method: "GET" | "POST", handle: Handler, fresh = false) {
  return async ({ request, context, params }: RouteArgs) => {
    if (request.method !== method) return Response.json({ error: "Method not allowed." }, { status: 405, headers: { Allow: method } });
    const url = new URL(request.url);
    if (method === "POST") {
      const site = request.headers.get("Sec-Fetch-Site");
      const origin = request.headers.get("Origin");
      if ((site !== null && site !== "same-origin") || (origin !== null && origin !== url.origin)) {
        return Response.json({ error: "Requests to the chat must come from this app's own page." }, { status: 403 });
      }
      if (request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        return Response.json({ error: "Requests to the chat must send JSON." }, { status: 415 });
      }
    }
    const current = readConversationId(request);
    const claimed = request.headers.get("X-Conversation-Id");
    const streamConversation = url.searchParams.get("conversation");
    if ((claimed !== null && claimed !== current) || (streamConversation !== null && streamConversation !== current)) {
      return Response.json({ error: "conversation_changed", conversationId: current }, {
        status: 409, headers: { "Cache-Control": "private, no-store" },
      });
    }
    // camelAI adds the CAMELRUN binding when it deploys the app; a local run has none.
    if (!context.cloudflare.env.CAMELRUN) {
      return Response.json({ error: "The assistant works once the app is deployed on camelAI." }, { status: 503 });
    }
    const { id, headers } = conversation(current, fresh);
    let reply;
    try {
      reply = await handle({ env: context.cloudflare.env, request, id, params });
    } catch (error) {
      if (error instanceof AppAgentBusy) {
        // The platform's message names the plan limit; visitors see this only if the wait runs out.
        reply = Response.json({ code: "app_agent_busy", error: "Your message didn't send because the assistant is busy. We put it back in the box so you can try again in a minute." }, {
          status: 429, headers: { "Retry-After": error.retryAfter ?? "5" },
        });
      } else if (!(error instanceof CamelRunError)) {
        throw error;
      } else if (error.status === 402) {
        // Out of credits: tell the visitor without showing the workspace's balance. The app's logs keep the detail.
        console.error("camelRun refused for funding:", error.code, error.message);
        reply = Response.json({ error: "The assistant is unavailable right now. Please try again later." }, { status: 402 });
      } else {
        reply = Response.json({ error: error.message }, { status: error.status ?? 502 });
      }
    }
    for (const [name, value] of headers) if (!reply.headers.has(name)) reply.headers.set(name, value);
    return reply;
  };
}

const isOpen = (run: RunRecord) => ["queued", "running", "input_required"].includes(run.status);

function applyNestedCalls(
  assistant: Extract<ChatMessage, { role: "assistant" }>,
  parentId: string,
  rawNested: unknown,
  expandedCodemodeIds: Set<string>,
) {
  if (!Array.isArray(rawNested) || rawNested.length === 0) return false;
  expandedCodemodeIds.add(parentId);
  assistant.tools = assistant.tools.filter((t) => t.id !== parentId);
  for (const raw of rawNested) {
    const nested = object(raw);
    if (typeof nested.id !== "string" || typeof nested.name !== "string") continue;
    const status = nested.status === "running" ? "running" : nested.isError ? "error" : "done";
    assistant.tools = updateTool(assistant.tools, nested.id, nested.name, status, parentId);
  }
  return true;
}

function historyMessages(rows: HistoryMessage[], runs: RunRecord[]) {
  const messages: ChatMessage[] = [];
  const assistants = new Map<string, Extract<ChatMessage, { role: "assistant" }>>();
  const expandedCodemodeIds = new Set<string>();
  const addAssistant = (id: string) => {
    const message = assistantMessage(id);
    message.streaming = false;
    assistants.set(id, message);
    messages.push(message);
    return message;
  };
  for (const row of rows) {
    const id = row.runId ?? "history-" + row.seq;
    const content = object(row.content);
    if (row.role === "user") {
      if (typeof content.text === "string") messages.push({ id: "user-" + id, role: "user", text: content.text });
    } else if (row.role === "assistant") {
      const assistant = assistants.get(id) ?? addAssistant(id);
      if (typeof content.text === "string") assistant.text += content.text;
      for (const raw of Array.isArray(content.toolCalls) ? content.toolCalls : []) {
        const tool = object(raw);
        if (typeof tool.id !== "string" || typeof tool.name !== "string") continue;
        if (tool.name === "codemode" && applyNestedCalls(assistant, tool.id, tool.nestedCalls, expandedCodemodeIds)) continue;
        assistant.tools = updateTool(assistant.tools, tool.id, tool.name, "running");
      }
    } else if (row.role === "tool" && typeof content.toolCallId === "string" && typeof content.toolName === "string") {
      const assistant = assistants.get(id) ?? addAssistant(id);
      if (content.toolName === "codemode" && applyNestedCalls(assistant, content.toolCallId, content.nestedCalls, expandedCodemodeIds)) continue;
      if (!expandedCodemodeIds.has(content.toolCallId)) {
        assistant.tools = updateTool(assistant.tools, content.toolCallId, content.toolName, content.isError ? "error" : "done");
      }
    }
  }
  // A terminal run's final text and a running agent's partial text are authoritative.
  // Preserve call history even when the history page starts in the middle of a turn.
  const visible = new Set(rows.map((row) => row.runId));
  for (const run of runs) {
    if (!visible.has(run.id) && !isOpen(run)) continue;
    const assistant = assistants.get(run.id) ?? addAssistant(run.id);
    assistant.streaming = isOpen(run);
    if (assistant.streaming || run.status === "completed" || run.text) assistant.text = run.text;
    if (run.status === "failed") assistant.error = failureMessage(run.error);
    if (run.status === "cancelled") assistant.stopped = true;
    for (const tool of run.toolCalls) {
      if (expandedCodemodeIds.has(tool.id) || assistant.tools.some((t) => t.parentId === tool.id)) continue;
      assistant.tools = updateTool(assistant.tools, tool.id, tool.name, tool.ok ? "done" : "error");
    }
  }
  return messages;
}

export async function state({ env, id }: Context) {
  const key = agentKey(id);
  let agent;
  try { agent = await camelRun(env).agents.get(key); } catch (error) {
    if (!(error instanceof CamelRunError && error.status === 404 && ["agent_not_found", "not_found", "http_404"].includes(error.code))) throw error;
    return Response.json({ conversationId: id, messages: [], cursor: 0, activeRun: null, pendingInput: null } satisfies ChatSnapshot);
  }
  const get = async <T,>(path: string): Promise<T> => (await agentRead(env, key, path)).json();
  const [head, inputs] = await Promise.all([get<{ nextAfter: number }>("events?after=latest"), get<{ runs: RunRecord[] }>("inputs")]);
  const snapshot = await get<{ activeRunId: string | null; cursor: number; runs: RunRecord[] }>("runs");
  const history = await agent.history({ before: "latest", limit: 50 });
  const active = snapshot.runs.find((r) => r.id === snapshot.activeRunId && isOpen(r)) ??
    snapshot.runs.find((r) => r.status === "input_required") ?? snapshot.runs.find(isOpen);
  // The runs collection includes its own cursor and input statuses in one snapshot. It can
  // already cover events after the head read. Start replay after the newer snapshot.
  const inputsForRun = new Map(inputs.runs.find((r) => r.id === active?.id)?.inputs.map((item) => [item.id, item]));
  for (const item of active?.inputs ?? []) inputsForRun.set(item.id, item);
  const input = Array.from(inputsForRun.values()).find((item) =>
    item.status === "pending" && (item.expiresAt === undefined || item.expiresAt > Date.now()));
  const messages = historyMessages(history, snapshot.runs);
  return Response.json({ conversationId: id, messages, cursor: Math.max(head.nextAfter, snapshot.cursor),
    activeRun: active ? { id: active.id, status: active.status } : null, pendingInput: input ? mapInput(input) : null } satisfies ChatSnapshot);
}

export function newConversation({ id }: Context) {
  return Response.json({ conversationId: id });
}

const bad = (error: string) => Response.json({ error }, { status: 400 });
async function body(request: Request) {
  try { return object(await request.json()); } catch { return {}; }
}

export async function send({ env, request, id }: Context) {
  const { text, clientMessageId } = await body(request);
  if (typeof text !== "string" || !text.trim() || text.length > 16000) return bad("Enter a message of 1 to 16,000 characters.");
  if (typeof clientMessageId !== "string" || !clientMessageId.trim()) return bad("A clientMessageId is required.");
  const agent = await ensureAgent(env, request, id);
  const run = await agent.submit(text, { actor: actorFor(id), idempotencyKey: clientMessageId, signal: request.signal });
  return Response.json({ runId: run.id });
}

export async function events({ env, request, id }: Context) {
  const last = request.headers.get("Last-Event-ID");
  const after = last ?? new URL(request.url).searchParams.get("after") ?? "0";
  if (!/^\\d+$/.test(after) || !Number.isSafeInteger(Number(after))) return bad("Invalid event cursor.");
  const headers = new Headers({ Accept: "text/event-stream" });
  if (last !== null) headers.set("Last-Event-ID", last);
  const upstream = await agentRead(env, agentKey(id), "events?after=" + after + "&follow=1", { headers, signal: request.signal });
  return new Response(upstream.body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" } });
}

export async function stop({ env, id }: Context) {
  const agent = await camelRun(env).agents.get(agentKey(id));
  return Response.json(await agent.abort());
}

export async function answer({ env, request, id, params }: Context) {
  const { approved, answer } = await body(request);
  if (!params.inputId || (approved === undefined && answer === undefined) ||
      (approved !== undefined && typeof approved !== "boolean") || (answer !== undefined && typeof answer !== "string")) {
    return bad("Supply a boolean approval or a text answer.");
  }
  const agent = await camelRun(env).agents.get(agentKey(id));
  const run = await agent.answerInput(params.inputId, { approved, answer, actor: actorFor(id) });
  return Response.json({ runId: run.id });
}`);

  file("/app/lib/use-agent-chat.ts", `import { useEffect, useRef, useState } from "react";
import type { AgentEvent } from "@camelai/run";
import { AppAgentBusy, eventTypes, fromSnapshot, object, reduceChatEvent, type ChatSnapshot, type ChatStatus, type LiveChat } from "./chat-state";

export type { ToolActivity, ChatMessage, PendingInput, ChatStatus } from "./chat-state";
export { reduceChatEvent } from "./chat-state";

const empty = (): LiveChat => ({ messages: [], cursor: 0, openRuns: [], inputRunId: null, pendingInput: null, error: null });
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

class ConversationChanged extends Error {
  constructor(readonly conversationId: string | null) { super("conversation_changed"); }
}

async function json<T>(url: string, signal: AbortSignal, conversationId: string | null, body?: unknown): Promise<T> {
  const headers = new Headers();
  if (conversationId !== null) headers.set("X-Conversation-Id", conversationId);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(url, { signal, headers, ...(body === undefined ? {} : {
    method: "POST", body: JSON.stringify(body),
  }) });
  const text = await response.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* An error page, not JSON. */ }
  if (!response.ok) {
    const { error, code, conversationId: current } = object(data);
    if (response.status === 429 && code === "app_agent_busy" && typeof error === "string") {
      throw new AppAgentBusy(error, response.headers.get("Retry-After"));
    }
    if (response.status === 409 && error === "conversation_changed" && (typeof current === "string" || current === null)) {
      throw new ConversationChanged(current);
    }
    throw new Error(typeof error === "string" && error ? error : "Something went wrong (HTTP " + response.status + "). Please try again.");
  }
  return data as T;
}

function waitForRetry(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function submitMessage(url: string, signal: AbortSignal, visitor: string | null,
  body: { text: string; clientMessageId: string }, onBusy: () => void) {
  const deadline = Date.now() + 120_000;
  let retrySignal = signal;
  let busy: AppAgentBusy | undefined;
  for (;;) {
    try {
      return await json<{ runId: string }>(url, retrySignal, visitor, body);
    } catch (err) {
      if (retrySignal.aborted) throw busy ?? err;
      if (!(err instanceof AppAgentBusy)) throw err;
      busy = err;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw busy;
    if (retrySignal === signal) {
      retrySignal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      onBusy();
    }
    const seconds = Number(busy.retryAfter?.trim() || "5");
    const delay = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 5000;
    await waitForRetry(Math.min(delay, remaining), retrySignal).catch(() => { throw busy; });
    if (Date.now() >= deadline) throw busy;
  }
}

export function useAgentChat(options?: { endpoint?: string }) {
  const endpoint = (options?.endpoint ?? "/api/chat").replace(/\\/$/, "");
  const [chat, setChat] = useState(empty);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState<false | "sending" | "waiting">(false);
  const [draft, setDraft] = useState("");
  const lifecycle = useRef<AbortController | null>(null);
  const cursor = useRef(0);
  const source = useRef<EventSource | null>(null);
  const idle = useRef(false);
  const reconnect = useRef<(() => void) | null>(null);
  const rehydrate = useRef<((id: string | null) => Promise<void>) | null>(null);
  const action = useRef<Promise<void> | null>(null);
  const conversationId = useRef<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    lifecycle.current = ctrl;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const connect = () => {
      const id = conversationId.current;
      if (ctrl.signal.aborted || id === null) return;
      idle.current = false;
      clearTimeout(retry);
      source.current?.close();
      const stream = new EventSource(endpoint + "/events?after=" + cursor.current + "&conversation=" + encodeURIComponent(id));
      source.current = stream;
      stream.onopen = () => { delay = 1000; };
      for (const type of eventTypes) {
        stream.addEventListener(type, (frame: MessageEvent<string>) => {
          if (ctrl.signal.aborted || source.current !== stream) return;
          try {
            const event: AgentEvent = JSON.parse(frame.data);
            event.seq = Number(frame.lastEventId || event.seq);
            if (!Number.isSafeInteger(event.seq) || event.seq <= cursor.current) return;
            cursor.current = event.seq;
            if (event.type === "run_failed") console.error("Assistant reply failed:", object(event.data).error);
            setChat((prev) => reduceChatEvent(prev, event));
          } catch (error) {
            setChat((prev) => ({ ...prev, error: describe(error) }));
          }
        });
      }
      let probing = false;
      stream.onerror = async () => {
        if (probing || source.current !== stream || ctrl.signal.aborted) return;
        probing = true;
        try {
          // EventSource hides the HTTP status. Check the cookie against this stream's conversation.
          await json<ChatSnapshot>(endpoint + "/state", ctrl.signal, id);
        } catch (error) {
          if (error instanceof ConversationChanged && source.current === stream && !ctrl.signal.aborted) {
            await hydrate(error.conversationId);
          }
        } finally { probing = false; }
        // Transient disconnects reconnect natively. A closed source needs a new connection.
        if (source.current === stream && stream.readyState === EventSource.CLOSED && !ctrl.signal.aborted) {
          retry = setTimeout(connect, delay);
          delay = Math.min(delay * 2, 30000);
        }
      };
    };
    async function hydrate(id: string | null): Promise<void> {
      clearTimeout(retry);
      source.current?.close();
      source.current = null;
      idle.current = false;
      conversationId.current = id;
      cursor.current = 0;
      setChat(empty());
      setLoading(true);
      try {
        const snapshot = await json<ChatSnapshot>(endpoint + "/state", ctrl.signal, id);
        if (ctrl.signal.aborted) return;
        conversationId.current = snapshot.conversationId;
        cursor.current = snapshot.cursor;
        setChat(fromSnapshot(snapshot));
        idle.current = snapshot.cursor === 0 && snapshot.messages.length === 0 &&
          snapshot.activeRun === null && snapshot.pendingInput === null;
        if (!idle.current) connect();
      } catch (err) {
        if (ctrl.signal.aborted) return;
        if (err instanceof ConversationChanged) return hydrate(err.conversationId);
        setChat((prev) => ({ ...prev, error: describe(err) }));
      }
      setLoading(false);
    }
    reconnect.current = connect;
    rehydrate.current = hydrate;
    setSubmitting(false);
    action.current = null;
    void hydrate(null);
    return () => {
      ctrl.abort();
      clearTimeout(retry);
      source.current?.close();
      source.current = null;
      reconnect.current = null;
      rehydrate.current = null;
    };
  }, [endpoint]);

  // Serialize cookie-changing requests with other actions. A Stop clicked while
  // submit is being acknowledged should run as soon as that request returns.
  async function mutate(
    work: (signal: AbortSignal, visitor: string | null) => Promise<void>,
    fail?: (chat: LiveChat) => LiveChat,
    onChanged?: () => void,
    onFailed?: () => void,
  ) {
    const signal = lifecycle.current?.signal;
    if (loading || !signal || signal.aborted) return;
    const visitor = conversationId.current;
    const previous = action.current;
    const task = (async () => {
      if (previous) await previous;
      if (signal.aborted || visitor !== conversationId.current) return;
      try {
        await work(signal, visitor);
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof ConversationChanged) {
          onChanged?.();
          if (visitor === conversationId.current) await rehydrate.current?.(err.conversationId);
        } else if (visitor === conversationId.current) {
          setChat((prev) => ({ ...(fail ? fail(prev) : prev), error: describe(err) }));
          onFailed?.();
        }
      }
    })();
    action.current = task;
    try { await task; } finally {
      if (action.current === task) action.current = null;
    }
  }

  const busy = chat.openRuns.length > 0 || !!chat.pendingInput;
  async function send(message: string) {
    if (busy || action.current) return;
    const text = message.trim();
    const lifecycleAtSend = lifecycle.current;
    const id = crypto.randomUUID();
    // A send that didn't go through gives its text back, ahead of anything typed since.
    const restore = () => setDraft((current) => current ? message + "\\n" + current : message);
    await mutate(async (signal, visitor) => {
      if (draft === message) setDraft("");
      setSubmitting("sending");
      setChat((prev) => ({ ...prev, error: null, messages: [...prev.messages, { role: "user", id, text, pending: true }] }));
      const { runId } = await submitMessage(endpoint + "/messages", signal, visitor, { text, clientMessageId: id },
        () => setSubmitting("waiting"));
      if (signal.aborted || visitor !== conversationId.current) return;
      // Recover history too if the last state read failed before opening a stream.
      if (!source.current && !idle.current) return rehydrate.current?.(visitor);
      setChat((prev) => {
        const known = prev.messages.some((m) => m.id === "user-" + runId);
        const messages = known ? prev.messages.filter((m) => m.id !== id) : prev.messages.map((m) =>
          m.id === id ? { role: "user" as const, id: "user-" + runId, text } : m);
        const observed = prev.messages.some((m) => m.role === "assistant" && m.id === runId);
        return { ...prev, messages, openRuns: observed || prev.openRuns.includes(runId) ? prev.openRuns : [...prev.openRuns, runId] };
      });
      if (source.current?.readyState !== EventSource.OPEN) reconnect.current?.();
    }, (prev) => ({ ...prev, messages: prev.messages.filter((m) => m.id !== id) }), restore, restore);
    if (!lifecycleAtSend?.signal.aborted) setSubmitting(false);
  }

  async function stop() {
    await mutate(async (signal, visitor) => { await json(endpoint + "/stop", signal, visitor, {}); });
  }

  async function answer(reply: { approved?: boolean; answer?: string }) {
    const id = chat.pendingInput?.id;
    if (id) await mutate(async (signal, visitor) => {
      await json(endpoint + "/inputs/" + encodeURIComponent(id), signal, visitor, reply);
    });
  }

  async function newConversation() {
    await mutate(async (signal, visitor) => {
      const next = await json<{ conversationId: string }>(endpoint + "/new", signal, visitor, {});
      if (signal.aborted || visitor !== conversationId.current) return;
      await rehydrate.current?.(next.conversationId);
    });
  }

  const streaming = chat.messages.some((m) => m.role === "assistant" && m.streaming && m.text);
  const status: ChatStatus = loading ? "loading" : chat.pendingInput ? "waiting_for_input" : busy ? (streaming ? "streaming" : "thinking")
    : submitting ? "submitting" : chat.error ? "error" : "idle";
  return { messages: chat.messages, status, pendingInput: chat.pendingInput, error: chat.error, waitingForSlot: submitting === "waiting",
    busy, draft, setDraft, send, stop, answer, newConversation };
}`);

  // The chat UI. CHAT_COPY in agent-chat.tsx holds every word it shows.
  file("/app/components/chat/markdown.tsx", `import { Fragment, type ReactNode } from "react";

import { cn } from "~/lib/utils";

/**
 * Renders the Markdown an agent writes (paragraphs, headings, lists, quotes, code,
 * tables, links, emphasis) as React elements. No HTML is ever injected, and links
 * are limited to http(s) and mailto.
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return <div className={cn("flex flex-col gap-3 text-sm leading-7", className)}>{renderBlocks(text)}</div>;
}

type Block =
  | { type: "paragraph"; text: string }
  | { type: "heading"; level: number; text: string }
  | { type: "code"; lang: string; text: string }
  | { type: "quote"; text: string }
  | { type: "list"; ordered: boolean; start: number; items: string[] }
  | { type: "table"; header: string[]; rows: string[][] }
  | { type: "rule" };

const FENCE = /^\\s*(\`\`\`|~~~)\\s*([\\w+-]*)\\s*$/;
const HEADING = /^(#{1,6})\\s+(.*?)\\s*#*\\s*$/;
const BULLET = /^\\s*[-*+]\\s+(.*)$/;
const ORDERED = /^\\s*(\\d{1,9})[.)]\\s+(.*)$/;
const QUOTE = /^\\s*>\\s?(.*)$/;
const RULE = /^\\s*([-*_])(\\s*\\1){2,}\\s*$/;
const TABLE_DIVIDER = /^\\s*\\|?\\s*:?-{3,}:?\\s*(\\|\\s*:?-{3,}:?\\s*)*\\|?\\s*$/;

function splitRow(line: string): string[] {
  return line.trim().replace(/^\\|/, "").replace(/\\|$/, "").split("|").map((cell) => cell.trim());
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\\r\\n?/g, "\\n").split("\\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++; // closing fence (or end of a reply still streaming)
      blocks.push({ type: "code", lang: fence[2], text: body.join("\\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      i++;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_DIVIDER.test(lines[i + 1])) {
      const header = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(splitRow(lines[i++]));
      blocks.push({ type: "table", header, rows });
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(QUOTE.exec(lines[i++])![1]);
      blocks.push({ type: "quote", text: body.join("\\n") });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);
    if (bullet || ordered) {
      const isOrdered = !bullet;
      const items: string[] = [];
      while (i < lines.length) {
        const current = lines[i];
        const item = isOrdered ? ORDERED.exec(current) : BULLET.exec(current);
        if (item) {
          items.push(isOrdered ? item[2] : item[1]);
          i++;
        } else if (current.trim() && /^\\s{2,}/.test(current) && items.length > 0) {
          items[items.length - 1] += \`\\n\${current.trim()}\`; // continuation or nested line
          i++;
        } else {
          break;
        }
      }
      blocks.push({ type: "list", ordered: isOrdered, start: ordered ? Number(ordered[1]) : 1, items });
      continue;
    }
    const body: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE.test(lines[i]) &&
      !HEADING.test(lines[i]) &&
      !QUOTE.test(lines[i]) &&
      !BULLET.test(lines[i]) &&
      !ORDERED.test(lines[i]) &&
      !RULE.test(lines[i])
    ) {
      body.push(lines[i++]);
    }
    blocks.push({ type: "paragraph", text: body.join("\\n") });
  }
  return blocks;
}

const HEADING_CLASSES: Record<number, string> = {
  1: "text-xl font-semibold tracking-tight",
  2: "text-lg font-semibold tracking-tight",
  3: "text-base font-semibold",
};

function renderBlocks(source: string): ReactNode[] {
  return parseBlocks(source).map((block, index) => {
    switch (block.type) {
      case "heading":
        return (
          <p key={index} role="heading" aria-level={block.level} className={cn("mt-1", HEADING_CLASSES[block.level] ?? "font-semibold")}>
            {renderInline(block.text)}
          </p>
        );
      case "code":
        return (
          <pre key={index} className="overflow-x-auto rounded-lg border bg-muted/50 px-4 py-3 font-mono text-xs leading-6">
            <code data-language={block.lang || undefined}>{block.text}</code>
          </pre>
        );
      case "quote":
        return (
          <blockquote key={index} className="border-l-2 pl-4 text-muted-foreground">
            {renderBlocks(block.text)}
          </blockquote>
        );
      case "list": {
        const ListTag = block.ordered ? "ol" : "ul";
        return (
          <ListTag
            key={index}
            start={block.ordered && block.start !== 1 ? block.start : undefined}
            className={cn("flex flex-col gap-1 pl-5", block.ordered ? "list-decimal" : "list-disc")}
          >
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex} className="pl-1 whitespace-pre-line">
                {renderInline(item)}
              </li>
            ))}
          </ListTag>
        );
      }
      case "table":
        return (
          <div key={index} className="overflow-x-auto rounded-lg border">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted/50">
                <tr>
                  {block.header.map((cell, cellIndex) => (
                    <th key={cellIndex} className="px-3 py-2 font-medium">
                      {renderInline(cell)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex} className="border-t">
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex} className="px-3 py-2 align-top">
                        {renderInline(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "rule":
        return <hr key={index} className="border-border" />;
      default:
        return (
          <p key={index} className="whitespace-pre-line">
            {renderInline(block.text)}
          </p>
        );
    }
  });
}

type InlineRule = {
  pattern: RegExp;
  render: (match: RegExpExecArray, key: number) => ReactNode;
};

function safeHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function link(label: ReactNode, url: string, key: number): ReactNode {
  const href = safeHref(url);
  if (!href) return <Fragment key={key}>{label}</Fragment>;
  return (
    <a key={key} href={href} target="_blank" rel="noreferrer noopener" className="font-medium underline underline-offset-4 hover:text-primary">
      {label}
    </a>
  );
}

// Order breaks ties between rules that match at the same position.
const INLINE_RULES: InlineRule[] = [
  {
    pattern: /\`([^\`\\n]+)\`/,
    render: (m, key) => (
      <code key={key} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em]">
        {m[1]}
      </code>
    ),
  },
  { pattern: /\\[([^\\]\\n]+)\\]\\(([^)\\s]+)(?:\\s+"[^"]*")?\\)/, render: (m, key) => link(renderInline(m[1]), m[2], key) },
  { pattern: /<(https?:\\/\\/[^\\s>]+)>/, render: (m, key) => link(m[1], m[1], key) },
  { pattern: /https?:\\/\\/[^\\s<]*[^\\s<.,:;"')\\]!?*_~]/, render: (m, key) => link(m[0], m[0], key) },
  { pattern: /\\*\\*(.+?)\\*\\*|__(.+?)__/, render: (m, key) => <strong key={key} className="font-semibold">{renderInline(m[1] ?? m[2])}</strong> },
  { pattern: /~~(.+?)~~/, render: (m, key) => <del key={key}>{renderInline(m[1])}</del> },
  { pattern: /\\*([^*\\s](?:[^*]*[^*\\s])?)\\*|(?<![\\w])_([^_\\s](?:[^_]*[^_\\s])?)_(?![\\w])/, render: (m, key) => <em key={key}>{renderInline(m[1] ?? m[2])}</em> },
];

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let rest = text;
  let key = 0;
  while (rest) {
    let best: { match: RegExpExecArray; rule: InlineRule } | null = null;
    for (const rule of INLINE_RULES) {
      const match = rule.pattern.exec(rest);
      if (match && (!best || match.index < best.match.index)) best = { match, rule };
    }
    if (!best) {
      nodes.push(rest);
      break;
    }
    if (best.match.index > 0) nodes.push(rest.slice(0, best.match.index));
    nodes.push(best.rule.render(best.match, key++));
    rest = rest.slice(best.match.index + best.match[0].length);
  }
  return nodes;
}`);

  file("/app/components/chat/agent-chat.tsx", `import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import ArrowUp from "lucide-react/dist/esm/icons/arrow-up.js";
import Check from "lucide-react/dist/esm/icons/check.js";
import CircleAlert from "lucide-react/dist/esm/icons/circle-alert.js";
import CircleQuestionMark from "lucide-react/dist/esm/icons/circle-question-mark.js";
import LoaderCircle from "lucide-react/dist/esm/icons/loader-circle.js";
import ShieldCheck from "lucide-react/dist/esm/icons/shield-check.js";
import Sparkles from "lucide-react/dist/esm/icons/sparkles.js";
import Square from "lucide-react/dist/esm/icons/square.js";

import { Bubble, BubbleContent } from "~/components/ui/bubble";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupTextarea } from "~/components/ui/input-group";
import { Marker, MarkerContent, MarkerIcon } from "~/components/ui/marker";
import { Message, MessageContent } from "~/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "~/components/ui/message-scroller";
import { Spinner } from "~/components/ui/spinner";
import { Markdown } from "~/components/chat/markdown";
import type { ChatMessage, PendingInput, ToolActivity, useAgentChat } from "~/lib/use-agent-chat";
import { cn } from "~/lib/utils";

/** Words the chat shows. Rewrite them for the product: they are the agent's first impression. */
export const CHAT_COPY = {
  emptyTitle: "How can I help?",
  emptyDescription: "Ask me anything, or start with one of these.",
  suggestions: [
    "What time is it in Tokyo right now?",
    "Search the web for this week's biggest tech news",
    "What can you help me with?",
  ],
  placeholder: "Message the assistant",
  thinking: "Thinking",
  waitingForSlot: "The assistant is busy. Keep this page open and your message will send automatically.",
  stopped: "Stopped",
  failed: "The assistant couldn't finish this reply. Please try again.",
  approvalTitle: "Approval needed",
  questionTitle: "The assistant has a question",
  approve: "Approve",
  decline: "Decline",
  answerPlaceholder: "Type your answer",
};

type Chat = ReturnType<typeof useAgentChat>;

export function AgentChat({ chat, copy = CHAT_COPY, className }: { chat: Chat; copy?: typeof CHAT_COPY; className?: string }) {
  const { messages, status, pendingInput } = chat;
  const last = messages[messages.length - 1];
  const showThinking =
    status === "thinking" &&
    (!last || last.role === "user" || (!last.text && !last.tools.some((tool) => tool.status === "running")));

  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      {status === "loading" ? (
        <div className="flex flex-1 items-center justify-center" aria-live="polite">
          <Spinner className="text-muted-foreground" aria-label="Loading the conversation" />
        </div>
      ) : messages.length === 0 && !pendingInput ? (
        <EmptyState copy={copy} onPick={(text) => void chat.send(text)} />
      ) : (
        <MessageScrollerProvider autoScroll defaultScrollPosition="end">
          <MessageScroller className="flex-1">
            <MessageScrollerViewport aria-label="Conversation">
              <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-6 px-4 py-8">
                {messages.map((message) => (
                  <MessageScrollerItem key={message.id} messageId={message.id} scrollAnchor={message.role === "user"}>
                    {message.role === "user" ? (
                      <UserMessage message={message} />
                    ) : (
                      <AssistantMessage message={message} copy={copy} />
                    )}
                  </MessageScrollerItem>
                ))}
                {showThinking ? (
                  <MessageScrollerItem messageId="thinking">
                    <Marker aria-live="polite">
                      <MarkerIcon>
                        <Spinner aria-hidden="true" role={undefined} />
                      </MarkerIcon>
                      <MarkerContent className="animate-pulse">{copy.thinking}</MarkerContent>
                    </Marker>
                  </MessageScrollerItem>
                ) : null}
                {pendingInput ? (
                  <MessageScrollerItem messageId={\`input-\${pendingInput.id}\`}>
                    <InputRequest input={pendingInput} copy={copy} onAnswer={chat.answer} />
                  </MessageScrollerItem>
                ) : null}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton />
          </MessageScroller>
        </MessageScrollerProvider>
      )}
      <Composer
        chat={chat}
        copy={copy}
        // The failed-reply bubble already covers the latest run error.
        error={chat.error && !(last?.role === "assistant" && last.error === chat.error) ? chat.error : null}
      />
    </div>
  );
}

function EmptyState({ copy, onPick }: { copy: typeof CHAT_COPY; onPick: (text: string) => void }) {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Sparkles />
        </EmptyMedia>
        <EmptyTitle className="font-display text-2xl font-semibold">{copy.emptyTitle}</EmptyTitle>
        <EmptyDescription>{copy.emptyDescription}</EmptyDescription>
      </EmptyHeader>
      {copy.suggestions.length > 0 ? (
        <EmptyContent className="max-w-md gap-2">
          {copy.suggestions.map((suggestion) => (
            <Button
              key={suggestion}
              type="button"
              variant="outline"
              className="h-auto w-full justify-start rounded-xl px-4 py-2.5 text-left font-normal whitespace-normal"
              onClick={() => onPick(suggestion)}
            >
              {suggestion}
            </Button>
          ))}
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

function UserMessage({ message }: { message: Extract<ChatMessage, { role: "user" }> }) {
  return (
    <Message align="end">
      <MessageContent>
        <Bubble align="end" className={cn("transition-opacity", message.pending && "opacity-60")}>
          <BubbleContent className="px-4 py-2.5 whitespace-pre-wrap">{message.text}</BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}

function AssistantMessage({ message, copy }: { message: Extract<ChatMessage, { role: "assistant" }>; copy: typeof CHAT_COPY }) {
  return (
    <Message align="start" aria-busy={message.streaming || undefined}>
      <MessageContent className="gap-3">
        {message.tools.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            {message.tools.map((tool) => (
              <ToolMarker key={tool.id} tool={tool} />
            ))}
          </div>
        ) : null}
        {message.text ? (
          <Bubble variant="ghost" className="w-full">
            <BubbleContent className="w-full overflow-visible">
              <Markdown text={message.text} />
            </BubbleContent>
          </Bubble>
        ) : null}
        {message.error ? (
          <Bubble variant="destructive" role="alert">
            <BubbleContent className="flex items-start gap-2 px-4 py-2.5">
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{copy.failed}</span>
            </BubbleContent>
          </Bubble>
        ) : null}
        {message.stopped ? <p className="text-xs text-muted-foreground">{copy.stopped}</p> : null}
      </MessageContent>
    </Message>
  );
}

function ToolMarker({ tool }: { tool: ToolActivity }) {
  return (
    <Marker className={cn("text-xs", tool.status === "error" && "text-destructive")}>
      <MarkerIcon>
        {tool.status === "running" ? (
          <Spinner className="size-3.5" aria-hidden="true" role={undefined} />
        ) : tool.status === "error" ? (
          <CircleAlert className="size-3.5" />
        ) : (
          <Check className="size-3.5" />
        )}
      </MarkerIcon>
      <MarkerContent className={cn(tool.status === "running" && "animate-pulse")}>{tool.label}</MarkerContent>
    </Marker>
  );
}

function InputRequest({
  input,
  copy,
  onAnswer,
}: {
  input: PendingInput;
  copy: typeof CHAT_COPY;
  onAnswer: Chat["answer"];
}) {
  const [answer, setAnswer] = useState("");
  const [sending, setSending] = useState(false);
  const isApproval = input.kind === "approval";

  async function reply(value: { approved?: boolean; answer?: string }) {
    setSending(true);
    try {
      await onAnswer(value);
    } finally {
      setSending(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const text = answer.trim();
    if (text) void reply({ answer: text });
  }

  return (
    <section
      aria-label={isApproval ? copy.approvalTitle : copy.questionTitle}
      className="flex flex-col gap-3 rounded-xl border bg-card p-4 text-card-foreground shadow-xs"
    >
      <div className="flex items-start gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">
          {isApproval ? <ShieldCheck className="size-4" /> : <CircleQuestionMark className="size-4" />}
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-medium">{isApproval ? copy.approvalTitle : copy.questionTitle}</p>
          <p className="text-sm text-muted-foreground whitespace-pre-wrap">{input.question}</p>
        </div>
      </div>
      {isApproval ? (
        <div className="flex gap-2 sm:pl-11">
          <Button size="sm" disabled={sending} onClick={() => void reply({ approved: true })}>
            {copy.approve}
          </Button>
          <Button size="sm" variant="outline" disabled={sending} onClick={() => void reply({ approved: false })}>
            {copy.decline}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2 sm:pl-11">
          {input.options.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {input.options.map((option) => (
                <Button key={option} size="sm" variant="outline" disabled={sending} onClick={() => void reply({ answer: option })}>
                  {option}
                </Button>
              ))}
            </div>
          ) : null}
          <form onSubmit={onSubmit}>
            <InputGroup>
              <InputGroupInput
                aria-label={copy.answerPlaceholder}
                placeholder={copy.answerPlaceholder}
                value={answer}
                disabled={sending}
                onChange={(event) => setAnswer(event.target.value)}
              />
              <InputGroupAddon align="inline-end">
                <InputGroupButton type="submit" size="icon-xs" variant="default" disabled={sending || !answer.trim()} aria-label="Send answer">
                  <ArrowUp />
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </form>
        </div>
      )}
    </section>
  );
}

function Composer({ chat, copy, error }: { chat: Chat; copy: typeof CHAT_COPY; error: string | null }) {
  const { draft, setDraft } = chat;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const loading = chat.status === "loading";
  // The next message can be typed while a reply runs and sent once it is done.
  const canSend = draft.trim().length > 0 && !loading && !chat.busy && chat.status !== "submitting";

  useEffect(() => {
    if (!loading) textareaRef.current?.focus();
  }, [loading]);

  function submit() {
    if (canSend) void chat.send(draft);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  }

  return (
    <div className="bg-background px-4 pb-4">
      <form
        className="mx-auto flex w-full max-w-3xl flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {/* Waiting for a free slot is not a failure: a calm status replaces any error from the last attempt. */}
        {chat.waitingForSlot ? (
          <p role="status" aria-live="polite" className="flex items-start gap-2 text-sm text-pretty text-muted-foreground">
            <LoaderCircle className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            {copy.waitingForSlot}
          </p>
        ) : error ? (
          <p role="alert" className="flex items-start gap-2 text-sm text-pretty text-destructive">
            <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
        ) : null}
        <InputGroup className="rounded-2xl bg-background shadow-sm">
          <InputGroupTextarea
            ref={textareaRef}
            aria-label={copy.placeholder}
            placeholder={copy.placeholder}
            rows={1}
            value={draft}
            disabled={loading}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            className="max-h-48 min-h-12 px-4 field-sizing-content"
          />
          <InputGroupAddon align="block-end" className="justify-between">
            <span className="hidden text-xs font-normal text-muted-foreground sm:inline">
              <kbd className="font-sans">Enter</kbd> to send, <kbd className="font-sans">Shift</kbd> + <kbd className="font-sans">Enter</kbd> for a new line
            </span>
            {chat.busy ? (
              <InputGroupButton
                type="button"
                size="icon-sm"
                variant="default"
                className="ml-auto rounded-full"
                onClick={() => void chat.stop()}
                aria-label="Stop the reply"
              >
                <Square className="size-3 fill-current" />
              </InputGroupButton>
            ) : (
              <InputGroupButton
                type="submit"
                size="icon-sm"
                variant="default"
                className="ml-auto rounded-full"
                disabled={!canSend}
                aria-label="Send message"
              >
                <ArrowUp />
              </InputGroupButton>
            )}
          </InputGroupAddon>
        </InputGroup>
      </form>
    </div>
  );
}`);

  file("/app/routes/home.tsx", `import Sparkles from "lucide-react/dist/esm/icons/sparkles.js";
import SquarePen from "lucide-react/dist/esm/icons/square-pen.js";

import { AgentChat } from "~/components/chat/agent-chat";
import { Button } from "~/components/ui/button";
import { useAgentChat } from "~/lib/use-agent-chat";

const APP_NAME = ${JSON.stringify(projectName)};

export function meta() {
  return [{ title: APP_NAME }, { name: "description", content: "Chat with an AI assistant" }];
}

export default function Home() {
  const chat = useAgentChat();
  return (
    <div className="flex h-svh flex-col bg-background">
      <header className="shrink-0 border-b">
        <div className="mx-auto flex h-14 w-full max-w-3xl items-center justify-between gap-4 px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <Sparkles className="size-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h1 className="truncate font-display text-base leading-tight font-semibold">{APP_NAME}</h1>
              <p className="text-xs text-muted-foreground">AI assistant</p>
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void chat.newConversation()}
            disabled={chat.status === "loading" || chat.messages.length === 0}
          >
            <SquarePen />
            New chat
          </Button>
        </div>
      </header>
      <AgentChat chat={chat} className="min-h-0 flex-1" />
    </div>
  );
}`);

  const routes = [
    ["state", "GET", "state"],
    ["messages", "POST", "send"],
    ["events", "GET", "events"],
    ["stop", "POST", "stop"],
    ["inputs/:inputId", "POST", "answer"],
    ["new", "POST", "newConversation"],
  ] as const;
  const entries = ['index("routes/home.tsx")'];
  for (const [path, method, handler] of routes) {
    const module = "routes/api.chat." + path.replace("/:", ".$") + ".ts";
    entries.push(`route("api/chat/${path}", "${module}")`);
    const freshCookie = path === "new" ? ", true" : "";
    file("/app/" + module, [
      `import { chatRoute, ${handler} } from "../lib/chat-api.server";`,
      "",
      `export const ${method === "GET" ? "loader" : "action"} = chatRoute("${method}", ${handler}${freshCookie});`,
    ].join("\n"));
  }
  file("/app/routes.ts", [
    'import { index, route, type RouteConfig } from "@react-router/dev/routes";',
    "",
    "export default [",
    ...entries.map((entry) => "  " + entry + ","),
    "] satisfies RouteConfig;",
  ].join("\n"));
  return files;
}
