import { describe, expect, it } from 'vitest';
import { rankWorkspaceSkills } from '@/lib/workspace-skill-menu';

describe('workspace skill menu', () => {
  it('ranks exact, prefix, name substring and description matches alphabetically within each tier', () => {
    const skills = ['next-week', 'weekly', 'month', 'week-two', 'week', 'daily'].map((name) => ({
      name, description: name === 'month' ? 'Summarize the WEEK' : '',
    }));
    expect(rankWorkspaceSkills(skills, 'WEEK').map((s) => s.name))
      .toEqual(['week', 'week-two', 'weekly', 'next-week', 'month']);
    expect(rankWorkspaceSkills(skills, '').map((s) => s.name))
      .toEqual(['daily', 'month', 'next-week', 'week', 'week-two', 'weekly']);
    expect(rankWorkspaceSkills(skills, 'budget')).toEqual([]);
  });
});
