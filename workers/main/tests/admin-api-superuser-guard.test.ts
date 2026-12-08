import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { fetchAdminApiWithValidatedAuth, handleAdminApi } from '../src/routes/admin/index';
import type { Env as WorkerEnv } from '../src/types';
import { createUser, type TestEnv } from './test-helpers';

const testEnv = env as unknown as TestEnv;
const adminEnv = { ...testEnv, ADMIN_API_KEY: 'test-admin-api-key' } as unknown as WorkerEnv;

function testEmail() {
  return `admin-superuser-guard-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
}

async function bearerPatch(userId: string, body: unknown, extraHeaders: Record<string, string> = {}) {
  const request = new Request(`http://example/api/admin/users/${userId}`, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer test-admin-api-key',
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const response = await handleAdminApi({
    req: request,
    env: adminEnv,
    ctx: {} as ExecutionContext,
    url: new URL(request.url),
    match: request.url.match(/^.*$/)!,
  });
  expect(response).not.toBeNull();
  return response!;
}

async function isSuperuser(userId: string): Promise<boolean> {
  const profile = await testEnv.USER.get(testEnv.USER.idFromName(userId)).getProfile();
  return Boolean((profile as { is_superuser?: boolean } | null)?.is_superuser);
}

describe('admin API superuser guard', () => {
  it('refuses is_superuser changes made with only ADMIN_API_KEY', async () => {
    const { userId } = await createUser(testEnv, testEmail(), 'password123', 'Target');

    const response = await bearerPatch(userId, { is_superuser: true });
    expect(response.status).toBe(403);
    expect(await isSuperuser(userId)).toBe(false);
  });

  it('does not let a bearer caller forge the admin MCP principal header', async () => {
    const { userId } = await createUser(testEnv, testEmail(), 'password123', 'Target');

    const response = await bearerPatch(userId, { is_superuser: true }, { 'x-admin-mcp-user-id': 'forged' });
    expect(response.status).toBe(403);
    expect(await isSuperuser(userId)).toBe(false);
  });

  it('still allows other profile edits with ADMIN_API_KEY', async () => {
    const { userId } = await createUser(testEnv, testEmail(), 'password123', 'Before');

    const response = await bearerPatch(userId, { name: 'After' });
    expect(response.status).toBe(200);
  });

  it('allows superuser changes from the OAuth-validated admin MCP bridge', async () => {
    const { userId } = await createUser(testEnv, testEmail(), 'password123', 'Target');

    const response = await fetchAdminApiWithValidatedAuth(
      new Request(`http://example/api/admin/users/${userId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-admin-mcp-user-id': 'superuser-1' },
        body: JSON.stringify({ is_superuser: true }),
      }),
      adminEnv,
    );
    expect(response.status).toBe(200);
    expect(await isSuperuser(userId)).toBe(true);
  });
});
