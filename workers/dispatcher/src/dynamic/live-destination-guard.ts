/** Evidence read from the supervisor before live migration may initialize an
 * identity or mount the importer. This guard never loads a tenant facet. */
export interface LiveDestinationIdentity {
  supervisorKey: string;
  dispatchScriptName: string;
  className: string;
  objectId: string;
  bundleR2Key?: string;
}

export interface LiveDestinationEvidence {
  migrationId: string;
  expectedIdentity: LiveDestinationIdentity;
  storedIdentity?: LiveDestinationIdentity | null;
  authority?: {
    dispatchScriptName?: string;
    bundle_r2_key?: string;
    runtime_mode?: string;
    live_migration?: {
      migrationId?: string;
      className?: string;
      objectId?: string;
      state?: string;
    };
  } | null;
  liveIdentity?: { migrationId?: string } | null;
  liveCheckpoint?: { migrationId?: string; phase?: string } | null;
  legacyMigration?: unknown;
  legacyCheckpoint?: unknown;
  tenantServed?: unknown;
  tenantActivity?: unknown;
  quota?: unknown;
  legacyRoute?: unknown;
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function refuse(reason: string): never {
  throw new Error(`Live destination is not fresh: ${reason}; preserve it and reconcile its data before starting another copy`);
}

/** A WfP registry does not prove that a previous Dynamic destination is empty.
 * Legacy rollback may have left newer writes there. Only a pristine destination
 * or the exact same durable live generation may enter the destructive importer.
 * Committed generations are handled by the caller without mounting an importer. */
export function assertLiveDestinationAvailable(evidence: LiveDestinationEvidence): 'fresh' | 'resume' {
  const { migrationId, expectedIdentity: expected, storedIdentity: stored, authority, liveIdentity, liveCheckpoint } = evidence;
  if (!migrationId) refuse('missing migration generation');
  if (present(evidence.legacyMigration)) refuse('legacy migration state exists');
  if (present(evidence.legacyCheckpoint)) refuse('legacy import checkpoint exists');
  if (present(evidence.tenantServed) && evidence.tenantServed !== false) refuse('tenant work was admitted');
  if (present(evidence.tenantActivity)) refuse('tenant activity exists');
  if (present(evidence.quota)) refuse('tenant quota history exists');
  if (present(evidence.legacyRoute)) refuse('legacy destination routing exists');

  if (stored && (
    stored.supervisorKey !== expected.supervisorKey ||
    stored.dispatchScriptName !== expected.dispatchScriptName ||
    stored.className !== expected.className ||
    stored.objectId !== expected.objectId ||
    (stored.bundleR2Key !== undefined && stored.bundleR2Key !== expected.bundleR2Key)
  )) refuse('stored identity differs');

  if (liveIdentity && liveIdentity.migrationId !== migrationId) refuse('another live identity exists');
  if (liveCheckpoint && liveCheckpoint.migrationId !== migrationId) refuse('another live checkpoint exists');
  if (liveCheckpoint && !['copying', 'catching_up', 'caught_up', 'verified'].includes(liveCheckpoint.phase ?? '')) {
    refuse('live checkpoint is terminal or malformed');
  }

  if (!authority) {
    if (stored || liveIdentity || liveCheckpoint) refuse('existing destination has no durable live ownership');
    return 'fresh';
  }

  const transfer = authority.live_migration;
  if ((authority.dispatchScriptName !== undefined && authority.dispatchScriptName !== expected.dispatchScriptName) ||
    authority.bundle_r2_key !== expected.bundleR2Key ||
    authority.runtime_mode !== 'wfp' ||
    transfer?.migrationId !== migrationId ||
    transfer.className !== expected.className ||
    transfer.objectId !== expected.objectId) refuse('durable live ownership differs');
  if (!['tracking', 'prepared', 'aborted'].includes(transfer.state ?? '')) refuse('durable live ownership is terminal or malformed');
  if (transfer.state === 'aborted' && !liveIdentity && !liveCheckpoint) refuse('aborted generation has no resumable local state');

  // A claim can persist the R2 record before its response or local checkpoint.
  // Matching authoritative ownership therefore suffices for that exact retry.
  return 'resume';
}
