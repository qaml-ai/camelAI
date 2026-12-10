import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireAuthContext: vi.fn(), getEnv: vi.fn(), isOrgAdmin: vi.fn(), listUserWorkspaces: vi.fn(),
  refreshWorkerScriptCustomDomainStates: vi.fn(async (_env, _id, scripts) => scripts),
}));
vi.mock('@/lib/auth.server', () => ({ requireAuthContext: mocks.requireAuthContext }));
vi.mock('@/lib/cloudflare.server', () => ({ getEnv: mocks.getEnv }));
vi.mock('@/lib/auth-do', () => ({ isOrgAdmin: mocks.isOrgAdmin, listUserWorkspaces: mocks.listUserWorkspaces }));
vi.mock('@/lib/custom-domain.server', () => ({ refreshWorkerScriptCustomDomainStates: mocks.refreshWorkerScriptCustomDomainStates }));
import { loader } from '@/routes/_app.settings.organization.domains';

it('limits refresh and response to apps in workspaces accessible to the member', async () => {
  const visible = { script_name: 'visible', workspace_id: 'read' };
  const scripts = [visible, { script_name: 'hidden', workspace_id: 'none' }, { script_name: 'other', workspace_id: 'unlisted' }];
  const env = { ORG: { idFromName: (id: string) => id, get: () => ({ listWorkerScripts: async () => scripts }) } };
  mocks.getEnv.mockReturnValue(env);
  mocks.requireAuthContext.mockResolvedValue({ currentOrg: { id: 'org' }, user: { id: 'member' } });
  mocks.isOrgAdmin.mockResolvedValue(false);
  mocks.listUserWorkspaces.mockResolvedValue([{ id: 'read', access_level: 'read' }, { id: 'none', access_level: 'none' }]);
  const result = await loader({ request: new Request('https://local.test'), context: {} } as never);
  expect(mocks.refreshWorkerScriptCustomDomainStates).toHaveBeenCalledExactlyOnceWith(env, 'org', [visible], null);
  expect(result.apps.map(app => app.name)).toEqual(['visible']);
});
