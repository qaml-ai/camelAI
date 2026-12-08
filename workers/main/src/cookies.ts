/**
 * Unified cookie utilities for session management.
 */

import {
  createSignedSession,
  parseSignedSession,
  createSignedOAuthState,
  parseSignedOAuthState,
  type SignedSessionData,
  type SignedOAuthStateData,
} from './signed-session.js';

export const SESSION_HEADER = 'X-Chiridion-Session-Id';
export const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30 days
export const OAUTH_STATE_COOKIE_NAME = 'chiridion_oauth_state';
const SECURE_OAUTH_STATE_COOKIE_NAME = '__Host-chiridion_oauth_state';
export const OAUTH_STATE_MAX_AGE = 5 * 60; // 5 minutes

/**
 * Get the session cookie name for the current environment.
 * Handles subdomains like asdf.apps.staging.camelai.dev
 */
export function getSessionCookieName(hostname: string | undefined): string {
  if (!hostname) return 'chiridion_session_v3';

  const host = hostname.split(':')[0];

  if (host === 'localhost' || host === '127.0.0.1') return 'chiridion_session_local';
  if (host.endsWith('.staging.camelai.dev') || host === 'staging.camelai.dev') return 'chiridion_session_staging';
  if (host.endsWith('.dev-illiana.camelai.dev') || host === 'dev-illiana.camelai.dev') return 'chiridion_session_illiana';
  if (host.endsWith('.dev-miguel.camelai.dev') || host === 'dev-miguel.camelai.dev') return 'chiridion_session_miguel';
  if (host.endsWith('.camelai.dev') || host === 'camelai.dev') return 'chiridion_session_v3';

  return 'chiridion_session_v3';
}

/**
 * Session cookies are host-only. Secure origins use the `__Host-` prefix, which
 * the browser refuses to accept with a `Domain` attribute, a non-`/` path, or
 * without `Secure` — so no sibling host (a user app on `*.apps.camelai.dev`, a
 * report site, ...) can plant or overwrite it, and none of them receives it.
 *
 * Before this, sessions were `Domain=.camelai.dev` cookies under the bare name.
 * Those legacy cookies are still read as a fallback (only when no `__Host-`
 * cookie is present) and are upgraded + cleared by `upgradeLegacySessionCookie`
 * on the next main-app response, so existing users stay signed in. Legacy
 * cookies are never written any more. Plan: delete the fallback 7 days after
 * rollout (every active user has been upgraded by then; anyone idle longer
 * signs in again), which also closes the remaining window in which a sibling
 * *.camelai.dev host could plant a legacy cookie for a logged-out browser.
 */
const HOST_COOKIE_PREFIX = '__Host-';

/** Session cookie name actually written for this request. */
export function getHostSessionCookieName(hostname: string | undefined, secure: boolean): string {
  const base = getSessionCookieName(hostname);
  return secure ? `${HOST_COOKIE_PREFIX}${base}` : base;
}

/**
 * Domain of the pre-`__Host-` legacy session cookie. Only used to read and
 * clear that cookie during the migration window — never to write a session.
 */
export function getLegacySessionCookieDomain(hostname: string | undefined): string | undefined {
  if (!hostname) return undefined;
  const host = hostname.split(':')[0];

  if (host === 'localhost' || host === '127.0.0.1') return undefined;
  if (host.endsWith('.staging.camelai.dev') || host === 'staging.camelai.dev') return '.staging.camelai.dev';
  if (host.endsWith('.dev-illiana.camelai.dev') || host === 'dev-illiana.camelai.dev') return '.dev-illiana.camelai.dev';
  if (host.endsWith('.dev-miguel.camelai.dev') || host === 'dev-miguel.camelai.dev') return '.dev-miguel.camelai.dev';
  if (host.endsWith('.camelai.dev') || host === 'camelai.dev') return '.camelai.dev';

  return undefined;
}

export function isSecure(request: Request): boolean {
  const host = request.headers.get('host')?.split(':')[0];
  if (host === 'localhost' || host === '127.0.0.1') return false;

  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (proto) return proto === 'https';
  try {
    const cf = JSON.parse(request.headers.get('cf-visitor') || '{}');
    if (cf.scheme) return cf.scheme === 'https';
  } catch {}
  return true;
}

function getHostname(request: Request): string | undefined {
  return request.headers.get('host')?.split(':')[0];
}

function buildCookie(name: string, value: string, maxAge: number, secure: boolean, domain?: string): string {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (secure) parts.push('Secure');
  if (domain) parts.push(`Domain=${domain}`);
  return parts.join('; ');
}

export function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  let result: string | null = null;
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) result = rest.join('=') || '';
  }
  return result;
}

export function getSessionIdFromRequest(request: Request): string | null {
  const header = request.headers.get(SESSION_HEADER);
  if (header) return header;

  const hostname = getHostname(request);
  const cookieHeader = request.headers.get('Cookie');
  const hostOnly = parseCookie(cookieHeader, getHostSessionCookieName(hostname, isSecure(request)));
  if (hostOnly) return hostOnly;
  // Migration fallback: the pre-__Host- cookie (Domain=.camelai.dev).
  return parseCookie(cookieHeader, getSessionCookieName(hostname));
}

export function createSessionCookie(
  sessionId: string,
  request: Request,
  maxAge: number = SESSION_MAX_AGE,
): string {
  const hostname = getHostname(request);
  const secure = isSecure(request);
  return buildCookie(getHostSessionCookieName(hostname, secure), sessionId, maxAge, secure);
}

export function createDeleteSessionCookie(request: Request): string {
  const hostname = getHostname(request);
  const secure = isSecure(request);
  return buildCookie(getHostSessionCookieName(hostname, secure), '', 0, secure);
}

/** Expires the legacy `Domain=` session cookie (and the host-only legacy name). */
export function createDeleteLegacySessionCookies(request: Request): string[] {
  const hostname = getHostname(request);
  const secure = isSecure(request);
  const name = getSessionCookieName(hostname);
  if (name === getHostSessionCookieName(hostname, secure)) return [];
  const cookies = [buildCookie(name, '', 0, secure)];
  const domain = getLegacySessionCookieDomain(hostname);
  if (domain) cookies.push(buildCookie(name, '', 0, secure, domain));
  return cookies;
}

/**
 * One-time migration of a legacy (`Domain=`) session cookie to the host-only
 * `__Host-` cookie. Returns the Set-Cookie values to append to the response, or
 * an empty list when the request carries no legacy cookie. The legacy cookie
 * is always cleared; it is copied to the host-only cookie only when the
 * request has no host-only cookie, the token verifies, and the response is not
 * itself writing the session cookie (login, logout, org switch).
 */
export async function upgradeLegacySessionCookie(
  request: Request,
  responseSetCookies: readonly string[],
  secret: string | undefined,
): Promise<string[]> {
  const hostname = getHostname(request);
  const secure = isSecure(request);
  const legacyName = getSessionCookieName(hostname);
  const hostName = getHostSessionCookieName(hostname, secure);
  if (legacyName === hostName) return [];

  const cookieHeader = request.headers.get('Cookie');
  const legacyToken = parseCookie(cookieHeader, legacyName);
  if (legacyToken === null) return [];

  const out = createDeleteLegacySessionCookies(request);
  const responseWritesSession = responseSetCookies.some((cookie) =>
    cookie.trimStart().startsWith(`${hostName}=`));
  if (responseWritesSession || parseCookie(cookieHeader, hostName) || !legacyToken || !secret) {
    return out;
  }
  const session = await parseSignedSession(secret, legacyToken);
  if (!session) return out;
  const now = Date.now();
  const expiresAt = Math.min(
    session.created_at + SESSION_MAX_AGE * 1000,
    typeof session.expires_at === 'number' ? session.expires_at : Number.POSITIVE_INFINITY,
  );
  const remaining = Math.ceil((expiresAt - now) / 1000);
  if (!Number.isFinite(remaining) || remaining <= 0) return out;
  out.unshift(buildCookie(hostName, legacyToken, Math.min(SESSION_MAX_AGE, remaining), secure));
  return out;
}

/**
 * Applies `upgradeLegacySessionCookie` to a main-app response. WebSocket
 * upgrades are left untouched (their headers cannot be rewritten).
 */
export async function withLegacySessionCookieUpgrade(
  request: Request,
  response: Response,
  secret: string | undefined,
): Promise<Response> {
  if (response.status === 101 || !request.headers.get('Cookie')) return response;
  const extra = await upgradeLegacySessionCookie(request, response.headers.getSetCookie(), secret);
  if (extra.length === 0) return response;
  const upgraded = new Response(response.body, response);
  for (const cookie of extra) upgraded.headers.append('Set-Cookie', cookie);
  return upgraded;
}

// --- Signed session cookie ---

export async function getSignedSessionFromRequest(
  request: Request,
  secret: string
): Promise<SignedSessionData | null> {
  const token = getSessionIdFromRequest(request);
  if (!token) return null;
  return parseSignedSession(secret, token);
}

export async function createSignedSessionCookie(
  sessionData: SignedSessionData,
  secret: string,
  request: Request
): Promise<string> {
  const token = await createSignedSession(secret, sessionData);
  return createSessionCookie(token, request);
}

// --- OAuth state cookie ---

export async function createOAuthStateCookie(
  stateData: SignedOAuthStateData,
  secret: string,
  request: Request
): Promise<string> {
  const token = await createSignedOAuthState(secret, stateData);
  const secure = isSecure(request);
  return buildCookie(
    secure ? SECURE_OAUTH_STATE_COOKIE_NAME : OAUTH_STATE_COOKIE_NAME,
    token,
    OAUTH_STATE_MAX_AGE,
    secure,
  );
}

export async function getOAuthStateFromRequest(
  request: Request,
  secret: string
): Promise<SignedOAuthStateData | null> {
  const name = isSecure(request) ? SECURE_OAUTH_STATE_COOKIE_NAME : OAUTH_STATE_COOKIE_NAME;
  const token = parseCookie(request.headers.get('Cookie'), name);
  if (!token) return null;
  return parseSignedOAuthState(secret, token);
}

export function createDeleteOAuthStateCookie(request: Request): string {
  const secure = isSecure(request);
  return buildCookie(secure ? SECURE_OAUTH_STATE_COOKIE_NAME : OAUTH_STATE_COOKIE_NAME, '', 0, secure);
}

// Re-export types for convenience
export type { SignedSessionData, SignedOAuthStateData };
