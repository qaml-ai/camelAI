import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  createMemoryRouter, createStaticHandler, createStaticRouter, RouterProvider, StaticRouterProvider, type RouteObject,
} from 'react-router';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { instructionsFormState } from '@/components/settings/workspace-instructions-form';
import { workspaceGuidanceStub } from '@/lib/workspace-agent-guidance.server';
import { WORKSPACE_GUIDANCE_MESSAGES as messages, type WorkspaceSkill } from '@/lib/workspace-skills';

const { requireAuth, stub, profiles, isAdmin } = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  isAdmin: vi.fn(),
  profiles: vi.fn(),
  stub: {
    listWorkspaceSkills: vi.fn(), getWorkspaceSkill: vi.fn(), createWorkspaceSkill: vi.fn(),
    updateWorkspaceSkill: vi.fn(), deleteWorkspaceSkill: vi.fn(),
    getWorkspaceInstructions: vi.fn(), setWorkspaceInstructions: vi.fn(),
  },
}));
vi.mock('@/lib/auth.server', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/auth.server')>(),
  requireAuthContext: requireAuth,
  getAuthEnv: () => ({ ORG: { idFromName: (id: string) => id, get: () => ({ isAdmin }) } }),
}));
vi.mock('@/lib/cloudflare.server', () => ({ getEnv: () => ({}) }));
vi.mock('@/lib/workspace-agent-guidance.server', () => ({ workspaceGuidanceStub: vi.fn(() => stub) }));
vi.mock('@/lib/user-profiles.server', () => ({ loadUserProfileSummaries: profiles }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), dismiss: vi.fn() } }));

import Instructions, { action as instructionsAction, loader as instructionsLoader } from '@/routes/_app.settings.workspace.instructions';
import Skills, { action as skillsAction, loader as skillsLoader } from '@/routes/_app.settings.workspace.skills';

const skillsPath = '/settings/workspace/skills';
const instructionsPath = '/settings/workspace/instructions';
const auth = { session: { org_id: 'org' }, orgs: [{ org_id: 'org', role: 'admin' }], currentOrg: { id: 'org' }, currentWorkspace: { id: 'ws', access_level: 'full' }, user: { id: 'user' } };
const summary = {
  id: 'skill1', name: 'weekly-report', description: 'Monday metrics', shadowed: false,
  createdBy: 'user', updatedBy: 'user', createdAt: 1, updatedAt: 2,
};
const skill: WorkspaceSkill = { ...summary, body: 'Read the ledger.' };
const saved = { content: 'Use EUR.', updatedAt: 3, updatedBy: 'user' };

const routes: RouteObject[] = [
  {
    path: skillsPath, Component: Skills, HydrateFallback: () => null,
    loader: (args) => skillsLoader(args as never), action: (args) => skillsAction(args as never),
  },
  {
    path: instructionsPath, Component: Instructions, HydrateFallback: () => null,
    loader: (args) => instructionsLoader(args as never), action: (args) => instructionsAction(args as never),
  },
];

function mount(url: string) {
  const router = createMemoryRouter(routes, { initialEntries: [url] });
  render(<RouterProvider router={router} />);
  return router;
}

function post(intent: string, fields: Record<string, string> = {}) {
  return { request: new Request('http://localhost/settings/workspace', {
    method: 'POST', body: new URLSearchParams({ intent, ...fields }),
  }) } as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  requireAuth.mockResolvedValue(auth);
  profiles.mockResolvedValue(new Map([['user', { name: '', email: 'editor@example.com' }]]));
  stub.listWorkspaceSkills.mockResolvedValue([summary]);
  stub.getWorkspaceSkill.mockResolvedValue(skill);
  stub.getWorkspaceInstructions.mockResolvedValue(saved);
});

it.each([[instructionsPath, saved.content], [skillsPath, skill.description]])('renders %s on the server', async (path, content) => {
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request('http://localhost' + path));
  if (context instanceof Response) throw new Error('Unexpected response ' + context.status);
  const router = createStaticRouter(handler.dataRoutes, context);
  const html = renderToString(<StaticRouterProvider router={router} context={context} hydrate={false} />);
  expect(new DOMParser().parseFromString(html, 'text/html').body.textContent).toContain(content);
});

describe('workspace guidance actions', () => {
  const fields = { workspaceId: 'ws', name: 'weekly-report', description: ' Monday   metrics ', body: '\r\nRead the ledger. ' };
  const input = { name: skill.name, description: skill.description, body: skill.body };

  it.each([['member', false], ['admin', true], ['owner', true]])('sets canEdit for the current org role %s', async (role, canEdit) => {
    requireAuth.mockResolvedValue({ ...auth, orgs: [{ org_id: 'other', role: 'owner' }, { org_id: 'org', role }] });
    const args = { request: new Request('http://localhost/settings/workspace') } as never;
    expect(await instructionsLoader(args)).toMatchObject({ instructions: saved, canEdit });
    expect(await skillsLoader(args)).toMatchObject({ skills: [summary], canEdit });
  });

  it.each(['saveInstructions', 'createSkill', 'updateSkill', 'deleteSkill'])('refuses %s for a member with full access', async intent => {
    requireAuth.mockResolvedValue({ ...auth, orgs: [{ org_id: 'org', role: 'member' }] });
    isAdmin.mockResolvedValue(false);
    const action = intent === 'saveInstructions' ? instructionsAction : skillsAction;
    const response = await action(post(intent, fields)) as Response;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: messages.forbidden });
    expect(isAdmin).toHaveBeenCalledWith('user');
    expect(workspaceGuidanceStub).not.toHaveBeenCalled();
  });

  it('accepts a promotion confirmed by OrgDO when the cached role is stale', async () => {
    requireAuth.mockResolvedValue({ ...auth, orgs: [{ org_id: 'org', role: 'member' }] });
    isAdmin.mockResolvedValue(true);
    stub.createWorkspaceSkill.mockResolvedValue({ ok: true, value: skill });
    expect(await skillsAction(post('createSkill', fields))).toMatchObject({ ok: true });
    expect(isAdmin).toHaveBeenCalledWith('user');
    expect(stub.createWorkspaceSkill).toHaveBeenCalledWith('ws', input, 'user');
  });

  it('passes normalized skill writes and returns the intent and original result', async () => {
    const created = { ok: true, value: skill };
    stub.createWorkspaceSkill.mockResolvedValue(created);
    expect(await skillsAction(post('createSkill', fields))).toEqual({ intent: 'createSkill', ...created });
    expect(stub.createWorkspaceSkill).toHaveBeenCalledWith('ws', input, 'user');

    const conflict = { ok: false, code: 'conflict', message: messages.skillConflict };
    stub.updateWorkspaceSkill.mockResolvedValue(conflict);
    expect(await skillsAction(post('updateSkill', { ...fields, skillId: skill.id, expectedUpdatedAt: '2' })))
      .toEqual({ intent: 'updateSkill', ...conflict });
    expect(stub.updateWorkspaceSkill).toHaveBeenCalledWith('ws', skill.id, input, 'user', 2);

    const deleted = { ok: true, value: { id: skill.id } };
    stub.deleteWorkspaceSkill.mockResolvedValue(deleted);
    expect(await skillsAction(post('deleteSkill', { workspaceId: 'ws', skillId: skill.id }))).toEqual({ intent: 'deleteSkill', ...deleted });
    expect(stub.deleteWorkspaceSkill).toHaveBeenCalledWith('ws', skill.id, 'user');
  });

  it.each([['', null], ['3', 3]])('passes the original instructions and expected version %s', async (version, expected) => {
    const result = { ok: true, value: saved };
    stub.setWorkspaceInstructions.mockResolvedValue(result);
    expect(await instructionsAction(post('saveInstructions', { workspaceId: 'ws', content: ' Use EUR. ', expectedUpdatedAt: String(version) }))).toEqual(result);
    expect(stub.setWorkspaceInstructions).toHaveBeenCalledWith('ws', ' Use EUR. ', 'user', expected);
  });

  describe.each(['saveInstructions', 'createSkill', 'updateSkill', 'deleteSkill'])('%s workspace check', (intent) => {
    it.each([undefined, 'another-workspace'])('rejects a posted workspaceId of %s before accessing OrgDO', async (workspaceId) => {
      const action = intent === 'saveInstructions' ? instructionsAction : skillsAction;
      const response = await action(post(intent, workspaceId === undefined ? {} : { workspaceId })) as Response;
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ intent, ok: false, code: 'workspace_changed', message: messages.workspaceChanged });
      expect(workspaceGuidanceStub).not.toHaveBeenCalled();
    });
  });

  it.each(['saveInstructions', 'createSkill', 'updateSkill', 'deleteSkill'])('refuses %s without full workspace access', async (intent) => {
    requireAuth.mockResolvedValue({ ...auth, currentWorkspace: { id: 'ws', access_level: 'none' } });
    const action = intent === 'saveInstructions' ? instructionsAction : skillsAction;
    const response = await action(post(intent));
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(403);
    expect(await (response as Response).json()).toEqual({ error: 'Forbidden' });
    for (const method of Object.values(stub)) expect(method).not.toHaveBeenCalled();
  });
});

describe('workspace instructions', () => {
  it('computes the dirty state and live length errors', () => {
    expect(instructionsFormState('same', 'same')).toEqual({ dirty: false, length: 4, error: null, over: false });
    expect(instructionsFormState('x'.repeat(8_000), '').over).toBe(false);
    expect(instructionsFormState('x'.repeat(8_001), '')).toEqual({
      dirty: true, length: 8_001, error: messages.instructionsTooLong(8_001), over: true,
    });
  });

  it('disables clean and over-limit saves, discards changes, and reloads a conflicting edit', async () => {
    const user = userEvent.setup();
    mount(instructionsPath);
    const input = await screen.findByRole('textbox', { name: 'Workspace instructions' });
    const save = screen.getByRole('button', { name: 'Save instructions' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/Last edited by editor@example.com/)).toBeVisible();
    const helper = screen.getByRole('link', { name: 'create a skill' });
    const feedback = helper.closest<HTMLElement>('[aria-live="polite"]')!;
    expect(input).toHaveAttribute('aria-describedby', feedback.id);
    expect(feedback).toHaveTextContent('camelAI reads these in every message, so keep them short. For longer procedures, create a skill.');
    expect(within(feedback).queryByText(/\/ 8,000/)).toBeNull();
    fireEvent.change(input, { target: { value: 'x'.repeat(8_001) } });
    expect(within(feedback).getByText(messages.instructionsTooLong(8_001))).toHaveClass('text-destructive');
    expect(within(feedback).getByText('8,001 / 8,000')).toHaveClass('tabular-nums', 'text-destructive');
    expect(within(feedback).queryByRole('link', { name: 'create a skill' })).toBeNull();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(save).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(input).toHaveValue(saved.content);

    fireEvent.change(input, { target: { value: 'My draft' } });
    expect(save).toBeEnabled();
    stub.setWorkspaceInstructions.mockResolvedValue({ ok: false, code: 'conflict', message: messages.instructionsConflict });
    stub.getWorkspaceInstructions.mockResolvedValue({ ...saved, updatedAt: 4, content: 'Latest' });
    await user.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent(messages.instructionsConflict);
    expect(within(feedback).getByRole('link', { name: 'create a skill' })).toBeVisible();
    expect(input).toHaveValue('My draft');
    expect(document.querySelector('[name=expectedUpdatedAt]')).toHaveValue('3');
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(input).toHaveValue('Latest'));
    expect(document.querySelector('[name=expectedUpdatedAt]')).toHaveValue('4');
    expect(save).toBeDisabled();
  });

  it('adopts the normalized result, new revision and toast after saving', async () => {
    const user = userEvent.setup();
    mount(instructionsPath);
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: '  New instructions  ' } });
    const updated = { ...saved, content: 'New instructions', updatedAt: 4 };
    let finish!: () => void;
    stub.setWorkspaceInstructions.mockImplementation(() => new Promise((resolve) => {
      finish = () => { stub.getWorkspaceInstructions.mockResolvedValue(updated); resolve({ ok: true, value: updated }); };
    }));
    await user.click(screen.getByRole('button', { name: 'Save instructions' }));
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    await act(async () => finish());
    await waitFor(() => expect(input).toHaveValue(updated.content));
    expect(screen.getByRole('button', { name: 'Save instructions' })).toBeDisabled();
    expect(document.querySelector('[name=expectedUpdatedAt]')).toHaveValue('4');
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Instructions saved', { id: 'workspace-instructions-saved', description: 'They apply from the next message in each chat.' });
    // The next edit makes "saved" stale, so its toast goes away.
    vi.mocked(toast.dismiss).mockClear();
    fireEvent.change(input, { target: { value: 'New instructions, edited' } });
    expect(toast.dismiss).toHaveBeenCalledWith('workspace-instructions-saved');
  });

  it('keeps the instructions draft and offers Reload after a workspace switch', async () => {
    const user = userEvent.setup();
    mount(instructionsPath);
    const input = await screen.findByRole('textbox');
    expect(input.closest('form')?.querySelector('input[type=hidden][name=workspaceId]')).toHaveValue('ws');
    await user.type(input, ' My edits');
    requireAuth.mockResolvedValue({ ...auth, currentWorkspace: { ...auth.currentWorkspace, id: 'elsewhere' } });
    await user.click(screen.getByRole('button', { name: 'Save instructions' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(messages.workspaceChanged);
    expect(within(alert).getByRole('button', { name: 'Reload' })).toBeVisible();
    expect(input).toHaveValue(saved.content + ' My edits');
    expect(stub.setWorkspaceInstructions).not.toHaveBeenCalled();
  });

  it('preserves typing during a save and uses the returned revision for the next save', async () => {
    const user = userEvent.setup();
    mount(instructionsPath);
    const input = await screen.findByRole('textbox');
    const save = screen.getByRole('button', { name: 'Save instructions' });
    const updated = { ...saved, content: 'First edit', updatedAt: 4 };
    let finish!: () => void;
    stub.setWorkspaceInstructions.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => { stub.getWorkspaceInstructions.mockResolvedValue(updated); resolve({ ok: true, value: updated }); };
    }));
    fireEvent.change(input, { target: { value: 'First edit ' } });
    await user.click(save);
    expect(await screen.findByRole('button', { name: 'Saving…' })).toBeDisabled();
    await user.type(input, 'and more');
    await act(async () => finish());
    await waitFor(() => expect(save).toBeEnabled());
    expect(input).toHaveValue('First edit and more');
    expect(document.querySelector('[name=expectedUpdatedAt]')).toHaveValue('4');
    const nextSave = { ...updated, content: 'First edit and more', updatedAt: 5 };
    stub.getWorkspaceInstructions.mockResolvedValue(nextSave);
    stub.setWorkspaceInstructions.mockResolvedValue({ ok: true, value: nextSave });
    await user.click(save);
    expect(stub.setWorkspaceInstructions).toHaveBeenLastCalledWith('ws', 'First edit and more', 'user', 4);
  });

  it('shows the instructions to a reader', async () => {
    requireAuth.mockResolvedValue({ ...auth, currentWorkspace: { id: 'ws', access_level: 'none' } });
    mount(instructionsPath);
    expect(await screen.findByRole('textbox')).toHaveAttribute('readonly');
    expect(screen.getByText('Only admins can edit these instructions.')).toBeVisible();
    expect(screen.queryByText(/keep them short/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'create a skill' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save instructions' })).toBeNull();
  });
});

describe('workspace skills settings', () => {
  it('opens the empty state editor, validates fields and creates a skill', async () => {
    const user = userEvent.setup();
    stub.listWorkspaceSkills.mockResolvedValue([]);
    const router = mount(skillsPath);
    expect(await screen.findByText('No skills yet')).toBeVisible();
    expect(screen.getByText('/weekly-report').parentElement).toHaveTextContent(
      'Teach camelAI a procedure once, like /weekly-report for the Monday metrics report, and it follows it whenever a request calls for it.',
    );
    await user.click(screen.getByRole('button', { name: 'New skill' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(router.state.location.search).toBe('?skill=new');
    expect(dialog.getByLabelText('Name').closest('form')?.querySelector('input[type=hidden][name=workspaceId]')).toHaveValue('ws');
    expect(stub.getWorkspaceSkill).not.toHaveBeenCalled();
    expect(dialog.queryByText(messages.nameRequired)).toBeNull();
    await user.click(dialog.getByLabelText('Name'));
    await user.tab();
    expect(dialog.getByText(messages.nameRequired)).toBeVisible();
    expect(dialog.queryByText(messages.descriptionRequired)).toBeNull();
    await user.click(dialog.getByRole('button', { name: 'Create skill' }));
    expect(dialog.getByText(messages.descriptionRequired)).toBeVisible();
    expect(dialog.getByText(messages.bodyRequired)).toBeVisible();
    expect(dialog.getByText(messages.bodyRequired).parentElement).toHaveAttribute('aria-live', 'polite');
    expect(dialog.queryByText('The steps camelAI should follow.')).toBeNull();
    expect(dialog.getByLabelText('Instructions')).toHaveAttribute('aria-describedby', 'skill-body-help');
    expect(stub.createWorkspaceSkill).not.toHaveBeenCalled();

    await user.type(dialog.getByLabelText('Name'), 'Weekly_Report');
    expect(dialog.getByLabelText('Name')).toHaveValue('weekly-report');
    expect(dialog.getByLabelText('Name')).toHaveAccessibleDescription(
      'Lowercase, with dashes instead of spaces. Start a chat message with /weekly-report to use it.',
    );
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    const discard = within(await screen.findByRole('alertdialog', { name: 'Discard this new skill?' }));
    expect(discard.getByText("It hasn't been saved yet.")).toBeVisible();
    await user.click(discard.getByRole('button', { name: 'Keep editing' }));
    expect(dialog.getByLabelText('Name')).toHaveValue('weekly-report');
    await user.type(dialog.getByLabelText('Description'), skill.description);
    await user.type(dialog.getByLabelText('Instructions'), skill.body);
    stub.createWorkspaceSkill.mockResolvedValue({ ok: true, value: skill });
    stub.listWorkspaceSkills.mockResolvedValue([summary]);
    await user.click(dialog.getByRole('button', { name: 'Create skill' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(router.state.location.search).toBe('');
    expect(toast.success).toHaveBeenCalledWith('Skill created', { description: 'Start a chat message with /weekly-report to use it.' });
    expect(await screen.findByText(skill.description)).toBeVisible();
    expect(screen.getByText('1 skill')).toBeVisible();
  });

  it('loads the body on demand and confirms Back only for dirty drafts', async () => {
    const user = userEvent.setup();
    const router = mount(skillsPath + '?keep=1');
    await screen.findByText('/weekly-report');
    expect(screen.getByRole('list', { name: 'Workspace skills' })).toHaveTextContent(skill.description);
    expect(screen.queryByText(skill.body)).toBeNull();
    expect(stub.getWorkspaceSkill).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /weekly-report/ }));
    const name = await screen.findByLabelText('Name');
    expect(screen.getByLabelText('Instructions')).toHaveValue(skill.body);
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await user.type(name, '-new');
    expect(name).toHaveAccessibleDescription('Renaming changes what people type: /weekly-report will stop working.');
    await act(async () => { await router.navigate(-1); });
    const discard = within(await screen.findByRole('alertdialog', { name: 'Discard changes?' }));
    expect(discard.getByRole('button', { name: 'Keep editing' })).toBeVisible();
    await user.click(discard.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(router.state.location.search).toBe('?keep=1'));
    expect(stub.updateWorkspaceSkill).not.toHaveBeenCalled();
  });

  it('shows the loading editor and saves an edit against its original revision', async () => {
    const user = userEvent.setup();
    let resolveSkill!: (value: WorkspaceSkill) => void;
    stub.getWorkspaceSkill.mockReturnValueOnce(new Promise<WorkspaceSkill>((resolve) => { resolveSkill = resolve; }));
    const router = mount(skillsPath);
    await user.click(await screen.findByRole('button', { name: /weekly-report/ }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(document.querySelectorAll('[data-slot=skeleton]')).toHaveLength(3);
    expect(dialog.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await act(async () => resolveSkill(skill));
    const body = await dialog.findByLabelText('Instructions');
    await user.type(body, ' Then summarize.');
    stub.getWorkspaceSkill.mockResolvedValue({ ...skill, updatedAt: 99 });
    await act(async () => { await router.revalidate(); });
    stub.updateWorkspaceSkill.mockResolvedValue({ ok: true, value: { ...skill, updatedAt: 100 } });
    await user.click(dialog.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(router.state.location.search).toBe(''));
    expect(stub.updateWorkspaceSkill).toHaveBeenCalledWith('ws', skill.id, {
      name: skill.name, description: skill.description, body: skill.body + ' Then summarize.',
    }, 'user', skill.updatedAt);
    expect(toast.success).toHaveBeenCalledWith('Skill saved', { description: 'camelAI uses the new version from the next message.' });
  });

  it('keeps the skill draft in the dialog after a workspace switch', async () => {
    const user = userEvent.setup();
    mount(skillsPath + '?skill=skill1');
    const dialog = within(await screen.findByRole('dialog'));
    const body = dialog.getByLabelText('Instructions');
    expect(body.closest('form')?.querySelector('input[type=hidden][name=workspaceId]')).toHaveValue('ws');
    await user.type(body, ' Then summarize.');
    requireAuth.mockResolvedValue({ ...auth, currentWorkspace: { ...auth.currentWorkspace, id: 'elsewhere' } });
    await user.click(dialog.getByRole('button', { name: 'Save changes' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent(messages.workspaceChanged);
    expect(body).toHaveValue(skill.body + ' Then summarize.');
    expect(stub.updateWorkspaceSkill).not.toHaveBeenCalled();
  });

  it('reports server field errors until the matching field changes and confirms deletion', async () => {
    const user = userEvent.setup();
    const router = mount(skillsPath + '?skill=skill1');
    const name = await screen.findByLabelText('Name');
    await user.type(name, '-v2');
    const error = messages.nameTaken('weekly-report-v2');
    stub.updateWorkspaceSkill.mockResolvedValue({ ok: false, code: 'invalid', message: error, fieldErrors: { name: error } });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(error)).toBeVisible();
    await user.type(screen.getByLabelText('Description'), '!');
    expect(name).toHaveAccessibleDescription(expect.stringContaining(error));
    await user.type(name, 'x');
    expect(screen.queryByText(error)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    const confirm = within(await screen.findByRole('alertdialog', { name: 'Delete /weekly-report?' }));
    expect(confirm.getByRole('button', { name: 'Cancel' })).toBeVisible();
    expect(stub.deleteWorkspaceSkill).not.toHaveBeenCalled();
    stub.deleteWorkspaceSkill.mockResolvedValue({ ok: true, value: { id: skill.id } });
    stub.listWorkspaceSkills.mockResolvedValue([]);
    stub.getWorkspaceSkill.mockResolvedValue(null);
    await user.click(confirm.getByRole('button', { name: 'Delete skill' }));
    await waitFor(() => expect(router.state.location.search).toBe(''));
    expect(await screen.findByText('No skills yet')).toBeVisible();
    expect(toast.success).toHaveBeenCalledWith('Skill deleted');
  });

  it('supports read-only shadowed skills and missing deep links', async () => {
    const user = userEvent.setup();
    requireAuth.mockResolvedValue({ ...auth, currentWorkspace: { id: 'ws', access_level: 'none' } });
    stub.getWorkspaceSkill.mockResolvedValue({ ...skill, shadowed: true });
    const router = mount(skillsPath + '?skill=skill1');
    const dialog = within(await screen.findByRole('dialog', { name: '/weekly-report' }));
    expect(dialog.getByText('Not in use')).toBeVisible();
    expect(dialog.getByLabelText('Name')).toHaveAttribute('readonly');
    expect(dialog.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(dialog.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(dialog.getByText('Only admins can edit skills.')).toBeVisible();
    stub.getWorkspaceSkill.mockResolvedValue(null);
    await act(async () => { await router.navigate(skillsPath + '?skill=gone'); });
    expect(await screen.findByText('This skill was deleted.')).toBeVisible();
    await user.click(within(document.querySelector('[data-slot=dialog-footer]') as HTMLElement).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('button', { name: 'New skill' })).toBeNull();
    expect(screen.getByText('Only admins can add or edit skills.')).toBeVisible();
  });
});
