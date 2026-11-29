/** Signed operator-only inspection/resolution. The signature binds every decision field. */
export const LEGACY_CONFLICT_PATH = '/__chiridion_migrate/resolve-conflict';

export interface LegacyConflictRequest {
  dispatchScriptName: string;
  className: string;
  /** Optional: resolve the legacy WfP hex from the name when omitted. */
  hexId?: string;
  name: string;
  apply: boolean;
  expectedRevision?: string;
  winner?: string;
}

export function parseLegacyConflictRequest(value: unknown): LegacyConflictRequest {
  if (!value || typeof value !== 'object') throw new Error('Expected a conflict request');
  const body = value as Record<string, unknown>;
  for (const field of ['dispatchScriptName', 'className', 'name']) {
    if (typeof body[field] !== 'string' || !(body[field] as string).length) {
      throw new Error(`Missing conflict field: ${field}`);
    }
  }
  if (body.hexId !== undefined && (typeof body.hexId !== 'string' || !/^[0-9a-f]{64}$/i.test(body.hexId))) {
    throw new Error('hexId must be a WfP hex id when supplied');
  }
  if (body.apply !== undefined && typeof body.apply !== 'boolean') throw new Error('apply must be boolean');
  if (body.expectedRevision !== undefined && typeof body.expectedRevision !== 'string') throw new Error('expectedRevision must be a string');
  if (body.winner !== undefined && (typeof body.winner !== 'string' || !body.winner)) throw new Error('winner must be a nonempty identity');
  if (body.apply === true && !body.expectedRevision) throw new Error('Apply requires expectedRevision from a fresh inspection');
  if (body.apply !== true && body.winner !== undefined) throw new Error('winner requires apply');
  return {
    dispatchScriptName: body.dispatchScriptName as string,
    className: body.className as string,
    ...(body.hexId ? { hexId: (body.hexId as string).toLowerCase() } : {}),
    name: body.name as string,
    apply: body.apply === true,
    ...(body.expectedRevision ? { expectedRevision: body.expectedRevision as string } : {}),
    ...(body.winner ? { winner: body.winner as string } : {}),
  };
}

export function legacyConflictSigningScope(body: LegacyConflictRequest): string {
  return 'legacy-conflict:' + JSON.stringify([
    body.dispatchScriptName, body.className, body.hexId ?? null, body.name,
    body.apply, body.expectedRevision ?? null, body.winner ?? null,
  ]);
}
