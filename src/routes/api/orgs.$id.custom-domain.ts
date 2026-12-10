import { normalizeCustomDomainHostname, isValidCustomHostname } from '@/lib/custom-domain-hostname';
import type { Route } from './+types/orgs.$id.custom-domain';
import { requirePathOrgSession } from '@/lib/auth.server';
import { getEnv, type CloudflareEnv } from '@/lib/cloudflare.server';
import type { AuthEnv } from '@/lib/auth-helpers';
import { getWorkerScript, listUserWorkspaces } from '@/lib/auth-do';
import { cleanupDetachedCustomDomain } from '@/lib/custom-domain.server';
import { createOrRefreshCustomHostname } from '../../../workers/main/src/cf-api-proxy';

function getAuthEnv(env: CloudflareEnv): AuthEnv {
  return {
    USER: env.USER as AuthEnv['USER'],
    ORG: env.ORG as AuthEnv['ORG'],
    WORKSPACE: env.WORKSPACE as AuthEnv['WORKSPACE'],
    SESSIONS: env.SESSIONS,
    EMAIL_TO_USER: env.EMAIL_TO_USER,
    APP_KV: env.APP_KV,
    TOKEN_SIGNING_SECRET: env.TOKEN_SIGNING_SECRET,
  };
}

// GET - Return exact custom domains configured on the org's apps.
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);
  const orgId = params.id;

  const session = await requirePathOrgSession(request, context, orgId);
  const orgStub = authEnv.ORG.get(authEnv.ORG.idFromName(orgId));
  const scripts = await orgStub.listWorkerScripts();
  const accessibleWorkspaceIds = new Set(
    (await listUserWorkspaces(authEnv, session.user_id, orgId))
      .filter((ws) => ws.access_level !== 'none')
      .map((ws) => ws.id),
  );
  return Response.json({
    domains: scripts
      .filter((script) =>
        Boolean(
          script.custom_domain_hostname &&
            script.workspace_id &&
            accessibleWorkspaceIds.has(script.workspace_id),
        ),
      )
      .map((script) => ({
        script_name: script.script_name,
        hostname: script.custom_domain_hostname,
        status: script.custom_domain_status,
        ssl_status: script.custom_domain_ssl_status,
        error: script.custom_domain_error,
      })),
  });
}

// POST - set or remove an exact custom hostname for one app.
export async function action({ request, params, context }: Route.ActionArgs) {
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);
  const orgId = params.id;

  await requirePathOrgSession(request, context, orgId, "admin");
  const formData = await request.formData();
  const intent = String(formData.get('intent') ?? '');
  const scriptName = String(formData.get('scriptName') ?? '').trim();
  if (!scriptName) {
    return Response.json({ error: 'App is required' }, { status: 400 });
  }

  const script = await getWorkerScript(authEnv, orgId, scriptName);
  if (!script) {
    return Response.json({ error: 'App not found' }, { status: 404 });
  }

  const orgStub = authEnv.ORG.get(authEnv.ORG.idFromName(orgId));
  const zoneId = env.CF_ZONE_ID?.trim();
  const apiToken = env.CF_API_TOKEN?.trim();

  if (intent === 'set') {
    const hostname = normalizeCustomDomainHostname(String(formData.get('hostname') ?? formData.get('domain') ?? ''));
    if (!isValidCustomHostname(hostname)) {
      return Response.json(
        { error: 'Enter one exact hostname, like example.com or app.example.com. Wildcards are not supported.' },
        { status: 400 }
      );
    }

    if (!zoneId || !apiToken) {
      return Response.json({ error: 'Cloudflare API is not configured' }, { status: 500 });
    }

    const claim = await orgStub.claimWorkerScriptCustomDomain(scriptName, hostname);
    if (!claim.ok) {
      const status = { not_found: 404, invalid: 400, assigned_in_org: 409, plan_limit: 403, taken: 409, pending_removal: 409 }[claim.code];
      return Response.json({ error: claim.error }, { status });
    }

    let record;
    try {
      record = await createOrRefreshCustomHostname(zoneId, apiToken, hostname);
      if (!record) throw new Error('Failed to create or locate Cloudflare custom hostname');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to set custom domain';
      try {
        if (!script.custom_domain_hostname || script.custom_domain_hostname === hostname) {
          await orgStub.updateWorkerScriptCustomDomain(scriptName, {
            hostname, expected_hostname: script.custom_domain_hostname ?? null, error: message, updated_at: Date.now(),
          });
        }
      } finally {
        await orgStub.releaseUnassignedCustomDomainClaim(scriptName, hostname)
          .catch(error => console.error('Failed to release unassigned custom domain', error));
      }
      return Response.json({ error: message }, { status: 502 });
    }
    let assigned;
    try {
      assigned = await orgStub.assignWorkerScriptCustomDomain(scriptName, {
        hostname, cf_hostname_id: record.id, status: record.status, ssl_status: record.ssl.status,
        error: null, updated_at: Date.now(),
      });
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : 'Failed to set custom domain' }, { status: 409 });
    }
    const { script: updated, detached } = assigned;
    await cleanupDetachedCustomDomain(env, orgStub, scriptName, detached, record.id);
    if (updated?.custom_domain_error) return Response.json({ error: updated.custom_domain_error }, { status: 409 });
    if (!updated) return Response.json({ error: 'App not found' }, { status: 404 });
    return Response.json({ success: true, app: updated });
  }

  if (intent === 'remove') {
    const { detached } = await orgStub.clearWorkerScriptCustomDomain(scriptName, {
      hostname: script.custom_domain_hostname ?? null, workspaceId: script.workspace_id, appInstanceId: script.app_instance_id ?? null,
    });
    await cleanupDetachedCustomDomain(env, orgStub, scriptName, detached);
    return Response.json({ success: true });
  }

  return Response.json({ error: 'Unknown intent' }, { status: 400 });
}
