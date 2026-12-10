import type { WorkerScript } from '@/types';
import type { OrgDO } from '../../workers/main/src/identity/org-do';
import {
  deleteCustomHostname,
  findCustomHostnameByHostname,
  getCustomHostnameStatus,
} from '../../workers/main/src/cf-api-proxy';
import { shouldRefreshAppCustomDomainState } from './custom-domain-state';

interface CustomDomainRefreshEnv {
  ORG: DurableObjectNamespace<any>;
  CF_ZONE_ID?: string;
  CF_API_TOKEN?: string;
}

export async function cleanupDetachedCustomDomain(
  env: Pick<CustomDomainRefreshEnv, 'CF_ZONE_ID' | 'CF_API_TOKEN'>,
  org: Pick<OrgDO, 'releaseUnassignedCustomDomainClaim'>,
  scriptName: string,
  detached: { hostname: string; cf_hostname_id: string | null; nonce: string } | null,
  newProviderId?: string,
) {
  if (!detached) return;
  const id = detached.cf_hostname_id;
  if (id?.trim() && id !== newProviderId) {
    const zoneId = env.CF_ZONE_ID?.trim();
    const apiToken = env.CF_API_TOKEN?.trim();
    if (zoneId && apiToken) {
      await deleteCustomHostname(zoneId, apiToken, id).catch(error => console.error('Custom hostname deletion failed', error));
    } else {
      console.error('Custom hostname deletion failed: Cloudflare API is not configured');
    }
  }
  await org.releaseUnassignedCustomDomainClaim(scriptName, detached.hostname, detached.nonce)
    .catch(error => console.error('Failed to release unassigned custom domain', error));
}

interface OrgCustomDomainRpc {
  updateWorkerScriptCustomDomain(
    scriptName: string,
    input: {
      hostname: string;
      expected_hostname: string;
      cf_hostname_id: string;
      status: string;
      ssl_status: string;
      error: string | null;
      updated_at: number;
    }
  ): Promise<WorkerScript | null>;
}

export async function refreshWorkerScriptCustomDomainState(
  env: CustomDomainRefreshEnv,
  orgId: string,
  script: WorkerScript,
  orgCustomDomain: string | null | undefined,
  now = Date.now()
): Promise<WorkerScript> {
  const zoneId = env.CF_ZONE_ID?.trim();
  const apiToken = env.CF_API_TOKEN?.trim();
  void orgCustomDomain;
  if (!script.custom_domain_hostname || !zoneId || !apiToken) {
    return script;
  }

  if (!shouldRefreshAppCustomDomainState(script, null, now)) {
    return script;
  }

  try {
    const expectedHostname = script.custom_domain_hostname;
    let record = null;

    if (script.custom_domain_cf_hostname_id && script.custom_domain_hostname === expectedHostname) {
      record = await getCustomHostnameStatus(zoneId, apiToken, script.custom_domain_cf_hostname_id);
    }

    if (!record) {
      record = await findCustomHostnameByHostname(zoneId, apiToken, expectedHostname);
    }

    if (!record) {
      return script;
    }

    const orgNamespace = env.ORG as unknown as {
      idFromName(name: string): DurableObjectId;
      get(id: DurableObjectId): OrgCustomDomainRpc;
    };
    const orgStub = orgNamespace.get(orgNamespace.idFromName(orgId));
    return (
      await orgStub.updateWorkerScriptCustomDomain(script.script_name, {
        hostname: expectedHostname,
        expected_hostname: expectedHostname,
        cf_hostname_id: record.id,
        status: record.status,
        ssl_status: record.ssl.status,
        error: null,
        updated_at: now,
      })
    ) ?? script;
  } catch (error) {
    console.warn(
      `[custom-domains] failed to refresh hostname state for ${script.script_name}:`,
      error
    );
    return script;
  }
}

export async function refreshWorkerScriptCustomDomainStates(
  env: CustomDomainRefreshEnv,
  orgId: string,
  scripts: WorkerScript[],
  orgCustomDomain: string | null | undefined
): Promise<WorkerScript[]> {
  void orgCustomDomain;
  if (!env.CF_ZONE_ID?.trim() || !env.CF_API_TOKEN?.trim()) {
    return scripts;
  }

  const now = Date.now();
  return Promise.all(
    scripts.map((script) =>
      refreshWorkerScriptCustomDomainState(env, orgId, script, orgCustomDomain, now)
    )
  );
}
