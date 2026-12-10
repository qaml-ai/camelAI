import { describe, expect, it } from 'vitest';
import { composerSlashQuery, isSupportedSlashCommand, matchComposerSlashCommands, SUPPORTED_SLASH_COMMANDS } from '@/lib/slash-commands';

describe('composer slash commands', () => {
  it('supports /goal', () => expect(isSupportedSlashCommand('/goal')).toBe(true));
  it.each([
    ['/', 1, '', 1], ['/go', 3, 'go', 3], ['/goal', 5, 'goal', 5], ['/GOAL', 2, 'g', 5],
    ['/a-b', 1, '', 4], ['/g0', 3, 'g0', 3], ['/wee', 4, 'wee', 4],
    ['/WEEK-2 end', 7, 'week-2', 7], ['/goal x', 3, 'go', 5], ['/goal\nx', 3, 'go', 5],
  ] as const)('opens for %j at caret %i', (text, caret, query, end) => {
    expect(composerSlashQuery(text, caret, true)).toEqual({ query, end });
  });
  it.each([
    [' /go', 4], ['hello /go', 9], ['/goal', 0], ['/go', 4], ['//', 2], ['go', 1],
    ['/a b', 4], ['/a\n', 3], ['/go!', 2], ['/go_extra', 3],
  ] as const)('closes for %j at caret %i', (text, caret) => {
    expect(composerSlashQuery(text, caret, true)).toBeNull();
  });
  it.each(SUPPORTED_SLASH_COMMANDS)('leaves %s available for submission when commands are disabled', (command) => {
    expect(composerSlashQuery(command, command.length, false)).toBeNull();
  });
  it('suppresses an unlisted built-in even with the caret partway through the token', () => {
    expect(composerSlashQuery('/COMPACT later', 2, true)).toBeNull();
  });
  it('offers only catalog commands matching the case-insensitive prefix', () => {
    const goal = [{ command: '/goal', description: 'Work until a task is done', insertText: '/goal ', argumentHint: 'describe the task to finish' }];
    expect(matchComposerSlashCommands('')).toEqual(goal);
    expect(matchComposerSlashCommands('GO')).toEqual(goal);
    expect(matchComposerSlashCommands('oal')).toEqual([]);
    expect(matchComposerSlashCommands('compact')).toEqual([]);
  });
});
