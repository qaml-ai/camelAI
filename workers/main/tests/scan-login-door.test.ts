import { createExecutionContext, env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionCookieHeader } from "../../../src/lib/cookies.server";
import { handleScanLoginIngress } from "../../scan-login/src/index";
import { requireSession } from "../src/helpers/auth";
import app from "../src/index";
import { SCAN_LOGIN_ADMIN_PATH } from "../src/routes/scan-login-admin";
import {
  SCAN_LOGIN_HASH_HEADER,
  SCAN_LOGIN_IP_HEADER,
  SCAN_LOGIN_PATH,
  SCAN_LOGIN_PROOF_HEADER,
  scanLoginProof,
  scanLoginTokenHash,
} from "../src/scan-login-handoff";
import type { ScanLoginAccount } from "../src/scan-login-account";
import type { Env } from "../src/types";

const origin = "https://staging.camelai.dev";
const ip = "203.0.113.9";
const secret = "test-scan-door-hmac-secret-only-for-tests";
const adminToken = "test-scan-door-admin-bearer-only-for-tests";
const baseEnv: Env = {
  ...(env as unknown as Env),
  WORKER_BASE_URL: origin,
  SCAN_LOGIN_SECRET: secret,
  SCAN_LOGIN_IPS: `${ip}/32`,
  SCAN_LOGIN_ADMIN_TOKEN: adminToken,
};
type Minted = { token: string; hashPrefix: string; expiresInSeconds: number };

function appFetch(request: Request, config: Env) {
  return app.fetch(request, config, createExecutionContext());
}

async function call<T>(config: Env, name: string, args: Record<string, string> = {}): Promise<T> {
  const response = await appFetch(new Request(`${origin}${SCAN_LOGIN_ADMIN_PATH}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), config);
  expect(response.status).toBe(200);
  const body = await response.json<{ result?: { structuredContent?: T; isError?: boolean } }>();
  expect(body.result?.isError).toBeUndefined();
  expect(body.result?.structuredContent).toBeDefined();
  return body.result!.structuredContent!;
}

let accountName: string | undefined;
afterEach(async () => {
  if (accountName) {
    await call(baseEnv, "scan_account_remove", { name: accountName });
    accountName = undefined;
  }
});

async function provision() {
  accountName = `Door test ${crypto.randomUUID()}`;
  const { account } = await call<{ account: ScanLoginAccount }>(baseEnv, "scan_account_create", { name: accountName });
  const config = { ...baseEnv, SCAN_LOGIN_USER: account.id };
  return {
    account,
    config,
    mint: () => call<Minted>(config, "scan_login_mint"),
    user: config.USER.get(config.USER.idFromName(account.id)),
  };
}

function redeem(config: Env, token: string, connectingIp = ip) {
  const request = new Request(`${origin}${SCAN_LOGIN_PATH}?t=${encodeURIComponent(token)}`, {
    headers: { "cf-connecting-ip": connectingIp, "x-forwarded-for": ip },
  });
  return handleScanLoginIngress(request, { SCAN_LOGIN_SECRET: secret }, (forwarded) => appFetch(forwarded, config));
}

async function responseBodyWithoutToken(response: Response, token: string) {
  const body = await response.text();
  expect(body.includes(token)).toBe(false);
  expect(JSON.stringify([...response.headers]).includes(token)).toBe(false);
  return body;
}

describe("scan login door", () => {
  it("returns 404 with no bindings and when configured for a different host", async () => {
    expect((await SELF.fetch(`${origin}${SCAN_LOGIN_PATH}`)).status).toBe(404);
    const { config, mint } = await provision();
    const { token } = await mint();
    expect((await redeem({ ...config, WORKER_BASE_URL: "https://other.example" }, token)).status).toBe(404);
    expect((await redeem({
      ...config,
      CLOUDFLARE_ACCESS_TEAM_DOMAIN: "https://example.cloudflareaccess.com",
      CLOUDFLARE_ACCESS_AUD: "test-scan-access-audience",
    }, token)).status).toBe(404);
    expect((await redeem(config, token)).status).toBe(303);
  });

  it("routes through the alternate origin without re-entering ingress and signs in on the public host", async () => {
    const { account, config, mint } = await provision();
    const { token } = await mint();
    const aliasHost = "scan-origin.example.test";
    const aliasOrigin = `https://${aliasHost}`;
    const aliasConfig = { ...config, SCAN_LOGIN_ORIGIN: aliasHost };
    const publicUrl = `${origin}${SCAN_LOGIN_PATH}?t=${token}`;
    const headers = { "cf-connecting-ip": ip };

    function makeRouter(appConfig: Env, edgeOrigin?: string) {
      const forwarded: Request[] = [];
      const appRequests: Request[] = [];
      async function route(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (url.origin === origin && url.pathname === SCAN_LOGIN_PATH) {
          return handleScanLoginIngress(request, {
            SCAN_LOGIN_SECRET: secret,
            SCAN_LOGIN_ORIGIN: edgeOrigin,
          }, (next) => {
            forwarded.push(next);
            if (request.headers.has("cf-worker")) throw new Error("Worker subrequest reached the origin fetch");
            const workerHeaders = new Headers(next.headers);
            workerHeaders.set("cf-worker", new URL(origin).hostname);
            return route(new Request(next, { headers: workerHeaders }));
          });
        }
        if (url.origin === aliasOrigin && url.pathname === SCAN_LOGIN_PATH) {
          appRequests.push(request);
          return appFetch(request, appConfig);
        }
        throw new Error("Unexpected request in scan login test router");
      }
      return { route, forwarded, appRequests };
    }

    const alternate = makeRouter(aliasConfig, aliasHost);
    const worker = await alternate.route(new Request(publicUrl, { headers: { ...headers, "cf-worker": "camelai.dev" } }));
    expect(worker.status).toBe(403);
    expect(await responseBodyWithoutToken(worker, token)).toBe("Forbidden");
    expect(alternate.forwarded).toHaveLength(0);

    const sameHost = makeRouter(config);
    const loop = await sameHost.route(new Request(publicUrl, { headers }));
    expect(loop.status).toBe(403);
    expect(await responseBodyWithoutToken(loop, token)).toBe("Forbidden");
    expect(sameHost.forwarded.map((request) => request.url)).toEqual([`${origin}${SCAN_LOGIN_PATH}`]);
    expect(sameHost.appRequests).toHaveLength(0);

    const unconfiguredAlias = makeRouter(config, aliasHost);
    expect((await unconfiguredAlias.route(new Request(publicUrl, { headers }))).status).toBe(404);
    expect(unconfiguredAlias.appRequests).toHaveLength(1);
    const wrongAlias = await appFetch(new Request(`https://other.${aliasHost}${SCAN_LOGIN_PATH}`, {
      headers: unconfiguredAlias.appRequests[0].headers,
    }), aliasConfig);
    expect(wrongAlias.status).toBe(404);

    const success = await alternate.route(new Request(publicUrl, { headers }));
    expect(alternate.appRequests).toHaveLength(1);
    expect(alternate.appRequests[0].url).toBe(`${aliasOrigin}${SCAN_LOGIN_PATH}`);
    expect(alternate.appRequests[0].headers.get("host")).toBe(aliasHost);
    expect(success.status).toBe(303);
    expect(await responseBodyWithoutToken(success, token)).toBe("");
    expect(success.headers.get("location")).toBe("/");
    const setCookie = success.headers.get("set-cookie")!;
    const [cookie] = setCookie.split(";");
    const followUp = new Request(new URL(success.headers.get("location")!, origin), {
      headers: { host: new URL(origin).host, cookie },
    });
    expect(setCookie).toBe(createSessionCookieHeader(cookie.slice(cookie.indexOf("=") + 1), followUp));
    const auth = await requireSession(followUp, aliasConfig);
    expect(auth).toMatchObject({ session: { user_id: account.id, org_id: account.orgId, workspace_id: account.workspaceId } });
  });

  it("returns the same 403 for wrong IP, malformed, unknown, expired and unsigned requests", async () => {
    const { config, mint, user } = await provision();
    const { token } = await mint();
    const expired = (await mint()).token;
    const expiredHash = await scanLoginTokenHash(secret, expired);
    await runInDurableObject(user, (_, state) => {
      state.storage.sql.exec("UPDATE scan_login_tokens SET expires_at = ? WHERE token_hash = ?", Date.now() - 1, expiredHash);
    });

    const hash = await scanLoginTokenHash(secret, token);
    const headers = {
      [SCAN_LOGIN_IP_HEADER]: ip,
      [SCAN_LOGIN_HASH_HEADER]: hash,
      [SCAN_LOGIN_PROOF_HEADER]: await scanLoginProof(secret, ip, hash),
    };
    const rejected = [
      { token, response: await redeem(config, token, "203.0.113.10") },
      { token: "malformed", response: await redeem(config, "malformed") },
      { token: "A".repeat(43), response: await redeem(config, "A".repeat(43)) },
      { token: expired, response: await redeem(config, expired) },
      { token, response: await appFetch(new Request(`${origin}${SCAN_LOGIN_PATH}?t=${token}`, { headers }), config) },
      {
        token,
        response: await appFetch(new Request(`${origin}${SCAN_LOGIN_PATH}`, {
          headers: { ...headers, [SCAN_LOGIN_PROOF_HEADER]: "0".repeat(64) },
        }), config),
      },
    ];
    for (const entry of rejected) {
      expect(entry.response.status).toBe(403);
      expect(entry.response.headers.has("set-cookie")).toBe(false);
      expect(await responseBodyWithoutToken(entry.response, entry.token)).toBe("Forbidden");
    }
    expect((await redeem(config, token)).status).toBe(303);
  });

  it("issues one normal signed session and one audit row across simultaneous redemptions", async () => {
    const { account, config, mint, user } = await provision();
    const { token, hashPrefix, expiresInSeconds } = await mint();
    expect(expiresInSeconds).toBe(900);
    const answers = await Promise.all([redeem(config, token), redeem(config, token)]);
    expect(answers.map((response) => response.status).sort()).toEqual([303, 403]);
    const success = answers.find((response) => response.status === 303)!;
    const denied = answers.find((response) => response.status === 403)!;
    expect(denied.headers.has("set-cookie")).toBe(false);
    expect(await responseBodyWithoutToken(denied, token)).toBe("Forbidden");
    expect(await responseBodyWithoutToken(success, token)).toBe("");
    expect(success.headers.get("location")).toBe("/");

    const setCookie = success.headers.get("set-cookie")!;
    const [cookie] = setCookie.split(";");
    const request = new Request(`${origin}/`, { headers: { host: new URL(origin).host, cookie } });
    expect(setCookie).toBe(createSessionCookieHeader(cookie.slice(cookie.indexOf("=") + 1), request));
    const auth = await requireSession(request, config);
    expect("session" in auth).toBe(true);
    if (!("session" in auth)) throw new Error("Expected a signed session");
    expect(auth.session).toMatchObject({ user_id: account.id, org_id: account.orgId, workspace_id: account.workspaceId });

    const audit = await runInDurableObject(user, (_, state) =>
      state.storage.sql.exec("SELECT * FROM scan_login_audit").toArray());
    expect(audit).toEqual([{
      id: expect.any(Number),
      user_id: account.id,
      ip,
      token_hash_prefix: hashPrefix,
      session_created_at: auth.session.created_at,
    }]);
    const hash = await scanLoginTokenHash(secret, token);
    expect(hashPrefix).toBe(hash.slice(0, 12));
    expect(JSON.stringify(audit).includes(hash)).toBe(false);
    expect(JSON.stringify(audit).includes(token)).toBe(false);
    expect(await responseBodyWithoutToken(await redeem(config, token), token)).toBe("Forbidden");
  });

  it("refuses an unregistered configured user or a scan profile granted superuser", async () => {
    const { config, mint, user } = await provision();
    const { token } = await mint();
    const unrelated = { ...config, SCAN_LOGIN_USER: crypto.randomUUID() };
    expect((await redeem(unrelated, token)).status).toBe(403);
    const profile = await user.getProfile();
    if (!profile) throw new Error("Expected the provisioned profile");
    const privileged = { ...profile, is_superuser: true };
    await runInDurableObject(user, async (instance, state) => {
      await expect(instance.setProfile(privileged)).rejects.toThrow("Scan accounts cannot become superusers");
      state.storage.sql.exec("UPDATE profile SET value = ? WHERE key = 'data'", JSON.stringify(privileged));
    });
    expect((await redeem(config, token)).status).toBe(403);
    await user.setProfile(profile);
    expect((await redeem(config, token)).status).toBe(303);
  });

  it("preserves the token when issuance cannot commit and permits revocation by prefix", async () => {
    const { config, mint, user } = await provision();
    const { token } = await mint();
    await runInDurableObject(user, (_, state) => {
      state.storage.sql.exec("ALTER TABLE scan_login_audit RENAME TO held_scan_login_audit");
    });
    expect((await redeem(config, token)).status).toBe(503);
    await runInDurableObject(user, (_, state) => {
      state.storage.sql.exec("ALTER TABLE held_scan_login_audit RENAME TO scan_login_audit");
    });
    expect((await redeem(config, token)).status).toBe(303);

    const revoked = await mint();
    expect(await call(config, "scan_login_revoke", { hashPrefix: revoked.hashPrefix })).toEqual({ revoked: true });
    expect((await redeem(config, revoked.token)).status).toBe(403);
  });
});
