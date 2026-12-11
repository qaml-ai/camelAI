import {
  assertTabUser,
  canSelectTabWorkspace,
  readRequestWorkspaceAccess,
  requestTabWorkspace,
  resolveTabWorkspace,
  tabWorkspaceUnavailable,
} from "./tab-workspace.server";
import { mintDoRpcCapability, type DoRpcCapabilityEnv } from "./do-rpc-capability";
import { redirect, type AppLoadContext } from "react-router";
import { getEnv } from "./cloudflare.server";
import {
  getActiveOrgMember,
  isOrgMember,
  orgEntryDenial,
  orgSsoNavigationDenial,
  orgSsoRequirementDenial,
} from "./org-entry.server";
import { createSessionCookieHeader, getRemainingSessionCookieMaxAge, getSignedSessionFromRequest } from "./cookies.server";
import { redirectIfBannedSession } from "./ban.server";
import {
  createSignedSession,
  ENTERPRISE_OIDC_AUTH_SOURCE,
} from "../../workers/main/src/signed-session";
import type { OrgAuthContextBootstrap } from "../../workers/main/src/auth";
import type {
  Organization,
  OrgMembership,
  WorkspaceAccessLevel,
  WorkspaceWithAccess,
} from "@/types";
import type { User } from "@/types";
import type { OnboardingPreferences } from "@/types";
import { type AuthEnv, type SessionData, getAuthEnv } from "./auth-helpers";
import {
  listUserWorkspaces,
  listUserWorkspacesAcrossOrgs,
  listOrgWorkspaces,
  getWorkspace,
} from "./auth-do";
import {
  type LlmProviderConfigRecord,
} from "./llm-provider-config";
import {
  requireAccessMappedOrg,
  tryCloudflareAccessSilentLogin,
  type CloudflareAccessEnv,
} from "./cloudflare-access-auth.server";
import {
  tryPomeriumSilentLogin,
  type PomeriumEnv,
} from "./pomerium-auth.server";
import {
  isProxyAuthSource,
  validateSessionMapsToOrg,
} from "../../workers/main/src/helpers/proxy-auth-providers";
import type { ProxyAuthValidationEnv } from "../../workers/main/src/helpers/proxy-auth-core";
import { retryTransientDurableObjectRead } from "./do-rpc-retry.server";
import { validateOrgSsoSession } from "../../workers/main/src/org-sso";

const LOCAL_AUTH_USER_ID = "local-dev-user";
const LOCAL_AUTH_ORG_ID = "local-dev-org";
const LOCAL_AUTH_EMAIL = "local-dev@camelai.local";
const LOCAL_AUTH_NAME = "Local Dev";

// Request-scoped cache for auth context to avoid duplicate DO RPC calls
// when multiple loaders call requireAuthContext() in the same request
const authContextCache = new WeakMap<Request, Promise<AuthContext | null>>();
const orgSessionCache = new WeakMap<Request, Promise<SessionContext | null>>();
const checkedSessionCache = new WeakMap<Request, Promise<SessionContext | null>>();
const uncheckedSessionCache = new WeakMap<
  Request,
  Promise<SessionContext | null>
>();

// Re-export AuthEnv and getAuthEnv for routes that need them
export { getAuthEnv, type AuthEnv } from "./auth-helpers";

export type Session = SessionData;

export interface SessionContext {
  sessionId: string;
  session: Session;
  createdSessionCookie?: string;
  tabWorkspaceApplied?: boolean;
}

export interface UserContext extends SessionContext {
  user: User;
}

export interface AuthContext extends UserContext {
  currentOrg: Organization;
  currentWorkspace: WorkspaceWithAccess | null;
  orgs: OrgMembership[];
  onboarding: OnboardingPreferences | null;
  /** Workspaces in the current org only (for settings/management) */
  workspaces: WorkspaceWithAccess[];
  /** All workspaces across all orgs (for workspace switcher) */
  allWorkspaces: WorkspaceWithAccess[];
  /** Total workspaces in org (includes ones user may not have access to) */
  orgWorkspaceCount: number;
  /** Email verification status (bundled from UserDO bootstrap) */
  emailVerification: { required: boolean; verified: boolean };
  /** Current org LLM provider config (bundled from OrgDO bootstrap) */
  currentOrgLlmProviderConfig: LlmProviderConfigRecord | null;
  /** A newly authenticated proxy session may need its initial cookie. */
  resignedSessionCookie?: string;
}

export interface SessionWorkspaceAccessContext extends SessionContext {
  orgId: string;
  workspaceId: string;
  userId: string;
  access: WorkspaceAccessLevel;
}

async function tryCreateProxyAuthSessionContext(
  request: Request,
  context: AppLoadContext,
  env: ReturnType<typeof getEnv>,
): Promise<SessionContext | null> {
  const authEnv = getAuthEnv(env);
  // Try each configured reverse-proxy identity provider in order. Only the
  // provider whose assertion header is present on the request returns a
  // session; the others short-circuit to null. A present-but-invalid assertion
  // throws a Response (403/503) and propagates.
  const proxySession =
    (await tryCloudflareAccessSilentLogin(
      request,
      env as unknown as CloudflareAccessEnv,
      authEnv,
    )) ??
    (await tryPomeriumSilentLogin(
      request,
      env as unknown as PomeriumEnv,
      authEnv,
    ));
  if (!proxySession) return null;

  await redirectIfBannedSession(request, context, {
    userId: proxySession.session.user_id,
    userEmail: proxySession.session.user_email,
    orgId: proxySession.session.org_id,
  });

  return {
    sessionId: `signed:${proxySession.session.user_id}`,
    session: proxySession.session,
    createdSessionCookie: proxySession.signedToken,
  };
}

/**
 * Get session from request, returns null if not authenticated.
 * Reads session data from HMAC-signed cookie, then checks UserDO
 * session invalidation to reject tokens issued before a logout.
 */
export async function getSession(
  request: Request,
  context: AppLoadContext,
  options?: { cookieOnly: true } | { orgAccess: "resource" },
): Promise<SessionContext | null> {
  if (options && "cookieOnly" in options) {
    return readDefaultSession(request, context, { checkInvalidation: true });
  }
  // Resource guards authenticate the same cookie and resolve the same tab. Their
  // own OrgDO read must authorize the effective org before serving the resource.
  if (options?.orgAccess === "resource") return getResolvedSession(request, context);
  const cached = orgSessionCache.get(request);
  if (cached) return cached;
  const promise = getResolvedSession(request, context).then(async resolved => {
    if (resolved && !resolved.tabWorkspaceApplied &&
        !await isOrgMember(getEnv(context), resolved.session.user_id, resolved.session.org_id)) {
      return recoverUnavailableCookieOrg(request, context, resolved.session);
    }
    return resolved;
  });
  orgSessionCache.set(request, promise);
  return promise;
}

function getResolvedSession(request: Request, context: AppLoadContext) {
  const cached = checkedSessionCache.get(request);
  if (cached !== undefined) return cached;

  const promise = getSessionUncached(request, context, {
    checkInvalidation: true,
  });
  checkedSessionCache.set(request, promise);
  return promise;
}

function getUncheckedSession(
  request: Request,
  context: AppLoadContext,
): Promise<SessionContext | null> {
  const cached = uncheckedSessionCache.get(request);
  if (cached !== undefined) return cached;

  const checked = checkedSessionCache.get(request);
  if (checked !== undefined) return checked;

  const promise = getSessionUncached(request, context, {
    checkInvalidation: false,
  });
  uncheckedSessionCache.set(request, promise);
  return promise;
}

async function getSessionUncached(
  request: Request,
  context: AppLoadContext,
  options: { checkInvalidation: boolean },
): Promise<SessionContext | null> {
  const cookie = await readDefaultSession(request, context, options);
  if (!cookie) return null;
  const env = getEnv(context);
  const session = await resolveTabWorkspace(request, env, cookie.session);
  const denial = await orgSsoRequirementDenial(request, env, cookie.session, session.org_id);
  if (denial) throw orgSsoNavigationDenial(request, denial);
  return session === cookie.session ? cookie : { ...cookie, session, tabWorkspaceApplied: true };
}

/** Recover a document only after the original cookie passes logout, ban and SSO checks. */
async function recoverUnavailableCookieOrg(
  request: Request, context: AppLoadContext, session: Session, knownMemberships?: { org_id: string }[],
): Promise<null> {
  const url = new URL(request.url);
  if (!["GET", "HEAD"].includes(request.method) || url.pathname.startsWith("/api/")) {
    throw Response.json({ error: "Organization unavailable" }, { status: 403 });
  }
  const env = getEnv(context);
  const user = env.USER.get(env.USER.idFromName(session.user_id));
  const memberships = knownMemberships ?? await retryTransientDurableObjectRead("UserDO.getOrgs", () => user.getOrgs());
  for (const { org_id: orgId } of memberships) {
    if (orgId === session.org_id) continue;
    const denial = await orgEntryDenial(request, env, session, orgId);
    if (denial?.status === 503) throw denial;
    if (denial) continue;
    const workspaces = await listUserWorkspaces(getAuthEnv(env), session.user_id, orgId);
    const token = await createSignedSession(env.TOKEN_SIGNING_SECRET, {
      ...session, org_id: orgId, workspace_id: workspaces[0]?.id ?? null,
    });
    throw redirect(url.href, {
      headers: { "Set-Cookie": createSessionCookieHeader(token, request, getRemainingSessionCookieMaxAge(session)) },
    });
  }
  // With no usable membership, protected layouts redirect to sign-in and the public login layout can render.
  return null;
}

async function readDefaultSession(
  request: Request,
  context: AppLoadContext,
  options: { checkInvalidation: boolean },
): Promise<SessionContext | null> {
  const result = await authenticateDefaultSession(request, context, options);
  if (result) assertTabUser(request, result.session.user_id);
  return result;
}

async function authenticateDefaultSession(
  request: Request,
  context: AppLoadContext,
  options: { checkInvalidation: boolean },
): Promise<SessionContext | null> {
  const env = getEnv(context);
  const signedSession = await getSignedSessionFromRequest(request, env.TOKEN_SIGNING_SECRET);
  // An explicit switch signs a real cookie for the local dev user, too.
  if (signedSession?.user_id !== LOCAL_AUTH_USER_ID) {
    const bypass = await getLocalAuthBypassSession(request, context);
    if (bypass) return bypass;
  }
  if (!signedSession) {
    return tryCreateProxyAuthSessionContext(request, context, env);
  }

  if (!(await validateOrgSsoSession(env, signedSession))) {
    return null;
  }

  if (isProxyAuthSource(signedSession.auth_source)) {
    // Read-only revalidation: confirm the live proxy identity still maps to
    // the session org without re-running the mutating provisioning flow when
    // the cookie still matches. If it no longer matches, immediately run the
    // silent login path so the current identity can replace the stale signed
    // cookie.
    const proxyValidation = await validateSessionMapsToOrg(
      request,
      env as unknown as ProxyAuthValidationEnv,
      signedSession,
    );
    if (proxyValidation === "unavailable") {
      throw new Response(
        "Identity proxy validation is temporarily unavailable",
        { status: 503 },
      );
    }
    if (proxyValidation !== "valid") {
      return tryCreateProxyAuthSessionContext(request, context, env);
    }
  }

  // The ban check (KV) and the logout-invalidation check (UserDO) are
  // independent reads: run them together, then apply them in the same order
  // (a ban redirects even when the session was also invalidated).
  const pin = requestTabWorkspace(request);
  // Full auth normally checks invalidation in its bundled bootstrap. A different
  // pin must be resolved only after the original session is validated.
  const url = new URL(request.url);
  const linkSelection = /^\/chat\/[^/]+/.test(url.pathname) || url.searchParams.has("workspaceId");
  const differentPin = pin && (pin.orgId !== signedSession.org_id || pin.workspaceId !== signedSession.workspace_id);
  const [banCheck, invalidationCheck] = await Promise.allSettled([
    redirectIfBannedSession(request, context, {
      userId: signedSession.user_id,
      userEmail: signedSession.user_email,
      orgId: signedSession.org_id,
    }),
    options.checkInvalidation || differentPin || linkSelection
      ? (() => {
          // Check if this session was created before a logout invalidation.
          const authEnv = getAuthEnv(env);
          const userStub = authEnv.USER.get(
            authEnv.USER.idFromName(signedSession.user_id),
          );
          return retryTransientDurableObjectRead(
            "UserDO.getSessionInvalidatedAt",
            () => userStub.getSessionInvalidatedAt(),
          );
        })()
      : Promise.resolve(null),
  ]);
  if (banCheck.status === "rejected") throw banCheck.reason;
  if (invalidationCheck.status === "rejected") throw invalidationCheck.reason;
  const invalidatedAt = invalidationCheck.value;
  if (invalidatedAt && signedSession.created_at < invalidatedAt) {
    return null;
  }

  // Map signed session data to SessionData format (compatible with existing code)
  const session: SessionData = {
    user_id: signedSession.user_id,
    org_id: signedSession.org_id,
    workspace_id: signedSession.workspace_id,
    created_at: signedSession.created_at,
    last_accessed: signedSession.created_at,
    expires_at: signedSession.expires_at,
    sso_connection_id: signedSession.sso_connection_id,
    sso_config_version: signedSession.sso_config_version,
    user_name: signedSession.user_name,
    user_email: signedSession.user_email,
    auth_source: signedSession.auth_source ?? null,
  };

  // sessionId is a placeholder — with signed cookies, the cookie IS the session
  return { sessionId: `signed:${signedSession.user_id}`, session };
}

function getRuntimeEnvValue(
  env: Record<string, unknown>,
  key: string,
): string | undefined {
  const bindingValue = env[key];
  if (typeof bindingValue === "string") return bindingValue;

  const processEnv = (globalThis as unknown as {
    process?: { env?: Record<string, string | undefined> };
  }).process?.env;
  return processEnv?.[key];
}

function envFlagEnabled(value: string | undefined): boolean {
  if (!value) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function isLocalhostRequest(request: Request, extraHosts?: string): boolean {
  const hostname = new URL(request.url).hostname;
  if (hostname === "localhost" || hostname === "127.0.0.1") return true;
  return (extraHosts || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
    .includes(hostname.toLowerCase());
}

async function getLocalAuthBypassSession(
  request: Request,
  context: AppLoadContext,
): Promise<SessionContext | null> {
  const env = getEnv(context);
  if (
    !envFlagEnabled(
      getRuntimeEnvValue(
        env as unknown as Record<string, unknown>,
        "LOCAL_AUTH_BYPASS",
      ),
    ) ||
    !isLocalhostRequest(
      request,
      getRuntimeEnvValue(
        env as unknown as Record<string, unknown>,
        "LOCAL_AUTH_BYPASS_HOSTS",
      ),
    )
  ) {
    return null;
  }

  const authEnv = getAuthEnv(env);
  const email =
    getRuntimeEnvValue(
      env as unknown as Record<string, unknown>,
      "LOCAL_AUTH_USER_EMAIL",
    ) ??
    LOCAL_AUTH_EMAIL;
  const name =
    getRuntimeEnvValue(
      env as unknown as Record<string, unknown>,
      "LOCAL_AUTH_USER_NAME",
    ) ??
    LOCAL_AUTH_NAME;

  const userStub = authEnv.USER.get(authEnv.USER.idFromName(LOCAL_AUTH_USER_ID));
  let profile = await userStub.getProfile();
  if (!profile) {
    await authEnv.EMAIL_TO_USER.put(
      `email:${email.toLowerCase()}`,
      LOCAL_AUTH_USER_ID,
    );
    await authEnv.EMAIL_TO_USER.put(
      "oauth:github:local-dev",
      LOCAL_AUTH_USER_ID,
    );
    profile = await userStub.createUserFromOAuth(
      LOCAL_AUTH_USER_ID,
      email.toLowerCase(),
      name,
      "github",
      "local-dev",
    );
  }

  const orgStub = authEnv.ORG.get(authEnv.ORG.idFromName(LOCAL_AUTH_ORG_ID));
  let orgInfo: Organization | null = await orgStub.getInfo();
  let workspaceId: string | null = null;

  if (!orgInfo) {
    const created = await orgStub.createOrg(
      LOCAL_AUTH_ORG_ID,
      "Local Dev",
      LOCAL_AUTH_USER_ID,
    );
    orgInfo = created.org;
    workspaceId = created.defaultWorkspaceId;
    await userStub.addOrg(LOCAL_AUTH_ORG_ID, "owner", workspaceId);
  } else {
    const workspaces = await orgStub.getWorkspaces();
    workspaceId =
      workspaces.find((workspace) => !workspace.archived)?.id ?? null;

    if (!(await orgStub.isMember(LOCAL_AUTH_USER_ID))) {
      await orgStub.addMember(LOCAL_AUTH_USER_ID, "owner", LOCAL_AUTH_USER_ID);
    }
    if (!(await userStub.hasOrg(LOCAL_AUTH_ORG_ID))) {
      await userStub.addOrg(LOCAL_AUTH_ORG_ID, "owner", workspaceId);
    }
  }

  if (!orgInfo) {
    return null;
  }

  if (orgInfo.billing_status !== "enterprise") {
    orgInfo = await orgStub.updateBillingState({
      billing_status: "enterprise",
      billing_plan: "enterprise",
      billing_seat_count: Math.max(orgInfo.billing_seat_count ?? 1, 1),
    });
    if (!orgInfo) {
      return null;
    }
  }

  if (workspaceId) {
    const workspaceStub = authEnv.WORKSPACE.get(
      authEnv.WORKSPACE.idFromName(workspaceId),
    );
    await (
      orgStub as unknown as {
        setWorkspaceAccess(
          workspaceId: string,
          userId: string,
          accessLevel: WorkspaceAccessLevel,
          actorId: string,
        ): Promise<void>;
      }
    ).setWorkspaceAccess(
      workspaceId,
      LOCAL_AUTH_USER_ID,
      "full",
      LOCAL_AUTH_USER_ID,
    );
    await workspaceStub.setMemberAccess(
      LOCAL_AUTH_USER_ID,
      "full",
      LOCAL_AUTH_USER_ID,
    );
  }

  const onboarding = await userStub.getOnboarding();
  if (!onboarding?.completed_at) {
    await userStub.updateOnboarding({ completed_at: Date.now() });
  }

  const now = Date.now();
  return {
    sessionId: "local-dev",
    session: {
      user_id: profile.id,
      org_id: orgInfo.id,
      workspace_id: workspaceId,
      created_at: now,
      last_accessed: now,
      user_name: profile.name,
      user_email: profile.email,
    },
  };
}

async function getOrgAuthContextBootstrap(
  env: DoRpcCapabilityEnv,
  orgStub: ReturnType<AuthEnv["ORG"]["get"]>,
  userId: string,
): Promise<OrgAuthContextBootstrap> {
  return retryTransientDurableObjectRead(
    "OrgDO.getAuthContextBootstrap",
    async () =>
      (
        orgStub as unknown as {
          getAuthContextBootstrap(
            userId: string,
            capability: string,
          ): Promise<OrgAuthContextBootstrap>;
        }
      ).getAuthContextBootstrap(userId, await mintDoRpcCapability(env, "OrgDO.getAuthContextBootstrap")),
  );
}

/**
 * Require authentication - redirects to login if not authenticated
 */
export async function requireSession(
  request: Request,
  context: AppLoadContext,
  options?: { cookieOnly: true } | { orgAccess: "resource" },
): Promise<SessionContext> {
  const sessionContext = await getSession(request, context, options);
  if (!sessionContext) throw loginRedirect(request);
  return sessionContext;
}

function loginRedirect(request: Request) {
  const url = new URL(request.url);
  return redirect(`/login?redirect=${encodeURIComponent(url.pathname + url.search)}`);
}

/**
 * Require workspace access using session + targeted DO checks (no full auth context).
 */
export async function requireSessionWorkspaceAccess(
  request: Request,
  context: AppLoadContext,
  workspaceIdOverride?: string,
  options: {
    requireWrite?: boolean;
    /** Filled with where the time went: `session` and `access` (ms since the call). */
    timings?: { session?: number; access?: number };
  } = {},
): Promise<SessionWorkspaceAccessContext> {
  const startedAt = Date.now();
  const env = getEnv(context);
  // The workspace reads only need the ids the signed cookie names, so they
  // start alongside the session's own checks (ban, logout invalidation, SSO)
  // instead of after them. Nothing is decided from them until the session is
  // validated, and they are used only when the validated session names the
  // same org, workspace and user; otherwise they are read again.
  const peeked = await getSignedSessionFromRequest(request, env.TOKEN_SIGNING_SECRET).catch(() => null);
  const peekedWorkspaceId = workspaceIdOverride ?? peeked?.workspace_id;
  const pin = requestTabWorkspace(request);
  if (peeked && peekedWorkspaceId && (!pin || (pin.orgId === peeked.org_id && pin.workspaceId === peeked.workspace_id))) {
    // The validated path below reuses the request-scoped promise if all ids
    // match. Only speculate for the cookie default, never an unvalidated pin.
    void readRequestWorkspaceAccess(request, env, peeked.org_id, peekedWorkspaceId, peeked.user_id).catch(() => {});
  }

  const sessionContext = await requireSession(request, context, { orgAccess: "resource" });
  if (options.timings) options.timings.session = Date.now() - startedAt;
  const { session } = sessionContext;
  const orgId = session.org_id;
  const workspaceId = workspaceIdOverride ?? session.workspace_id;
  const userId = session.user_id;

  if (!orgId) {
    throw Response.json({ error: "No organization selected" }, { status: 400 });
  }
  if (!workspaceId) {
    // No workspace RPC will run, so apply the standalone org-entry check.
    await requireSession(request, context);
    throw Response.json({ error: "No workspace selected" }, { status: 400 });
  }

  const { orgAccess, access } = await readRequestWorkspaceAccess(request, env, orgId, workspaceId, userId);
  if (options.timings) options.timings.access = Date.now() - startedAt;
  if (orgAccess !== "member" && !sessionContext.tabWorkspaceApplied) {
    await recoverUnavailableCookieOrg(request, context, session);
    throw loginRedirect(request);
  }
  if (access === "none") {
    throw Response.json({ error: "Workspace not found" }, { status: 404 });
  }
  if (options.requireWrite && access !== "full") {
    throw Response.json({ error: "Forbidden" }, { status: 403 });
  }

  return {
    ...sessionContext,
    orgId,
    workspaceId,
    userId,
    access,
  };
}

/** Authorize the organization named in an API path, even if the browser default has changed. */
export async function requirePathOrgSession(request: Request, context: AppLoadContext, orgId: string, role?: "admin") {
  const cookie = await getSession(request, context, { cookieOnly: true });
  if (!cookie) throw Response.json({ error: "Unauthorized" }, { status: 401 });
  const env = getEnv(context);
  const member = orgId ? getActiveOrgMember(env, cookie.session.user_id, orgId) : Promise.resolve(null);
  const denial = await orgEntryDenial(request, env, cookie.session, orgId, member.then(Boolean));
  if (denial) throw denial;
  if (role === "admin") {
    const memberRole = (await member)?.role;
    if (memberRole !== "admin" && memberRole !== "owner") {
      throw Response.json({ error: "Only organization admins can manage these settings" }, { status: 403 });
    }
  }
  return cookie.session;
}

/**
 * Get user context (session + user profile)
 */
export async function getUserContext(
  request: Request,
  context: AppLoadContext,
  options?: { cookieOnly: true },
): Promise<UserContext | null> {
  const sessionContext = await getSession(request, context, options);
  if (!sessionContext) return null;

  const env = getEnv(context);
  const authEnv = getAuthEnv(env);
  const profile = await retryTransientDurableObjectRead(
    "UserDO.getProfile",
    () =>
      authEnv.USER.get(
        authEnv.USER.idFromName(sessionContext.session.user_id),
      ).getProfile(),
  );
  if (!profile) return null;

  return {
    ...sessionContext,
    user: profile,
  };
}

/**
 * Require user context - redirects to login if not authenticated
 */
export async function requireUserContext(
  request: Request,
  context: AppLoadContext,
  options?: { cookieOnly: true },
): Promise<UserContext> {
  const userContext = await getUserContext(request, context, options);

  if (!userContext) {
    const url = new URL(request.url);
    const redirectTo = encodeURIComponent(url.pathname + url.search);
    throw redirect(`/login?redirect=${redirectTo}`);
  }

  return userContext;
}

/**
 * Get full auth context including org, workspace, and memberships.
 * Uses request-scoped caching to avoid duplicate DO RPC calls when
 * multiple loaders call this in the same request.
 */
export async function getAuthContext(
  request: Request,
  context: AppLoadContext,
): Promise<AuthContext | null> {
  // Check cache first - returns the same promise if already in flight
  const cached = authContextCache.get(request);
  if (cached !== undefined) {
    return cached;
  }

  // Create and cache the promise immediately to dedupe concurrent calls
  const promise = getAuthContextUncached(request, context);
  authContextCache.set(request, promise);
  return promise;
}

/**
 * Internal uncached implementation of getAuthContext
 */
async function getAuthContextUncached(
  request: Request,
  context: AppLoadContext,
  useCookieFallback = false,
): Promise<AuthContext | null> {
  // getAuthBootstrap() below includes sessionInvalidatedAt, so this path
  // avoids an extra UserDO.getSessionInvalidatedAt() RPC per full auth load.
  const sessionContext = useCookieFallback
    ? await readDefaultSession(request, context, { checkInvalidation: true })
    : await getUncheckedSession(request, context);
  if (!sessionContext) {
    console.warn("[auth] getAuthContext returning null: no session");
    return null;
  }

  const env = getEnv(context);
  if (useCookieFallback) {
    const denial = await orgSsoRequirementDenial(request, env, sessionContext.session, sessionContext.session.org_id);
    if (denial) throw orgSsoNavigationDenial(request, denial);
  }
  const authEnv = getAuthEnv(env);
  const userStub = authEnv.USER.get(
    authEnv.USER.idFromName(sessionContext.session.user_id),
  );
  const currentOrgStub = authEnv.ORG.get(
    authEnv.ORG.idFromName(sessionContext.session.org_id),
  );
  const [authBootstrap, currentOrgBootstrap] = await Promise.all([
    retryTransientDurableObjectRead("UserDO.getAuthBootstrap", () =>
      userStub.getAuthBootstrap(),
    ),
    getOrgAuthContextBootstrap(
      env,
      currentOrgStub,
      sessionContext.session.user_id,
    ),
  ]);
  const {
    info: orgInfo,
    member: currentOrgMember,
    workspaces: currentOrgWorkspaces,
    llmProviderConfig: currentOrgLlmProviderConfig,
  } = currentOrgBootstrap;
  const profile = authBootstrap.profile;
  if (!profile) {
    console.warn("[auth] getAuthContext returning null: profile is null", {
      user_id: sessionContext.session.user_id,
      org_id: sessionContext.session.org_id,
      workspace_id: sessionContext.session.workspace_id,
    });
    return null;
  }
  // Check if this session was created before a logout invalidation
  if (
    authBootstrap.sessionInvalidatedAt &&
    sessionContext.session.created_at < authBootstrap.sessionInvalidatedAt
  ) {
    console.warn("[auth] getAuthContext returning null: session invalidated", {
      user_id: sessionContext.session.user_id,
      session_created_at: sessionContext.session.created_at,
      invalidated_at: authBootstrap.sessionInvalidatedAt,
    });
    return null;
  }
  if (!orgInfo || orgInfo.archived || !currentOrgMember) {
    if (sessionContext.tabWorkspaceApplied && !useCookieFallback) {
      if (request.method !== "GET" && request.method !== "HEAD") throw tabWorkspaceUnavailable();
      return getAuthContextUncached(request, context, true);
    }
    return recoverUnavailableCookieOrg(request, context, sessionContext.session, authBootstrap.orgs);
  }
  const currentOrg: Organization = orgInfo;
  const onboarding = authBootstrap.onboarding;
  // Build the membership list straight from the already-loaded bootstrap, WITHOUT
  // a per-org ORG.getInfo() RPC. Those RPCs (one per org, only to fetch each
  // org's name + archived flag) dominated auth latency on every authenticated
  // page load — a single cold OrgDO could stall the whole request ~1.4s. The
  // critical path only needs the current org's name; the workspace switcher
  // lazy-loads the full named/archived-filtered list via GET /api/orgs. Other
  // consumers use org_id/role only. (Archived orgs the user still belongs to may
  // appear here until the switcher's lazy fetch filters them — a benign cosmetic
  // edge; current-org permissions are always correct.)
  let orgs: OrgMembership[] = authBootstrap.orgs.map((membership) => ({
    org_id: membership.org_id,
    org_name: membership.org_id === currentOrg.id ? currentOrg.name : "",
    role: membership.role,
    joined_at: membership.joined_at,
    last_workspace_id: membership.last_workspace_id ?? null,
  }));

  // OrgDO is the source of truth for role checks. If UserDO role data is stale
  // for the active org, reconcile it in-memory so current request permissions/UI
  // reflect the effective org role.
  if (currentOrgMember) {
    const currentOrgIndex = orgs.findIndex(
      (membership) => membership.org_id === currentOrg.id,
    );
    if (currentOrgIndex === -1) {
      orgs = [
        ...orgs,
        {
          org_id: currentOrg.id,
          org_name: currentOrg.name,
          role: currentOrgMember.role,
          joined_at: currentOrgMember.joined_at,
          last_workspace_id: null,
        },
      ];
    } else if (orgs[currentOrgIndex].role !== currentOrgMember.role) {
      orgs = orgs.map((membership, index) =>
        index === currentOrgIndex
          ? {
              ...membership,
              role: currentOrgMember.role,
            }
          : membership,
      );
    }
  }

  if (sessionContext.session.auth_source === ENTERPRISE_OIDC_AUTH_SOURCE) {
    orgs = orgs.filter((membership) => membership.org_id === currentOrg.id);
  }

  const userContext: UserContext = {
    ...sessionContext,
    user: profile,
  };

  // Get all workspaces across all orgs (for workspace switcher).
  let allWorkspaces = await listUserWorkspacesAcrossOrgs(
    authEnv,
    sessionContext.session.user_id,
    orgs,
    {
      preloadedWorkspacesByOrgId: new Map([
        [currentOrg.id, currentOrgWorkspaces],
      ]),
      session: sessionContext.session,
    },
  );

  // Workspaces in the current org only (for settings/management).
  // Derive from allWorkspaces to avoid duplicate current-org RPC traversal.
  let workspaces = allWorkspaces.filter((ws) => ws.org_id === currentOrg.id);

  // Check if org has workspaces the user can't access (only when user has none)
  let orgWorkspaceCount = workspaces.length;
  if (workspaces.length === 0) {
    try {
      const allOrgWorkspaces = await listOrgWorkspaces(authEnv, currentOrg.id);
      orgWorkspaceCount = allOrgWorkspaces.length;
    } catch (error) {
      console.warn("[auth] failed to count current org workspaces", {
        user_id: sessionContext.session.user_id,
        org_id: currentOrg.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Select current workspace - must be from current org to maintain consistency
  // If no workspaces in current org, currentWorkspace will be null and UI shows NoWorkspacesError
  const sessionWorkspaceId = sessionContext.session.workspace_id;
  let sessionWorkspaceStillValid = sessionWorkspaceId
    ? workspaces.some((ws) => ws.id === sessionWorkspaceId)
    : false;

  if (sessionWorkspaceId && !sessionWorkspaceStillValid) {
    try {
      const sessionWorkspace = await getWorkspace(authEnv, sessionWorkspaceId);
      if (sessionWorkspace?.org_id === currentOrg.id && !sessionWorkspace.archived) {
        const accessLevel = await retryTransientDurableObjectRead(
          "OrgDO.getWorkspaceAccess",
          () =>
            (
              currentOrgStub as unknown as {
                getWorkspaceAccess(
                  workspaceId: string,
                  userId: string,
                ): Promise<WorkspaceAccessLevel>;
              }
            ).getWorkspaceAccess(
              sessionWorkspaceId,
              sessionContext.session.user_id,
            ),
        );
        if (accessLevel !== "none") {
          const workspaceWithAccess: WorkspaceWithAccess = {
            ...sessionWorkspace,
            access_level: accessLevel,
          };
          allWorkspaces = [
            ...allWorkspaces.filter((ws) => ws.id !== workspaceWithAccess.id),
            workspaceWithAccess,
          ];
          workspaces = [
            ...workspaces.filter((ws) => ws.id !== workspaceWithAccess.id),
            workspaceWithAccess,
          ];
          orgWorkspaceCount = Math.max(orgWorkspaceCount, workspaces.length);
          sessionWorkspaceStillValid = true;
        }
      }
    } catch (error) {
      console.warn("[auth] failed to load session workspace fallback", {
        user_id: sessionContext.session.user_id,
        org_id: currentOrg.id,
        workspace_id: sessionWorkspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const currentWorkspace = sessionWorkspaceStillValid
    ? workspaces.find((ws) => ws.id === sessionWorkspaceId)!
    : (sessionContext.tabWorkspaceApplied && !sessionWorkspaceId && !["GET", "HEAD"].includes(request.method)
        ? null : workspaces[0] ?? null);

  // A fallback belongs to this render. Only an explicit switch saves a new default.
  const newWorkspaceId = currentWorkspace?.id ?? null;
  const tabSelection = useCookieFallback || sessionContext.tabWorkspaceApplied || requestTabWorkspace(request);
  if (newWorkspaceId !== sessionWorkspaceId && tabSelection && sessionWorkspaceId) {
    if (request.method !== "GET" && request.method !== "HEAD") throw tabWorkspaceUnavailable();
    if (sessionContext.tabWorkspaceApplied) {
      // Access changed between the pin check and the bootstrap. Restart the
      // read from the browser default without reapplying the link or pin.
      return getAuthContextUncached(request, context, true);
    }
  }
  return {
    ...userContext,
    currentOrg,
    currentWorkspace,
    orgs,
    onboarding,
    workspaces,
    allWorkspaces,
    orgWorkspaceCount,
    emailVerification: authBootstrap.emailVerification,
    currentOrgLlmProviderConfig,
    resignedSessionCookie: sessionContext.createdSessionCookie,
  };
}

/**
 * Require full auth context - redirects to login if not authenticated
 */
export async function requireAuthContext(
  request: Request,
  context: AppLoadContext,
): Promise<AuthContext> {
  const authContext = await getAuthContext(request, context);

  if (!authContext) {
    const url = new URL(request.url);
    const redirectTo = encodeURIComponent(url.pathname + url.search);
    throw redirect(`/login?redirect=${redirectTo}`);
  }

  return authContext;
}

export function canUseSuperuserAccess(
  context: Pick<UserContext, "user" | "session">,
): boolean {
  return Boolean(
    context.user.is_superuser &&
      context.user.email_verified_at != null &&
      context.session.auth_source !== ENTERPRISE_OIDC_AUTH_SOURCE,
  );
}

/**
 * Require superuser access - redirects to home if not a superuser
 */
export async function requireSuperuser(
  request: Request,
  context: AppLoadContext,
): Promise<AuthContext> {
  const authContext = await requireAuthContext(request, context);

  if (!canUseSuperuserAccess(authContext)) {
    throw redirect("/");
  }

  return authContext;
}

// TODO: Viewer role (deferred): When viewer role enforcement is added, route guards
// should deny viewers access to chat, connections, and any write operations.
// Viewers should only be able to view workspace apps (including private/unpublished ones).
// See the OrgRole type in types.ts for the full planned behavior.

export function hasCachedOrgAdminRole(auth: AuthContext, orgId: string): boolean {
  const membership = auth.orgs.find((org) => org.org_id === orgId);
  return membership?.role === "owner" || membership?.role === "admin";
}

export async function hasOrgAdminAccess(auth: AuthContext, orgId: string, env: AuthEnv): Promise<boolean> {
  // Only the active session org's cached role has been reconciled against OrgDO.
  if (orgId === auth.session.org_id && hasCachedOrgAdminRole(auth, orgId)) return true;
  return env.ORG.get(env.ORG.idFromName(orgId)).isAdmin(auth.user.id);
}

/**
 * Require org admin access
 */
export async function requireOrgAdmin(
  request: Request,
  context: AppLoadContext,
  orgId: string,
): Promise<AuthContext> {
  const authContext = await requireAuthContext(request, context);
  const env = getEnv(context);
  const isCurrentSessionOrg = orgId === authContext.session.org_id;

  if (!isCurrentSessionOrg) {
    const mappedOrgError = await requireAccessMappedOrg(
      request,
      env,
      authContext.session,
      orgId,
    );
    if (mappedOrgError) {
      throw mappedOrgError;
    }
    const denial = await orgSsoRequirementDenial(request, env, authContext.session, orgId);
    if (denial) throw orgSsoNavigationDenial(request, denial);
  }

  if (!await hasOrgAdminAccess(authContext, orgId, getAuthEnv(env))) {
    throw redirect("/");
  }

  return authContext;
}

/**
 * Require workspace access
 */
export async function requireWorkspaceAccess(
  request: Request,
  context: AppLoadContext,
  workspaceId: string,
  requiredLevel: "full" | "any" = "any",
): Promise<AuthContext> {
  const authContext = await requireAuthContext(request, context);

  // Check if workspace exists in user's accessible workspaces
  const workspace = authContext.allWorkspaces.find(
    (ws) => ws.id === workspaceId,
  );
  if (
    !workspace ||
    (authContext.session.auth_source === ENTERPRISE_OIDC_AUTH_SOURCE &&
      workspace.org_id !== authContext.session.org_id)
  ) {
    throw redirect("/");
  }

  const env = getEnv(context);
  if (workspace.org_id !== authContext.session.org_id &&
      !await canSelectTabWorkspace(request, env, authContext.session, workspace.org_id, workspaceId)) {
    throw redirect("/");
  }
  const orgStub = env.ORG.get(env.ORG.idFromName(workspace.org_id));
  const accessLevel = await retryTransientDurableObjectRead(
    "OrgDO.getWorkspaceAccess",
    () =>
      (
        orgStub as unknown as {
          getWorkspaceAccess(
            workspaceId: string,
            userId: string,
          ): Promise<WorkspaceAccessLevel>;
        }
      ).getWorkspaceAccess(workspaceId, authContext.user.id),
  );

  if (accessLevel === "none") {
    throw redirect("/");
  }

  if (requiredLevel === "full" && accessLevel !== "full") {
    throw redirect("/");
  }

  return authContext;
}
