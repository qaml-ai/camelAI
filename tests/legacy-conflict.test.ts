import { describe, expect, it } from 'vitest';
import { selectLegacyConflictOwner, type LegacyConflictCandidate } from '../workers/dispatcher/src/dynamic/legacy-conflict';

const hex = 'a'.repeat(64);
const bare = 'legacy-name';
const named = 'name:legacy-name';
const migrated = (objectId: string, extra: Partial<LegacyConflictCandidate> = {}): LegacyConflictCandidate => ({
  objectId, migrationStatus: 'migrated', ...extra,
});

describe('metadata-only legacy conflict election', () => {
  it('prefers actual served traffic over a completed background import', () => {
    expect(selectLegacyConflictOwner({
      currentOwnerId: hex,
      candidates: [migrated(hex), migrated(bare, { tenantServed: true })],
    })).toMatchObject({ winnerId: bare, retainedIds: [hex], reason: 'tenant_served', requiresReview: true });
  });

  it('keeps a served hex over a named copy that only finished importing', () => {
    expect(selectLegacyConflictOwner({
      currentOwnerId: hex,
      candidates: [migrated(hex, { tenantServed: true }), migrated(bare)],
    })).toMatchObject({ winnerId: hex, retainedIds: [bare], reason: 'tenant_served' });
  });

  it('prefers proven writes over traffic that only read', () => {
    expect(selectLegacyConflictOwner({
      currentOwnerId: hex,
      candidates: [migrated(hex, { tenantServed: true, lastTenantServedAt: 500 }), migrated(bare, { quotaRowsWritten: 1 })],
    })).toMatchObject({ winnerId: bare, reason: 'tenant_writes' });
  });

  it('selects the newest exact observed write when all writers have timestamps', () => {
    expect(selectLegacyConflictOwner({
      currentOwnerId: hex,
      candidates: [migrated(hex, { lastTenantWriteAt: 100 }), migrated(bare, { lastTenantWriteAt: 200 })],
    })).toMatchObject({ winnerId: bare, reason: 'latest_observed_write' });
  });

  it('does not call a read-only quota flush the latest write', () => {
    expect(selectLegacyConflictOwner({
      currentOwnerId: bare,
      candidates: [migrated(hex, { quotaRowsWritten: 1, quotaLastUpdatedAt: 900 }), migrated(bare, { quotaRowsWritten: 2, quotaLastUpdatedAt: 100 })],
    })).toMatchObject({
      winnerId: bare, reason: 'current_owner_tie',
      uncertainty: expect.arrayContaining(['historical_write_order_unknown', 'quota_timestamp_is_activity_only']),
    });
  });

  it('preserves the current writer when another writer lacks historical timestamps', () => {
    expect(selectLegacyConflictOwner({
      currentOwnerId: bare,
      candidates: [migrated(hex, { lastTenantWriteAt: 200 }), migrated(bare, { quotaRowsWritten: 1 })],
    })).toMatchObject({ winnerId: bare, reason: 'current_owner_tie', uncertainty: ['historical_write_order_unknown'] });
  });

  it('uses latest observed service for read-only copies with complete timestamps', () => {
    expect(selectLegacyConflictOwner({
      currentOwnerId: hex,
      candidates: [migrated(hex, { lastTenantServedAt: 100 }), migrated(bare, { lastTenantServedAt: 200 })],
    })).toMatchObject({ winnerId: bare, reason: 'latest_observed_service' });
  });

  it('retains all other physical facets and is independent of candidate order', () => {
    const candidates = [migrated(hex), migrated(named, { tenantServed: true }), migrated(bare, { quotaRowsWritten: 2 })];
    const input = { currentOwnerId: hex, candidates };
    const forward = selectLegacyConflictOwner(input);
    expect(forward).toEqual(selectLegacyConflictOwner({ ...input, candidates: [...candidates].reverse() }));
    expect(forward).toMatchObject({ winnerId: bare, retainedIds: [hex, named], requiresReview: true });
  });

  it('allows an explicit operator choice without deleting the other copies', () => {
    expect(selectLegacyConflictOwner({
      currentOwnerId: hex,
      candidates: [migrated(hex, { lastTenantWriteAt: 200 }), migrated(bare, { lastTenantWriteAt: 100 })],
      requestedOwnerId: bare,
    })).toMatchObject({ winnerId: bare, retainedIds: [hex], reason: 'operator_selected', explicitOverride: true });
  });

  it('does not mutate candidate metadata', () => {
    const candidates = [Object.freeze(migrated(hex)), Object.freeze(migrated(bare))];
    const before = structuredClone(candidates);
    selectLegacyConflictOwner({ currentOwnerId: hex, candidates });
    expect(candidates).toEqual(before);
  });

  it('rejects missing or ambiguous physical identities and invalid operator choices', () => {
    expect(() => selectLegacyConflictOwner({ currentOwnerId: hex, candidates: [] })).toThrow('candidate metadata');
    expect(() => selectLegacyConflictOwner({ currentOwnerId: hex, candidates: [migrated(bare)] })).toThrow('Current conflict owner');
    expect(() => selectLegacyConflictOwner({ currentOwnerId: hex, candidates: [migrated(hex), migrated(hex)] })).toThrow('distinct physical identities');
    expect(() => selectLegacyConflictOwner({ currentOwnerId: hex, candidates: [migrated(hex)], requestedOwnerId: bare })).toThrow('not a candidate');
  });
});
