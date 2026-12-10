/**
 * Goal mode (`/goal <objective>`): the contract the worker (the loop driver in
 * workers/main/src/agent-runtime/goal-mode.ts, the goal tools, the prompts)
 * and the chat UI (the goal bar, the transcript) share.
 *
 * A thread has at most one goal. While it is active, every run that ends
 * normally without the agent calling `complete_goal` or `block_goal` is
 * followed by an automatic continuation turn, up to `maxIterations`.
 */

import type { BillingPlan } from '../types';

export const GOAL_COMMAND = '/goal';

/** Each concurrent goal can spend the same remaining headroom. Enterprise caps bound runaway loops. */
export function goalConcurrencyLimits(plan: BillingPlan): { org: number; user: number } {
  switch (plan) {
    case 'free':
    case 'payg': return { org: 2, user: 2 };
    case 'starter': return { org: 3, user: 3 };
    case 'pro': return { org: 5, user: 3 };
    case 'team': return { org: 10, user: 3 };
    case 'enterprise': return { org: 25, user: 5 };
  }
}

/** Only the server may submit runtime requests in this namespace. */
export function isGoalRequestId(id?: string | null): boolean {
  return typeof id === 'string' && /^goal[_-]/i.test(id);
}

/** Automatic continuations one goal may start before it pauses (server-enforced). */
export const GOAL_DEFAULT_MAX_ITERATIONS = 20;
/** How many more continuations "Resume" grants a goal that paused at its cap. */
export const GOAL_RESUME_EXTRA_ITERATIONS = 20;

export const GOAL_OBJECTIVE_MAX_CHARS = 4_000;
export const GOAL_SUMMARY_MAX_CHARS = 4_000;
export const GOAL_BLOCK_REASON_MAX_CHARS = 2_000;

/**
 * `active`: the agent is working on it (continuations follow each run).
 * `blocked`: the agent needs the user (block_goal, or a pending human input).
 * `paused`: no continuations until the user resumes it.
 * `completed`: the agent called complete_goal.
 */
export type ThreadGoalStatus = 'active' | 'blocked' | 'paused' | 'completed';

/** Why a goal is blocked: the agent called block_goal, or it waits on a human input. */
export type ThreadGoalBlockedReason = 'agent' | 'input';

/**
 * Why a goal is paused: the user paused it from the goal bar (`user`), pressed
 * Stop (`stopped`), another person sent a message (`other_sender`),
 * its last run failed or was cancelled, it used all its
 * continuations (`cap`), or a continuation turn was refused (`refused`:
 * credits, spend or daily limits, access, a ban).
 */
export type ThreadGoalPausedReason = 'user' | 'stopped' | 'other_sender' | 'run_failed' | 'run_cancelled' | 'cap' | 'refused';

export type ThreadGoalReason = ThreadGoalBlockedReason | ThreadGoalPausedReason;

export interface ThreadGoal {
  epoch: number;
  id: string;
  threadId: string;
  objective: string;
  status: ThreadGoalStatus;
  /** Why it is blocked or paused; null while active or completed. */
  reason: ThreadGoalReason | null;
  /** block_goal's reason (the agent's words), or a refused turn's user-facing message. */
  detail: string | null;
  /** complete_goal's summary. */
  summary: string | null;
  startedBy: string;
  /** Automatic continuations started so far. */
  iterations: number;
  maxIterations: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

/** The goal actions the goal bar posts to `POST /api/threads/:id/goal`. */
export type ThreadGoalAction = 'pause' | 'resume' | 'end';

export const GOAL_COMMAND_EMPTY_ERROR =
  'Add what you want done after /goal, for example: /goal Make the signup tests pass';
export const GOAL_COMMAND_TOO_LONG_ERROR = `Keep the goal under ${GOAL_OBJECTIVE_MAX_CHARS.toLocaleString('en-US')} characters.`;

/**
 * A `/goal <objective>` message: its objective, an error for a `/goal` with
 * no usable objective, or null for any other message (including `/goals`).
 */
export function parseGoalCommand(text: string): { objective: string } | { error: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(GOAL_COMMAND)) return null;
  const rest = trimmed.slice(GOAL_COMMAND.length);
  if (rest.length > 0 && !/^\s/.test(rest)) return null;
  const objective = rest.trim();
  if (!objective) return { error: GOAL_COMMAND_EMPTY_ERROR };
  if (objective.length > GOAL_OBJECTIVE_MAX_CHARS) return { error: GOAL_COMMAND_TOO_LONG_ERROR };
  return { objective };
}

/**
 * The marker that opens the hidden system block of every message goal mode
 * writes, so the transcript can tell them apart:
 * - `start`: the user's `/goal` message (the user's text follows the block);
 * - `reminder`: a user message sent while a goal is active or blocked;
 * - `continue N/M`: an automatic continuation (nothing visible follows);
 * - `resume`: the user pressed Resume (nothing visible follows).
 */
export type GoalMessageKind =
  | { kind: 'start' }
  | { kind: 'reminder' }
  | { kind: 'resume' }
  | { kind: 'continue'; iteration: number; max: number };

export function goalMarker(message: GoalMessageKind): string {
  switch (message.kind) {
    case 'continue':
      return `[camelai goal: continue ${message.iteration}/${message.max}]`;
    default:
      return `[camelai goal: ${message.kind}]`;
  }
}

const SYSTEM_BLOCK_REGEX = /<camelai system message>([\s\S]*?)<\/camelai system message>/g;
const GOAL_MARKER_REGEX = /^\s*\[camelai goal: (start|reminder|resume|continue (\d+)\/(\d+))\]/;

/**
 * The goal message a user-role message is, from the marker of its first
 * goal system block; null for any other message.
 */
export function parseGoalMessage(text: string): GoalMessageKind | null {
  for (const match of text.matchAll(SYSTEM_BLOCK_REGEX)) {
    const marker = GOAL_MARKER_REGEX.exec(match[1] ?? '');
    if (!marker) continue;
    if (marker[2] && marker[3]) {
      return { kind: 'continue', iteration: Number(marker[2]), max: Number(marker[3]) };
    }
    return { kind: marker[1] as 'start' | 'reminder' | 'resume' };
  }
  return null;
}

/**
 * An automatic message of goal mode (a continuation or a resume): one the
 * transcript shows as a quiet system line, never as the user's bubble.
 */
export function parseGoalAutoMessage(text: string): Extract<GoalMessageKind, { kind: 'continue' | 'resume' }> | null {
  const message = parseGoalMessage(text);
  if (!message || (message.kind !== 'continue' && message.kind !== 'resume')) return null;
  // Only when nothing visible follows the hidden block.
  if (text.replace(SYSTEM_BLOCK_REGEX, '').trim()) return null;
  return message;
}

/**
 * Text placed inside a `<camelai system message>` block cannot close it early.
 * Removing a tag can join the halves of another around it, so this repeats
 * until nothing is left to remove.
 */
export function sanitizeGoalText(text: string): string {
  let current = text;
  for (;;) {
    const next = current.replace(/<\/?camelai system message>/gi, '');
    if (next === current) return current.trim();
    current = next;
  }
}
