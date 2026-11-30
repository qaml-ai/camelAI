#!/usr/bin/env bun
import { open, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { accessHeaders } from './lib/org-export.js';
import { readBoundedResponseText } from '../workers/main/src/mcp-values.js';

const adminPath = '/api/admin/scan-login/mcp';
const usage = 'Usage: bun scripts/scan-login-admin.ts https://HOST <list | create NAME | remove NAME | mint NEW_TOKEN_FILE | revoke HASH_PREFIX>';
const hashPrefixPattern = /^[0-9a-f]{12}$/;

function adminEndpoint(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Expected an HTTPS deployment origin');
  }
  return new URL(adminPath, url);
}

async function callAdmin(
  endpoint: URL,
  headers: Record<string, string>,
  name: string,
  args: Record<string, string>,
  request: typeof fetch,
): Promise<Record<string, unknown>> {
  const response = await request(endpoint, {
    method: 'POST',
    headers: {
      ...headers,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-06-18',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (!response.ok) throw new Error('Scan admin request failed');
  const reply = JSON.parse(await readBoundedResponseText(response, 64 * 1024)) as {
    id?: unknown;
    jsonrpc?: unknown;
    error?: unknown;
    result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
  } | null;
  const result = reply?.result?.structuredContent;
  if (reply?.id !== 1 || reply.jsonrpc !== '2.0' || reply.error || reply.result?.isError || !result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Scan admin tool failed');
  }
  return result;
}

export async function runScanLogin(
  args: string[],
  env: NodeJS.ProcessEnv,
  request: typeof fetch = fetch,
): Promise<number> {
  const [host, action, value, ...extra] = args;
  if (!host || extra.length || (action === 'list' ? value !== undefined : !value) ||
    !['list', 'create', 'remove', 'mint', 'revoke'].includes(action)) {
    console.error(usage);
    return 2;
  }
  const adminToken = env.SCAN_LOGIN_ADMIN_TOKEN?.trim();
  if (!adminToken) {
    console.error('Set SCAN_LOGIN_ADMIN_TOKEN in the environment.');
    return 2;
  }

  try {
    const endpoint = adminEndpoint(host);
    const headers = { ...accessHeaders(env), authorization: `Bearer ${adminToken}` };
    if (action === 'mint') {
      const file = await open(value, 'wx', 0o600);
      let written = false;
      try {
        const { token, hashPrefix, expiresInSeconds } = await callAdmin(endpoint, headers, 'scan_login_mint', {}, request);
        if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
          typeof hashPrefix !== 'string' || !hashPrefixPattern.test(hashPrefix) ||
          typeof expiresInSeconds !== 'number' || !Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 900) {
          throw new Error('Invalid scan token result');
        }
        await file.writeFile(`${token}\n`);
        await file.close();
        written = true;
        console.log(`Wrote a one-time token. Hash prefix ${hashPrefix}. Lifetime ${expiresInSeconds}s.`);
      } finally {
        if (!written) {
          await file.close().catch(() => undefined);
          await unlink(value).catch(() => undefined);
        }
      }
      return 0;
    }

    const result = action === 'revoke'
      ? await callAdmin(endpoint, headers, 'scan_login_revoke', { hashPrefix: value }, request)
      : await callAdmin(endpoint, headers, `scan_account_${action}`, action === 'list' ? {} : { name: value }, request);
    console.log(JSON.stringify(result));
    return 0;
  } catch {
    console.error('Scan administration failed. Check the endpoint, credentials, and arguments.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runScanLogin(process.argv.slice(2), process.env);
}
