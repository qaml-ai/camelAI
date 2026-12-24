import { beforeEach, describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";
import { connectAppBrowserSession, launchAppBrowserSession } from "../src/app-browser-binding";
import { agentMcpTools } from "../src/routes/agent-mcp";
import { __testing } from "../src/code-mode-tools";

vi.mock("../src/app-browser-binding", async (original) => ({
  ...await original<typeof import("../src/app-browser-binding")>(),
  connectAppBrowserSession: vi.fn(),
  launchAppBrowserSession: vi.fn(),
  appBrowserSessionEngine: () => "kitesurf",
}));

const props = { orgId: "org1", workspaceId: "ws1" };
const executor = new __testing.CodeModeToolsExecutor({} as never, { props } as never);
const schema = agentMcpTools().find(tool => tool.name === "browser_action")!.inputSchema;
const connect = vi.mocked(connectAppBrowserSession);

describe("browser_launch", () => {
  const launchSchema = agentMcpTools().find(tool => tool.name === "browser_launch")!.inputSchema;

  it("publishes both script names and dispatches the camelCase form to the workspace browser", async () => {
    const input = { scriptName: "demo" };
    expect(Check(launchSchema, input)).toBe(true);
    expect(Check(launchSchema, { script_name: "demo" })).toBe(true);
    expect(Check(launchSchema, {})).toBe(false);
    vi.mocked(launchAppBrowserSession).mockResolvedValueOnce({
      sessionId: () => "s", disconnect: async () => {},
    } as never);
    await expect(executor.callTool("browser_launch", input)).resolves.toMatchObject({ sessionId: "s", scriptName: "demo" });
    expect(launchAppBrowserSession).toHaveBeenCalledWith({}, props, expect.objectContaining(input), { reconnectable: true });
  });

  it("rejects conflicting names before opening a session", async () => {
    vi.mocked(launchAppBrowserSession).mockClear();
    await expect(executor.callTool("browser_launch", { script_name: "a", scriptName: "b" }))
      .rejects.toThrow(/script_name.*scriptName/);
    expect(launchAppBrowserSession).not.toHaveBeenCalled();
  });
});

describe("browser_action", () => {
  beforeEach(() => { connect.mockReset(); });

  it.each<[string, Record<string, unknown>, unknown[]]>([
    ["waitForText", { text: "Download PDF" }, ["Download PDF"]],
    ["click", { selector: ".bdash-download-button" }, [".bdash-download-button"]],
    ["waitForTimeout", { ms: 3000 }, [3000]],
    ["logs", {}, []],
    ["screenshot", {}, []],
    ["close", {}, []],
    ["waitForTimeout", { timeout: 0 }, [0]],
    ["waitForTimeout", { timeoutMs: 50 }, [50]],
    ["waitForText", { text: "Saved", timeoutMs: 200 }, ["Saved", { timeoutMs: 200 }]],
    ["waitForText", { text: "Saved", timeout: 200 }, ["Saved", { timeoutMs: 200 }]],
    ["fill", { selector: "input", value: "" }, ["input", ""]],
    ["fill", { selector: "input", text: "hi" }, ["input", "hi"]],
    ["type", { selector: "input", text: "hi", timeoutMs: 400 }, ["input", "hi", { timeoutMs: 400 }]],
    ["type", { selector: "input", value: "x" }, ["input", "x"]],
    ["goto", { url: "/download" }, ["/download"]],
    ["goto", { path: "/" }, ["/"]],
    ["press", { key: "Enter" }, ["Enter"]],
    ["press", { key: "Enter", selector: "input" }, ["Enter", { selector: "input" }]],
    ["select", { selector: "select", values: ["a", "b"] }, ["select", ["a", "b"]]],
    ["select", { selector: "#language", value: "en" }, ["#language", "en"]],
    ["hover", { selector: "a" }, ["a"]],
    ["waitForSelector", { selector: "p", hidden: true, timeoutMs: 300 }, ["p", { hidden: true, timeoutMs: 300 }]],
    ["waitForFunction", { expression: "window.ready" }, ["window.ready"]],
    ["evaluate", { script: "1 + 1" }, ["1 + 1"]],
    ["evaluate", { expression: "document.title" }, ["document.title"]],
    ["evaluate", { expression: "document.title", timeoutMs: 1000 }, ["document.title"]],
    ["textContent", {}, []],
    ["textContent", { timeoutMs: 500 }, [undefined, { timeoutMs: 500 }]],
    ["textContent", { selector: "main" }, ["main"]],
    ["textContent", { maxChars: 500 }, [undefined, { maxChars: 500 }]],
    ["textContent", { args: ["body", { maxChars: 5 }] }, ["body", { maxChars: 5 }]],
    ["textContent", { selector: "text=English", timeoutMs: 200, maxChars: 4 }, ["text=English", { timeoutMs: 200, maxChars: 4 }]],
    ["hasText", { text: "Hi", selector: "h1" }, ["Hi", { selector: "h1" }]],
    ["getAttribute", { selector: "a", attribute: "href" }, ["a", "href"]],
    ["count", { selector: "li" }, ["li"]],
    ["exists", { selector: "li" }, ["li"]],
    ["content", { selector: "div", maxChars: 10 }, [{ selector: "div", maxChars: 10 }]],
    ["screenshot", { fullPage: false }, [{ fullPage: false }]],
    ["url", {}, []],
    ["title", {}, []],
    ["url", { maxChars: 500 }, []],
    ["title", { maxChars: 500 }, []],
  ])("accepts %s %j through the published schema and dispatches positionally", async (method, fields, expected) => {
    const invoke = vi.fn(async () => "result");
    const disconnect = vi.fn(async () => {});
    connect.mockResolvedValue({ [method]: invoke, disconnect } as never);
    const input = { session_id: "s", method, ...fields };
    expect(Check(schema, input)).toBe(true);
    await expect(executor.callTool("browser_action", input)).resolves.toBe("result");
    expect(connect).toHaveBeenCalledWith({}, props, { sessionId: "s", scriptName: undefined });
    expect(invoke).toHaveBeenCalledWith(...expected);
    expect(disconnect).toHaveBeenCalledTimes(method === "close" ? 0 : 1);
  });

  it("documents which methods accept named options in the published schema", () => {
    const fields = schema.properties as Record<string, { description?: string }>;
    for (const method of ["content", "textContent", "innerText"]) {
      expect(fields.maxChars.description).toContain(method);
    }
    expect(fields.hidden.description).toContain("waitForSelector");
    expect(fields.fullPage.description).toContain("screenshot");
    expect(fields.value.description).toContain("select");
    expect(fields.selector.description).toContain("text=English");
  });

  it("accepts innerText as an alias for the visible text reader", async () => {
    const textContent = vi.fn(async () => ({ text: "hello", truncated: true, originalLength: 11 }));
    connect.mockResolvedValue({ textContent, disconnect: async () => {} } as never);
    const input = { session_id: "s", method: "innerText", maxChars: 5 };
    expect(Check(schema, input)).toBe(true);
    await expect(executor.callTool("browser_action", input)).resolves.toEqual({
      text: "hello", truncated: true, originalLength: 11,
    });
    expect(textContent).toHaveBeenCalledWith(undefined, { maxChars: 5 });
  });

  it("accepts camelCase identifiers and keeps explicit args ahead of named fields", async () => {
    const click = vi.fn(async () => ({}));
    connect.mockResolvedValue({ click, disconnect: async () => {} } as never);
    const input = { sessionId: "s", scriptName: "app", method: "click", args: ["a", { timeoutMs: 100 }], selector: "b" };
    expect(Check(schema, input)).toBe(true);
    await executor.callTool("browser_action", input);
    expect(connect).toHaveBeenCalledWith({}, props, { sessionId: "s", scriptName: "app" });
    expect(click).toHaveBeenCalledWith("a", { timeoutMs: 100 });
  });

  it.each([
    [{ method: "click", selector: "a", text: "wrong" }, /text.*Expected .*click.*selector/],
    [{ method: "fill", selector: "input" }, /Expected .*fill.*value\|text/],
    [{ method: "waitForTimeout", timeout: 1, ms: 5 }, /Expected .*ms\|timeoutMs\|timeout/],
    [{ method: "click", selector: "a", timeout: 1, timeoutMs: 5 }, /only one of timeoutMs, timeout/],
    [{ method: "screenshot", fullPage: "true" }, /Expected .*fullPage/],
    [{ method: "close", force: true }, /force.*Expected .*close/],
    [{ method: "click", args: [] }, /Missing positional arguments.*Expected .*selector/],
    [{ method: "click", args: [{ selector: "a" }] }, /Expected .*positional args: \[selector/],
    [{ method: "press", key: "Esc", timeoutMs: 200 }, /Expected .*selector/],
    [{ method: "select", selector: "#language", values: ["fr"], value: "en" }, /only one of values, value/],
    [{ method: "textContent", maxChars: 0 }, /maxChars.*Expected/],
    [{ method: "textContent", maxChars: 2.5 }, /maxChars.*Expected/],
    [{ method: "url", maxChars: 0 }, /maxChars.*Expected/],
    [{ method: "evaluate", expression: "1", timeoutMs: -1 }, /timeoutMs.*Expected/],
    [{ method: "title", script_name: "a", scriptName: "b" }, /script_name.*scriptName/],
    [{ method: "title", sessionId: "other" }, /session_id.*sessionId/],
    [{ method: "logs", args: {} }, /args must be an array.*Expected/],
    [{ method: "constructor" }, /Expected .*Supported methods/],
  ] as const)("rejects %j with the expected shape before reconnecting", async (input, error) => {
    await expect(executor.callTool("browser_action", { session_id: "s", ...input })).rejects.toThrow(error);
    expect(connect).not.toHaveBeenCalled();
  });

  it("requires a session identifier even though either spelling is valid", async () => {
    await expect(executor.callTool("browser_action", { method: "logs" })).rejects.toThrow(/Expected .*session_id/);
    expect(connect).not.toHaveBeenCalled();
  });
});
