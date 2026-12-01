import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { createSessionCookieHeader } from "../../../../src/lib/cookies.server";
import { getAccessConfig } from "../helpers/access-session";
import { isPomeriumConfigured } from "../helpers/pomerium-session";
import { SCAN_LOGIN_TTL_SECONDS } from "../identity/scan-login-tokens";
import {
  isScanLoginOrgEligible,
  listScanLoginAccounts,
} from "../scan-login-account";
import {
  SCAN_LOGIN_HASH,
  SCAN_LOGIN_HASH_HEADER,
  SCAN_LOGIN_HEADERS,
  SCAN_LOGIN_IP_HEADER,
  SCAN_LOGIN_PROOF_HEADER,
  scanLoginOriginOverride,
  scanLoginTokenHash,
  verifyScanLoginProof,
} from "../scan-login-handoff";
import type { Env } from "../types";

export function scanLoginAppOrigin(env: Pick<Env, "WORKER_BASE_URL">): string | null {
  const base = env.WORKER_BASE_URL;
  if (!base || !URL.canParse(base)) return null;
  const url = new URL(base);
  return url.protocol === "https:" ? url.origin : null;
}

function getScanLoginConfig(env: Env) {
  const secret = env.SCAN_LOGIN_SECRET;
  const user = env.SCAN_LOGIN_USER?.trim();
  const ips = new Set(env.SCAN_LOGIN_IPS?.split(",")
    .map((ip) => ip.trim().replace(/\/32$/, ""))
    .filter(isIPv4));
  const origin = scanLoginAppOrigin(env);
  const handoffOrigin = scanLoginOriginOverride(env.SCAN_LOGIN_ORIGIN);
  if (!secret?.trim() || !env.TOKEN_SIGNING_SECRET?.trim() ||
      secret === env.TOKEN_SIGNING_SECRET || secret === env.SCAN_LOGIN_ADMIN_TOKEN?.trim() ||
      !user || !ips.size || !origin || handoffOrigin === null ||
      getAccessConfig(env) || isPomeriumConfigured(env)) return null;
  return { secret, user, ips, origin, handoffOrigin };
}

async function configuredAccount(env: Env, user: string) {
  const { accounts } = await listScanLoginAccounts(env);
  return accounts.find((account) => account.id === user && account.status === "active") ?? null;
}

export async function handleScanLoginDoor(request: Request, env: Env): Promise<Response> {
  const config = getScanLoginConfig(env);
  const url = new URL(request.url);
  if (!config || request.method !== "GET" || request.headers.has("upgrade") ||
      (config.origin !== url.origin && config.handoffOrigin !== url.origin)) {
    return new Response("Not Found", { status: 404, headers: SCAN_LOGIN_HEADERS });
  }
  const forbidden = () => new Response("Forbidden", { status: 403, headers: SCAN_LOGIN_HEADERS });
  if (request.url.includes("?")) return forbidden();

  const ip = request.headers.get(SCAN_LOGIN_IP_HEADER) ?? "";
  const hash = request.headers.get(SCAN_LOGIN_HASH_HEADER) ?? "";
  const proof = request.headers.get(SCAN_LOGIN_PROOF_HEADER) ?? "";
  if (!config.ips.has(ip) || !SCAN_LOGIN_HASH.test(hash)) return forbidden();

  try {
    if (!await verifyScanLoginProof(config.secret, ip, hash, proof)) return forbidden();
    const account = await configuredAccount(env, config.user);
    if (!account || !await isScanLoginOrgEligible(env, account)) return forbidden();
    const user = env.USER.get(env.USER.idFromName(account.id));
    const signedToken = await user.redeemScanLoginToken(account, hash, ip);
    if (!signedToken) return forbidden();
    // The browser receives this cookie on the public host, even after an alternate-origin handoff.
    const appUrl = new URL(config.origin);
    const cookieRequest = new Request(appUrl, { headers: { host: appUrl.host } });
    return new Response(null, {
      status: 303,
      headers: {
        ...SCAN_LOGIN_HEADERS,
        location: "/",
        "set-cookie": createSessionCookieHeader(signedToken, cookieRequest),
      },
    });
  } catch {
    return new Response("Scan login unavailable", { status: 503, headers: SCAN_LOGIN_HEADERS });
  }
}

export async function mintScanLoginToken(env: Env) {
  const config = getScanLoginConfig(env);
  if (!config) return null;
  const account = await configuredAccount(env, config.user);
  if (!account || !await isScanLoginOrgEligible(env, account)) return null;
  const token = randomBytes(32).toString("base64url");
  const hash = await scanLoginTokenHash(config.secret, token);
  const user = env.USER.get(env.USER.idFromName(account.id));
  if (!await user.storeScanLoginToken(account, hash)) return null;
  return { token, hashPrefix: hash.slice(0, 12), expiresInSeconds: SCAN_LOGIN_TTL_SECONDS };
}

export async function revokeScanLoginToken(env: Env, hashPrefix: string): Promise<boolean> {
  const userId = env.SCAN_LOGIN_USER?.trim();
  if (!userId) return false;
  const account = await configuredAccount(env, userId);
  if (!account) return false;
  return env.USER.get(env.USER.idFromName(account.id)).revokeScanLoginToken(account, hashPrefix);
}
