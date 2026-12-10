import type { AppPreviewTokenClaims } from '../../main/src/app-preview-token';
import type { AppViewerDenial } from '../../main/src/app-viewer-access';
import { isOrgBanned } from '../../main/src/ban-list';
import {
  destroyDispatcherSession,
  getDispatcherSession,
  validateWorkerSessionForApp,
  type WorkerSessionAppAccess,
} from '../../main/src/worker-auth';

type PrivateAccessEnv = Parameters<typeof validateWorkerSessionForApp>[0] & {
  SESSIONS: KVNamespace;
};

/** The app instance the dispatcher is about to serve, as its registry record names it. */
export interface AppBinding {
  /** The origin the request reached; a dispatcher session admits only the origin it was created on. */
  origin: string;
  orgId: string;
  /** OrgDO worker_scripts name resolved from the registry key; null when key and record disagree. */
  scriptName: string | null;
  expectedInstanceId: string | null;
}

/**
 * Admission of a dispatcher session cookie: validateWorkerSessionForApp for
 * the session it names, plus that session's absolute expiry (SSO sessions).
 */
export async function checkMemberAdmission(
  env: PrivateAccessEnv, app: AppBinding, sessionId: string, deleteInvalid: boolean,
): Promise<WorkerSessionAppAccess & { expiresAt?: number | null }> {
  const session = await getDispatcherSession(env.SESSIONS, sessionId, { deleteInvalid });
  if (!session || session.org_id !== app.orgId || session.app_origin !== app.origin) {
    return { allowed: false, reason: 'invalid_session' };
  }
  const access = await validateWorkerSessionForApp(env, session, app);
  if (!access.allowed && access.reason === 'invalid_session' && deleteInvalid) {
    await destroyDispatcherSession(env.SESSIONS, sessionId);
  }
  return access.allowed ? { ...access, expiresAt: session.expires_at } : access;
}

/**
 * Admission of an agent-browser preview token whose signature, app, org and
 * expiry already verified: the app's current OrgDO row must still belong to
 * the workspace the token was minted for and be the instance it names (tokens
 * minted before the `inst` claim existed are bound by workspace only), and the
 * org must not be banned.
 */
export async function checkPreviewAdmission(
  env: PrivateAccessEnv, app: AppBinding, claims: AppPreviewTokenClaims,
): Promise<'allowed' | 'banned' | AppViewerDenial> {
  if (app.scriptName === null) return 'app_not_found';
  const [row, ban] = await Promise.all([
    env.ORG.get(env.ORG.idFromName(app.orgId)).getWorkerScript(app.scriptName),
    isOrgBanned(env.APP_KV, { orgId: app.orgId }),
  ]);
  if (ban) return 'banned';
  if (!row) return 'app_not_found';
  if (row.workspace_id !== claims.ws) return 'no_workspace_access';
  const instance = row.app_instance_id ?? '';
  if (instance !== (app.expectedInstanceId ?? '') || (claims.inst !== undefined && claims.inst !== instance)) {
    return 'instance_changed';
  }
  return 'allowed';
}
