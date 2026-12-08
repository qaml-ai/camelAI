import { mintDoRpcCapability } from "../../../src/lib/do-rpc-capability";
import {
  dispatchWorkflow,
  DynamicWorkflowBinding,
  type LoadWorkflowRunnerContext,
  type WorkflowRunner,
} from "@cloudflare/dynamic-workflows";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { AIVirtualBindingProps } from "./ai-virtual-binding";
import type { AppBrowserBindingProps } from "./app-browser-binding";
import type { AppScreenshotBindingProps } from "./app-screenshot-binding";
import type { CodeModeToolsProps } from "./code-mode-tools";
import { SECURE_FETCH_REDIRECT_HEADER } from "./secure-fetch";
import type { WorkspaceCronDO } from "./workspace-cron";

const AUTOMATION_WORKFLOW_ENTRYPOINT = "AutomationWorkflow";
const AUTOMATION_COMPATIBILITY_DATE = "2026-05-18";

export { DynamicWorkflowBinding };

interface DeterministicAutomationMetadata {
  workspaceId?: unknown;
  automationId?: unknown;
  sourceVersion?: unknown;
}

interface DeterministicAutomationWorkflowEnv {
  DO_RPC_CAPABILITY_KEY?: string;
  WORKSPACE_CRON?: DurableObjectNamespace<WorkspaceCronDO>;
  CODE_MODE_LOADER?: WorkerLoader;
}

interface AutomationRunStatusTarget {
  cronStub: DurableObjectStub<WorkspaceCronDO>;
  workspaceId: string;
  automationId: string;
  instanceId: string;
}

interface WorkflowExecutionContextLike {
  waitUntil?: (promise: Promise<unknown>) => void;
  exports?: WorkerEntrypointFactories;
}

interface WorkerEntrypointFactories {
  CodeModeToolsBinding?: (options: { props: CodeModeToolsProps }) => unknown;
  AIVirtualBinding?: (options: { props: AIVirtualBindingProps }) => unknown;
  CamelAiService?: (options: { props: AIVirtualBindingProps }) => unknown;
  SecureFetchBinding?: (options: { props: Pick<CodeModeToolsProps, "orgId" | "workspaceId"> }) => unknown;
  AppScreenshotBinding?: (options: { props: AppScreenshotBindingProps }) => unknown;
  AppBrowserBinding?: (options: { props: AppBrowserBindingProps }) => unknown;
}

function requireMetadataString(
  metadata: DeterministicAutomationMetadata,
  key: "workspaceId" | "automationId",
): string {
  const value = metadata[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Dynamic automation metadata is missing ${key}`);
  }
  return value.trim();
}

function requireSourceVersion(metadata: DeterministicAutomationMetadata): number {
  const value = metadata.sourceVersion;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new Error("Dynamic automation metadata is missing sourceVersion");
  }
  return Math.floor(value);
}

function getWorkspaceCronStub(
  env: DeterministicAutomationWorkflowEnv,
  workspaceId: string,
): DurableObjectStub<WorkspaceCronDO> {
  if (!env.WORKSPACE_CRON) {
    throw new Error("WORKSPACE_CRON binding is not configured");
  }

  return env.WORKSPACE_CRON.get(
    env.WORKSPACE_CRON.idFromName(workspaceId),
  ) as DurableObjectStub<WorkspaceCronDO>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Retry config for the terminal status write. It is a DO RPC that a deploy can
 * disrupt (the WorkspaceCronDO is relocated mid-call), so the Workflows engine
 * must durably retry it rather than dropping it.
 */
const RUN_STATUS_STEP_CONFIG = {
  retries: { limit: 6, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
} as const;

/**
 * Write the terminal run status to WorkspaceCronDO. THROWS on RPC failure so the
 * enclosing `step.do` retries; a `false` return (the run row is gone/superseded)
 * is terminal and only logged.
 */
async function writeWorkflowRunStatus(
  target: AutomationRunStatusTarget,
  status: "success" | "error",
  error?: unknown,
): Promise<void> {
  const recorded = await target.cronStub.recordDeterministicAutomationRunResult({
    workspaceId: target.workspaceId,
    automationId: target.automationId,
    instanceId: target.instanceId,
    status,
    error: status === "error" ? errorMessage(error) : null,
  });
  if (!recorded) {
    console.warn(
      "[DeterministicAutomationWorkflow] run status row missing; not recorded",
      {
        workspaceId: target.workspaceId,
        automationId: target.automationId,
        instanceId: target.instanceId,
        status,
      },
    );
  }
}

/**
 * Record the terminal status durably, inside a `step.do`, so the Workflows engine
 * retries the DO RPC across transient failures (e.g. a deploy relocating the
 * WorkspaceCronDO) instead of the previous fire-and-forget call that swallowed
 * errors and could strand a run in `started`. Cloudflare already resumes the
 * workflow itself across deploys; this makes the bridge to our run record equally
 * durable.
 */
export async function recordWorkflowRunStatus(
  step: WorkflowStep,
  target: AutomationRunStatusTarget | null,
  status: "success" | "error",
  error?: unknown,
): Promise<void> {
  if (!target) return;
  try {
    await step.do(`camelai:record-run-status:${status}`, RUN_STATUS_STEP_CONFIG, () =>
      writeWorkflowRunStatus(target, status, error),
    );
  } catch (recordError) {
    console.error(
      "[DeterministicAutomationWorkflow] failed to durably record run status",
      {
        workspaceId: target.workspaceId,
        automationId: target.automationId,
        instanceId: target.instanceId,
        status,
        error: errorMessage(recordError),
      },
    );
  }
}

export function loadAutomationWorker(input: {
  env: DeterministicAutomationWorkflowEnv;
  workflowEnv: Record<string, unknown>;
  cacheKey: string;
  source: string;
  globalOutbound?: Fetcher | null;
}): WorkerStub {
  const loader = input.env.CODE_MODE_LOADER as
    | (WorkerLoader & { load?: (code: WorkerLoaderWorkerCode) => WorkerStub })
    | undefined;
  if (!loader) {
    throw new Error("CODE_MODE_LOADER binding is not configured");
  }

  const secureFetch = input.workflowEnv.SECURE_FETCH;
  const globalOutbound: Fetcher | null =
    input.globalOutbound !== undefined
      ? input.globalOutbound
      : secureFetch &&
          (typeof secureFetch === "object" || typeof secureFetch === "function")
        ? (secureFetch as Fetcher)
        : null;

  const workerCode: WorkerLoaderWorkerCode = {
    compatibilityDate: AUTOMATION_COMPATIBILITY_DATE,
    mainModule: "index.js",
    modules: {
      "index.js": { js: input.source },
    },
    env: input.workflowEnv,
    globalOutbound,
  };

  return typeof loader.load === "function"
    ? loader.load(workerCode)
    : loader.get(input.cacheKey, () => workerCode);
}

interface JsToken {
  kind: "word" | "string" | "punct" | "other";
  value: string;
  start: number;
  end: number;
  depth: number;
  canFollowWithRegex?: boolean;
  closedFnExpr?: boolean;
}

interface JsSpan {
  start: number;
  end: number;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

const EXPRESSION_BRACE_PREFIX_KEYWORDS = new Set([
  "await",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const STATEMENT_START_PUNCTS = new Set([";", "{", "}", "=>"]);

function readUnicodeEscape(source: string, backslashIdx: number): { char: string; nextIdx: number } | null {
  if (source[backslashIdx] !== "\\" || source[backslashIdx + 1] !== "u") return null;
  if (source[backslashIdx + 2] === "{") {
    const closeIdx = source.indexOf("}", backslashIdx + 3);
    if (closeIdx === -1) return null;
    const hex = source.slice(backslashIdx + 3, closeIdx);
    if (!/^[0-9A-Fa-f]+$/.test(hex)) return null;
    const codePoint = Number.parseInt(hex, 16);
    if (!Number.isFinite(codePoint) || codePoint > 0x10ffff) return null;
    return { char: String.fromCodePoint(codePoint), nextIdx: closeIdx + 1 };
  }
  const hex = source.slice(backslashIdx + 2, backslashIdx + 6);
  if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
  return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIdx: backslashIdx + 6 };
}

function decodeJsStringContent(source: string, start: number, end: number): string {
  let out = "";
  let i = start;
  while (i < end) {
    const ch = source[i];
    if (ch !== "\\" || i + 1 >= end) {
      out += ch;
      i += 1;
      continue;
    }
    const next = source[i + 1];
    if (next === "u") {
      const decoded = readUnicodeEscape(source, i);
      if (decoded && decoded.nextIdx <= end) {
        out += decoded.char;
        i = decoded.nextIdx;
        continue;
      }
    } else if (next === "x" && i + 4 <= end) {
      const hex = source.slice(i + 2, i + 4);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
        continue;
      }
    } else if (next === "\n" || next === "\u2028" || next === "\u2029") {
      i += 2;
      continue;
    } else if (next === "\r") {
      i += source[i + 2] === "\n" ? 3 : 2;
      continue;
    } else if (next === "n") {
      out += "\n";
      i += 2;
      continue;
    } else if (next === "r") {
      out += "\r";
      i += 2;
      continue;
    } else if (next === "t") {
      out += "\t";
      i += 2;
      continue;
    }
    out += next;
    i += 2;
  }
  return out;
}

function isExpressionPrecedingToken(tokens: ReadonlyArray<JsToken>, index: number): boolean {
  if (index < 0) return false;
  const tok = tokens[index];
  if (tok.kind === "punct") {
    if (STATEMENT_START_PUNCTS.has(tok.value)) return false;
    if (tok.value === ")") return false;
    if (tok.value === ":") {
      const beforeColon = index > 0 ? tokens[index - 1] : null;
      if (beforeColon?.kind === "word" && beforeColon.value === "default") return false;
    }
    return true;
  }
  if (tok.kind === "word") {
    const before = index > 0 ? tokens[index - 1] : null;
    if (before?.value === ".") return false;
    return EXPRESSION_BRACE_PREFIX_KEYWORDS.has(tok.value);
  }
  return false;
}

function classifyOpenParen(
  tokens: ReadonlyArray<JsToken>,
): { kind: "control" } | { kind: "fn"; isExpr: boolean } | { kind: "other" } {
  const prevIdx = tokens.length - 1;
  const prev = prevIdx >= 0 ? tokens[prevIdx] : null;
  const prevPrev = prevIdx >= 1 ? tokens[prevIdx - 1] : null;
  const prevPrevPrev = prevIdx >= 2 ? tokens[prevIdx - 2] : null;

  if (
    (prev?.kind === "word" &&
      CONTROL_PAREN_KEYWORDS.has(prev.value) &&
      prevPrev?.value !== ".") ||
    (prev?.kind === "word" &&
      prev.value === "await" &&
      prevPrev?.kind === "word" &&
      prevPrev.value === "for" &&
      prevPrevPrev?.value !== ".")
  ) {
    return { kind: "control" };
  }

  // Detect `function [ * ] [ name ] (` and whether it started in expression position.
  let fnIdx = prevIdx;
  if (fnIdx >= 0 && tokens[fnIdx].kind === "word" && tokens[fnIdx].value !== "function") {
    fnIdx -= 1;
  }
  if (fnIdx >= 0 && tokens[fnIdx].kind === "punct" && tokens[fnIdx].value === "*") {
    fnIdx -= 1;
  }
  if (
    fnIdx >= 0 &&
    tokens[fnIdx].kind === "word" &&
    tokens[fnIdx].value === "function" &&
    (fnIdx === 0 || tokens[fnIdx - 1].value !== ".")
  ) {
    let beforeFnIdx = fnIdx - 1;
    if (
      beforeFnIdx >= 0 &&
      tokens[beforeFnIdx].kind === "word" &&
      tokens[beforeFnIdx].value === "async" &&
      (beforeFnIdx === 0 || tokens[beforeFnIdx - 1].value !== ".")
    ) {
      beforeFnIdx -= 1;
    }
    return { kind: "fn", isExpr: isExpressionPrecedingToken(tokens, beforeFnIdx) };
  }

  return { kind: "other" };
}

function classifyOpenBraceIsExpression(tokens: ReadonlyArray<JsToken>): boolean {
  const prevIdx = tokens.length - 1;
  if (prevIdx < 0) return false;
  const prev = tokens[prevIdx];
  if (prev.kind === "punct") {
    if (STATEMENT_START_PUNCTS.has(prev.value)) return false;
    if (prev.value === ")") return prev.closedFnExpr === true;
    if (prev.value === ":") {
      const beforeColon = prevIdx > 0 ? tokens[prevIdx - 1] : null;
      if (beforeColon?.kind === "word" && beforeColon.value === "default") return false;
    }
    return true;
  }
  if (prev.kind === "word") {
    // Check for `class [Name] [extends Base] {` in expression position.
    let scan = prevIdx;
    const minScan = Math.max(0, prevIdx - 6);
    while (scan >= minScan) {
      const t = tokens[scan];
      if (t.kind === "punct" && (t.value === ";" || t.value === "{" || t.value === "}")) {
        break;
      }
      if (
        t.kind === "word" &&
        t.value === "class" &&
        (scan === 0 || tokens[scan - 1].value !== ".")
      ) {
        return isExpressionPrecedingToken(tokens, scan - 1);
      }
      scan -= 1;
    }
    if (prevIdx > 0 && tokens[prevIdx - 1].value === ".") return false;
    return EXPRESSION_BRACE_PREFIX_KEYWORDS.has(prev.value);
  }
  return false;
}

function scanAutomationJsTokens(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  const len = source.length;
  const templateBraceDepths: number[] = [];
  const parenStack: Array<
    { kind: "control" } | { kind: "fn"; isExpr: boolean } | { kind: "other" }
  > = [];
  const braceIsExprStack: boolean[] = [];
  let depth = 0;
  let i = 0;

  const scanTemplateChunk = (): void => {
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        tokens.push({ kind: "other", value: "template", start: i - 1, end: i, depth });
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        i += 2;
        depth += 1;
        templateBraceDepths.push(depth);
        return;
      }
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (
        i < len &&
        source[i] !== "\n" &&
        source[i] !== "\r" &&
        source[i] !== "\u2028" &&
        source[i] !== "\u2029"
      ) {
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      if (i < len) i += 2;
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          if (source[i + 1] === "\r" && source[i + 2] === "\n") {
            i += 3;
          } else {
            i += 2;
          }
          continue;
        }
        if (source[i] === "\n" || source[i] === "\r") {
          // Single/double-quoted JS strings cannot span unescaped line terminators.
          break;
        }
        if (source[i] === quote) {
          const value = decodeJsStringContent(source, start + 1, i);
          i += 1;
          tokens.push({ kind: "string", value, start, end: i, depth });
          break;
        }
        i += 1;
      }
      continue;
    }

    // Template literal
    if (ch === "`") {
      i += 1;
      scanTemplateChunk();
      continue;
    }

    // Regex literal vs division operator
    if (ch === "/") {
      const prev = tokens.at(-1) ?? null;
      const prevPrev = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
      const canStartRegex =
        prev === null ||
        (prev.kind === "punct" &&
          (prev.value === ")" || prev.value === "}"
            ? prev.canFollowWithRegex === true
            : prev.value !== "]" && prev.value !== "++" && prev.value !== "--")) ||
        (prev.kind === "word" &&
          prevPrev?.value !== "." &&
          REGEX_PREFIX_KEYWORDS.has(prev.value));
      if (canStartRegex) {
        const start = i;
        i += 1;
        let inCharClass = false;
        while (i < len) {
          const rc = source[i];
          if (rc === "\\") {
            i += 2;
            continue;
          }
          if (rc === "[") {
            inCharClass = true;
            i += 1;
            continue;
          }
          if (rc === "]" && inCharClass) {
            inCharClass = false;
            i += 1;
            continue;
          }
          if (rc === "/" && !inCharClass) {
            i += 1;
            while (i < len && /[A-Za-z]/.test(source[i])) i += 1;
            break;
          }
          if (rc === "\n" || rc === "\r") break;
          i += 1;
        }
        tokens.push({ kind: "other", value: "regex", start, end: i, depth });
        continue;
      }
    }

    // Numeric literal (must not be tokenized as punct, or `1 / 2` would look like regex start)
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      const start = i;
      if (ch === "0" && (source[i + 1] === "x" || source[i + 1] === "X")) {
        i += 2;
        while (i < len && /[0-9A-Fa-f_]/.test(source[i])) i += 1;
      } else {
        if (ch === ".") i += 1;
        while (i < len) {
          const nc = source[i];
          if (/[0-9A-Za-z_]/.test(nc)) {
            if (
              (nc === "e" || nc === "E") &&
              (source[i + 1] === "+" || source[i + 1] === "-")
            ) {
              i += 2;
              continue;
            }
            i += 1;
            continue;
          }
          if (nc === "." && /[0-9]/.test(source[i + 1] ?? "")) {
            i += 1;
            continue;
          }
          break;
        }
      }
      if (i < len && source[i] === "n") i += 1;
      tokens.push({ kind: "other", value: "number", start, end: i, depth });
      continue;
    }

    // Identifier / keyword (including \uXXXX / \u{X+} unicode escapes)
    if (/[A-Za-z_$]/.test(ch) || (ch === "\\" && source[i + 1] === "u")) {
      const start = i;
      let value = "";
      while (i < len) {
        const c = source[i];
        if (/[A-Za-z0-9_$]/.test(c)) {
          value += c;
          i += 1;
          continue;
        }
        if (c === "\\" && source[i + 1] === "u") {
          const decoded = readUnicodeEscape(source, i);
          if (decoded) {
            value += decoded.char;
            i = decoded.nextIdx;
            continue;
          }
        }
        break;
      }
      if (value.length > 0) {
        tokens.push({ kind: "word", value, start, end: i, depth });
        continue;
      }
    }

    if (ch === "(") {
      parenStack.push(classifyOpenParen(tokens));
      tokens.push({ kind: "punct", value: "(", start: i, end: i + 1, depth });
      i += 1;
      continue;
    }

    if (ch === ")") {
      const popped = parenStack.pop();
      tokens.push({
        kind: "punct",
        value: ")",
        start: i,
        end: i + 1,
        depth,
        canFollowWithRegex: popped?.kind === "control",
        closedFnExpr: popped?.kind === "fn" ? popped.isExpr : undefined,
      });
      i += 1;
      continue;
    }

    if (ch === "{") {
      braceIsExprStack.push(classifyOpenBraceIsExpression(tokens));
      tokens.push({ kind: "punct", value: "{", start: i, end: i + 1, depth });
      depth += 1;
      i += 1;
      continue;
    }

    if (ch === "}") {
      if (templateBraceDepths.at(-1) === depth) {
        templateBraceDepths.pop();
        depth = Math.max(0, depth - 1);
        i += 1;
        scanTemplateChunk();
        continue;
      }
      const isExpr = braceIsExprStack.pop() ?? false;
      depth = Math.max(0, depth - 1);
      tokens.push({
        kind: "punct",
        value: "}",
        start: i,
        end: i + 1,
        depth,
        canFollowWithRegex: !isExpr,
      });
      i += 1;
      continue;
    }

    if (
      (ch === "+" && source[i + 1] === "+") ||
      (ch === "-" && source[i + 1] === "-") ||
      (ch === "=" && source[i + 1] === ">")
    ) {
      tokens.push({ kind: "punct", value: source.slice(i, i + 2), start: i, end: i + 2, depth });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", value: ch, start: i, end: i + 1, depth });
    i += 1;
  }

  return tokens;
}

function hasUnvalidatedCloudflareWorkersReference(
  source: string,
  allowedSpecifierSpans: ReadonlyArray<JsSpan>,
): boolean {
  const isAllowed = (start: number, end: number): boolean =>
    allowedSpecifierSpans.some((span) => span.start === start && span.end === end);

  const len = source.length;
  for (let i = 0; i < len; i += 1) {
    const quote = source[i];
    if (quote !== "'" && quote !== '"' && quote !== "`") continue;
    const start = i;
    let j = i + 1;
    while (j < len) {
      const ch = source[j];
      if (ch === "\\") {
        j += source[j + 1] === "\r" && source[j + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (quote !== "`" && (ch === "\n" || ch === "\r")) {
        break;
      }
      if (ch === quote) {
        const end = j + 1;
        const decoded = decodeJsStringContent(source, start + 1, j);
        if (decoded === "cloudflare:workers" && !isAllowed(start, end)) {
          return true;
        }
        break;
      }
      j += 1;
    }
  }
  return false;
}

export function findAutomationWorkflowExportSpan(
  source: string,
): { start: number; end: number } | null {
  const tokens = scanAutomationJsTokens(source);
  for (let i = 0; i + 4 < tokens.length; i += 1) {
    const t0 = tokens[i];
    if (t0.depth !== 0 || tokens[i - 1]?.value === ".") continue;
    if (
      t0.kind === "word" &&
      t0.value === "export" &&
      tokens[i + 1].kind === "word" &&
      tokens[i + 1].value === "class" &&
      tokens[i + 2].kind === "word" &&
      tokens[i + 2].value === "AutomationWorkflow" &&
      tokens[i + 3].kind === "word" &&
      tokens[i + 3].value === "extends" &&
      tokens[i + 4].kind === "word" &&
      tokens[i + 4].value === "WorkflowEntrypoint"
    ) {
      return { start: t0.start, end: tokens[i + 4].end };
    }
  }
  return null;
}

export function findForbiddenAutomationImports(source: string): string[] {
  const tokens = scanAutomationJsTokens(source);
  const errors: string[] = [];
  const seen = new Set<string>();
  const allowedCloudflareWorkersSpecifierSpans: JsSpan[] = [];
  const addError = (message: string): void => {
    if (!seen.has(message)) {
      seen.add(message);
      errors.push(message);
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;

    // Disallow dynamic import(...) everywhere so `await import("cloudflare:workers")`
    // cannot bypass static import inspection to reach raw `env`.
    if (tok.kind === "word" && tok.value === "import" && prev?.value !== "." && tokens[i + 1]?.value === "(") {
      addError("dynamic import() is not allowed in deterministic automations");
      continue;
    }

    if (tok.value === "import" && tokens[i + 1]?.value === ".") continue;

    if (tok.depth !== 0 || tok.kind !== "word" || prev?.value === ".") continue;
    if (tok.value !== "import" && tok.value !== "export") continue;

    // Side-effect import (`import "mod"`) cannot bind `env`.
    if (tok.value === "import" && tokens[i + 1]?.kind === "string") continue;

    // Scan import/re-export clause up to `from <string>` at top level.
    let j = i + 1;
    let hasNamespaceOrDefault = false;
    let inBraces = false;
    let sawClosingBrace = false;
    const namedImports: string[] = [];
    let expectingImportName = false;
    let afterAs = false;
    let fromSpecifier: string | null = null;
    let fromSpecifierToken: JsToken | null = null;

    while (j < tokens.length) {
      const cur = tokens[j];
      if (!inBraces) {
        if (cur.value === ";") break;
        if (cur.kind === "word" && cur.value === "from" && tokens[j + 1]?.kind === "string") {
          fromSpecifier = tokens[j + 1].value;
          fromSpecifierToken = tokens[j + 1];
          break;
        }
        if (sawClosingBrace) {
          // Local `export { x }` without `from`; stop before bleeding into next statement.
          break;
        }
        if (
          tok.value === "export" &&
          j === i + 1 &&
          cur.kind === "word" &&
          (cur.value === "class" ||
            cur.value === "function" ||
            cur.value === "const" ||
            cur.value === "let" ||
            cur.value === "var" ||
            cur.value === "async" ||
            cur.value === "default")
        ) {
          // Regular `export class/function/const/async/default ...` declaration, not a re-export.
          break;
        }
        if (cur.value === "{") {
          inBraces = true;
          expectingImportName = true;
          afterAs = false;
          j += 1;
          continue;
        }
        if (cur.value === "*") {
          hasNamespaceOrDefault = true;
          j += 1;
          continue;
        }
        if (
          tok.value === "import" &&
          cur.kind === "word" &&
          !(j === i + 1 && cur.value === "type" && tokens[j + 1]?.value === "{")
        ) {
          hasNamespaceOrDefault = true;
        }
        j += 1;
        continue;
      }

      if (cur.value === "}") {
        inBraces = false;
        sawClosingBrace = true;
        expectingImportName = false;
        afterAs = false;
        j += 1;
        continue;
      }
      if (cur.value === ",") {
        expectingImportName = true;
        afterAs = false;
        j += 1;
        continue;
      }
      if (cur.kind === "word" && cur.value === "as" && !expectingImportName) {
        afterAs = true;
        j += 1;
        continue;
      }
      if (expectingImportName && (cur.kind === "word" || cur.kind === "string")) {
        if (
          cur.kind === "word" &&
          cur.value === "type" &&
          tokens[j + 1] &&
          (tokens[j + 1].kind === "word" || tokens[j + 1].kind === "string") &&
          tokens[j + 1].value !== "as"
        ) {
          j += 1;
          continue;
        }
        namedImports.push(cur.value);
        expectingImportName = false;
        j += 1;
        continue;
      }
      if (afterAs) {
        afterAs = false;
      }
      j += 1;
    }

    if (fromSpecifier === "cloudflare:workers") {
      const importsEnv = namedImports.includes("env");
      if (hasNamespaceOrDefault) {
        addError(
          'only named imports (excluding "env") are allowed from "cloudflare:workers"',
        );
      }
      if (importsEnv) {
        addError(
          'importing "env" from "cloudflare:workers" is not allowed; use this.env instead',
        );
      }
      if (
        tok.value === "import" &&
        !hasNamespaceOrDefault &&
        !importsEnv &&
        namedImports.length > 0 &&
        fromSpecifierToken
      ) {
        allowedCloudflareWorkersSpecifierSpans.push({
          start: fromSpecifierToken.start,
          end: fromSpecifierToken.end,
        });
      }
    }
  }

  // Fail-closed secondary check: reject any reference to "cloudflare:workers"
  // outside a validated static named import.
  if (
    hasUnvalidatedCloudflareWorkersReference(
      source,
      allowedCloudflareWorkersSpecifierSpans,
    )
  ) {
    addError(
      'only validated named imports (excluding "env") may reference "cloudflare:workers"',
    );
  }

  return errors;
}

const AUTOMATION_CONNECTIONS_FACADE_SOURCE = String.raw`
const __camelAiProxy = Proxy;
const __camelAiWeakSetHas = WeakSet.prototype.has;
const __camelAiWeakSetAdd = WeakSet.prototype.add;
const __camelAiSet = Set;
const __camelAiSetHas = Set.prototype.has;
const __camelAiSetAdd = Set.prototype.add;
const __camelAiReflectApply = Reflect.apply;
const __camelAiReflectGet = Reflect.get;
const __camelAiReflectOwnKeys = Reflect.ownKeys;
const __camelAiDefineProperty = Object.defineProperty;
const __camelAiGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const __camelAiGetPrototypeOf = Object.getPrototypeOf;
const __camelAiObjectCreate = Object.create;
const __camelAiObjectProto = Object.prototype;
const __camelAiHasOwnProperty = Object.prototype.hasOwnProperty;
const __camelAiFnBind = Function.prototype.bind;
const __camelAiArrayIncludes = Array.prototype.includes;
const __camelAiHeaders = Headers;
const __camelAiRequest = Request;
const __camelAiResponse = Response;
const __camelAiObjectFromEntries = Object.fromEntries;

const __camelAiCreateToolsFacade = (binding) => {
  return new __camelAiProxy({}, {
    __proto__: null,
    get(_target, toolName) {
      if (toolName === "then") return undefined;
      if (typeof toolName !== "string") return binding[toolName];
      if (toolName === "callTool") return (name, args = {}) => binding.callTool(name, args);
      if (toolName === "listTools") return () => binding.listTools();
      return (args = {}) => binding.callTool(toolName, args);
    },
  });
};

const __camelAiCreateConnectionsFacade = (binding, tools) => {
  const legacyInvokeMethod = ["_", "_", "invoke"].join("");
  const reservedConnectionMethods = [
    "list",
    "get",
    "tools",
    "methods",
    "find",
    "test",
    "verify",
    "invoke",
    legacyInvokeMethod,
  ];
  const callConnectionTool = (name, args = {}) => {
    if (tools && typeof tools.callTool === "function") {
      return tools.callTool(name, args);
    }
    return undefined;
  };
  const invokeConnectionMethod = (request) => {
    const toolResult = callConnectionTool("connections_invoke", request);
    if (toolResult !== undefined) {
      return toolResult;
    }
    if (typeof binding.invoke === "function") {
      return binding.invoke(request);
    }
    if (typeof binding[legacyInvokeMethod] === "function") {
      return binding[legacyInvokeMethod](request);
    }
    throw new Error("CONNECTIONS method invocation is not configured");
  };

  const responseFromFetchPayload = (payload) => {
    if (!payload || typeof payload !== "object" || typeof payload.status !== "number") {
      return payload;
    }
    const headers = new __camelAiHeaders(payload.headers || {});
    if (payload.truncated) headers.set("x-camelai-truncated", "true");
    return new __camelAiResponse(payload.bodyText || "", {
      status: payload.status,
      statusText: payload.statusText || "",
      headers,
    });
  };

  const serializeFetchInput = async (input) => {
    if (input instanceof __camelAiRequest) {
      return {
        input: input.url,
        init: {
          method: input.method,
          headers: __camelAiObjectFromEntries(input.headers.entries()),
          body: input.method === "GET" || input.method === "HEAD" ? undefined : await input.text(),
        },
      };
    }
    return { input: String(input ?? ""), init: {} };
  };

  const serializeFetchInit = (init) => {
    if (!init || typeof init !== "object") return {};
    const output = { ...init };
    if (init.headers) {
      output.headers = __camelAiObjectFromEntries(new __camelAiHeaders(init.headers).entries());
    }
    return output;
  };

  return new __camelAiProxy({}, {
    __proto__: null,
    get(_target, connectionName) {
      if (connectionName === "then") return undefined;
      if (connectionName === "$methods") return () => callConnectionTool("connections_methods") ?? binding.methods();
      if (connectionName === "$find") return (query) => callConnectionTool("connections_find", { query }) ?? binding.find(query);
      if (connectionName === "$test") return (query) => callConnectionTool("connections_test", { query }) ?? binding.test(query);
      if (connectionName === "$verify") return (query) => callConnectionTool("connections_verify", { query }) ?? binding.verify(query);
      if (connectionName === "$list") return () => callConnectionTool("connections_list") ?? binding.list();
      if (connectionName === "$get") return (connection) => callConnectionTool("connections_get", { connection }) ?? binding.get(connection);
      if (connectionName === "$tools") return (connection) => callConnectionTool("connections_tools", { connection }) ?? binding.tools(connection);
      if (typeof connectionName !== "string") return binding[connectionName];
      if (__camelAiReflectApply(__camelAiArrayIncludes, reservedConnectionMethods, [connectionName])) {
        const value = binding[connectionName];
        if (connectionName === "list") return () => callConnectionTool("connections_list") ?? __camelAiReflectApply(value, binding, []);
        if (connectionName === "get") return (connection) => callConnectionTool("connections_get", { connection }) ?? __camelAiReflectApply(value, binding, [connection]);
        if (connectionName === "tools") return (connection) => callConnectionTool("connections_tools", { connection }) ?? __camelAiReflectApply(value, binding, [connection]);
        if (connectionName === "methods") return () => callConnectionTool("connections_methods") ?? __camelAiReflectApply(value, binding, []);
        if (connectionName === "find") return (query) => callConnectionTool("connections_find", { query }) ?? __camelAiReflectApply(value, binding, [query]);
        if (connectionName === "test") return (query) => callConnectionTool("connections_test", { query }) ?? __camelAiReflectApply(value, binding, [query]);
        if (connectionName === "verify") return (query) => callConnectionTool("connections_verify", { query }) ?? __camelAiReflectApply(value, binding, [query]);
        return typeof value === "function" ? (...args) => __camelAiReflectApply(value, binding, args) : value;
      }

      return new __camelAiProxy({}, {
        __proto__: null,
        get(_connectionTarget, methodName) {
          if (methodName === "then") return undefined;
          if (typeof methodName !== "string") return undefined;
          return async (...args) => {
            let input = args[0] ?? {};
            if (methodName === "fetch") {
              const serialized = await serializeFetchInput(args[0]);
              input = {
                ...serialized,
                init: {
                  ...serialized.init,
                  ...serializeFetchInit(args[1]),
                },
              };
            }
            const result = await invokeConnectionMethod({
              connection: connectionName,
              method: methodName,
              input,
            });
            return methodName === "fetch" ? responseFromFetchPayload(result) : result;
          };
        },
      });
    },
  });
};

// One isolate serves every concurrent instance of an automation version
// (the loader caches by version), so the global fetch patch is installed
// ONCE per isolate and never restored: a restore when instance A finished
// would hand instance B, still running, the native fetch — and its requests
// outside a step.do callback would leave the SECURE_FETCH gate. The gate and
// installed flag live in a private closure (never on globalThis / Symbol.for)
// so untrusted user module code cannot spoof or bypass them.
const __camelAiPatchGlobalFetch = (() => {
  let __camelAiSecureFetchGate = null;
  let __camelAiSecureFetchInstalled = false;
  return (secureFetch) => {
    if (!secureFetch || typeof secureFetch.fetch !== "function") {
      return () => {};
    }
    __camelAiSecureFetchGate = secureFetch;
    if (__camelAiSecureFetchInstalled) {
      return () => {};
    }
    __camelAiSecureFetchInstalled = true;
    globalThis.fetch = async (input, init) => {
      const gate = __camelAiSecureFetchGate;
      const request = input instanceof __camelAiRequest && init === undefined ? input : new __camelAiRequest(input, init);
      const headers = new __camelAiHeaders(request.headers);
      headers.set(${JSON.stringify(SECURE_FETCH_REDIRECT_HEADER)}, request.redirect);
      return gate.fetch(request, { headers, redirect: "manual" });
    };
    // Never restore (see above); callers keep the restore() shape.
    return () => {};
  };
})();

const __camelAiInstallWorkflowSecureFetch = (instance) => {
  return __camelAiPatchGlobalFetch(instance.env?.SECURE_FETCH);
};

const __camelAiWrapWorkflowStepForSecureFetch = (step, secureFetch) => {
  if (!step || typeof step.do !== "function" || !secureFetch || typeof secureFetch.fetch !== "function") {
    return step;
  }
  const wrapCallback = (callback) => {
    if (typeof callback !== "function") return callback;
    return async (...args) => {
      const restoreFetch = __camelAiPatchGlobalFetch(secureFetch);
      try {
        return await callback(...args);
      } finally {
        restoreFetch();
      }
    };
  };
  return new __camelAiProxy(step, {
    __proto__: null,
    get(target, prop, receiver) {
      if (prop === "do") {
        return (name, configOrCallback, maybeCallback) => {
          if (typeof configOrCallback === "function") {
            return target.do(name, wrapCallback(configOrCallback));
          }
          if (typeof maybeCallback === "function") {
            return target.do(name, configOrCallback, wrapCallback(maybeCallback));
          }
          return target.do(name, configOrCallback, maybeCallback);
        };
      }
      const value = __camelAiReflectGet(target, prop, receiver);
      return typeof value === "function" ? __camelAiReflectApply(__camelAiFnBind, value, [target]) : value;
    },
  });
};

const __camelAiWrappedWorkflowEnvs = new WeakSet();

const __camelAiWrapWorkflowEnv = (originalEnv) => {
  __camelAiPatchGlobalFetch(originalEnv?.SECURE_FETCH);
  if (
    !originalEnv ||
    typeof originalEnv !== "object" ||
    __camelAiReflectApply(__camelAiWeakSetHas, __camelAiWrappedWorkflowEnvs, [originalEnv]) ||
    (!originalEnv.CONNECTIONS && !originalEnv.TOOLS)
  ) {
    return originalEnv;
  }
  const tools = originalEnv.TOOLS ? __camelAiCreateToolsFacade(originalEnv.TOOLS) : undefined;
  const connections = __camelAiCreateConnectionsFacade(originalEnv.CONNECTIONS || {}, tools);
  const wrappedEnv = __camelAiObjectCreate(null);
  const copiedKeys = new __camelAiSet();
  let current = originalEnv;
  while (current && current !== __camelAiObjectProto) {
    const keys = __camelAiReflectOwnKeys(current);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (
        key === "TOOLS" ||
        key === "CONNECTIONS" ||
        (current !== originalEnv && key === "constructor") ||
        __camelAiReflectApply(__camelAiSetHas, copiedKeys, [key])
      ) {
        continue;
      }
      __camelAiReflectApply(__camelAiSetAdd, copiedKeys, [key]);
      const desc = __camelAiGetOwnPropertyDescriptor(current, key);
      if (!desc) continue;
      const hasGet = __camelAiReflectApply(__camelAiHasOwnProperty, desc, ["get"]);
      const hasSet = __camelAiReflectApply(__camelAiHasOwnProperty, desc, ["set"]);
      if (hasGet || hasSet) {
        const getter = hasGet ? desc.get : undefined;
        const setter = hasSet ? desc.set : undefined;
        __camelAiDefineProperty(wrappedEnv, key, {
          __proto__: null,
          enumerable: !!desc.enumerable,
          configurable: !!desc.configurable,
          get: typeof getter === "function" ? () => __camelAiReflectApply(getter, originalEnv, []) : undefined,
          set: typeof setter === "function" ? (value) => __camelAiReflectApply(setter, originalEnv, [value]) : undefined,
        });
      } else {
        __camelAiDefineProperty(wrappedEnv, key, {
          __proto__: null,
          enumerable: !!desc.enumerable,
          configurable: !!desc.configurable,
          writable: !!desc.writable,
          value: desc.value,
        });
      }
    }
    current = __camelAiGetPrototypeOf(current);
  }
  __camelAiDefineProperty(wrappedEnv, "CONNECTIONS", {
    __proto__: null,
    enumerable: true,
    configurable: false,
    writable: false,
    value: connections,
  });
  if (tools) {
    __camelAiDefineProperty(wrappedEnv, "TOOLS", {
      __proto__: null,
      enumerable: true,
      configurable: false,
      writable: false,
      value: tools,
    });
  }
  __camelAiReflectApply(__camelAiWeakSetAdd, __camelAiWrappedWorkflowEnvs, [wrappedEnv]);
  return wrappedEnv;
};

const __camelAiInstallWorkflowConnectionsFacade = (instance) => {
  const restoreFetch = __camelAiInstallWorkflowSecureFetch(instance);
  const originalEnv = instance.env;
  if (
    !originalEnv ||
    typeof originalEnv !== "object" ||
    __camelAiReflectApply(__camelAiWeakSetHas, __camelAiWrappedWorkflowEnvs, [originalEnv]) ||
    (!originalEnv.CONNECTIONS && !originalEnv.TOOLS)
  ) {
    return restoreFetch;
  }
  const wrappedEnv = __camelAiWrapWorkflowEnv(originalEnv);
  __camelAiDefineProperty(instance, "env", {
    __proto__: null,
    configurable: true,
    enumerable: true,
    value: wrappedEnv,
  });
  return restoreFetch;
};
`;

export function prepareDeterministicAutomationRuntimeSource(source: string): string {
  const forbiddenImportErrors = findForbiddenAutomationImports(source);
  if (forbiddenImportErrors.length > 0) {
    throw new Error(`Invalid deterministic automation source: ${forbiddenImportErrors.join("; ")}`);
  }
  const exportSpan = findAutomationWorkflowExportSpan(source);
  if (!exportSpan) return source;
  const rewrittenSource =
    source.slice(0, exportSpan.start) +
    "class __CamelAiUserAutomationWorkflow extends WorkflowEntrypoint" +
    source.slice(exportSpan.end);
  return [
    AUTOMATION_CONNECTIONS_FACADE_SOURCE,
    rewrittenSource,
    String.raw`
export class AutomationWorkflow extends __CamelAiUserAutomationWorkflow {
  constructor(ctx, env) {
    super(ctx, __camelAiWrapWorkflowEnv(env));
  }

  async run(event, step) {
    const restoreFetch = __camelAiInstallWorkflowConnectionsFacade(this);
    const secureStep = __camelAiWrapWorkflowStepForSecureFetch(step, this.env?.SECURE_FETCH);
    try {
      return await super.run(event, secureStep);
    } finally {
      restoreFetch();
    }
  }
}
`,
  ].join("\n");
}

export function createDeterministicAutomationRuntimeBindings(input: {
  ctx: WorkflowExecutionContextLike;
  orgId: string;
  workspaceId: string;
  userId?: string;
  invocationId?: string;
  /** "CodeModeToolsBinding.props" capability, minted by the caller. */
  toolsCapability?: string;
}): Record<string, unknown> {
  const scopedProps = {
    orgId: input.orgId,
    workspaceId: input.workspaceId,
    userId: input.userId,
    externalSessionId: input.invocationId,
    parentToolUseId: input.invocationId
      ? `automation:${input.invocationId}`
      : undefined,
  };
  const exports = input.ctx.exports;
  if (!exports) {
    return {
      AUTOMATION_CONTEXT: scopedProps,
    };
  }
  const {
    CodeModeToolsBinding,
    AIVirtualBinding,
    CamelAiService,
    SecureFetchBinding,
    AppScreenshotBinding,
    AppBrowserBinding,
  } = exports;
  if (
    !CodeModeToolsBinding ||
    !AIVirtualBinding ||
    !CamelAiService ||
    !SecureFetchBinding ||
    !AppScreenshotBinding ||
    !AppBrowserBinding
  ) {
    throw new Error("Automation runtime bindings are not exported");
  }
  return {
    TOOLS: CodeModeToolsBinding({ props: { ...scopedProps, capability: input.toolsCapability } }),
    AI: AIVirtualBinding({ props: scopedProps }),
    CAMELAI: CamelAiService({ props: scopedProps }),
    SECURE_FETCH: SecureFetchBinding({
      props: {
        orgId: input.orgId,
        workspaceId: input.workspaceId,
      },
    }),
    SCREENSHOT: AppScreenshotBinding({
      props: {
        orgId: input.orgId,
        workspaceId: input.workspaceId,
      },
    }),
    BROWSER: AppBrowserBinding({
      props: {
        orgId: input.orgId,
        workspaceId: input.workspaceId,
      },
    }),
  };
}

async function loadDeterministicAutomationRunner(
  input: LoadWorkflowRunnerContext<DeterministicAutomationWorkflowEnv> & {
    runtimeInvocationId?: string;
    onStatusTarget?: (
      target: Omit<AutomationRunStatusTarget, "instanceId">,
    ) => void;
  },
): Promise<WorkflowRunner<unknown, unknown>> {
  const typedMetadata = input.metadata as DeterministicAutomationMetadata;
  const workspaceId = requireMetadataString(typedMetadata, "workspaceId");
  const automationId = requireMetadataString(typedMetadata, "automationId");
  const cronStub = getWorkspaceCronStub(input.env, workspaceId);
  input.onStatusTarget?.({ cronStub, workspaceId, automationId });
  const sourceVersion = requireSourceVersion(typedMetadata);

  const snapshot = await cronStub.getDeterministicAutomationSource(
    workspaceId,
    automationId,
    sourceVersion,
  );
  if (!snapshot) {
    throw new Error(
      `Deterministic automation source not found: ${automationId}@${sourceVersion}`,
    );
  }

  const workspace = await cronStub.getWorkspaceInfoForAutomation(workspaceId);
  const worker = loadAutomationWorker({
    env: input.env,
    source: prepareDeterministicAutomationRuntimeSource(snapshot.source),
    cacheKey: `automation-${workspaceId}-${automationId}-${sourceVersion}`,
    workflowEnv: createDeterministicAutomationRuntimeBindings({
      ctx: input.ctx,
      orgId: workspace.org_id,
      workspaceId,
      userId: snapshot.created_by,
      invocationId: input.runtimeInvocationId,
      toolsCapability: await mintDoRpcCapability(input.env, "CodeModeToolsBinding.props"),
    }),
  });

  return worker.getEntrypoint(
    AUTOMATION_WORKFLOW_ENTRYPOINT,
  ) as unknown as WorkflowRunner<unknown, unknown>;
}

export class DeterministicAutomationWorkflow extends WorkflowEntrypoint<
  DeterministicAutomationWorkflowEnv,
  unknown
> {
  override async run(
    event: WorkflowEvent<unknown>,
    step: WorkflowStep,
  ): Promise<unknown> {
    let statusTarget: AutomationRunStatusTarget | null = null;

    try {
      const result = await dispatchWorkflow<
        DeterministicAutomationWorkflowEnv,
        unknown,
        unknown
      >({ env: this.env, ctx: this.ctx }, event, step, async (context) =>
        loadDeterministicAutomationRunner({
          ...context,
          runtimeInvocationId: event.instanceId,
          onStatusTarget: (target) => {
            statusTarget = {
              ...target,
              instanceId: event.instanceId,
            };
          },
        }),
      );
      await recordWorkflowRunStatus(step, statusTarget, "success");
      return result;
    } catch (error) {
      await recordWorkflowRunStatus(step, statusTarget, "error", error);
      throw error;
    }
  }
}
