import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runScanLogin } from '../scripts/scan-login-admin';
import { handleScanLoginAdmin, SCAN_LOGIN_ADMIN_PATH } from '../workers/main/src/routes/scan-login-admin';

const host = 'https://camel.test';
const adminToken = 'dedicated-test-admin-token';
const token = 'A'.repeat(43);
const hashPrefix = '123456abcdef';

function operations() {
  return {
    listAccounts: vi.fn(async () => ({ accounts: [] })),
    createAccount: vi.fn(async (name: string) => ({ account: { name }, changed: true })),
    removeAccount: vi.fn(async (name: string) => ({ account: { name }, changed: true })),
    mintToken: vi.fn(async () => ({ token, hashPrefix, expiresInSeconds: 900 })),
    revokeToken: vi.fn(async (_hashPrefix: string) => true),
  };
}

function post(method: string, params?: unknown, authorization = `Bearer ${adminToken}`, origin?: string) {
  const headers = new Headers({ authorization, 'content-type': 'application/json' });
  if (origin) headers.set('origin', origin);
  return new Request(`${host}${SCAN_LOGIN_ADMIN_PATH}`, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

describe('scan login admin MCP', () => {
  afterEach(() => vi.restoreAllMocks());

  it('requires the dedicated credential before dispatching tools', async () => {
    const ops = operations();
    const params = { name: 'scan_login_mint' };
    const disabled = await handleScanLoginAdmin(post('tools/call', params), undefined, ops);
    const wrongBearer = await handleScanLoginAdmin(post('tools/call', params, 'Bearer unrelated-admin-api-key'), adminToken, ops);
    const wrongOrigin = await handleScanLoginAdmin(post('tools/call', params, undefined, 'https://other.test'), adminToken, ops);
    expect([disabled.status, wrongBearer.status, wrongOrigin.status]).toEqual([404, 401, 403]);
    expect(ops.mintToken).not.toHaveBeenCalled();
  });

  it('advertises the scan tools and validates their arguments', async () => {
    const ops = operations();
    const list = await handleScanLoginAdmin(post('tools/list'), adminToken, ops);
    const payload = await list.json() as { result: { tools: { name: string }[] } };
    expect(payload.result.tools.map(tool => tool.name)).toEqual([
      'scan_account_list', 'scan_account_create', 'scan_account_remove', 'scan_login_mint', 'scan_login_revoke',
    ]);
    const invalid = await handleScanLoginAdmin(post('tools/call', {
      name: 'scan_login_mint', arguments: { userId: 'arbitrary' },
    }), adminToken, ops);
    expect(await invalid.json()).toMatchObject({ result: { isError: true } });
    const unsupported = post('tools/call', { name: 'scan_login_mint' });
    unsupported.headers.set('mcp-protocol-version', '2025-03-26');
    expect((await handleScanLoginAdmin(unsupported, adminToken, ops)).status).toBe(400);
    expect(ops.mintToken).not.toHaveBeenCalled();
  });

  it('returns a minted token once in structuredContent and keeps errors generic', async () => {
    const ops = operations();
    const params = { name: 'scan_login_mint' };
    const response = await handleScanLoginAdmin(post('tools/call', params), adminToken, ops);
    const body = await response.text();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(Array.from(response.headers))).not.toContain(token);
    expect(body.split(token)).toHaveLength(2);
    expect(JSON.parse(body)).toMatchObject({ result: { structuredContent: { token, hashPrefix, expiresInSeconds: 900 } } });

    ops.mintToken.mockRejectedValueOnce(new Error(token));
    const failed = await handleScanLoginAdmin(post('tools/call', params), adminToken, ops);
    expect(await failed.text()).not.toContain(token);
  });

  it('writes a fresh token file privately and does not mint over an existing file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'camel-scan-login-'));
    try {
      const output = join(directory, 'token');
      const ops = operations();
      const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const transport: typeof fetch = async (input, init) => handleScanLoginAdmin(new Request(input, init), adminToken, ops);
      const env = {
        NEXTJS_ENV: 'development',
        SCAN_LOGIN_ADMIN_TOKEN: adminToken,
      } satisfies NodeJS.ProcessEnv;
      expect(await runScanLogin([host, 'mint', output], env, transport)).toBe(0);
      expect(await readFile(output, 'utf8')).toBe(`${token}\n`);
      expect((await stat(output)).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(stdout.mock.calls)).toContain(hashPrefix);
      expect(JSON.stringify(stdout.mock.calls)).not.toContain(token);
      expect(await runScanLogin([host, 'mint', output], env, transport)).toBe(1);
      expect(ops.mintToken).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(stderr.mock.calls)).not.toContain(token);
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});
