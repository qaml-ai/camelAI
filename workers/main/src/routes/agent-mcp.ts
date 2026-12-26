/**
 * MCP server for the hosted agent runtime.
 *
 * The runtime runs the model loop; chiridion serves the tools. `serveTools`
 * (the runtime SDK) verifies the identity token the runtime signs for every
 * request (EdDSA, two minutes, audience = this URL). Its `context` is the
 * { org, workspace, thread } chiridion gave the agent at creation, and
 * `identity.user` (act ?? sub) is who is acting. Each
 * call is authorized against OrgDO and answered by a fresh
 * CodeModeToolsBinding scoped to that org/workspace/thread/user, the same
 * implementation js_exec's `tools.<name>()` calls use today.
 */
import { Buffer } from "node:buffer";
import { serveTools, type RuntimeIdentity } from "@camelai/run/server";
import { InputRequired, type CallToolResult, type ToolContext, type ToolServer } from "@camelai/run";
import { RUNTIME_TOOL_PREFIX } from "../../../../src/lib/agent-runtime-shared";
import { errorToObservabilityFields, recordObservabilityEvent } from "../observability.js";
import {
  ANALYSIS_DEFAULT_DEP_TIMEOUT_MS,
  ANALYSIS_DEFAULT_EXEC_TIMEOUT_MS,
  ANALYSIS_DEFAULT_NOTEBOOK_TIMEOUT_MS,
  ANALYSIS_NOTEBOOK_VALIDATE_TIMEOUT_MS,
} from "../analysis-service.js";
import {
  ANALYSIS_PROJECT_IO_MAX_OVERHEAD_MS,
  ANALYSIS_PROJECT_IO_OVERHEAD_MS,
  changedToolConfirmation,
  CODE_MODE_PI_PASSTHROUGH_TOOL_DEFINITIONS,
  CODE_MODE_TOOL_DEFINITIONS,
} from "../code-mode-tools.js";
import { SANDBOX_EXEC_DEADLINE_GRACE_MS } from "../sandbox-exec-deadline.js";
import type { CodeModeToolsProps, DestructiveConfirmation } from "../code-mode-tools.js";
import type { Env, RouteContext } from "../types.js";
import { getOrgStub } from "../helpers/stubs.js";
import { recordWorkspaceThreadStreaming } from "../thread-status.js";
import { v2RuntimeUrl } from "../agent-runtime/runtime-api.js";

/**
 * CodeModeToolsBinding tools the runtime does NOT get (none now: the old
 * loop's AskUserQuestion, web and subagent tools are gone, replaced by the
 * runtime's builtins). Everything else that is not hidden (the warehouse_*
 * compatibility aliases) is served; tools that touch the thread's UI state
 * (TodoWrite, set_preview...) write it to OrgDO under the signed threadId.
 */
export const AGENT_MCP_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set<string>([]);

/**
 * Tools that confirm with the user first: over MCP the question
 * goes through the runtime (ctx.confirm, the turn waits), then the tool runs
 * preconfirmed.
 */
export const AGENT_MCP_CONFIRMED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "delete_app",
  "delete_project",
  "create_integration",
  "delete_connection",
  "save_workspace_skill",
]);

export const AGENT_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(
  CODE_MODE_TOOL_DEFINITIONS
    .filter((definition) => !definition.hidden && !AGENT_MCP_EXCLUDED_TOOL_NAMES.has(definition.name))
    .map((definition) => definition.name),
);

type ToolsBinding = {
  describeDestructiveConfirmation(name: string, args: unknown): Promise<DestructiveConfirmation | null>;
  callToolEnvelope(
    name: string,
    args: unknown,
  ): Promise<{ ok: true; data: unknown } | { ok: false; error: { message: string } }>;
};
export type ToolsFactory = (props: CodeModeToolsProps) => ToolsBinding;

export interface AgentMcpOptions {
  /** Where the runtime's keys are fetched from; tests pass `testRuntime().fetch`. */
  fetch?: typeof globalThis.fetch;
  version?: "v2";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function toolError(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * The binding props a verified identity may act with, or why not. `context`
 * was set by chiridion at agent creation (the runtime signs it; the agent
 * cannot change it); membership is checked on every call so a removed user
 * loses tool access at once.
 */
export async function authorizeRuntimeIdentity(
  env: Env,
  identity: RuntimeIdentity,
  version?: "v2",
): Promise<CodeModeToolsProps | { error: string }> {
  const expectedTenant = (version === "v2" ? env.AGENT_RUNTIME_V2_TENANT : env.AGENT_RUNTIME_TENANT)?.trim();
  if (version === "v2" && (!expectedTenant || !identity.actor)) {
    return { error: "Forbidden: the v2 call has no configured tenant or signed sender" };
  }
  if (expectedTenant && identity.tenant !== expectedTenant) {
    return { error: "Forbidden: the agent belongs to another runtime tenant" };
  }
  const orgId = text(identity.context.org);
  const workspaceId = text(identity.context.workspace);
  const threadId = text(identity.context.thread);
  const userId = text(identity.user);
  if (!orgId || !workspaceId || !threadId || !userId) {
    return { error: "Forbidden: the agent has no org, workspace, thread or user" };
  }
  const access = await getOrgStub(env, orgId).validateChatWebSocketAccess(userId, workspaceId, threadId);
  if (!access.ok) return { error: `Forbidden (${access.reason})` };
  if (access.orgId !== orgId) return { error: "Forbidden (org_mismatch)" };
  if (version === "v2" && (
    access.runtime?.runtimeVersion !== "v2" || !identity.agent || access.runtime.agentId !== identity.agent
  )) {
    return { error: "Forbidden (agent_mismatch)" };
  }
  return {
    orgId,
    workspaceId,
    threadId,
    userId,
    ...(version === "v2" && access.runtime?.goalId ? { runId: identity.requestId ?? undefined } : {}),
  };
}

/**
 * The runtime declares at most 64 of a source's tools to the model directly
 * (the rest are reached from js_exec), in list order; js_exec runs are capped
 * at 120 s, so long tools must be among them. List the ones chiridion's own
 * loop gives the model directly first: the file tools, then the Pi passthrough
 * tools (deploy_project, run_notebook, set_preview, ...).
 */
const DIRECT_FIRST = new Set([
  "read", "write", "edit", "ls", "delete", "import_file",
  ...CODE_MODE_PI_PASSTHROUGH_TOOL_DEFINITIONS.map((definition) => definition.name),
]);

let cachedAgentMcpTools: ReturnType<typeof buildAgentMcpTools> | null = null;

// camelRun takes the larger of this whole-call budget and its allowance for
// explicit timeoutMs > 300 s. Defaults cover omitted and shorter commands.
// Match the sandbox deadline plus camelRun's 45 s for setup and reply delivery.
const MCP_DELIVERY_MARGIN_MS = 45_000;

function analysisTimeoutMeta(name: string) {
  const margin = SANDBOX_EXEC_DEADLINE_GRACE_MS + MCP_DELIVERY_MARGIN_MS;
  const project = ANALYSIS_PROJECT_IO_MAX_OVERHEAD_MS + margin;
  switch (name) {
    case "run_code":
    case "inspect_archive":
      // Scratch calls always use the base allowance, independent of tree size.
      return { "agent-runtime/timeoutMs": ANALYSIS_DEFAULT_EXEC_TIMEOUT_MS + ANALYSIS_PROJECT_IO_OVERHEAD_MS + margin };
    case "analysis_exec":
    case "extract_archive":
      return { "agent-runtime/timeoutMs": ANALYSIS_DEFAULT_EXEC_TIMEOUT_MS + project };
    case "run_notebook":
      return { "agent-runtime/timeoutMs": ANALYSIS_DEFAULT_NOTEBOOK_TIMEOUT_MS + ANALYSIS_NOTEBOOK_VALIDATE_TIMEOUT_MS + project };
    case "add_python_dependency":
      return { "agent-runtime/timeoutMs": ANALYSIS_DEFAULT_DEP_TIMEOUT_MS + project };
    default:
      return {};
  }
}

function buildAgentMcpTools() {
  const served = CODE_MODE_TOOL_DEFINITIONS.filter((definition) => AGENT_MCP_TOOL_NAMES.has(definition.name));
  return [
    ...served.filter((definition) => DIRECT_FIRST.has(definition.name)),
    ...served.filter((definition) => !DIRECT_FIRST.has(definition.name)),
  ].map((definition) => ({
      name: definition.name,
      // Only qualify examples in our own descriptions. The runtime qualifies
      // the registered tool name separately when it imports this MCP server.
      description: definition.description.replace(/\btools\.(\w+)/g, (example, name) =>
        AGENT_MCP_TOOL_NAMES.has(name) ? `tools.${RUNTIME_TOOL_PREFIX}${name}` : example),
      // Tools that wait on the user cannot run in js_exec; the ones chiridion's
      // loop gives the model directly (long builds and notebooks among them,
      // which outlast js_exec's 120 s) stay direct too; the rest are for code.
      _meta: {
        ...analysisTimeoutMeta(definition.name),
        "agent-runtime/exposure": AGENT_MCP_CONFIRMED_TOOL_NAMES.has(definition.name) ||
          definition.name === "prompt_connection_setup" ||
          definition.name === "prompt_app_secrets"
          ? "direct"
          : DIRECT_FIRST.has(definition.name) ? "both" : "codemode",
      },
      // TypeBox schemas are JSON Schema; the round trip drops its symbol keys.
      inputSchema: JSON.parse(JSON.stringify(definition.parameters)) as Record<string, unknown>,
    }));
}

export function agentMcpTools() {
  return (cachedAgentMcpTools ??= buildAgentMcpTools());
}

function isContentBlock(block: unknown): block is Record<string, unknown> {
  if (!isRecord(block)) return false;
  if (block.type === "text") return typeof block.text === "string";
  return block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string";
}

/** An MCP tools/call result from the code-mode envelope. */
export function toMcpResult(envelope: Awaited<ReturnType<ToolsBinding["callToolEnvelope"]>>): CallToolResult {
  if (!envelope.ok) return toolError(envelope.error.message);
  const { data } = envelope;
  // The Pi file tools already answer in MCP content blocks (text, and images
  // the model should see natively): pass them through. Code (js_exec) gets the
  // structured value, so it carries the text beside the details (a read's
  // file text, not only its truncation metadata). Always an object, details
  // or not: code that reads `.text` must not get a bare string for short files.
  if (isRecord(data) && Array.isArray(data.content) && data.content.length > 0 && data.content.every(isContentBlock)) {
    const text = data.content.flatMap((block) => (block.type === "text" ? [block.text as string] : [])).join("\n");
    return {
      content: data.content,
      structuredContent: { ...(isRecord(data.details) ? data.details : {}), text },
      ...(data.isError === true ? { isError: true } : {}),
    };
  }
  // Screenshots (browser_action screenshot, take_screenshot with
  // include_image_data_url) answer { imageDataUrl, ... }: show the image, not
  // its base64 as JSON text.
  const image = isRecord(data) ? imageDataUrlBlock(data.imageDataUrl) : null;
  if (image && isRecord(data)) {
    const { imageDataUrl: _imageDataUrl, ...rest } = data;
    return { content: [{ type: "text", text: JSON.stringify(rest) }, image], structuredContent: rest };
  }
  return {
    content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data ?? null) }],
    ...(isRecord(data) ? { structuredContent: data } : {}),
  };
}

// @camelai/run's answerMcp checks the UTF-8 JSON of the whole CallToolResult,
// including both copies of the output and the escaping in the text block.
const MCP_RESULT_LIMIT_BYTES = 1024 * 1024;

function mcpResultBytes(result: CallToolResult): number {
  return Buffer.byteLength(JSON.stringify(result));
}

function boundMcpResult(name: string, result: CallToolResult): CallToolResult {
  const bytes = mcpResultBytes(result);
  if (bytes <= MCP_RESULT_LIMIT_BYTES) return result;

  const size = `The MCP result of ${bytes} bytes exceeded the limit of ${MCP_RESULT_LIMIT_BYTES} bytes (1 MiB).`;
  const advice = `${size} Write the output to a file, narrow the query, or page through the results.`;
  const note = `Tool output truncated. ${advice}`;
  // Never clip a confirmation, turn an error into success, or send a broken image.
  if (result.resultType === "input_required") return toolError(`${size} Shorten the input request.`);
  if (result.isError || result.content.some(block => block.type !== "text")) return toolError(advice);

  // Estimate a preview from the original size, then check the actual encoded
  // result. Rows and escaped characters can vary widely in size.
  function preview(length: number, render: (keep: number) => CallToolResult): CallToolResult {
    let keep = Math.max(1, Math.floor(length * MCP_RESULT_LIMIT_BYTES / bytes));
    while (keep > 0) {
      const candidate = render(keep);
      if (mcpResultBytes(candidate) <= MCP_RESULT_LIMIT_BYTES) return candidate;
      keep = Math.floor(keep / 2);
    }
    return toolError(advice);
  }

  const data = result.structuredContent;
  if (data && (typeof data.stdout === "string" || typeof data.stderr === "string")) {
    // Nonzero exits can repeat a whole stream in error. Keep exit status and
    // short streams intact, and retain the end of tracebacks.
    const streams = ["stdout", "stderr", "error"];
    const longest = Math.max(...streams.map(key => typeof data[key] === "string" ? data[key].length : 0));
    return preview(longest, keep => {
      const output: Record<string, unknown> = { ...data, truncated: true };
      for (const key of streams) {
        const value = data[key];
        if (typeof value === "string" && value.length > keep) {
          output[key] = `[${note}]\n${value.slice(-keep).toWellFormed()}`;
        }
      }
      return toMcpResult({ ok: true, data: output });
    });
  }

  // Connection adapters return JSON in an MCP text block. The signed runtime
  // parses that block for codemode, so keep it valid and show only whole rows.
  if (name === "connections_query" || name === "connections_invoke") {
    let query: unknown = data;
    if (typeof data?.text === "string") {
      try {
        query = JSON.parse(data.text);
      } catch {
        return toolError(advice);
      }
    }
    if (!isRecord(query)) return toolError(advice);
    const key = Array.isArray(query.rows) ? "rows" : "data";
    const rows = query[key];
    if (!Array.isArray(rows) || rows.length < 2) return toolError(advice);

    // Put the warning before the potentially long row list, even if the
    // upstream connection supplied a notice of its own.
    const { truncationNote: _upstreamNote, ...fields } = query;
    return preview(rows.length, keep => {
      const output = {
        truncationNote: `${note} Showing the first ${keep} of ${rows.length} rows.`,
        ...fields,
        [key]: rows.slice(0, keep),
        truncated: true,
      };
      if (typeof data?.text !== "string") return toMcpResult({ ok: true, data: output });
      const text = JSON.stringify(output);
      return { content: [{ type: "text", text }], structuredContent: { ...data, text, truncated: true } };
    });
  }

  const text = result.content[0]?.text;
  if (!data && typeof text === "string") {
    return preview(text.length, keep => toMcpResult({
      ok: true, data: `[${note}]\n${text.slice(0, keep).toWellFormed()}`,
    }));
  }
  return toolError(advice);
}

function imageDataUrlBlock(value: unknown): { type: "image"; data: string; mimeType: string } | null {
  if (typeof value !== "string") return null;
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(value);
  return match ? { type: "image", data: match[2], mimeType: match[1].toLowerCase() } : null;
}

/** How often a tool call in flight renews its runtime thread's 5-minute running lease. */
const RUNNING_HEARTBEAT_MS = 60_000;

/**
 * A runtime thread has no ChatThreadDO to heartbeat its running lease, and
 * the runtime reports nothing while a tool call runs: keep the thread marked
 * running for as long as one is in flight here. The call's start marks it
 * (bringing back a row the sweeper cleared); the ticks only renew it.
 */
function runningHeartbeat(env: Env, workspaceId: string, threadId: string | undefined): () => void {
  if (!threadId) return () => {};
  // Never in the tool call's way: a lease write that fails is only logged.
  const mark = (options?: { refresh: true; source: string }) => {
    Promise.resolve()
      .then(() => recordWorkspaceThreadStreaming(env, workspaceId, threadId, true, options))
      .catch((error) => console.warn("[agent-mcp] could not renew the thread's running lease", error));
  };
  mark();
  const timer = setInterval(() => mark({ refresh: true, source: "runtime_tool_call" }), RUNNING_HEARTBEAT_MS);
  return () => clearInterval(timer);
}

async function callConfirmedTool(
  env: Env, tools: ToolsFactory, props: CodeModeToolsProps, name: string, args: Record<string, unknown>, context: ToolContext,
  version?: "v2",
): Promise<CallToolResult> {
  const org = getOrgStub(env, props.orgId);
  const key = context.idempotencyKey;
  // A resumed call describes the current state again. Keep the original fingerprint
  // across InputRequired and clear it on terminal errors, even if description fails.
  let forget = true;
  try {
    const description = await tools(props).describeDestructiveConfirmation(name, args);
    forget = name === "save_workspace_skill" || description?.fingerprint !== undefined;
    let confirmedFingerprint: string | undefined;
    if (description) {
      if (version !== "v2" && description.question.length > 4000) {
        const message = name === "save_workspace_skill"
          ? "This skill is too long to review in the chat. Show the user the draft so an admin can add it in Settings → Workspace → Skills."
          : "This confirmation is too long to show in the chat.";
        return toMcpResult({ ok: true, data: { success: false, cancelled: true, message } });
      }
      let accepted: boolean;
      try {
        accepted = await context.confirm(description.question);
      } catch (error) {
        if (error instanceof InputRequired && description.fingerprint !== undefined) {
          await org.rememberToolConfirmation(key, description.fingerprint);
          forget = false;
        }
        throw error;
      }
      if (!accepted) {
        const message = name === "create_integration" ? "Connection not added."
          : name === "save_workspace_skill" ? "Skill not saved." : "The user declined.";
        return toMcpResult({ ok: true, data: { success: false, cancelled: true, message } });
      }
      if (description.fingerprint !== undefined) {
        const stored = await org.getToolConfirmation(key);
        if (stored !== description.fingerprint) {
          return toMcpResult({ ok: true, data: changedToolConfirmation(description.changedMessage) });
        }
        confirmedFingerprint = stored;
      }
    }
    return toMcpResult(await tools({
      ...props, preconfirmed: description !== null, confirmedFingerprint,
    }).callToolEnvelope(name, args));
  } finally {
    if (forget) await org.forgetToolConfirmation(key);
  }
}

export function agentToolServer(env: Env, tools: ToolsFactory, version?: "v2"): ToolServer {
  return {
    listTools: agentMcpTools,
    async callTool(name, args, context) {
      if (!AGENT_MCP_TOOL_NAMES.has(name)) throw new Error(`Unknown tool: ${name}`);
      // serveTools always verifies a token and sets the identity.
      if (!context.identity) return toolError("Forbidden: no runtime identity");
      const props = await authorizeRuntimeIdentity(env, context.identity, version);
      if ("error" in props) return toolError(props.error);
      // The model's tool call (the js_exec call, for calls from code): the
      // binding streams build progress and records artifacts under it, into
      // the thread's live UI, as it does for js_exec's calls in chiridion.
      const parentToolUseId = context.toolCallId;
      const scoped = parentToolUseId ? { ...props, parentToolUseId } : props;
      const stopHeartbeat = runningHeartbeat(env, props.workspaceId, props.threadId);
      try {
        if (AGENT_MCP_CONFIRMED_TOOL_NAMES.has(name)) {
          return await callConfirmedTool(env, tools, scoped, name, args, context, version);
        }
        if (name === "prompt_app_secrets") {
          return await handlePromptAppSecrets(env, props, args, context);
        }
        const result = toMcpResult(await tools(scoped).callToolEnvelope(name, args));
        if (name === "prompt_connection_setup") return await connectionSetupFallback(env, result, args, context);
        return result;
      } catch (error) {
        if (error instanceof InputRequired) {
          return {
            resultType: "input_required",
            inputRequests: error.inputRequests,
            ...(error.requestState ? { requestState: error.requestState } : {}),
          } as unknown as CallToolResult;
        }
        throw error;
      } finally {
        stopHeartbeat();
      }
    },
  };
}

const APP_SECRET_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * Blind runtime secrets prompt: suspends the turn with an app_secrets form
 * elicitation so the chat UI opens a secure popup that submits secret values
 * directly to OrgDO (never through the agent runtime or LLM context). When the
 * user finishes, only configured key names are returned to the model.
 */
async function handlePromptAppSecrets(
  env: Env,
  props: CodeModeToolsProps,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<CallToolResult> {
  const appName = text(args.app_name);
  if (!appName) return toolError("app_name is required");

  const rawKeys = Array.isArray(args.keys) ? args.keys : [];
  if (rawKeys.length === 0) return toolError("keys must be a non-empty array");
  if (rawKeys.length > 20) return toolError("At most 20 keys can be requested at once");

  const normalizedKeys: Array<{
    key: string;
    description?: string;
    required: boolean;
    isSecret: boolean;
  }> = [];
  const seenKeys = new Set<string>();
  for (const raw of rawKeys) {
    if (!isRecord(raw)) return toolError("Each entry in keys must be an object with a key string");
    const key = text(raw.key);
    if (!APP_SECRET_KEY_RE.test(key)) {
      return toolError(
        `Invalid variable name "${key}": must start with a letter or underscore and contain only letters, digits, and underscores.`,
      );
    }
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const description = text(raw.description);
    normalizedKeys.push({
      key,
      ...(description ? { description: description.slice(0, 240) } : {}),
      required: raw.required !== false,
      isSecret: raw.is_secret !== false,
    });
  }

  const orgStub = getOrgStub(env, props.orgId);
  const script = await orgStub.getWorkerScript(appName);
  if (!script || script.workspace_id !== props.workspaceId) {
    return toolError(
      `Deployed app '${appName}' was not found in this workspace. Deploy the app first with deploy_project before prompting for runtime secrets.`,
    );
  }

  const existingBefore = await orgStub.listAppEnvVars(script.script_name);
  const existingKeys = existingBefore.map((entry) => entry.key);
  const customMessage = text(args.message);
  const promptMessage =
    customMessage ||
    `Configure runtime secrets for ${script.script_name} (${normalizedKeys.map((k) => k.key).join(", ")})`;

  const answer = await context.ask(promptMessage, {
    type: "object",
    "x-camelai-kind": "app_secrets",
    "x-camelai-app-secrets": {
      workspaceId: props.workspaceId,
      scriptName: script.script_name,
      message: promptMessage,
      existingKeys,
      keys: normalizedKeys,
    },
    properties: {
      saved: { type: "boolean", title: "Saved" },
    },
  });

  const existingAfter = await orgStub.listAppEnvVars(script.script_name);
  const configuredSet = new Set(existingAfter.map((entry) => entry.key));
  const configuredKeys = normalizedKeys
    .map((entry) => entry.key)
    .filter((key) => configuredSet.has(key));
  const missingKeys = normalizedKeys
    .filter((entry) => entry.required && !configuredSet.has(entry.key))
    .map((entry) => entry.key);

  if (!answer) {
    return toMcpResult({
      ok: true,
      data: {
        ok: true,
        app_name: script.script_name,
        cancelled: true,
        configured_keys: configuredKeys,
        missing_keys: missingKeys,
        note: "The user dismissed the secrets prompt. Only key names are reported; secret values are never visible to the agent.",
      },
    });
  }

  return toMcpResult({
    ok: true,
    data: {
      ok: true,
      app_name: script.script_name,
      cancelled: false,
      configured_keys: configuredKeys,
      all_configured_keys: existingAfter.map((entry) => entry.key),
      missing_keys: missingKeys,
      note: "Secret values are stored encrypted at rest and injected as env.<KEY> on every request (including Durable Objects) across all future redeployments. The agent cannot read secret values.",
    },
  });
}

/**
 * prompt_connection_setup shows chiridion's own setup form in the thread's
 * chat (credentials never pass through the runtime). With nobody in the chat
 * to fill it in (a Slack or email thread), send the user to the connections
 * page instead, through the runtime (ctx.requireUrl), when it is https.
 */
async function connectionSetupFallback(
  env: Env,
  result: CallToolResult,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<CallToolResult> {
  const data = result.structuredContent;
  const unavailable = data?.cancelled === true && !data.requestId;
  const base = env.WORKER_BASE_URL?.replace(/\/+$/, "") ?? "";
  if (!unavailable || !base.startsWith("https://")) return result;
  const type = typeof args.integration_type === "string" ? args.integration_type : "the";
  const done = await context.requireUrl(
    `${base}/connections`,
    typeof args.message === "string" && args.message.trim() ? args.message : `Set up ${type} connection in camelAI, then come back.`,
  );
  return toMcpResult({
    ok: true,
    data: done
      ? { completed: true, message: "The user says they set up the connection; check it with connections_list." }
      : { cancelled: true, message: "The user did not set up the connection." },
  });
}

export function agentMcpHandler(env: Env, tools: ToolsFactory, options: AgentMcpOptions = {}) {
  // The SDK refuses tokens of other tenants' agents, and so needs ours.
  const v2 = options.version === "v2";
  const tenant = (v2 ? env.AGENT_RUNTIME_V2_TENANT : env.AGENT_RUNTIME_TENANT)?.trim();
  const runtime = v2 ? v2RuntimeUrl(env) : env.AGENT_RUNTIME_URL?.trim();
  if (!tenant || !runtime) {
    return async (_req: Request) => Response.json({ error: "The agent runtime is not configured" }, { status: 503 });
  }
  const audience = v2 ? undefined : env.AGENT_RUNTIME_MCP_AUDIENCE;
  const serve = serveTools(observedToolServer(env, agentToolServer(env, tools, options.version)), {
    tenant,
    runtime,
    ...(audience ? { audience } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    metadata: false,
    serverInfo: { name: "camelai", version: "1.0.0" },
  });
  return async (req: Request) => {
    const response = await serve(req);
    // The SDK refuses a missing, expired, misaddressed or foreign token before any tool runs.
    if (response.status === 401) {
      recordObservabilityEvent(env, {
        event: "agent_mcp_auth_failed",
        severity: "warn",
        component: "agent_mcp",
        status: req.headers.get("Authorization") ? "invalid_token" : "no_token",
        statusCode: 401,
      });
    }
    return response;
  };
}

/** A tool result's outcome for telemetry: refused by authorization, failed, waiting on a person, or ok. */
function callOutcome(result: CallToolResult): string {
  if (result.resultType === "input_required") return "input_required";
  if (!result.isError) return "ok";
  const first = result.content[0];
  return first?.type === "text" && typeof first.text === "string" && first.text.startsWith("Forbidden") ? "forbidden" : "error";
}

/**
 * Bound the final reply for serveTools before recording the tool's outcome.
 * Record each tool call (agent_mcp_call): the tool, its outcome and duration,
 * and the thread it ran for. Only ids and the tool's name; never its arguments
 * or output.
 */
export function observedToolServer(env: Env, server: ToolServer): ToolServer {
  return {
    ...server,
    async callTool(name, args, context) {
      const started = Date.now();
      const scope = context.identity?.context ?? {};
      const record = (status: string, error?: unknown) => recordObservabilityEvent(env, {
        event: "agent_mcp_call",
        severity: status === "ok" || status === "input_required" ? "info" : "warn",
        component: "agent_mcp",
        operation: name,
        status,
        threadId: text(scope.thread) || null,
        workspaceId: text(scope.workspace) || null,
        orgId: text(scope.org) || null,
        userId: text(context.identity?.user) || null,
        durationMs: Date.now() - started,
        ...(error === undefined ? {} : { errorName: errorToObservabilityFields(error).errorName }),
      });
      try {
        const result = boundMcpResult(name, await server.callTool(name, args, context));
        record(callOutcome(result));
        return result;
      } catch (error) {
        record(error instanceof InputRequired ? "input_required" : "exception", error instanceof InputRequired ? undefined : error);
        throw error;
      }
    },
  };
}

export async function handleAgentMcp({ req, env, ctx }: RouteContext, version?: "v2"): Promise<Response> {
  const exports = (ctx as unknown as {
    exports: { CodeModeToolsBinding(init: { props: CodeModeToolsProps }): ToolsBinding };
  }).exports;
  return agentMcpHandler(env, (props) => exports.CodeModeToolsBinding({ props }), { version })(req);
}
