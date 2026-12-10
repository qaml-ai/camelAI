import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
}));

const getSessionMock = vi.fn();
const getEnvMock = vi.fn();
const getWorkspaceAccessContextMock = vi.fn();
const getProfileMock = vi.fn();
const getSsoConfigMock = vi.fn();
const userIdFromNameMock = vi.fn((id: string) => id);
const userGetMock = vi.fn(() => ({ getProfile: getProfileMock }));

vi.mock('@/lib/auth.server', () => ({
  getSession: getSessionMock,
}));

vi.mock('@/lib/cloudflare.server', () => ({
  getEnv: getEnvMock,
}));

vi.mock('@/lib/auth-do', () => ({
  getWorkspaceAccessContext: getWorkspaceAccessContextMock,
}));

const { requireWorkspaceAccess } = await import('@/routes/api/workspaces.utils');

describe('requireWorkspaceAccess superuser override', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSsoConfigMock.mockResolvedValue(null);

    getSessionMock.mockResolvedValue({
      session: {
        user_id: 'user_123',
        org_id: 'org_current',
      },
    });
    getEnvMock.mockReturnValue({
      USER: {
        idFromName: userIdFromNameMock,
        get: userGetMock,
      },
      ORG: { idFromName: (id: string) => id, get: () => ({
        getInfo: async () => ({ slug: 'organization' }),
        getSsoConfig: getSsoConfigMock,
      }) },
    });
  });

  it('allows same-org access via regular workspace membership checks', async () => {
    getWorkspaceAccessContextMock.mockResolvedValue({
      orgAccess: "member",
      workspace: {
        id: 'ws_123',
        org_id: 'org_current',
      },
      access: 'full',
    });

    const result = await requireWorkspaceAccess(
      new Request('https://camelai.com/api/workspaces/ws_123/fs/content/app/index.html'),
      {} as never,
      'ws_123'
    );

    expect(result.orgId).toBe('org_current');
    expect(result.workspaceId).toBe('ws_123');
    expect(result.canWrite).toBe(true);
    expect(getWorkspaceAccessContextMock).toHaveBeenCalledWith(expect.anything(), 'ws_123', 'user_123', expect.any(Request));
    expect(getProfileMock).not.toHaveBeenCalled();
  });

  it('allows same-org read access for superusers when workspace access is none', async () => {
    getWorkspaceAccessContextMock.mockResolvedValue({
      orgAccess: "member",
      workspace: {
        id: 'ws_123',
        org_id: 'org_current',
      },
      access: 'none',
    });
    getProfileMock.mockResolvedValue({
      id: 'user_123',
      is_superuser: true,
      email_verified_at: Date.now(),
    });

    const result = await requireWorkspaceAccess(
      new Request('https://camelai.com/api/workspaces/ws_123/fs/content/app/index.html'),
      {} as never,
      'ws_123'
    );

    expect(result.orgId).toBe('org_current');
    expect(result.workspaceId).toBe('ws_123');
    expect(result.access).toBe('full');
    expect(result.canWrite).toBe(false);
    expect(getWorkspaceAccessContextMock).toHaveBeenCalledWith(expect.anything(), 'ws_123', 'user_123', expect.any(Request));
  });

  it('rejects same-org write access for superusers when workspace access is none', async () => {
    getWorkspaceAccessContextMock.mockResolvedValue({
      orgAccess: "member",
      workspace: {
        id: 'ws_123',
        org_id: 'org_current',
      },
      access: 'none',
    });
    getProfileMock.mockResolvedValue({
      id: 'user_123',
      is_superuser: true,
      email_verified_at: Date.now(),
    });

    await expect(
      requireWorkspaceAccess(
        new Request('https://camelai.com/api/workspaces/ws_123/fs/content/app/index.html'),
        {} as never,
        'ws_123',
        { requireWrite: true }
      )
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects same-org access for non-superusers when workspace access is none', async () => {
    getWorkspaceAccessContextMock.mockResolvedValue({
      orgAccess: "member",
      workspace: {
        id: 'ws_123',
        org_id: 'org_current',
      },
      access: 'none',
    });
    getProfileMock.mockResolvedValue({
      id: 'user_123',
      is_superuser: false,
    });

    await expect(
      requireWorkspaceAccess(
        new Request('https://camelai.com/api/workspaces/ws_123/fs/content/app/index.html'),
        {} as never,
        'ws_123'
      )
    ).rejects.toMatchObject({ status: 404 });
  });

  it('allows cross-org read access for superusers', async () => {
    getWorkspaceAccessContextMock.mockResolvedValue({
      orgAccess: "nonmember",
      workspace: {
        id: 'ws_foreign',
        org_id: 'org_foreign',
      },
      access: 'none',
    });
    getProfileMock.mockResolvedValue({
      id: 'user_123',
      is_superuser: true,
      email_verified_at: Date.now(),
    });

    const result = await requireWorkspaceAccess(
      new Request('https://camelai.com/api/workspaces/ws_foreign/fs/content/app/index.html'),
      {} as never,
      'ws_foreign'
    );

    expect(result.orgId).toBe('org_foreign');
    expect(result.workspaceId).toBe('ws_foreign');
    expect(result.access).toBe('full');
    expect(result.canWrite).toBe(false);
    expect(getWorkspaceAccessContextMock).toHaveBeenCalledWith(expect.anything(), 'ws_foreign', 'user_123', expect.any(Request));
  });

  it('rejects cross-org write access for superusers', async () => {
    getWorkspaceAccessContextMock.mockResolvedValue({
      orgAccess: "member",
      workspace: {
        id: 'ws_foreign',
        org_id: 'org_foreign',
      },
      access: 'full',
    });
    getProfileMock.mockResolvedValue({
      id: 'user_123',
      is_superuser: true,
      email_verified_at: Date.now(),
    });

    await expect(
      requireWorkspaceAccess(
        new Request('https://camelai.com/api/workspaces/ws_foreign/fs/content/app/index.html'),
        {} as never,
        'ws_foreign',
        { requireWrite: true }
      )
    ).rejects.toMatchObject({ status: 403 });
  });

  it('requires organization SSO for a superuser reading a private workspace in another org', async () => {
    getWorkspaceAccessContextMock.mockResolvedValue({
      orgAccess: 'nonmember',
      workspace: { id: 'ws_foreign', org_id: 'org_foreign' },
      access: 'none',
    });
    getProfileMock.mockResolvedValue({ is_superuser: true, email_verified_at: Date.now() });
    getSsoConfigMock.mockResolvedValue({ require_sso: true });

    await expect(requireWorkspaceAccess(
      new Request('https://camelai.dev/api/workspaces/ws_foreign/fs/content/app/index.html'),
      {} as never,
      'ws_foreign',
    )).rejects.toMatchObject({ status: 403 });
  });

  it('rejects cross-org access for a non-member even when the file URL supplies the workspace', async () => {
    getEnvMock.mockReturnValue({
      USER: { idFromName: userIdFromNameMock, get: userGetMock },
      ORG: { idFromName: (id: string) => id, get: () => ({
        getInfo: async () => ({ archived: false }),
        getSsoConfig: getSsoConfigMock,
        getWorkspaceAccessContext: getWorkspaceAccessContextMock,
      }) },
      APP_KV: { get: async () => null },
    });
    getWorkspaceAccessContextMock.mockResolvedValue({
      orgAccess: "nonmember",
      workspace: { id: 'ws_foreign', org_id: 'org_foreign' },
      access: 'none',
    });
    getProfileMock.mockResolvedValue({
      id: 'user_123',
      is_superuser: false,
    });

    await expect(
      requireWorkspaceAccess(
        new Request('https://camelai.com/api/workspaces/ws_foreign/fs/content/app/index.html'),
        {} as never,
        'ws_foreign'
      )
    ).rejects.toMatchObject({ status: 404 });
  });
});
