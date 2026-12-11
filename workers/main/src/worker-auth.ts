/**
 * Worker Auth Utilities
 *
 * Handles cross-domain authentication for private worker access:
 * - Auth state: Temporary state stored before redirect to main app
 * - One-time tokens: Short-lived tokens for session establishment
 * - Dispatcher sessions: Sessions for authenticated access to workers
 *
 * All stored in existing KV namespaces with prefixes:
 * - Auth state, return path and browser binding: wauth_state:, wauth_return: and wauth_bind: in APP_KV (15m TTL)
 * - One-time token: wauth_token:{token} in APP_KV KV (60s TTL)
 * - Dispatcher session: worker_session:{sessionId} in SESSIONS KV (30d TTL)
 */

import { isAdmittedOrgMember } from '../../../src/lib/org-entry.server.js';
import { checkAppViewerAccess, type AppViewerDenial } from './app-viewer-access.js';
import { isUserBanned } from './ban-list.js';
import { sha256Hex } from './sha256.js';
import type { OrgDO, UserDO } from './auth.js';
import { isProxyAuthSource } from './helpers/proxy-auth-providers.js';
import { checkOrgSsoRequirement, validateOrgSsoSession } from './org-sso.js';
import {
  ENTERPRISE_OIDC_AUTH_SOURCE,
  type AuthSource,
} from './signed-session.js';

// Key prefixes
const AUTH_STATE_PREFIX = 'wauth_state:';
const AUTH_TOKEN_PREFIX = 'wauth_token:';
const DISPATCHER_SESSION_PREFIX = 'worker_session:';
const AUTH_RETURN_PATH_PREFIX = 'wauth_return:';
const AUTH_BROWSER_BINDING_PREFIX = 'wauth_bind:';
const BROWSER_NONCE = /^[A-Za-z0-9_-]{43}$/;
const MAX_RETURN_PATH_LENGTH = 2048;

// TTLs (KV requires minimum 60 seconds)
const AUTH_STATE_TTL_SECONDS = 15 * 60;
const AUTH_TOKEN_TTL_SECONDS = 60;
const DISPATCHER_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
/** How long a Cloudflare Access or Pomerium private-app session lasts before `/auth/worker` must check the live identity again. */
export const PRIVATE_APP_PROXY_IDENTITY_REPROOF_MS = 60 * 60 * 1000;

// Token prefix for one-time tokens
const TOKEN_PREFIX = 'wtok_';

/**
 * Auth state stored before redirecting to main app for authentication.
 * Contains the return URL and worker context for validation.
 */
export interface WorkerAuthState {
  return_url: string;
  script_name: string;
  app_script_name?: string;
  required_org_id: string;
  created_at: number;
}

/**
 * One-time token data generated after successful authentication.
 * Used to establish a dispatcher session on the worker domain.
 */
export interface WorkerSessionConstraints {
  auth_source: AuthSource | null;
  user_email: string | null;
  expires_at: number | null;
  sso_connection_id: string | null;
  sso_config_version: number | null;
}

export interface WorkerAuthToken extends WorkerSessionConstraints {
  security_version: 1;
  user_id: string;
  org_id: string;
  state: string;
  script_name: string;
  callback_origin: string;
  created_at: number;
}

/**
 * Session data for authenticated access to workers on the dispatcher domain.
 */
export interface DispatcherSession extends WorkerSessionConstraints {
  security_version: 1;
  user_id: string;
  org_id: string;
  /**
   * The app origin whose sign-in callback created this session. Sessions are
   * host-only cookies; the record admits only that origin, so a session id
   * learned on one app host is useless on another.
   */
  app_origin?: string;
  created_at: number;
  last_accessed: number;
}

function dispatcherSessionTtl(
  session: Pick<DispatcherSession, 'expires_at'>,
  now: number,
): number {
  if (session.expires_at === null) return DISPATCHER_SESSION_TTL_SECONDS;
  const remainingSeconds = Math.ceil((session.expires_at - now) / 1000);
  return Math.max(60, Math.min(DISPATCHER_SESSION_TTL_SECONDS, remainingSeconds));
}

type WorkerSessionEnv = {
  ORG: DurableObjectNamespace<OrgDO>;
  USER: DurableObjectNamespace<UserDO>;
  APP_KV: KVNamespace;
};
type WorkerSessionForValidation = WorkerSessionConstraints & { user_id: string; org_id: string; created_at: number };

export async function validateWorkerSessionForOrg(
  env: WorkerSessionEnv,
  session: WorkerSessionForValidation,
  requiredOrgId: string,
): Promise<boolean> {
  const now = Date.now();
  if (!requiredOrgId || (session.expires_at !== null && session.expires_at <= now)) return false;
  const isEnterpriseSso = session.auth_source === ENTERPRISE_OIDC_AUTH_SOURCE;
  if (isEnterpriseSso && (session.org_id !== requiredOrgId || !Number.isFinite(session.expires_at))) {
    return false;
  }
  // /auth/worker proved the proxy mapping at sign-in. App hosts carry no assertion,
  // so after an hour navigation returns there for proof and background requests get 401.
  if (isProxyAuthSource(session.auth_source) && now - session.created_at >= PRIVATE_APP_PROXY_IDENTITY_REPROOF_MS) {
    return false;
  }
  // Logout ("sign out everywhere"), password change, bans and deletion stamp
  // sessionInvalidatedAt on the UserDO; a private-app session minted before
  // that stamp is revoked with the main session it came from. That stamp is
  // best-effort for bans, so the ban records (the user's here, the org's in
  // isAdmittedOrgMember) are read directly as well.
  const [invalidatedAt, admitted, ssoValid, userBan] = await Promise.all([
    env.USER.get(env.USER.idFromName(session.user_id)).getSessionInvalidatedAt(),
    isAdmittedOrgMember(env, session.user_id, requiredOrgId),
    isEnterpriseSso
      ? validateOrgSsoSession(env, session)
      : checkOrgSsoRequirement(env, session, requiredOrgId).then(result => result === 'allowed'),
    isUserBanned(env.APP_KV, { userId: session.user_id, email: session.user_email }),
  ]);
  if (invalidatedAt && session.created_at < invalidatedAt) return false;
  return admitted && ssoValid && !userBan;
}

export type WorkerSessionAppAccess =
  | { allowed: true; workspaceId: string; appInstanceId: string | null }
  | { allowed: false; reason: 'invalid_session' | AppViewerDenial };

/**
 * Private-app admission for a dispatcher session: the session, ban and org
 * checks of validateWorkerSessionForOrg, then the app's own viewer policy
 * (checkAppViewerAccess: access to the workspace that owns the app, for the
 * app instance the dispatcher is about to serve). Both reads start together.
 */
export async function validateWorkerSessionForApp(
  env: WorkerSessionEnv,
  session: WorkerSessionForValidation,
  app: { orgId: string; scriptName: string | null; expectedInstanceId: string | null },
): Promise<WorkerSessionAppAccess> {
  const viewer = app.scriptName === null
    ? Promise.resolve({ allowed: false, reason: 'app_not_found' } as const)
    : checkAppViewerAccess(env, {
      orgId: app.orgId,
      scriptName: app.scriptName,
      userId: session.user_id,
      expectedInstanceId: app.expectedInstanceId,
      requireWorkspaceAccess: true,
    });
  // Only a valid session waits for the viewer result or surfaces its error.
  void viewer.catch(() => {});
  if (!(await validateWorkerSessionForOrg(env, session, app.orgId))) return { allowed: false, reason: 'invalid_session' };
  const access = await viewer;
  return access.allowed
    ? { allowed: true, workspaceId: access.workspaceId, appInstanceId: access.appInstanceId }
    : { allowed: false, reason: access.reason };
}

/**
 * Generate a cryptographically secure base64url-encoded token.
 */
function generateSecureToken(prefix: string = ''): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return prefix + base64url(bytes);
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ============================================================================
// Auth State Functions (stored in APP_KV KV)
// ============================================================================

/**
 * Create an auth state for the redirect flow.
 * Returns the state UUID to include in the redirect URL.
 */
export async function createAuthState(
  kv: KVNamespace,
  data: Omit<WorkerAuthState, 'created_at'>
): Promise<string> {
  const state = crypto.randomUUID();
  const stateData: WorkerAuthState = {
    ...data,
    created_at: Date.now(),
  };
  await kv.put(
    `${AUTH_STATE_PREFIX}${state}`,
    JSON.stringify(stateData),
    { expirationTtl: AUTH_STATE_TTL_SECONDS }
  );
  return state;
}

/**
 * Normalizes a post-sign-in return target to a same-origin path+query, or
 * null. Rejects absolute and protocol-relative URLs, backslash tricks, the
 * auth callback itself, and oversized values.
 */
export function sanitizeWorkerAuthReturnPath(
  value: string | null | undefined,
  callbackPath: string,
): string | null {
  if (!value || value.length > MAX_RETURN_PATH_LENGTH) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) < 0x20) return null;
  let parsed: URL;
  try {
    parsed = new URL(value, 'https://return.invalid');
  } catch {
    return null;
  }
  if (parsed.origin !== 'https://return.invalid') return null;
  if (parsed.pathname === callbackPath) return null;
  return `${parsed.pathname}${parsed.search}`;
}

/**
 * Remembers where to send the browser after the private-app sign-in
 * round trip. Kept on the dispatcher side, keyed by the auth state, because
 * the main app consumes the state record itself.
 */
export async function saveWorkerAuthReturnPath(
  kv: KVNamespace,
  state: string,
  path: string,
): Promise<void> {
  await kv.put(`${AUTH_RETURN_PATH_PREFIX}${state}`, path, {
    expirationTtl: AUTH_STATE_TTL_SECONDS,
  });
}

export function getWorkerAuthBrowserNonce(cookie: string | null): string {
  return cookie && BROWSER_NONCE.test(cookie) ? cookie : generateSecureToken();
}

export async function saveWorkerAuthBrowserBinding(kv: KVNamespace, state: string, nonce: string): Promise<void> {
  await kv.put(`${AUTH_BROWSER_BINDING_PREFIX}${state}`, await sha256Hex(nonce), { expirationTtl: AUTH_STATE_TTL_SECONDS });
}

export async function matchesWorkerAuthBrowserBinding(kv: KVNamespace, state: string, nonce: string): Promise<boolean> {
  if (!BROWSER_NONCE.test(nonce)) return false;
  const stored = await kv.get(`${AUTH_BROWSER_BINDING_PREFIX}${state}`);
  if (!stored || !/^[0-9a-f]{64}$/.test(stored)) return false;
  const digest = await sha256Hex(nonce);
  let difference = 0;
  for (let i = 0; i < digest.length; i++) difference |= digest.charCodeAt(i) ^ stored.charCodeAt(i);
  return difference === 0;
}

export function peekWorkerAuthReturnPath(kv: KVNamespace, state: string): Promise<string | null> {
  return kv.get(`${AUTH_RETURN_PATH_PREFIX}${state}`);
}

export async function deriveDispatcherSessionId(token: string, nonce: string): Promise<string> {
  const input = new TextEncoder().encode(`chiridion-dispatcher-session.v2\n${token}\n${nonce}`);
  return 'ds2_' + base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', input)));
}

/** Reads and deletes the remembered return path for a completed sign-in. */
export async function consumeWorkerAuthReturnPath(
  kv: KVNamespace,
  state: string,
): Promise<string | null> {
  const key = `${AUTH_RETURN_PATH_PREFIX}${state}`;
  const path = await kv.get(key);
  if (path === null) return null;
  await kv.delete(key);
  return path;
}

/** Read and validate an auth state without consuming its single-use token. */
export async function getAuthState(
  kv: KVNamespace,
  state: string,
): Promise<WorkerAuthState | null> {
  const data = await kv.get<WorkerAuthState>(`${AUTH_STATE_PREFIX}${state}`, 'json');
  if (!data) return null;
  const age = Date.now() - data.created_at;
  return age <= AUTH_STATE_TTL_SECONDS * 1000 ? data : null;
}

/**
 * Validate and consume an auth state.
 * Returns the state data and deletes it (single-use).
 * Returns null if state doesn't exist or is invalid.
 */
export async function validateAndConsumeAuthState(
  kv: KVNamespace,
  state: string
): Promise<WorkerAuthState | null> {
  const key = `${AUTH_STATE_PREFIX}${state}`;
  const data = await getAuthState(kv, state);
  if (!data) return null;

  // Delete immediately (single-use)
  await kv.delete(key);

  return data;
}

// ============================================================================
// One-Time Token Functions (stored in APP_KV KV)
// ============================================================================

/**
 * Create a one-time token for session establishment.
 * Returns the full token string (wtok_xxx).
 */
export async function createWorkerAuthToken(
  kv: KVNamespace,
  data: Omit<WorkerAuthToken, 'created_at' | 'security_version'>
): Promise<string> {
  const token = generateSecureToken(TOKEN_PREFIX);
  const tokenData: WorkerAuthToken = {
    ...data,
    security_version: 1,
    created_at: Date.now(),
  };
  await kv.put(
    `${AUTH_TOKEN_PREFIX}${token}`,
    JSON.stringify(tokenData),
    { expirationTtl: AUTH_TOKEN_TTL_SECONDS }
  );
  return token;
}

/**
 * Validate and consume a one-time token.
 * Returns the token data and deletes it (single-use).
 * Returns null if token doesn't exist, is invalid, or has wrong prefix.
 */
export async function validateAndConsumeAuthToken(
  kv: KVNamespace,
  token: string
): Promise<WorkerAuthToken | null> {
  // Validate token prefix
  if (!token.startsWith(TOKEN_PREFIX)) {
    return null;
  }

  const key = `${AUTH_TOKEN_PREFIX}${token}`;
  const data = await kv.get<WorkerAuthToken>(key, 'json');
  if (!data) return null;

  // Delete immediately (single-use)
  await kv.delete(key);

  // Additional timestamp and format validation.
  const now = Date.now();
  if (
    data.security_version !== 1 ||
    !Number.isFinite(data.created_at) ||
    now - data.created_at > AUTH_TOKEN_TTL_SECONDS * 1000 ||
    (data.expires_at !== null && data.expires_at <= now)
  ) {
    return null;
  }

  return data;
}

// ============================================================================
// Dispatcher Session Functions (stored in SESSIONS KV)
// ============================================================================

/**
 * Create a dispatcher session for authenticated worker access.
 * Returns the session ID to store in a cookie.
 */
export async function createDispatcherSession(
  kv: KVNamespace,
  data: Omit<DispatcherSession, 'last_accessed' | 'security_version'>,
  options?: { sessionId?: string },
): Promise<{ sessionId: string; session: DispatcherSession }> {
  const sessionId = options?.sessionId ?? crypto.randomUUID();
  const now = Date.now();
  if (!Number.isFinite(data.created_at)) {
    throw new Error('Invalid dispatcher sign-in time');
  }
  if (data.expires_at !== null && data.expires_at <= now) {
    throw new Error('Cannot create an expired dispatcher session');
  }
  const session: DispatcherSession = {
    ...data,
    security_version: 1,
    created_at: Math.min(data.created_at, now),
    last_accessed: now,
  };
  await kv.put(
    `${DISPATCHER_SESSION_PREFIX}${sessionId}`,
    JSON.stringify(session),
    { expirationTtl: dispatcherSessionTtl(session, now) },
  );
  return { sessionId, session };
}

/**
 * Get a dispatcher session by ID.
 * Returns null if session doesn't exist.
 */
export async function getDispatcherSession(
  kv: KVNamespace,
  sessionId: string,
  { deleteInvalid = true }: { deleteInvalid?: boolean } = {},
): Promise<DispatcherSession | null> {
  const key = `${DISPATCHER_SESSION_PREFIX}${sessionId}`;
  const session = await kv.get<DispatcherSession>(key, 'json');
  if (
    !session ||
    session.security_version !== 1 ||
    (session.expires_at !== null && session.expires_at <= Date.now())
  ) {
    if (session && deleteInvalid) await kv.delete(key);
    return null;
  }
  return session;
}

/**
 * Update the last_accessed timestamp of a dispatcher session.
 * Resets the TTL (sliding window expiration).
 */
export async function touchDispatcherSession(
  kv: KVNamespace,
  sessionId: string
): Promise<DispatcherSession | null> {
  const key = `${DISPATCHER_SESSION_PREFIX}${sessionId}`;
  const session = await getDispatcherSession(kv, sessionId);
  if (!session) return null;

  const now = Date.now();
  session.last_accessed = now;
  await kv.put(key, JSON.stringify(session), {
    expirationTtl: dispatcherSessionTtl(session, now),
  });
  return session;
}

/**
 * Destroy a dispatcher session.
 */
export async function destroyDispatcherSession(
  kv: KVNamespace,
  sessionId: string
): Promise<void> {
  await kv.delete(`${DISPATCHER_SESSION_PREFIX}${sessionId}`);
}

// ============================================================================
// URL Validation
// ============================================================================

export function isWorkerAuthCallbackOriginValid(
  expectedOrigin: string,
  callbackUrl: string,
): boolean {
  try {
    return new URL(expectedOrigin).origin === expectedOrigin &&
      new URL(callbackUrl).origin === expectedOrigin;
  } catch {
    return false;
  }
}

// Cookie name for dispatcher sessions
export const DISPATCHER_SESSION_COOKIE = '__Host-chiridion_run_session';
export const LEGACY_DISPATCHER_SESSION_COOKIE = 'chiridion_run_session';
export const WORKER_AUTH_NONCE_COOKIE = '__Host-chiridion_app_signin';
