import { describe, expect, it } from 'vitest';
import { planCustomDomainRegistry } from '../scripts/lib/custom-domain-registry-plan';
import type { DomainAssignment } from '../workers/main/src/routes/admin/custom-domain-registry-routes';

const host = 'reports.example.com';
function assignment(org: string, verified = false, hostname = host): DomainAssignment {
  return {
    org_id: org, org_slug: org, hostname, script_name: 'reports', workspace_id: 'ws-' + org, app_instance_id: null,
    status: 'active', ssl_status: verified ? 'active' : 'pending', cf_hostname_id: 'cf', error: null, updated_at: 1,
  };
}
const plan = (...assignments: DomainAssignment[]) => planCustomDomainRegistry({ assignments, mappings: new Map(), records: new Map() });
describe('custom domain registry plan', () => {
  it('leaves ambiguous verified owners unresolved', () => {
    expect(plan(assignment('b', true), assignment('a', true))).toMatchObject([{
      decision: 'conflict', winner: null, displaced: [], candidates: [{ org_id: 'a' }, { org_id: 'b' }], issues: ['multiple_owners'],
    }]);
  });
  it('leaves multiple candidates in conflict even when only one reports active SSL', () => {
    expect(plan(assignment('b'), assignment('a', true))).toMatchObject([{
      decision: 'conflict', winner: null, displaced: [], candidates: [{ org_id: 'a' }, { org_id: 'b' }], issues: ['multiple_owners'],
    }]);
  });
  it('seeds one pending candidate, even when both indexes enumerate it', () => {
    const row = assignment('a');
    expect(plan(row, row)).toMatchObject([{ decision: 'seed', winner: row, candidates: [row], issues: ['mapping_missing'] }]);
  });
  it.each([{ org_id: 'b', script_name: 'reports' }, { org_id: 'a', script_name: 'other' }])(
    'leaves a single candidate in conflict with a disagreeing live mapping', mapping => {
      const row = assignment('a');
      expect(planCustomDomainRegistry({ assignments: [row], records: new Map(), mappings: new Map([[host, mapping]]) }))
        .toMatchObject([{ decision: 'conflict', winner: null, candidates: [row], issues: ['mapping_disagrees', 'mapping_without_assignment'] }]);
    },
  );
  it('reseeds an inactive registered hostname when the row is provisioned', () => {
    const row = assignment('a');
    const record = { hostname: host, orgId: 'a', scriptName: 'reports', workspaceId: 'ws-a', appInstanceId: null,
      claimedAt: 0, touchedAt: 0, activatedAt: null, cfHostnameId: null };
    expect(planCustomDomainRegistry({ assignments: [row], records: new Map([[host, record]]), mappings: new Map() }))
      .toMatchObject([{ decision: 'seed', winner: row, issues: ['inactive', 'mapping_missing'] }]);
  });
  it.each([{ cf_hostname_id: ' ' }, { error: 'provider error' }])('reports an inactive unprovisioned claim for %o', fields => {
    const row = { ...assignment('a'), ...fields };
    const record = { hostname: host, orgId: 'a', scriptName: 'reports', workspaceId: 'ws-a', appInstanceId: null,
      claimedAt: 0, touchedAt: 0, activatedAt: null, cfHostnameId: null };
    expect(planCustomDomainRegistry({ assignments: [row], records: new Map([[host, record]]), mappings: new Map() }))
      .toMatchObject([{ decision: 'registered', winner: row, issues: ['inactive', 'not_provisioned', 'mapping_missing'] }]);
  });
  it('reports a stale mapping and disagreement with an existing claim', () => {
    const record = { hostname: host, orgId: 'a', scriptName: 'reports', workspaceId: 'ws-a', appInstanceId: null,
      claimedAt: 0, touchedAt: 1, activatedAt: 1, cfHostnameId: 'cf' };
    const mapping = { org_id: 'b', script_name: 'reports' };
    const result = planCustomDomainRegistry({
      assignments: [assignment('a'), assignment('b')], records: new Map([[host, record]]),
      mappings: new Map([[host, mapping], ['stale.example.com', mapping]]),
    });
    expect(result).toMatchObject([
      { decision: 'registered', winner: { org_id: 'a' }, displaced: [{ org_id: 'b' }], issues: ['multiple_owners', 'mapping_disagrees'] },
      { decision: 'stale_mapping', issues: ['mapping_without_assignment'] },
    ]);
    expect(planCustomDomainRegistry({ assignments: [], mappings: new Map(), records: new Map([[host, record]]) }))
      .toMatchObject([{ decision: 'registry_without_assignment', winner: null }]);
  });
  it('orders hostnames and candidates independently of scan order', () => {
    const rows = [assignment('b'), assignment('a'), assignment('c', false, 'a.example.com')];
    expect(plan(...rows)).toEqual(plan(...rows.reverse()));
    expect(plan(...rows).map(item => item.hostname)).toEqual(['a.example.com', host]);
  });
});
