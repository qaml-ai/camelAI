import { describe, expect, it, vi } from 'vitest';
import DispatcherEntrypoint from '../../dispatcher/src/index';
import { LEGACY_CONFLICT_PATH, legacyConflictSigningScope, type LegacyConflictRequest } from '../../dispatcher/src/dynamic/legacy-conflict-protocol';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, signMigrationRequest } from '../../dispatcher/src/dynamic/migration-protocol';

const secret = 'synthetic-conflict-secret';
const identity = { dispatchScriptName: 'synthetic-app', className: 'Store', hexId: 'a'.repeat(64), name: 'legacy-room', apply: false } satisfies LegacyConflictRequest;

function fixture() {
  const inspect = vi.fn(async () => ({ revision: 'revision-1', candidates: [{ objectId: identity.hexId }] }));
  const resolve = vi.fn(async () => ({ revision: 'revision-2', resolved: true }));
  const dispose = vi.fn();
  const dispatcher = new DispatcherEntrypoint({ waitUntil: vi.fn() } as unknown as ExecutionContext, {
    MIGRATION_HMAC_SECRET: secret,
    TENANT_DO_SUPERVISOR: {
      idFromName: (name: string) => name,
      get: () => ({ inspectLegacyConflict: inspect, resolveLegacyConflict: resolve, [Symbol.dispose]: dispose }),
    },
  } as unknown as ConstructorParameters<typeof DispatcherEntrypoint>[1]);
  return { dispatcher, inspect, resolve, dispose };
}

async function request(body: LegacyConflictRequest, signedBody = body): Promise<Request> {
  const timestamp = Date.now();
  return new Request(`https://dispatcher.invalid${LEGACY_CONFLICT_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [MIGRATION_TS_HEADER]: String(timestamp),
      [MIGRATION_SIG_HEADER]: await signMigrationRequest(secret, legacyConflictSigningScope(signedBody), timestamp),
    },
    body: JSON.stringify(body),
  });
}

describe('signed legacy-conflict endpoint', () => {
  it('only inspects by default and releases the supervisor stub', async () => {
    const { dispatcher, inspect, resolve, dispose } = fixture();
    const response = await dispatcher.fetch(await request(identity));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, result: { revision: 'revision-1', candidates: [{ objectId: identity.hexId }] } });
    expect(inspect).toHaveBeenCalledWith({ dispatchScriptName: identity.dispatchScriptName, className: identity.className, objectId: identity.hexId,
      supervisorKey: `${identity.dispatchScriptName}:${identity.className}:${identity.hexId}` }, identity.name);
    expect(resolve).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('requires a fresh inspection revision and signed apply operation', async () => {
    const { dispatcher, inspect, resolve } = fixture();
    const malformed = { ...identity, apply: true };
    expect((await dispatcher.fetch(await request(malformed))).status).toBe(400);
    const apply = { ...identity, apply: true, expectedRevision: 'revision-1', winner: identity.hexId };
    expect((await dispatcher.fetch(await request(apply, identity))).status).toBe(403);
    expect(inspect).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    const response = await dispatcher.fetch(await request(apply));
    expect(response.status).toBe(200);
    expect(resolve).toHaveBeenCalledWith(expect.any(Object), identity.name, 'revision-1', identity.hexId);
  });

  it('does not replay failed resolution and reports changed metadata as conflict', async () => {
    const { dispatcher, resolve, dispose } = fixture();
    resolve.mockRejectedValueOnce(new Error('Conflict metadata changed; inspect again'));
    const response = await dispatcher.fetch(await request({ ...identity, apply: true, expectedRevision: 'stale' }));
    expect(response.status).toBe(409);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
