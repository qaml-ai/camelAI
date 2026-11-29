/** Signed operator-only inspection/resolution. The signature binds every decision field. */
export const LEGACY_CONFLICT_PATH = '/__chiridion_migrate/resolve-conflict';

export interface LegacyConflictRequest {
  dispatchScriptName: string;
  className: string;
  hexId: string;
  name: string;
  apply: boolean;
  expectedRevision?: string;
  winner?: string;
}

export function parseLegacyConflictRequest(value: unknown): LegacyConflictRequest {
  if (!value || typeof value !== 'object') throw new Error('Expected a conflict request');
  const body = value as Record<string, unknown>;
  for (const field of ['dispatchScriptName', 'className', 'hexId', 'name']) {
    if (typeof body[field] !== 'string' || !(body[field] as string).length) {
      throw new Error(`Missing conflict field: ${field}`);
    }
  }
  if (!/^[0-9a-f]{64}$/i.test(body.hexId as string)) throw new Error('hexId must be a WfP hex id');
  if (body.apply !== undefined && typeof body.apply !== 'boolean') throw new Error('apply must be boolean');
  if (body.expectedRevision !== undefined && typeof body.expectedRevision !== 'string') throw new Error('expectedRevision must be a string');
  if (body.winner !== undefined && (typeof body.winner !== 'string' || !body.winner)) throw new Error('winner must be a nonempty identity');
  if (body.apply === true && !body.expectedRevision) throw new Error('Apply requires expectedRevision from a fresh inspection');
  if (body.apply !== true && body.winner !== undefined) throw new Error('winner requires apply');
  return {
    dispatchScriptName: body.dispatchScriptName as string,
    className: body.className as string,
    hexId: (body.hexId as string).toLowerCase(),
    name: body.name as string,
    apply: body.apply === true,
    ...(body.expectedRevision ? { expectedRevision: body.expectedRevision as string } : {}),
    ...(body.winner ? { winner: body.winner as string } : {}),
  };
}

export function legacyConflictSigningScope(body: LegacyConflictRequest): string {
  return 'legacy-conflict:' + JSON.stringify([
    body.dispatchScriptName, body.className, body.hexId, body.name,
    body.apply, body.expectedRevision ?? null, body.winner ?? null,
  ]);
}
