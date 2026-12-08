import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { AdminMcpOAuthProvider } from "../src/admin-mcp-oauth";
import type { Env as WorkerEnv } from "../src/types";
import type { TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv & WorkerEnv;
const RESOURCE = "https://example.com/api/admin/mcp";

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

async function sha256(input: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))));
}

async function issue(oauth: AdminMcpOAuthProvider, userId = crypto.randomUUID()) {
  const client = await oauth.registerClient({
    client_name: "Hashing Test Client",
    redirect_uris: ["http://localhost:4321/callback"],
  });
  const verifier = `verifier-${crypto.randomUUID()}`;
  const code = await oauth.createAuthorizationCode({
    client_id: client.client_id,
    redirect_uri: client.redirect_uris[0]!,
    code_challenge: await sha256(verifier),
    user_id: userId,
    resource: RESOURCE,
  });
  expect(await testEnv.APP_KV.get(`admin_mcp_authcode:${code}`)).toBeNull();
  expect(await testEnv.APP_KV.get(`admin_mcp_authcode_h:${await sha256(code)}`)).not.toBeNull();
  const tokens = await oauth.exchangeAuthorizationCode(
    client.client_id, code, verifier, client.redirect_uris[0], RESOURCE,
  );
  return { client, tokens, userId };
}

async function listKeyNames(prefix: string): Promise<string[]> {
  const listed = await testEnv.APP_KV.list({ prefix });
  return listed.keys.map((key) => key.name);
}

describe("admin MCP OAuth token storage", () => {
  it("never stores access or refresh tokens as KV key names", async () => {
    const oauth = new AdminMcpOAuthProvider(testEnv.APP_KV, testEnv.USER);
    const { tokens } = await issue(oauth);

    const allKeys = [
      ...(await listKeyNames("admin_mcp_")),
    ].join("\n");
    expect(allKeys).not.toContain(tokens.access_token);
    expect(allKeys).not.toContain(tokens.refresh_token);
    expect(await testEnv.APP_KV.get(`admin_mcp_token_h:${await sha256(tokens.access_token)}`)).not.toBeNull();

    const refreshRecord = await testEnv.APP_KV.get(`admin_mcp_refresh_h:${await sha256(tokens.refresh_token)}`);
    expect(refreshRecord).not.toBeNull();
    expect(refreshRecord).not.toContain(tokens.access_token);

    await expect(oauth.verifyAccessToken(tokens.access_token, RESOURCE)).resolves.toMatchObject({ resource: RESOURCE });
    await expect(oauth.verifyAccessToken(await sha256(tokens.access_token), RESOURCE)).resolves.toBeNull();
  });

  it("rotates refresh tokens and invalidates the previous pair", async () => {
    const oauth = new AdminMcpOAuthProvider(testEnv.APP_KV, testEnv.USER);
    const { client, tokens } = await issue(oauth);

    const rotated = await oauth.exchangeRefreshToken(client.client_id, tokens.refresh_token, RESOURCE);
    await expect(oauth.verifyAccessToken(tokens.access_token, RESOURCE)).resolves.toBeNull();
    await expect(oauth.verifyAccessToken(rotated.access_token, RESOURCE)).resolves.not.toBeNull();
    await expect(oauth.exchangeRefreshToken(client.client_id, tokens.refresh_token, RESOURCE))
      .rejects.toThrow();
  });

  it("revokes hashed tokens", async () => {
    const oauth = new AdminMcpOAuthProvider(testEnv.APP_KV, testEnv.USER);
    const { tokens } = await issue(oauth);
    await oauth.revokeToken(tokens.access_token);
    await expect(oauth.verifyAccessToken(tokens.access_token, RESOURCE)).resolves.toBeNull();
  });

  it("keeps legacy plaintext-keyed tokens working during rollout, then removes them on use", async () => {
    const oauth = new AdminMcpOAuthProvider(testEnv.APP_KV, testEnv.USER);
    const client = await oauth.registerClient({
      client_name: "Legacy Client",
      redirect_uris: ["http://localhost:4321/callback"],
    });
    const now = Math.floor(Date.now() / 1000);
    const legacyAccess = `legacy-access-${crypto.randomUUID()}`;
    const legacyRefresh = `legacy-refresh-${crypto.randomUUID()}`;
    const grant = {
      client_id: client.client_id,
      user_id: crypto.randomUUID(),
      scopes: ["admin:mcp"],
      resource: RESOURCE,
      created_at: now,
      expires_at: now + 3600,
    };
    await testEnv.APP_KV.put(`admin_mcp_token:${legacyAccess}`, JSON.stringify(grant));
    await testEnv.APP_KV.put(
      `admin_mcp_refresh:${legacyRefresh}`,
      JSON.stringify({ ...grant, access_token: legacyAccess, expires_at: now + 86_400 }),
    );

    await expect(oauth.verifyAccessToken(legacyAccess, RESOURCE)).resolves.toMatchObject({ client_id: client.client_id });

    const rotated = await oauth.exchangeRefreshToken(client.client_id, legacyRefresh, RESOURCE);
    expect(await testEnv.APP_KV.get(`admin_mcp_token:${legacyAccess}`)).toBeNull();
    expect(await testEnv.APP_KV.get(`admin_mcp_refresh:${legacyRefresh}`)).toBeNull();
    await expect(oauth.verifyAccessToken(legacyAccess, RESOURCE)).resolves.toBeNull();
    await expect(oauth.verifyAccessToken(rotated.access_token, RESOURCE)).resolves.not.toBeNull();
    expect(await testEnv.APP_KV.get(`admin_mcp_token:${rotated.access_token}`)).toBeNull();
  });

  it("revokes legacy plaintext-keyed tokens", async () => {
    const oauth = new AdminMcpOAuthProvider(testEnv.APP_KV, testEnv.USER);
    const now = Math.floor(Date.now() / 1000);
    const legacyAccess = `legacy-access-${crypto.randomUUID()}`;
    await testEnv.APP_KV.put(`admin_mcp_token:${legacyAccess}`, JSON.stringify({
      client_id: "c", user_id: "u", scopes: ["admin:mcp"], resource: RESOURCE, created_at: now, expires_at: now + 3600,
    }));
    await oauth.revokeToken(legacyAccess, "access_token");
    expect(await testEnv.APP_KV.get(`admin_mcp_token:${legacyAccess}`)).toBeNull();
  });

  it("issues refresh tokens that expire within 7 days", async () => {
    const oauth = new AdminMcpOAuthProvider(testEnv.APP_KV, testEnv.USER);
    const { tokens } = await issue(oauth);
    const record = JSON.parse(
      (await testEnv.APP_KV.get(`admin_mcp_refresh_h:${await sha256(tokens.refresh_token)}`))!,
    ) as { expires_at: number; created_at: number };
    expect(record.expires_at - record.created_at).toBe(7 * 24 * 60 * 60);
  });
});
