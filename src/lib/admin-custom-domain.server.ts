import type { WorkerScript } from '../types';
import { isAppCustomDomainReady } from './app-url';
import {
  createOrRefreshCustomHostname,
} from '../../workers/main/src/cf-api-proxy';

interface CustomDomainAdminEnv {
  ORG: {
    idFromName(name: string): unknown;
    get(id: unknown): unknown;
  };
  CF_ZONE_ID?: string;
  CF_API_TOKEN?: string;
}

interface CustomDomainAdminOrgStub {
  getInfo(): Promise<{ id: string } | null>;
  claimWorkerScriptCustomDomain(scriptName: string, hostname: string): Promise<{ ok: true } | { ok: false; error: string }>;
  listWorkerScripts(): Promise<WorkerScript[]>;
  updateWorkerScriptCustomDomain(
    scriptName: string,
    input: {
      hostname: string;
      expected_hostname: string;
      cf_hostname_id?: string | null;
      status?: string | null;
      ssl_status?: string | null;
      error?: string | null;
      updated_at?: number;
    }
  ): Promise<WorkerScript | null>;
}

export interface AdminCustomDomainRefreshAppResult {
  script_name: string;
  hostname: string;
  action: 'skipped_active' | 'refreshed' | 'failed';
  cf_hostname_id: string | null;
  status: string | null;
  ssl_status: string | null;
  error: string | null;
}

export interface AdminCustomDomainRefreshResult {
  org_id: string;
  domain: string | null;
  total_apps: number;
  attempted: number;
  refreshed: number;
  failed: number;
  skipped_active: number;
  apps: AdminCustomDomainRefreshAppResult[];
}

export async function refreshOrgCustomDomainHostnamesForAdmin(
  env: CustomDomainAdminEnv,
  orgId: string,
  options: { includeActive?: boolean } = {}
): Promise<AdminCustomDomainRefreshResult | null> {
  const zoneId = env.CF_ZONE_ID?.trim();
  const apiToken = env.CF_API_TOKEN?.trim();
  if (!zoneId || !apiToken) {
    throw new Error('Cloudflare API is not configured');
  }

  const orgStub = env.ORG.get(env.ORG.idFromName(orgId)) as unknown as CustomDomainAdminOrgStub;
  const orgInfo = await orgStub.getInfo();
  if (!orgInfo) {
    return null;
  }

  const scripts = await orgStub.listWorkerScripts();
  const result: AdminCustomDomainRefreshResult = {
    org_id: orgId,
    domain: null,
    total_apps: scripts.length,
    attempted: 0,
    refreshed: 0,
    failed: 0,
    skipped_active: 0,
    apps: [],
  };

  for (const script of scripts) {
    const hostname = script.custom_domain_hostname;
    if (!hostname) {
      result.skipped_active += 1;
      result.apps.push({
        script_name: script.script_name,
        hostname: '',
        action: 'skipped_active',
        cf_hostname_id: null,
        status: null,
        ssl_status: null,
        error: null,
      });
      continue;
    }

    if (!options.includeActive && isAppCustomDomainReady(script)) {
      result.skipped_active += 1;
      result.apps.push({
        script_name: script.script_name,
        hostname,
        action: 'skipped_active',
        cf_hostname_id: script.custom_domain_cf_hostname_id,
        status: script.custom_domain_status,
        ssl_status: script.custom_domain_ssl_status,
        error: null,
      });
      continue;
    }

    result.attempted += 1;
    let record = null;
    let appRecordError: string | null = null;
    try {
      const claim = await orgStub.claimWorkerScriptCustomDomain(script.script_name, hostname);
      if (!claim.ok) {
        result.failed += 1;
        result.apps.push({
          script_name: script.script_name, hostname, action: 'failed', cf_hostname_id: null,
          status: null, ssl_status: null, error: claim.error,
        });
        continue;
      }
      record = await createOrRefreshCustomHostname(zoneId, apiToken, hostname);
      if (!record) {
        appRecordError = 'Failed to create or refresh Cloudflare custom hostname';
      }
    } catch (error) {
      appRecordError = error instanceof Error ? error.message : String(error);
    }

    if (!record) {
      const error = appRecordError ?? 'Failed to create or refresh Cloudflare custom hostname';
      try {
        await orgStub.updateWorkerScriptCustomDomain(script.script_name, {
          hostname,
          expected_hostname: hostname,
          cf_hostname_id: null,
          status: null,
          ssl_status: null,
          error,
          updated_at: Date.now(),
        });
      } catch (updateError) {
        console.error("Custom domain refresh status update failed", updateError);
      }
      result.failed += 1;
      result.apps.push({
        script_name: script.script_name,
        hostname,
        action: 'failed',
        cf_hostname_id: null,
        status: null,
        ssl_status: null,
        error,
      });
      continue;
    }

    try {
      const updated = await orgStub.updateWorkerScriptCustomDomain(script.script_name, {
        hostname,
        expected_hostname: hostname,
        cf_hostname_id: record.id,
        status: record.status,
        ssl_status: record.ssl.status,
        error: null,
        updated_at: Date.now(),
      });
      if (!updated || updated.custom_domain_error) throw new Error(updated?.custom_domain_error ?? "App not found");
      result.refreshed += 1;
      result.apps.push({
        script_name: script.script_name,
        hostname,
        action: 'refreshed',
        cf_hostname_id: record.id,
        status: record.status,
        ssl_status: record.ssl.status,
        error: null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        await orgStub.updateWorkerScriptCustomDomain(script.script_name, {
          hostname,
          expected_hostname: hostname,
          error: message,
          updated_at: Date.now(),
        });
      } catch (updateError) {
        console.error("Custom domain refresh status update failed", updateError);
      }
      result.failed += 1;
      result.apps.push({
        script_name: script.script_name,
        hostname,
        action: 'failed',
        cf_hostname_id: script.custom_domain_cf_hostname_id,
        status: script.custom_domain_status,
        ssl_status: script.custom_domain_ssl_status,
        error: message,
      });
    }
  }

  return result;
}
