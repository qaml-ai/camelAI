import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PromptInput, type PromptInputAutocompleteConfig } from '@/components/prompt-input';
import { goalModeEnabled } from '@/lib/agent-runtime-shared';
import { ComposerSlashCommandsContext } from '@/components/slash-command-menu';

function Composer({ slashCommands, onSubmit = vi.fn(), autocomplete }: {
  slashCommands?: boolean;
  onSubmit?: () => void;
  autocomplete?: PromptInputAutocompleteConfig;
}) {
  const [value, setValue] = useState('');
  return <PromptInput value={value} onChange={setValue} onSubmit={onSubmit} slashCommands={slashCommands} autocomplete={autocomplete} enableVoiceRecording={false} />;
}

describe('PromptInput slash commands', () => {
  it.each(['{ArrowDown}{Enter}', '{ArrowUp}{Tab}', 'click'])('inserts the active command with %s without submitting', async (selection) => {
    const user = userEvent.setup();
    const submit = vi.fn();
    render(<Composer slashCommands onSubmit={submit} />);
    const input = screen.getByRole('textbox');
    await user.type(input, '/');
    const option = await screen.findByRole('option', { name: /\/goal/ });
    expect(option).toHaveTextContent('Work until a task is done');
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
