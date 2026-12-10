import { beforeEach, describe, expect, it, vi } from "vitest";

const requirePathOrgSessionMock = vi.fn();
const getEnvMock = vi.fn();
const listWorkerScriptsMock = vi.fn();
const getWorkerScriptMock = vi.fn();
const listUserWorkspacesMock = vi.fn();

vi.mock("@/lib/auth.server", () => ({
  requirePathOrgSession: requirePathOrgSessionMock,
}));

vi.mock("@/lib/cloudflare.server", () => ({
  getEnv: getEnvMock,
}));

vi.mock("@/lib/auth-do", () => ({
  getWorkerScript: getWorkerScriptMock,
  listUserWorkspaces: listUserWorkspacesMock,
}));

vi.mock("../workers/main/src/cf-api-proxy", () => ({
  createOrRefreshCustomHostname: vi.fn(),
  deleteCustomHostname: vi.fn(),
}));

const { loader } = await import("@/routes/api/orgs.$id.custom-domain");

describe("GET /api/orgs/:id/custom-domain workspace scoping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const orgStub = {
      listWorkerScripts: listWorkerScriptsMock,
    };
    getEnvMock.mockReturnValue({
      USER: {},
      ORG: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => orgStub),
      },
      WORKSPACE: {},
      SESSIONS: {},
      EMAIL_TO_USER: {},
      APP_KV: {},
      TOKEN_SIGNING_SECRET: "secret",
    });
    requirePathOrgSessionMock.mockResolvedValue({ user_id: "user_1" });
    listUserWorkspacesMock.mockResolvedValue([
      { id: "ws_full", access_level: "full" },
      { id: "ws_read", access_level: "read" },
      { id: "ws_none", access_level: "none" },
    ]);
  });

  it("filters custom domains to scripts in the caller's accessible workspaces", async () => {
    listWorkerScriptsMock.mockResolvedValueOnce([
      {
        script_name: "app-full",
        workspace_id: "ws_full",
        custom_domain_hostname: "full.example.com",
        custom_domain_status: "active",
        custom_domain_ssl_status: "active",
        custom_domain_error: null,
      },
      {
        script_name: "app-read",
        workspace_id: "ws_read",
        custom_domain_hostname: "read.example.com",
        custom_domain_status: "pending",
        custom_domain_ssl_status: "initializing",
        custom_domain_error: null,
      },
      {
        script_name: "app-none",
        workspace_id: "ws_none",
        custom_domain_hostname: "none.example.com",
        custom_domain_status: "active",
        custom_domain_ssl_status: "active",
        custom_domain_error: null,
      },
      {
        script_name: "app-restricted",
        workspace_id: "ws_other",
        custom_domain_hostname: "secret.example.com",
        custom_domain_status: "active",
        custom_domain_ssl_status: "active",
        custom_domain_error: null,
      },
      {
        script_name: "app-orphan",
        workspace_id: null,
        custom_domain_hostname: "orphan.example.com",
        custom_domain_status: "active",
        custom_domain_ssl_status: "active",
        custom_domain_error: null,
      },
      {
        script_name: "app-no-domain",
        workspace_id: "ws_full",
        custom_domain_hostname: null,
        custom_domain_status: null,
        custom_domain_ssl_status: null,
        custom_domain_error: null,
      },
    ]);

    const res = await loader({
      request: new Request("https://camelai.test/api/orgs/org_1/custom-domain"),
      context: {},
      params: { id: "org_1" },
    } as never);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { domains: Array<{ script_name: string; hostname: string }> };
    expect(body.domains.map((d) => d.script_name)).toEqual(["app-full", "app-read"]);
    expect(body.domains.map((d) => d.hostname)).toEqual(["full.example.com", "read.example.com"]);
  });

  it("propagates an org-entry denial before listing domains", async () => {
    requirePathOrgSessionMock.mockRejectedValueOnce(new Response(null, { status: 403 }));
    await expect(loader({
      request: new Request("https://camelai.test/api/orgs/org_2/custom-domain"),
      context: {},
      params: { id: "org_2" },
    } as never)).rejects.toMatchObject({ status: 403 });
    expect(listWorkerScriptsMock).not.toHaveBeenCalled();
  });
});

const provider = await import('../workers/main/src/cf-api-proxy');
const { action } = await import('@/routes/api/orgs.$id.custom-domain');

describe('custom domain provider lifecycle', () => {
  const stub = {
    claimWorkerScriptCustomDomain: vi.fn(), assignWorkerScriptCustomDomain: vi.fn(),
    clearWorkerScriptCustomDomain: vi.fn(), updateWorkerScriptCustomDomain: vi.fn(),
    releaseUnassignedCustomDomainClaim: vi.fn(),
  };
  const old = { hostname: 'old.example.com', cf_hostname_id: 'old-cf', nonce: 'removal-1' };
  function submit(intent: string) {
    return action({
      request: new Request('https://local.test', {
        method: 'POST', body: new URLSearchParams({ intent, scriptName: 'demo', hostname: 'New.Example.Com.' }),
      }),
      context: {}, params: { id: 'org' },
    } as never);
  }
  beforeEach(() => {
    vi.resetAllMocks();
    getEnvMock.mockReturnValue({
      ORG: { idFromName: (id: string) => id, get: () => stub }, CF_ZONE_ID: 'zone', CF_API_TOKEN: 'token',
    });
    getWorkerScriptMock.mockResolvedValue({ workspace_id: 'ws', app_instance_id: 'instance',
      custom_domain_hostname: old.hostname, custom_domain_cf_hostname_id: old.cf_hostname_id });
    stub.claimWorkerScriptCustomDomain.mockResolvedValue({ ok: true });
    stub.releaseUnassignedCustomDomainClaim.mockResolvedValue(true);
    vi.mocked(provider.createOrRefreshCustomHostname).mockResolvedValue({
      id: 'new-cf', status: 'pending', ssl: { status: 'pending' },
    } as never);
    vi.mocked(provider.deleteCustomHostname).mockResolvedValue(true);
  });

  it.each([
    ['taken', 'That hostname is already in use.'],
    ['pending_removal', 'That hostname is still being removed. Try again in a few minutes.'],
  ])('returns 409 for %s before provisioning', async (code, error) => {
    stub.claimWorkerScriptCustomDomain.mockResolvedValue({ ok: false, code, error });
    const res = await submit('set');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error });
    expect(stub.claimWorkerScriptCustomDomain).toHaveBeenCalledWith('demo', 'new.example.com');
    expect(provider.createOrRefreshCustomHostname).not.toHaveBeenCalled();
    expect(stub.assignWorkerScriptCustomDomain).not.toHaveBeenCalled();
  });

  it.each([true, false])('deletes the provider record only for a detached hostname (%s)', async detached => {
    stub.clearWorkerScriptCustomDomain.mockResolvedValue({ script: {}, detached: detached ? old : null });
    expect((await submit('remove')).status).toBe(200);
    expect(stub.clearWorkerScriptCustomDomain).toHaveBeenCalledExactlyOnceWith('demo', {
      hostname: old.hostname, workspaceId: 'ws', appInstanceId: 'instance',
    });
    expect(provider.deleteCustomHostname).toHaveBeenCalledTimes(detached ? 1 : 0);
    expect(stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledTimes(detached ? 1 : 0);
    if (detached) {
      expect(provider.deleteCustomHostname).toHaveBeenCalledWith('zone', 'token', 'old-cf');
      expect(stub.clearWorkerScriptCustomDomain).toHaveBeenCalledBefore(vi.mocked(provider.deleteCustomHostname));
      expect(stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledWith('demo', old.hostname, old.nonce);
      expect(vi.mocked(provider.deleteCustomHostname)).toHaveBeenCalledBefore(stub.releaseUnassignedCustomDomainClaim);
    }
  });

  it.each([['old-cf', 1], ['new-cf', 0], [null, 0], [undefined, 0]] as const)('switches with detached provider id %s', async (id, calls) => {
    stub.assignWorkerScriptCustomDomain.mockResolvedValue({ script: { custom_domain_hostname: 'new.example.com' },
      detached: id !== undefined ? { ...old, cf_hostname_id: id } : null });
    expect((await submit('set')).status).toBe(200);
    expect(stub.claimWorkerScriptCustomDomain).toHaveBeenCalledBefore(vi.mocked(provider.createOrRefreshCustomHostname));
    expect(stub.assignWorkerScriptCustomDomain).toHaveBeenCalledOnce();
    expect(provider.deleteCustomHostname).toHaveBeenCalledTimes(calls);
    if (id !== undefined) expect(stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledExactlyOnceWith('demo', old.hostname, old.nonce);
    else expect(stub.releaseUnassignedCustomDomainClaim).not.toHaveBeenCalled();
    if (calls) {
      expect(provider.deleteCustomHostname).toHaveBeenCalledWith('zone', 'token', 'old-cf');
      expect(vi.mocked(provider.deleteCustomHostname)).toHaveBeenCalledBefore(stub.releaseUnassignedCustomDomainClaim);
    }
  });

  it('holds the claim through a pending deletion and logs both cleanup failures', async () => {
    stub.clearWorkerScriptCustomDomain.mockResolvedValue({ script: {}, detached: old });
    stub.releaseUnassignedCustomDomainClaim.mockRejectedValue(new Error('registry offline'));
    const started = Promise.withResolvers<void>();
    const deletion = Promise.withResolvers<boolean>();
    vi.mocked(provider.deleteCustomHostname).mockImplementation(() => {
      started.resolve();
      return deletion.promise;
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const removal = submit('remove');
      await started.promise;
      expect(stub.releaseUnassignedCustomDomainClaim).not.toHaveBeenCalled();
      deletion.reject(new Error('provider offline'));
      expect((await removal).status).toBe(200);
      expect(stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledExactlyOnceWith('demo', old.hostname, old.nonce);
      expect(log).toHaveBeenCalledTimes(2);
    } finally { log.mockRestore(); }
  });

  it.each(['throw', 'null'])('preserves the current assignment when switch provisioning fails (%s)', async failure => {
    if (failure === 'throw') vi.mocked(provider.createOrRefreshCustomHostname).mockRejectedValue(new Error('offline'));
    else vi.mocked(provider.createOrRefreshCustomHostname).mockResolvedValue(null);
    const res = await submit('set');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: failure === 'throw' ? 'offline' : 'Failed to create or locate Cloudflare custom hostname' });
    expect(stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledExactlyOnceWith('demo', 'new.example.com');
    expect(stub.assignWorkerScriptCustomDomain).not.toHaveBeenCalled();
    expect(stub.updateWorkerScriptCustomDomain).not.toHaveBeenCalled();
    expect(provider.deleteCustomHostname).not.toHaveBeenCalled();
  });

  it.each([null, 'new.example.com'])('records a provider failure with previous hostname %s', async previous => {
    getWorkerScriptMock.mockResolvedValue({ custom_domain_hostname: previous });
    vi.mocked(provider.createOrRefreshCustomHostname).mockRejectedValue(new Error('offline'));
    expect((await submit('set')).status).toBe(502);
    expect(stub.updateWorkerScriptCustomDomain).toHaveBeenCalledExactlyOnceWith('demo', {
      hostname: 'new.example.com', expected_hostname: previous, error: 'offline', updated_at: expect.any(Number),
    });
    expect(stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledExactlyOnceWith('demo', 'new.example.com');
    expect(stub.updateWorkerScriptCustomDomain).toHaveBeenCalledBefore(stub.releaseUnassignedCustomDomainClaim);
    expect(provider.deleteCustomHostname).not.toHaveBeenCalled();
  });

  it('returns 409 when the hostname is taken between claim and assignment', async () => {
    stub.assignWorkerScriptCustomDomain.mockRejectedValue(new Error('That hostname is already in use.'));
    const res = await submit('set');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'That hostname is already in use.' });
    expect(provider.deleteCustomHostname).not.toHaveBeenCalled();
  });
});
