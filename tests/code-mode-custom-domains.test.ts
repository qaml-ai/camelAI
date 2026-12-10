import { beforeEach, expect, it, vi } from 'vitest';
import { CodeModeCustomDomains } from '../workers/main/src/code-mode-custom-domains';
import { refreshOrgCustomDomainHostnamesForAdmin } from '../src/lib/admin-custom-domain.server';

const provider = vi.hoisted(() => ({ createOrRefreshCustomHostname: vi.fn(), deleteCustomHostname: vi.fn(), getCustomHostnameStatus: vi.fn() }));
vi.mock('../workers/main/src/cf-api-proxy', () => provider);

beforeEach(() => { vi.resetAllMocks(); });

function setup(hostname: string | null = 'taken.example.com') {
  const taken = { ok: false, error: 'That hostname is already in use.' };
  const duplicate = { workspace_id: 'ws', app_instance_id: 'instance', script_name: 'first', custom_domain_hostname: hostname, custom_domain_cf_hostname_id: 'shared' };
  const remaining = { ...duplicate, script_name: 'second', custom_domain_hostname: 'other.example.com' };
  const stub = {
    getMember: async () => ({ role: 'owner' }), getInfo: async () => ({ id: 'org' }),
    getWorkerScript: async () => duplicate, listWorkerScriptsByWorkspace: async () => [duplicate, remaining],
    listWorkerScripts: async () => [duplicate], claimWorkerScriptCustomDomain: vi.fn().mockResolvedValue(taken),
    clearWorkerScriptCustomDomain: vi.fn().mockResolvedValue({ script: {}, detached: null }),
    updateWorkerScriptCustomDomain: vi.fn(),
    assignWorkerScriptCustomDomain: vi.fn(), releaseUnassignedCustomDomainClaim: vi.fn().mockResolvedValue(true),
  };
  const env = { CF_ZONE_ID: 'zone', CF_API_TOKEN: 'token', ORG: { idFromName: (id: string) => id, get: () => stub } };
  return { taken, stub, env, tools: new CodeModeCustomDomains({ env, orgStub: stub as never, workspaceId: 'ws', userId: 'admin' }) };
}

it('skips provider calls on a refused tool set or unowned removal', async () => {
  const app = setup();
  expect(await app.tools.set({ app_name: 'first', hostname: 'taken.example.com' })).toEqual({ success: false, error: app.taken.error });
  expect(await app.tools.remove({ app_name: 'first' })).toMatchObject({ success: true });
  expect(provider.createOrRefreshCustomHostname).not.toHaveBeenCalled();
  expect(provider.deleteCustomHostname).not.toHaveBeenCalled();
  expect(app.stub.releaseUnassignedCustomDomainClaim).not.toHaveBeenCalled();
});

it.each(['remove', 'set'] as const)('deletes the detached provider record before releasing it on %s', async intent => {
  const app = setup();
  const detached = { hostname: 'taken.example.com', cf_hostname_id: 'old-cf', nonce: 'removal-1' };
  provider.deleteCustomHostname.mockResolvedValue(true);
  if (intent === 'remove') {
    app.stub.clearWorkerScriptCustomDomain.mockResolvedValue({ script: {}, detached });
    expect(await app.tools.remove({ app_name: 'first' })).toMatchObject({ success: true });
    expect(app.stub.clearWorkerScriptCustomDomain).toHaveBeenCalledExactlyOnceWith('first', {
      hostname: detached.hostname, workspaceId: 'ws', appInstanceId: 'instance',
    });
    expect(app.stub.clearWorkerScriptCustomDomain).toHaveBeenCalledBefore(provider.deleteCustomHostname);
  } else {
    app.stub.claimWorkerScriptCustomDomain.mockResolvedValue({ ok: true });
    provider.createOrRefreshCustomHostname.mockResolvedValue({ id: 'new-cf', status: 'pending', ssl: { status: 'pending' } });
    app.stub.assignWorkerScriptCustomDomain.mockResolvedValue({ script: {}, detached });
    expect(await app.tools.set({ app_name: 'first', hostname: 'new.example.com' })).toMatchObject({ success: true });
    expect(app.stub.assignWorkerScriptCustomDomain).toHaveBeenCalledBefore(provider.deleteCustomHostname);
  }
  expect(provider.deleteCustomHostname).toHaveBeenCalledExactlyOnceWith('zone', 'token', detached.cf_hostname_id);
  expect(app.stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledExactlyOnceWith('first', detached.hostname, detached.nonce);
  expect(provider.deleteCustomHostname).toHaveBeenCalledBefore(app.stub.releaseUnassignedCustomDomainClaim);
});

it.each(['throw', 'null'])('preserves the assigned domain on a failed switch (%s)', async failure => {
  const app = setup();
  const hostname = 'new.example.com';
  app.stub.claimWorkerScriptCustomDomain.mockResolvedValue({ ok: true });
  if (failure === 'throw') provider.createOrRefreshCustomHostname.mockRejectedValue(new Error('offline'));
  else provider.createOrRefreshCustomHostname.mockResolvedValue(null);
  expect(await app.tools.set({ app_name: 'first', hostname })).toEqual({
    success: false, error: failure === 'throw' ? 'offline' : 'Failed to create or locate Cloudflare custom hostname',
  });
  expect(app.stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledExactlyOnceWith('first', hostname);
  expect(app.stub.updateWorkerScriptCustomDomain).not.toHaveBeenCalled();
  expect(app.stub.assignWorkerScriptCustomDomain).not.toHaveBeenCalled();
  expect(provider.deleteCustomHostname).not.toHaveBeenCalled();
});

it.each([null, 'new.example.com'])('records a provisioning failure with previous hostname %s', async previous => {
  const app = setup(previous);
  const hostname = 'new.example.com';
  app.stub.claimWorkerScriptCustomDomain.mockResolvedValue({ ok: true });
  provider.createOrRefreshCustomHostname.mockRejectedValue(new Error('offline'));
  expect(await app.tools.set({ app_name: 'first', hostname })).toEqual({ success: false, error: 'offline' });
  expect(app.stub.updateWorkerScriptCustomDomain).toHaveBeenCalledExactlyOnceWith('first', { hostname, expected_hostname: previous, error: 'offline' });
  expect(app.stub.releaseUnassignedCustomDomainClaim).toHaveBeenCalledExactlyOnceWith('first', hostname);
  expect(app.stub.updateWorkerScriptCustomDomain).toHaveBeenCalledBefore(app.stub.releaseUnassignedCustomDomainClaim);
  expect(provider.deleteCustomHostname).not.toHaveBeenCalled();
});

it('guards status updates in get with each hostname read', async () => {
  const app = setup();
  provider.getCustomHostnameStatus.mockResolvedValue({ id: 'cf', status: 'active', ssl: { status: 'active' } });
  vi.stubGlobal('fetch', async () => Response.json({ Status: 3 }));
  try {
    await app.tools.get();
    for (const [script, hostname] of [['first', 'taken.example.com'], ['second', 'other.example.com']]) {
      expect(app.stub.updateWorkerScriptCustomDomain).toHaveBeenCalledWith(script, expect.objectContaining({ hostname, expected_hostname: hostname }));
    }
  } finally { vi.unstubAllGlobals(); }
});

it('retries the next app after a claim refusal whose diagnostic update also fails', async () => {
  const app = setup();
  app.stub.claimWorkerScriptCustomDomain.mockResolvedValueOnce(app.taken).mockResolvedValueOnce({ ok: true });
  app.stub.updateWorkerScriptCustomDomain.mockImplementationOnce(() => { throw new Error('write failed'); }).mockResolvedValueOnce({});
  provider.createOrRefreshCustomHostname.mockResolvedValue({ id: 'cf', status: 'active', ssl: { status: 'active' } });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await app.tools.retryHostnames()).toMatchObject({ succeeded: 1, retried: 2, errors: [{ app: 'first', error: app.taken.error }] });
    expect(provider.createOrRefreshCustomHostname).toHaveBeenCalledExactlyOnceWith('zone', 'token', 'other.example.com');
    expect(app.stub.updateWorkerScriptCustomDomain).toHaveBeenCalledWith('first', expect.objectContaining({
      expected_hostname: 'taken.example.com', error: app.taken.error,
    }));
    expect(app.stub.updateWorkerScriptCustomDomain).toHaveBeenCalledWith('second', expect.objectContaining({
      expected_hostname: 'other.example.com', cf_hostname_id: 'cf',
    }));
    expect(log).toHaveBeenCalledOnce();
  } finally { log.mockRestore(); }
});

it('reports an admin refresh refusal without provisioning the hostname', async () => {
  const app = setup();
  expect(await refreshOrgCustomDomainHostnamesForAdmin(app.env, 'org')).toMatchObject({
    attempted: 1, refreshed: 0, failed: 1, apps: [{ action: 'failed', error: app.taken.error }],
  });
  expect(provider.createOrRefreshCustomHostname).not.toHaveBeenCalled();
});

it.each(['success', 'provider failure', 'assignment failure'])('guards admin refresh updates on %s', async outcome => {
  const app = setup();
  app.stub.claimWorkerScriptCustomDomain.mockResolvedValue({ ok: true });
  provider.createOrRefreshCustomHostname.mockResolvedValue(outcome === 'provider failure' ? null : { id: 'cf', ssl: { status: 'active' }, status: 'active' });
  app.stub.updateWorkerScriptCustomDomain.mockResolvedValue({});
  if (outcome === 'assignment failure') app.stub.updateWorkerScriptCustomDomain.mockRejectedValueOnce(new Error('failed'));
  await refreshOrgCustomDomainHostnamesForAdmin(app.env, 'org');
  expect(app.stub.updateWorkerScriptCustomDomain).toHaveBeenCalledTimes(outcome === 'assignment failure' ? 2 : 1);
  for (const [name, input] of app.stub.updateWorkerScriptCustomDomain.mock.calls) {
    expect(name).toBe('first');
    expect(input).toMatchObject({ hostname: 'taken.example.com', expected_hostname: 'taken.example.com' });
  }
});
