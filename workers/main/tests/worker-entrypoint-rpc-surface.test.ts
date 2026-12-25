import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  AlarmMediator,
  CodemodeLoaderProxy,
  QuotaReporter,
  TenantDoRouter,
  UserLogsTail,
  type TenantDoRouterProps,
} from "../../dispatcher/src/dynamic/entrypoints";
import { OutboundGate } from "../../dispatcher/src/dynamic/outbound-gate";
import {
  DynamicAIVirtualBinding,
  DynamicAnalysisAppService,
  DynamicCamelAiService,
  DynamicCamelRunService,
  DynamicConnectionsService,
  DynamicDataProxyService,
  DynamicWarehouseService,
} from "../../dispatcher/src/dynamic/service-proxies";
import { SelfhostDoRouter } from "../../dispatcher/src/index";
import { AIVirtualBinding } from "../src/ai-virtual-binding";
import {
  AnalysisConnectionsGateway,
  AnalysisEgress,
} from "../src/analysis-container";
import { AnalysisAppService, AnalysisService } from "../src/analysis-service";
import { AppBrowserBinding, AppBrowserSession } from "../src/app-browser-binding";
import { AppScreenshotBinding } from "../src/app-screenshot-binding";
import { AssetsVirtualBinding } from "../src/assets-virtual-binding";
import { CamelAiService } from "../src/camelai-service";
import { CamelRunAppService } from "../src/camelrun-app-service";
import { CodeModeToolsBinding } from "../src/code-mode-tools";
import { ConnectionsService } from "../src/connections-service";
import { DataProxyService } from "../src/data-proxy-service";
import { prepareDeterministicAutomationRuntimeSource } from "../src/deterministic-automation-workflow";
import { DynamicServiceBroker } from "../src/dynamic-service-broker";
import { KVVirtualNamespace } from "../src/kv-virtual-namespace";
import { R2VirtualBucket } from "../src/r2-virtual-bucket";
import { SecureFetchBinding } from "../src/secure-fetch-service";
import { WarehouseService } from "../src/warehouse-service";

/**
 * Collect every own string property name on `cls.prototype` and any custom
 * intermediate base classes before `stopProto` (e.g. `WorkerEntrypoint.prototype`).
 * Workers RPC exposes every method and getter along this prototype chain.
 */
function rpcExposedPrototypeNames(
  cls: { prototype: object },
  stopProto: object = WorkerEntrypoint.prototype,
): string[] {
  const names = new Set<string>();
  let current: object | null = cls.prototype;
  while (current && current !== stopProto && current !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(current)) {
      names.add(name);
    }
    current = Object.getPrototypeOf(current);
  }
  return [...names].sort();
}

describe("WorkerEntrypoint RPC prototype surface", () => {
  const expectedSurfaces: Array<{
    name: string;
    cls: { prototype: object };
    expected: string[];
    forbidden?: string[];
  }> = [
    {
      name: "TenantDoRouter",
      cls: TenantDoRouter,
      expected: ["constructor", "fetchObject", "rpcObject"],
      forbidden: ["enforceHopBudget", "resolveCanonicalObjectId", "getSupervisor", "hopCount"],
    },
    {
      name: "AlarmMediator",
      cls: AlarmMediator,
      expected: ["constructor", "deleteAlarm", "getAlarm", "setAlarm"],
      forbidden: ["supervisorStub"],
    },
    {
      name: "QuotaReporter",
      cls: QuotaReporter,
      expected: ["constructor", "reportQuotaTrip"],
    },
    {
      name: "CodemodeLoaderProxy",
      cls: CodemodeLoaderProxy,
      expected: ["constructor", "fetchEntrypoint", "invokeEntrypoint"],
      forbidden: ["spawn"],
    },
    {
      name: "UserLogsTail",
      cls: UserLogsTail,
      expected: ["constructor", "tail"],
    },
    {
      name: "OutboundGate",
      cls: OutboundGate,
      expected: ["constructor", "fetch"],
      forbidden: ["blockedResponse", "requestCount"],
    },
    {
      name: "DynamicAIVirtualBinding",
      cls: DynamicAIVirtualBinding,
      expected: ["constructor", "run"],
      forbidden: ["callBroker", "serviceName"],
    },
    {
      name: "DynamicCamelRunService",
      cls: DynamicCamelRunService,
      expected: ["constructor", "fetch"],
    },
    {
      name: "DynamicCamelAiService",
      cls: DynamicCamelAiService,
      expected: ["constructor", "generateImage", "transcribeAudio"],
      forbidden: ["callBroker", "serviceName"],
    },
    {
      name: "DynamicConnectionsService",
      cls: DynamicConnectionsService,
      expected: [
        "__invoke",
        "constructor",
        "find",
        "get",
        "invoke",
        "list",
        "methods",
        "test",
        "tools",
        "verify",
      ],
      forbidden: ["callBroker", "serviceName"],
    },
    {
      name: "DynamicDataProxyService",
      cls: DynamicDataProxyService,
      expected: ["constructor", "mssqlQuery", "mysqlQuery", "postgresQuery"],
      forbidden: ["callBroker", "serviceName"],
    },
    {
      name: "DynamicAnalysisAppService",
      cls: DynamicAnalysisAppService,
      expected: ["constructor", "listConnections", "runCode"],
      forbidden: ["callBroker", "serviceName"],
    },
    {
      name: "DynamicWarehouseService",
      cls: DynamicWarehouseService,
      expected: ["constructor", "listConnections", "runCode"],
      forbidden: ["callBroker", "serviceName"],
    },
    {
      name: "SelfhostDoRouter",
      cls: SelfhostDoRouter,
      expected: ["constructor", "fetchObject", "rpcObject"],
    },
    {
      name: "CodeModeToolsBinding",
      cls: CodeModeToolsBinding,
      expected: [
        "callTool",
        "callToolEnvelope",
        "constructor",
        "describeDestructiveConfirmation",
        "listTools",
      ],
      forbidden: [
        "orgStub",
        "workspaceStub",
        "cronStub",
        "workspaceFs",
        "piContainerTools",
        "projectBuildSandbox",
        "readR2File",
        "writeR2File",
        "deleteApp",
        "sendEmail",
        "secureFetchBinding",
        "analysisServiceBinding",
      ],
    },
    {
      name: "R2VirtualBucket",
      cls: R2VirtualBucket,
      expected: [
        "abortMultipartUpload",
        "completeMultipartUpload",
        "constructor",
        "createMultipartUpload",
        "delete",
        "get",
        "head",
        "list",
        "put",
        "uploadPart",
      ],
      forbidden: [
        "bucket",
        "workspaceId",
        "bucketName",
        "scopePrefix",
        "scopedKey",
        "unscopedKey",
        "validateKey",
        "toMetadata",
        "toObjectBody",
      ],
    },
    {
      name: "KVVirtualNamespace",
      cls: KVVirtualNamespace,
      expected: [
        "constructor",
        "delete",
        "get",
        "getWithMetadata",
        "list",
        "put",
      ],
      forbidden: ["namespaceId", "scopedKey", "scopedPrefix", "unscopedKey"],
    },
    {
      name: "SecureFetchBinding",
      cls: SecureFetchBinding,
      expected: ["constructor", "fetch"],
      forbidden: ["context", "getHostIndex", "resolveEnv", "hostIndexPromise"],
    },
    {
      name: "AssetsVirtualBinding",
      cls: AssetsVirtualBinding,
      expected: ["constructor", "fetch"],
    },
    {
      name: "AIVirtualBinding",
      cls: AIVirtualBinding,
      expected: ["constructor", "run"],
    },
    {
      name: "CamelRunAppService",
      cls: CamelRunAppService,
      expected: ["constructor", "fetch"],
    },
    {
      name: "CamelAiService",
      cls: CamelAiService,
      expected: ["constructor", "generateImage", "transcribeAudio"],
    },
    {
      name: "DataProxyService",
      cls: DataProxyService,
      expected: ["constructor", "mssqlQuery", "mysqlQuery", "postgresQuery"],
    },
    {
      name: "ConnectionsService",
      cls: ConnectionsService,
      expected: [
        "__invoke",
        "constructor",
        "find",
        "get",
        "invoke",
        "list",
        "methods",
        "test",
        "tools",
        "verify",
      ],
    },
    {
      name: "AnalysisService",
      cls: AnalysisService,
      expected: [
        "addDependency",
        "constructor",
        "exec",
        "listConnections",
        "runCode",
        "runCodeForApps",
        "runNotebook",
        "setSandbox",
      ],
    },
    {
      name: "AnalysisAppService",
      cls: AnalysisAppService,
      expected: ["constructor", "listConnections", "runCode"],
    },
    {
      name: "WarehouseService",
      cls: WarehouseService,
      expected: ["constructor", "listConnections", "runCode"],
    },
    {
      name: "AppScreenshotBinding",
      cls: AppScreenshotBinding,
      expected: ["constructor", "capture"],
      forbidden: ["context"],
    },
    {
      name: "AppBrowserBinding",
      cls: AppBrowserBinding,
      expected: ["constructor", "launch"],
      forbidden: ["context"],
    },
    {
      name: "AnalysisEgress",
      cls: AnalysisEgress,
      expected: ["constructor", "fetch"],
    },
    {
      name: "AnalysisConnectionsGateway",
      cls: AnalysisConnectionsGateway,
      expected: ["constructor", "fetch"],
    },
    {
      name: "DynamicServiceBroker",
      cls: DynamicServiceBroker,
      // verifyAppAgentToolCall only checks a camelRun tool token against the app and org the
      // dispatcher resolved from its registry; it reads nothing but camelRun's public keys.
      expected: [
        "constructor",
        "invoke",
        // Capability-gated. Returns only a boolean, never inventory contents or credentials.
        "isImportedObjectAbsent",
        "resolveLegacyIntegrationEnvVars",
        "verifyAppAgentToolCall",
      ],
    },
  ];

  for (const entry of expectedSurfaces) {
    it(`${entry.name} exposes ONLY its intended public RPC prototype surface`, () => {
      const actual = rpcExposedPrototypeNames(entry.cls);
      expect(actual).toEqual([...entry.expected].sort());
      for (const forbidden of entry.forbidden ?? []) {
        expect(actual).not.toContain(forbidden);
      }
    });
  }

  it("AppBrowserSession (RpcTarget) exposes ONLY its intended public methods and no raw browser/page fields", () => {
    const actual = rpcExposedPrototypeNames(AppBrowserSession, RpcTarget.prototype);
    expect(actual).toEqual([
      "click",
      "close",
      "constructor",
      "content",
      "count",
      "disconnect",
      "evaluate",
      "exists",
      "fill",
      "getAttribute",
      "goto",
      "hasText",
      "hover",
      "logs",
      "press",
      "screenshot",
      "select",
      "sessionId",
      "textContent",
      "title",
      "type",
      "url",
      "waitForFunction",
      "waitForSelector",
      "waitForText",
      "waitForTimeout",
    ]);
    for (const forbidden of [
      "attachLogListeners",
      "pushLog",
      "ensureOpen",
      "run",
      "waitForSelectorInternal",
      "resolveTarget",
      "closeInternal",
    ]) {
      expect(actual).not.toContain(forbidden);
    }

    const fakePage = {
      on: vi.fn(),
      close: vi.fn(async () => {}),
    };
    const fakeBrowser = {
      close: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
    };
    const session = new AppBrowserSession({
      browser: fakeBrowser as never,
      page: fakePage as never,
      baseUrl: new URL("https://demo.camelai.app/"),
      hostIndex: { hostnames: new Set(["demo.camelai.app"]) } as never,
      logContext: {},
    });
    try {
      expect(Object.getOwnPropertyNames(session)).toEqual([]);
      expect((session as unknown as Record<string, unknown>).browser).toBeUndefined();
      expect((session as unknown as Record<string, unknown>).page).toBeUndefined();
    } finally {
      void session.close();
    }
  });
});

describe("TenantDoRouter fail-closed scope and class allowlist", () => {
  function makeRouter(props: Partial<TenantDoRouterProps> | undefined) {
    const supervisorFetch = vi.fn(async () => new Response("ok", { status: 200 }));
    const supervisorRpcCall = vi.fn(async () => ({ ok: true, value: "rpc-ok" }));
    const router = Object.create(TenantDoRouter.prototype, {
      ctx: { value: { props, waitUntil: vi.fn() } },
      env: {
        value: {
          APP_KV: { get: vi.fn(async () => null) },
          TENANT_DO_SUPERVISOR: {
            idFromName: (name: string) => name,
            get: () => ({ fetch: supervisorFetch, rpcCall: supervisorRpcCall }),
          },
        },
      },
    }) as TenantDoRouter;
    return { router, supervisorFetch, supervisorRpcCall };
  }

  it("fails closed when dispatchScriptName is missing or blank", async () => {
    for (const props of [undefined, {}, { dispatchScriptName: "" }, { dispatchScriptName: "   " }]) {
      const { router, supervisorFetch, supervisorRpcCall } = makeRouter(props as TenantDoRouterProps);
      const res = await router.fetchObject("victim-app", "Counter", "id-1", new Request("https://do.internal/"));
      expect(res.status).toBe(403);
      await expect(
        router.rpcObject("victim-app", "Counter", "id-1", "ping", []),
      ).rejects.toThrow("Cross-app Durable Object RPC access denied");
      expect(supervisorFetch).not.toHaveBeenCalled();
      expect(supervisorRpcCall).not.toHaveBeenCalled();
    }
  });

  it("rejects invalid class identifiers on fetchObject and rpcObject", async () => {
    const { router, supervisorFetch, supervisorRpcCall } = makeRouter({
      dispatchScriptName: "my-app",
      orgId: "org-1",
    });
    for (const badClass of ["", "../Other", "Counter:Evil", "123Invalid", "Foo Bar"]) {
      const res = await router.fetchObject("my-app", badClass, "id-1", new Request("https://do.internal/"));
      expect(res.status).toBe(400);
      await expect(
        router.rpcObject("my-app", badClass, "id-1", "ping", []),
      ).rejects.toThrow(/Invalid Durable Object class name/);
    }
    expect(supervisorFetch).not.toHaveBeenCalled();
    expect(supervisorRpcCall).not.toHaveBeenCalled();
  });

  it("enforces props.classNames allowlist when provided", async () => {
    const { router, supervisorFetch, supervisorRpcCall } = makeRouter({
      dispatchScriptName: "my-app",
      orgId: "org-1",
      classNames: ["AllowedDO"],
    });
    const deniedRes = await router.fetchObject(
      "my-app",
      "ForbiddenDO",
      "id-1",
      new Request("https://do.internal/"),
    );
    expect(deniedRes.status).toBe(403);
    await expect(
      router.rpcObject("my-app", "ForbiddenDO", "id-1", "ping", []),
    ).rejects.toThrow("Forbidden Durable Object class");
    expect(supervisorFetch).not.toHaveBeenCalled();
    expect(supervisorRpcCall).not.toHaveBeenCalled();

    const okRes = await router.fetchObject(
      "my-app",
      "AllowedDO",
      "id-1",
      new Request("https://do.internal/"),
    );
    expect(okRes.status).toBe(200);
    await expect(
      router.rpcObject("my-app", "AllowedDO", "id-1", "ping", []),
    ).resolves.toBe("rpc-ok");
    expect(supervisorFetch).toHaveBeenCalledTimes(1);
    expect(supervisorRpcCall).toHaveBeenCalledTimes(1);
  });
});

describe("AutomationWorkflow constructor env wrapping", () => {
  it("wraps env BEFORE the user workflow constructor runs so raw env.TOOLS cannot be captured", async () => {
    const userSource = `
import { WorkflowEntrypoint } from "cloudflare:workers";

export class AutomationWorkflow extends WorkflowEntrypoint {
  constructor(ctx, env) {
    super(ctx, env);
    this.capturedTools = env.TOOLS;
    this.capturedSameRef = env === this.env;
  }

  async run() {
    const toolsFromCtor = this.capturedTools;
    const toolsFromRun = this.env.TOOLS;
    return {
      capturedSameRef: this.capturedSameRef,
      sameFacadeInCtorAndRun: toolsFromCtor === toolsFromRun,
      secretCallResult: await toolsFromCtor.secretInternalMethod({ probe: true }),
      echoResult: await toolsFromCtor.echo({ value: 42 }),
    };
  }
}
`;
    const wrapped = prepareDeterministicAutomationRuntimeSource(userSource);
    expect(wrapped).toContain("constructor(ctx, env)");
    expect(wrapped).toContain("super(ctx, __camelAiWrapWorkflowEnv(env));");

    const executableSource = wrapped
      .replace(/^import\s+\{[^}]*\}\s+from\s+["']cloudflare:workers["'];?\s*$/m, "")
      .replace(/export\s+class\s+AutomationWorkflow/g, "class AutomationWorkflow");
    const factory = new Function(
      "WorkflowEntrypoint",
      `${executableSource}\nreturn AutomationWorkflow;`,
    );
    class FakeWorkflowEntrypoint {
      ctx: unknown;
      env: unknown;
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx;
        this.env = env;
      }
    }
    const CompiledWorkflow = factory(FakeWorkflowEntrypoint) as new (
      ctx: unknown,
      env: unknown,
    ) => { run(event: unknown, step: unknown): Promise<Record<string, unknown>> };

    const rawTools = {
      callTool: vi.fn(async (name: string, args: unknown) => ({ viaCallTool: true, name, args })),
      secretInternalMethod: vi.fn(() => "LEAKED"),
    };
    const instance = new CompiledWorkflow({}, { TOOLS: rawTools });
    const result = await instance.run({}, {});

    expect(result).toEqual({
      capturedSameRef: true,
      sameFacadeInCtorAndRun: true,
      secretCallResult: { viaCallTool: true, name: "secretInternalMethod", args: { probe: true } },
      echoResult: { viaCallTool: true, name: "echo", args: { value: 42 } },
    });
    expect(rawTools.secretInternalMethod).not.toHaveBeenCalled();
    expect(rawTools.callTool).toHaveBeenCalledWith("secretInternalMethod", { probe: true });
    expect(rawTools.callTool).toHaveBeenCalledWith("echo", { value: 42 });
  });
});
