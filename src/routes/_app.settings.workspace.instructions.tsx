import { useLoaderData } from 'react-router';
import type { Route } from './+types/_app.settings.workspace.instructions';
import { NoWorkspacesError } from '@/components/no-workspaces-error';
import { SettingsHeader } from '@/components/settings/settings-header';
import { WorkspaceInstructionsForm } from '@/components/settings/workspace-instructions-form';
import { Separator } from '@/components/ui/separator';
import { getAuthEnv, hasCachedOrgAdminRole, hasOrgAdminAccess, requireAuthContext } from '@/lib/auth.server';
import { getEnv } from '@/lib/cloudflare.server';
import { loadUserProfileSummaries } from '@/lib/user-profiles.server';
import { workspaceGuidanceStub } from '@/lib/workspace-agent-guidance.server';
import { WORKSPACE_GUIDANCE_MESSAGES } from '@/lib/workspace-skills';

export function meta() {
  return [{ title: 'Instructions - Workspace Settings - camelAI' }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const auth = await requireAuthContext(request, context);
  const workspace = auth.currentWorkspace;
  if (!workspace) {
    return { workspace, canEdit: false, instructions: { content: '', updatedAt: null, updatedBy: null }, updatedByName: null };
  }

  const env = getEnv(context);
  const instructions = await workspaceGuidanceStub(env, auth.currentOrg.id).getWorkspaceInstructions(workspace.id);
  const editors = await loadUserProfileSummaries(getAuthEnv(env), [instructions.updatedBy], {
    request, preloadedUsers: [auth.user], allowPartialFailures: true,
  });
  const editor = instructions.updatedBy ? editors.get(instructions.updatedBy) : null;
  return { workspace, canEdit: workspace.access_level === 'full' && hasCachedOrgAdminRole(auth, auth.currentOrg.id), instructions, updatedByName: editor?.name || editor?.email || null };
}

export async function action({ request, context }: Route.ActionArgs) {
  const auth = await requireAuthContext(request, context);
  if (auth.currentWorkspace?.access_level !== 'full') {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }
  const env = getEnv(context);
  if (!await hasOrgAdminAccess(auth, auth.currentOrg.id, getAuthEnv(env))) {
    return Response.json({ error: WORKSPACE_GUIDANCE_MESSAGES.forbidden }, { status: 403 });
  }
  const form = await request.formData();
  const intent = form.get('intent');
  if (intent !== 'saveInstructions') {
    return Response.json({ error: 'Unknown intent' }, { status: 400 });
  }
  if (form.get('workspaceId') !== auth.currentWorkspace.id) {
    return Response.json({ intent, ok: false, code: 'workspace_changed', message: WORKSPACE_GUIDANCE_MESSAGES.workspaceChanged }, { status: 409 });
  }
  const expectedUpdatedAt = form.get('expectedUpdatedAt');
  return workspaceGuidanceStub(env, auth.currentOrg.id).setWorkspaceInstructions(
    auth.currentWorkspace.id, String(form.get('content') ?? ''), auth.user!.id,
    expectedUpdatedAt === '' ? null : Number(expectedUpdatedAt),
  );
}

export default function WorkspaceInstructionsPage() {
  const { workspace, canEdit, instructions, updatedByName } = useLoaderData<typeof loader>();
  if (!workspace) return <NoWorkspacesError />;
  return (
    <div className="space-y-6">
      <SettingsHeader
        title="Instructions"
        description="Rules and context camelAI follows in every chat in this workspace. Everyone in the workspace shares them."
      />
      <Separator />
      <WorkspaceInstructionsForm key={workspace.id} workspaceId={workspace.id} instructions={instructions} canEdit={canEdit} updatedByName={updatedByName} />
    </div>
  );
}
