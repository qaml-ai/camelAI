import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PromptInput, type PromptInputAutocompleteConfig } from '@/components/prompt-input';
import { goalModeEnabled } from '@/lib/agent-runtime-shared';
import { ComposerSlashCommandsContext } from '@/components/slash-command-menu';
import type { WorkspaceSkillMenuItem } from '@/lib/workspace-skills';

function Composer({ slashCommands, skills, onSubmit = vi.fn(), autocomplete }: {
  slashCommands?: boolean;
  skills?: WorkspaceSkillMenuItem[];
  onSubmit?: () => void;
  autocomplete?: PromptInputAutocompleteConfig;
}) {
  const [value, setValue] = useState('');
  return <PromptInput value={value} onChange={setValue} onSubmit={onSubmit} slashCommands={slashCommands} skills={skills} autocomplete={autocomplete} enableVoiceRecording={false} />;
}

describe('PromptInput slash commands', () => {
  const skills = [{ name: 'goal-review', description: 'Review current goals' }];

  it('hints after a prefilled /goal and keeps the command chip when an argument is added', () => {
    const props = { onChange: vi.fn(), onSubmit: vi.fn(), slashCommands: true };
    const { container, rerender } = render(<PromptInput {...props} value="/goal " />);
    const hint = () => container.querySelector('[data-command-hint]');
    const chip = () => container.querySelector('[data-mention-key="command:goal"]');

    expect(hint()).toHaveTextContent('describe the task to finish');
    expect(chip()).toHaveTextContent('/goal');
    rerender(<PromptInput {...props} value="/goal   " />);
    expect(hint()).toHaveTextContent('describe the task to finish');
    rerender(<PromptInput {...props} value="/goal fix the build" />);
    expect(hint()).toBeNull();
    expect(chip()).toHaveTextContent('/goal');
    rerender(<PromptInput {...props} value="/goal" />);
    expect(hint()).toBeNull();
    expect(chip()).toHaveTextContent('/goal');
  });

  it('holds the send while /goal still waits for its task, then sends once one is typed', async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    const { container, rerender } = render(<PromptInput slashCommands value="/goal " onChange={vi.fn()} onSubmit={submit} enableVoiceRecording={false} />);
    const input = screen.getByRole('textbox');
    const send = () => container.querySelector('button[type="submit"]');
    expect(send()).toBeDisabled();
    input.focus();
    await user.keyboard('{Enter}');
    expect(submit).not.toHaveBeenCalled();

    rerender(<PromptInput slashCommands value="/goal fix the build" onChange={vi.fn()} onSubmit={submit} enableVoiceRecording={false} />);
    expect(send()).toBeEnabled();
    await user.keyboard('{Enter}');
    expect(submit).toHaveBeenCalledOnce();

    // Without goal mode, `/goal ` is plain text and sends as before.
    rerender(<PromptInput slashCommands={false} value="/goal " onChange={vi.fn()} onSubmit={submit} enableVoiceRecording={false} />);
    expect(send()).toBeEnabled();
  });

  it.each(['/goals ', '/goalx ', '/compact '])('leaves %j without a command hint or chip', (value) => {
    const { container } = render(<PromptInput slashCommands value={value} onChange={vi.fn()} onSubmit={vi.fn()} />);
    expect(container.querySelector('[data-command-hint]')).toBeNull();
    expect(container.querySelector('[data-mention-key]')).toBeNull();
  });

  it('hides command decorations when slash commands are off and still recognizes workspace skills', () => {
    const props = { skills, onChange: vi.fn(), onSubmit: vi.fn() };
    const { container, rerender } = render(<PromptInput {...props} slashCommands={false} value="/goal " />);
    expect(container.querySelector('[data-command-hint]')).toBeNull();
    expect(container.querySelector('[data-mention-key]')).toBeNull();
    rerender(<PromptInput {...props} slashCommands value="/goal-review " />);
    expect(container.querySelector('[data-mention-key="skill:goal-review"]')).toHaveTextContent('/goal-review');
    expect(container.querySelector('[data-command-hint]')).toBeNull();
  });

  it('only hints in an editable composer', async () => {
    const props = { slashCommands: true, value: '/goal ', onChange: vi.fn(), onSubmit: vi.fn() };
    const { container, rerender } = render(<PromptInput {...props} disabled />);
    expect(container.querySelector('[data-command-hint]')).toBeNull();
    rerender(<PromptInput {...props} />);
    await waitFor(() => expect(container.querySelector('[data-command-hint]')).toHaveTextContent('describe the task to finish'));
  });

  it('lists commands first and moves the highlight across both sections', async () => {
    const user = userEvent.setup();
    render(<Composer slashCommands skills={skills} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/');
    const menu = within(await screen.findByRole('listbox'));
    const groups = menu.getAllByRole('group');
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveAccessibleName('Commands');
    expect(groups[1]).toHaveAccessibleName('Workspace skills');
    const [command, skill] = menu.getAllByRole('option');
    expect(command).toHaveAttribute('data-value', 'command:/goal');
    expect(skill).toHaveAttribute('data-value', 'skill:goal-review');
    expect(command).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowDown}');
    expect(skill).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    expect(input).toHaveValue('/goal-review ');
    await user.clear(input);
    await user.type(input, '/');
    expect(await screen.findByRole('option', { selected: true })).toHaveAttribute('data-value', 'command:/goal');
  });

  it('completes a bare exact command with Enter, as before, without submitting', async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    render(<Composer slashCommands skills={skills} onSubmit={submit} />);
    const input = screen.getByRole<HTMLTextAreaElement>('textbox');
    await user.type(input, '/goal');
    expect(await screen.findByRole('option', { selected: true })).toHaveTextContent('/goal');
    await user.keyboard('{Enter}');
    expect(submit).not.toHaveBeenCalled();
    expect(input).toHaveValue('/goal ');
  });

  it.each([
    '/goal Verify the migration on an existing workspace',
    '/goal-review this week',
  ])('submits the full draft %j when Enter follows an exact token', async draft => {
    const user = userEvent.setup();
    const submit = vi.fn();
    render(<Composer slashCommands skills={skills} onSubmit={submit} />);
    const input = screen.getByRole<HTMLTextAreaElement>('textbox');
    await user.click(input);
    fireEvent.change(input, { target: { value: draft } });
    const token = draft.split(' ')[0];
    input.setSelectionRange(token.length, token.length);
    fireEvent.select(input);
    expect(await screen.findByRole('option', { selected: true })).toHaveTextContent(token);
    await user.keyboard('{Enter}');
    expect(submit).toHaveBeenCalledOnce();
    expect(input).toHaveValue(draft);
  });

  it('keeps the command arguments when Tab completes from inside the token', async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    render(<Composer slashCommands onSubmit={submit} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/goal rest{Home}{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(input).toHaveProperty('selectionStart', 3);
    await user.keyboard('{Tab}');
    expect(input).toHaveValue('/goal rest');
    await waitFor(() => expect(input).toHaveProperty('selectionStart', 6));
    expect(submit).not.toHaveBeenCalled();
  });

  it('submits /compact even when a skill starts with the command name', async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    render(<Composer slashCommands skills={[{ name: 'compact-report', description: 'Short report' }]} onSubmit={submit} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/compact');
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.keyboard('{Enter}');
    expect(submit).toHaveBeenCalledOnce();
    expect(input).toHaveValue('/compact');
  });

  it('shows only workspace skills when commands are disabled and leaves /goal available to submit', async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    render(<ComposerSlashCommandsContext.Provider value>
      <Composer slashCommands={false} skills={skills} onSubmit={submit} />
    </ComposerSlashCommandsContext.Provider>);
    const input = screen.getByRole('textbox');
    await user.type(input, '/');
    const menu = within(await screen.findByRole('listbox'));
    expect(menu.getByRole('group')).toHaveAccessibleName('Workspace skills');
    expect(menu.getByRole('option')).toHaveAttribute('data-value', 'skill:goal-review');
    await user.keyboard('goal');
    expect(screen.queryByRole('listbox')).toBeNull();
    await user.keyboard('{Enter}');
    expect(submit).toHaveBeenCalledOnce();
    expect(input).toHaveValue('/goal');
  });

  it.each(['{ArrowDown}{Enter}', '{ArrowUp}{Tab}', 'click'])('inserts the active command with %s without submitting', async (selection) => {
    const user = userEvent.setup();
    const submit = vi.fn();
    render(<Composer slashCommands onSubmit={submit} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/');
    const commands = await screen.findByRole('group', { name: 'Commands' });
    const option = within(commands).getByRole('option', { name: /\/goal/ });
    expect(within(option).getByText('Work until a task is done')).toHaveAttribute('title', 'Work until a task is done');
    if (selection === 'click') await user.click(option);
    else await user.keyboard(selection);
    expect(input).toHaveFocus();
    expect(input).toHaveValue('/goal ');
    await waitFor(() => expect(input).toHaveProperty('selectionStart', 6));
    expect(screen.queryByRole('option')).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });
  it('keeps the menu dismissed for the current value and closes on a space', async () => {
    const user = userEvent.setup();
    render(<Composer slashCommands />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/go');
    expect(await screen.findByRole('option')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('option')).toBeNull();
    expect(input).toHaveValue('/go');
    await user.keyboard('al');
    expect(await screen.findByRole('option')).toBeVisible();
    await user.keyboard(' ');
    expect(screen.queryByRole('option')).toBeNull();
  });
  it.each(['welcome', 'thread'])('S2: the kill switch hides /goal in the %s composer', async composer => {
    const user = userEvent.setup();
    const enabled = goalModeEnabled({ GOAL_MODE_ENABLED: '0', WORKER_BASE_URL: 'https://camel.test',
      AGENT_RUNTIME_V2_TENANT: 'tenant', AGENT_RUNTIME_V2_API_TOKEN: 'token', AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: 'secret' });
    render(<ComposerSlashCommandsContext.Provider value={enabled}>
      <Composer slashCommands={composer === 'thread' ? enabled : undefined} />
    </ComposerSlashCommandsContext.Provider>);
    await user.type(screen.getByRole('textbox'), '/goal');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('defaults to disabled and honors the welcome composer context', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Composer />);
    await user.type(screen.getByRole('textbox'), '/');
    expect(screen.queryByRole('option')).toBeNull();
    rerender(<ComposerSlashCommandsContext.Provider value><Composer /></ComposerSlashCommandsContext.Provider>);
    await user.type(screen.getByRole('textbox'), '/');
    expect(await screen.findByRole('option')).toBeVisible();
  });
  it('closes while composing and gives the slash menu Tab when autocomplete is enabled', async () => {
    const user = userEvent.setup();
    render(<Composer slashCommands autocomplete={{
      enabled: true, contextKey: 'thread', getSuggestions: async () => [{ id: 's1', text: 'suggestion' }],
    }} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/go');
    expect(await screen.findByRole('option')).toBeVisible();
    fireEvent.compositionStart(input);
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.compositionEnd(input);
    expect(await screen.findByRole('option')).toBeVisible();
    await user.keyboard('{Tab}');
    expect(input).toHaveValue('/goal ');
  });
});
