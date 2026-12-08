import { beforeEach, describe, expect, it, vi } from "vitest";
import { mintDoRpcCapability } from "@/lib/do-rpc-capability";

// Regression: the apps route used to build its own AuthEnv without
// DO_RPC_CAPABILITY_KEY, so the now capability-gated
// OrgDO.setWorkerScriptPublic threw and every public/private toggle failed.

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  RpcTarget: class {},
  env: {},
  waitUntil: () => {},
}));
// Keep the route's unrelated server-only dependencies out of jsdom.
vi.mock("@/lib/deployed-app-delete.server", () => ({ deleteDeployedAppRuntime: vi.fn() }));
vi.mock("@/lib/chat-do.server", () => ({ getThread: vi.fn(), setThreadPreviewAppVisibility: vi.fn() }));
vi.mock("@/lib/custom-domain.server", () => ({ refreshWorkerScriptCustomDomainStates: vi.fn() }));
vi.mock("@/lib/app-url.server", () => ({ getAppUrlContext: vi.fn() }));
vi.mock("@/lib/user-profiles.server", () => ({ loadUserProfileSummaries: vi.fn() }));
vi.mock("../workers/main/src/dynamic-usage-analytics", () => ({ queryDynamicAppUsage: vi.fn() }));
vi.mock("../workers/main/src/dynamic-worker-registry", () => ({ orgBillingToQuotaTier: vi.fn() }));

const requireAuthContextMock = vi.fn();
const getEnvMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requireAuthContext: requireAuthContextMock,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

const { action } = await import("@/routes/_app.apps");

const CAPABILITY_KEY = "apps-route-test-capability-key";

describe("apps route setAppPublic action", () => {
  const orgStub = {
    getWorkerScript: vi.fn(),
    setWorkerScriptPublic: vi.fn(),
  };
  const env = {
    DO_RPC_CAPABILITY_KEY: CAPABILITY_KEY,
    USER: {},
    SIGNUP: {},
    WORKSPACE: {},
    SESSIONS: {},
    EMAIL_TO_USER: {},
    APP_KV: {},
    TOKEN_SIGNING_SECRET: "secret",
    ORG: {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => orgStub),
    },
  };

  function submit(isPublic: boolean) {
    const body = new FormData();
    body.set("intent", "setAppPublic");
    body.set("scriptName", "my-app");
    body.set("isPublic", String(isPublic));
    return action({
      request: new Request("https://camelai.test/apps", { method: "POST", body }),
      context: {},
      params: {},
    } as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    getEnvMock.mockReturnValue(env);
    requireAuthContextMock.mockResolvedValue({
      user: { id: "user-1" },
      currentOrg: { id: "org-1" },
      currentWorkspace: { id: "ws-1" },
      workspaces: [{ id: "ws-1", access_level: "full" }],
    });
    orgStub.getWorkerScript.mockResolvedValue({ script_name: "my-app", workspace_id: "ws-1" });
    orgStub.setWorkerScriptPublic.mockResolvedValue({ script_name: "my-app", is_public: true });
  });

  it("toggles visibility with a valid OrgDO.setWorkerScriptPublic capability", async () => {
    await expect(submit(true)).resolves.toEqual({ success: true });
    expect(orgStub.setWorkerScriptPublic).toHaveBeenCalledWith(
      "my-app",
      true,
      "user-1",
      await mintDoRpcCapability({ DO_RPC_CAPABILITY_KEY: CAPABILITY_KEY }, "OrgDO.setWorkerScriptPublic"),
    );

    await expect(submit(false)).resolves.toEqual({ success: true });
    expect(orgStub.setWorkerScriptPublic).toHaveBeenLastCalledWith(
      "my-app",
      false,
      "user-1",
      expect.any(String),
    );
  });

  it("fails loudly (not with a silent toggle) when the capability key is missing", async () => {
    getEnvMock.mockReturnValue({ ...env, DO_RPC_CAPABILITY_KEY: undefined });
    await expect(submit(true)).resolves.toEqual({
      error: expect.stringContaining("DO_RPC_CAPABILITY_KEY is not configured"),
    });
    expect(orgStub.setWorkerScriptPublic).not.toHaveBeenCalled();
  });
});
