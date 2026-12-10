import { describe, expect, it } from 'vitest';
import { goalBarView, goalDisplayObjective, type GoalBarView } from '@/lib/goal-bar-state';
import { GOAL_RESUME_EXTRA_ITERATIONS, type ThreadGoal } from '@/lib/thread-goal';

const goal: ThreadGoal = {
  epoch: 1,
  id: 'g', threadId: 't', status: 'active', reason: null, objective: 'Fix the tests',
  detail: 'From the agent', summary: 'All green', startedBy: 'u', iterations: 3,
  maxIterations: 40, createdAt: 1, updatedAt: 2, completedAt: null,
};

describe('goalBarView', () => {
  it('S4: a possibly stalled active goal offers Resume without expanding', () => {
    expect(goalBarView(goal, { possiblyStalled: true })).toMatchObject({
      tone: 'attention', statusLabel: 'Seems stuck?', primaryAction: 'resume', canCancel: true, autoExpand: false,
      detail: "camelAI hasn't made progress on this goal for a few minutes. Resume to nudge it, or cancel the goal.",
    });
  });

  const rows: Array<[ThreadGoal['status'], ThreadGoal['reason'], Partial<GoalBarView>]> = [
    ['active', null, {
      tone: 'working', statusLabel: 'Working', primaryAction: 'pause', progressLabel: '2 follow-ups left',
      detail: 'camelAI keeps going on its own until this is done. Used 38 of 40 automatic follow-ups; each counts as a message.',
    }],
    ['blocked', 'agent', {
      tone: 'needs_you', statusLabel: 'Needs you', detail: 'Reply in the chat to keep going.', quote: goal.detail,
      secondaryAction: { action: 'resume', label: 'Continue without replying' }, autoExpand: true,
    }],
    ['blocked', 'input', {
      tone: 'needs_you', statusLabel: 'Needs you', detail: 'camelAI asked you a question. Answer it to keep going.',
    }],
    ['paused', 'user', {
      tone: 'paused', statusLabel: 'Paused', primaryAction: 'resume',
      detail: 'camelAI won’t continue on its own until you resume. Messages you send get a normal reply.',
    }],
    ['paused', 'stopped', {
      tone: 'paused', statusLabel: 'Paused', primaryAction: 'resume',
      detail: 'You stopped camelAI. Resume to pick up where it left off.',
    }],
    ['paused', 'other_sender', {
      tone: 'paused', statusLabel: 'Paused', primaryAction: 'resume',
      detail: 'Paused because someone else sent a message. Resume to keep going.',
    }],
    ['paused', 'run_cancelled', {
      tone: 'paused', statusLabel: 'Paused', primaryAction: 'resume',
      detail: 'The last step was cancelled. Resume to pick up where it left off.',
    }],
    ['paused', 'run_failed', {
      tone: 'attention', statusLabel: 'Paused · step failed', primaryAction: 'resume',
      detail: 'The last step failed. Resume to try again.',
    }],
    ['paused', 'cap', {
      tone: 'attention', statusLabel: 'Paused · out of follow-ups', primaryAction: 'resume',
      detail: `Used all 40 automatic follow-ups and the goal isn’t done yet. Check the latest update, then resume for ${GOAL_RESUME_EXTRA_ITERATIONS} more.`,
    }],
    ['paused', 'refused', {
      tone: 'attention', statusLabel: 'Paused · can’t continue', primaryAction: 'resume', quote: goal.detail,
      detail: 'camelAI couldn’t start the next step. Resume once this is resolved.', autoExpand: true,
    }],
    ['completed', null, {
      tone: 'done', statusLabel: 'Done', primaryAction: 'dismiss', canCancel: false, autoExpand: true,
      detail: 'Finished after 38 automatic follow-ups.', summary: goal.summary,
    }],
  ];
  it.each(rows)('maps %s / %s', (status, reason, expected) => {
    expect(goalBarView({ ...goal, status, reason, iterations: 38 })).toEqual({
      primaryAction: null, secondaryAction: null, canCancel: true, autoExpand: false,
      progressLabel: null, quote: null, summary: null, ...expected,
    });
  });

  it.each([
    [6, null],
    [5, '5 follow-ups left'],
    [1, '1 follow-up left'],
    [0, '0 follow-ups left'],
  ] as const)('shows the active progress label with %i remaining', (remaining, expected) => {
    expect(goalBarView({ ...goal, iterations: goal.maxIterations - remaining }).progressLabel).toBe(expected);
  });

  it('describes a new goal and uses the singular for a limit of one', () => {
    expect(goalBarView({ ...goal, iterations: 0, maxIterations: 1 }).detail).toBe(
      'camelAI keeps going on its own until this is done, up to 1 automatic follow-up. Each counts as a message.',
    );
  });

  it.each([
    [0, 'Finished without any automatic follow-ups.'],
    [1, 'Finished after 1 automatic follow-up.'],
  ] as const)('describes a goal completed after %i follow-ups', (iterations, expected) => {
    expect(goalBarView({ ...goal, status: 'completed', iterations }).detail).toBe(expected);
  });

  it.each([['paused', 'user'], ['blocked', 'agent']] as const)('falls back for unknown %s reasons', (status, fallback) => {
    const reason = 'new_reason' as ThreadGoal['reason'];
    expect(goalBarView({ ...goal, status, reason })).toEqual(goalBarView({ ...goal, status, reason: fallback }));
  });
});

it('cleans objective references and preserves newlines and spacing in the expanded view', () => {
  const objective = 'Check @docs ⟦ref: project id=docs⟧\n  and   report\n\n(user uploaded file to uploads/input.pdf) ⟦upload: generated_transcript source_thread_id=t⟧';
  expect(goalDisplayObjective(objective)).toEqual({
    full: 'Check @docs\n  and   report',
    oneLine: 'Check @docs and report',
  });
});
