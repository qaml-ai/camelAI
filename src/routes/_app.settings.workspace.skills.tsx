import { ChevronRight, ListChecks, Plus } from 'lucide-react';
import { useLoaderData, useLocation, useNavigation, useSearchParams } from 'react-router';
import type { Route } from './+types/_app.settings.workspace.skills';
import { NoWorkspacesError } from '@/components/no-workspaces-error';
import { SettingsHeader } from '@/components/settings/settings-header';
import { WorkspaceSkillDialog } from '@/components/settings/workspace-skill-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { getAuthEnv, hasCachedOrgAdminRole, hasOrgAdminAccess, requireAuthContext } from '@/lib/auth.server';
import { getEnv } from '@/lib/cloudflare.server';
import { loadUserProfileSummaries } from '@/lib/user-profiles.server';
import { workspaceGuidanceStub } from '@/lib/workspace-agent-guidance.server';
import { normalizeWorkspaceSkillInput, WORKSPACE_GUIDANCE_MESSAGES, WORKSPACE_SKILLS_MAX_COUNT } from '@/lib/workspace-skills';

export function meta() {
  return [{ title: 'Skills - Workspace Settings - camelAI' }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const auth = await requireAuthContext(request, context);
  const workspace = auth.currentWorkspace;
  if (!workspace) return { workspace, canEdit: false, skills: [], selected: null, selectedMissing: false };
  const env = getEnv(context);
  const stub = workspaceGuidanceStub(env, auth.currentOrg.id);
  const id = new URL(request.url).searchParams.get('skill');
  const [skills, skill] = await Promise.all([
    stub.listWorkspaceSkills(workspace.id),
    id && id !== 'new' ? stub.getWorkspaceSkill(workspace.id, id) : null,
  ]);
  let updatedByName = null;
  if (skill) {
    const editors = await loadUserProfileSummaries(getAuthEnv(env), [skill.updatedBy], {
      request, preloadedUsers: [auth.user], allowPartialFailures: true,
    });
    const editor = editors.get(skill.updatedBy);
    updatedByName = editor?.name || editor?.email || null;
  }
  return {
    workspace, canEdit: workspace.access_level === 'full' && hasCachedOrgAdminRole(auth, auth.currentOrg.id), skills,
    selected: skill && { ...skill, updatedByName },
    selectedMissing: Boolean(id && id !== 'new' && !skill),
  };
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
  if (intent !== 'createSkill' && intent !== 'updateSkill' && intent !== 'deleteSkill') {
    return Response.json({ error: 'Unknown intent' }, { status: 400 });
  }
  const workspaceId = auth.currentWorkspace.id;
  if (form.get('workspaceId') !== workspaceId) {
    return Response.json({ intent, ok: false, code: 'workspace_changed', message: WORKSPACE_GUIDANCE_MESSAGES.workspaceChanged }, { status: 409 });
  }
  const actorId = auth.user!.id;
  const stub = workspaceGuidanceStub(env, auth.currentOrg.id);
  const skillId = String(form.get('skillId') ?? '');
  if (intent === 'deleteSkill') {
    return { intent, ...await stub.deleteWorkspaceSkill(workspaceId, skillId, actorId) };
  }
  const input = normalizeWorkspaceSkillInput({
    name: form.get('name'), description: form.get('description'), body: form.get('body'),
  });
  if (intent === 'createSkill') {
    return { intent, ...await stub.createWorkspaceSkill(workspaceId, input, actorId) };
  }
  return { intent, ...await stub.updateWorkspaceSkill(workspaceId, skillId, input, actorId, Number(form.get('expectedUpdatedAt'))) };
}

export default function WorkspaceSkillsPage() {
  const { workspace, canEdit, skills, selected, selectedMissing } = useLoaderData<typeof loader>();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigation = useNavigation();
  const currentId = params.get('skill');
  // Open immediately while the route loads the selected skill's body.
  const pendingId = navigation.location?.pathname === location.pathname
    ? new URLSearchParams(navigation.location.search).get('skill')
    : currentId;
  // A new form can submit immediately, so mount it at its committed URL.
  const id = pendingId === 'new' ? currentId : pendingId;

  function open(id: string) {
    const next = new URLSearchParams(params);
    next.set('skill', id);
    setParams(next, { preventScrollReset: true });
  }
  function close() {
    const next = new URLSearchParams(params);
    next.delete('skill');
    setParams(next, { replace: true, preventScrollReset: true });
  }
  const openNew = () => open('new');
  if (!workspace) return <NoWorkspacesError />;
  const skillCount = skills.length;
  return (
    <div className="space-y-6">
      <SettingsHeader
        title="Skills"
        description="Step-by-step procedures shared with this workspace. camelAI uses one when a request matches, or start a message with / to pick one."
      />
      <Separator />
      <div className="max-w-2xl space-y-4">
        {skillCount === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed px-6 py-14 text-center">
            <div className="flex size-10 items-center justify-center rounded-lg bg-muted">
              <ListChecks className="size-5 text-muted-foreground" aria-hidden="true" />
            </div>
            <h2 className="mt-4 text-sm font-medium">No skills yet</h2>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              Teach camelAI a procedure once, like{' '}
              <span className="rounded bg-muted px-1 py-0.5 font-medium text-foreground">/weekly-report</span>{' '}
              for the Monday metrics report, and it follows it whenever a request calls for it.
            </p>
            {canEdit ? <Button className="mt-5" onClick={openNew}><Plus /> New skill</Button> : (
              <p className="mt-5 text-xs text-muted-foreground">Only admins can add or edit skills.</p>
            )}
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <p className="text-sm text-muted-foreground">
                {skillCount >= 40 ? `${skillCount} of ${WORKSPACE_SKILLS_MAX_COUNT} skills` : skillCount === 1 ? '1 skill' : `${skillCount} skills`}
              </p>
              {canEdit ? <Button size="sm" onClick={openNew}><Plus /> New skill</Button> : (
                <p className="text-xs text-muted-foreground">Only admins can add or edit skills.</p>
              )}
            </div>
            <ul className="divide-y overflow-hidden rounded-lg border" aria-label="Workspace skills">
              {skills.map((skill) => (
                <li key={skill.id}>
                  <button type="button" onClick={() => open(skill.id)}
                    className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium text-sm">/{skill.name}</span>
                        {skill.shadowed ? <Badge variant="outline" className="shrink-0 border-amber-500/40 text-amber-700 dark:text-amber-400">Not in use</Badge> : null}
                      </div>
                      <p className="mt-0.5 truncate text-sm text-muted-foreground">{skill.description}</p>
                    </div>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {id && (id !== 'new' || canEdit) ? (
        <WorkspaceSkillDialog
          key={workspace.id + '/' + id}
          workspaceId={workspace.id}
          open
          mode={id === 'new' ? 'create' : 'edit'}
          skill={selected?.id === id ? selected : null}
          summaryName={skills.find((item) => item.id === id)?.name}
          loading={id !== 'new' && id !== currentId}
          missing={id === currentId && selectedMissing}
          canEdit={canEdit}
          onClose={close}
        />
      ) : null}
    </div>
  );
}
