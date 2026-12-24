import { describe, expect, it, vi } from "vitest";
import { Check } from "typebox/value";
import { agentMcpTools } from "../src/routes/agent-mcp";

vi.mock("../src/connections-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/connections-runtime")>()),
  invokeConnectionMethod: vi.fn(async () => ({ rows: [{ ok: 1 }] })),
}));

import { invokeConnectionMethod } from "../src/connections-runtime";
import {
  CODE_MODE_TOOL_DEFINITIONS,
  __testing,
  decodeImageDataUrl,
  generatedImagePath,
  serializeHttpToolResponse,
} from "../src/code-mode-tools";

const { CodeModeToolsExecutor } = __testing;

/**
 * Tool forms of js_exec's binding-only capabilities (connections[alias],
 * env.BROWSER, env.CAMELAI, env.SECURE_FETCH), served to the hosted runtime
 * over MCP and on js_exec's `tools`.
 */
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PROPS = { orgId: "org1", workspaceId: "ws1", threadId: "thread1", userId: "user1" };

type Methods = Record<string, (this: unknown, args: Record<string, unknown>) => Promise<Record<string, unknown>>>;
const methods = CodeModeToolsExecutor.prototype as unknown as Methods;

function binding(overrides: Record<string, unknown> = {}) {
  const instance = Object.create(CodeModeToolsExecutor.prototype) as Record<string, unknown>;
  Object.assign(instance, { ctx: { props: PROPS }, env: {} }, overrides);
  return instance;
}

function r2Bucket(objects: Record<string, Uint8Array> = {}) {
  return {
    put: vi.fn(async () => ({})),
    head: vi.fn(async (key: string) => (objects[key] ? { size: objects[key].byteLength } : null)),
    get: vi.fn(async (key: string) => (objects[key]
      ? { arrayBuffer: async () => objects[key].slice().buffer, httpMetadata: { contentType: "audio/ogg" } }
      : null)),
  };
}

describe("capability tool registry", () => {
  it("registers the capability tools with object schemas", () => {
    for (const name of [
      "connections_query",
      "connections_invoke",
      "browser_launch",
      "browser_action",
      "generate_image",
      "transcribe_audio",
      "http_request",
    ]) {
      const definition = CODE_MODE_TOOL_DEFINITIONS.find((tool) => tool.name === name);
      expect(definition, name).toBeDefined();
      expect(definition!.hidden).toBe(false);
      expect((definition!.parameters as { type?: string }).type).toBe("object");
    }
    const browserAction = CODE_MODE_TOOL_DEFINITIONS.find((tool) => tool.name === "browser_action")!;
    const method = (browserAction.parameters as { properties: { method: { anyOf: Array<{ const: string }> } } })
      .properties.method;
    expect(method.anyOf.map((literal) => literal.const)).toEqual(expect.arrayContaining(["click", "screenshot", "close"]));
  });
});

describe("connections_query", () => {
  it("invokes the connection's query method with the remaining arguments as input", async () => {
    const handlers = (CodeModeToolsExecutor as unknown as {
      TOOL_CALL_HANDLERS: Record<string, (binding: unknown, args: Record<string, unknown>, name: string) => Promise<unknown>>;
    }).TOOL_CALL_HANDLERS;
    const instance = binding();
    await expect(handlers.connections_query(instance, {
      connection: "warehouse",
      query: "SELECT 1 AS ok",
      limit: 5,
      toolUseId: "call_1",
    }, "connections_query")).resolves.toEqual({ rows: [{ ok: 1 }] });
    expect(invokeConnectionMethod).toHaveBeenCalledWith(instance.env, expect.objectContaining({ workspaceId: "ws1" }), {
      connection: "warehouse",
      method: "query",
      input: { query: "SELECT 1 AS ok", limit: 5 },
    });
    await expect(async () => handlers.connections_query(instance, { connection: "warehouse" }, "connections_query"))
      .rejects.toThrow("query is required");
  });
});

describe("generate_image", () => {
  it("saves each generated image to R2 and returns it as image content", async () => {
    const generateImage = vi.fn(async () => ({
      text: "Here you go",
      imageDataUrl: `data:image/png;base64,${PNG_BASE64}`,
      images: [
        { dataUrl: `data:image/png;base64,${PNG_BASE64}`, index: 0 },
        { dataUrl: `data:image/png;base64,${PNG_BASE64}`, index: 1 },
      ],
    }));
    const bucket = r2Bucket();
    const instance = binding({ env: { R2_BUCKET: bucket }, camelAiService: () => ({ generateImage }) });

    const result = await methods.generateImageTool.call(instance, { prompt: "a camel", output_path: "outputs/camel.png" });

    expect(generateImage).toHaveBeenCalledWith({ prompt: "a camel" });
    expect(bucket.put).toHaveBeenCalledTimes(2);
    const keys = bucket.put.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(keys[0]).toMatch(/user-outputs\/camel\.png$/);
    expect(keys[1]).toMatch(/user-outputs\/camel-2\.png$/);
    expect(result.content).toEqual([
      { type: "text", text: expect.stringContaining("outputs/camel.png, outputs/camel-2.png") },
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    ]);
    expect((result.details as { images: Array<{ path: string; publicUrl: string }> }).images[0]).toMatchObject({
      path: "outputs/camel.png",
      publicUrl: "/api/workspaces/ws1/outputs/camel.png",
    });
  });

  it("refuses a read-only destination before generating anything", async () => {
    const generateImage = vi.fn();
    const instance = binding({ env: { R2_BUCKET: r2Bucket() }, camelAiService: () => ({ generateImage }) });
    await expect(methods.generateImageTool.call(instance, { prompt: "a camel", output_path: "uploads/x.png" }))
      .rejects.toThrow("uploads/ is read-only");
    expect(generateImage).not.toHaveBeenCalled();
  });

  it("sends a stored reference image as a data URL", async () => {
    const generateImage = vi.fn(async () => ({
      text: null,
      imageDataUrl: null,
      images: [{ dataUrl: `data:image/png;base64,${PNG_BASE64}`, index: 0 }],
    }));
    const png = Uint8Array.from(atob(PNG_BASE64), (char) => char.charCodeAt(0));
    const bucket = r2Bucket();
    bucket.head.mockImplementation(async () => ({ size: png.byteLength }));
    bucket.get.mockImplementation(async () => ({
      arrayBuffer: async () => png.slice().buffer,
      httpMetadata: { contentType: "image/png" },
    }));
    const instance = binding({ env: { R2_BUCKET: bucket }, camelAiService: () => ({ generateImage }) });
    await methods.generateImageTool.call(instance, {
      prompt: "same style",
      reference_image: { location: "r2", path: "uploads/ref.png" },
    });
    expect(generateImage).toHaveBeenCalledWith({
      prompt: "same style",
      referenceImageUrl: `data:image/png;base64,${PNG_BASE64}`,
    });
  });
});

describe("transcribe_audio", () => {
  it("transcribes an R2 file with Whisper", async () => {
    const audio = new Uint8Array([1, 2, 3, 4]);
    const bucket = r2Bucket();
    bucket.head.mockImplementation(async () => ({ size: audio.byteLength }));
    bucket.get.mockImplementation(async () => ({ arrayBuffer: async () => audio.slice().buffer, httpMetadata: {} }));
    const run = vi.fn(async () => ({ text: " hello there " }));
    const instance = binding({ env: { R2_BUCKET: bucket, AI: { run } } });

    await expect(methods.transcribeAudioTool.call(instance, { location: "r2", path: "uploads/memo.ogg" }))
      .resolves.toEqual({ text: "hello there", location: "r2", path: "uploads/memo.ogg", bytes: 4 });
    expect(run).toHaveBeenCalledWith("@cf/openai/whisper-large-v3-turbo", { audio: "AQIDBA==" });
  });

  it("refuses files over the Whisper limit without reading them", async () => {
    const bucket = r2Bucket();
    bucket.head.mockImplementation(async () => ({ size: 26 * 1024 * 1024 }));
    const instance = binding({ env: { R2_BUCKET: bucket, AI: { run: vi.fn() } } });
    await expect(methods.transcribeAudioTool.call(instance, { location: "r2", path: "uploads/long.wav" }))
      .rejects.toThrow(/too large/);
    expect(bucket.get).not.toHaveBeenCalled();
  });
});

const appHosts = async () => ({ routesByHostname: new Map(), hostnames: new Set(["app.example.test"]) });

describe("http_request", () => {
  function workspaceRequest() {
    const script = {
      script_name: "demo", workspace_id: "ws1", is_public: false, custom_domain_hostname: "demo.example.test",
      custom_domain_status: "active", custom_domain_ssl_status: "active",
    };
    const org = {
      getInfo: async () => ({ slug: "alpha12" }),
      getWorkerScript: async (name: string) => name === "demo" ? script :
        name === "other" ? { ...script, workspace_id: "ws2" } : null,
      listWorkerScriptsByWorkspace: vi.fn(async () => [script]),
    };
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response("abcdef"));
    const instance = new CodeModeToolsExecutor({
      ORG: { idFromName: (id: string) => id, get: () => org },
    } as never, { props: PROPS } as never);
    Object.assign(instance, { secureFetchBinding: () => ({ fetch }) });
    return { request: (args: object) => instance.callTool("http_request", args), fetch, org };
  }

  it("resolves script_name and path using the same private app URL and secure fetch as a URL request", async () => {
    const schema = agentMcpTools().find(tool => tool.name === "http_request")!.inputSchema;
    const args = { script_name: "demo", path: "/status?detail=1" };
    expect(Check(schema, args)).toBe(true);
    expect(Check(schema, { path: "/" })).toBe(false);
    const { request, fetch, org } = workspaceRequest();
    await request(args);
    expect(fetch).toHaveBeenCalledWith("https://demo.example.test/status?detail=1", expect.objectContaining({ method: "GET" }));
    const post = { script_name: "demo", path: "api", method: "post", headers: { "x-test": "yes" }, maxCharacters: 3 };
    expect(Check(schema, post)).toBe(true);
    await expect(request(post)).resolves.toMatchObject({ body: "abc", truncated: true });
    expect(fetch.mock.calls[1][0]).toBe("https://demo.example.test/api");
    expect(fetch.mock.calls[1][1].method).toBe("POST");
    expect(new Headers(fetch.mock.calls[1][1].headers).get("x-test")).toBe("yes");
    expect(org.listWorkerScriptsByWorkspace).toHaveBeenCalledWith("ws1");
    const both = { ...args, scriptName: "demo", url: "https://demo.example.test/status?detail=1", responseFormat: "base64" };
    expect(Check(schema, both)).toBe(true);
    await expect(request(both)).resolves.toMatchObject({ encoding: "base64", body: "YWJjZGVm" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("rejects unknown, cross-workspace, stale, conflicting and off-origin app targets before fetch", async () => {
    const { request, fetch, org } = workspaceRequest();
    for (const script_name of ["unknown", "other", ""]) {
      await expect(request({ script_name, path: "/" })).rejects.toThrow(/script_name.*list_apps/);
    }
    for (const path of ["//outside.example", "https://outside.example"]) {
      await expect(request({ script_name: "demo", path })).rejects.toThrow(/path.*origin/);
    }
    await expect(request({ script_name: "demo", scriptName: "bad" })).rejects.toThrow(/script_name.*scriptName/);
    await expect(request({ scriptName: "demo", response_format: "text", responseFormat: "base64" }))
      .rejects.toThrow(/response_format.*responseFormat/);
    await expect(request({ scriptName: "demo", max_characters: 100, maxCharacters: 101 }))
      .rejects.toThrow(/max_characters.*maxCharacters/);
    await expect(request({ url: "https://demo.example.test/a", script_name: "demo", path: "/b" }))
      .rejects.toThrow(/url.*script_name.*path/);
    org.listWorkerScriptsByWorkspace.mockResolvedValueOnce([]);
    await expect(request({ script_name: "demo" })).rejects.toThrow(/script_name.*list_apps/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetches through the secure fetch binding and returns a bounded body", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("abcdef", {
      status: 201, headers: { "content-type": "text/plain" },
    }));
    const instance = binding({ secureFetchBinding: () => ({ fetch }), workspaceAppHostIndex: appHosts });
    const result = await methods.httpRequest.call(instance, {
      url: "https://app.example.test/api",
      method: "post",
      headers: {
        "content-type": "application/json",
        "X-CamelAI-Secure-Fetch-Redirect": "manual",
      },
      body: "{}",
      max_characters: 3,
    });
    expect(fetch).toHaveBeenCalledWith("https://app.example.test/api", {
      method: "POST",
      headers: expect.any(Headers),
      redirect: "manual",
      body: "{}",
    });
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-camelai-secure-fetch-redirect")).toBe("follow");
    expect(result).toMatchObject({ status: 201, body: "abc", bodyBytes: 6, truncated: true, encoding: "text" });
  });

  it("rejects non-http URLs and GET bodies", async () => {
    const instance = binding({ secureFetchBinding: () => ({ fetch: vi.fn() }), workspaceAppHostIndex: appHosts });
    await expect(methods.httpRequest.call(instance, { url: "file:///etc/passwd" })).rejects.toThrow(/http\(s\)/);
    await expect(methods.httpRequest.call(instance, { url: "https://app.example.test", body: "a" })).rejects.toThrow(/body/);
  });

  it("refuses URLs that are not this workspace's deployed apps", async () => {
    const fetch = vi.fn();
    const instance = binding({ secureFetchBinding: () => ({ fetch }), workspaceAppHostIndex: appHosts });
    await expect(methods.httpRequest.call(instance, { url: "https://example.com/" })).rejects.toThrow(/web_fetch/);
    await expect(methods.httpRequest.call(instance, { url: "http://169.254.169.254/latest" })).rejects.toThrow(/deployed apps/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("capability tool helpers", () => {
  it("decodes generated image data URLs", () => {
    const decoded = decodeImageDataUrl(`data:image/jpg;base64,${PNG_BASE64}`);
    expect(decoded.mimeType).toBe("image/jpeg");
    expect(decoded.bytes.byteLength).toBeGreaterThan(0);
    expect(() => decodeImageDataUrl("https://example.test/a.png")).toThrow(/data URL/);
  });

  it("names generated images after the requested path", () => {
    expect(generatedImagePath("outputs/hero.png", 0, "image/png")).toBe("outputs/hero.png");
    expect(generatedImagePath("outputs/hero.png", 1, "image/jpeg")).toBe("outputs/hero-2.jpg");
    expect(generatedImagePath("outputs/a.b/hero", 0, "image/webp")).toBe("outputs/a.b/hero.webp");
  });

  it("caps buffered response bytes and base64 output", async () => {
    const text = await serializeHttpToolResponse(new Response("0123456789"), {
      requestedUrl: "https://x.test",
      format: "text",
      maxCharacters: 100,
      maxBytes: 4,
    });
    expect(text).toMatchObject({ body: "0123", bodyBytes: 4, truncated: true, url: "https://x.test" });
    const base64 = await serializeHttpToolResponse(new Response(new Uint8Array([1, 2, 3, 4, 5, 6])), {
      requestedUrl: "https://x.test",
      format: "base64",
      maxCharacters: 4,
      maxBytes: 100,
    });
    expect(base64).toMatchObject({ body: "AQID", bodyBytes: 6, truncated: true, encoding: "base64" });
  });
});

describe("report_automation_outcome", () => {
  it("needs a thread", async () => {
    const instance = binding({ ctx: { props: { ...PROPS, threadId: undefined } } });
    await expect(methods.reportAutomationOutcome.call(instance, { status: "success", summary: "x" })).rejects.toThrow(/thread scope/);
  });
});

describe("destructive confirmations for the agent runtime", () => {
  function deleteAppBinding(props: Record<string, unknown> = {}) {
    const deleteAppDeployment = vi.fn(async () => {});
    const askUserQuestion = vi.fn(async () => ({}));
    const instance = binding({
      ctx: { props: { ...PROPS, ...props } },
      deleteAppDeployment,
      askUserQuestion,
    });
    Object.defineProperty(instance, "orgStub", {
      value: { getWorkerScript: vi.fn(async () => ({ script_name: "shop", workspace_id: "ws1" })) },
    });
    return { instance, deleteAppDeployment, askUserQuestion };
  }
  type Describe = (this: unknown, name: string, args: Record<string, unknown>) => Promise<{ question: string } | null>;
  const describeConfirmation = (CodeModeToolsExecutor.prototype as unknown as { describeDestructiveConfirmation: Describe })
    .describeDestructiveConfirmation;

  it("describes the question without deleting or asking in chat", async () => {
    const { instance, deleteAppDeployment, askUserQuestion } = deleteAppBinding();
    const question = await describeConfirmation.call(instance, "delete_app", { script_name: "shop" });
    expect(question).toEqual({ question: expect.stringMatching(/Delete deployed app "shop"/) });
    expect(deleteAppDeployment).not.toHaveBeenCalled();
    expect(askUserQuestion).not.toHaveBeenCalled();
  });

  it("does not delete when nobody confirmed it (called from code)", async () => {
    const { instance, deleteAppDeployment } = deleteAppBinding();
    await expect(methods.deleteApp.call(instance, { script_name: "shop" })).resolves.toMatchObject({ success: false });
    expect(deleteAppDeployment).not.toHaveBeenCalled();
  });

  it("deletes without the chat question once preconfirmed", async () => {
    const { instance, deleteAppDeployment, askUserQuestion } = deleteAppBinding({ preconfirmed: true });
    await expect(methods.deleteApp.call(instance, { script_name: "shop" })).resolves.toMatchObject({ success: true });
    expect(deleteAppDeployment).toHaveBeenCalled();
    expect(askUserQuestion).not.toHaveBeenCalled();
  });
});
