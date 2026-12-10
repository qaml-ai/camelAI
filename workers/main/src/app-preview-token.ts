/**
 * Short-lived, app-scoped preview credentials for the agent's browser.
 *
 * An agent testing a private (access-controlled) workspace app drives a real
 * browser that reaches the app over its public hostname, so the dispatcher's
 * access check has to admit that browser. Chiridion mints one of these after
 * it has checked that the app belongs to the caller's workspace, and the
 * browser carries it as an HttpOnly cookie on that app's origin only:
 *
 *   - never in a URL (no logs, history or Referer leaks);
 *   - bound to one app (its dispatch script name, which includes the org slug)
 *     and to the owning org, workspace and app instance;
 *   - valid for at most APP_PREVIEW_TOKEN_MAX_TTL_MS, re-minted on every
 *     browser call, so a session that stops being driven loses access fast;
 *   - HMAC-signed with a key domain-separated from session tokens, so it can
 *     never be confused with a login session or vice versa;
 *   - stripped by the dispatcher before the request reaches the app's code.
 *
 * Token format: ap1_<base64url(payload)>.<base64url(hmac)>
 */

export const APP_PREVIEW_COOKIE = 'camelai_agent_preview';
const TOKEN_PREFIX = 'ap1_';
const SIGNING_CONTEXT = 'camelai-agent-app-preview.v1.';

/** The longest a preview token may live; verification rejects anything longer. */
export const APP_PREVIEW_TOKEN_MAX_TTL_MS = 6 * 60_000;
/** Default lifetime: a little over one browser session's own lifetime cap (5 minutes). */
export const APP_PREVIEW_TOKEN_DEFAULT_TTL_MS = 6 * 60_000;
/** Clock skew tolerated on `iat`. */
const MAX_CLOCK_SKEW_MS = 60_000;

export interface AppPreviewTokenClaims {
  /** Dispatch script name (`<script>--<orgSlug>`) the token admits. */
  app: string;
  /** Org that owns the app. */
  org: string;
  /** Workspace the minting call was scoped to. */
  ws: string;
  /** Legacy tokens lack this claim. Legacy app rows use the empty string. */
  inst?: string;
  /** Issued at, ms since epoch. */
  iat: number;
  /** Expires at, ms since epoch. */
  exp: number;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

function requireSecret(secret: string | undefined): string {
  const trimmed = secret?.trim();
  if (!trimmed) {
    throw new Error('App preview tokens require TOKEN_SIGNING_SECRET');
  }
  return trimmed;
}

export async function mintAppPreviewToken(
  secret: string | undefined,
  claims: { app: string; org: string; ws: string; inst: string },
  options: { now?: number; ttlMs?: number } = {},
): Promise<{ token: string; expiresAt: number }> {
  const key = await hmacKey(requireSecret(secret));
  if (!claims.app || !claims.org || !claims.ws || typeof claims.inst !== 'string') {
    throw new Error('App preview tokens need an app, org and workspace');
  }
  const now = options.now ?? Date.now();
  const ttlMs = Math.min(
    Math.max(options.ttlMs ?? APP_PREVIEW_TOKEN_DEFAULT_TTL_MS, 1_000),
    APP_PREVIEW_TOKEN_MAX_TTL_MS,
  );
  const payload: AppPreviewTokenClaims = {
    app: claims.app,
    org: claims.org,
    ws: claims.ws,
    inst: claims.inst,
    iat: now,
    exp: now + ttlMs,
  };
  const encodedPayload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signature = new Uint8Array(await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(SIGNING_CONTEXT + encodedPayload),
  ));
  return { token: `${TOKEN_PREFIX}${encodedPayload}.${base64UrlEncode(signature)}`, expiresAt: payload.exp };
}

/**
 * The token's claims when it is genuine, unexpired, no longer-lived than the
 * cap, and issued for exactly `expected.app` owned by `expected.org`; else null.
 */
export async function verifyAppPreviewToken(
  secret: string | undefined,
  token: string | null | undefined,
  expected: { app: string; org: string },
  options: { now?: number } = {},
): Promise<AppPreviewTokenClaims | null> {
  const trimmedSecret = secret?.trim();
  if (!trimmedSecret || !token || !token.startsWith(TOKEN_PREFIX) || token.length > 2048) return null;
  const body = token.slice(TOKEN_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0 || dot !== body.lastIndexOf('.')) return null;
  const encodedPayload = body.slice(0, dot);
  const signature = base64UrlDecode(body.slice(dot + 1));
  if (!signature || signature.byteLength !== 32) return null;
  const key = await hmacKey(trimmedSecret);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    new TextEncoder().encode(SIGNING_CONTEXT + encodedPayload),
  );
  if (!valid) return null;
  const payloadBytes = base64UrlDecode(encodedPayload);
  if (!payloadBytes) return null;
  let claims: AppPreviewTokenClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(payloadBytes)) as AppPreviewTokenClaims;
  } catch {
    return null;
  }
  const now = options.now ?? Date.now();
  if (
    typeof claims?.app !== 'string'
    || typeof claims.org !== 'string'
    || typeof claims.ws !== 'string'
    || (claims.inst !== undefined && typeof claims.inst !== 'string')
    || typeof claims.iat !== 'number'
    || typeof claims.exp !== 'number'
  ) {
    return null;
  }
  if (claims.exp <= now) return null;
  if (claims.iat > now + MAX_CLOCK_SKEW_MS) return null;
  if (claims.exp - claims.iat > APP_PREVIEW_TOKEN_MAX_TTL_MS) return null;
  if (claims.app !== expected.app || claims.org !== expected.org) return null;
  return claims;
}
