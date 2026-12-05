import { defaultReactRouterScaffoldFiles, replaceScaffoldFile, updateScaffoldJson, type ProjectScaffoldFile } from "./project-scaffold";

export function aiChatScaffoldFiles(projectName: string, scriptName: string): ProjectScaffoldFile[] {
  const files = defaultReactRouterScaffoldFiles(projectName, scriptName);
  const file = (path: string, content: string) => replaceScaffoldFile(files, path, content);
  updateScaffoldJson(files, "/package.json", (pkg) => {
    (pkg.dependencies as Record<string, string>)["@camelai/run"] = "2.0.1";
  });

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

const baseUrl = "https://camelrun.internal";

export function camelRun(env: Env) {
  return new CamelRun({
    baseUrl,
    apiKey: "camelai-app",
    // SDK 2.0.1 types allow generic Uint8Array bodies. These v2 requests carry JSON strings.
    fetch: (input, init) => env.CAMELRUN.fetch(new Request(input, init as RequestInit)),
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

// Edit the instructions and enabled tools here to change how every conversation behaves.
// The platform chooses the organization's default model when model is omitted.
export const AGENT = {
  instructions: "You are a helpful assistant. Use the app's time tool for current times and web tools when a question needs current sources.",
  builtins: ["web_search", "web_fetch"],
} satisfies AgentConfig;

export const agentKey = (conversationId: string) => "chat-" + conversationId;
export const actorFor = (conversationId: string) => "visitor-" + conversationId;

export function conversation(request: Request, fresh = false) {
  const match = /(?:^|;\\s*)agent_conversation=([\\da-f]{8}-[\\da-f]{4}-4[\\da-f]{3}-[89ab][\\da-f]{3}-[\\da-f]{12})(?=;|$)/i.exec(request.headers.get("Cookie") ?? "");
  const id = !fresh && match ? match[1] : crypto.randomUUID();
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (fresh || !match) headers.set("Set-Cookie", "agent_conversation=" + id + "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000");
  return { id, headers };
}

export function ensureAgent(env: Env, request: Request, conversationId: string) {
  return camelRun(env).agents.upsert(agentKey(conversationId), { ...AGENT, mcpServers: [appToolsServer(request)] });
}`);

  file("/app/lib/agent-tool-labels.ts", `// Use the qualified MCP name (<server>__<tool>) for app tool labels.
export const toolLabels = {
  app__get_current_time: "Checking the time",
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
import { toolLabels } from "./agent-tool-labels";

export interface AgentToolIdentity {
  agent: string;
  subject: string | null;
  actor: string | null;
  context: Record<string, unknown>;
  runId: string | null;
  toolCallId: string | null;
}

type Fields = Record<string, unknown>;
type Tool = {
  description: string;
  label: string;
  inputSchema: { type: "object"; properties: Fields; required?: string[]; additionalProperties?: boolean };
  run(args: Fields, context: { env: Env; identity: AgentToolIdentity }): unknown;
};

export function defineTools<T extends Record<string, Tool>>(definitions: T): T {
  return definitions;
}

// Add app tools here and add their display labels in agent-tool-labels.ts.
// The dispatcher verifies the caller. Use the identity in the second argument for access checks.
const tools: Record<string, Tool> = defineTools({
  get_current_time: {
    description: "Get the current time in an optional IANA time zone (defaults to UTC).",
    label: toolLabels.app__get_current_time,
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
  return { name: "app", url: new URL("/__camelai/agent-tools", request.url).href, auth: { type: "runtime" }, deferred: false };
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
        ["subject", "actor", "runId", "toolCallId"].every((k) => id[k] === null || typeof id[k] === "string")) {
      return id as unknown as AgentToolIdentity;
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

export type ToolActivity = { id: string; name: string; label: string; status: "running" | "done" | "error" };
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
  return typeof message === "string" && message ? message : "The agent run failed.";
}

export function assistantMessage(id: string): Extract<ChatMessage, { role: "assistant" }> {
  return { id, role: "assistant", text: "", streaming: true, tools: [] };
}

export function updateTool(tools: ToolActivity[], id: string, name: string, status: ToolActivity["status"]) {
  const activity = { id, name, label: toolLabel(name), status };
  return tools.some((t) => t.id === id) ? tools.map((t) => t.id === id ? activity : t) : [...tools, activity];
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
        message.tools = updateTool(message.tools, data.callId, data.name, event.type === "tool_call_start" ? "running" : data.ok === false || data.isError ? "error" : "done");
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
import { actorFor, agentKey, conversation, ensureAgent } from "./agent.server";
import { agentRead, camelRun } from "./camelrun.server";
import { assistantMessage, failureMessage, mapInput, object, updateTool, type ChatMessage, type ChatSnapshot } from "./chat-state";

type Context = { env: Env; request: Request; id: string; params: Record<string, string | undefined> };
type RouteArgs = { request: Request; context: AppLoadContext; params: Context["params"] };
type Handler = (ctx: Context) => Promise<Response> | Response;

export function chatRoute(method: "GET" | "POST", handle: Handler, fresh = false) {
  return async ({ request, context, params }: RouteArgs) => {
    if (request.method !== method) return Response.json({ error: "Method not allowed." }, { status: 405, headers: { Allow: method } });
    const { id, headers } = conversation(request, fresh);
    let reply;
    try {
      reply = await handle({ env: context.cloudflare.env, request, id, params });
    } catch (error) {
      if (!(error instanceof CamelRunError)) throw error;
      reply = Response.json({ error: error.message }, { status: error.status ?? 502 });
    }
    for (const [name, value] of headers) if (!reply.headers.has(name)) reply.headers.set(name, value);
    return reply;
  };
}

const isOpen = (run: RunRecord) => ["queued", "running", "input_required"].includes(run.status);

function historyMessages(rows: HistoryMessage[], runs: RunRecord[]) {
  const messages: ChatMessage[] = [];
  const assistants = new Map<string, Extract<ChatMessage, { role: "assistant" }>>();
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
        if (typeof tool.id === "string" && typeof tool.name === "string") assistant.tools = updateTool(assistant.tools, tool.id, tool.name, "running");
      }
    } else if (row.role === "tool" && typeof content.toolCallId === "string" && typeof content.toolName === "string") {
      const assistant = assistants.get(id) ?? addAssistant(id);
      assistant.tools = updateTool(assistant.tools, content.toolCallId, content.toolName, content.isError ? "error" : "done");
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
    for (const tool of run.toolCalls) assistant.tools = updateTool(assistant.tools, tool.id, tool.name, tool.ok ? "done" : "error");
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
  const run = await agent.submit(text, { actor: actorFor(id), idempotencyKey: clientMessageId });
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
import { eventTypes, fromSnapshot, object, reduceChatEvent, type ChatSnapshot, type ChatStatus, type LiveChat } from "./chat-state";

export type { ToolActivity, ChatMessage, PendingInput, ChatStatus } from "./chat-state";
export { reduceChatEvent } from "./chat-state";

const empty = (): LiveChat => ({ messages: [], cursor: 0, openRuns: [], inputRunId: null, pendingInput: null, error: null });
const describe = (error: unknown) => error instanceof Error ? error.message : String(error);

async function json<T>(url: string, signal: AbortSignal, body?: unknown): Promise<T> {
  const response = await fetch(url, { signal, ...(body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }) });
  const data = await response.json();
  if (!response.ok) throw new Error(String(object(data).error || response.statusText));
  return data as T;
}

export function useAgentChat(options?: { endpoint?: string }) {
  const endpoint = (options?.endpoint ?? "/api/chat").replace(/\\/$/, "");
  const [chat, setChat] = useState(empty);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const lifecycle = useRef<AbortController | null>(null);
  const cursor = useRef(0);
  const source = useRef<EventSource | null>(null);
  const reconnect = useRef<(() => void) | null>(null);
  const action = useRef<Promise<void> | null>(null);
  const conversationId = useRef<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    lifecycle.current = ctrl;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const connect = () => {
      if (ctrl.signal.aborted) return;
      clearTimeout(retry);
      source.current?.close();
      const stream = new EventSource(endpoint + "/events?after=" + cursor.current);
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
            setChat((prev) => reduceChatEvent(prev, event));
          } catch (error) {
            setChat((prev) => ({ ...prev, error: describe(error) }));
          }
        });
      }
      stream.onerror = () => {
        // Normal disconnects reconnect natively with Last-Event-ID. A 404 on a
        // brand new conversation closes EventSource until the first agent exists.
        if (stream.readyState === EventSource.CLOSED && !ctrl.signal.aborted && source.current === stream) {
          retry = setTimeout(connect, delay);
          delay = Math.min(delay * 2, 30000);
        }
      };
    };
    reconnect.current = connect;
    setChat(empty());
    setLoading(true);
    setSubmitting(false);
    action.current = null;
    void json<ChatSnapshot>(endpoint + "/state", ctrl.signal).then((snapshot) => {
      if (ctrl.signal.aborted) return;
      conversationId.current = snapshot.conversationId;
      cursor.current = snapshot.cursor;
      setChat(fromSnapshot(snapshot));
      connect();
    }).catch((err) => {
      if (!ctrl.signal.aborted) setChat((prev) => ({ ...prev, error: describe(err) }));
    }).finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    return () => {
      ctrl.abort();
      clearTimeout(retry);
      source.current?.close();
      source.current = null;
      reconnect.current = null;
    };
  }, [endpoint]);

  // Serialize cookie-changing requests with other actions. A Stop clicked while
  // submit is being acknowledged should run as soon as that request returns.
  async function mutate(work: (signal: AbortSignal) => Promise<void>, fail?: (chat: LiveChat) => LiveChat) {
    const signal = lifecycle.current?.signal;
    if (loading || !signal || signal.aborted) return;
    const visitor = conversationId.current;
    const previous = action.current;
    const task = (async () => {
      if (previous) await previous;
      if (signal.aborted || visitor !== conversationId.current) return;
      try {
        await work(signal);
      } catch (err) {
        if (!signal.aborted) setChat((prev) => ({ ...(fail ? fail(prev) : prev), error: describe(err) }));
      }
    })();
    action.current = task;
    try { await task; } finally {
      if (action.current === task) action.current = null;
    }
  }

  const busy = chat.openRuns.length > 0 || !!chat.pendingInput;
  async function send(text: string) {
    if (busy || action.current) return;
    const lifecycleAtSend = lifecycle.current;
    const id = crypto.randomUUID();
    await mutate(async (signal) => {
      setSubmitting(true);
      setChat((prev) => ({ ...prev, error: null, messages: [...prev.messages, { role: "user", id, text, pending: true }] }));
      const { runId } = await json<{ runId: string }>(endpoint + "/messages", signal, { text, clientMessageId: id });
      if (signal.aborted) return;
      setChat((prev) => {
        const known = prev.messages.some((m) => m.id === "user-" + runId);
        const messages = known ? prev.messages.filter((m) => m.id !== id) : prev.messages.map((m) =>
          m.id === id ? { role: "user" as const, id: "user-" + runId, text } : m);
        const observed = prev.messages.some((m) => m.role === "assistant" && m.id === runId);
        return { ...prev, messages, openRuns: observed || prev.openRuns.includes(runId) ? prev.openRuns : [...prev.openRuns, runId] };
      });
      if (source.current?.readyState !== EventSource.OPEN) reconnect.current?.();
    }, (prev) => ({ ...prev, messages: prev.messages.filter((m) => m.id !== id) }));
    if (!lifecycleAtSend?.signal.aborted) setSubmitting(false);
  }

  async function stop() {
    await mutate(async (signal) => { await json(endpoint + "/stop", signal, {}); });
  }

  async function answer(reply: { approved?: boolean; answer?: string }) {
    const id = chat.pendingInput?.id;
    if (id) await mutate(async (signal) => {
      await json(endpoint + "/inputs/" + encodeURIComponent(id), signal, reply);
    });
  }

  async function newConversation() {
    await mutate(async (signal) => {
      const next = await json<{ conversationId: string }>(endpoint + "/new", signal, {});
      if (signal.aborted) return;
      conversationId.current = next.conversationId;
      cursor.current = 0;
      setChat(empty());
      reconnect.current?.();
    });
  }

  const streaming = chat.messages.some((m) => m.role === "assistant" && m.streaming && m.text);
  const status: ChatStatus = loading ? "loading" : chat.pendingInput ? "waiting_for_input" : busy ? (streaming ? "streaming" : "thinking")
    : submitting ? "submitting" : chat.error ? "error" : "idle";
  return { messages: chat.messages, status, pendingInput: chat.pendingInput, error: chat.error, busy, send, stop, answer, newConversation };
}`);

  file("/app/routes/home.tsx", `import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { useAgentChat } from "~/lib/use-agent-chat";

export function meta() { return [{ title: ${JSON.stringify(projectName)} }]; }

export default function Home() {
  const chat = useAgentChat();
  const [draft, setDraft] = useState("");
  const [reply, setReply] = useState("");
  return <main className="mx-auto max-w-2xl space-y-5 p-6">
    <header className="flex items-center justify-between">
      <h1 className="text-xl font-semibold">{${JSON.stringify(projectName)}}</h1>
      <Button variant="outline" disabled={chat.status === "loading" || chat.status === "submitting"} onClick={() => void chat.newConversation()}>New conversation</Button>
    </header>
    <ol className="space-y-3">{chat.messages.map((m) => <li key={m.id}>
      <strong>{m.role === "user" ? "You" : "Assistant"}</strong>
      <p className="whitespace-pre-wrap">{m.text}</p>
      {m.role === "assistant" && <>{m.tools.map((tool) => <small className="block" key={tool.id}>{tool.label} ({tool.status})</small>)}
        {m.stopped && <small>Stopped</small>}{m.error && <p>{m.error}</p>}</>}
    </li>)}</ol>
    {chat.status === "thinking" && <p role="status">Thinking…</p>}
    {chat.error && <p role="alert">{chat.error}</p>}
    {chat.pendingInput && <section><p>{chat.pendingInput.question}</p>
      {chat.pendingInput.kind === "approval" ? <div className="flex gap-2">
        <Button onClick={() => void chat.answer({ approved: true })}>Approve</Button>
        <Button variant="outline" onClick={() => void chat.answer({ approved: false })}>Decline</Button>
      </div> : <form onSubmit={(e) => { e.preventDefault(); if (reply.trim()) { void chat.answer({ answer: reply }); setReply(""); } }}>
        {chat.pendingInput.options.map((option) => <Button key={option} type="button" variant="outline" onClick={() => void chat.answer({ answer: option })}>{option}</Button>)}
        <Input aria-label="Your answer" value={reply} onChange={(e) => setReply(e.target.value)} /><Button disabled={!reply.trim()}>Answer</Button>
      </form>}
    </section>}
    <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim() && !chat.busy) { void chat.send(draft); setDraft(""); } }}>
      <Textarea aria-label="Message" placeholder="Write a message" maxLength={16000} value={draft} onChange={(e) => setDraft(e.target.value)} />
      {chat.busy ? <Button type="button" onClick={() => void chat.stop()}>Stop</Button>
        : <Button disabled={!draft.trim() || chat.status === "loading" || chat.status === "submitting"}>Send</Button>}
    </form>
  </main>;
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
    const module = "routes/chat-" + handler + ".ts";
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
