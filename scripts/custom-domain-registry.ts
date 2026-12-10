#!/usr/bin/env bun
/**
 * bun run custom-domains:registry check --base-url https://<main-worker>
 * bun run custom-domains:registry backfill --base-url https://<main-worker> [--apply]
 * ADMIN_API_KEY is required. CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET are optional.
 */
import { parseArgs } from 'node:util';
import { planCustomDomainRegistry } from './lib/custom-domain-registry-plan';
import type { ScanItem } from '../workers/main/src/routes/admin/custom-domain-registry-routes';

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: { 'base-url': { type: 'string' }, apply: { type: 'boolean' } },
  });
  const [command] = positionals;
  if (positionals.length !== 1 || !['check', 'backfill'].includes(command) || (command === 'check' && values.apply)) {
    throw new Error('Usage: custom-domains:registry check|backfill --base-url https://<main-worker> [--apply for backfill]');
  }
  const base = new URL(values['base-url'] ?? '');
  if (base.protocol !== 'https:') throw new Error('--base-url requires HTTPS');
  const token = process.env.ADMIN_API_KEY;
  if (!token) throw new Error('ADMIN_API_KEY is required');
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  if (process.env.CF_ACCESS_CLIENT_ID) headers['CF-Access-Client-Id'] = process.env.CF_ACCESS_CLIENT_ID;
  if (process.env.CF_ACCESS_CLIENT_SECRET) headers['CF-Access-Client-Secret'] = process.env.CF_ACCESS_CLIENT_SECRET;
  async function post(path: string, input: object) {
    return fetch(new URL('/api/admin/custom-domains/registry/' + path, base), {
      method: 'POST', headers, body: JSON.stringify(input), redirect: 'error',
    });
  }

  const items: ScanItem[] = [];
  const errors: unknown[] = [];
  let missingOrgs = 0;
  for (const source of ['orgs', 'd1_orgs', 'mappings']) {
    let cursor: string | undefined;
    const visited = new Set<string>();
    for (;;) {
      const response = await post('scan', { source, cursor });
      if (!response.ok) throw new Error(`Scan of ${source} failed (HTTP ${response.status}): ${await response.text()}`);
      const page = await response.json() as { items: ScanItem[]; errors: unknown[]; missing_orgs: number; complete: boolean; next_cursor: string | null };
      items.push(...page.items);
      errors.push(...page.errors);
      missingOrgs += page.missing_orgs;
      if (page.complete) break;
      if (!page.next_cursor || visited.has(page.next_cursor)) throw new Error(`Invalid pagination cursor for ${source}`);
      cursor = page.next_cursor;
      visited.add(cursor);
    }
  }
  const decisions = planCustomDomainRegistry({
    assignments: items.flatMap(item => item.assignment ? [item.assignment] : []),
    mappings: new Map(items.flatMap(item => item.mapping ? [[item.hostname, item.mapping] as const] : [])),
    records: new Map(items.flatMap(item => item.record ? [[item.hostname, item.record] as const] : [])),
  });
  console.log(JSON.stringify({ errors, missing_orgs: missingOrgs, decisions }, null, 2));
  if (!values.apply) return;
  if (errors.length) throw new Error('Cannot backfill from an incomplete scan');
  for (const { hostname, decision, winner } of decisions) {
    if (decision !== 'seed' || !winner) continue;
    try {
      const { org_id, script_name, workspace_id, app_instance_id } = winner;
      const response = await post('seed', { hostname, org_id, script_name, workspace_id, app_instance_id });
      console.log(JSON.stringify({ hostname, http_status: response.status, result: await response.json() }));
      if (!response.ok) process.exitCode = 1;
    } catch (error) {
      console.log(JSON.stringify({ hostname, error: String(error) }));
      process.exitCode = 1;
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
