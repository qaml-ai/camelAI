import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { checkAppViewerAccess } from '../src/app-viewer-access';
import { getOrgBanIdKey, getUserBanEmailKey, getUserBanIdKey } from '../src/ban-list';
import { validateWorkerSessionForApp } from '../src/worker-auth';
import { createOrg, createUser, type TestEnv } from './test-helpers';

const bindings = env as unknown as TestEnv;

async function fixture() {
  const userEmail = `viewer-${crypto.randomUUID()}@example.test`;
  const { userId } = await createUser(bindings, userEmail, 'password123', 'Viewer');
  const { org, defaultWorkspaceId: workspaceId } = await createOrg(bindings, 'Viewer org', userId);
  const stub = bindings.ORG.getByName(org.id);
  const input = { orgId: org.id, scriptName: 'dashboard', userId };
  const row = await stub.registerWorkerScript(input.scriptName, workspaceId, userId);
  await stub.setWorkerScriptPublic(input.scriptName, false, userId);
  const check = (values: Partial<Parameters<typeof checkAppViewerAccess>[1]> = {}) =>
    checkAppViewerAccess(bindings, { ...input, ...values });
  const session = (user = userId) => ({
    user_id: user, org_id: org.id, created_at: Date.now(), auth_source: null, user_email: user === userId ? userEmail : null,
    expires_at: null, sso_connection_id: null, sso_config_version: null,
  });
  const app = { orgId: org.id, scriptName: input.scriptName as string | null, expectedInstanceId: row.app_instance_id ?? null };
  const admitted = (user?: string, overrides: Partial<typeof app> = {}) =>
    validateWorkerSessionForApp(bindings, session(user), { ...app, ...overrides });
  const admit = async (user?: string, overrides: Partial<typeof app> = {}) => {
    const result = await admitted(user, overrides);
    return result.allowed ? 'allowed' : result.reason;
  };
  return { check, admit, admitted, stub, input, row, workspaceId, userEmail };
}

describe('app viewer policy (app level)', () => {
  it('uses current workspace access and visibility', async () => {
    const { check, stub, input, row, workspaceId } = await fixture();
    expect(await check({ expectedInstanceId: row.app_instance_id })).toEqual({
      allowed: true, workspaceId, appInstanceId: row.app_instance_id, isPublic: false,
    });
    const userId = crypto.randomUUID();
    const denied = { allowed: false, reason: 'no_workspace_access' };
    expect(await check({ userId })).toEqual(denied);
    await stub.addMember(userId, 'member', input.userId, { workspaceAccessDefault: 'none' });
    expect(await check({ userId })).toEqual(denied);
    await stub.archiveWorkspace(workspaceId);
    expect(await check()).toEqual(denied);
    await stub.setWorkerScriptPublic(input.scriptName, true, input.userId);
    expect(await check({ userId })).toMatchObject({ allowed: true, isPublic: true });
  });

  it('requires the same instance and an existing script', async () => {
    const { check } = await fixture();
    expect(await check({ expectedInstanceId: 'another-instance' })).toEqual({ allowed: false, reason: 'instance_changed' });
    expect(await check({ scriptName: 'deleted' })).toEqual({ allowed: false, reason: 'app_not_found' });
    expect(await check({ script: null })).toEqual({ allowed: false, reason: 'app_not_found' });
  });
});

describe('private-app session admission (session, bans, org, then app)', () => {
  it('admits a workspace member and refuses an org member without workspace access', async () => {
    const { admit, admitted, stub, input, row, workspaceId } = await fixture();
    expect(await admitted()).toEqual({ allowed: true, workspaceId, appInstanceId: row.app_instance_id });
    const restricted = crypto.randomUUID();
    await stub.addMember(restricted, 'member', input.userId, { workspaceAccessDefault: 'none' });
    expect(await admit(restricted)).toBe('no_workspace_access');
    expect(await admit(crypto.randomUUID())).toBe('invalid_session');
  });

  it('leaves a public app to the anonymous path for someone outside its workspace', async () => {
    const { admit, stub, input } = await fixture();
    await stub.setWorkerScriptPublic(input.scriptName, true, input.userId);
    const restricted = crypto.randomUUID();
    await stub.addMember(restricted, 'member', input.userId, { workspaceAccessDefault: 'none' });
    expect(await admit(restricted)).toBe('no_workspace_access');
    expect(await admit()).toBe('allowed');
  });

  it('refuses a replaced instance or an unresolved app name', async () => {
    const { admit } = await fixture();
    expect(await admit(undefined, { expectedInstanceId: 'another-instance' })).toBe('instance_changed');
    expect(await admit(undefined, { scriptName: null })).toBe('app_not_found');
  });

  it.each(['user id', 'user email', 'org'])('ends the session when the %s is banned', async kind => {
    const { admit, input, userEmail } = await fixture();
    const key = kind === 'org' ? getOrgBanIdKey(input.orgId)
      : kind === 'user email' ? getUserBanEmailKey(userEmail) : getUserBanIdKey(input.userId);
    await bindings.APP_KV.put(key, JSON.stringify({
      scope: kind === 'org' ? 'org' : 'user', status: 'active', target_id: kind === 'org' ? input.orgId : input.userId,
    }));
    expect(await admit()).toBe('invalid_session');
  });

  it('refuses an archived org', async () => {
    const { admit, stub, input } = await fixture();
    await stub.archiveOrg(input.userId);
    expect(await admit()).toBe('invalid_session');
  });
});
