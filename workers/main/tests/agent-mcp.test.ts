import { beforeAll, describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";
import { testRuntime, type TestIdentity } from "@camelai/run/testing";

import { AGENT_MCP_TOOL_NAMES, agentMcpHandler, agentMcpTools, type ToolsFactory } from "../src/routes/agent-mcp";
import { PI_SKILL_FILES } from "../src/pi-skills-bundle";
import { RUNTIME_TOOL_PREFIX } from "../../../src/lib/agent-runtime-shared";
import { textToolResult } from "../src/mcp-values";
import type { Env } from "../src/types";

const MCP_URL = "https://camel.test/mcp/agent";
const CONTEXT = { org: "org1", workspace: "ws1", thread: "thread1" };
const ALICE: TestIdentity = { tenant: "chiridion", subject: "user1", context: CONTEXT };

let rt: Awaited<ReturnType<typeof testRuntime>>;
beforeAll(async () => {
  rt = await testRuntime();
});

type Access =
  | { ok: true; orgId: string; orgSlug: string; workspaceId: string; threadId: string }
  | { ok: false; reason: string };

const allowed = (_user: string, workspaceId: string, threadId: string): Access =>
  ({ ok: true, orgId: "org1", orgSlug: "org1", workspaceId, threadId });

type Envelope = Awaited<ReturnType<ReturnType<ToolsFactory>["callToolEnvelope"]>>;

function setup(options: { access?: typeof allowed; result?: Envelope } = {}) {
  const validate = vi.fn(async (userId: string, workspaceId: string, threadId: string) =>
    (options.access ?? allowed)(userId, workspaceId, threadId));
  const env = {
    AGENT_RUNTIME_URL: rt.url,
    AGENT_RUNTIME_TENANT: "chiridion",
    ORG: {
      idFromName: (name: string) => name,
      get: () => ({ validateChatWebSocketAccess: validate }),
    },
  } as unknown as Env;
  const callToolEnvelope = vi.fn(async (): Promise<Envelope> => options.result ?? { ok: true, data: { projects: ["a"] } });
  const tools = vi.fn<ToolsFactory>(() => ({ callToolEnvelope }));
  const handler = agentMcpHandler(env, tools, { fetch: rt.fetch });
  return { handler, validate, tools, callToolEnvelope };
}

describe("agent MCP", () => {
  it("answers 503 without a runtime tenant to check tokens against", async () => {
    const env = { AGENT_RUNTIME_URL: rt.url } as unknown as Env;
    const handler = agentMcpHandler(env, vi.fn<ToolsFactory>(), { fetch: rt.fetch });
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await handler(await rt.request(MCP_URL, list, ALICE))).status).toBe(503);
  });

  it("rejects requests without a valid runtime token", async () => {
    const { handler, validate } = setup();
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await handler(await rt.request(MCP_URL, list, null))).status).toBe(401);
    const bad = [
      await rt.token(ALICE, "https://elsewhere.test/mcp"),
      await rt.token(ALICE, MCP_URL, { expiresIn: -600 }),
      await rt.token(ALICE, MCP_URL, { claims: { iss: "https://evil.test" } }),
    ];
    for (const token of bad) {
      const response = await handler(new Request(MCP_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(list),
      }));
      expect(response.status).toBe(401);
    }
    expect(validate).not.toHaveBeenCalled();
  });

  it("accepts the hosted runtime's tokens at either of its names", async () => {
    // The hosted runtime signs as https://agents.camelai.dev whichever name
    // AGENT_RUNTIME_URL uses; its keys are read from that URL.
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    for (const runtime of ["https://agents.camelai.dev", "https://run.camelai.com"]) {
      const hosted = await testRuntime({ url: runtime });
      const env = {
        AGENT_RUNTIME_URL: runtime,
        AGENT_RUNTIME_TENANT: "chiridion",
        ORG: { idFromName: (name: string) => name, get: () => ({ validateChatWebSocketAccess: allowed }) },
      } as unknown as Env;
      const handler = agentMcpHandler(env, vi.fn<ToolsFactory>(), { fetch: hosted.fetch });
      const send = async (iss: string) => handler(new Request(MCP_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${await hosted.token(ALICE, MCP_URL, { claims: { iss } })}`,
        },
        body: JSON.stringify(list),
      }));
      expect((await send("https://agents.camelai.dev")).status).toBe(200);
      expect((await send("https://run.camelai.com")).status).toBe(401);
    }
  });

  async function setupV2(result: Envelope = { ok: true, data: { projects: ["a"] } }) {
    const runtime = await testRuntime({ url: "https://run.camelai.com/v2" });
    const url = `${MCP_URL}/v2`;
    const identity: TestIdentity = { ...ALICE, tenant: "chiridion-v2", agent: "agt_v2", actor: "user2" };
    const validate = vi.fn(async (user: string, workspaceId: string, threadId: string) => ({
      ...allowed(user, workspaceId, threadId),
      runtime: { agentId: "agt_v2", runtimeVersion: "v2" },
    }));
    const env = {
      AGENT_RUNTIME_URL: rt.url,
      AGENT_RUNTIME_TENANT: "chiridion",
      AGENT_RUNTIME_V2_TENANT: "chiridion-v2",
      ORG: { idFromName: (name: string) => name, get: () => ({ validateChatWebSocketAccess: validate }) },
      WORKSPACE: { idFromName: (name: string) => name, get: () => ({ recordThreadStreaming: async () => {} }) },
    } as unknown as Env;
    const callToolEnvelope = vi.fn(async () => result);
    const tools: ToolsFactory = () => ({ callToolEnvelope, describeDestructiveConfirmation: async () => null });
    const options = { version: "v2", fetch: runtime.fetch } as const;
    const handler = agentMcpHandler(env, tools, options);
    return { runtime, url, identity, env, validate, callToolEnvelope, tools, options, handler };
  }

  it("scopes v2 tool calls to the signed sender and the thread's current agent", async () => {
    const { runtime, url, identity, env, validate, callToolEnvelope, tools, options, handler } = await setupV2();
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };

    const disabled = agentMcpHandler({ ...env, AGENT_RUNTIME_V2_TENANT: undefined }, tools, options);
    expect((await disabled(await runtime.request(url, list, identity))).status).toBe(503);
    expect((await handler(await runtime.request(url, list, { ...identity, actor: undefined }))).status).toBe(200);
    expect((await handler(await runtime.request(url, list, { ...identity, tenant: "chiridion" }))).status).toBe(401);
    const wrongAudience = await runtime.request(url, list, identity);
    wrongAudience.headers.set("Authorization", `Bearer ${await runtime.token(identity, MCP_URL)}`);
    expect((await handler(wrongAudience)).status).toBe(401);
    const v1Issuer = await runtime.token(identity, url, { claims: { iss: "https://agents.camelai.dev" } });
    const wrongIssuer = await runtime.request(url, list, identity);
    wrongIssuer.headers.set("Authorization", `Bearer ${v1Issuer}`);
    expect((await handler(wrongIssuer)).status).toBe(401);

    expect(await runtime.callTool(handler, url, "list_projects", {}, { ...identity, actor: undefined }))
      .toMatchObject({ isError: true });
    expect(validate).not.toHaveBeenCalled();
    expect(await runtime.callTool(handler, url, "list_projects", {}, { ...identity, agent: "agt_other" }))
      .toMatchObject({ isError: true, content: [{ text: "Forbidden (agent_mismatch)" }] });
    expect(callToolEnvelope).not.toHaveBeenCalled();
    expect(await runtime.callTool(handler, url, "list_projects", {}, identity))
      .toMatchObject({ structuredContent: { projects: ["a"] } });
    expect(validate).toHaveBeenLastCalledWith("user2", "ws1", "thread1");
    expect(callToolEnvelope).toHaveBeenCalledOnce();
  });

  it("shows registered codemode names in tool descriptions and bundled skill examples", () => {
    const tools = agentMcpTools();
    const callable = tools.filter(tool => tool._meta["agent-runtime/exposure"] !== "direct")
      .map(tool => RUNTIME_TOOL_PREFIX + tool.name);
    expect(tools.find(tool => tool.name === "run_code")!.description).toContain("tools.camel__write");
    expect(PI_SKILL_FILES["developing-software/SKILL.md"]).toContain("tools.camel__read_skill(");
    for (const text of [...Object.values(PI_SKILL_FILES), ...tools.map(tool => tool.description)]) {
      for (const [, name] of text.matchAll(/\btools\.(\w+)\(/g)) expect(callable).toContain(name);
    }
  });

  it("advertises total call budgets only for sandbox analysis commands", async () => {
    const { handler } = setup();
    const response = await handler(await rt.request(MCP_URL, { jsonrpc: "2.0", id: 1, method: "tools/list" }, ALICE));
    const body = await response.json() as { result: { tools: Array<{ name: string; _meta: Record<string, unknown> }> } };
    const key = "agent-runtime/timeoutMs";
    expect(Object.fromEntries(body.result.tools
      .filter(tool => Object.hasOwn(tool._meta, key))
      .map(tool => [tool.name, tool._meta[key]]))).toEqual({
      run_code: 540_000,
      inspect_archive: 540_000,
      analysis_exec: 1_020_000,
      extract_archive: 1_020_000,
      run_notebook: 1_020_000,
      add_python_dependency: 960_000,
    });
  });

  it("lists the served tools with JSON schemas", async () => {
    const { handler } = setup();
    const response = await handler(await rt.request(MCP_URL, { jsonrpc: "2.0", id: 1, method: "tools/list" }, ALICE));
    const body = await response.json() as { result: { tools: Array<{ name: string; inputSchema: { type?: string }; _meta: Record<string, string> }> } };
    const names = body.result.tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([
      "list_projects", "list_apps", "read", "write",
      // UI-state tools reach the thread's DO by RPC.
      "TodoWrite", "set_preview", "set_app_visibility", "deploy_project", "run_notebook",
      // js_exec's binding-only capabilities as tools.
      "connections_query", "connections_invoke", "browser_launch", "browser_action",
      "generate_image", "transcribe_audio", "http_request",
      // Confirmed through the runtime's human input.
      "delete_app", "delete_project", "delete_connection", "save_workspace_skill", "prompt_connection_setup",
    ]));
    for (const excluded of [
      "AskUserQuestion",
      "WebSearch", "WebFetch", "Agent", "Explore", "warehouse_run_code", "warehouse_list_connections",
    ]) expect(names).not.toContain(excluded);
    // The tools chiridion's own loop gives the model directly come first (the
    // runtime declares a source's first 64 directly).
    expect(new Set(names.slice(0, 5))).toEqual(new Set(["read", "write", "edit", "ls", "delete"]));
    expect(names.indexOf("deploy_project")).toBeLessThan(64);
    expect(names.indexOf("run_notebook")).toBeLessThan(64);
    expect(new Set(names)).toEqual(AGENT_MCP_TOOL_NAMES);
    for (const tool of body.result.tools) expect(tool.inputSchema.type).toBe("object");
    const invoke = body.result.tools.find((tool) => tool.name === "connections_invoke")!.inputSchema;
    expect(invoke).toMatchObject({ properties: {
      method: { type: "string", description: expect.any(String) },
      tool: { type: "string", description: expect.stringContaining("method") },
    } });
    const args = { connection: "ERP", input: {} };
    expect(Check(invoke, { ...args, method: "query" })).toBe(true);
    expect(Check(invoke, { ...args, tool: "list_dataset_ids" })).toBe(true);
    expect(Check(invoke, { ...args, method: "query", tool: "query" })).toBe(true);
    expect(Check(invoke, args)).toBe(false);
    const exposure = (name: string) => body.result.tools.find((tool) => tool.name === name)?._meta["agent-runtime/exposure"];
    // Tools that wait on the user cannot run in js_exec; long builds stay direct too.
    expect(exposure("delete_app")).toBe("direct");
    const direct = body.result.tools.filter((tool) => ["direct", "both"].includes(tool._meta["agent-runtime/exposure"]));
    expect(direct.length).toBeLessThanOrEqual(64);
    expect(exposure("create_integration")).toBe("direct");
    expect(exposure("prompt_connection_setup")).toBe("direct");
    expect(exposure("deploy_project")).toBe("both");
    expect(exposure("connections_query")).toBe("codemode");
  });

  it("calls a tool scoped to the agent's context, as the turn's actor", async () => {
    const { handler, validate, tools, callToolEnvelope } = setup();
    const result = await rt.callTool(handler, MCP_URL, "list_projects", {}, { ...ALICE, actor: "user2" });
    expect(validate).toHaveBeenCalledWith("user2", "ws1", "thread1");
    expect(tools).toHaveBeenCalledWith({
      orgId: "org1", workspaceId: "ws1", threadId: "thread1", userId: "user2",
    });
    expect(callToolEnvelope).toHaveBeenCalledWith("list_projects", {});
    expect(result).toEqual({ content: [{ type: "text", text: '{"projects":["a"]}' }], structuredContent: { projects: ["a"] } });
  });

  it("keeps a runtime thread marked running while a tool call is in flight", async () => {
    const runtime = { threadId: "thread1", agentId: "agt_1", model: "m", keyScope: null, configured: null, createdAt: 1, updatedAt: 1 };
    const streaming = vi.fn(async () => {});
    const workspaces: string[] = [];
    let finish!: () => void;
    const validate = vi.fn(async (_user: string, workspaceId: string, threadId: string) => ({ ...allowed(_user, workspaceId, threadId), runtime }));
    const env = {
      AGENT_RUNTIME_URL: rt.url,
      AGENT_RUNTIME_TENANT: "chiridion",
      ORG: { idFromName: (name: string) => name, get: () => ({ validateChatWebSocketAccess: validate }) },
      WORKSPACE: { idFromName: (name: string) => name, get: (id: string) => { workspaces.push(id); return { recordThreadStreaming: streaming }; } },
    } as unknown as Env;
    const callToolEnvelope = vi.fn(() => new Promise<Envelope>((resolve) => { finish = () => resolve({ ok: true, data: { done: true } }); }));
    const handler = agentMcpHandler(env, () => ({ callToolEnvelope }) as never, { fetch: rt.fetch });

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const call = rt.callTool(handler, MCP_URL, "list_projects", {}, ALICE);
      await vi.waitFor(() => expect(callToolEnvelope).toHaveBeenCalled());
      // Marked running when the call starts (a sweep may have cleared the row).
      expect(streaming).toHaveBeenCalledWith("thread1", true, undefined);
      await vi.advanceTimersByTimeAsync(130_000);
      expect(streaming.mock.calls.filter(([, , options]) => (options as { refresh?: boolean } | undefined)?.refresh)).toHaveLength(2);
      finish();
      await call;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(streaming.mock.calls.filter(([, , options]) => (options as { refresh?: boolean } | undefined)?.refresh)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
    expect(new Set(workspaces)).toEqual(new Set(["ws1"]));
  });

  it("refuses callers OrgDO does not admit, other tenants, and agents without a thread", async () => {
    const denied = setup({ access: () => ({ ok: false, reason: "forbidden" }) });
    expect(await rt.callTool(denied.handler, MCP_URL, "list_projects", {}, ALICE))
      .toMatchObject({ isError: true, content: [{ text: "Forbidden (forbidden)" }] });
    expect(denied.tools).not.toHaveBeenCalled();

    const { handler, validate, tools } = setup();
    // The SDK refuses another tenant's token before any tool runs.
    await expect(rt.callTool(handler, MCP_URL, "list_projects", {}, { ...ALICE, tenant: "someone-else" })).rejects.toThrow();
    expect(await rt.callTool(handler, MCP_URL, "list_projects", {}, { ...ALICE, context: { org: "org1", workspace: "ws1" } }))
      .toMatchObject({ isError: true });
    expect(validate).not.toHaveBeenCalled();
    expect(tools).not.toHaveBeenCalled();
  });

  it("requires workspace access before describing or executing a workspace skill save", async () => {
    const denied = setup({ access: () => ({ ok: false, reason: "forbidden" }) });
    expect(await rt.callTool(denied.handler, MCP_URL, "save_workspace_skill", {
      name: "weekly-report", description: "Team reports", body: "Write the report.",
    }, ALICE)).toMatchObject({ isError: true, content: [{ text: "Forbidden (forbidden)" }] });
    expect(denied.tools).not.toHaveBeenCalled();
  });

  it("passes Pi file tool content blocks through, images included", async () => {
    const content = [
      { type: "text", text: "Read image file [image/png]" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ];
    const { handler } = setup({ result: { ok: true, data: { text: "Read image file [image/png]", content, details: { image: true } } } });
    expect(await rt.callTool(handler, MCP_URL, "read", { location: "workspace", path: "a.png" }, ALICE))
      .toEqual({ content, structuredContent: { image: true, text: "Read image file [image/png]" } });
  });

  it("gives code a read's text beside its details", async () => {
    const content = [{ type: "text", text: "line 1\nline 2" }];
    const { handler } = setup({ result: { ok: true, data: { content, details: { path: "a.txt", truncation: { truncated: false } } } } });
    expect(await rt.callTool(handler, MCP_URL, "read", { location: "workspace", path: "a.txt" }, ALICE))
      .toEqual({ content, structuredContent: { path: "a.txt", truncation: { truncated: false }, text: "line 1\nline 2" } });
  });

  it("gives code a read's text when it has no details, in the same shape", async () => {
    // A short file's read has no truncation details: code still gets { text }, not a bare string.
    const content = [{ type: "text", text: "line 1" }];
    const { handler } = setup({ result: { ok: true, data: { content } } });
    expect(await rt.callTool(handler, MCP_URL, "read", { location: "workspace", path: "a.txt" }, ALICE))
      .toEqual({ content, structuredContent: { text: "line 1" } });
  });

  it("returns tool failures as isError results", async () => {
    const { handler } = setup({ result: { ok: false, error: { message: "File not found" } } });
    expect(await rt.callTool(handler, MCP_URL, "read", { location: "workspace", path: "x" }, ALICE))
      .toEqual({ content: [{ type: "text", text: "File not found" }], isError: true });
  });

  describe("MCP result size and error flags", () => {
    // Exercise serveTools' own check, including the copy in structuredContent
    // and JSON escaping, through the same HTTP handler the runtime calls.
    const limit = 1024 * 1024;
    const size = (result: unknown) => new TextEncoder().encode(JSON.stringify(result)).byteLength;
    async function call(name: string, result: Envelope) {
      const { runtime, handler, url, identity } = await setupV2(result);
      return runtime.callTool(handler, url, name, {}, identity);
    }

    it("passes exactly 1 MiB through and truncates one byte over", async () => {
      const content = [{ type: "text", text: "" }];
      content[0].text = "a".repeat(limit - size({ content }));
      const exact = await call("run_code", { ok: true, data: content[0].text });
      expect(exact).toEqual({ content });
      const over = await call("run_code", { ok: true, data: content[0].text + "x" });
      expect(over.isError).toBeFalsy();
      expect(size(over)).toBeLessThanOrEqual(limit);
      expect(over.content[0].text).toMatch(/truncated.*1048577 bytes.*1048576 bytes/i);
      expect(over.content[0].text).toContain("aaaa");
    });

    it("keeps run_code usable when only the combined UTF-8 result is too large", async () => {
      const data = { ok: true, stdout: "📚".repeat(140_001), stderr: "" };
      const original = { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
      expect(JSON.stringify(original).length).toBeLessThan(limit);
      const result = await call("run_code", { ok: true, data });
      expect(result.isError).toBeFalsy();
      expect(size(result)).toBeLessThanOrEqual(limit);
      const value = JSON.parse(result.content[0].text as string);
      expect(value).toEqual(result.structuredContent);
      expect(value).toMatchObject({ ok: true, stderr: "", truncated: true });
      expect(value.stdout).toContain("📚");
      expect(value.stdout).toBe(value.stdout.toWellFormed());
      expect(value.stdout).toContain(`${size(original)} bytes`);
      expect(value.stdout).toMatch(/1048576 bytes.*file/i);
    });

    it("preserves analysis_exec status and the end of escaped stderr even when error repeats it", async () => {
      const stderr = '"\\\n'.repeat(60_000) + "Traceback";
      const data = { ok: false, stdout: "hello", stderr, error: stderr, exitCode: 1 };
      const result = await call("analysis_exec", { ok: true, data });
      expect(result.isError).toBeFalsy();
      expect(size(result)).toBeLessThanOrEqual(limit);
      const value = JSON.parse(result.content[0].text as string);
      expect(value).toEqual(result.structuredContent);
      expect(value).toMatchObject({ ok: false, stdout: "hello", exitCode: 1, truncated: true });
      expect(value.stderr).toMatch(/truncated[\s\S]*Traceback$/i);
      expect(value.error).toBe(value.stderr);
    });

    it.each(["rows", "data"])("returns complete connections_query %s with a notice in the JSON text", async (key) => {
      const rows = Array.from({ length: 100 }, (_, i) => ({ i, label: "abc".repeat(2000) }));
      const data = textToolResult({ [key]: rows, truncated: false, truncationNote: "upstream" });
      const result = await call("connections_query", { ok: true, data });
      expect(result.isError).toBeFalsy();
      expect(size(result)).toBeLessThanOrEqual(limit);
      const text = result.content[0].text as string;
      expect(result.structuredContent?.text).toBe(text);
      const value = JSON.parse(text);
      expect(value.truncated).toBe(true);
      expect(value.truncationNote).toMatch(/truncated.*1048576 bytes.*narrow.*page/i);
      expect(value.truncationNote).toContain(`${value[key].length} of ${rows.length} rows`);
      expect(value[key].length).toBeGreaterThan(0);
      expect(value[key].length).toBeLessThan(rows.length);
      expect(value[key]).toEqual(rows.slice(0, value[key].length));
    });

    const large = "a".repeat(limit);
    it.each<[string, Envelope]>([
      ["analysis_exec", { ok: false, error: { message: large } }],
      ["read", { ok: true, data: { content: [{ type: "image", mimeType: "image/png", data: large }] } }],
      ["connections_query", { ok: true, data: textToolResult({ rows: [{ body: large }] }) }],
    ])("returns an actionable error when %s cannot be safely shortened", async (name, envelope) => {
      const result = await call(name, envelope);
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(/1048576 bytes.*file.*page/i) }]);
      expect(size(result)).toBeLessThanOrEqual(limit);
    });

    it("retains a connection MCP tool's explicit failure flag", async () => {
      const data = { ...textToolResult("Query failed"), isError: true };
      expect(await call("connections_invoke", { ok: true, data })).toMatchObject(data);
    });
  });

  it("shows screenshot data URLs as image content", async () => {
    const { handler } = setup({ result: { ok: true, data: { imageDataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 800, height: 600 } } });
    expect(await rt.callTool(handler, MCP_URL, "browser_action", { session_id: "s", script_name: "app", method: "screenshot" }, ALICE))
      .toEqual({
        content: [
          { type: "text", text: '{"width":800,"height":600}' },
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
        structuredContent: { width: 800, height: 600 },
      });
  });

  it("confirms a destructive tool through the runtime before running it preconfirmed", async () => {
    const { handler, tools, callToolEnvelope } = setup({ result: { ok: true, data: { success: true, deleted: "shop" } } });
    const describe = vi.fn(async () => ({ question: 'Delete deployed app "shop"?' }));
    tools.mockImplementation(() => ({ callToolEnvelope, describeDestructiveConfirmation: describe }));
    const call = async (extra: Record<string, unknown> = {}) => {
      const response = await handler(await rt.request(MCP_URL, {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "delete_app", arguments: { script_name: "shop" }, ...extra },
      }, ALICE));
      return (await response.json() as { result: Record<string, unknown> }).result;
    };

    // First call: the question goes back as input_required; nothing is deleted.
    const asked = await call();
    expect(asked).toMatchObject({
      resultType: "input_required",
      inputRequests: { input_1: { method: "elicitation/create", params: { mode: "form", message: 'Delete deployed app "shop"?' } } },
    });
    expect(callToolEnvelope).not.toHaveBeenCalled();

    // Declined: still nothing deleted.
    expect(await call({ inputResponses: { input_1: { action: "decline" } } }))
      .toMatchObject({ structuredContent: { cancelled: true } });
    expect(callToolEnvelope).not.toHaveBeenCalled();

    // Accepted: the tool runs, preconfirmed so it skips the chat question.
    expect(await call({ inputResponses: { input_1: { action: "accept", content: {} } } }))
      .toMatchObject({ structuredContent: { success: true, deleted: "shop" } });
    expect(tools).toHaveBeenLastCalledWith(expect.objectContaining({ preconfirmed: true }));
    expect(callToolEnvelope).toHaveBeenCalledWith("delete_app", { script_name: "shop" });
  });

  it("returns the create cancellation without running the tool", async () => {
    const { handler, tools, callToolEnvelope } = setup();
    tools.mockImplementation(() => ({ callToolEnvelope, describeDestructiveConfirmation: async () => ({ question: "Add connection?" }) }));
    const response = await handler(await rt.request(MCP_URL, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "create_integration", arguments: {}, inputResponses: { input_1: { action: "decline" } } },
    }, ALICE));
    expect(await response.json()).toMatchObject({ result: {
      structuredContent: { success: false, cancelled: true, message: "Connection not added." },
    } });
    expect(callToolEnvelope).not.toHaveBeenCalled();
  });

  it("never preconfirms a call that did not describe a confirmation", async () => {
    const { handler, tools, callToolEnvelope } = setup();
    tools.mockImplementation(() => ({ callToolEnvelope, describeDestructiveConfirmation: async () => null }));
    await rt.callTool(handler, MCP_URL, "create_integration", {}, ALICE);
    expect(tools).toHaveBeenLastCalledWith(expect.objectContaining({ preconfirmed: false }));
  });

  it("refuses tools it does not serve", async () => {
    const { handler, tools } = setup();
    for (const name of ["AskUserQuestion", "WebFetch", "Agent", "warehouse_run_code"]) {
      await expect(rt.callTool(handler, MCP_URL, name, {}, ALICE)).rejects.toThrow(/Unknown tool/);
    }
    expect(tools).not.toHaveBeenCalled();
  });
});
