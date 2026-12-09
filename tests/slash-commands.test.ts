import { describe, expect, it } from 'vitest';
import { composerSlashQuery, isSupportedSlashCommand, matchComposerSlashCommands } from '@/lib/slash-commands';

describe('composer slash commands', () => {
  it('supports /goal', () => expect(isSupportedSlashCommand('/goal')).toBe(true));
  it.each([
    ['/', 1, ''], ['/go', 3, 'go'], ['/goal', 5, 'goal'], ['/GOAL', 2, 'goal'],
    ['/a-b', 1, 'a-b'],
  ] as const)('opens for %j at caret %i', (text, caret, query) => {
    expect(composerSlashQuery(text, caret)).toEqual({ query, end: text.length });
  });
  it.each([
    ['/goal x', 3], [' /go', 4], ['hello /go', 9], ['/goal', 0], ['/go', 4],
    ['/g0', 3], ['//', 2], ['go', 1], ['/goal\nx', 3],
  ] as const)('closes for %j at caret %i', (text, caret) => {
    expect(composerSlashQuery(text, caret)).toBeNull();
  });
  it('offers only catalog commands matching the case-insensitive prefix', () => {
    const goal = [{ command: '/goal', description: 'Work until a task is done', insertText: '/goal ' }];
    expect(matchComposerSlashCommands('')).toEqual(goal);
    expect(matchComposerSlashCommands('GO')).toEqual(goal);
    expect(matchComposerSlashCommands('oal')).toEqual([]);
    expect(matchComposerSlashCommands('compact')).toEqual([]);
  });
});
