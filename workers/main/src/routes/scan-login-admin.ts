import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { textToolResult } from '../mcp-values.js';

export const SCAN_LOGIN_ADMIN_PATH = '/api/admin/scan-login/mcp';

type MintedToken = { token: string; hashPrefix: string; expiresInSeconds: number };

export interface ScanLoginAdminOperations {
  listAccounts(): Promise<unknown>;
  createAccount(name: string): Promise<unknown>;
  removeAccount(name: string): Promise<unknown>;
  mintToken(): Promise<MintedToken | null>;
  revokeToken(hashPrefix: string): Promise<boolean>;
}

const headers = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const versions = ['2025-11-25', '2025-06-18'];
const rpc = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
const initialize = z.object({ protocolVersion: z.string() });
const call = z.object({ name: z.string(), arguments: z.unknown().optional() });
const empty = z.strictObject({});
const named = z.strictObject({ name: z.string().trim().min(1).max(100).refine(name => !/\p{Cc}/u.test(name)) });
const prefix = z.strictObject({ hashPrefix: z.string().regex(/^[0-9a-f]{12}$/) });

function hasValidBearer(request: Request, expected: string): boolean {
  const presented = request.headers.get('authorization')?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  if (!presented) return false;
  const digest = (token: string) => createHash('sha256').update(token).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

function toolError(message: string) {
  return { ...textToolResult(message), isError: true };
}

function toolData(value: unknown) {
  if (value && typeof value === 'object' && 'error' in value && typeof value.error === 'string') {
    return toolError(value.error);
  }
  const structuredContent = value && typeof value === 'object' && !Array.isArray(value)
    ? value : { result: value };
  return { ...textToolResult(structuredContent), structuredContent };
}

function tool<S extends z.ZodType>(
  name: string,
  description: string,
  input: S,
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean },
  execute: (args: z.infer<S>) => Promise<Record<string, unknown>>,
) {
  return {
    name,
    describe() {
      const { $schema: _, ...inputSchema } = z.toJSONSchema(input, { io: 'input' });
      return { name, description, inputSchema, annotations: { ...annotations, openWorldHint: false } };
    },
    async run(args: unknown) {
      const parsed = input.safeParse(args === undefined ? {} : args);
      if (!parsed.success) return toolError('Invalid tool arguments');
      try {
        return await execute(parsed.data);
      } catch {
        return toolError('Scan administration failed');
      }
    },
  };
}

function scanTools(operations: ScanLoginAdminOperations) {
  return [
    tool('scan_account_list', 'List dedicated scan accounts.', empty,
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true }, async () => toolData(await operations.listAccounts())),
    tool('scan_account_create', 'Create a dedicated scan account and disposable workspace.', named,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true }, async ({ name }) => toolData(await operations.createAccount(name))),
    tool('scan_account_remove', 'Remove a dedicated scan account and end its sessions.', named,
      { readOnlyHint: false, destructiveHint: true, idempotentHint: true }, async ({ name }) => toolData(await operations.removeAccount(name))),
    tool('scan_login_mint', 'Issue a one-time credential for the configured scan account. Protect the token in structuredContent.', empty,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false }, async () => {
        const result = await operations.mintToken();
        if (!result) return toolError('Scan login is disabled or the configured account is unavailable');
        const { token, hashPrefix, expiresInSeconds } = result;
        return {
          ...textToolResult('Token issued in structuredContent.'),
          structuredContent: { token, hashPrefix, expiresInSeconds },
        };
      }),
    tool('scan_login_revoke', 'Revoke an unused scan login token by its 12-character hash prefix.', prefix,
      { readOnlyHint: false, destructiveHint: true, idempotentHint: true }, async ({ hashPrefix }) => toolData({
        revoked: await operations.revokeToken(hashPrefix),
      })),
  ];
}

export async function handleScanLoginAdmin(
  request: Request,
  adminToken: string | undefined,
  operations: ScanLoginAdminOperations,
): Promise<Response> {
  const url = new URL(request.url);
  const expected = adminToken?.trim();
  if (!expected || url.protocol !== 'https:') return new Response('Not Found', { status: 404, headers });
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== url.origin) return new Response(null, { status: 403, headers });
  if (!hasValidBearer(request, expected)) {
    return new Response(null, { status: 401, headers: { ...headers, 'www-authenticate': 'Bearer realm="scan-login-admin"' } });
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } });

  const error = (code: number, message: string, id: string | number | null = null, status = 200) =>
    Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status, headers });
  const version = request.headers.get('mcp-protocol-version');
  if (version !== null && !versions.includes(version)) {
    return error(-32600, 'Unsupported MCP protocol version', null, 400);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error(-32700, 'Parse error', null, 400);
  }
  const parsed = rpc.safeParse(body);
  if (!parsed.success) return error(-32600, 'Invalid request', null, 400);
  const { method, params, id } = parsed.data;
  if (id === undefined) return new Response(null, { status: 202, headers });
  const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result }, { headers });

  switch (method) {
    case 'initialize': {
      const init = initialize.safeParse(params);
      if (!init.success) return error(-32602, 'Invalid parameters', id);
      const asked = init.data.protocolVersion;
      return ok({
        protocolVersion: versions.includes(asked) ? asked : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'camelai-scan-login-admin', version: '1.0.0' },
      });
    }
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: scanTools(operations).map(entry => entry.describe()) });
    case 'tools/call': {
      const invocation = call.safeParse(params);
      if (!invocation.success) return error(-32602, 'Invalid parameters', id);
      const entry = scanTools(operations).find(candidate => candidate.name === invocation.data.name);
      return entry ? ok(await entry.run(invocation.data.arguments)) : error(-32602, 'Unknown tool', id);
    }
    default: return error(-32601, 'Method not found', id);
  }
}
