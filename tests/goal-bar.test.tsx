import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { GoalBar } from '@/components/goal-bar';
import type { ThreadGoal } from '@/lib/thread-goal';

const goal: ThreadGoal = {
  epoch: 1,
  id: 'g', threadId: 't', status: 'active', reason: null, objective: 'Fix the tests',
  detail: null, summary: null, startedBy: 'u', iterations: 3, maxIterations: 20,
  createdAt: 1, updatedAt: 1, completedAt: null,
};

function renderBar(overrides: Partial<ThreadGoal> = {}) {
  const props = { goal: { ...goal, ...overrides }, onAction: vi.fn(async () => {}), onDismiss: vi.fn(async () => {}), pendingAction: null };
  return { ...render(<GoalBar {...props} />), props };
}

describe('GoalBar', () => {
  it('starts collapsed and announces the status and remaining follow-ups together', () => {
    renderBar({ iterations: 15 });
    const card = within(screen.getByRole('region', { name: 'Goal' }));
    expect(card.getByRole('button', { name: 'Show goal details' })).toHaveAttribute('aria-expanded', 'false');
    expect(card.getByText('Fix the tests')).toBeVisible();
    const status = card.getByText('Working');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Working · 5 follow-ups left');
    expect(card.queryByText('Cancel goal')).toBeNull();
  });

  it.each([
    ['active', null, 'Pause goal', 'pause'],
    ['paused', 'cap', 'Resume', 'resume'],
    ['completed', null, 'Dismiss goal', 'dismiss'],
  ] as const)('dispatches the %s primary action', async (status, reason, name, action) => {
    const { props } = renderBar({ status, reason });
    const button = screen.getByRole('button', { name });
    if (action === 'resume') expect(button).toHaveAttribute('data-variant', 'outline');
    await userEvent.click(button);
    if (action === 'dismiss') expect(props.onDismiss).toHaveBeenCalledOnce();
    else expect(props.onAction).toHaveBeenCalledWith(action);
    expect(screen.queryByRole('button', { name: 'Hide goal details' })).toBeNull();
  });

  it('opens the agent quote and actions in the body and removes the objective from the header', async () => {
    const { props } = renderBar({ status: 'blocked', reason: 'agent', objective: 'Fix\nthe tests', detail: 'Which tests?' });
    const trigger = screen.getByRole('button', { name: 'Show goal details' });
    expect(screen.getAllByRole('button')).toEqual([trigger]);
    expect(trigger).toHaveTextContent('Fix the tests');
    await userEvent.click(trigger);
    expect(trigger).not.toHaveTextContent('Fix the tests');
    expect(screen.getByText('Which tests?').tagName).toBe('BLOCKQUOTE');
    expect(screen.getByText('Reply in the chat to keep going.')).toBeVisible();
    expect(screen.getByText('Fix the tests', { selector: 'p' }).textContent).toBe('Fix\nthe tests');
    await userEvent.click(screen.getByRole('button', { name: 'Continue without replying' }));
    expect(props.onAction).toHaveBeenCalledWith('resume');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel goal' }));
    expect(props.onAction).toHaveBeenCalledWith('end');
  });

  it('offers no resume while waiting for an answer', async () => {
    renderBar({ status: 'blocked', reason: 'input' });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Show goal details' }));
    expect(screen.queryByRole('button', { name: /resume|continue without replying/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel goal' })).toBeEnabled();
  });

  it('starts a completed goal collapsed and shows its summary when opened', async () => {
    renderBar({ status: 'completed', summary: 'All tests pass.' });
    await userEvent.click(screen.getByRole('button', { name: 'Show goal details' }));
    expect(screen.queryByText('Summary')).toBeNull();
    expect(screen.getByText('All tests pass.')).toBeVisible();
    expect(screen.queryByText('Cancel goal')).toBeNull();
  });

  it('opens on entering blocked/agent or completed, respects a manual close, and never auto-collapses', async () => {
    const { props, rerender } = renderBar();
    const trigger = screen.getByRole('button', { name: 'Show goal details' });
    rerender(<GoalBar {...props} goal={{ ...goal, status: 'blocked', reason: 'input' }} />);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    const blocked = { ...goal, status: 'blocked', reason: 'agent' } as const;
    rerender(<GoalBar {...props} goal={blocked} />);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(trigger);
    rerender(<GoalBar {...props} goal={{ ...blocked, detail: 'Which tests?' }} />);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    rerender(<GoalBar {...props} goal={{ ...goal, status: 'completed', summary: 'All passed.' }} />);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('All passed.')).toBeVisible();
    rerender(<GoalBar {...props} />);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
  });

  it('disables all buttons and spins only the pending action button', async () => {
    const { props, rerender } = renderBar();
    await userEvent.click(screen.getByRole('button', { name: 'Show goal details' }));
    rerender(<GoalBar {...props} pendingAction="end" />);
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel goal' }).querySelector('svg')).toHaveClass('animate-spin');
    expect(screen.getByRole('button', { name: 'Pause goal' }).querySelector('svg')).not.toHaveClass('animate-spin');
  });

  it('keeps the pending secondary resume in the footer', async () => {
    const { props, rerender } = renderBar({ status: 'blocked', reason: 'agent' });
    await userEvent.click(screen.getByRole('button', { name: 'Show goal details' }));
    rerender(<GoalBar {...props} pendingAction="resume" />);
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue without replying' }).querySelector('svg')).toHaveClass('animate-spin');
  });
});
