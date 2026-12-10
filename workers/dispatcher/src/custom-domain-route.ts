import { APP_PUBLIC_ACCESS_CLOCK_SKEW_MS, APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS } from '../../main/src/app-public-access';
import type { OrgDO } from '../../main/src/identity/org-do';
import { recordObservabilityEvent } from '../../main/src/observability';
import { PlatformEdgeCache } from '../../main/src/platform-edge-cache';
import { getWorkerAccessInfo, type WorkerAccessInfo } from './access-control';
import { withAppAccessTimeout } from './public-access';

export type CustomDomainRouteResolution =
  | { kind: 'none' }
  | { kind: 'route'; scriptName: string; orgSlug: string; dispatchScriptName: string; accessInfo: WorkerAccessInfo | null }
  | { kind: 'refused'; reason: string }
  | { kind: 'unavailable' };

interface RegistryEnv {
  CUSTOM_DOMAIN_REGISTRY_MODE?: string;
  ORG: DurableObjectNamespace<OrgDO>;
  APP_KV: KVNamespace;
  OBSERVABILITY_EVENTS?: AnalyticsEngineDataset;
  TOKEN_SIGNING_SECRET?: string;
}

export const CUSTOM_DOMAIN_CONFIRMATION_TTL_MS = 10_000;
const EARLY_REFRESH_MS = 3_000;

type Confirmation = (
  | { status: 'owned' | 'inactive' | 'unregistered' }
  | { status: 'refused'; reason: string }
) & { rowInstance?: string | null };

export async function resolveCustomDomainRoute(
  env: RegistryEnv, hostname: string, ctx: Pick<ExecutionContext, 'waitUntil'>,
  options: { now?: () => number; cache?: Cache | null } = {},
): Promise<CustomDomainRouteResolution> {
  // Exact lookup, as before: the caller's hostname is already lowercased, and
  // a trailing-dot hostname is a different (unmapped) name.
  const now = options.now ?? Date.now;
  const start = now();
  const legacy = env.CUSTOM_DOMAIN_REGISTRY_MODE === 'legacy';
  const raw = await env.APP_KV.get('custom_domain_host:' + hostname);
  if (!raw) return { kind: 'none' };
  let mapping;
  try {
    mapping = JSON.parse(raw);
  } catch {
    return { kind: 'none' };
  }
  const scriptName = mapping?.script_name;
  const orgSlug = mapping?.org_slug;
  if (typeof scriptName !== 'string' || !scriptName || typeof orgSlug !== 'string' || !orgSlug) return { kind: 'none' };
  const dispatchScriptName = `${scriptName}--${orgSlug}`;
  const orgId = typeof mapping.org_id === 'string' ? mapping.org_id : undefined;
  const workspaceId = typeof mapping.workspace_id === 'string' ? mapping.workspace_id : null;
  const appInstanceId = typeof mapping.app_instance_id === 'string' ? mapping.app_instance_id : null;

  function report(status: string) {
    recordObservabilityEvent(env, {
      event: 'custom_domain_route_check', component: 'dispatcher', operation: 'confirm', status,
      orgId, sampleIndex: dispatchScriptName, durationMs: now() - start,
    });
  }
  function refused(reason: string) {
    report('refused_' + reason);
    return { kind: 'refused', reason } as const;
  }
  // The app served is whatever `script:<dispatch name>` names now. It must be
  // the instance OrgDO confirmed (null for a legacy app), or, without a
  // confirmation, the instance the mapping was activated for.
  async function checkedRoute(rowInstance?: string | null) {
    let accessInfo: WorkerAccessInfo | null;
    try {
      accessInfo = await getWorkerAccessInfo(env.APP_KV, dispatchScriptName);
    } catch {
      // The request path answers an unreadable app record with 503 too; never
      // fall through to a second, unchecked read.
      report('unavailable');
      return { kind: 'unavailable' } as const;
    }
    const instance = accessInfo?.app_instance_id;
    const expected = rowInstance === undefined ? appInstanceId : rowInstance;
    if ((rowInstance !== undefined || appInstanceId) && typeof instance === 'string' && instance && instance !== expected) {
      return refused('instance_mismatch');
    }
    return { kind: 'route', scriptName, orgSlug, dispatchScriptName, accessInfo } as const;
  }
  function apply(entry: Confirmation) {
    if (entry.status === 'refused') return refused(entry.reason);
    if (entry.status !== 'owned') {
      if (!legacy) return refused(entry.status);
      report(entry.status + '_legacy');
    }
    return checkedRoute(entry.rowInstance);
  }
  if (mapping.dispatch_script_name !== undefined && mapping.dispatch_script_name !== dispatchScriptName) {
    return refused('dispatch_mismatch');
  }
  if (!orgId) return legacy ? apply({ status: 'unregistered' }) : refused('missing_org');

  const edge = await PlatformEdgeCache.open(env.TOKEN_SIGNING_SECRET, options.cache);
  const url = edge ? await edge.url('custom_domain', JSON.stringify([hostname, orgId, scriptName, dispatchScriptName, workspaceId, appInstanceId])) : null;
  const confirm = async (): Promise<Confirmation> => {
    const checkedAt = now();
    const org = env.ORG.get(env.ORG.idFromName(orgId));
    const reply = await withAppAccessTimeout(org.confirmCustomDomainRoute(hostname, scriptName, { workspaceId, appInstanceId }), APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS);
    let entry: Confirmation;
    if (reply.status === 'mismatch' || reply.status === 'not_configured') entry = { status: 'refused', reason: reply.status };
    // An unregistered mapping has no registry owner whose slug needs verification.
    else if (reply.status !== 'unregistered' && reply.org_slug !== orgSlug) entry = { status: 'refused', reason: 'slug_mismatch' };
    else if (reply.status === 'owned' || reply.status === 'unregistered' || reply.status === 'inactive') entry = { status: reply.status };
    else entry = { status: 'refused', reason: 'unknown_status' };
    if (reply.app_instance_id === null || typeof reply.app_instance_id === 'string') entry.rowInstance = reply.app_instance_id;
    if (edge && url) {
      await edge.putSigned(url, JSON.stringify({
        v: 2, hostname, org: orgId, script: scriptName, dispatch: dispatchScriptName, workspaceId, appInstanceId, checkedAt, ...entry,
      }), { 'Cache-Control': `max-age=${CUSTOM_DOMAIN_CONFIRMATION_TTL_MS / 1000}` });
    }
    return entry;
  };
  function refresh() {
    ctx.waitUntil(confirm().catch(error => {
      report('unavailable');
      console.warn('[dispatcher] Custom domain confirmation failed', hostname, error);
    }));
  }
  if (edge && url) {
    const hit = await edge.matchSigned(url);
    if (hit.status === 'hit') {
      try {
        const entry = JSON.parse(hit.text);
        const age = now() - entry.checkedAt;
        if (entry.v === 2 && entry.hostname === hostname && entry.org === orgId &&
            entry.script === scriptName && entry.dispatch === dispatchScriptName &&
            entry.workspaceId === workspaceId && entry.appInstanceId === appInstanceId &&
            Number.isFinite(entry.checkedAt) && age >= -APP_PUBLIC_ACCESS_CLOCK_SKEW_MS && age < CUSTOM_DOMAIN_CONFIRMATION_TTL_MS &&
            (entry.rowInstance === undefined || entry.rowInstance === null || typeof entry.rowInstance === 'string') &&
            (entry.status === 'owned' || entry.status === 'unregistered' || entry.status === 'inactive' ||
              (entry.status === 'refused' && typeof entry.reason === 'string'))) {
          if (CUSTOM_DOMAIN_CONFIRMATION_TTL_MS - age < EARLY_REFRESH_MS) refresh();
          return apply(entry);
        }
      } catch { /* Unreadable confirmation. Check the authoritative row. */ }
    }
  }

  if (legacy) {
    refresh();
    return checkedRoute();
  }
  try {
    return apply(await confirm());
  } catch {
    report('unavailable');
    return { kind: 'unavailable' };
  }
}

export function customDomainFailureResponse(resolution: Extract<CustomDomainRouteResolution, { kind: 'refused' | 'unavailable' }>) {
  return resolution.kind === 'refused'
    ? Response.json({ error: 'Not found' }, { status: 404 })
    : Response.json({ error: 'Temporarily unavailable' }, { status: 503, headers: { 'Retry-After': '5' } });
}
