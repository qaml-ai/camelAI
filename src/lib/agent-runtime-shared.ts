/**
 * Pure helpers for threads on the hosted agent runtime, shared by the Worker
 * (routes, ChatThreadDO's runtime session) and the browser (the direct
 * runtime-thread view, plans/runtime-threads-direct.md): chiridion's tool
 * names on the runtime, provider error text, and how a runtime human input is
 * asked in the chat's question card.
 */

/**
 * A request id the runtime accepts (its `requestId`, our client message id):
 * letters, digits, `_` and `-`, at most 80.
 */
export const RUNTIME_REQUEST_ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Whether CamelRun v2 is configured on this deployment (tenant, API token,
 * webhook secret, and callback base URL).
 */
export function v2RuntimeConfigured(env: {
  WORKER_BASE_URL?: string;
  AGENT_RUNTIME_V2_TENANT?: string;
  AGENT_RUNTIME_V2_API_TOKEN?: string;
  AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET?: string;
}): boolean {
  return Boolean(
    env.WORKER_BASE_URL?.trim() &&
      env.AGENT_RUNTIME_V2_TENANT?.trim() &&
      env.AGENT_RUNTIME_V2_API_TOKEN?.trim() &&
      env.AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET?.trim(),
  );
}

type GoalModeEnv = Parameters<typeof v2RuntimeConfigured>[0] & { GOAL_MODE_ENABLED?: string };

export function goalModeEnabled(env: GoalModeEnv): boolean {
  return env.GOAL_MODE_ENABLED !== "0" && v2RuntimeConfigured(env);
}

export function goalUnavailableMessage(env: GoalModeEnv): string {
  return v2RuntimeConfigured(env) ? "Goals are turned off right now." : "Goals aren't available on self-hosted camelAI yet.";
}

/**
 * Whether this deployment runs threads on the hosted agent runtime: either
 * CamelRun v2 (`AGENT_RUNTIME_V2_*`) or self-host v1 (`AGENT_RUNTIME_*`) is
 * configured. Every thread runs there (ChatThreadDO's own loop is gone); a
 * thread still on ChatThreadDO moves there when it is next opened or sent to.
 */
export function runtimeDirectThreadsEnabled(env: {
  WORKER_BASE_URL?: string;
  AGENT_RUNTIME_API_TOKEN?: string;
  AGENT_RUNTIME_TENANT?: string;
  AGENT_RUNTIME_DEFINITION?: string;
  AGENT_RUNTIME_V2_TENANT?: string;
  AGENT_RUNTIME_V2_API_TOKEN?: string;
  AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET?: string;
}): boolean {
  return (
    v2RuntimeConfigured(env) ||
    Boolean(
      env.AGENT_RUNTIME_API_TOKEN?.trim() &&
        env.AGENT_RUNTIME_TENANT?.trim() &&
        env.AGENT_RUNTIME_DEFINITION?.trim(),
    )
  );
}

/** The agent reads a browser token allows, which chiridion's read proxy passes through. */
export const RUNTIME_BROWSER_READS: ReadonlySet<string> = new Set(["events", "history", "state", "inputs"]);

/** The browser marker for v2 reads authenticated by the Chiridion session. */
export const V2_BROWSER_SESSION = "chiridion-v2-session";

/**
 * Where the browser reads a runtime thread's agent when the runtime is
 * private (self-host): through chiridion, at this base on its own origin
 * (routes/api/threads.$id.runtime.ts), which the watcher appends
 * `/v1/agents/:id/<read>` to. The workspace is a path segment because the
 * watcher adds its own query string. A runtime says it is private by minting
 * browser tokens that name no URL (its AGENT_BROWSER_URL is empty); the
 * hosted runtime names its own, and browsers read it directly.
 */
export function runtimeReadProxyBase(threadId: string, workspaceId: string): string {
  return `/api/threads/${encodeURIComponent(threadId)}/runtime/${encodeURIComponent(workspaceId)}`;
}

/** The request id of a new thread's first message, sent by the new-chat action. */
export function initialRuntimeRequestId(threadId: string): string {
  return `initial_${threadId}`;
}

/**
 * A recorded refusal of a runtime thread's message still describes the thread
 * when nothing reached the agent after it: its newest history is older.
 */
export function startErrorStillCurrent(
  error: { id: string; error: string; at: number } | null,
  entries: ReadonlyArray<{ message: unknown }>,
): { id: string; error: string } | null {
  if (!error) return null;
  const newest = Math.max(0, ...entries.map(({ message }) => {
    const at = (message as { timestamp?: unknown } | null)?.timestamp;
    return typeof at === "number" && Number.isFinite(at) ? at : 0;
  }));
  return newest > error.at ? null : { id: error.id, error: error.error };
}

/**
 * Cross-site request forgery on the runtime-thread routes, which act with the
 * session cookie while user apps are same-site (*.apps.<host>): a write must
 * be a JSON request (a form cannot send one, another origin cannot without
 * CORS) and, where the browser says, from this origin. Throws a JSON Response.
 */
export function requireSameOriginJson(request: Request): void {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    throw Response.json({ error: "Forbidden" }, { status: 403 });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") {
      throw Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
    }
  }
}

/** Where a runtime thread's scratch space is mounted in its agent (its default workspace volume). */
export const SCRATCH_MOUNT = "/workspace";

/**
 * A path the agent sees under its scratch mount (`/workspace/out/chart.png`),
 * as a path inside the volume (`/out/chart.png`); null for anything else.
 */
export function scratchVolumePath(path: string): string | null {
  if (!path.startsWith(`${SCRATCH_MOUNT}/`) || [...path].some((char) => char.charCodeAt(0) < 0x20)) return null;
  const inner = path.slice(SCRATCH_MOUNT.length);
  if (inner.split("/").some((segment) => segment === ".." || segment === ".")) return null;
  return inner.length > 1 ? inner : null;
}

/** The MCP server name chiridion's tools are served under in the runtime definition. */
export const RUNTIME_TOOL_SERVER = "camel";
export const RUNTIME_TOOL_PREFIX = `${RUNTIME_TOOL_SERVER}__`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** `camel__deploy_project` → `deploy_project`, so the UI renders chiridion's tools as it always has. */
export function localToolName(name: unknown): unknown {
  return typeof name === "string" && name.startsWith(RUNTIME_TOOL_PREFIX) ? name.slice(RUNTIME_TOOL_PREFIX.length) : name;
}

/**
 * A provider error as the runtime's client reports it (`openrouter API error
 * (429): {"error":{"message":…}}`, `Unknown: 429: {…}`), reduced to its
 * message, which chiridion's forwarder wrote for the user.
 */
export function readableProviderError(text: string): string {
  const match = /\(?(\d{3})\)?:\s*(\{[\s\S]*\})\s*$/.exec(text);
  if (!match) return text;
  try {
    const body = JSON.parse(match[2]) as { message?: unknown; error?: unknown };
    const error = isRecord(body.error) ? body.error : body;
    const message = typeof error.message === "string" ? error.message : typeof body.error === "string" ? body.error : null;
    return message?.trim() ? message.trim() : text;
  } catch {
    return text;
  }
}

/** A person's input a suspended run waits on (the runtime's human input). */
export interface RuntimeInput {
  id: string;
  kind: "question" | "approval" | "form" | "url";
  message: string;
  /** What it asks, by kind (the runtime's InputDetail); read defensively, as it arrives as JSON. */
  detail: unknown;
  expiresAt?: number;
}

export interface RuntimeInputAnswer {
  action: "accept" | "decline" | "cancel";
  content?: unknown;
}

export interface RuntimeAppSecretsKeySpec {
  key: string;
  description?: string;
  required: boolean;
  isSecret: boolean;
}

export interface RuntimeAppSecretsPrompt {
  inputId: string;
  workspaceId: string;
  scriptName: string;
  message: string;
  existingKeys: string[];
  keys: RuntimeAppSecretsKeySpec[];
}

/**
 * Recognizes a blind app-secrets elicitation (`x-camelai-kind: "app_secrets"`)
 * emitted by the `prompt_app_secrets` MCP tool. Secret values are submitted
 * directly from the browser to OrgDO, never through the runtime input answer.
 */
export function runtimeInputAppSecrets(input: RuntimeInput): RuntimeAppSecretsPrompt | null {
  if (input.kind !== "form") return null;
  const detail = isRecord(input.detail) ? input.detail : {};
  const schema = isRecord(detail.requestedSchema) ? detail.requestedSchema : null;
  if (!schema || schema["x-camelai-kind"] !== "app_secrets") return null;
  const spec = isRecord(schema["x-camelai-app-secrets"]) ? schema["x-camelai-app-secrets"] : null;
  if (!spec) return null;
  const workspaceId = typeof spec.workspaceId === "string" ? spec.workspaceId.trim() : "";
  const scriptName = typeof spec.scriptName === "string" ? spec.scriptName.trim() : "";
  if (!workspaceId || !scriptName || !Array.isArray(spec.keys)) return null;
  const keys: RuntimeAppSecretsKeySpec[] = [];
  for (const raw of spec.keys) {
    if (!isRecord(raw) || typeof raw.key !== "string" || !raw.key.trim()) continue;
    keys.push({
      key: raw.key.trim(),
      ...(typeof raw.description === "string" && raw.description.trim()
        ? { description: raw.description.trim() }
        : {}),
      required: raw.required !== false,
      isSecret: raw.isSecret !== false,
    });
  }
  if (keys.length === 0) return null;
  const existingKeys = Array.isArray(spec.existingKeys)
    ? spec.existingKeys.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
    : [];
  const message =
    typeof spec.message === "string" && spec.message.trim()
      ? spec.message.trim()
      : input.message || `Configure runtime secrets for ${scriptName}`;
  return {
    inputId: input.id,
    workspaceId,
    scriptName,
    message,
    existingKeys,
    keys,
  };
}

/** A question card for the chat UI (AskUserQuestion's shape), and how its answers become the input's. */
export interface RuntimeInputCard {
  questions: Array<{
    question: string;
    header: string;
    options: Array<{ label: string; description: string }>;
    multiSelect: boolean;
    allowOther: boolean;
  }>;
  answer(answers: Record<string, unknown>): RuntimeInputAnswer;
}

const YES = "Yes";
const NO = "No";

/**
 * How the chat asks an input: `ask_user` questions as they are; approvals and
 * confirmations (an empty form) as Yes/No; a URL step as Done/Cancel with the
 * link. Forms with fields are not asked in chat (null: the input is cancelled).
 */
export function runtimeInputQuestions(input: RuntimeInput): RuntimeInputCard | null {
  const detail = isRecord(input.detail) ? input.detail : {};
  if (input.kind === "question" && Array.isArray(detail.questions)) {
    const questions = (detail.questions as Array<Record<string, unknown>>).map((question) => ({
      question: String(question.question ?? ""),
      header: String(question.header ?? ""),
      options: (Array.isArray(question.options) ? question.options as Array<Record<string, unknown>> : [])
        .map((option) => ({ label: String(option.label ?? ""), description: String(option.description ?? "") })),
      multiSelect: question.multiSelect === true,
      allowOther: question.allowOther === true,
    }));
    return {
      questions,
      answer: (answers) => ({
        action: "accept",
        content: {
          answers: Object.fromEntries(questions.map((question) => {
            const given = String(answers[question.question] ?? "");
            // The chat joins several choices with ", ".
            const labels = question.options.map((option) => option.label);
            const picked = question.multiSelect ? given.split(", ").filter((label) => labels.includes(label)) : [];
            return [question.question, question.multiSelect ? (picked.length > 0 ? picked : [given]) : given];
          })),
        },
      }),
    };
  }
  const yesNo = (question: string, header: string, yes: string, no: string, onYes: RuntimeInputAnswer, onNo: RuntimeInputAnswer): RuntimeInputCard => ({
    questions: [{
      question,
      header,
      options: [{ label: yes, description: "" }, { label: no, description: "" }],
      multiSelect: false,
      allowOther: false,
    }],
    answer: (answers) => (answers[question] === yes ? onYes : onNo),
  });
  if (input.kind === "approval") {
    const tool = typeof detail.tool === "string" ? localToolName(detail.tool) : "this tool";
    return yesNo(input.message || `Allow ${String(tool)} to run?`, "Approve?", YES, NO, { action: "accept" }, { action: "decline" });
  }
  if (input.kind === "url" && typeof detail.url === "string") {
    return yesNo(`${input.message}\n\n${detail.url}`, "Action needed", "Done", "Cancel", { action: "accept" }, { action: "cancel" });
  }
  const schema = isRecord(detail.requestedSchema) ? detail.requestedSchema : {};
  const fields = isRecord(schema.properties) ? Object.keys(schema.properties) : [];
  if (input.kind === "form" && fields.length === 0) {
    // A tool's confirmation (ctx.confirm): a form with nothing to fill in.
    return yesNo(input.message, "Confirm", YES, NO, { action: "accept", content: {} }, { action: "decline" });
  }
  return null;
}

/** Spend stops remain actionable even when the runtime reports a paused run without an error. */
export function runtimeSpendLimitError(stopped: string | undefined): string | undefined {
  switch (stopped) {
    case "spend_limit":
    case "budget_reached":
      return "The run reached its spend limit";
    default:
      return undefined;
  }
}
