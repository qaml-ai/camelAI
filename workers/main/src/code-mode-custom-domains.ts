import { normalizeCustomDomainHostname, isValidCustomHostname } from "../../../src/lib/custom-domain-hostname";
import { cleanupDetachedCustomDomain } from "../../../src/lib/custom-domain.server";
import type { OrgDO } from "./auth";
import {
  createOrRefreshCustomHostname,
  findCustomHostnameByHostname,
  getCustomHostnameStatus,
} from "./cf-api-proxy";
import {
  buildCustomDomainDnsCheck,
  getCustomHostnameDnsTarget,
  type CnameLookupResult,
  type CustomDomainDnsCheck,
} from "../../../src/lib/custom-domain-dns";
import {
  getAppCustomDomainDiagnosticState,
  shouldRefreshAppCustomDomainState,
  shouldRetryAppCustomDomainProvisioning,
} from "../../../src/lib/custom-domain-state";

interface CodeModeCustomDomainEnv {
  CF_ZONE_ID?: string;
  CF_API_TOKEN?: string;
  CF_CUSTOM_HOSTNAME_CNAME_TARGET?: string;
  CF_CUSTOM_HOSTNAME_FALLBACK?: string;
}

interface CodeModeCustomDomainOptions {
  env: CodeModeCustomDomainEnv;
  orgStub: DurableObjectStub<OrgDO>;
  workspaceId: string;
  userId?: string;
}

async function resolveCnameViaDoH(hostname: string): Promise<CnameLookupResult> {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=CNAME`;
  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/dns-json" },
    });
    if (!resp.ok) {
      return {
        status: "unavailable",
        error: `DoH query failed with HTTP ${resp.status}`,
        http_status: resp.status,
      };
    }
    const data = await resp.json() as {
      Status?: number;
      Answer?: Array<{ type: number; data: string }>;
    };
    const dnsStatus = data.Status ?? 0;
    const cname = data.Answer?.find((answer) => answer.type === 5);
    if (!cname) {
      if (dnsStatus !== 0 && dnsStatus !== 3) {
        return {
          status: "unavailable",
          error: `DNS resolver returned status ${dnsStatus}`,
          http_status: null,
        };
      }
      return { status: "missing" };
    }
    return { status: "resolved", target: cname.data.replace(/\.$/, "") };
  } catch (error) {
    return {
      status: "unavailable",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export class CodeModeCustomDomains {
  constructor(private readonly options: CodeModeCustomDomainOptions) {}

  async get(): Promise<unknown> {
    const zoneId = this.options.env.CF_ZONE_ID?.trim();
    const apiToken = this.options.env.CF_API_TOKEN?.trim();
    const dnsTarget = getCustomHostnameDnsTarget({
      cnameTarget: this.options.env.CF_CUSTOM_HOSTNAME_CNAME_TARGET,
      fallbackOrigin: this.options.env.CF_CUSTOM_HOSTNAME_FALLBACK,
    });
    const scripts = await this.options.orgStub.listWorkerScriptsByWorkspace(this.options.workspaceId);
    const now = Date.now();
    const apps = [];
    for (const script of scripts) {
      let currentScript = script;
      if (
        zoneId &&
        apiToken &&
        shouldRefreshAppCustomDomainState(script, null, now) &&
        script.custom_domain_hostname
      ) {
        try {
          let record = null;
          if (script.custom_domain_cf_hostname_id) {
            record = await getCustomHostnameStatus(zoneId, apiToken, script.custom_domain_cf_hostname_id);
          }
          if (!record) {
            record = await findCustomHostnameByHostname(zoneId, apiToken, script.custom_domain_hostname);
          }
          if (record) {
            currentScript =
              (await this.options.orgStub.updateWorkerScriptCustomDomain(script.script_name, {
                hostname: script.custom_domain_hostname,
                expected_hostname: script.custom_domain_hostname,
                cf_hostname_id: record.id,
                status: record.status,
                ssl_status: record.ssl.status,
                error: null,
              })) ?? currentScript;
          }
        } catch {
          // Keep cached state if Cloudflare diagnostics are unavailable.
        }
      }
      const appState = getAppCustomDomainDiagnosticState(currentScript, null);
      const dnsChecks = { routing_cname: null as CustomDomainDnsCheck | null };
      if (appState.hostname) {
        dnsChecks.routing_cname = buildCustomDomainDnsCheck({
          queried: appState.hostname,
          expectedTarget: dnsTarget,
          lookup: await resolveCnameViaDoH(appState.hostname),
        });
      }
      apps.push({
        name: script.script_name,
        hostname: appState.hostname,
        cf_hostname_id: appState.cf_hostname_id,
        status: appState.status,
        ssl_status: appState.ssl_status,
        error: appState.error,
        updated_at: appState.updated_at,
        dns_checks: dnsChecks,
      });
    }
    const configuredApps = apps.filter((app) => app.hostname);
    const activeCount = configuredApps.filter(
      (app) => app.status === "active" && app.ssl_status === "active",
    ).length;
    return {
      configured: configuredApps.length > 0,
      dns_target: dnsTarget,
      apps,
      message:
        configuredApps.length === 0
          ? "No exact custom domains configured."
          : `${activeCount}/${configuredApps.length} configured custom domains have active SSL.`,
    };
  }

  async set(args: Record<string, unknown>): Promise<unknown> {
    const appName = typeof args.app_name === "string" ? args.app_name.trim() : "";
    const hostname = typeof args.hostname === "string"
      ? normalizeCustomDomainHostname(args.hostname)
      : "";
    if (!appName) throw new Error("app_name is required");
    if (!hostname) throw new Error("hostname is required");
    const member = this.options.userId
      ? await this.options.orgStub.getMember(this.options.userId)
      : null;
    if (!member || (member.role !== "owner" && member.role !== "admin")) {
      return { success: false, error: "Only org admins can manage custom domains" };
    }
    const script = await this.options.orgStub.getWorkerScript(appName);
    if (!script) return { success: false, error: "App not found" };
    if (script.workspace_id !== this.options.workspaceId) {
      return { success: false, error: `App '${appName}' belongs to a different workspace` };
    }
    if (hostname.endsWith(".camelai.app") || hostname.endsWith(".camelai.dev")) {
      return { success: false, error: "Cannot use camelAI domains as custom domains" };
    }
    if (!isValidCustomHostname(hostname)) {
      return { success: false, error: "Invalid exact hostname. Wildcards are not supported." };
    }
    const zoneId = this.options.env.CF_ZONE_ID?.trim();
    const apiToken = this.options.env.CF_API_TOKEN?.trim();
    if (!zoneId || !apiToken) {
      return { success: false, error: "Cloudflare API not configured" };
    }
    const dnsTarget = getCustomHostnameDnsTarget({
      cnameTarget: this.options.env.CF_CUSTOM_HOSTNAME_CNAME_TARGET,
      fallbackOrigin: this.options.env.CF_CUSTOM_HOSTNAME_FALLBACK,
    });
    const claim = await this.options.orgStub.claimWorkerScriptCustomDomain(appName, hostname);
    if (!claim.ok) return { success: false, error: claim.error };
    let record;
    try {
      record = await createOrRefreshCustomHostname(zoneId, apiToken, hostname);
      if (!record) throw new Error("Failed to create or locate Cloudflare custom hostname");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        if (!script.custom_domain_hostname || script.custom_domain_hostname === hostname) {
          await this.options.orgStub.updateWorkerScriptCustomDomain(appName, {
            hostname, expected_hostname: script.custom_domain_hostname ?? null, error: message,
          });
        }
      } finally {
        await this.options.orgStub.releaseUnassignedCustomDomainClaim(appName, hostname)
          .catch(error => console.error("Failed to release unassigned custom domain", error));
      }
      return { success: false, error: message };
    }
    let assigned;
    try {
      assigned = await this.options.orgStub.assignWorkerScriptCustomDomain(appName, {
        hostname, cf_hostname_id: record.id, status: record.status, ssl_status: record.ssl.status, error: null,
      });
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
    const { script: updated, detached } = assigned;
    await cleanupDetachedCustomDomain(this.options.env, this.options.orgStub, appName, detached, record.id);
    if (!updated || updated.custom_domain_error) return { success: false, error: updated?.custom_domain_error ?? "App not found" };
    return {
      success: true,
      app: appName,
      hostname,
      dns_target: dnsTarget,
      routing_record: `${hostname} CNAME ${dnsTarget}`,
      message: `Custom hostname set for ${appName}. Add ${hostname} CNAME ${dnsTarget}.`,
    };
  }

  async remove(args: Record<string, unknown>): Promise<unknown> {
    const appName = typeof args.app_name === "string" ? args.app_name.trim() : "";
    if (!appName) throw new Error("app_name is required");
    const member = this.options.userId
      ? await this.options.orgStub.getMember(this.options.userId)
      : null;
    if (!member || (member.role !== "owner" && member.role !== "admin")) {
      return { success: false, error: "Only org admins can manage custom domains" };
    }
    const script = await this.options.orgStub.getWorkerScript(appName);
    if (!script?.custom_domain_hostname) {
      return { success: false, error: "No custom domain configured for this app" };
    }
    if (script.workspace_id !== this.options.workspaceId) {
      return { success: false, error: `App '${appName}' belongs to a different workspace` };
    }
    const removedDomain = script.custom_domain_hostname;
    const { detached } = await this.options.orgStub.clearWorkerScriptCustomDomain(appName, {
      hostname: removedDomain, workspaceId: this.options.workspaceId, appInstanceId: script.app_instance_id ?? null,
    });
    await cleanupDetachedCustomDomain(this.options.env, this.options.orgStub, appName, detached);
    return {
      success: true,
      app: appName,
      removed_domain: removedDomain,
      message: `Custom domain ${removedDomain} removed from ${appName}.`,
    };
  }

  async retryHostnames(): Promise<unknown> {
    const member = this.options.userId
      ? await this.options.orgStub.getMember(this.options.userId)
      : null;
    if (!member || (member.role !== "owner" && member.role !== "admin")) {
      return { success: false, error: "Only org admins can retry hostname provisioning" };
    }
    const zoneId = this.options.env.CF_ZONE_ID?.trim();
    const apiToken = this.options.env.CF_API_TOKEN?.trim();
    if (!zoneId || !apiToken) {
      return { success: false, error: "Cloudflare API not configured" };
    }
    const scripts = await this.options.orgStub.listWorkerScriptsByWorkspace(this.options.workspaceId);
    const scriptsToSync = scripts.filter((script) =>
      shouldRetryAppCustomDomainProvisioning(script, null),
    );
    let succeeded = 0;
    const errors: Array<{ app: string; error: string }> = [];
    for (const script of scriptsToSync) {
      if (!script.custom_domain_hostname) continue;
      try {
        const claim = await this.options.orgStub.claimWorkerScriptCustomDomain(script.script_name, script.custom_domain_hostname);
        if (!claim.ok) throw new Error(claim.error);
        const result = await createOrRefreshCustomHostname(zoneId, apiToken, script.custom_domain_hostname);
        if (result) {
          const updated = await this.options.orgStub.updateWorkerScriptCustomDomain(script.script_name, {
            hostname: script.custom_domain_hostname,
            expected_hostname: script.custom_domain_hostname,
            cf_hostname_id: result.id,
            status: result.status,
            ssl_status: result.ssl.status,
            error: null,
          });
          if (!updated || updated.custom_domain_error) throw new Error(updated?.custom_domain_error ?? "App not found");
          succeeded++;
        } else {
          const error = "Failed to create or locate Cloudflare hostname";
          await this.options.orgStub.updateWorkerScriptCustomDomain(script.script_name, {
            hostname: script.custom_domain_hostname,
            expected_hostname: script.custom_domain_hostname,
            cf_hostname_id: null,
            status: null,
            ssl_status: null,
            error,
          });
          errors.push({ app: script.script_name, error });
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        try {
          await this.options.orgStub.updateWorkerScriptCustomDomain(script.script_name, {
            hostname: script.custom_domain_hostname, expected_hostname: script.custom_domain_hostname, error,
          });
        } catch (updateError) {
          console.error("Custom hostname retry status update failed", updateError);
        }
        errors.push({ app: script.script_name, error });
      }
    }
    return {
      success: true,
      retried: scriptsToSync.length,
      succeeded,
      errors: errors.length ? errors : undefined,
      message:
        scriptsToSync.length === 0
          ? "No apps need hostname retry; all are either active or still provisioning normally."
          : `Retried ${scriptsToSync.length} app(s): ${succeeded} succeeded${errors.length ? `, ${errors.length} failed` : ""}.`,
    };
  }
}
