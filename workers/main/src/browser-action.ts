import { Type } from "typebox";
import { Check } from "typebox/value";
import type { AppBrowserSession } from "./app-browser-binding";

const nonBlank = Type.String({ pattern: "\\S" });
const milliseconds = Type.Number({ minimum: 0 });
const fields = {
  selector: nonBlank,
  text: Type.String(),
  value: Type.String(),
  values: Type.Union([Type.String(), Type.Array(Type.String())]),
  key: nonBlank,
  path: Type.String(),
  url: Type.String(),
  expression: nonBlank,
  script: nonBlank,
  attribute: nonBlank,
  ms: milliseconds,
  timeoutMs: milliseconds,
  timeout: milliseconds,
  hidden: Type.Boolean(),
  maxChars: Type.Integer({ minimum: 1 }),
  fullPage: Type.Boolean(),
};

type Field = keyof typeof fields;
type Signature = {
  params: Field[];
  optional?: boolean;
  options?: Field[];
};

// Match AppBrowserSession's positional parameters and trailing options object.
// The keys are also the allowlist for dynamic dispatch.
const methods = {
  goto: { params: ["path"], optional: true },
  click: { params: ["selector"], options: ["timeoutMs"] },
  fill: { params: ["selector", "value"], options: ["timeoutMs"] },
  type: { params: ["selector", "value"], options: ["timeoutMs"] },
  press: { params: ["key"], options: ["selector", "timeoutMs"] },
  select: { params: ["selector", "values"], options: ["timeoutMs"] },
  hover: { params: ["selector"], options: ["timeoutMs"] },
  waitForSelector: { params: ["selector"], options: ["hidden", "timeoutMs"] },
  waitForText: { params: ["text"], options: ["timeoutMs"] },
  waitForFunction: { params: ["expression"], options: ["timeoutMs"] },
  waitForTimeout: { params: ["ms"] },
  evaluate: { params: ["expression"] },
  textContent: { params: ["selector"], optional: true, options: ["timeoutMs"] },
  hasText: { params: ["text"], options: ["selector"] },
  getAttribute: { params: ["selector", "attribute"], options: ["timeoutMs"] },
  count: { params: ["selector"] },
  exists: { params: ["selector"] },
  content: { params: [], options: ["selector", "maxChars"] },
  url: { params: [] },
  title: { params: [] },
  screenshot: { params: [], options: ["fullPage"] },
  logs: { params: [] },
  close: { params: [] },
} satisfies Partial<Record<keyof AppBrowserSession, Signature>>;

const aliases: Partial<Record<Field, Field[]>> = {
  path: ["url"],
  value: ["text"],
  expression: ["script"],
  ms: ["timeoutMs", "timeout"],
};

type BrowserMethod = keyof typeof methods;
export const BROWSER_SESSION_METHODS = Object.keys(methods) as BrowserMethod[];

function isBrowserMethod(method: string): method is BrowserMethod {
  return Object.hasOwn(methods, method);
}

export const browserActionParameters = Type.Object({
  session_id: Type.Optional(Type.String({ description: "sessionId returned by browser_launch. Required unless using sessionId." })),
  sessionId: Type.Optional(Type.String()),
  script_name: Type.Optional(Type.String({ description: "Defaults to the app recorded at launch." })),
  scriptName: Type.Optional(Type.String()),
  method: Type.Union(BROWSER_SESSION_METHODS.map((method) => Type.Literal(method))),
  args: Type.Optional(Type.Array(Type.Unknown(), { description: "Positional arguments. Takes precedence over named fields." })),
  ...Type.Partial(Type.Object(fields)).properties,
});

export function parseBrowserAction(input: Record<string, unknown>) {
  const { session_id, sessionId = session_id, script_name, scriptName = script_name, method: rawMethod, args, ...named } = input;
  const method = typeof rawMethod === "string" ? rawMethod.trim() : "";
  const shape = "Expected { session_id, script_name?, method, args? } or named method fields instead of args.";
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error(`session_id is required. ${shape}`);
  if (scriptName !== undefined && typeof scriptName !== "string") throw new Error(`Invalid script_name. ${shape}`);
  if (!isBrowserMethod(method)) {
    throw new Error(`${shape} Supported methods: ${BROWSER_SESSION_METHODS.join(", ")}.`);
  }

  const { params, optional, options = [] }: Signature = methods[method];
  function invalid(reason: string): never {
    const names = params.map(key => [key, ...(aliases[key] ?? [])].join("|") + (optional ? "?" : ""));
    const keys = ["session_id", "script_name?", `method: "${method}"`, ...names, ...options.map(key => key + "?")];
    const positional = params.map(key => key + (optional ? "?" : ""));
    if (options.length) positional.push(`{ ${options.map(key => key + "?").join(", ")} }?`);
    throw new Error(`${reason}. Expected { ${keys.join(", ")} } or positional args: [${positional.join(", ")}].`);
  }

  // An empty fill/type value is meaningful, an empty text search isn't.
  function checkParam(key: Field, value: unknown) {
    if (!Check(key === "text" ? nonBlank : fields[key], value)) invalid(`Invalid ${key}`);
  }

  const connection = { sessionId: sessionId.trim(), scriptName };
  if (args !== undefined) {
    if (!Array.isArray(args)) invalid("args must be an array");
    if (!optional && args.length < params.length) invalid("Missing positional arguments");
    params.forEach((key, index) => {
      // Preserve the session's existing string coercion for fill, type and select.
      if (key === "value" || key === "values" || (optional && args[index] === undefined)) return;
      checkParam(key, args[index]);
    });
    return { connection, method, methodArgs: args };
  }

  const methodArgs: unknown[] = params.map(key => {
    const supplied = [key, ...(aliases[key] ?? [])].filter(k => Object.hasOwn(named, k));
    if (supplied.length > 1) invalid(`Provide only one of ${supplied.join(", ")}`);
    if (!supplied.length) {
      if (optional) return undefined;
      invalid(`Missing ${key}`);
    }
    const value = named[supplied[0]];
    checkParam(key, value);
    delete named[supplied[0]];
    return value;
  });
  for (const [key, value] of Object.entries(named)) {
    const option = options.find(k => k === key);
    if (!option || !Check(fields[option], value)) invalid(`Unexpected or invalid field "${key}"`);
  }
  if (method === "press" && named.timeoutMs !== undefined && named.selector === undefined) {
    invalid("press uses timeoutMs only when waiting for a selector");
  }
  if (Object.keys(named).length) methodArgs.push(named);
  else if (optional && methodArgs[0] === undefined) methodArgs.pop();
  return { connection, method, methodArgs };
}
