import { parseUploadRefs } from '@/lib/chat-attachment-refs';
import { stripMentionAnnotations } from '@/lib/mentions';
import { GOAL_RESUME_EXTRA_ITERATIONS, type ThreadGoal } from '@/lib/thread-goal';

export type GoalBarTone = 'working' | 'needs_you' | 'paused' | 'attention' | 'done';

export interface GoalBarView {
  tone: GoalBarTone;
  statusLabel: string;
  progressLabel: string | null;
  detail: string;
  quote: string | null;
  summary: string | null;
  primaryAction: 'pause' | 'resume' | 'dismiss' | null;
  secondaryAction: { action: 'resume'; label: string } | null;
  canCancel: boolean;
  /** The bar opens by itself when the goal enters this state while the page is open. */
  autoExpand: boolean;
}

function followUps(count: number): string {
  return count === 1 ? '1 automatic follow-up' : `${count} automatic follow-ups`;
}

export function goalBarView(goal: ThreadGoal, { possiblyStalled = false } = {}): GoalBarView {
  const { iterations, maxIterations } = goal;
  const common = {
    progressLabel: null,
    quote: null,
    summary: null,
    secondaryAction: null,
    canCancel: true,
    autoExpand: false,
  };
  switch (goal.status) {
    case 'active': {
      if (possiblyStalled) return {
        ...common, tone: 'attention', statusLabel: 'Seems stuck?', primaryAction: 'resume',
        detail: "camelAI hasn't made progress on this goal for a few minutes. Resume to nudge it, or cancel the goal.",
      };
      const remaining = maxIterations - iterations;
      return {
        ...common, tone: 'working', statusLabel: 'Working', primaryAction: 'pause',
        progressLabel: remaining <= 5
          ? (remaining === 1 ? '1 follow-up left' : `${remaining} follow-ups left`)
          : null,
        detail: iterations === 0
          ? `camelAI keeps going on its own until this is done, up to ${followUps(maxIterations)}. Each counts as a message.`
          : `camelAI keeps going on its own until this is done. Used ${iterations} of ${followUps(maxIterations)}; each counts as a message.`,
      };
    }
    case 'blocked': {
      const needsAnswer = goal.reason === 'input';
      return {
        ...common, tone: 'needs_you', statusLabel: 'Needs you', primaryAction: null,
        detail: needsAnswer
          ? 'camelAI asked you a question. Answer it to keep going.'
          : 'Reply in the chat to keep going.',
        quote: needsAnswer ? null : goal.detail,
        secondaryAction: needsAnswer ? null : { action: 'resume', label: 'Continue without replying' },
        autoExpand: !needsAnswer,
      };
    }
    case 'paused': {
      const paused: GoalBarView = {
        ...common, tone: 'paused', statusLabel: 'Paused', primaryAction: 'resume',
        detail: 'camelAI won’t continue on its own until you resume. Messages you send get a normal reply.',
      };
      switch (goal.reason) {
        case 'stopped':
          return { ...paused, detail: 'You stopped camelAI. Resume to pick up where it left off.' };
        case 'other_sender':
          return { ...paused, detail: 'Paused because someone else sent a message. Resume to keep going.' };
        case 'run_cancelled':
          return { ...paused, detail: 'The last step was cancelled. Resume to pick up where it left off.' };
        case 'run_failed':
          return {
            ...paused, tone: 'attention', statusLabel: 'Paused · step failed',
            detail: 'The last step failed. Resume to try again.',
          };
        case 'cap':
          return {
            ...paused, tone: 'attention', statusLabel: 'Paused · out of follow-ups',
            detail: `Used all ${followUps(maxIterations)} and the goal isn’t done yet. Check the latest update, then resume for ${GOAL_RESUME_EXTRA_ITERATIONS} more.`,
          };
        case 'refused':
          return {
            ...paused, tone: 'attention', statusLabel: 'Paused · can’t continue', quote: goal.detail,
            detail: 'camelAI couldn’t start the next step. Resume once this is resolved.',
            // The reason (a limit, credits, access) is the quote: show it without a click.
            autoExpand: true,
          };
        default:
          return paused;
      }
    }
    case 'completed':
      return {
        ...common, tone: 'done', statusLabel: 'Done', primaryAction: 'dismiss',
        detail: iterations === 0 ? 'Finished without any automatic follow-ups.' : `Finished after ${followUps(iterations)}.`,
        summary: goal.summary, canCancel: false, autoExpand: true,
      };
  }
}

/** Both forms omit attachment references and mention annotations. Only the collapsed form folds whitespace. */
export function goalDisplayObjective(objective: string): { oneLine: string; full: string } {
  const full = stripMentionAnnotations(parseUploadRefs(objective).cleanContent).trim();
  return { oneLine: full.replace(/\s+/g, ' '), full };
}
