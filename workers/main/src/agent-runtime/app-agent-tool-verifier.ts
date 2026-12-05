import type { AgentToolIdentity } from '../app-agent-tools';
import { base64urlDecode } from '../signed-session';
import type { Env } from '../types';
import { v2RuntimeUrl } from './runtime-api';

export interface AppAgentToolCall {
  token: string;
  url: string;
  appId: string;
  orgId: string;
}

export type AppAgentToolVerification =
  | { ok: true; identity: AgentToolIdentity }
  | { ok: false; reason:
    | 'not_configured' | 'malformed_token' | 'invalid_algorithm' | 'unknown_kid'
    | 'jwks_unavailable' | 'invalid_signature' | 'wrong_issuer' | 'wrong_audience'
    | 'expired' | 'invalid_time' | 'wrong_tenant' | 'wrong_app' | 'wrong_org' };

const CLOCK_SKEW_SECONDS = 60;
const RESERVED_CONTEXT_KEYS = ['org', 'workspace', 'app', 'key', 'billing', 'thread'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeObject(segment: string): Record<string, unknown> | null {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const value: unknown = JSON.parse(decoder.decode(base64urlDecode(segment)));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

async function loadJwks(url: string, fetcher: typeof fetch, refresh: boolean): Promise<unknown[]> {
  const cached = !refresh && await caches.default.match(url);
  // A kid miss must reach camelRun even if the HTTP cache still has its old JWKS.
  const originOptions = { cache: 'no-store', redirect: 'error' } as const;
  const response = cached || await fetcher(url, {
    ...originOptions,
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error('JWKS request failed');
  const body: unknown = await response.json();
  if (!isObject(body) || !Array.isArray(body.keys)) throw new Error('Invalid JWKS');
  if (!cached) {
    // Match camelRun's one-minute JWKS publication TTL. Cache public keys only.
    await caches.default.put(url, Response.json(body, { headers: { 'Cache-Control': 'public, max-age=60' } }));
  }
  return body.keys;
}

async function signingKey(issuer: string, kid: string, fetcher: typeof fetch): Promise<CryptoKey | null> {
  const url = issuer + '/.well-known/jwks.json';
  const matchesKid = (key: unknown): key is Record<string, unknown> => isObject(key) && key.kid === kid;
  let jwk = (await loadJwks(url, fetcher, false)).find(matchesKid);
  if (!jwk) jwk = (await loadJwks(url, fetcher, true)).find(matchesKid);
  if (!jwk) return null;
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' ||
    (jwk.alg !== undefined && jwk.alg !== 'EdDSA') || (jwk.use !== undefined && jwk.use !== 'sig')) {
    throw new Error('Invalid Ed25519 signing key');
  }
  return crypto.subtle.importKey('jwk', { ...jwk, kty: jwk.kty }, { name: 'Ed25519' }, false, ['verify']);
}

// The SDK verifier normalizes audience paths and keeps its keys in module state.
export async function verifyAppAgentToolCall(
  env: Pick<Env, 'AGENT_RUNTIME_V2_TENANT' | 'WORKER_BASE_URL'>,
  { token, url, appId, orgId }: AppAgentToolCall,
  fetcher: typeof fetch = fetch,
): Promise<AppAgentToolVerification> {
  const tenant = env.AGENT_RUNTIME_V2_TENANT?.trim();
  if (!tenant) return { ok: false, reason: 'not_configured' };
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) {
    return { ok: false, reason: 'malformed_token' };
  }
  const [encodedHeader, payload, signature] = parts;
  const header = decodeObject(encodedHeader);
  if (!header || typeof header.kid !== 'string' || !header.kid) return { ok: false, reason: 'malformed_token' };
  if (header.alg !== 'EdDSA') return { ok: false, reason: 'invalid_algorithm' };

  const issuer = v2RuntimeUrl(env);
  let key: CryptoKey | null;
  try {
    key = await signingKey(issuer, header.kid, fetcher);
  } catch {
    return { ok: false, reason: 'jwks_unavailable' };
  }
  if (!key) return { ok: false, reason: 'unknown_kid' };
  try {
    const valid = await crypto.subtle.verify('Ed25519', key, base64urlDecode(signature),
      new TextEncoder().encode(encodedHeader + '.' + payload));
    if (!valid) return { ok: false, reason: 'invalid_signature' };
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }

  const claims = decodeObject(payload);
  if (!claims) return { ok: false, reason: 'malformed_token' };
  if (claims.iss !== issuer) return { ok: false, reason: 'wrong_issuer' };
  let requestUrl: URL;
  try {
    requestUrl = new URL(url);
  } catch {
    return { ok: false, reason: 'wrong_audience' };
  }
  const audience = requestUrl.origin + requestUrl.pathname;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.every(value => typeof value === 'string') || !audiences.includes(audience)) {
    return { ok: false, reason: 'wrong_audience' };
  }
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return { ok: false, reason: 'invalid_time' };
  if (claims.exp + CLOCK_SKEW_SECONDS <= now) return { ok: false, reason: 'expired' };
  for (const time of [claims.iat, claims.nbf]) {
    if (time !== undefined && (typeof time !== 'number' || !Number.isFinite(time) ||
      time > now + CLOCK_SKEW_SECONDS || time > claims.exp)) return { ok: false, reason: 'invalid_time' };
  }
  if (claims.tenant !== tenant) return { ok: false, reason: 'wrong_tenant' };
  const ctx = claims.ctx;
  if (!isObject(ctx)) return { ok: false, reason: 'malformed_token' };
  if (!appId || ctx.app !== appId) return { ok: false, reason: 'wrong_app' };
  if (!orgId || ctx.org !== orgId) return { ok: false, reason: 'wrong_org' };
  if (typeof ctx.key !== 'string' || !ctx.key || typeof claims.agent !== 'string' || !claims.agent ||
    typeof claims.sub !== 'string') return { ok: false, reason: 'malformed_token' };
  const { act, req, tcid } = claims;
  if ((act !== undefined && typeof act !== 'string') ||
    (req !== undefined && typeof req !== 'string') ||
    (tcid !== undefined && typeof tcid !== 'string')) return { ok: false, reason: 'malformed_token' };
  return {
    ok: true,
    identity: {
      agent: ctx.key,
      subject: claims.sub === claims.agent ? null : claims.sub,
      actor: act ?? null,
      context: Object.fromEntries(Object.entries(ctx).filter(([name]) => !RESERVED_CONTEXT_KEYS.includes(name))),
      runId: req ?? null,
      toolCallId: tcid ?? null,
    },
  };
}
