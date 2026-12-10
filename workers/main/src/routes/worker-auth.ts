/**
 * Worker Auth Route
 *
 * Handles cross-domain authentication for private worker access.
 * This route is called by the dispatcher when a user tries to access
 * a private worker on *.camelai.app (cross-site).
 *
 * Flow:
 * 1. Dispatcher redirects here with ?state={uuid}
 * 2. We validate the user is logged in
 * 3. We read the auth state and validate the session and org membership
 * 4. We consume the auth state
 * 5. We create a one-time token
 * 6. We redirect back to dispatcher callback with token and state
 */

import type { RouteContext } from '../types.js';
import { isAdmittedOrgMember } from '../../../../src/lib/org-entry.server.js';
import { checkAppViewerAccess } from '../app-viewer-access.js';
import { getWorkerAccessInfo } from '../../../dispatcher/src/access-control.js';
import { resolveRegistryScriptName } from '../../../dispatcher/src/public-access.js';
import { isUserBanned } from '../ban-list.js';
import { text } from '../helpers/response.js';
import { getSignedSessionFromRequest } from '../cookies.js';
import { checkOrgSsoRequirement } from '../org-sso.js';
import {
  getAuthState,
  validateAndConsumeAuthState,
  createWorkerAuthToken,
  type WorkerAuthState,
} from '../worker-auth.js';
import { validateSessionIdentityMapsToOrg } from '../helpers/proxy-auth-providers.js';
import { ENTERPRISE_OIDC_AUTH_SOURCE } from '../signed-session.js';
import type { OrgDO, UserDO } from '../auth.js';
import {
  errorResponse,
  error403Page,
  error404Page,
  workerAuthExpiredPage,
  workerAuthWrongOrgPage,
} from '../../../dispatcher/src/error-pages.js';

// Auth callback path on dispatcher domain
const AUTH_CALLBACK_PATH = '/__chiridion_auth/callback';

function getOrgStub(env: RouteContext['env'], orgId: string) {
  const namespace = env.ORG as DurableObjectNamespace<OrgDO>;
  return namespace.get(namespace.idFromName(orgId));
}

/** Every handoff redirect: never cached, and no Referer for the next hop. */
function handoffRedirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

function loginRedirect(url: URL): Response {
  const loginUrl = new URL('/login', url.origin);
  loginUrl.searchParams.set('redirect', `${url.pathname}${url.search}`);
  return handoffRedirect(loginUrl.toString());
}

function ssoHandoffRedirect(url: URL, slug: string, state: string): Response {
  const ssoUrl = new URL(`/sso/${encodeURIComponent(slug)}`, url.origin);
  ssoUrl.searchParams.set('redirect', `/auth/worker?${new URLSearchParams({ state })}`);
  return handoffRedirect(ssoUrl.toString());
}

function authErrorResponse(
  env: RouteContext['env'],
  page: (homeUrl: string) => Parameters<typeof errorResponse>[0],
): Response {
  const homeUrl = new URL(env.WORKER_BASE_URL || 'https://camelai.dev').origin;
  const response = errorResponse(page(homeUrl));
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

/**
 * The OrgDO app a handoff state is for. A dispatcher older than
 * `app_script_name` stored its hostname parse, which cuts an app host like
 * `sales--q4--acme-85b` at the first "--" (`sales`). That host's whole first
 * label is its registry key, so resolve the name through the registry record
 * instead, exactly as the dispatcher's own admission does. A custom domain's
 * name already came from its registry mapping. Null when nothing resolves.
 */
async function resolveHandoffAppName(env: RouteContext['env'], state: WorkerAuthState): Promise<string | null> {
  if (state.app_script_name) return state.app_script_name;
  let hostname: string;
  try {
    hostname = new URL(state.return_url).hostname.toLowerCase();
  } catch {
    return null;
  }
  const label = hostname.split('.')[0] ?? '';
  if (!label.includes('--') || !label.startsWith(`${state.script_name}--`)) return state.script_name;
  if (await env.APP_KV.get(`custom_domain_host:${hostname}`)) return state.script_name;
  const record = await getWorkerAccessInfo(env.APP_KV, label);
  if (!record || record.org_id !== state.required_org_id) return null;
  return resolveRegistryScriptName(label, record);
}

export async function handleWorkerAuth({ req, env, url }: RouteContext): Promise<Response> {
  const state = url.searchParams.get('state');

  if (!state) {
    return authErrorResponse(env, workerAuthExpiredPage);
  }

  // Keep the state until a verified identity can finish the same handoff.
  const session = await getSignedSessionFromRequest(req, env.TOKEN_SIGNING_SECRET);
  const stateData = await getAuthState(env.APP_KV, state);
  if (!stateData) {
    return session ? authErrorResponse(env, workerAuthExpiredPage) : loginRedirect(url);
  }

  // Check if this session was invalidated (e.g. by logout), and read the
  // user's ban record directly: ban-time session invalidation is best-effort.
  if (session) {
    const userNs = env.USER as DurableObjectNamespace<UserDO>;
    const [invalidatedAt, userBan] = await Promise.all([
      userNs.get(userNs.idFromName(session.user_id)).getSessionInvalidatedAt(),
      isUserBanned(env.APP_KV, { userId: session.user_id, email: session.user_email }),
    ]);
    if (invalidatedAt && session.created_at < invalidatedAt) {
      return loginRedirect(url);
    }
    if (userBan) {
      return handoffRedirect(new URL('/banned', url.origin).toString());
    }
  }

  // A direct enterprise session still goes through the existing same-org and
  // current provider checks below. Ordinary sessions must authenticate with
  // the app's SSO provider before they can mint any dispatcher grant.
  if (session?.auth_source !== ENTERPRISE_OIDC_AUTH_SOURCE) {
    try {
      if (await checkOrgSsoRequirement(env, session, stateData.required_org_id) === 'sso_required') {
        const org = await getOrgStub(env, stateData.required_org_id).getInfo();
        if (!org?.slug || org.archived || org.billing_status !== 'enterprise') {
          return authErrorResponse(env, error403Page);
        }
        return ssoHandoffRedirect(url, org.slug, state);
      }
    } catch (error) {
      console.error('Could not check private-app SSO requirement', error);
      return text('Organization check is temporarily unavailable', 503);
    }
  }

  if (!session) return loginRedirect(url);

  // Persisted membership can outlive a revoked proxy group. Check the live
  // identity against the app's org even when the cookie selects another org.
  const proxyValidation = await validateSessionIdentityMapsToOrg(
    req,
    env,
    session,
    stateData.required_org_id,
  );
  if (proxyValidation === 'unavailable') {
    return text('Identity proxy validation is temporarily unavailable', 503);
  }
  if (proxyValidation === 'identity_changed' ||
      (proxyValidation === 'invalid' && session.auth_source !== ENTERPRISE_OIDC_AUTH_SOURCE)) {
    return loginRedirect(url);
  }
  if (proxyValidation !== 'valid') {
    let switchOrg: { name: string; slug: string; returnPath: string } | undefined;
    if (session.auth_source === ENTERPRISE_OIDC_AUTH_SOURCE) {
      try {
        if (await isAdmittedOrgMember(env, session.user_id, stateData.required_org_id)) {
          const orgStub = getOrgStub(env, stateData.required_org_id);
          const [org, config] = await Promise.all([orgStub.getInfo(), orgStub.getSsoConfig()]);
          if (org?.slug && org.billing_status === 'enterprise' && config?.enabled) {
            if (session.org_id === stateData.required_org_id && config.require_sso === true) {
              return ssoHandoffRedirect(url, org.slug, state);
            }
            switchOrg = { name: org.name, slug: org.slug, returnPath: `${url.pathname}${url.search}` };
          }
        }
      } catch (error) {
        console.warn("Could not resolve private-app SSO sign-in", error);
      }
    }
    const signedInOrg = await getOrgStub(env, session.org_id).getInfo().catch(() => null);
    return authErrorResponse(env, (homeUrl) => workerAuthWrongOrgPage(homeUrl, {
      identity: session.auth_source === ENTERPRISE_OIDC_AUTH_SOURCE ? 'sso' : 'proxy',
      signedInAs: signedInOrg?.name ?? null,
      switchOrg,
    }));
  }

  try {
    if (!(await isAdmittedOrgMember(env, session.user_id, stateData.required_org_id))) {
      return text('Forbidden - not a member of this organization', 403);
    }
  } catch (error) {
    console.error('Could not check private-app organization membership', error);
    return text('Organization check is temporarily unavailable', 503);
  }

  // On top of org admission, the app's own policy: a private app admits only
  // people with access to its workspace. The dispatcher applies the same one.
  try {
    const scriptName = await resolveHandoffAppName(env, stateData);
    const access = scriptName === null
      ? { allowed: false, reason: 'app_not_found' } as const
      : await checkAppViewerAccess(env, { orgId: stateData.required_org_id, scriptName, userId: session.user_id });
    if (!access.allowed) {
      return authErrorResponse(env, access.reason === 'no_workspace_access' ? error403Page : error404Page);
    }
  } catch (error) {
    console.error('App access check failed:', error);
    return text('App access check is temporarily unavailable', 503);
  }

  const consumedStateData = await validateAndConsumeAuthState(env.APP_KV, state);
  if (
    !consumedStateData ||
    consumedStateData.required_org_id !== stateData.required_org_id ||
    consumedStateData.script_name !== stateData.script_name ||
    consumedStateData.app_script_name !== stateData.app_script_name ||
    consumedStateData.return_url !== stateData.return_url
  ) {
    return authErrorResponse(env, workerAuthExpiredPage);
  }

  // Create one-time token for the dispatcher
  const token = await createWorkerAuthToken(env.APP_KV, {
    user_id: session.user_id,
    org_id: consumedStateData.required_org_id,
    state: state,
    script_name: consumedStateData.script_name,
    callback_origin: new URL(consumedStateData.return_url).origin,
    auth_source: session.auth_source ?? null,
    user_email: session.user_email ?? null,
    expires_at: session.expires_at ?? null,
    sso_connection_id: session.sso_connection_id ?? null,
    sso_config_version: session.sso_config_version ?? null,
  });

  // Build callback URL on the dispatcher domain
  const callbackUrl = new URL(AUTH_CALLBACK_PATH, consumedStateData.return_url);
  callbackUrl.searchParams.set('token', token);
  callbackUrl.searchParams.set('state', state);

  return handoffRedirect(callbackUrl.toString());
}
