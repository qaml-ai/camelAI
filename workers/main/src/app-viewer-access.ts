import type { OrgDO } from './auth.js';

export type AppViewerDenial = 'app_not_found' | 'instance_changed' | 'no_workspace_access';
export type AppViewerAccess =
  | { allowed: true; workspaceId: string; appInstanceId: string | null; isPublic: boolean }
  | { allowed: false; reason: AppViewerDenial };

/**
 * The app-level part of private-app admission ("only workspace members can
 * view"), applied on top of org admission: callers have already required an
 * active, unbanned org that lists the user (isAdmittedOrgMember, which
 * validateWorkerSessionForOrg includes; the main app's orgEntryDenial is the
 * same check for its own routes). The dispatcher (validateWorkerSessionForApp),
 * the /auth/worker handoff and the app screenshot route all use it.
 *
 * Reads OrgDO's worker_scripts row (unless the caller already has it). A
 * public app admits any signed-in viewer; a private one needs access to the
 * workspace that owns it. With `expectedInstanceId`, the row must still be the
 * app instance the caller is about to serve.
 */
export async function checkAppViewerAccess(
  env: { ORG: Pick<DurableObjectNamespace<OrgDO>, 'get' | 'idFromName'> },
  input: {
    orgId: string;
    scriptName: string;
    userId: string;
    expectedInstanceId?: string | null;
    script?: { workspace_id: string; app_instance_id?: string | null; is_public: boolean } | null;
    /**
     * Require workspace access even when the app is public. The dispatcher sets
     * it: someone viewing only because the app is public goes through the
     * anonymous path and its shorter revocation lease instead.
     */
    requireWorkspaceAccess?: boolean;
  },
): Promise<AppViewerAccess> {
  const org = env.ORG.get(env.ORG.idFromName(input.orgId));
  const row = input.script === undefined ? await org.getWorkerScript(input.scriptName) : input.script;
  if (!row) return { allowed: false, reason: 'app_not_found' };
  const appInstanceId = row.app_instance_id || null;
  if (input.expectedInstanceId !== undefined && (input.expectedInstanceId || null) !== appInstanceId) {
    return { allowed: false, reason: 'instance_changed' };
  }
  if (!row.is_public || input.requireWorkspaceAccess) {
    // Only getWorkspaceAccessContext's `access` field: the dispatcher deploys
    // before the main Worker, whose previous OrgDO returns { workspace, access }.
    const context = row.workspace_id ? await org.getWorkspaceAccessContext(row.workspace_id, input.userId) : null;
    if (context?.access !== 'full') return { allowed: false, reason: 'no_workspace_access' };
  }
  return { allowed: true, workspaceId: row.workspace_id, appInstanceId, isPublic: row.is_public };
}
