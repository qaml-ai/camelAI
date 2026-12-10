/**
 * Route-side access to a workspace's instructions and skills, stored in the
 * org's OrgDO (workers/main/src/identity/org/workspace-guidance.ts). Callers
 * check the session's access to the workspace first; OrgDO checks that the
 * workspace belongs to the org and validates every write.
 */
import type {
  WorkspaceGuidanceResult,
  WorkspaceInstructions,
  WorkspaceSkill,
  WorkspaceSkillInput,
  WorkspaceSkillMenuItem,
  WorkspaceSkillSummary,
} from './workspace-skills';

type GuidanceEnv = { ORG: DurableObjectNamespace };

/** The OrgDO RPCs behind workspace instructions and skills. */
export interface WorkspaceGuidanceOrgStub {
  getWorkspaceInstructions(workspaceId: string): Promise<WorkspaceInstructions>;
  setWorkspaceInstructions(
    workspaceId: string,
    content: string,
    actorId: string,
    expectedUpdatedAt: number | null,
  ): Promise<WorkspaceGuidanceResult<WorkspaceInstructions>>;
  listWorkspaceSkills(workspaceId: string): Promise<WorkspaceSkillSummary[]>;
  getWorkspaceSkill(workspaceId: string, skillId: string): Promise<WorkspaceSkill | null>;
  createWorkspaceSkill(
    workspaceId: string,
    input: WorkspaceSkillInput,
    actorId: string,
  ): Promise<WorkspaceGuidanceResult<WorkspaceSkill>>;
  updateWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    input: WorkspaceSkillInput,
    actorId: string,
    expectedUpdatedAt: number,
  ): Promise<WorkspaceGuidanceResult<WorkspaceSkill>>;
  deleteWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    actorId: string,
  ): Promise<WorkspaceGuidanceResult<{ id: string }>>;
}

export function workspaceGuidanceStub(env: GuidanceEnv, orgId: string): WorkspaceGuidanceOrgStub {
  return env.ORG.get(env.ORG.idFromName(orgId)) as unknown as WorkspaceGuidanceOrgStub;
}

/** The composer's `/` menu: the workspace's skills the agent can use, by name. */
export async function listWorkspaceSkillMenuItems(
  env: GuidanceEnv,
  orgId: string,
  workspaceId: string,
): Promise<WorkspaceSkillMenuItem[]> {
  const skills = await workspaceGuidanceStub(env, orgId).listWorkspaceSkills(workspaceId);
  return skills
    .filter((skill) => !skill.shadowed)
    .map((skill) => ({ name: skill.name, description: skill.description }));
}
