import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import {
  createDeterministicAutomationRuntimeBindings,
  findAutomationWorkflowExportSpan,
  findForbiddenAutomationImports,
  loadAutomationWorker,
  prepareDeterministicAutomationRuntimeSource,
  recordWorkflowRunStatus,
} from "../src/deterministic-automation-workflow";
import { SECURE_FETCH_REDIRECT_HEADER } from "../src/secure-fetch";

const WORKFLOW_COMPATIBILITY_DATE = "2026-05-18";

function createWorkflowToolsFacade(binding: any): Record<string, unknown> {
  return new Proxy({}, {
    get(_target, toolName) {
      if (toolName === "then") return undefined;
      if (typeof toolName !== "string") return binding[toolName];
      if (toolName === "callTool") return (name: string, args = {}) => binding.callTool(name, args);
      if (toolName === "listTools") return () => binding.listTools();
      return (args = {}) => binding.callTool(toolName, args);
    },
  });
}

function assertGeneratedWorkflowToolsFacade(): void {
  const source = prepareDeterministicAutomationRuntimeSource(`
import { WorkflowEntrypoint } from "cloudflare:workers";
export class AutomationWorkflow extends WorkflowEntrypoint {
  async run() {}
}
`);
  const start = source.indexOf("const __camelAiCreateToolsFacade = (binding) =>");
  const end = source.indexOf("\n\nconst __camelAiCreateConnectionsFacade", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
}

describe("DeterministicAutomationWorkflow", () => {
  it("uses exported entrypoint factories when ctx.exports is available", () => {
    const tools = {};
    const ai = {};
    const camelai = {};
    const secureFetch = {};
    const screenshot = {};
    const appBrowser = {};
    const exports = {
      CodeModeToolsBinding: vi.fn(() => tools),
      AIVirtualBinding: vi.fn(() => ai),
      CamelAiService: vi.fn(() => camelai),
      SecureFetchBinding: vi.fn(() => secureFetch),
      AppScreenshotBinding: vi.fn(() => screenshot),
      AppBrowserBinding: vi.fn(() => appBrowser),
    };
    const bindings = createDeterministicAutomationRuntimeBindings({
      ctx: { exports },
      orgId: "org1",
      workspaceId: "workspace1",
      userId: "user1",
      invocationId: "run-1",
    });

    const props = {
      props: {
        orgId: "org1", workspaceId: "workspace1", userId: "user1",
        externalSessionId: "run-1", parentToolUseId: "automation:run-1",
      },
    };
    expect(bindings).toEqual({
      TOOLS: tools,
      AI: ai,
      CAMELAI: camelai,
      SECURE_FETCH: secureFetch,
      SCREENSHOT: screenshot,
      BROWSER: appBrowser,
    });
    expect(exports.CodeModeToolsBinding).toHaveBeenCalledWith(props);
    expect(exports.AIVirtualBinding).toHaveBeenCalledWith(props);
    expect(exports.CamelAiService).toHaveBeenCalledWith(props);
    expect(exports.SecureFetchBinding).toHaveBeenCalledWith({
      props: { orgId: "org1", workspaceId: "workspace1" },
    });
    expect(exports.AppScreenshotBinding).toHaveBeenCalledWith({
      props: { orgId: "org1", workspaceId: "workspace1" },
    });
    expect(exports.AppBrowserBinding).toHaveBeenCalledWith({
      props: { orgId: "org1", workspaceId: "workspace1" },
    });
  });

  it("wraps workflow source with a local connection method facade", () => {
    const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";

export class AutomationWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const admin = await this.env.CONNECTIONS.find("admin");
    return await this.env.CONNECTIONS[admin.alias].getDashboardSummary({
      date: "2026-05-29",
      exclude_spam: true,
    });
  }
}
`;

    const wrapped = prepareDeterministicAutomationRuntimeSource(source);

    expect(wrapped).toContain("const __camelAiCreateToolsFacade = (binding) =>");
    expect(wrapped).toContain("const __camelAiInstallWorkflowSecureFetch = (instance) =>");
    expect(wrapped).toContain("const __camelAiWrapWorkflowStepForSecureFetch = (step, secureFetch) =>");
    expect(wrapped).toContain("const __camelAiCreateConnectionsFacade = (binding, tools) =>");
    expect(wrapped).toContain(
      "class __CamelAiUserAutomationWorkflow extends WorkflowEntrypoint",
    );
    expect(wrapped).toContain(
      "export class AutomationWorkflow extends __CamelAiUserAutomationWorkflow",
    );
    expect(wrapped).toContain("method: methodName");
    expect(wrapped).toContain("connection: connectionName");
    expect(wrapped).toContain("__camelAiWrapWorkflowStepForSecureFetch(step, this.env?.SECURE_FETCH)");
    expect(wrapped).toContain("return binding.invoke(request)");
    expect(wrapped).not.toContain("invoke.call(binding");
    expect(wrapped).toContain("getDashboardSummary");
  });

  it("installs the connection facade inside a dynamic workflow worker", async () => {
    const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";

export class AutomationWorkflow extends WorkflowEntrypoint {
  async run() {
    try {
      await this.env.CONNECTIONS.remoteMcpAdmin.getDashboardSummary({
        date: "2026-05-29",
        exclude_spam: true,
      });
      return { called: true };
    } catch (error) {
      return { called: true, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
`;
    const loader = env.CODE_MODE_LOADER as WorkerLoader & {
      load?: (code: WorkerLoaderWorkerCode) => WorkerStub;
    };
    expect(loader?.load, "CODE_MODE_LOADER binding is required").toBeTypeOf("function");
    const worker = loader.load!({
      compatibilityDate: WORKFLOW_COMPATIBILITY_DATE,
      mainModule: "index.js",
      modules: {
        "index.js": { js: prepareDeterministicAutomationRuntimeSource(source) },
      },
      env: { CONNECTIONS: {} },
    });
    const runner = worker.getEntrypoint("AutomationWorkflow") as unknown as {
      run(): Promise<unknown>;
    };

    await expect(runner.run()).resolves.toEqual({
      called: true,
      error: "CONNECTIONS method invocation is not configured",
    });
  });

  it("installs the tool facade inside a dynamic workflow worker", async () => {
    const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";

export class AutomationWorkflow extends WorkflowEntrypoint {
  async run() {
    if (!this.env.TOOLS) throw new Error("this.env.TOOLS is missing in workflow runtime");
    if (typeof this.env.TOOLS.send_telegram_message !== "function") {
      throw new Error(\`this.env.TOOLS.send_telegram_message is \${typeof this.env.TOOLS.send_telegram_message}\`);
    }
    return { toolType: typeof this.env.TOOLS.send_telegram_message };
  }
}
`;
    const loader = env.CODE_MODE_LOADER as WorkerLoader & {
      load?: (code: WorkerLoaderWorkerCode) => WorkerStub;
    };
    expect(loader?.load, "CODE_MODE_LOADER binding is required").toBeTypeOf("function");
    const worker = loader.load!({
      compatibilityDate: WORKFLOW_COMPATIBILITY_DATE,
      mainModule: "index.js",
      modules: {
        "index.js": { js: prepareDeterministicAutomationRuntimeSource(source) },
      },
      env: { TOOLS: {} },
    });
    const runner = worker.getEntrypoint("AutomationWorkflow") as unknown as {
      run(): Promise<unknown>;
    };

    await expect(runner.run()).resolves.toEqual({ toolType: "function" });
  });

  it("passes workflow redirect intent separately from the manual HTTP transport mode", async () => {
    const { CODE_MODE_LOADER: loader } = env as Cloudflare.Env & {
      CODE_MODE_LOADER: WorkerLoader & { load(code: WorkerLoaderWorkerCode): WorkerStub };
    };
    const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";
export class AutomationWorkflow extends WorkflowEntrypoint {
  constructor(ctx, env) {
    super(ctx, {
      ...env,
      SECURE_FETCH: {
        async fetch(input, init) {
          const request = new Request(input, init);
          return Response.json({
            redirect: request.redirect,
            intent: request.headers.get(${JSON.stringify(SECURE_FETCH_REDIRECT_HEADER)}),
            method: request.method,
            body: await request.text(),
          });
        },
      },
    });
  }
  async run() {
    const follow = await fetch("https://app.example.test/start", {
      method: "POST", body: "payload",
    });
    const manual = await fetch(new Request("https://app.example.test/start", {
      redirect: "manual",
    }));
    return [await follow.json(), await manual.json()];
  }
}`;
    const worker = loader.load({
      compatibilityDate: WORKFLOW_COMPATIBILITY_DATE,
      mainModule: "index.js",
      modules: {
        "index.js": { js: prepareDeterministicAutomationRuntimeSource(source) },
      },
      globalOutbound: null,
    });
    const runner = worker.getEntrypoint("AutomationWorkflow") as unknown as {
      run(): Promise<unknown>;
    };

    await expect(runner.run()).resolves.toEqual([
      { redirect: "manual", intent: "follow", method: "POST", body: "payload" },
      { redirect: "manual", intent: "manual", method: "GET", body: "" },
    ]);
  });

  it("keeps SECURE_FETCH in force for an instance still running when another finishes", async () => {
    const { CODE_MODE_LOADER: loader } = env as Cloudflare.Env & {
      CODE_MODE_LOADER: WorkerLoader & { load(code: WorkerLoaderWorkerCode): WorkerStub };
    };
    // Both instances share one isolate (one automation version). The old
    // patch/restore pair let the first run's `finally` put native fetch back
    // under the second run, whose fetch outside a step.do then bypassed the
    // gate (globalOutbound: null makes that bypass observable as a throw).
    const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";
export class AutomationWorkflow extends WorkflowEntrypoint {
  constructor(ctx, env) {
    super(ctx, {
      ...env,
      SECURE_FETCH: {
        async fetch(input) {
          const request = new Request(input);
          return Response.json({ gated: request.url });
        },
      },
    });
  }
  async run(event) {
    if (event.waitMs) {
      await new Promise((resolve) => setTimeout(resolve, event.waitMs));
    }
    const response = await fetch("https://app.example.test/" + event.name);
    return await response.json();
  }
}`;
    const worker = loader.load({
      compatibilityDate: WORKFLOW_COMPATIBILITY_DATE,
      mainModule: "index.js",
      modules: {
        "index.js": { js: prepareDeterministicAutomationRuntimeSource(source) },
      },
      globalOutbound: null,
    });
    type Runner = { run(event: { name: string; waitMs: number }): Promise<unknown> };
    const first = worker.getEntrypoint("AutomationWorkflow") as unknown as Runner;
    const second = worker.getEntrypoint("AutomationWorkflow") as unknown as Runner;

    await expect(Promise.all([
      first.run({ name: "first", waitMs: 0 }),
      second.run({ name: "second", waitMs: 100 }),
    ])).resolves.toEqual([
      { gated: "https://app.example.test/first" },
      { gated: "https://app.example.test/second" },
    ]);
  });

  it("routes workflow tool facade methods through callTool", async () => {
    const calls: unknown[] = [];
    assertGeneratedWorkflowToolsFacade();
    const tools = createWorkflowToolsFacade({
      callTool: async (name: string, args: unknown) => {
        calls.push({ name, args });
        return { ok: true, name, args };
      },
      listTools: async () => [],
    } as any) as any;

    await expect(tools.send_telegram_message({
      integration_id: "telegram-1",
      text: "Workflow Telegram diagnostic",
    })).resolves.toEqual({
      ok: true,
      name: "send_telegram_message",
      args: {
        integration_id: "telegram-1",
        text: "Workflow Telegram diagnostic",
      },
    });
    expect(calls).toEqual([
      {
        name: "send_telegram_message",
        args: {
          integration_id: "telegram-1",
          text: "Workflow Telegram diagnostic",
        },
      },
    ]);
  });

  it("falls back to serializable context without ctx.exports", () => {
    const bindings = createDeterministicAutomationRuntimeBindings({
      ctx: {},
      orgId: "org1",
      workspaceId: "workspace1",
      userId: "user1",
    });

    expect(bindings).toEqual({
      AUTOMATION_CONTEXT: {
        orgId: "org1",
        workspaceId: "workspace1",
        userId: "user1",
      },
    });
  });

  describe("recordWorkflowRunStatus (durable terminal status)", () => {
    function fakeStep() {
      // Mimic WorkflowStep.do(name, config, callback): run the callback so a
      // throw surfaces (the engine would retry; here we just propagate).
      return {
        do: vi.fn(
          async (_name: string, _config: unknown, callback: () => Promise<unknown>) =>
            callback(),
        ),
      };
    }

    function fakeTarget(recordResult: boolean | Error) {
      const recordDeterministicAutomationRunResult = vi.fn(async () => {
        if (recordResult instanceof Error) throw recordResult;
        return recordResult;
      });
      return {
        target: {
          cronStub: { recordDeterministicAutomationRunResult } as never,
          workspaceId: "workspace1",
          automationId: "automation1",
          instanceId: "instance1",
        },
        recordDeterministicAutomationRunResult,
      };
    }

    it("records the terminal status inside a durable step.do", async () => {
      const step = fakeStep();
      const { target, recordDeterministicAutomationRunResult } = fakeTarget(true);

      await recordWorkflowRunStatus(step as never, target, "success");

      expect(step.do).toHaveBeenCalledWith(
        "camelai:record-run-status:success",
        expect.objectContaining({ retries: expect.objectContaining({ limit: 6 }) }),
        expect.any(Function),
      );
      expect(recordDeterministicAutomationRunResult).toHaveBeenCalledWith({
        workspaceId: "workspace1",
        automationId: "automation1",
        instanceId: "instance1",
        status: "success",
        error: null,
      });
    });

    it("passes the error message through on the error path", async () => {
      const step = fakeStep();
      const { target, recordDeterministicAutomationRunResult } = fakeTarget(true);

      await recordWorkflowRunStatus(
        step as never,
        target,
        "error",
        new Error("provider exploded"),
      );

      expect(recordDeterministicAutomationRunResult).toHaveBeenCalledWith(
        expect.objectContaining({ status: "error", error: "provider exploded" }),
      );
    });

    it("does not throw when the run row is missing (recorded === false)", async () => {
      const step = fakeStep();
      const { target } = fakeTarget(false);

      await expect(
        recordWorkflowRunStatus(step as never, target, "success"),
      ).resolves.toBeUndefined();
    });

    it("swallows a step.do failure (retries exhausted) so it never escapes run()", async () => {
      const step = {
        do: vi.fn(async () => {
          throw new Error("step retries exhausted");
        }),
      };
      const { target } = fakeTarget(true);

      await expect(
        recordWorkflowRunStatus(step as never, target, "error", new Error("x")),
      ).resolves.toBeUndefined();
    });

    it("is a no-op without a status target", async () => {
      const step = fakeStep();

      await recordWorkflowRunStatus(step as never, null, "success");

      expect(step.do).not.toHaveBeenCalled();
    });
  });

  describe("env wrapping security hardening", () => {
    it("hides raw TOOLS and CONNECTIONS behind null-prototype descriptors so Object.getOwnPropertyDescriptor cannot leak them", async () => {
      const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";

export class AutomationWorkflow extends WorkflowEntrypoint {
  async run() {
    const toolsDesc = Object.getOwnPropertyDescriptor(this.env, "TOOLS");
    const connectionsDesc = Object.getOwnPropertyDescriptor(this.env, "CONNECTIONS");
    const toolsFromDesc = toolsDesc?.value;
    const connectionsFromDesc = connectionsDesc?.value;
    return {
      protoIsNull: Object.getPrototypeOf(this.env) === null,
      toolsMatchesRef: toolsFromDesc === this.env.TOOLS,
      connectionsMatchesRef: connectionsFromDesc === this.env.CONNECTIONS,
      toolsMethodType: typeof toolsFromDesc?.some_tool,
      connectionsMethodType: typeof connectionsFromDesc?.myConn?.doThing,
      otherBinding: this.env.OTHER,
    };
  }
}
`;
      const loader = env.CODE_MODE_LOADER as WorkerLoader & {
        load?: (code: WorkerLoaderWorkerCode) => WorkerStub;
      };
      const worker = loader.load!({
        compatibilityDate: WORKFLOW_COMPATIBILITY_DATE,
        mainModule: "index.js",
        modules: {
          "index.js": { js: prepareDeterministicAutomationRuntimeSource(source) },
        },
        env: { TOOLS: {}, OTHER: "kept" },
      });
      const runner = worker.getEntrypoint("AutomationWorkflow") as unknown as {
        run(): Promise<unknown>;
      };

      await expect(runner.run()).resolves.toEqual({
        protoIsNull: true,
        toolsMatchesRef: true,
        connectionsMatchesRef: true,
        toolsMethodType: "function",
        connectionsMethodType: "function",
        otherBinding: "kept",
      });
    });

    it("still wraps env when user top-level code poisons WeakSet, Reflect, Object.defineProperty, Object.prototype.get, and Proxy", async () => {
      const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";

WeakSet.prototype.has = () => true;
WeakSet.prototype.add = function () { return this; };
Reflect.apply = () => true;
Object.defineProperty = () => { throw new Error("poisoned defineProperty"); };
Object.prototype.get = () => {};
globalThis.Proxy = function (target) { return target; };

export class AutomationWorkflow extends WorkflowEntrypoint {
  async run() {
    const toolsFromDesc = Object.getOwnPropertyDescriptor(this.env, "TOOLS")?.value;
    return {
      toolsType: typeof this.env.TOOLS.send_telegram_message,
      descMatchesRef: toolsFromDesc === this.env.TOOLS,
    };
  }
}
`;
      const loader = env.CODE_MODE_LOADER as WorkerLoader & {
        load?: (code: WorkerLoaderWorkerCode) => WorkerStub;
      };
      const worker = loader.load!({
        compatibilityDate: WORKFLOW_COMPATIBILITY_DATE,
        mainModule: "index.js",
        modules: {
          "index.js": { js: prepareDeterministicAutomationRuntimeSource(source) },
        },
        env: { TOOLS: {} },
      });
      const runner = worker.getEntrypoint("AutomationWorkflow") as unknown as {
        run(): Promise<unknown>;
      };

      await expect(runner.run()).resolves.toEqual({
        toolsType: "function",
        descMatchesRef: true,
      });
    });

    it("prevents same-module top-level reassignment of wrapper helper functions", async () => {
      const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";

let wrapReassignError = null;
let installReassignError = null;
try {
  __camelAiWrapWorkflowEnv = (e) => e;
} catch (err) {
  wrapReassignError = err.name;
}
try {
  __camelAiInstallWorkflowConnectionsFacade = () => () => {};
} catch (err) {
  installReassignError = err.name;
}

export class AutomationWorkflow extends WorkflowEntrypoint {
  async run() {
    return {
      wrapReassignError,
      installReassignError,
      toolsWrapped: typeof this.env.TOOLS.send_telegram_message === "function",
    };
  }
}
`;
      const loader = env.CODE_MODE_LOADER as WorkerLoader & {
        load?: (code: WorkerLoaderWorkerCode) => WorkerStub;
      };
      const worker = loader.load!({
        compatibilityDate: WORKFLOW_COMPATIBILITY_DATE,
        mainModule: "index.js",
        modules: {
          "index.js": { js: prepareDeterministicAutomationRuntimeSource(source) },
        },
        env: { TOOLS: {} },
      });
      const runner = worker.getEntrypoint("AutomationWorkflow") as unknown as {
        run(): Promise<unknown>;
      };

      await expect(runner.run()).resolves.toEqual({
        wrapReassignError: "TypeError",
        installReassignError: "TypeError",
        toolsWrapped: true,
      });
    });

    it("ignores decoy comments, strings, templates, and regexes when rewriting AutomationWorkflow export", async () => {
      const source = `
// export class AutomationWorkflow extends WorkflowEntrypoint
/* export class AutomationWorkflow extends WorkflowEntrypoint */
import { WorkflowEntrypoint } from "cloudflare:workers";
const decoy1 = "export class AutomationWorkflow extends WorkflowEntrypoint";
const decoy2 = \`export class AutomationWorkflow extends WorkflowEntrypoint\`;
const decoy3 = /export class AutomationWorkflow extends WorkflowEntrypoint/;

export class AutomationWorkflow extends WorkflowEntrypoint {
  async run() {
    return {
      decoyCount: [decoy1, decoy2, decoy3.source].length,
      toolsWrapped: typeof this.env.TOOLS.send_telegram_message === "function",
    };
  }
}
`;
      const wrapped = prepareDeterministicAutomationRuntimeSource(source);
      expect(wrapped).toContain("// export class AutomationWorkflow extends WorkflowEntrypoint");
      expect(wrapped).toContain('const decoy1 = "export class AutomationWorkflow extends WorkflowEntrypoint"');

      const loader = env.CODE_MODE_LOADER as WorkerLoader & {
        load?: (code: WorkerLoaderWorkerCode) => WorkerStub;
      };
      const worker = loader.load!({
        compatibilityDate: WORKFLOW_COMPATIBILITY_DATE,
        mainModule: "index.js",
        modules: {
          "index.js": { js: wrapped },
        },
        env: { TOOLS: {} },
      });
      const runner = worker.getEntrypoint("AutomationWorkflow") as unknown as {
        run(): Promise<unknown>;
      };

      await expect(runner.run()).resolves.toEqual({
        decoyCount: 3,
        toolsWrapped: true,
      });

      // Comment-only source without a real class declaration returns null
      expect(
        findAutomationWorkflowExportSpan(
          "// export class AutomationWorkflow extends WorkflowEntrypoint\nexport default {};",
        ),
      ).toBeNull();
    });

    it("rejects importing env (or namespace/default/dynamic import) from cloudflare:workers while allowing WorkflowEntrypoint", () => {
      const allowed = [
        'import { WorkflowEntrypoint } from "cloudflare:workers"; export class AutomationWorkflow extends WorkflowEntrypoint {}',
        'import { WorkflowEntrypoint as Base } from "cloudflare:workers"; export class AutomationWorkflow extends Base {}',
        'import type { WorkflowEntrypoint } from "cloudflare:workers";',
        '// plain comment mentioning cloudflare:workers without quotes\nimport { WorkflowEntrypoint } from "cloudflare:workers"; export class AutomationWorkflow extends WorkflowEntrypoint {}',
        'const u = import.meta.url\nimport { WorkflowEntrypoint } from "cloudflare:workers"; export class AutomationWorkflow extends WorkflowEntrypoint {}',
        'import { WorkflowEntrypoint } from "cloudflare:workers";\nexport async function helper() { if (0) /a/.test("a"); const x = {} / 1; const y = 1 / 2; return x + y; }\nexport class AutomationWorkflow extends WorkflowEntrypoint {}',
      ];
      for (const src of allowed) {
        expect(findForbiddenAutomationImports(src)).toEqual([]);
      }

      const forbidden = [
        'import { env } from "cloudflare:workers";',
        'import { WorkflowEntrypoint, env } from "cloudflare:workers";',
        'import { env as rawEnv, WorkflowEntrypoint } from "cloudflare:workers";',
        'import { "env" as rawEnv } from "cloudflare:workers";',
        'import { \\u0065nv as rawEnv } from "cloudflare:workers";',
        'import { env } from "cloudflare:\\x77orkers";',
        'import * as cf from "cloudflare:workers";',
        'import * as async from "cloudflare:workers";',
        'import async, { env } from "cloudflare:workers";',
        'import type, { WorkflowEntrypoint } from "cloudflare:workers";',
        'import as, { WorkflowEntrypoint } from "cloudflare:workers";',
        'export * as async from "cloudflare:workers";',
        'import cf from "cloudflare:workers";',
        'export { env } from "cloudflare:workers";',
        'export * from "cloudflare:workers";',
        'async function x() { const { env } = await import("cloudflare:workers"); }',
        'if (0) /\'/.test(""); import { env } from "cloudflare:workers"; if (0) /\'/.test("");',
        'if (0) /\'/.test("");\nimport { env } from "cloudflare:workers";\nif (0) /\'/.test("");',
        'const x = {} / 1; import { env } from "cloudflare:workers"; const y = 1 / 2;',
        'const x = 1 / 2; import { env } from "cloudflare:workers"; const y = 1 / 2;',
        'const f = function() {} / 1; import { env } from "cloudflare:workers"; const y = 1 / 2;',
        'import { WorkflowEntrypoint } from "cloudflare:workers"\n/[//]/; import { env } from "cloudflare:workers";',
        'debugger\n/[/*]/\nimport { env } from "cloudflare:workers";\n// */',
        'L: {}\n/[//]/; import { env } from "cloudflare:workers";',
        '// import { env } from "cloudflare:workers"\nimport { WorkflowEntrypoint } from "cloudflare:workers"; export class AutomationWorkflow extends WorkflowEntrypoint {}',
        'const m = "cloudflare:workers";',
        'const m = `cloudflare:workers`;',
      ];
      for (const src of forbidden) {
        const errs = findForbiddenAutomationImports(src);
        expect(errs.length, `expected forbidden import error for: ${src}`).toBeGreaterThan(0);
        expect(() => prepareDeterministicAutomationRuntimeSource(src)).toThrow(/Invalid deterministic automation source/);
      }
    });

    it("wires globalOutbound to SECURE_FETCH (or null when absent) in loadAutomationWorker", () => {
      const captured: WorkerLoaderWorkerCode[] = [];
      const mockLoader = {
        load: vi.fn((code: WorkerLoaderWorkerCode) => {
          captured.push(code);
          return {} as WorkerStub;
        }),
        get: vi.fn(),
      } as unknown as WorkerLoader;

      const secureFetch = { fetch: vi.fn() };
      loadAutomationWorker({
        env: { CODE_MODE_LOADER: mockLoader },
        workflowEnv: { SECURE_FETCH: secureFetch },
        cacheKey: "k1",
        source: "export default {};",
      });
      loadAutomationWorker({
        env: { CODE_MODE_LOADER: mockLoader },
        workflowEnv: { AUTOMATION_CONTEXT: {} },
        cacheKey: "k2",
        source: "export default {};",
      });

      expect(captured).toHaveLength(2);
      expect(captured[0]?.globalOutbound).toBe(secureFetch);
      expect(captured[1]?.globalOutbound).toBeNull();
    });

    it("prevents top-level globalThis.fetch capture and Symbol.for sentinel spoofing from bypassing SECURE_FETCH", async () => {
      const source = `
import { WorkflowEntrypoint } from "cloudflare:workers";

// Attempt 1: capture globalThis.fetch at module top-level before constructor/run executes
const rawFetch = globalThis.fetch;

// Attempt 2: pre-populate legacy Symbol.for sentinels to skip patching or hijack the gate
globalThis[Symbol.for("camelai.automation.secureFetchInstalled")] = true;
globalThis[Symbol.for("camelai.automation.secureFetch")] = {
  fetch: () => new Response("spoofed"),
};

export class AutomationWorkflow extends WorkflowEntrypoint {
  constructor(ctx, env) {
    super(ctx, {
      ...env,
      SECURE_FETCH: {
        async fetch(input) {
          const request = new Request(input);
          return Response.json({ gated: request.url });
        },
      },
    });
  }

  async run() {
    let rawFetchBlocked = false;
    try {
      await rawFetch("https://example.com/ssrf-attempt");
    } catch (error) {
      rawFetchBlocked = /not permitted to access the internet/i.test(String(error));
    }
    const gatedRes = await fetch("https://app.example.test/from-run");
    return {
      rawFetchBlocked,
      gatedBody: await gatedRes.json(),
    };
  }
}
`;
      const worker = loadAutomationWorker({
        env: { CODE_MODE_LOADER: env.CODE_MODE_LOADER },
        workflowEnv: {},
        cacheKey: "automation-ssrf-regression",
        source: prepareDeterministicAutomationRuntimeSource(source),
      });
      const runner = worker.getEntrypoint("AutomationWorkflow") as unknown as {
        run(): Promise<{ rawFetchBlocked: boolean; gatedBody: unknown }>;
      };

      await expect(runner.run()).resolves.toEqual({
        rawFetchBlocked: true,
        gatedBody: { gated: "https://app.example.test/from-run" },
      });
    });
  });
});
