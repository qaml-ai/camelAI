import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { MessageBubble } from '@/components/message-bubble';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { Message } from '@/types';

vi.mock('@/hooks/use-auth-data', () => ({ useAuthData: () => ({ currentWorkspace: { id: 'w' } }) }));

function renderMessage(content: Message['content'], onCopy = vi.fn(), clientMessageId?: string) {
  const message: Message = { id: 'm', thread_id: 't', role: 'user', content, clientMessageId, created_at: 1, authorDisplayName: 'Alex' };
  return render(
    <TooltipProvider>
      <MessageBubble message={message} onCopy={onCopy} copiedId={null} onFork={vi.fn()} />
    </TooltipProvider>,
  );
}

describe('goal transcript messages', () => {
  it('renders an automatic follow-up as a focusable note with its tooltip and no author or actions', async () => {
    renderMessage([
      { type: 'text', text: '<camelai system message>[camelai goal: continue 3/20]' },
      { type: 'text', text: 'Instructions</camelai system message>' },
    ], undefined, 'goal_abc_1_3_3'); // Runtime attribution is required for the automatic line.
    const note = screen.getByRole('note');
    expect(note.textContent).toBe('Kept going on its own · follow-up 3');
    expect(note.querySelector('svg')).toHaveClass('lucide-target');
    expect(screen.queryByLabelText('Message actions')).toBeNull();
    expect(screen.queryByText(/Alex/)).toBeNull();
    await userEvent.tab();
    expect(note).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Sent automatically because the goal isn’t done yet.');
  });
  it.each(['goal_resume_abc_2', 'goal-resume-abc'])('renders a resume with request ID %s as a note', async id => {
    renderMessage('<camelai system message>[camelai goal: resume]</camelai system message>', undefined, id);
    expect(screen.getByRole('note')).toHaveTextContent('Goal resumed');
    expect(screen.queryByLabelText('Message actions')).toBeNull();
    await userEvent.tab();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('The goal was resumed, so camelAI picked up where it left off.');
  });
  it.each([
    [undefined, '[camelai goal: continue 3/20]'],
    ['ordinary_id', '[camelai goal: resume]'],
  ])('keeps ordinary author attribution for %s with %s', (id, marker) => {
    renderMessage(`<camelai system message>${marker}</camelai system message>`, undefined, id);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByText(marker!)).toBeVisible();
    expect(within(screen.getByRole('group', { name: 'Message actions' })).getByText(/Alex/)).toBeVisible();
  });
  it('requires a goal marker even with a reserved ID', () => {
    renderMessage('Ordinary message', undefined, 'goal_reserved');
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByText('Ordinary message')).toBeVisible();
  });
  it('renders the Goal token and Markdown objective while copying the original command', async () => {
    const onCopy = vi.fn();
    renderMessage('<camelai system message>[camelai goal: start]</camelai system message>\n/goal Fix **the tests**', onCopy);
    expect(screen.queryByRole('note')).toBeNull();
    const token = screen.getByText('Goal');
    expect(token.querySelector('svg')).toHaveClass('lucide-target');
    expect(screen.getByText('the tests', { selector: 'strong' })).toBeVisible();
    expect(screen.queryByText(/\/goal/)).toBeNull();
    const actions = within(screen.getByRole('group', { name: 'Message actions' }));
    expect(actions.getByText(/Alex/)).toBeVisible();
    await userEvent.click(actions.getByRole('button'));
    expect(onCopy).toHaveBeenCalledWith('m', '/goal Fix **the tests**');
  });

  it('preserves mentions and upload chips and marks only the leading command across text blocks', () => {
    renderMessage([
      { type: 'text', text: '<camelai system message>[camelai goal: start]</camelai system message>' },
      { type: 'text', text: '/goal Fix the tests in @docs ⟦ref: project id=docs⟧' },
      { type: 'text', text: '/goal is the command to document' },
      { type: 'text', text: '(user uploaded file to uploads/report-1710000000-abcd.csv)' },
    ]);
    expect(screen.getByText('Goal')).toBeVisible();
    expect(screen.getByText('Fix the tests in')).toBeVisible();
    expect(screen.getByText('@docs', { selector: 'span' })).toBeVisible();
    expect(screen.getByText('report.csv')).toBeVisible();
    expect(screen.getByText('/goal is the command to document')).toBeVisible();
  });
});
