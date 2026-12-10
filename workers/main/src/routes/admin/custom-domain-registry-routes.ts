import { Hono } from 'hono';
import { openApi } from 'hono-zod-openapi';
import { z } from 'zod';
import { getAppIndexDatabase } from '../../app-index-db';
import { customDomainHostStub, normalizeCustomDomainHostname, type CustomDomainHostRecord } from '../../custom-domain-registry';
import type { OrgDO } from '../../identity/org-do';
import type { Env } from '../../types';

export type DomainAssignment = Awaited<ReturnType<OrgDO['listCustomDomainAssignments']>>['assignments'][number] & {
  org_id: string; org_slug: string;
};
export interface DomainMapping {
  org_id?: string;
  org_slug?: string;
  script_name?: string;
  dispatch_script_name?: string;
}
export interface ScanItem {
  hostname: string;
  assignment: DomainAssignment | null;
  record: CustomDomainHostRecord | null;
  mapping: DomainMapping | null;
}

const scanInput = z.object({
  source: z.enum(['orgs', 'd1_orgs', 'mappings']), cursor: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(25),
});
const id = z.string().trim().min(1);
const ownerInput = z.object({
  hostname: id.transform(normalizeCustomDomainHostname).pipe(id),
  org_id: id, script_name: id, workspace_id: id, app_instance_id: id.nullable(),
});
const resultSchema = z.record(z.string(), z.unknown());
export const customDomainRegistryRoutes = new Hono<{ Bindings: Env }>();

async function scanPage(env: Env, { source, cursor, limit }: z.infer<typeof scanInput>) {
  let keys: string[];
  let next: string | null;
  if (source === 'd1_orgs') {
    const db = getAppIndexDatabase(env);
    if (!db) throw new Error('App index database is not configured');
    keys = await db.listMirroredOrgIds(cursor ?? '', limit);
    next = keys.length === limit ? keys[keys.length - 1] : null;
  } else {
    const prefix = source === 'orgs' ? 'org_index:' : 'custom_domain_host:';
    const page = await env.APP_KV.list({ prefix, cursor, limit });
    keys = page.keys.map(key => key.name.slice(prefix.length));
    next = page.list_complete ? null : page.cursor;
  }
  return { keys, next };
}

async function inspectHostname(env: Env, hostname: string, assignment: DomainAssignment | null): Promise<ScanItem> {
  const [record, raw] = await Promise.all([
    customDomainHostStub(env, hostname).getRecord(), env.APP_KV.get('custom_domain_host:' + hostname),
  ]);
  const mapping = raw === null ? null : JSON.parse(raw);
  if (raw !== null && (!mapping || typeof mapping !== 'object' || Array.isArray(mapping))) {
    throw new Error('Invalid custom domain mapping');
  }
  return { hostname, assignment, record, mapping };
}

customDomainRegistryRoutes.post('/custom-domains/registry/scan', openApi({
  summary: 'Read one page of custom domain assignments or routing mappings with their ownership records',
  request: { json: scanInput }, responses: { 200: resultSchema },
}), async c => {
  const input = c.req.valid('json');
  const { keys, next } = await scanPage(c.env, input);
  const items: ScanItem[] = [];
  let missingOrgs = 0;
  const errors: Array<{ org_id?: string; hostname?: string; error: string }> = [];
  for (const key of keys) {
    try {
      if (input.source === 'mappings') {
        items.push(await inspectHostname(c.env, key, null));
      } else {
        const org = await c.env.ORG.get(c.env.ORG.idFromName(key)).listCustomDomainAssignments();
        if (org.org_id === null) {
          missingOrgs++;
          continue;
        }
        for (const row of org.assignments) {
          items.push(await inspectHostname(c.env, row.hostname, { ...row, org_id: org.org_id, org_slug: org.org_slug }));
        }
      }
    } catch (error) {
      errors.push({ [input.source === 'mappings' ? 'hostname' : 'org_id']: key, error: String(error) });
    }
  }
  return c.json({ source: input.source, items, errors, missing_orgs: missingOrgs, next_cursor: next, complete: next === null });
});

customDomainRegistryRoutes.post('/custom-domains/registry/seed', openApi({
  summary: 'Seed a claim after verifying the current app assignment',
  request: { json: ownerInput }, responses: { 200: resultSchema, 409: resultSchema },
}), async c => {
  const input = c.req.valid('json');
  const result = await c.env.ORG.get(c.env.ORG.idFromName(input.org_id)).seedCustomDomainClaim({
    hostname: input.hostname, scriptName: input.script_name, workspaceId: input.workspace_id, appInstanceId: input.app_instance_id,
  });
  return c.json(result, result.status === 'seeded' || result.status === 'already_owned' ? 200 : 409);
});

customDomainRegistryRoutes.post('/custom-domains/registry/release', openApi({
  summary: 'Release a custom domain for its specified owner',
  request: { json: ownerInput }, responses: { 200: resultSchema, 409: resultSchema },
}), async c => {
  const input = c.req.valid('json');
  const status = await customDomainHostStub(c.env, input.hostname).release(input.hostname, {
    orgId: input.org_id, workspaceId: input.workspace_id, scriptName: input.script_name, appInstanceId: input.app_instance_id,
  });
  return c.json({ status }, status === 'not_owner' ? 409 : 200);
});
