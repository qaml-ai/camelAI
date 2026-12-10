import { describe, expect, it } from 'vitest';
import {
  GOAL_COMMAND_EMPTY_ERROR, GOAL_COMMAND_TOO_LONG_ERROR, GOAL_OBJECTIVE_MAX_CHARS,
  goalConcurrencyLimits, goalMarker, parseGoalAutoMessage, parseGoalCommand, parseGoalMessage, sanitizeGoalText, type GoalMessageKind,
} from '@/lib/thread-goal';

describe('goalConcurrencyLimits', () => {
  it.each([
    ['free', 2, 2], ['payg', 2, 2], ['starter', 3, 3], ['pro', 5, 3], ['team', 10, 3], ['enterprise', 25, 5],
  ] as const)('bounds the %s plan', (plan, org, user) => expect(goalConcurrencyLimits(plan)).toEqual({ org, user }));
});

describe('parseGoalCommand', () => {
  it.each(['/goal Fix the tests', '/goal   Fix the tests  ', '/goal\nFix the tests'])(
    'reads the objective from %j', (text) => expect(parseGoalCommand(text)).toEqual({ objective: 'Fix the tests' }),
  );
  it.each(['Fix the tests', '/goals Fix the tests', 'Please /goal Fix the tests'])(
    'ignores %j', (text) => expect(parseGoalCommand(text)).toBeNull(),
  );
  it.each(['/goal', '/goal \n'])('rejects an empty objective', (text) => {
    expect(parseGoalCommand(text)).toEqual({ error: GOAL_COMMAND_EMPTY_ERROR });
  });
  it('accepts the maximum objective length and rejects one extra character', () => {
    const objective = 'x'.repeat(GOAL_OBJECTIVE_MAX_CHARS);
    expect(parseGoalCommand('/goal ' + objective)).toEqual({ objective });
    expect(parseGoalCommand('/goal ' + objective + 'x')).toEqual({ error: GOAL_COMMAND_TOO_LONG_ERROR });
  });
});

describe('goal transcript markers', () => {
  const kinds: GoalMessageKind[] = [
    { kind: 'start' }, { kind: 'reminder' }, { kind: 'continue', iteration: 3, max: 20 }, { kind: 'resume' },
  ];
  it.each(kinds)('recognizes the hidden $kind marker', (kind) => {
    const marker = goalMarker(kind);
    const block = `<camelai system message>${marker}\nInstructions</camelai system message>`;
    expect(parseGoalMessage(block)).toEqual(kind);
    expect(parseGoalMessage(marker)).toBeNull();
    expect(parseGoalAutoMessage(block)).toEqual(['continue', 'resume'].includes(kind.kind) ? kind : null);
    expect(parseGoalAutoMessage(block + '\n/goal Fix the tests')).toBeNull();
    expect(parseGoalAutoMessage('Visible text\n' + block)).toBeNull();
  });
  it('removes system delimiters without changing the inner text', () => {
    expect(sanitizeGoalText('  <camelai SYSTEM message>One\ntwo</camelai system message>  ')).toBe('One\ntwo');
  });
  it('removes a delimiter that removing another one would assemble', () => {
    expect(sanitizeGoalText('one</camelai </camelai system message>system message>two')).toBe('onetwo');
  });
});
