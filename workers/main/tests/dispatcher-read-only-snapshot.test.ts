import { describe, expect, it, vi } from 'vitest';
import { TenantObjectSupervisorDO } from '../../dispatcher/src/dynamic/supervisor-do';

const expected = { dispatchScriptName: 'accounts-by-state--gmie6a', className: 'AccountsCache', objectId: 'name:global', sourceHexId: 'b'.repeat(64) };
const identity = { ...expected, supervisorKey: `${expected.dispatchScriptName}:${expected.className}:${expected.objectId}` };
const snapshot = { version: 1, scope: 'declared-sql-columns', tables: [], excludes: ['durable-object-kv', 'alarms', 'hidden-rowids'] };

function setup({ cold = false, missing = false, wrongHex = false, checkpoint = false, oldWrapper = false } = {}) {
  const data = new Map<string, unknown>([
    ['__chiridion_meta:identity', identity],
    ['__chiridion_meta:migration', { status: 'migrated', legacyHexId: wrongHex ? 'c'.repeat(64) : expected.sourceHexId }],
  ]);
  if (missing) data.delete('__chiridion_meta:identity');
  if (checkpoint) data.set('__chiridion_migration_checkpoint', { phase: 'copy' });
  const writes = vi.fn(() => { throw new Error('Unexpected durable write'); });
  const constructor = vi.fn();
  const getFacet = vi.fn((_name, factory) => {
    if (cold) { factory(); constructor(); }
    return oldWrapper ? {} : { __chiridionReadOnlySnapshot: vi.fn(async () => snapshot) };
  });
  const supervisor = Object.create(TenantObjectSupervisorDO.prototype, {
    ctx: { value: { storage: { kv: { get: (key: string) => data.get(key), put: writes, delete: writes }, put: writes, setAlarm: writes }, facets: { get: getFacet, abort: writes, delete: writes } } },
    env: { value: {} },
  }) as TenantObjectSupervisorDO;
  return { supervisor, writes, constructor, getFacet };
}

describe('warm-only read-only destination observation', () => {
  it.each([false, true])('preserves source identity when activating a committed copy (recovery=%s)', async (recovering) => {
    const data = new Map<string, unknown>([
      ['__chiridion_live_activation', { alarmMs: null, legacyHexId: expected.sourceHexId }],
    ]);
    if (!recovering) data.set('__chiridion_meta:migration', { status: 'migrated', legacyHexId: expected.sourceHexId, migratedAt: 'original-time' });
    const supervisor = Object.create(TenantObjectSupervisorDO.prototype, {
      ctx: { value: {
        blockConcurrencyWhile: (run: () => Promise<void>) => run(),
        storage: {
          kv: { get: (key: string) => data.get(key), delete: (key: string) => data.delete(key) },
          put: async (key: string, value: unknown) => { data.set(key, value); },
          deleteAlarm: async () => {},
        },
      } },
    }) as TenantObjectSupervisorDO & { activateLiveObject(): Promise<void> };
    await (supervisor as unknown as { activateLiveObject(): Promise<void> }).activateLiveObject();
    expect(data.get('__chiridion_meta:migration')).toMatchObject({ status: 'migrated', legacyHexId: expected.sourceHexId });
    expect(data.has('__chiridion_live_activation')).toBe(false);
  });
  it('observes existing terminal data without writes, aborts, imports, or customer constructor', async () => {
    const fixture = setup();
    expect(await fixture.supervisor.getReadOnlySqlSnapshot(expected)).toMatchObject({ snapshot, sourceHexId: expected.sourceHexId });
    expect(fixture.getFacet).toHaveBeenCalledOnce();
    expect(fixture.writes).not.toHaveBeenCalled();
    expect(fixture.constructor).not.toHaveBeenCalled();
  });
  it('refuses cold facets before startup and does not manufacture a destination', async () => {
    const fixture = setup({ cold: true });
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow('READ_ONLY_DESTINATION_NOT_RUNNING');
    expect(fixture.constructor).not.toHaveBeenCalled();
    expect(fixture.writes).not.toHaveBeenCalled();
  });
  it.each([{ missing: true }, { wrongHex: true }, { checkpoint: true }])('refuses incomplete or mismatched durable identity before facet lookup %j', async (options) => {
    const fixture = setup(options);
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow('READ_ONLY_DESTINATION_NOT_VERIFIABLE');
    expect(fixture.getFacet).not.toHaveBeenCalled();
    expect(fixture.writes).not.toHaveBeenCalled();
  });
  it('refuses an older warm wrapper without aborting or reinitializing it', async () => {
    const fixture = setup({ oldWrapper: true });
    await expect(fixture.supervisor.getReadOnlySqlSnapshot(expected)).rejects.toThrow();
    expect(fixture.writes).not.toHaveBeenCalled();
  });
});
