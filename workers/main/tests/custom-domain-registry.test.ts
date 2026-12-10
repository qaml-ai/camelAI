import { env, runInDurableObject } from 'cloudflare:test';
import { assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { CUSTOM_DOMAIN_PENDING_DELETE_MS, CUSTOM_DOMAIN_RELEASE_HOLD_MS, CUSTOM_DOMAIN_STALE_CLAIM_GRACE_MS, CustomDomainHostDO, customDomainHostStub, type CustomDomainOwner } from '../src/custom-domain-registry';
import { OrgDO } from '../src/identity/org-do';
import { fetchAdminApiWithValidatedAuth } from '../src/routes/admin';
import type { Env } from '../src/types';
import { createOrg, createUser, type TestEnv } from './test-helpers';

const bindings = env as unknown as Env;
const tests = env as unknown as TestEnv;
let hostname: string;
let key: string;
beforeEach(() => {
  hostname = crypto.randomUUID() + '.example.test';
  key = 'custom_domain_host:' + hostname;
});
const owner: CustomDomainOwner = { orgId: 'a', workspaceId: 'ws', scriptName: 'app', appInstanceId: null };
const other = { ...owner, orgId: 'b' };
const route = { orgSlug: 'alpha', dispatchScriptName: 'app--alpha', cfHostnameId: 'cf-id' };
const registry = () => customDomainHostStub(bindings, hostname);
const mapping = () => bindings.APP_KV.get(key, 'json');

function ageClaim() {
  return runInDurableObject(registry(), (host, state) => {
    const old = Date.now() - CUSTOM_DOMAIN_STALE_CLAIM_GRACE_MS;
    state.storage.kv.put('record', { ...host.getRecord()!, claimedAt: old, touchedAt: old });
  });
}

describe('CustomDomainHostDO', () => {
  it('serializes concurrent first claims and upgrades a matching legacy instance once', async () => {
    const host = registry();
    const [first, second] = await Promise.all([host.claim(hostname, owner), host.claim(hostname, other)]);
    assert(first.ok);
    expect(second).toEqual({ ok: false, reason: 'taken' });
    expect(await host.claim(hostname, owner)).toEqual({ ok: true, record: { ...first.record, touchedAt: expect.any(Number) } });
    const identified = { ...owner, appInstanceId: 'instance' };
    expect(await host.claim(hostname, identified)).toMatchObject({ ok: true, record: identified });
    expect(await host.claim(hostname, owner)).toEqual({ ok: false, reason: 'taken' });
    expect(await host.activate(hostname, identified, route)).toBe(true);
    const before = await mapping();
    expect(before).toEqual({ org_id: 'a', workspace_id: 'ws', script_name: 'app', org_slug: 'alpha', dispatch_script_name: 'app--alpha', app_instance_id: 'instance' });
    expect(await host.release(hostname, other)).toBe('not_owner');
    expect(await host.activate(hostname, other, route)).toBe(false);
    expect(await host.getRecord()).toMatchObject({ ...identified, cfHostnameId: 'cf-id', activatedAt: expect.any(Number) });
    expect(await mapping()).toEqual(before);
    expect(await host.release(hostname, identified)).toBe('released');
    expect(await mapping()).toBeNull();
    expect(await host.getRecord()).toBeNull();
    expect(await host.claim(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    expect(await host.seed(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    expect(await host.claim(hostname, identified)).toMatchObject({ ok: true, record: identified });
    await runInDurableObject(host, (_, state) => { expect(state.storage.kv.get('hold')).toBeUndefined(); });
  });

  it.each(['claim', 'activate', 'deactivate'] as const)('renews the grace period on %s for an old claim', async operation => {
    const host = registry();
    await host.claim(hostname, owner);
    await ageClaim();
    const old = (await host.getRecord())!.claimedAt;
    if (operation === 'activate') expect(await host.activate(hostname, owner, route)).toBe(true);
    else if (operation === 'deactivate') expect(await host.deactivate(hostname, owner)).toEqual({ status: 'deactivated', nonce: expect.any(String) });
    else expect((await host.claim(hostname, owner)).ok).toBe(true);
    expect(await host.claim(hostname, other)).toEqual({ ok: false, reason: operation === 'deactivate' ? 'pending_removal' : 'taken' });
    const record = await host.getRecord();
    expect(record?.claimedAt).toBe(old);
    expect(record!.touchedAt).toBeGreaterThan(old);
  });

  it('deactivates only the owner and retains its claim and provider ID', async () => {
    const host = registry();
    await host.claim(hostname, owner);
    await host.activate(hostname, owner, route);
    const before = await mapping();
    expect(await host.deactivate(hostname, other)).toEqual({ status: 'not_owner' });
    expect(await mapping()).toEqual(before);
    const result = await host.deactivate(hostname, owner);
    assert(result.status === 'deactivated');
    expect(await mapping()).toBeNull();
    const record = await host.getRecord();
    expect(record).toMatchObject({ ...owner, activatedAt: null, cfHostnameId: route.cfHostnameId,
      pendingDelete: { nonce: result.nonce, since: expect.any(Number) } });
    for (const claimant of [owner, other]) {
      expect(await host.claim(hostname, claimant)).toEqual({ ok: false, reason: 'pending_removal' });
      expect(await host.seed(hostname, claimant)).toEqual({ ok: false, reason: 'pending_removal' });
      expect(await host.activate(hostname, claimant, route)).toBe(false);
    }
    expect(await host.release(hostname, owner, 'wrong')).toBe('not_owner');
    expect(await host.release(hostname, other, result.nonce)).toBe('not_owner');
    expect(await host.getRecord()).toEqual(record);
    expect(await mapping()).toBeNull();
    expect(await host.release(hostname, owner, result.nonce)).toBe('released');
    expect(await host.release(hostname, owner, result.nonce)).toBe('not_owner');
  });

  it.each(['claim', 'seed', 'activate'] as const)('allows %s after a pending deletion expires and fences the old release', async operation => {
    const host = registry();
    await host.claim(hostname, owner);
    const result = await host.deactivate(hostname, owner);
    assert(result.status === 'deactivated');
    await runInDurableObject(host, (instance, state) => {
      state.storage.kv.put('record', { ...instance.getRecord(), pendingDelete: {
        nonce: result.nonce, since: Date.now() - CUSTOM_DOMAIN_PENDING_DELETE_MS,
      } });
    });
    if (operation === 'activate') expect(await host.activate(hostname, owner, route)).toBe(true);
    else expect(await host[operation](hostname, owner)).toMatchObject({ ok: true });
    const record = await host.getRecord();
    expect(record).toMatchObject(owner);
    expect(record?.pendingDelete).toBeUndefined();
    expect(await host.release(hostname, owner, result.nonce)).toBe('not_owner');
    expect(await host.getRecord()).toEqual(record);
  });

  it('adopts only an owned legacy mapping on deactivate and honors the release hold', async () => {
    const host = registry();
    expect(await host.deactivate(hostname, owner)).toEqual({ status: 'unclaimed' });
    const legacy = { org_id: owner.orgId, org_slug: 'alpha', script_name: owner.scriptName };
    await bindings.APP_KV.put(key, JSON.stringify(legacy));
    expect(await host.deactivate(hostname, other)).toEqual({ status: 'not_owner' });
    expect(await mapping()).toEqual(legacy);
    expect(await host.getRecord()).toBeNull();
    expect(await host.deactivate(hostname, owner)).toEqual({ status: 'deactivated', nonce: expect.any(String) });
    expect(await host.getRecord()).toMatchObject({ ...owner, hostname, activatedAt: null, touchedAt: expect.any(Number) });
    expect(await mapping()).toBeNull();
    expect(await host.release(hostname, owner)).toBe('released');
    await bindings.APP_KV.put(key, JSON.stringify({ ...legacy, org_id: other.orgId }));
    expect(await host.deactivate(hostname, other)).toEqual({ status: 'not_owner' });
    expect(await host.getRecord()).toBeNull();
    expect(await mapping()).toMatchObject({ org_id: other.orgId });
  });

  it('lets the same org move a just-released hostname to another of its apps', async () => {
    const host = registry();
    expect((await host.claim(hostname, owner)).ok).toBe(true);
    expect(await host.release(hostname, owner)).toBe('released');
    expect(await host.claim(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    const sibling = { ...owner, workspaceId: 'ws-2', scriptName: 'other-app' };
    expect(await host.claim(hostname, sibling)).toMatchObject({ ok: true, record: sibling });
  });

  it('protects legacy mappings during claim and release, and allows a single admin seed', async () => {
    const host = registry();
    const app = await registerApp('Legacy owner');
    await legacyRow(app);
    const other = { ...owner, orgId: app.org.id, scriptName: app.script.script_name };
    const legacy = { org_id: other.orgId, org_slug: app.org.slug, script_name: other.scriptName };
    await bindings.APP_KV.put(key, JSON.stringify(legacy));
    expect(await host.claim(hostname, owner)).toEqual({ ok: false, reason: 'taken' });
    expect(await host.release(hostname, owner)).toBe('not_owner');
    expect(await host.getRecord()).toBeNull();
    expect(await mapping()).toEqual(legacy);
    expect(await host.release(hostname, other)).toBe('released');
    expect(await host.release(hostname, other)).toBe('unclaimed');
    expect(await host.claim(hostname, owner)).toEqual({ ok: false, reason: 'taken' });
    expect(await host.seed(hostname, owner)).toEqual({ ok: false, reason: 'taken' });
    await runInDurableObject(host, (_, state) => {
      expect(state.storage.kv.get('hold')).toMatchObject({ owner: other, releasedAt: expect.any(Number) });
      state.storage.kv.put('hold', { owner: other, releasedAt: Date.now() - CUSTOM_DOMAIN_RELEASE_HOLD_MS });
    });
    await bindings.APP_KV.put(key, JSON.stringify(legacy));
    expect(await host.seed(hostname, owner)).toMatchObject({ ok: true, record: owner });
    expect(await host.seed(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    expect(await mapping()).toEqual(legacy);
  });

  it('preserves an unrelated legacy mapping during stale recovery, and checks it before claiming', async () => {
    const host = registry();
    await runInDurableObject(host, (_, state) => {
      // Persisted before touchedAt was introduced.
      state.storage.kv.put('record', { ...owner, hostname, claimedAt: Date.now() - CUSTOM_DOMAIN_STALE_CLAIM_GRACE_MS,
        activatedAt: null, cfHostnameId: null });
    });
    const third = await registerApp('Third owner');
    await legacyRow(third);
    const legacy = { org_id: third.org.id, org_slug: third.org.slug, script_name: third.script.script_name };
    await bindings.APP_KV.put(key, JSON.stringify(legacy));
    expect(await host.claim(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    expect(await host.getRecord()).toBeNull();
    expect(await mapping()).toEqual(legacy);
  });

  it('keeps a stale claim and mapping when ownership cannot be checked', async () => {
    const host = registry();
    await host.claim(hostname, owner);
    await host.activate(hostname, owner, route);
    const before = await mapping();
    const lookup = vi.spyOn(OrgDO.prototype, 'holdsCustomDomain').mockRejectedValue(new Error('org unavailable'));
    try {
      expect(await host.claim(hostname, other)).toEqual({ ok: false, reason: 'taken' });
      expect(lookup).not.toHaveBeenCalled();
      await ageClaim();
      const record = await host.getRecord();
      expect(await host.claim(hostname, other)).toEqual({ ok: false, reason: 'taken' });
      expect(lookup).toHaveBeenCalledOnce();
      expect(await host.getRecord()).toEqual(record);
    } finally { lookup.mockRestore(); }
    expect(await mapping()).toEqual(before);
  });
});

async function rejection(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(() => null, (error: unknown) => (error instanceof Error ? error.message : String(error)));
}

async function registerApp(name: string) {
  const { userId } = await createUser(tests, crypto.randomUUID() + '@example.test', 'password123', name);
  const { org, defaultWorkspaceId } = await createOrg(tests, name, userId);
  const stub = tests.ORG.get(tests.ORG.idFromName(org.id));
  const script = await stub.registerWorkerScript('reports', defaultWorkspaceId, userId);
  return { stub, org, userId, script };
}

async function legacyRow(app: Awaited<ReturnType<typeof registerApp>>, host = hostname) {
  await runInDurableObject(app.stub, (_, state) => {
    state.storage.sql.exec("UPDATE worker_scripts SET custom_domain_hostname = ?, custom_domain_cf_hostname_id = 'shared-cf' WHERE script_name = 'reports'", host);
  });
}

describe('OrgDO custom domain ownership', () => {
  it('confirms an unregistered legacy mapping independently of the app row', async () => {
    const app = await registerApp('Unregistered');
    await bindings.APP_KV.put(key, JSON.stringify({ org_id: app.org.id, org_slug: app.org.slug, script_name: 'reports' }));
    await legacyRow(app, 'other.' + hostname);
    const expected = { status: 'unregistered', org_slug: app.org.slug };
    expect(await app.stub.confirmCustomDomainRoute(hostname, 'reports', { workspaceId: 'old' })).toEqual(expected);
    await app.stub.deleteWorkerScript('reports', app.userId);
    expect(await app.stub.confirmCustomDomainRoute(hostname, 'reports')).toEqual(expected);
    expect(await mapping()).toMatchObject({ script_name: 'reports' });
  });

  it.each(['switched', 'deleted', 'archived'])('resolves slug-only mappings and recovers a %s legacy owner', async change => {
    const app = await registerApp('Slug owner');
    await legacyRow(app);
    const legacy = { org_slug: app.org.slug, script_name: app.script.script_name };
    await bindings.APP_KV.put('org_slug:' + app.org.slug, app.org.id);
    await bindings.APP_KV.put(key, JSON.stringify(legacy));
    const host = registry();
    const rowOwner = { orgId: app.org.id, workspaceId: app.script.workspace_id, scriptName: app.script.script_name,
      appInstanceId: app.script.app_instance_id ?? null };
    expect(await app.stub.holdsCustomDomain(hostname, rowOwner)).toBe(true);
    expect(await host.claim(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    if (change === 'switched') await legacyRow(app, 'new.' + hostname);
    if (change === 'deleted') {
      // Model an old-code deletion that left the routing key behind.
      await runInDurableObject(app.stub, (_, state) => { state.storage.sql.exec("DELETE FROM worker_scripts WHERE script_name = 'reports'"); });
    }
    if (change === 'archived') await app.stub.archiveOrg(app.userId);
    expect(await app.stub.holdsCustomDomain(hostname, rowOwner)).toBe(false);
    expect(await host.deactivate(hostname, other)).toEqual({ status: 'not_owner' });
    expect(await host.release(hostname, other)).toBe('not_owner');
    expect(await host.claim(hostname, other)).toMatchObject({ ok: true, record: other });
    expect(await mapping()).toEqual(legacy);
    expect(await host.activate(hostname, other, route)).toBe(true);
    expect(await mapping()).toMatchObject({ org_id: other.orgId });
  });

  it('protects a routable mapping when its row cannot be checked, resolving the org from the app record', async () => {
    const slug = 'slug-' + crypto.randomUUID().slice(0, 8);
    const legacy = { org_slug: slug, script_name: 'reports' };
    await bindings.APP_KV.put(key, JSON.stringify(legacy));
    // The app record the dispatcher would serve names the org; there is no slug index entry.
    await bindings.APP_KV.put(`script:reports--${slug}`, JSON.stringify({ org_id: other.orgId, is_public: true }));
    const lookup = vi.spyOn(OrgDO.prototype, 'rowHoldsCustomDomain').mockRejectedValue(new Error('org unavailable'));
    try {
      expect(await registry().claim(hostname, owner)).toEqual({ ok: false, reason: 'taken' });
      expect(lookup).toHaveBeenCalledOnce();
    } finally { lookup.mockRestore(); }
    expect(await mapping()).toEqual(legacy);
    expect(await registry().getRecord()).toBeNull();
  });

  it('lets a first claim take a slug-only mapping that routes to no app and no org', async () => {
    // e.g. left behind after the org was hard-deleted: no app record, no slug index entry.
    const legacy = { org_slug: 'gone-' + crypto.randomUUID().slice(0, 8), script_name: 'reports' };
    await bindings.APP_KV.put(key, JSON.stringify(legacy));
    expect(await registry().claim(hostname, owner)).toMatchObject({ ok: true, record: owner });
  });

  it.each([{ org_id: other.orgId, script_name: 'reports' }, { org_slug: 'alpha', script_name: '' }])(
    'treats an unroutable legacy mapping as absent (%o)', async legacy => {
      await bindings.APP_KV.put(key, JSON.stringify(legacy));
      expect(await registry().deactivate(hostname, owner)).toEqual({ status: 'unclaimed' });
      expect(await registry().release(hostname, owner)).toBe('unclaimed');
      expect(await registry().claim(hostname, owner)).toMatchObject({ ok: true });
    },
  );

  it('preserves the first owner through a refused refresh and duplicate row removal', async () => {
    const a = await registerApp('Org A');
    const b = await registerApp('Org B');
    expect(await a.stub.claimWorkerScriptCustomDomain('reports', ' ' + hostname.toUpperCase() + '. ')).toEqual({ ok: true });
    expect(await mapping()).toBeNull();
    await a.stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'shared-cf' });
    const before = await mapping();
    expect(before).toMatchObject({ org_id: a.org.id, app_instance_id: a.script.app_instance_id });
    expect(await a.stub.confirmCustomDomainRoute(hostname, 'reports')).toEqual({ status: 'owned', org_slug: a.org.slug, app_instance_id: a.script.app_instance_id });
    expect(await b.stub.confirmCustomDomainRoute(hostname, 'reports')).toMatchObject({ status: 'not_configured' });
    expect(await b.stub.claimWorkerScriptCustomDomain('reports', hostname)).toEqual({ ok: false, code: 'taken', error: 'That hostname is already in use.' });
    // A new hostname another org holds is refused without touching the row.
    expect(await rejection(b.stub.updateWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'shared-cf', status: 'active' })))
      .toBe('That hostname is already in use.');
    expect(await b.stub.getWorkerScript('reports')).toMatchObject({ custom_domain_hostname: null });
    expect(await mapping()).toEqual(before);
    // A row that already carries a contested hostname (pre-registry duplicate) records the refusal on refresh.
    await legacyRow(b);
    expect(await b.stub.updateWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'shared-cf', status: 'active' })).toMatchObject({
      custom_domain_hostname: hostname, custom_domain_cf_hostname_id: null, custom_domain_status: null, custom_domain_error: 'That hostname is already in use.',
    });
    expect(await mapping()).toEqual(before);
    expect(await b.stub.confirmCustomDomainRoute(hostname, 'reports')).toMatchObject({ status: 'mismatch' });
    expect(await b.stub.clearWorkerScriptCustomDomain('reports')).toMatchObject({ script: { custom_domain_hostname: null }, detached: null });
    expect(await mapping()).toEqual(before);
    expect(await registry().getRecord()).toMatchObject({ orgId: a.org.id });
    expect(await a.stub.deleteWorkerScript('reports', a.userId)).toBe(true);
    expect(await registry().getRecord()).toBeNull();
    expect(await mapping()).toBeNull();
    await legacyRow(b);
    expect(await b.stub.confirmCustomDomainRoute(hostname, 'reports')).toMatchObject({ status: 'unregistered' });
  });

  it('refuses a switch to a hostname another org holds and keeps the current one', async () => {
    const a = await registerApp('Org A');
    const b = await registerApp('Org B');
    await a.stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf-a' });
    const own = 'own.' + hostname;
    await b.stub.assignWorkerScriptCustomDomain('reports', { hostname: own, cf_hostname_id: 'cf-b' });
    const ownMapping = await bindings.APP_KV.get('custom_domain_host:' + own, 'json');
    expect(await rejection(b.stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf-a' })))
      .toBe('That hostname is already in use.');
    expect(await b.stub.getWorkerScript('reports')).toMatchObject({
      custom_domain_hostname: own, custom_domain_cf_hostname_id: 'cf-b', custom_domain_error: null,
    });
    expect(await bindings.APP_KV.get('custom_domain_host:' + own, 'json')).toEqual(ownMapping);
    expect(await mapping()).toMatchObject({ org_id: a.org.id });
  });

  it('refuses invalid hosts, in-org duplicates and over-plan claims without reserving them', async () => {
    const { stub, script, userId } = await registerApp('Policy');
    await stub.registerWorkerScript('second', script.workspace_id, userId);
    for (const invalid of ['*.example.com', 'x.camelai.app', 'x.camelai.dev', 'a'.repeat(254) + '.com']) {
      expect(await stub.claimWorkerScriptCustomDomain('reports', invalid)).toMatchObject({ ok: false, code: 'invalid' });
    }
    await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf' });
    const next = 'new.' + hostname;
    expect(await stub.claimWorkerScriptCustomDomain('reports', next)).toEqual({ ok: true });
    expect(await stub.releaseUnassignedCustomDomainClaim('reports', next)).toBe(true);
    expect(await stub.claimWorkerScriptCustomDomain('reports', next)).toEqual({ ok: true });
    expect(await stub.claimWorkerScriptCustomDomain('second', hostname)).toMatchObject({
      ok: false, code: 'assigned_in_org', error: 'That hostname is already assigned to reports',
    });
    await stub.updateBillingState({ billing_plan: 'free', billing_status: 'inactive' });
    expect(await stub.claimWorkerScriptCustomDomain('reports', hostname)).toEqual({ ok: true });
    const denied = 'denied.' + hostname;
    expect(await stub.claimWorkerScriptCustomDomain('reports', denied)).toEqual({
      ok: false, code: 'plan_limit', error: 'Your current billing plan allows 0 custom domains.',
    });
    expect(await customDomainHostStub(bindings, denied).getRecord()).toBeNull();
    expect(await customDomainHostStub(bindings, next).getRecord()).toMatchObject({ hostname: next });
    expect(await rejection(stub.assignWorkerScriptCustomDomain('reports', { hostname: next }))).toContain('allows 0 custom domains');
    expect(await customDomainHostStub(bindings, next).getRecord()).toBeNull();
    expect(await stub.releaseUnassignedCustomDomainClaim('reports', ' ' + hostname.toUpperCase() + '.')).toBe(false);
    expect(await registry().getRecord()).toMatchObject({ hostname });
    expect(await mapping()).toMatchObject({ script_name: 'reports' });
  });

  it('keeps an explicit removal retryable and allows app deletion when the registry is unavailable', async () => {
    const { stub, userId } = await registerApp('Unavailable registry');
    const { script } = await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf' });
    await runInDurableObject(stub, async instance => {
      const target = instance as unknown as { env: Env };
      const original = target.env;
      target.env = { ...original, CUSTOM_DOMAIN_HOST: undefined };
      try {
        await expect(instance.clearWorkerScriptCustomDomain('reports')).rejects.toThrow('Custom domain registry is not configured');
        expect(await instance.getWorkerScript('reports')).toEqual(script);
        expect(await mapping()).toMatchObject({ script_name: 'reports' });
        expect(await instance.deleteWorkerScript('reports', userId)).toBe(true);
      } finally {
        target.env = original;
      }
    });
    expect(await stub.confirmCustomDomainRoute(hostname, 'reports')).toMatchObject({ status: 'not_configured' });
    expect(await registry().getRecord()).toMatchObject({ hostname });
    expect(await registry().claim(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    await ageClaim();
    expect(await registry().claim(hostname, other)).toMatchObject({ ok: true, record: other });
    expect(await mapping()).toBeNull();
  });

  it('clears only the observed assignment and app instance', async () => {
    const { stub } = await registerApp('Guarded clear');
    const { script } = await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf' });
    const record = await registry().getRecord();
    const before = await mapping();
    for (const stale of [{ hostname: null }, { workspaceId: 'other' }, { appInstanceId: null }]) {
      expect(await stub.clearWorkerScriptCustomDomain('reports', stale)).toEqual({ script, detached: null });
    }
    expect(await stub.getWorkerScript('reports')).toEqual(script);
    expect(await registry().getRecord()).toEqual(record);
    expect(await mapping()).toEqual(before);
    expect(await stub.clearWorkerScriptCustomDomain('reports', {
      hostname, workspaceId: script!.workspace_id, appInstanceId: script!.app_instance_id,
    })).toMatchObject({ script: { custom_domain_hostname: null }, detached: { hostname, cf_hostname_id: 'cf' } });
    expect(await registry().getRecord()).toMatchObject({ activatedAt: null });
    expect(await mapping()).toBeNull();
  });

  it('reserves on provision failure, and leaves an activated mapping intact on refresh failure', async () => {
    const { stub } = await registerApp('Org A');
    expect(await stub.claimWorkerScriptCustomDomain('reports', hostname)).toEqual({ ok: true });
    await stub.updateWorkerScriptCustomDomain('reports', { hostname, error: 'provider offline' });
    expect(await mapping()).toBeNull();
    expect(await registry().getRecord()).toMatchObject({ activatedAt: null });
    expect(await stub.confirmCustomDomainRoute(hostname, 'reports')).toMatchObject({ status: 'inactive' });
    await ageClaim();
    expect(await registry().seed(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf' });
    const before = await mapping();
    await stub.updateWorkerScriptCustomDomain('reports', { hostname, error: 'provider offline' });
    expect(await mapping()).toEqual(before);
  });

  it('ignores stale refreshes without changing either hostname or its mapping', async () => {
    const { stub } = await registerApp('Stale refresh');
    const stale = 'old.' + hostname;
    await stub.assignWorkerScriptCustomDomain('reports', { hostname: stale, cf_hostname_id: 'old-cf' });
    const { script, detached } = await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'current-cf' });
    expect(detached?.hostname).toBe(stale);
    expect(await stub.releaseUnassignedCustomDomainClaim('reports', stale)).toBe(true);
    const record = await registry().getRecord();
    const before = await mapping();
    expect(await stub.assignWorkerScriptCustomDomain('reports', { hostname: stale, expected_hostname: stale, cf_hostname_id: 'old-cf' }))
      .toEqual({ script, detached: null });
    expect(await stub.updateWorkerScriptCustomDomain('reports', { hostname: stale, expected_hostname: null, error: 'provider offline' }))
      .toEqual(script);
    expect(await stub.getWorkerScript('reports')).toEqual(script);
    expect(await registry().getRecord()).toEqual(record);
    expect(await mapping()).toEqual(before);
    expect(await customDomainHostStub(bindings, stale).getRecord()).toBeNull();
    expect(await bindings.APP_KV.get('custom_domain_host:' + stale)).toBeNull();
  });

  it.each(['refusal', 'exception'])('preserves the previous assignment throughout activation %s', async failure => {
    const { stub } = await registerApp('Activation failure');
    const { script } = await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'old-cf' });
    const before = await mapping();
    const next = 'next.' + hostname;
    const nextHost = customDomainHostStub(bindings, next);
    const activate = vi.spyOn(CustomDomainHostDO.prototype, 'activate').mockImplementationOnce(async (_, owner) => {
      const org = bindings.ORG.get(bindings.ORG.idFromName(owner.orgId));
      expect(await org.getWorkerScript('reports')).toEqual(script);
      expect(await mapping()).toEqual(before);
      if (failure === 'refusal') return false;
      throw new Error('activation failed');
    });
    try {
      expect(await rejection(stub.assignWorkerScriptCustomDomain('reports', { hostname: next, cf_hostname_id: 'new-cf' })))
        .toBe(failure === 'refusal' ? 'Custom domain claim changed before activation' : 'activation failed');
    } finally { activate.mockRestore(); }
    expect(await stub.getWorkerScript('reports')).toEqual(script);
    expect(await mapping()).toEqual(before);
    expect(await registry().getRecord()).toMatchObject({ cfHostnameId: 'old-cf', activatedAt: expect.any(Number) });
    expect(await nextHost.getRecord()).toBeNull();
    expect(await bindings.APP_KV.get('custom_domain_host:' + next)).toBeNull();
  });

  it('releases the activated claim if a different app used the last slot during activation', async () => {
    const { stub, script, userId } = await registerApp('Last domain slot');
    await stub.updateBillingState({ billing_plan: 'starter', billing_status: 'active' });
    for (let i = 0; i < 9; i++) {
      const name = 'app-' + i;
      await stub.registerWorkerScript(name, script.workspace_id, userId);
      await stub.assignWorkerScriptCustomDomain(name, { hostname: name + '.' + hostname });
    }
    await stub.registerWorkerScript('competing', script.workspace_id, userId);
    const original = CustomDomainHostDO.prototype.activate;
    const activate = vi.spyOn(CustomDomainHostDO.prototype, 'activate').mockImplementationOnce(async function (
      this: CustomDomainHostDO, hostname, owner, route,
    ) {
      const activated = await original.call(this, hostname, owner, route);
      const org = bindings.ORG.get(bindings.ORG.idFromName(owner.orgId));
      await org.assignWorkerScriptCustomDomain('competing', { hostname: 'last.' + hostname });
      return activated;
    });
    try {
      expect(await rejection(stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf' })))
        .toContain('allows 10 custom domains');
    } finally { activate.mockRestore(); }
    expect(await stub.getWorkerScript('reports')).toEqual(script);
    expect(await stub.getWorkerScript('competing')).toMatchObject({ custom_domain_hostname: 'last.' + hostname });
    expect(await registry().getRecord()).toBeNull();
    expect(await mapping()).toBeNull();
  });

  it('holds the detached hostname until release and releases the current one on hard org deletion', async () => {
    const { stub, userId } = await registerApp('Org A');
    await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf' });
    const next = 'next.example.test';
    const { detached } = await stub.assignWorkerScriptCustomDomain('reports', { hostname: next, cf_hostname_id: 'new-cf' });
    assert(detached);
    expect(detached).toEqual({ hostname, cf_hostname_id: 'cf', nonce: expect.any(String) });
    expect(await registry().getRecord()).toMatchObject({ activatedAt: null, cfHostnameId: 'cf' });
    expect(await mapping()).toBeNull();
    expect(await registry().claim(hostname, other)).toEqual({ ok: false, reason: 'pending_removal' });
    const error = 'That hostname is still being removed. Try again in a few minutes.';
    expect(await stub.claimWorkerScriptCustomDomain('reports', hostname)).toEqual({ ok: false, code: 'pending_removal', error });
    expect(await rejection(stub.assignWorkerScriptCustomDomain('reports', { hostname }))).toBe(error);
    expect(await stub.releaseUnassignedCustomDomainClaim('reports', hostname, 'wrong')).toBe(false);
    expect(await stub.releaseUnassignedCustomDomainClaim('reports', hostname, detached.nonce)).toBe(true);
    expect(await registry().getRecord()).toBeNull();
    expect(await mapping()).toBeNull();
    await stub.hardDeleteOrg(userId);
    expect(await customDomainHostStub(bindings, next).getRecord()).toBeNull();
    expect(await bindings.APP_KV.get('custom_domain_host:' + next)).toBeNull();
  });

  it('detaches with the activated provider ID after a failed refresh cleared it from the row', async () => {
    const { stub, script } = await registerApp('Cleared provider id');
    await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'cf-live' });
    await stub.updateWorkerScriptCustomDomain('reports', {
      hostname, expected_hostname: hostname, cf_hostname_id: null, status: null, ssl_status: null, error: 'provider offline',
    });
    expect(await stub.getWorkerScript('reports')).toMatchObject({ custom_domain_cf_hostname_id: null });
    expect(await stub.clearWorkerScriptCustomDomain('reports', {
      hostname, workspaceId: script.workspace_id, appInstanceId: script.app_instance_id ?? null,
    })).toMatchObject({ detached: { hostname, cf_hostname_id: 'cf-live' } });
  });

  it('rolls back the activated claim if deactivating the previous hostname fails', async () => {
    const { stub } = await registerApp('Previous deactivation unavailable');
    const { script } = await stub.assignWorkerScriptCustomDomain('reports', { hostname, cf_hostname_id: 'old-cf' });
    const oldRecord = await registry().getRecord();
    const oldMapping = await mapping();
    const next = 'next.' + hostname;
    let activatedAtDetach: number | null | undefined;
    const deactivate = vi.spyOn(CustomDomainHostDO.prototype, 'deactivate').mockImplementationOnce(async () => {
      activatedAtDetach = (await customDomainHostStub(bindings, next).getRecord())?.activatedAt;
      throw new Error('deactivation unavailable');
    });
    try {
      expect(await rejection(stub.assignWorkerScriptCustomDomain('reports', { hostname: next, cf_hostname_id: 'new-cf' })))
        .toBe('deactivation unavailable');
      expect(activatedAtDetach).toEqual(expect.any(Number));
    } finally { deactivate.mockRestore(); }
    expect(await customDomainHostStub(bindings, next).getRecord()).toBeNull();
    expect(await bindings.APP_KV.get('custom_domain_host:' + next)).toBeNull();
    expect(await stub.getWorkerScript('reports')).toEqual(script);
    expect(await registry().getRecord()).toEqual(oldRecord);
    expect(await mapping()).toEqual(oldMapping);
    await ageClaim();
    expect(await registry().seed(hostname, other)).toEqual({ ok: false, reason: 'taken' });
    expect(await mapping()).toEqual(oldMapping);
  });
});

function admin(action: string, body: object) {
  return fetchAdminApiWithValidatedAuth(new Request('https://local.test/api/admin/custom-domains/registry/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), bindings);
}

describe('custom domain registry admin routes', () => {
  it('scans assignments and mappings, seeds only the matching row, and refuses another owner', async () => {
    const a = await registerApp('Org A');
    const b = await registerApp('Org B');
    await legacyRow(a);
    await legacyRow(b);
    const payload = (app: typeof a) => ({
      hostname, org_id: app.org.id, script_name: 'reports', workspace_id: app.script.workspace_id, app_instance_id: app.script.app_instance_id,
    });
    expect((await admin('seed', { ...payload(a), workspace_id: 'wrong' })).status).toBe(409);
    expect(await (await admin('seed', payload(a))).json()).toEqual({ status: 'seeded', activated: true });
    expect(await (await admin('seed', payload(a))).json()).toEqual({ status: 'already_owned', activated: true });
    const conflict = await admin('seed', payload(b));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ status: 'mapping_conflict', activated: false });
    expect((await admin('release', payload(b))).status).toBe(409);
    await bindings.APP_KV.delete(key);
    const refused = await admin('seed', payload(b));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ status: 'taken', activated: false });
    expect(await (await admin('seed', payload(a))).json()).toEqual({ status: 'already_owned', activated: true });
    await a.stub.drainMirrorNow();
    for (const source of ['orgs', 'd1_orgs', 'mappings']) {
      const res = await admin('scan', { source });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        source, complete: true, next_cursor: null, errors: [],
        items: expect.arrayContaining([expect.objectContaining({
          hostname, record: expect.objectContaining({ orgId: a.org.id }), mapping: expect.objectContaining({ org_id: a.org.id }),
          assignment: source === 'mappings' ? null : expect.objectContaining(payload(a)),
        })]),
      });
    }
  });

  it('refuses to seed over a different live mapping without a registry record', async () => {
    const app = await registerApp('Seed conflict');
    await legacyRow(app);
    const { script, org } = app;
    for (const live of [{ org_id: 'other', script_name: script.script_name }, { org_id: org.id, script_name: 'other' }]) {
      await bindings.APP_KV.put(key, JSON.stringify(live));
      const response = await admin('seed', {
        hostname, org_id: org.id, script_name: script.script_name, workspace_id: script.workspace_id, app_instance_id: script.app_instance_id,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ status: 'mapping_conflict', activated: false });
      expect(await registry().getRecord()).toBeNull();
      expect(await mapping()).toEqual(live);
    }
  });
});

it('paginates past a stale org index entry without seeding a legacy assignment', async () => {
  const a = await registerApp('Read-only scan');
  await legacyRow(a);
  const missingId = 'missing-' + crypto.randomUUID();
  expect(await bindings.ORG.get(bindings.ORG.idFromName(missingId)).listCustomDomainAssignments())
    .toEqual({ org_id: null, org_slug: null, assignments: [] });
  await bindings.APP_KV.put('org_index:' + missingId, '1');
  let cursor: string | null = null;
  let found = false;
  let missingOrgs = 0;
  const cursors = new Set<string>();
  do {
    const response = await admin('scan', { source: 'orgs', limit: 1, cursor: cursor ?? undefined });
    expect(response.status).toBe(200);
    const page = await response.json() as {
      items: Array<{ hostname: string; assignment: { org_id: string }; record: unknown; mapping: unknown }>;
      errors: Array<{ org_id: string }>; missing_orgs: number; next_cursor: string | null; complete: boolean;
    };
    const row = page.items.find(item => item.assignment.org_id === a.org.id);
    if (row) {
      expect(row).toMatchObject({ hostname, record: null, mapping: null });
      found = true;
    }
    expect(page.errors).toEqual([]);
    missingOrgs += page.missing_orgs;
    cursor = page.next_cursor;
    expect(page.complete).toBe(cursor === null);
    if (cursor) {
      expect(cursors.has(cursor)).toBe(false);
      cursors.add(cursor);
    }
  } while (cursor !== null);
  expect(found).toBe(true);
  expect(missingOrgs).toBe(1);
  expect(await registry().getRecord()).toBeNull();
  expect(await mapping()).toBeNull();
});
