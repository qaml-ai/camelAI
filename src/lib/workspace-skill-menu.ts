import type { WorkspaceSkillMenuItem } from './workspace-skills';

export function rankWorkspaceSkills(skills: WorkspaceSkillMenuItem[], query: string): WorkspaceSkillMenuItem[] {
  const search = query.toLowerCase();
  function tier(skill: WorkspaceSkillMenuItem) {
    const name = skill.name.toLowerCase();
    if (!search || name === search) return 0;
    if (name.startsWith(search)) return 1;
    if (name.includes(search)) return 2;
    if (skill.description.toLowerCase().includes(search)) return 3;
    return -1;
  }
  return skills.map((skill) => ({ skill, tier: tier(skill) }))
    .filter((item) => item.tier >= 0)
    .sort((a, b) => a.tier - b.tier || a.skill.name.localeCompare(b.skill.name))
    .map(({ skill }) => skill);
}
