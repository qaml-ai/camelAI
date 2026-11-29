/** Metadata only: this policy never reads, copies, merges, or deletes tenant rows. */
export interface LegacyConflictCandidate {
  objectId: string;
  migrationStatus?: 'native' | 'in_progress' | 'migrated' | 'empty';
  hasCheckpoint?: boolean;
  tenantServed?: boolean;
  lastTenantServedAt?: number;
  lastTenantWriteAt?: number;
  quotaRowsWritten?: number;
  /** An activity/flush timestamp, not a historical last-write timestamp. */
  quotaLastUpdatedAt?: number;
}

export type LegacyConflictReason =
  | 'operator_selected'
  | 'latest_observed_write'
  | 'tenant_writes'
  | 'latest_observed_service'
  | 'tenant_served'
  | 'completed_state'
  | 'checkpoint'
  | 'current_owner_tie'
  | 'stable_identity_tie';

export interface LegacyConflictSelection {
  winnerId: string;
  /** Every other physical facet stays intact for operator review. */
  retainedIds: string[];
  reason: LegacyConflictReason;
  requiresReview: boolean;
  uncertainty: string[];
  explicitOverride: boolean;
}

function knownTime(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hasWrites(candidate: LegacyConflictCandidate): boolean {
  return knownTime(candidate.lastTenantWriteAt) ||
    (typeof candidate.quotaRowsWritten === 'number' && Number.isFinite(candidate.quotaRowsWritten) && candidate.quotaRowsWritten > 0);
}

function hasServed(candidate: LegacyConflictCandidate): boolean {
  return candidate.tenantServed === true || knownTime(candidate.lastTenantServedAt);
}

function evidenceRank(candidate: LegacyConflictCandidate): number {
  if (hasWrites(candidate)) return 4;
  if (hasServed(candidate)) return 3;
  if (candidate.migrationStatus === 'migrated' || candidate.migrationStatus === 'native') return 2;
  if (candidate.hasCheckpoint || candidate.migrationStatus === 'in_progress') return 1;
  return 0;
}

/**
 * Elect one physical owner while retaining every other copy. A migration receipt
 * or the legacy route's conservative `served` flag is not evidence of traffic.
 * Old quota timestamps include reads, so they never establish write ordering.
 * When historical ordering is unknown, preserve the current owner and flag the
 * uncertainty instead of pretending that one copy is newer.
 */
export function selectLegacyConflictOwner(input: {
  currentOwnerId: string;
  candidates: readonly LegacyConflictCandidate[];
  requestedOwnerId?: string;
}): LegacyConflictSelection {
  if (input.candidates.length === 0) throw new Error('Conflict resolution requires candidate metadata');
  const byId = new Map<string, LegacyConflictCandidate>();
  for (const candidate of input.candidates) {
    if (!candidate.objectId || byId.has(candidate.objectId)) throw new Error('Conflict candidates must have distinct physical identities');
    byId.set(candidate.objectId, candidate);
  }
  if (!byId.has(input.currentOwnerId)) throw new Error('Current conflict owner is missing from candidate metadata');
  if (input.requestedOwnerId !== undefined && !byId.has(input.requestedOwnerId)) {
    throw new Error('Requested conflict owner is not a candidate');
  }

  const candidates = [...byId.values()].sort((a, b) => a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0);
  const uncertainty: string[] = [];
  const writeCandidates = candidates.filter(hasWrites);
  if (writeCandidates.length > 1 && writeCandidates.some((candidate) => !knownTime(candidate.lastTenantWriteAt))) {
    uncertainty.push('historical_write_order_unknown');
  }
  if (candidates.some((candidate) => knownTime(candidate.quotaLastUpdatedAt))) {
    uncertainty.push('quota_timestamp_is_activity_only');
  }
  if (candidates.filter(hasServed).length > 1) uncertainty.push('multiple_facets_served_tenant_work');

  let winner: LegacyConflictCandidate;
  let reason: LegacyConflictReason;
  if (input.requestedOwnerId !== undefined) {
    winner = byId.get(input.requestedOwnerId)!;
    reason = 'operator_selected';
  } else {
    const bestRank = Math.max(...candidates.map(evidenceRank));
    let finalists = candidates.filter((candidate) => evidenceRank(candidate) === bestRank);
    reason = bestRank === 4 ? 'tenant_writes' : bestRank === 3 ? 'tenant_served' :
      bestRank === 2 ? 'completed_state' : bestRank === 1 ? 'checkpoint' : 'stable_identity_tie';
    const timestampKey = bestRank === 4 ? 'lastTenantWriteAt' : bestRank === 3 ? 'lastTenantServedAt' : undefined;
    if (finalists.length > 1 && timestampKey && finalists.every((candidate) => knownTime(candidate[timestampKey]))) {
      const latest = Math.max(...finalists.map((candidate) => candidate[timestampKey]!));
      finalists = finalists.filter((candidate) => candidate[timestampKey] === latest);
      reason = bestRank === 4 ? 'latest_observed_write' : 'latest_observed_service';
    } else if (finalists.length > 1 && bestRank === 3) {
      uncertainty.push('historical_service_order_unknown');
    }
    if (finalists.length === 1) {
      winner = finalists[0]!;
    } else {
      winner = finalists.find((candidate) => candidate.objectId === input.currentOwnerId) ?? finalists[0]!;
      reason = winner.objectId === input.currentOwnerId ? 'current_owner_tie' : 'stable_identity_tie';
    }
  }

  return {
    winnerId: winner.objectId,
    retainedIds: candidates.filter((candidate) => candidate.objectId !== winner.objectId).map((candidate) => candidate.objectId),
    reason,
    requiresReview: candidates.length > 1,
    uncertainty,
    explicitOverride: input.requestedOwnerId !== undefined,
  };
}
