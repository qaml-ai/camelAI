import {
  normalizeWorkspaceMarkdown,
  normalizeWorkspaceSkillInput,
  validateWorkspaceSkillInput,
  workspaceInstructionsError,
  WORKSPACE_GUIDANCE_MESSAGES as messages,
  WORKSPACE_SKILLS_MAX_COUNT,
  type WorkspaceGuidanceFailure,
  type WorkspaceGuidanceResult,
  type WorkspaceInstructions,
  type WorkspaceSkill,
  type WorkspaceSkillInput,
  type WorkspaceSkillMenuItem,
  type WorkspaceSkillSummary,
} from "../../../../../src/lib/workspace-skills";

type Context = {
  sql: SqlStorage;
  isActiveOrg(): boolean;
  log(action: string, actorId: string, targetId: string, details: Record<string, unknown>): void;
  reservedSkillNames: ReadonlySet<string>;
};

const missingWorkspace = { ok: false, code: "workspace_not_found", message: messages.workspaceNotFound } as const;
const forbidden = { ok: false, code: "forbidden", message: messages.forbidden } as const;
const missingSkill = { ok: false, code: "not_found", message: messages.skillNotFound } as const;
const emptyInstructions: WorkspaceInstructions = { content: "", updatedBy: null, updatedAt: null };
const summaryColumns = `id, name, description, created_by AS createdBy, created_at AS createdAt,
  updated_by AS updatedBy, updated_at AS updatedAt`;

function workspaceExists({ sql }: Context, workspaceId: string): boolean {
  return sql.exec("SELECT 1 FROM workspaces WHERE id = ? AND archived = 0", workspaceId).toArray().length > 0;
}

// The caller migrates legacy workspace memberships before entering the write transaction.
export function canManageWorkspaceGuidance(ctx: Context, userId: string, workspaceId: string): boolean {
  return ctx.isActiveOrg() && ctx.sql.exec(
    `SELECT 1 FROM workspaces w
     JOIN members m ON m.user_id = ?
     LEFT JOIN workspace_memberships a ON a.workspace_id = w.id AND a.user_id = m.user_id
     WHERE w.id = ? AND w.archived = 0 AND m.role IN ('owner', 'admin')
       AND COALESCE(a.access_level, m.workspace_access_default, 'full') = 'full'`,
    userId, workspaceId,
  ).toArray().length > 0;
}

function writeDenied(ctx: Context, actorId: string, workspaceId: string) {
  if (!workspaceExists(ctx, workspaceId)) return missingWorkspace;
  return canManageWorkspaceGuidance(ctx, actorId, workspaceId) ? null : forbidden;
}

function bumpRevision(ctx: Context, workspaceId: string): void {
  ctx.sql.exec("UPDATE workspaces SET guidance_revision = guidance_revision + 1 WHERE id = ?", workspaceId);
}

function readInstructions({ sql }: Context, workspaceId: string): WorkspaceInstructions {
  return sql.exec<{ content: string; updatedBy: string; updatedAt: number }>(
    "SELECT content, updated_by AS updatedBy, updated_at AS updatedAt FROM workspace_instructions WHERE workspace_id = ?",
    workspaceId,
  ).toArray()[0] ?? emptyInstructions;
}

export function getWorkspaceInstructions(ctx: Context, workspaceId: string): WorkspaceInstructions {
  return workspaceExists(ctx, workspaceId) ? readInstructions(ctx, workspaceId) : emptyInstructions;
}

export function setWorkspaceInstructions(
  ctx: Context, workspaceId: string, raw: string, actorId: string, expectedUpdatedAt: number | null,
): WorkspaceGuidanceResult<WorkspaceInstructions> {
  const denied = writeDenied(ctx, actorId, workspaceId);
  if (denied) return denied;
  const content = normalizeWorkspaceMarkdown(raw);
  const message = workspaceInstructionsError(content);
  if (message) return { ok: false, code: "invalid", message };
  const previous = readInstructions(ctx, workspaceId);
  if (previous.updatedAt !== expectedUpdatedAt) return { ok: false, code: "conflict", message: messages.instructionsConflict };

  let value = emptyInstructions;
  if (content) {
    const updatedAt = Math.max(Date.now(), (previous.updatedAt ?? 0) + 1);
    ctx.sql.exec(
      `INSERT INTO workspace_instructions (workspace_id, content, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET content = excluded.content, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      workspaceId, content, actorId, updatedAt,
    );
    value = { content, updatedBy: actorId, updatedAt };
  } else {
    ctx.sql.exec("DELETE FROM workspace_instructions WHERE workspace_id = ?", workspaceId);
  }
  if (content !== previous.content) bumpRevision(ctx, workspaceId);
  ctx.log("workspace_instructions_updated", actorId, workspaceId, { length: content.length });
  return { ok: true, value };
}

export function listWorkspaceSkills(ctx: Context, workspaceId: string): WorkspaceSkillSummary[] {
  if (!workspaceExists(ctx, workspaceId)) return [];
  return ctx.sql.exec<Omit<WorkspaceSkillSummary, "shadowed">>(
    `SELECT ${summaryColumns} FROM workspace_skills WHERE workspace_id = ? ORDER BY name`, workspaceId,
  ).toArray().map(row => ({ ...row, shadowed: ctx.reservedSkillNames.has(row.name) }));
}

function readSkill(ctx: Context, workspaceId: string, column: "id" | "name", value: string): WorkspaceSkill | null {
  const row = ctx.sql.exec<Omit<WorkspaceSkill, "shadowed">>(
    `SELECT ${summaryColumns}, body FROM workspace_skills WHERE workspace_id = ? AND ${column} = ?`,
    workspaceId, value,
  ).toArray()[0];
  return row ? { ...row, shadowed: ctx.reservedSkillNames.has(row.name) } : null;
}

export function getWorkspaceSkill(ctx: Context, workspaceId: string, skillId: string): WorkspaceSkill | null {
  return workspaceExists(ctx, workspaceId) ? readSkill(ctx, workspaceId, "id", skillId) : null;
}

export function getWorkspaceSkillByName(ctx: Context, workspaceId: string, name: string): WorkspaceSkill | null {
  if (!workspaceExists(ctx, workspaceId) || ctx.reservedSkillNames.has(name)) return null;
  return readSkill(ctx, workspaceId, "name", name);
}

function skillInputError(
  ctx: Context, workspaceId: string, input: WorkspaceSkillInput, ownId?: string,
): WorkspaceGuidanceFailure | null {
  const fieldErrors = validateWorkspaceSkillInput(input);
  if (!fieldErrors.name) {
    if (ctx.reservedSkillNames.has(input.name)) {
      fieldErrors.name = messages.nameBuiltIn(input.name);
    } else {
      const row = ctx.sql.exec<{ id: string }>(
        "SELECT id FROM workspace_skills WHERE workspace_id = ? AND name = ?", workspaceId, input.name,
      ).toArray()[0];
      if (row && row.id !== ownId) fieldErrors.name = messages.nameTaken(input.name);
    }
  }
  const message = fieldErrors.name ?? fieldErrors.description ?? fieldErrors.body;
  return message ? { ok: false, code: "invalid", message, fieldErrors } : null;
}

export function createWorkspaceSkill(
  ctx: Context, workspaceId: string, raw: WorkspaceSkillInput, actorId: string,
): WorkspaceGuidanceResult<WorkspaceSkill> {
  const denied = writeDenied(ctx, actorId, workspaceId);
  if (denied) return denied;
  const input = normalizeWorkspaceSkillInput(raw);
  const error = skillInputError(ctx, workspaceId, input);
  if (error) return error;
  const { count } = ctx.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM workspace_skills WHERE workspace_id = ?", workspaceId).one();
  if (count >= WORKSPACE_SKILLS_MAX_COUNT) return { ok: false, code: "limit_reached", message: messages.limitReached };

  const id = crypto.randomUUID();
  const now = Date.now();
  ctx.sql.exec(
    `INSERT INTO workspace_skills (id, workspace_id, name, description, body, created_by, created_at, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, workspaceId, input.name, input.description, input.body, actorId, now, actorId, now,
  );
  bumpRevision(ctx, workspaceId);
  ctx.log("workspace_skill_created", actorId, id, { workspace_id: workspaceId, name: input.name });
  return { ok: true, value: { ...input, id, createdBy: actorId, createdAt: now, updatedBy: actorId, updatedAt: now, shadowed: false } };
}

export function updateWorkspaceSkill(
  ctx: Context, workspaceId: string, skillId: string, raw: WorkspaceSkillInput, actorId: string, expectedUpdatedAt: number,
): WorkspaceGuidanceResult<WorkspaceSkill> {
  const denied = writeDenied(ctx, actorId, workspaceId);
  if (denied) return denied;
  const previous = readSkill(ctx, workspaceId, "id", skillId);
  if (!previous) return missingSkill;
  if (previous.updatedAt !== expectedUpdatedAt) return { ok: false, code: "conflict", message: messages.skillConflict };
  const input = normalizeWorkspaceSkillInput(raw);
  const error = skillInputError(ctx, workspaceId, input, skillId);
  if (error) return error;
  const updatedAt = Math.max(Date.now(), previous.updatedAt + 1);
  ctx.sql.exec(
    `UPDATE workspace_skills SET name = ?, description = ?, body = ?, updated_by = ?, updated_at = ?
     WHERE workspace_id = ? AND id = ?`,
    input.name, input.description, input.body, actorId, updatedAt, workspaceId, skillId,
  );
  if (input.name !== previous.name || input.description !== previous.description) bumpRevision(ctx, workspaceId);
  ctx.log("workspace_skill_updated", actorId, skillId, { workspace_id: workspaceId, name: input.name });
  return { ok: true, value: { ...previous, ...input, updatedBy: actorId, updatedAt, shadowed: false } };
}

export function deleteWorkspaceSkill(
  ctx: Context, workspaceId: string, skillId: string, actorId: string,
): WorkspaceGuidanceResult<{ id: string }> {
  const denied = writeDenied(ctx, actorId, workspaceId);
  if (denied) return denied;
  const row = ctx.sql.exec<{ name: string }>(
    "DELETE FROM workspace_skills WHERE workspace_id = ? AND id = ? RETURNING name", workspaceId, skillId,
  ).toArray()[0];
  if (!row) return missingSkill;
  if (!ctx.reservedSkillNames.has(row.name)) bumpRevision(ctx, workspaceId);
  ctx.log("workspace_skill_deleted", actorId, skillId, { workspace_id: workspaceId, name: row.name });
  return { ok: true, value: { id: skillId } };
}

export function getWorkspaceAgentGuidance(ctx: Context, workspaceId: string): {
  instructions: string; skills: WorkspaceSkillMenuItem[]; revision: number;
} {
  const row = ctx.sql.exec<{ revision: number }>(
    "SELECT guidance_revision AS revision FROM workspaces WHERE id = ? AND archived = 0", workspaceId,
  ).toArray()[0];
  if (!row) return { instructions: "", skills: [], revision: 0 };
  return {
    revision: row.revision,
    instructions: readInstructions(ctx, workspaceId).content,
    skills: ctx.sql.exec<{ name: string; description: string }>(
      "SELECT name, description FROM workspace_skills WHERE workspace_id = ? ORDER BY name", workspaceId,
    ).toArray().filter(skill => !ctx.reservedSkillNames.has(skill.name)),
  };
}

// null identifies the base prompt. Legacy tickets have no contentRevision.
type ApplyTicket = { contentRevision?: string | null; expires: number; contended: boolean };
type ApplyState = { highest: number; inFlight: Record<string, ApplyTicket> };

function readApplyState(kv: SyncKvStorage, key: string): ApplyState {
  // Older tickets stored just their expiry and shared one contention flag.
  const stored = kv.get<{ highest: number; inFlight: Record<string, ApplyTicket | number>; contended?: boolean }>(key);
  const inFlight: ApplyState["inFlight"] = {};
  const now = Date.now();
  for (const [id, value] of Object.entries(stored?.inFlight ?? {})) {
    const ticket = typeof value === "number" ? { expires: value, contended: !!stored?.contended } : value;
    if (ticket.expires > now) inFlight[id] = ticket;
  }
  return { highest: stored?.highest ?? 0, inFlight };
}

export function beginGuidanceApply(kv: SyncKvStorage, threadId: string, generation: number | null,
  contentRevision?: string | null): { proceed: false } | { proceed: true; ticket: string } {
  const key = "guidance-apply:" + threadId;
  const state = readApplyState(kv, key);
  if (generation !== null && state.highest > generation) return { proceed: false };
  const ticket = crypto.randomUUID();
  if (generation !== null) state.highest = generation;
  const writer: ApplyTicket = { contentRevision, expires: Date.now() + 2 * 60_000, contended: false };
  for (const other of Object.values(state.inFlight)) {
    if (contentRevision === undefined || other.contentRevision !== contentRevision) {
      other.contended = true;
      writer.contended = true;
    }
  }
  state.inFlight[ticket] = writer;
  kv.put(key, state);
  return { proceed: true, ticket };
}

export function endGuidanceApply(kv: SyncKvStorage, threadId: string, ticket: string): boolean {
  const key = "guidance-apply:" + threadId;
  const state = readApplyState(kv, key);
  const writer = state.inFlight[ticket];
  delete state.inFlight[ticket];
  // An expired writer returning during another apply also makes its order uncertain.
  if (!writer) {
    for (const other of Object.values(state.inFlight)) other.contended = true;
  }
  kv.put(key, state);
  return !!writer && !writer.contended;
}
