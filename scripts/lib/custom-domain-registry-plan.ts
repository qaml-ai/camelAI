import { sameCustomDomainOwner } from '../../src/lib/custom-domain-hostname';
import type { CustomDomainHostRecord } from '../../workers/main/src/custom-domain-registry';
import type { DomainAssignment, DomainMapping } from '../../workers/main/src/routes/admin/custom-domain-registry-routes';

interface RegistrySnapshot {
  assignments: DomainAssignment[];
  mappings: ReadonlyMap<string, DomainMapping>;
  records: ReadonlyMap<string, CustomDomainHostRecord>;
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Only a single candidate can be seeded automatically. TLS status describes the shared provider hostname.
export function planCustomDomainRegistry({ assignments, mappings, records }: RegistrySnapshot) {
  const groups = new Map<string, DomainAssignment[]>();
  const seen = new Set<string>();
  // Both indexes can enumerate the same row. Prefer the latest observation.
  const sorted = [...assignments].sort((a, b) => compare(a.org_id, b.org_id) || compare(a.script_name, b.script_name)
    || (b.updated_at ?? 0) - (a.updated_at ?? 0) || compare(JSON.stringify(a), JSON.stringify(b)));
  for (const row of sorted) {
    const key = JSON.stringify([row.org_id, row.script_name]);
    if (seen.has(key)) continue;
    seen.add(key);
    const candidates = groups.get(row.hostname) ?? [];
    candidates.push(row);
    groups.set(row.hostname, candidates);
  }

  const hosts = new Set([...groups.keys(), ...mappings.keys(), ...records.keys()]);
  return [...hosts].sort(compare).map(hostname => {
    const candidates = groups.get(hostname) ?? [];
    const record = records.get(hostname) ?? null;
    const mapping = mappings.get(hostname) ?? null;
    let winner: DomainAssignment | null = null;
    let decision: 'registered' | 'registry_without_assignment' | 'stale_mapping' | 'seed' | 'conflict';
    if (record) {
      winner = candidates.find(row => sameCustomDomainOwner(record, {
        orgId: row.org_id, scriptName: row.script_name, workspaceId: row.workspace_id, appInstanceId: row.app_instance_id,
      })) ?? null;
      decision = winner ? 'registered' : 'registry_without_assignment';
    } else if (!candidates.length) {
      decision = 'stale_mapping';
    } else {
      winner = candidates.length === 1 ? candidates[0] : null;
      decision = winner ? 'seed' : 'conflict';
    }

    const issues: string[] = [];
    if (candidates.length > 1) issues.push('multiple_owners');
    const org = record?.orgId ?? winner?.org_id;
    const script = record?.scriptName ?? winner?.script_name;
    if (org && mapping && (mapping.org_id !== org || mapping.script_name !== script)) {
      issues.push('mapping_disagrees');
      if (!record) {
        decision = 'conflict';
        winner = null;
      }
    }
    if (record?.activatedAt === null) {
      issues.push('inactive');
      if (winner?.cf_hostname_id?.trim() && winner.error === null) decision = 'seed';
      else issues.push('not_provisioned');
    }
    if ((winner || record) && !mapping) issues.push('mapping_missing');
    if (mapping && !candidates.some(row => row.org_id === mapping.org_id && row.script_name === mapping.script_name)) {
      issues.push('mapping_without_assignment');
    }
    const displaced = winner ? candidates.filter(row => row !== winner) : [];
    return { hostname, decision, winner, displaced, candidates, mapping, record, issues };
  });
}
