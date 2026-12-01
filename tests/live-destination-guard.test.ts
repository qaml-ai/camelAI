import { describe, expect, it } from 'vitest';
import { assertLiveDestinationAvailable, type LiveDestinationEvidence } from '../workers/dispatcher/src/dynamic/live-destination-guard';

const identity = {
  supervisorKey: 'synthetic--org:Store:name:global',
  dispatchScriptName: 'synthetic--org',
  className: 'Store',
  objectId: 'name:global',
  bundleR2Key: 'dynamic-bundles/synthetic--org/generation.json',
};
const generation = 'migration-one';
const fresh = (): LiveDestinationEvidence => ({ migrationId: generation, expectedIdentity: { ...identity } });
const resume = (): LiveDestinationEvidence => ({
  ...fresh(),
  storedIdentity: { ...identity },
  authority: {
    dispatchScriptName: identity.dispatchScriptName,
    bundle_r2_key: identity.bundleR2Key,
    runtime_mode: 'wfp',
    live_migration: { migrationId: generation, className: identity.className, objectId: identity.objectId, state: 'tracking' },
  },
});

describe('live destination admission', () => {
  it('admits a pristine destination without writing or manufacturing an identity', () => {
    const evidence = fresh();
    const before = structuredClone(evidence);
    expect(assertLiveDestinationAvailable(evidence)).toBe('fresh');
    expect(evidence).toEqual(before);
  });

  it.each(['native', 'migrated', 'empty', 'in_progress'])('refuses legacy %s state even when the app was rolled back to WfP', status => {
    expect(() => assertLiveDestinationAvailable({ ...fresh(), legacyMigration: { status } })).toThrow('legacy migration state exists');
  });

  it.each(['legacyCheckpoint', 'tenantActivity', 'quota', 'legacyRoute'] as const)('refuses existing %s evidence', key => {
    expect(() => assertLiveDestinationAvailable({ ...fresh(), [key]: {} })).toThrow('not fresh');
  });

  it('refuses tenant admission even with no surviving migration marker', () => {
    expect(() => assertLiveDestinationAvailable({ ...fresh(), tenantServed: true })).toThrow('tenant work was admitted');
  });

  it('does not accept matching live ownership as permission to erase legacy writes', () => {
    expect(() => assertLiveDestinationAvailable({ ...resume(), legacyMigration: { status: 'migrated' } })).toThrow('legacy migration state exists');
    expect(() => assertLiveDestinationAvailable({ ...resume(), tenantServed: true })).toThrow('tenant work was admitted');
  });

  it('refuses a previously initialized destination without matching durable ownership', () => {
    expect(() => assertLiveDestinationAvailable({ ...fresh(), storedIdentity: { ...identity } })).toThrow('no durable live ownership');
  });

  it('permits retry after the claim committed but its response or checkpoint was lost', () => {
    expect(assertLiveDestinationAvailable(resume())).toBe('resume');
  });

  it('permits the same generation after a crash mid-copy', () => {
    expect(assertLiveDestinationAvailable({ ...resume(), liveIdentity: { migrationId: generation }, liveCheckpoint: { migrationId: generation, phase: 'copying' } })).toBe('resume');
  });

  it('permits retry after lease expiry only with matching local live state', () => {
    const evidence = resume();
    evidence.authority!.live_migration!.state = 'aborted';
    expect(() => assertLiveDestinationAvailable(evidence)).toThrow('no resumable local state');
    evidence.liveIdentity = { migrationId: generation };
    expect(assertLiveDestinationAvailable(evidence)).toBe('resume');
  });

  it.each(['supervisorKey', 'dispatchScriptName', 'className', 'objectId', 'bundleR2Key'] as const)('rejects a different stored %s before starting a copy', key => {
    const evidence = resume();
    evidence.storedIdentity = { ...identity, [key]: 'different' };
    expect(() => assertLiveDestinationAvailable(evidence)).toThrow('stored identity differs');
  });

  it.each(['tracking', 'prepared'])('permits the exact generation in authoritative %s state', state => {
    const evidence = resume();
    evidence.authority!.live_migration!.state = state;
    expect(assertLiveDestinationAvailable(evidence)).toBe('resume');
  });

  it.each(['committed', 'unknown'])('refuses authoritative %s state as copy permission', state => {
    const evidence = resume();
    evidence.authority!.live_migration!.state = state;
    expect(() => assertLiveDestinationAvailable(evidence)).toThrow('terminal or malformed');
  });

  it.each(['dispatchScriptName', 'bundle_r2_key', 'runtime_mode'] as const)('rejects mismatched authoritative %s', key => {
    const evidence = resume();
    evidence.authority![key] = 'different';
    expect(() => assertLiveDestinationAvailable(evidence)).toThrow('durable live ownership differs');
  });

  it.each(['migrationId', 'className', 'objectId'] as const)('rejects mismatched authoritative %s', key => {
    const evidence = resume();
    evidence.authority!.live_migration![key] = 'different';
    expect(() => assertLiveDestinationAvailable(evidence)).toThrow('durable live ownership differs');
  });

  it.each(['liveIdentity', 'liveCheckpoint'] as const)('rejects %s from a different generation', key => {
    expect(() => assertLiveDestinationAvailable({ ...resume(), [key]: { migrationId: 'other-generation', phase: 'copying' } })).toThrow(`another live ${key === 'liveIdentity' ? 'identity' : 'checkpoint'} exists`);
  });

  it('rejects malformed authority records rather than treating them as empty', () => {
    expect(() => assertLiveDestinationAvailable({ ...fresh(), authority: {} })).toThrow('durable live ownership differs');
    const evidence = resume();
    delete evidence.authority!.live_migration;
    expect(() => assertLiveDestinationAvailable(evidence)).toThrow('durable live ownership differs');
  });

  it('accepts authority records scoped by their R2 key without an optional app field', () => {
    const evidence = resume();
    delete evidence.authority!.dispatchScriptName;
    expect(assertLiveDestinationAvailable(evidence)).toBe('resume');
  });

  it.each(['failed', 'aborted', 'committed', 'unknown'])('does not recopy a %s checkpoint', phase => {
    expect(() => assertLiveDestinationAvailable({ ...resume(), liveCheckpoint: { migrationId: generation, phase } })).toThrow('terminal or malformed');
  });
});
