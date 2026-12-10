import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { action as deleteApp, loader as listApps } from '../../../src/routes/_app.settings.workspace.apps';
import { action as deleteChat } from '../../../src/routes/_app.settings.workspace.chats';
import { action as deleteConnection } from '../../../src/routes/_app.settings.workspace.connections';
import { createSignedSession } from '../src/signed-session';
import { createOrg, createUser, createWorkspace, getWorkspaceIntegrations, type TestEnv } from './test-helpers';

describe('workspace settings resource access', () => {
  it('limits the all-workspaces app list and deletions to accessible workspaces', async () => {
    const bindings = env as unknown as TestEnv & { TOKEN_SIGNING_SECRET: string };
    const { user } = await createUser(bindings, crypto.randomUUID() + '@example.com', 'password', 'Owner');
    const { org: { id }, defaultWorkspaceId: current } = await createOrg(bindings, 'Workspace settings', user.id);
    const org = bindings.ORG.getByName(id);
    const other = (await createWorkspace(bindings, id, 'Other workspace', user.id)).id;
    await org.registerWorkerScript('visible', current, user.id);
    await org.registerWorkerScript('restricted', other, user.id);
    const thread = await org.createThread(other, 'Restricted', user.id);
    await org.createWorkspaceIntegration(other, 'reports', 'postgres', 'Reports', 'databases', 'api_key', '{}', '', user.id);
    await org.setWorkspaceAccess(other, user.id, 'none', user.id);
    const session = await createSignedSession(bindings.TOKEN_SIGNING_SECRET, {
      user_id: user.id, user_email: user.email, org_id: id, workspace_id: current, created_at: Date.now(),
    });
    const headers = { Cookie: '__Host-chiridion_session_v3=' + session };
    const context = { cloudflare: { env } };
    const url = 'https://camelai.test/settings/workspace/';
    const loaded = await listApps({
      request: new Request(url + 'apps?filter=all-workspaces', { headers }), context,
    } as never);
    expect(loaded.apps.map(app => app.script_name)).toEqual(['visible']);

    async function expectForbidden(route: (args: never) => Promise<unknown>, path: string, fields: Record<string, string>) {
      const request = new Request(url + path, {
        method: 'POST', headers,
        body: new URLSearchParams({ scopeOrgId: id, scopeWorkspaceId: current, ...fields }),
      });
      const response = await route({ request, context } as never) as Response;
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Forbidden' });
    }
    await expectForbidden(deleteApp, 'apps', { intent: 'deleteApp', scriptName: 'restricted' });
    for (const workspaceId of [other, current]) {
      await expectForbidden(deleteChat, 'chats', { intent: 'deleteThread', threadId: thread.id, workspaceId });
      await expectForbidden(deleteConnection, 'connections', { intent: 'deleteIntegration', integrationId: 'reports', workspaceId });
    }
    expect(await org.getWorkerScript('restricted')).toMatchObject({ workspace_id: other });
    expect(await org.getThread(thread.id)).toMatchObject({ workspace_id: other });
    expect(await getWorkspaceIntegrations(bindings, other)).toEqual([{ id: 'reports', name: 'Reports' }]);
  });
});
