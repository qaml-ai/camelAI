import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import Dispatcher from '../../dispatcher/src/index';
import { CUSTOM_DOMAIN_CONFIRMATION_TTL_MS, resolveCustomDomainRoute } from '../../dispatcher/src/custom-domain-route';
import type { OrgDO } from '../src/identity/org-do';
import { createOrg, createUser, type TestEnv } from './test-helpers';

type Confirmation = OrgDO['confirmCustomDomainRoute'];

function setup(mode?: string, status: Awaited<ReturnType<Confirmation>>['status'] = 'owned', slug = 'alpha') {
  const hostname = crypto.randomUUID() + '.example.test';
  const mapping = { org_id: 'a', org_slug: 'alpha', script_name: 'reports', dispatch_script_name: 'reports--alpha' };
  const scriptRecord: { app_instance_id?: string; missing?: boolean; unreadable?: boolean } = {};
  const confirm = vi.fn<Confirmation>().mockResolvedValue({ status, org_slug: slug });
  const fetch = vi.fn(async () => new Response('app response'));
  const env = {
    CF_ACCOUNT_ID: 'selfhost', CUSTOM_DOMAIN_REGISTRY_MODE: mode, SKIP_AUTH: 'true',
    TOKEN_SIGNING_SECRET: 'test-custom-domain-signing-secret',
    APP_KV: { get: async (key: string) => key === 'custom_domain_host:' + hostname ? JSON.stringify(mapping)
      : key === 'script:' + mapping.dispatch_script_name ? (scriptRecord.unreadable ? '{' : scriptRecord.missing ? null
        : JSON.stringify({ ...mapping, app_instance_id: scriptRecord.app_instance_id, is_public: true })) : null },
    ORG: { idFromName: (id: string) => id, get: () => ({ confirmCustomDomainRoute: confirm, getWorkerScript: async () => ({ is_public: true }) }) },
    SELFHOST_APP_RUNNER: { idFromName: (id: string) => id, get: () => ({ fetch }) },
  };
  const ctx = createExecutionContext();
  const dispatcher = new Dispatcher(ctx, env as never);
  const request = (entry: 'fetch' | 'fetchWorkspaceApp' = 'fetch') => dispatcher[entry](new Request('https://' + hostname));
  const resolve = (options?: Parameters<typeof resolveCustomDomainRoute>[3]) => resolveCustomDomainRoute(env as never, hostname, ctx, options);
  const finishRefresh = () => waitOnExecutionContext(ctx);
  return { request, resolve, finishRefresh, fetch, confirm, env, hostname, mapping, scriptRecord };
}

async function registeredApp(provisioned: boolean) {
  const app = setup('enforce');
  const bindings = env as unknown as TestEnv;
  const { userId } = await createUser(bindings, crypto.randomUUID() + '@example.test', 'password123', 'Owner');
  const { org, defaultWorkspaceId } = await createOrg(bindings, 'Dispatcher domain', userId);
  const stub = bindings.ORG.get(bindings.ORG.idFromName(org.id));
  const row = await stub.registerWorkerScript('reports', defaultWorkspaceId, userId);
  await stub.assignWorkerScriptCustomDomain('reports', { hostname: app.hostname, cf_hostname_id: provisioned ? 'cf' : null });
  Object.assign(app.mapping, {
    org_id: org.id, org_slug: org.slug, dispatch_script_name: 'reports--' + org.slug,
    workspace_id: row.workspace_id, app_instance_id: row.app_instance_id,
  });
  app.confirm.mockImplementation((...args) => stub.confirmCustomDomainRoute(...args));
  return app;
}

describe('dispatcher custom hostname ownership', () => {
  it.each([undefined, 'legacy'])('answers an unreadable app record with 503 and never dispatches (%s)', async mode => {
    const app = setup(mode);
    app.scriptRecord.unreadable = true;
    for (const entry of ['fetch', 'fetchWorkspaceApp'] as const) expect((await app.request(entry)).status).toBe(503);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it('lets a self-host runner resolve an app with no registry record on trusted fetches only', async () => {
    const app = setup('legacy');
    app.scriptRecord.missing = true;
    expect((await app.request('fetchWorkspaceApp')).status).toBe(200);
    expect((await app.request('fetch')).status).toBe(404);
    expect(app.fetch).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'legacy'])('dispatches owned hostnames in %s mode', async mode => {
    const app = setup(mode);
    expect(await (await app.request()).text()).toBe('app response');
    expect(app.confirm).toHaveBeenCalledExactlyOnceWith(app.hostname, 'reports', { workspaceId: null, appInstanceId: null });
    expect(app.fetch).toHaveBeenCalledOnce();
  });

  it.each([false, true])('refuses a replacement script instance with a cached confirmation = %s', async cached => {
    const app = setup();
    Object.assign(app.mapping, { app_instance_id: 'original' });
    if (cached) expect((await app.resolve()).kind).toBe('route');
    app.scriptRecord.app_instance_id = 'replacement';
    expect((await app.request()).status).toBe(404);
    expect(await app.resolve()).toEqual({ kind: 'refused', reason: 'instance_mismatch' });
    expect(app.confirm).toHaveBeenCalledOnce();
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])('checks the confirmed row instance for a mapping without one (cached = %s)', async cached => {
    const app = setup();
    // A pre-registry mapping names no instance; OrgDO confirmed a legacy row (no instance).
    app.confirm.mockResolvedValue({ status: 'owned', org_slug: 'alpha', app_instance_id: null });
    if (cached) expect((await app.resolve()).kind).toBe('route');
    app.scriptRecord.app_instance_id = 'replacement';
    expect(await app.resolve()).toEqual({ kind: 'refused', reason: 'instance_mismatch' });
    expect(app.confirm).toHaveBeenCalledOnce();
    expect(app.fetch).not.toHaveBeenCalled();
    const fresh = setup();
    fresh.confirm.mockResolvedValue({ status: 'owned', org_slug: 'alpha', app_instance_id: 'current' });
    fresh.scriptRecord.app_instance_id = 'current';
    expect((await fresh.request()).status).toBe(200);
  });

  it('serves when an older main worker does not report the row instance', async () => {
    const app = setup();
    app.scriptRecord.app_instance_id = 'current';
    expect((await app.request()).status).toBe(200);
    expect(app.fetch).toHaveBeenCalledOnce();
  });

  it('checks the script instance before serving a legacy route', async () => {
    const app = setup('legacy', 'unregistered');
    Object.assign(app.mapping, { app_instance_id: 'original' });
    app.scriptRecord.app_instance_id = 'replacement';
    expect((await app.request()).status).toBe(404);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  for (const mode of ['enforce', 'legacy']) {
    it.each(['mismatch', 'not_configured'] as const)('refuses %s in ' + mode + ' on both entry points', async status => {
      const app = setup(mode, status);
      if (mode === 'legacy') {
        expect((await app.resolve()).kind).toBe('route');
        await app.finishRefresh();
      }
      for (const entry of ['fetch', 'fetchWorkspaceApp'] as const) {
        const response = await app.request(entry);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'Not found' });
      }
      expect(app.fetch).not.toHaveBeenCalled();
      expect(app.confirm).toHaveBeenCalledOnce();
    });
    it('requires consistent dispatch name and org slug in ' + mode, async () => {
      const app = setup(mode, 'owned', 'wrong');
      if (mode === 'legacy') {
        expect((await app.resolve()).kind).toBe('route');
        await app.finishRefresh();
      }
      expect((await app.request()).status).toBe(404);
      expect(await app.resolve()).toEqual({ kind: 'refused', reason: 'slug_mismatch' });
      app.mapping.dispatch_script_name = 'other--alpha';
      expect((await app.request()).status).toBe(404);
      expect(app.confirm).toHaveBeenCalledOnce();
      expect(app.fetch).not.toHaveBeenCalled();
    });
  }

  it.each(['workspace_id', 'app_instance_id'])('checks a changed mapping %s even with a cached confirmation', async field => {
    const app = await registeredApp(true);
    expect((await app.request()).status).toBe(200);
    expect((await app.request()).status).toBe(200);
    expect(app.confirm).toHaveBeenCalledOnce();
    Object.assign(app.mapping, { [field]: 'replacement' });
    expect((await app.request()).status).toBe(404);
    expect(app.confirm).toHaveBeenCalledTimes(2);
    expect(app.fetch).toHaveBeenCalledTimes(2);
  });

  it('serves an inactive claim with a mapping only in legacy mode, including on cache hits', async () => {
    const app = await registeredApp(false);
    expect((await app.request()).status).toBe(404);
    app.env.CUSTOM_DOMAIN_REGISTRY_MODE = 'legacy';
    expect((await app.request()).status).toBe(200);
    app.env.CUSTOM_DOMAIN_REGISTRY_MODE = 'enforce';
    expect(await app.resolve()).toEqual({ kind: 'refused', reason: 'inactive' });
    expect(app.confirm).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'legacy'])('handles an unregistered assignment or missing org id in %s', async mode => {
    const app = setup(mode, 'unregistered');
    expect((await app.request()).status).toBe(mode ? 200 : 404);
    app.mapping.org_id = '';
    expect((await app.request()).status).toBe(mode ? 200 : 404);
    expect(app.fetch).toHaveBeenCalledTimes(mode ? 2 : 0);
    expect(app.confirm).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'legacy'])('handles a failed confirmation in %s', async mode => {
    const app = setup(mode);
    app.confirm.mockRejectedValue(new Error('unavailable'));
    const res = await app.request();
    expect(res.status).toBe(mode ? 200 : 503);
    if (!mode) {
      expect(res.headers.get('Retry-After')).toBe('5');
      expect(await res.json()).toEqual({ error: 'Temporarily unavailable' });
    }
    expect(app.fetch).toHaveBeenCalledTimes(mode ? 1 : 0);
  });

  it('serves a legacy miss while confirmation is still pending', async () => {
    const app = setup('legacy');
    const pending = Promise.withResolvers<Awaited<ReturnType<Confirmation>>>();
    app.confirm.mockReturnValue(pending.promise);
    try {
      const res = await app.request();
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('app response');
      expect(app.confirm).toHaveBeenCalledOnce();
    } finally {
      pending.resolve({ status: 'mismatch', org_slug: 'alpha' });
      await app.finishRefresh();
    }
    expect((await app.request()).status).toBe(404);
    expect(app.confirm).toHaveBeenCalledOnce();
  }, 1_000);

  it('waits for confirmation on an enforce miss and refuses an unregistered route', async () => {
    const app = setup('enforce');
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Awaited<ReturnType<Confirmation>>>();
    app.confirm.mockImplementation(() => { started.resolve(); return pending.promise; });
    const request = app.request();
    await started.promise;
    expect(app.fetch).not.toHaveBeenCalled();
    pending.resolve({ status: 'unregistered', org_slug: 'alpha' });
    expect((await request).status).toBe(404);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each(['fetch', 'fetch with auth', 'fetchWorkspaceApp'] as const)('dispatches the checked script record through %s', async entry => {
    const app = setup();
    if (entry === 'fetch with auth') app.env.SKIP_AUTH = 'false';
    const original = app.env.APP_KV.get;
    let reads = 0;
    app.env.APP_KV.get = async key => {
      if (key.startsWith('script:') && ++reads > 1) return JSON.stringify({ app_instance_id: 'replacement', usage_guard_status: 'suspended' });
      return original(key);
    };
    expect((await app.request(entry === 'fetch with auth' ? 'fetch' : entry)).status).toBe(200);
    expect(app.fetch).toHaveBeenCalledOnce();
    expect(reads).toBe(1);
  });

  it('returns 404 through fetch for a missing script record after a single read', async () => {
    const app = setup();
    const original = app.env.APP_KV.get;
    const get = vi.spyOn(app.env.APP_KV, 'get').mockImplementation(key => key.startsWith('script:') ? Promise.resolve(null) : original(key));
    const response = await app.request('fetch');
    expect(response.status).toBe(404);
    expect(get.mock.calls.filter(([key]) => key.startsWith('script:'))).toHaveLength(1);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each(['fetch', 'fetchWorkspaceApp'] as const)('answers an unreadable script record on %s with 503 after one read', async entry => {
    const app = setup();
    const original = app.env.APP_KV.get;
    let reads = 0;
    app.env.APP_KV.get = async key => {
      if (key.startsWith('script:')) {
        reads++;
        throw new Error('script read failed');
      }
      return original(key);
    };
    expect((await app.request(entry)).status).toBe(503);
    expect(reads).toBe(1);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it('refreshes a near-expiry refusal in the background while applying the cached decision', async () => {
    const app = setup('enforce', 'mismatch');
    const start = Date.now();
    const now = () => start + CUSTOM_DOMAIN_CONFIRMATION_TTL_MS - 2_999;
    expect(await app.resolve({ now: () => start })).toEqual({ kind: 'refused', reason: 'mismatch' });
    const pending = Promise.withResolvers<Awaited<ReturnType<Confirmation>>>();
    app.confirm.mockReturnValue(pending.promise);
    try {
      expect(await app.resolve({ now })).toEqual({ kind: 'refused', reason: 'mismatch' });
      expect(app.confirm).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve({ status: 'owned', org_slug: 'alpha' });
      await app.finishRefresh();
    }
    expect((await app.resolve({ now })).kind).toBe('route');
    expect(app.confirm).toHaveBeenCalledTimes(2);
  }, 1_000);

  it('rechecks signed confirmations at expiry and enforces mode changes on a cached unregistered result', async () => {
    const app = setup('legacy', 'unregistered');
    app.confirm.mockResolvedValue({ status: 'unregistered', org_slug: null });
    const start = Date.now();
    const resolve = (age: number) => app.resolve({ now: () => start + age });
    expect((await resolve(0)).kind).toBe('route');
    await app.finishRefresh();
    expect((await resolve(0)).kind).toBe('route');
    app.env.CUSTOM_DOMAIN_REGISTRY_MODE = 'enforce';
    expect((await resolve(CUSTOM_DOMAIN_CONFIRMATION_TTL_MS - 3_000)).kind).toBe('refused');
    expect(app.confirm).toHaveBeenCalledOnce();
    app.confirm.mockResolvedValue({ status: 'owned', org_slug: 'alpha' });
    expect((await resolve(CUSTOM_DOMAIN_CONFIRMATION_TTL_MS)).kind).toBe('route');
    expect(app.confirm).toHaveBeenCalledTimes(2);
  });
});
