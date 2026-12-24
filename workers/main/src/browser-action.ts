import { Type } from "typebox";
import { Check } from "typebox/value";
import { TEXT_SELECTOR_HELP } from "./browser-text-selector";
import { aliasedString } from "./tool-arguments";
import type { AppBrowserSession } from "./app-browser-binding";

const nonBlank = (description: string) => Type.String({ pattern: "\\S", description });
const searchText = nonBlank("Text to search for.");
const fields = {
  selector: nonBlank(`${TEXT_SELECTOR_HELP} Text matches a case-insensitive substring of visible text.`),
  text: Type.String({ description: "Text for waitForText or hasText, or the value for fill or type." }),
  value: Type.String({ description: "For fill, type, or a single select value." }),
  values: Type.Union([Type.String(), Type.Array(Type.String())], {
    description: "For select, pass one option value or an array. Use either values or value.",
  }),
  key: nonBlank("Key for press."),
  path: Type.String({ description: "App path for goto." }),
  url: Type.String({ description: "Alias for goto path." }),
  expression: nonBlank("JavaScript for evaluate or waitForFunction."),
  script: nonBlank("Alias for evaluate or waitForFunction expression."),
  attribute: nonBlank("Attribute name for getAttribute."),
  ms: Type.Number({ minimum: 0, description: "Duration for waitForTimeout." }),
  timeoutMs: Type.Number({
    minimum: 0,
    description: "For click, fill, type, select, hover, press with selector, getAttribute, textContent, innerText and waitFor*. Accepted but ignored by evaluate.",
  }),
  timeout: Type.Number({ minimum: 0, description: "Alias for timeoutMs." }),
  hidden: Type.Boolean({ description: "For waitForSelector, wait for the match to disappear." }),
  maxChars: Type.Integer({
    minimum: 1,
    description: "Limits textContent, innerText or content to the requested length (up to 30,000 characters). Shortened results include truncated=true and originalLength. Ignored by url and title.",
  }),
  fullPage: Type.Boolean({ description: "For screenshot, capture the full page." }),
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
  evaluate: { params: ["expression"], options: ["timeoutMs"] },
  textContent: { params: ["selector"], optional: true, options: ["timeoutMs", "maxChars"] },
  hasText: { params: ["text"], options: ["selector"] },
  getAttribute: { params: ["selector", "attribute"], options: ["timeoutMs"] },
  count: { params: ["selector"] },
  exists: { params: ["selector"] },
  content: { params: [], options: ["selector", "maxChars"] },
  url: { params: [], options: ["maxChars"] },
  title: { params: [], options: ["maxChars"] },
  screenshot: { params: [], options: ["fullPage"] },
  logs: { params: [] },
  close: { params: [] },
} satisfies Partial<Record<keyof AppBrowserSession, Signature>>;

const aliases: Partial<Record<Field, Field[]>> = {
  path: ["url"],
  value: ["text"],
  values: ["value"],
  expression: ["script"],
  ms: ["timeoutMs", "timeout"],
};

type BrowserMethod = keyof typeof methods;
export const BROWSER_SESSION_METHODS = [...Object.keys(methods), "innerText"];

function isBrowserMethod(method: string): method is BrowserMethod {
  return Object.hasOwn(methods, method);
}

export const browserActionParameters = Type.Object({
  session_id: Type.Optional(Type.String({ description: "sessionId returned by browser_launch. Required unless using sessionId." })),
  sessionId: Type.Optional(Type.String({ description: "Alias for session_id." })),
  script_name: Type.Optional(Type.String({ description: "Defaults to the app recorded at launch." })),
  scriptName: Type.Optional(Type.String({ description: "Alias for script_name." })),
  method: Type.Union(BROWSER_SESSION_METHODS.map((method) => Type.Literal(method))),
  args: Type.Optional(Type.Array(Type.Unknown(), { description: "Positional arguments. Takes precedence over named fields." })),
  ...Type.Partial(Type.Object(fields)).properties,
});

export function parseBrowserAction(input: Record<string, unknown>) {
  const { session_id, sessionId, script_name, scriptName, method: rawMethod, args, ...named } = input;
  const session = aliasedString({ session_id, sessionId }, "session_id", "sessionId")?.trim();
  const script = aliasedString({ script_name, scriptName }, "script_name", "scriptName");
  const name = typeof rawMethod === "string" ? rawMethod.trim() : "";
  const method = name === "innerText" ? "textContent" : name;
  const shape = "Expected { session_id, script_name?, method, args? } or named method fields instead of args.";
  if (!session) throw new Error(`session_id is required. ${shape}`);
  if (!isBrowserMethod(method)) {
    throw new Error(`${shape} Supported methods: ${BROWSER_SESSION_METHODS.join(", ")}.`);
  }

  const { params, optional, options = [] }: Signature = methods[method];
  function invalid(reason: string): never {
    const names = params.map(key => [key, ...(aliases[key] ?? [])].join("|") + (optional ? "?" : ""));
    const keys = ["session_id", "script_name?", `method: "${name}"`, ...names, ...options.map(key => key + "?")];
    const positional = params.map(key => key + (optional ? "?" : ""));
    if (options.length) positional.push(`{ ${options.map(key => key + "?").join(", ")} }?`);
    throw new Error(`${reason}. Expected { ${keys.join(", ")} } or positional args: [${positional.join(", ")}].`);
  }

  // An empty fill/type value is meaningful, an empty text search isn't.
  function checkParam(key: Field, value: unknown) {
    if (!Check(key === "text" ? searchText : fields[key], value)) invalid(`Invalid ${key}`);
  }

  const connection = { sessionId: session, scriptName: script };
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
  if (options.includes("timeoutMs") && Object.hasOwn(named, "timeout")) {
    if (Object.hasOwn(named, "timeoutMs")) invalid("Provide only one of timeoutMs, timeout");
    named.timeoutMs = named.timeout;
    delete named.timeout;
  }
  for (const [key, value] of Object.entries(named)) {
    const option = options.find(k => k === key);
    if (!option || !Check(fields[option], value)) invalid(`Unexpected or invalid field "${key}"`);
  }
  // These methods have no options argument. Validate compatibility fields above, then discard them.
  if (method === "url" || method === "title") delete named.maxChars;
  if (method === "evaluate") delete named.timeoutMs;
  if (method === "press" && named.timeoutMs !== undefined && named.selector === undefined) {
    invalid("press uses timeoutMs only when waiting for a selector");
  }
  if (Object.keys(named).length) methodArgs.push(named);
  else if (optional && methodArgs[0] === undefined) methodArgs.pop();
  return { connection, method, methodArgs };
}
