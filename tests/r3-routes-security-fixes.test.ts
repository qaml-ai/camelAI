import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptCredentials } from "@/lib/integration-crypto";
import { APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS } from "../workers/main/src/app-public-access";

const requireAuthContextMock = vi.fn();
const requireOrgAdminMock = vi.fn();
const getSessionMock = vi.fn();
const getEnvMock = vi.fn();
const getActiveOrgMemberMock = vi.fn();
const getSsoConfigMock = vi.fn();
const getWorkerScriptMock = vi.fn();
const getWorkspaceAccessContextMock = vi.fn();
const r2GetMock = vi.fn();
const setWorkerScriptPublicMock = vi.fn();
const deleteWorkerScriptMock = vi.fn();
const deleteDeployedAppRuntimeMock = vi.fn();
const listWorkerScriptsMock = vi.fn();
const getLlmProviderConfigMock = vi.fn();
const setLlmProviderConfigMock = vi.fn();
const notifyByokChangedMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requireAuthContext: requireAuthContextMock,
  requireOrgAdmin: requireOrgAdminMock,
  requirePathOrgSession: async (...args: unknown[]) => ({ user_id: (await requireOrgAdminMock(...args)).user.id }),
  getSession: getSessionMock,
  getAuthEnv: (env: unknown) => env,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/auth-do", () => ({
  getWorkspaceAccessContext: getWorkspaceAccessContextMock,
  getWorkerScript: getWorkerScriptMock,
  setWorkerScriptPublic: setWorkerScriptPublicMock,
  deleteWorkerScript: deleteWorkerScriptMock,
}));

vi.mock("@/lib/deployed-app-delete.server", () => ({
  deleteDeployedAppRuntime: deleteDeployedAppRuntimeMock,
}));

vi.mock("@/lib/chat-do.server", () => ({
  getThread: vi.fn(),
  setThreadPreviewAppVisibility: vi.fn(),
}));

vi.mock("@/lib/custom-domain.server", () => ({
  refreshWorkerScriptCustomDomainStates: vi.fn(
    async (_env: unknown, _orgId: string, scripts: unknown[]) => scripts,
  ),
}));

vi.mock("@/lib/app-url.server", () => ({
  getAppUrlContext: vi.fn(() => "camelai.test"),
}));

vi.mock("@/lib/user-profiles.server", () => ({
  loadUserProfileSummaries: vi.fn(async () => new Map()),
}));

vi.mock("@/components/pages/apps/apps-client", () => ({
  default: () => null,
}));

vi.mock("@/components/pages/apps/apps-loading", () => ({
  AppsLoadingSkeleton: () => null,
}));

vi.mock("@/components/no-workspaces-error", () => ({
  NoWorkspacesError: () => null,
}));

vi.mock("@/lib/selfhost-ai-provider", () => ({
  getSelfhostAiProviderPublicConfig: vi.fn(() => null),
  getSelfhostAiProviderStatus: vi.fn(() => ({ configured: false, valid: true })),
}));

vi.mock("@/lib/wait-until", () => ({
  waitUntil: vi.fn(),
}));

vi.mock("@/lib/openai-subscription.server", () => ({
  pollOpenAiDeviceAuthorization: vi.fn(),
  startOpenAiDeviceAuthorization: vi.fn(),
}));

const appsRoute = await import("@/routes/_app.apps");
const llmProviderRoute = await import("@/routes/api/orgs.$id.llm-provider");
const appPreviewRoute = await import("@/routes/api/apps.$scriptName.preview");

const SECRET_KEY = "a".repeat(64);

function makeFormRequest(url: string, fields: Record<string, string>): Request {
  const formData = new FormData();
  formData.set("scopeOrgId", "org_1");
  formData.set("scopeWorkspaceId", "ws_full");
  for (const [key, value] of Object.entries(fields)) {
    formData.set(key, value);
  }
  return new Request(url, { method: "POST", body: formData });
}

describe("Bug 1: _app.apps cross-workspace authorization", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const orgStub = {
      listWorkerScripts: listWorkerScriptsMock,
      getSsoConfig: async () => null,
      getLlmProviderConfig: getLlmProviderConfigMock,
      setLlmProviderConfig: setLlmProviderConfigMock,
      notifyByokChanged: notifyByokChangedMock,
    };
    getEnvMock.mockReturnValue({
      USER: {},
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key",
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => orgStub),
      },
      WORKSPACE: {},
      SESSIONS: {},
      EMAIL_TO_USER: {},
      APP_KV: { get: async () => null },
      TOKEN_SIGNING_SECRET: "secret",
      INTEGRATION_SECRET_KEY: SECRET_KEY,
    });
    requireAuthContextMock.mockResolvedValue({
      user: { id: "user_1", name: "User", email: "user@example.com" },
      currentOrg: {
        id: "org_1",
        slug: "org-1",
        billing_plan: "pro",
        billing_status: "active",
      },
      currentWorkspace: { id: "ws_full", access_level: "full" },
      workspaces: [
        { id: "ws_full", access_level: "full" },
        { id: "ws_viewer", access_level: "viewer" },
      ],
    });
    notifyByokChangedMock.mockResolvedValue(undefined);
  });

  it("filters out inaccessible workspaces when loader uses filter=all-workspaces", async () => {
    listWorkerScriptsMock.mockResolvedValueOnce([
      { script_name: "app-full", workspace_id: "ws_full", created_by: "user_1" },
      { script_name: "app-viewer", workspace_id: "ws_viewer", created_by: "user_1" },
      { script_name: "app-secret", workspace_id: "ws_forbidden", created_by: "user_2" },
      { script_name: "app-orphan", workspace_id: null, created_by: "user_2" },
    ]);

    const data = await appsRoute.loader({
      request: new Request("https://camelai.test/apps?filter=all-workspaces"),
      context: {},
      params: {},
    } as never);

    const apps = await data.apps;
    expect(apps.map((app) => app.script_name)).toEqual(["app-full", "app-viewer"]);
  });

  it.each(["viewer", "full"])("reports visibility edit permission for %s workspace access", async access => {
    const route = await import("@/routes/api/workspaces.$id.apps.$scriptName.visibility");
    getSessionMock.mockResolvedValueOnce({ session: { org_id: "org_1", user_id: "user_1" } });
    getWorkspaceAccessContextMock.mockResolvedValueOnce({ access, orgAccess: "member", workspace: { id: "ws", org_id: "org_1" } });
    getWorkerScriptMock.mockResolvedValueOnce({ script_name: "orders", workspace_id: "ws", is_public: true });
    const response = await route.loader({
      request: new Request("https://camelai.test/api/workspaces/ws/apps/orders/visibility"),
      params: { id: "ws", scriptName: "orders" }, context: {},
    } as never);
    expect(await response.json()).toEqual({ script_name: "orders", is_public: true, can_change: access === "full" });
  });

  it("blocks setAppPublic with 403/404 when caller lacks full workspace access", async () => {
    getWorkerScriptMock.mockResolvedValueOnce(null);
    const notFoundRes = (await appsRoute.action({
      request: makeFormRequest("https://camelai.test/apps", {
        intent: "setAppPublic",
        scriptName: "missing-app",
        isPublic: "true",
      }),
      context: {},
      params: {},
    } as never)) as Response;
    expect(notFoundRes).toBeInstanceOf(Response);
    expect(notFoundRes.status).toBe(404);

    for (const workspaceId of ["ws_forbidden", "ws_viewer", null]) {
      getWorkerScriptMock.mockResolvedValueOnce({
        script_name: "target-app",
        workspace_id: workspaceId,
      });
      const res = (await appsRoute.action({
        request: makeFormRequest("https://camelai.test/apps", {
          intent: "setAppPublic",
          scriptName: "target-app",
          isPublic: "true",
        }),
        context: {},
        params: {},
      } as never)) as Response;
      expect(res).toBeInstanceOf(Response);
      expect(res.status).toBe(403);
    }
    expect(setWorkerScriptPublicMock).not.toHaveBeenCalled();

    getWorkerScriptMock.mockResolvedValueOnce({
      script_name: "allowed-app",
      workspace_id: "ws_full",
      app_instance_id: "authorized-instance",
    });
    setWorkerScriptPublicMock.mockResolvedValueOnce({ script_name: "allowed-app", is_public: true });
    const ok = await appsRoute.action({
      request: makeFormRequest("https://camelai.test/apps", {
        intent: "setAppPublic",
        scriptName: "allowed-app",
        isPublic: "true",
      }),
      context: {},
      params: {},
    } as never);
    expect(ok).toEqual({ success: true, isPublic: true });
    expect(setWorkerScriptPublicMock).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), "org_1", "allowed-app", true, "user_1",
      { workspaceId: "ws_full", appInstanceId: "authorized-instance" },
    );
  });

  function setPrivate() {
    getWorkerScriptMock.mockResolvedValueOnce({ script_name: "allowed-app", workspace_id: "ws_full" });
    return appsRoute.action({
      request: makeFormRequest("https://camelai.test/apps", {
        intent: "setAppPublic", scriptName: "allowed-app", isPublic: "false",
      }),
      context: {}, params: {},
    } as never);
  }

  it("reports private only when all earlier public confirmations have expired", async () => {
    vi.useFakeTimers();
    try {
      setWorkerScriptPublicMock.mockResolvedValueOnce({ script_name: "allowed-app", is_public: false });
      const finished = vi.fn();
      const action = setPrivate().then(finished);
      await vi.advanceTimersByTimeAsync(0);
      expect(setWorkerScriptPublicMock).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(APP_PUBLIC_ACCESS_REVOCATION_SETTLE_MS - 1);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await action;
      expect(finished).toHaveBeenCalledWith({ success: true, isPublic: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns 404 when the app disappears during the update", async () => {
    setWorkerScriptPublicMock.mockResolvedValueOnce(null);
    const response = await setPrivate() as Response;
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "App not found or you do not have permission to update it" });
  });

  it("blocks deleteApp with 403/404 when caller lacks full workspace access", async () => {
    getWorkerScriptMock.mockResolvedValueOnce(null);
    const notFoundRes = (await appsRoute.action({
      request: makeFormRequest("https://camelai.test/apps", {
        intent: "deleteApp",
        scriptName: "missing-app",
      }),
      context: {},
      params: {},
    } as never)) as Response;
    expect(notFoundRes).toBeInstanceOf(Response);
    expect(notFoundRes.status).toBe(404);

    for (const workspaceId of ["ws_forbidden", "ws_viewer", null]) {
      getWorkerScriptMock.mockResolvedValueOnce({
        script_name: "target-app",
        workspace_id: workspaceId,
      });
      const res = (await appsRoute.action({
        request: makeFormRequest("https://camelai.test/apps", {
          intent: "deleteApp",
          scriptName: "target-app",
        }),
        context: {},
        params: {},
      } as never)) as Response;
      expect(res).toBeInstanceOf(Response);
      expect(res.status).toBe(403);
    }
    expect(deleteDeployedAppRuntimeMock).not.toHaveBeenCalled();
    expect(deleteWorkerScriptMock).not.toHaveBeenCalled();

    getWorkerScriptMock.mockResolvedValueOnce({
      script_name: "allowed-app",
      workspace_id: "ws_full",
      app_instance_id: "instance-1",
    });
    deleteWorkerScriptMock.mockResolvedValueOnce(true);
    const ok = await appsRoute.action({
      request: makeFormRequest("https://camelai.test/apps", {
        intent: "deleteApp",
        scriptName: "allowed-app",
      }),
      context: {},
      params: {},
    } as never);
    expect(ok).toEqual({ success: true });
    expect(deleteDeployedAppRuntimeMock).toHaveBeenCalledOnce();
    expect(deleteWorkerScriptMock).toHaveBeenCalledOnce();
    expect(deleteWorkerScriptMock.mock.calls[0][4]).toBe("instance-1");
  });

  it("reports an app replaced during deletion instead of success", async () => {
    getWorkerScriptMock.mockResolvedValueOnce({
      script_name: "allowed-app",
      workspace_id: "ws_full",
      app_instance_id: "instance-1",
    });
    deleteWorkerScriptMock.mockResolvedValueOnce(false);
    const result = await appsRoute.action({
      request: makeFormRequest("https://camelai.test/apps", {
        intent: "deleteApp",
        scriptName: "allowed-app",
      }),
      context: {},
      params: {},
    } as never);
    expect(result).toEqual({ error: "This app changed while it was being deleted. Refresh and try again." });
  });
});

describe("Bug 5: custom LLM provider SSRF validation and redirect safety", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    const orgStub = {
      getLlmProviderConfig: getLlmProviderConfigMock,
      setLlmProviderConfig: setLlmProviderConfigMock,
      notifyByokChanged: notifyByokChangedMock,
    };
    getEnvMock.mockReturnValue({
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key",
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => orgStub),
      },
      INTEGRATION_SECRET_KEY: SECRET_KEY,
    });
    requireOrgAdminMock.mockResolvedValue({
      user: { id: "admin_1" },
      currentOrg: { id: "org_1" },
    });
    getLlmProviderConfigMock.mockResolvedValue(null);
    notifyByokChangedMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it.each([
    "https://169.254.169.254/latest",
    "https://127.0.0.1/v1",
    "https://10.0.0.5/v1",
    "https://localhost/v1",
    "https://metadata.google.internal/v1",
    "http://api.example.com/v1",
    "https://user:pass@api.example.com/v1",
  ])("rejects SSRF/unsafe custom_base_url %s in setProvider", async (badUrl) => {
    const res = await llmProviderRoute.action({
      request: new Request("https://camelai.test/api/orgs/org_1/llm-provider", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          intent: "setProvider",
          provider: "custom",
          api_key: "secret-key",
          custom_name: "Evil",
          custom_base_url: badUrl,
          custom_model_id: "model-1",
          custom_auth_type: "bearer",
          custom_api: "openai-completions",
        }),
      }),
      context: {},
      params: { id: "org_1" },
    } as never);

    expect(res.status).toBe(400);
    expect(setLlmProviderConfigMock).not.toHaveBeenCalled();
  });

  it("blocks redirect to private/metadata IP during custom testProvider", async () => {
    const encrypted = await encryptCredentials({ api_key: "sk-custom" }, SECRET_KEY);
    getLlmProviderConfigMock.mockResolvedValueOnce({
      provider: "custom",
      credentials_encrypted: encrypted,
      config: JSON.stringify({
        custom_name: "Gateway",
        custom_base_url: "https://llm.example.com/v1",
        custom_model_id: "model-1",
        custom_auth_type: "bearer",
        custom_api: "openai-completions",
      }),
    });

    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const res = await llmProviderRoute.action({
      request: new Request("https://camelai.test/api/orgs/org_1/llm-provider", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intent: "testProvider" }),
      }),
      context: {},
      params: { id: "org_1" },
    } as never);

    expect(res.status).toBe(200);
    const payload = (await res.json()) as { success: boolean; message: string };
    expect(payload.success).toBe(false);
    expect(payload.message).toMatch(/HTTPS|private|loopback|link-local/i);
    // Must only make the initial request with redirect: "manual", never dial 169.254.169.254
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });
});

describe("Bug 6: apps.$scriptName.preview workspace access check", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    const orgStub = {
      getInfo: async () => ({ archived: false, slug: "team" }),
      getActiveOrgMember: getActiveOrgMemberMock,
      getSsoConfig: getSsoConfigMock,
      getWorkerScript: getWorkerScriptMock,
      getWorkspaceAccessContext: getWorkspaceAccessContextMock,
    };
    getEnvMock.mockReturnValue({
      USER: {},
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key",
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => orgStub),
      },
      WORKSPACE: {},
      SESSIONS: {},
      EMAIL_TO_USER: {},
      APP_KV: { get: async () => null },
      TOKEN_SIGNING_SECRET: "secret",
      R2_BUCKET: { get: r2GetMock },
    });
    getSessionMock.mockResolvedValue({
      session: { user_id: "user_1", org_id: "org_1" },
    });
    getActiveOrgMemberMock.mockResolvedValue({ role: "member" });
    getSsoConfigMock.mockResolvedValue(null);
  });

  it("refuses to revalidate a private screenshot for an ordinary session when the named org requires SSO", async () => {
    getSsoConfigMock.mockResolvedValue({ enabled: true, require_sso: true });
    const response = await appPreviewRoute.loader({
      request: new Request("https://camelai.test/api/apps/private-app/preview?orgId=other", {
        headers: { "If-None-Match": '"old-preview"' },
      }),
      context: {},
      params: { scriptName: "private-app" },
    } as never);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "org_sso_required" });
    expect(getWorkerScriptMock).not.toHaveBeenCalled();
    expect(r2GetMock).not.toHaveBeenCalled();
  });

  it("reads the explicitly named org and refuses it before script lookup if unavailable", async () => {
    const env = getEnvMock();
    const args = { request: new Request("https://camelai.test/api/apps/app/preview?orgId=other"), context: {}, params: { scriptName: "app" } } as never;
    getWorkerScriptMock.mockResolvedValue(null);
    expect((await appPreviewRoute.loader(args)).status).toBe(404);
    expect(env.ORG.idFromName).toHaveBeenLastCalledWith("other");
    expect(getWorkerScriptMock).toHaveBeenCalledOnce();
    getActiveOrgMemberMock.mockResolvedValueOnce(null);
    expect((await appPreviewRoute.loader(args)).status).toBe(403);
    expect(getWorkerScriptMock).toHaveBeenCalledOnce();
  });

  it("returns 404 for a private app preview when caller has no access to its workspace", async () => {
    getWorkerScriptMock.mockResolvedValueOnce({
      script_name: "private-app",
      workspace_id: "ws_secret",
      is_public: false,
      preview_status: "ready",
      preview_key: "previews/private-app.jpg",
    });
    getWorkspaceAccessContextMock.mockResolvedValueOnce({ access: "none" });

    const res = await appPreviewRoute.loader({
      request: new Request("https://camelai.test/api/apps/private-app/preview"),
      context: {},
      params: { scriptName: "private-app" },
    } as never);

    expect(res.status).toBe(404);
    expect(getWorkspaceAccessContextMock).toHaveBeenCalledWith("ws_secret", "user_1");
    expect(r2GetMock).not.toHaveBeenCalled();
  });

  it("withholds the preview of a private app without a workspace", async () => {
    getWorkerScriptMock.mockResolvedValueOnce({
      workspace_id: "", is_public: false,
      preview_status: "ready", preview_key: "previews/app.jpg",
    });
    getWorkspaceAccessContextMock.mockResolvedValue({ access: "full" });
    const response = await appPreviewRoute.loader({
      request: new Request("https://camelai.test/api/apps/app/preview"), context: {}, params: { scriptName: "app" },
    } as never);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Preview not available" });
    expect(getWorkspaceAccessContextMock).not.toHaveBeenCalled();
    expect(r2GetMock).not.toHaveBeenCalled();
  });

  it.each([200, 304])("keeps an authorized private preview response private on a %i", async (status) => {
    getWorkerScriptMock.mockResolvedValueOnce({
      script_name: "private-app",
      workspace_id: "ws_allowed",
      is_public: false,
      preview_status: "ready",
      preview_key: "previews/private-app.jpg",
    });
    getWorkspaceAccessContextMock.mockResolvedValueOnce({ access: "full" });
    r2GetMock.mockResolvedValueOnce({
      body: "jpeg-bytes",
      size: 10,
      etag: '"etag-1"',
      httpMetadata: { contentType: "image/jpeg", cacheControl: "public, max-age=300" },
    });

    const privateRes = await appPreviewRoute.loader({
      request: new Request("https://camelai.test/api/apps/private-app/preview", {
        headers: status === 304 ? { "If-None-Match": '"etag-1"' } : {},
      }),
      context: {},
      params: { scriptName: "private-app" },
    } as never);
    expect(privateRes.status).toBe(status);
    expect(privateRes.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(privateRes.headers.get("ETag")).toBe('"etag-1"');
    expect(getWorkspaceAccessContextMock).toHaveBeenCalledWith("ws_allowed", "user_1");
  });

  it("serves a public app preview without workspace access", async () => {
    getWorkerScriptMock.mockResolvedValueOnce({
      script_name: "public-app",
      workspace_id: "ws_secret",
      is_public: true,
      preview_status: "ready",
      preview_key: "previews/public-app.jpg",
    });
    r2GetMock.mockResolvedValueOnce({
      body: "jpeg-bytes",
      size: 10,
      etag: '"etag-2"',
      httpMetadata: { contentType: "image/jpeg" },
    });

    const publicRes = await appPreviewRoute.loader({
      request: new Request("https://camelai.test/api/apps/public-app/preview"),
      context: {},
      params: { scriptName: "public-app" },
    } as never);
    expect(publicRes.status).toBe(200);
    expect(publicRes.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(getWorkspaceAccessContextMock).not.toHaveBeenCalled();
  });
});
