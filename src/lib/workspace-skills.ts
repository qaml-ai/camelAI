/**
 * Workspace instructions and workspace skills: the shared contract between
 * the settings UI, the composer's `/` menu, OrgDO storage
 * (workers/main/src/identity/org/workspace-guidance.ts) and the agent run
 * path. Limits are enforced on the server; the UI uses the same rules for
 * instant feedback.
 */
import { SUPPORTED_SLASH_COMMANDS } from './slash-commands';

/**
 * Always in the system prompt of every run in the workspace: keep it short.
 * With the catalog of 50 skills it still fits the prompt budget
 * (workers/main/src/agent-runtime/workspace-guidance-prompt.ts), so only a
 * self-host deployment with a large prompt pack ever sees it trimmed.
 */
export const WORKSPACE_INSTRUCTIONS_MAX_CHARS = 8_000;
export const WORKSPACE_SKILL_NAME_MAX_CHARS = 40;
/** Goes into the system prompt's skill catalog, so it is capped tightly. */
export const WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS = 200;
/** Read on demand with read_skill, never put in the prompt up front. */
export const WORKSPACE_SKILL_BODY_MAX_CHARS = 30_000;
export const WORKSPACE_SKILLS_MAX_COUNT = 50;

/** Lowercase letters, digits and single inner hyphens: `weekly-report`. */
export const WORKSPACE_SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Names a workspace skill may never take: the composer's built-in commands. */
export const RESERVED_COMMAND_SKILL_NAMES: readonly string[] = SUPPORTED_SLASH_COMMANDS.map((command) => command.slice(1));

export interface WorkspaceInstructions {
  /** Empty when the workspace has none. */
  content: string;
  updatedBy: string | null;
  updatedAt: number | null;
}

export interface WorkspaceSkillSummary {
  id: string;
  name: string;
  description: string;
  createdBy: string;
  createdAt: number;
  updatedBy: string;
  updatedAt: number;
  /**
   * A bundled or deployment skill took this name after the workspace skill
   * was saved: the built-in one wins, and the agent never sees this one until
   * it is renamed.
   */
  shadowed: boolean;
}

export interface WorkspaceSkill extends WorkspaceSkillSummary {
  body: string;
}

export interface WorkspaceSkillInput {
  name: string;
  description: string;
  body: string;
}

/** What the composer's `/` menu needs: no bodies. Shadowed skills are left out. */
export interface WorkspaceSkillMenuItem {
  name: string;
  description: string;
}

export type WorkspaceSkillField = 'name' | 'description' | 'body';
export type WorkspaceSkillFieldErrors = Partial<Record<WorkspaceSkillField, string>>;

export type WorkspaceGuidanceFailure =
  | { ok: false; code: 'invalid'; message: string; fieldErrors?: WorkspaceSkillFieldErrors }
  | { ok: false; code: 'forbidden' | 'conflict' | 'not_found' | 'limit_reached' | 'workspace_not_found' | 'workspace_changed'; message: string };

export type WorkspaceGuidanceResult<T> = { ok: true; value: T } | WorkspaceGuidanceFailure;

/** User-facing copy, shared by the server (authoritative) and the UI (instant feedback). */
export const WORKSPACE_GUIDANCE_MESSAGES = {
  forbidden: "Only admins can change this workspace's instructions and skills.",
  nameRequired: 'Enter a name.',
  namePattern: 'Use lowercase letters, numbers and dashes, like weekly-report.',
  nameTooLong: `Keep the name to ${WORKSPACE_SKILL_NAME_MAX_CHARS} characters or fewer.`,
  nameBuiltIn: (name: string) => `The name ${name} is reserved by camelAI. Choose another name.`,
  nameCommand: (name: string) => `/${name} is a chat command. Choose another name.`,
  nameTaken: (name: string) => `This workspace already has a skill called ${name}.`,
  descriptionRequired: 'Add a one-line description so camelAI knows when to use this skill.',
  descriptionTooLong: `Keep the description to ${WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS} characters or fewer.`,
  bodyRequired: 'Write the steps camelAI should follow.',
  bodyTooLong: (length: number) =>
    `${(length - WORKSPACE_SKILL_BODY_MAX_CHARS).toLocaleString('en-US')} characters over the limit. Shorten the steps.`,
  instructionsTooLong: (length: number) =>
    `${(length - WORKSPACE_INSTRUCTIONS_MAX_CHARS).toLocaleString('en-US')} characters over the limit. Shorten them, or move longer procedures into a skill.`,
  limitReached: `A workspace can have up to ${WORKSPACE_SKILLS_MAX_COUNT} skills. Delete one to add another.`,
  skillConflict: 'Someone else changed this skill while you were editing. Reload to see their version.',
  instructionsConflict: 'Someone else changed the instructions while you were editing. Reload to see the latest version.',
  skillNotFound: 'This skill was deleted.',
  workspaceNotFound: 'This workspace no longer exists.',
  workspaceChanged: 'You switched workspaces in another tab, so this page is out of date. Reload it before saving.',
} as const;

/** Line endings normalized, surrounding whitespace trimmed. */
export function normalizeWorkspaceMarkdown(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').trim();
}

/** One line: every run of whitespace (newlines included) becomes one space. */
export function normalizeWorkspaceSkillDescription(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/** What the name field turns typing into: lowercase, spaces and underscores as hyphens. */
export function toWorkspaceSkillNameInput(raw: string): string {
  return raw.toLowerCase().replace(/[\s_]+/g, '-');
}

export function normalizeWorkspaceSkillInput(raw: {
  name?: unknown;
  description?: unknown;
  body?: unknown;
}): WorkspaceSkillInput {
  return {
    name: typeof raw.name === 'string' ? raw.name.trim() : '',
    description: typeof raw.description === 'string' ? normalizeWorkspaceSkillDescription(raw.description) : '',
    body: typeof raw.body === 'string' ? normalizeWorkspaceMarkdown(raw.body) : '',
  };
}

/** The name's shape only; collisions with built-in skills and other workspace skills are checked by the server. */
export function workspaceSkillNameError(name: string): string | null {
  if (!name) return WORKSPACE_GUIDANCE_MESSAGES.nameRequired;
  if (name.length > WORKSPACE_SKILL_NAME_MAX_CHARS) return WORKSPACE_GUIDANCE_MESSAGES.nameTooLong;
  if (!WORKSPACE_SKILL_NAME_PATTERN.test(name)) return WORKSPACE_GUIDANCE_MESSAGES.namePattern;
  if (RESERVED_COMMAND_SKILL_NAMES.includes(name)) return WORKSPACE_GUIDANCE_MESSAGES.nameCommand(name);
  return null;
}

/** Field errors for an already-normalized input (normalizeWorkspaceSkillInput); empty when valid. */
export function validateWorkspaceSkillInput(input: WorkspaceSkillInput): WorkspaceSkillFieldErrors {
  const errors: WorkspaceSkillFieldErrors = {};
  const nameError = workspaceSkillNameError(input.name);
  if (nameError) errors.name = nameError;
  if (!input.description) errors.description = WORKSPACE_GUIDANCE_MESSAGES.descriptionRequired;
  else if (input.description.length > WORKSPACE_SKILL_DESCRIPTION_MAX_CHARS) errors.description = WORKSPACE_GUIDANCE_MESSAGES.descriptionTooLong;
  if (!input.body) errors.body = WORKSPACE_GUIDANCE_MESSAGES.bodyRequired;
  else if (input.body.length > WORKSPACE_SKILL_BODY_MAX_CHARS) errors.body = WORKSPACE_GUIDANCE_MESSAGES.bodyTooLong(input.body.length);
  return errors;
}

export function workspaceInstructionsError(content: string): string | null {
  return content.length > WORKSPACE_INSTRUCTIONS_MAX_CHARS
    ? WORKSPACE_GUIDANCE_MESSAGES.instructionsTooLong(content.length)
    : null;
}

export function shouldShowWorkspaceGuidanceCounter(length: number, limit: number): boolean {
  return length >= 0.8 * limit;
}

/**
 * A message that invokes a workspace skill starts with `/<name>`, then
 * whitespace or nothing. Only the shape is checked here: the caller decides
 * whether `name` is a skill of the thread's workspace.
 */
export function parseSkillInvocation(text: string): { name: string; rest: string } | null {
  const match = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/.exec(text.trimStart());
  if (!match) return null;
  const name = match[1]!;
  if (name.length > WORKSPACE_SKILL_NAME_MAX_CHARS) return null;
  return { name, rest: text.trimStart().slice(match[0].length).trim() };
}
