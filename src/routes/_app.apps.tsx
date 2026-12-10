import { staleScopeResponse } from "@/lib/settings-scope";
import { Suspense } from 'react';
import { Await, useLoaderData } from 'react-router';
import type { Route } from './+types/_app.apps';
import { requireAuthContext } from '@/lib/auth.server';
import { getEnv, type CloudflareEnv } from '@/lib/cloudflare.server';
import { type AuthEnv } from '@/lib/auth-helpers';
import {
  setWorkerScriptPublic,
  deleteWorkerScript,
  getWorkerScript,
} from '@/lib/auth-do';
import { deleteDeployedAppRuntime } from '@/lib/deployed-app-delete.server';
import * as chatDO from '@/lib/chat-do.server';
import { refreshWorkerScriptCustomDomainStates } from '@/lib/custom-domain.server';
import { getAppUrlContext } from '@/lib/app-url.server';
import { loadUserProfileSummaries } from '@/lib/user-profiles.server';
import AppsClient from '@/components/pages/apps/apps-client';
import { AppsLoadingSkeleton } from '@/components/pages/apps/apps-loading';
import { NoWorkspacesError } from '@/components/no-workspaces-error';
import type { AppUsageSummary, WorkerScriptWithCreator } from '@/types';
import {
  queryDynamicAppUsage,
  type DynamicAppUsageSummary,
} from '../../workers/main/src/dynamic-usage-analytics';
import { orgBillingToQuotaTier } from '../../workers/main/src/dynamic-worker-registry';
import { waitForAppPublicAccessRevocation } from '../../workers/main/src/app-public-access';

function resolveAppUsageDataset(env: CloudflareEnv): string | null {
  const ns = env.CF_DISPATCH_NAMESPACE?.trim().toLowerCase();
  if (ns === 'chiridion-platform') return 'chiridion_app_usage_prod';
  if (ns === 'chiridion-platform-staging') return 'chiridion_app_usage_staging';
  if (ns === 'chiridion-platform-evals') return 'chiridion_app_usage_evals';
  return null;
}

async function loadOrgAppUsageMap(
  env: CloudflareEnv,
  orgId: string,
): Promise<Map<string, AppUsageSummary>> {
  const dataset = resolveAppUsageDataset(env);
  if (!dataset || !env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
    return new Map();
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const rows = await Promise.race<DynamicAppUsageSummary[]>([
      queryDynamicAppUsage(
        {
          accountId: env.CF_ACCOUNT_ID,
          apiToken: env.CF_API_TOKEN,
          dataset,
        },
        {
          orgId,
          windowHours: 24,
          limit: 200,
        },
      ),
      new Promise<DynamicAppUsageSummary[]>((resolve) => {
        timeoutId = setTimeout(() => resolve([]), 2500);
      }),
    ]);
    const usageMap = new Map<string, AppUsageSummary>();
    for (const row of rows) {
      if (!row.dispatchScriptName) continue;
      usageMap.set(row.dispatchScriptName, {
        quotaTier: row.quotaTier,
        maxDbSizeBytes: row.maxDbSizeBytes,
        quotaTrips: row.quotaTrips,
        rowsRead: row.rowsRead,
        rowsWritten: row.rowsWritten,
      });
    }
    return usageMap;
  } catch (error) {
    console.warn('[apps] Failed to load app usage telemetry:', error);
    return new Map();
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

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

export function meta() {
  return [
    { title: 'Apps - camelAI' },
    { name: 'description', content: 'Your deployed applications' },
  ];
}

export async function action({ request, context }: Route.ActionArgs) {
  const authContext = await requireAuthContext(request, context);
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);

  const formData = await request.formData();
  const stale = staleScopeResponse(formData, { orgId: authContext.currentOrg.id, workspaceId: authContext.currentWorkspace?.id });
  if (stale) return stale;
  const intent = formData.get('intent');

  if (intent === 'setAppPublic') {
    const scriptName = formData.get('scriptName') as string;
    const isPublic = formData.get('isPublic') === 'true';
    const threadId = formData.get('threadId') as string | null;

    if (!scriptName) {
      return { error: 'Script name is required' };
    }

    try {
      const script = await getWorkerScript(
        authEnv,
        authContext.currentOrg.id,
        scriptName
      );

      if (!script) {
        return Response.json(
          { error: 'App not found or you do not have permission to update it' },
          { status: 404 },
        );
      }

      const hasFullWorkspaceAccess = Boolean(
        script.workspace_id &&
        authContext.workspaces.some(
          (ws) => ws.id === script.workspace_id && ws.access_level === 'full',
        ),
      );
      if (!hasFullWorkspaceAccess) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }

      const updated = await setWorkerScriptPublic(
        authEnv,
        authContext.currentOrg.id,
        scriptName,
        isPublic,
        authContext.user.id,
        { workspaceId: script.workspace_id, appInstanceId: script.app_instance_id ?? null },
      );

      if (!updated) {
        return Response.json(
          { error: 'App not found or you do not have permission to update it' },
          { status: 404 },
        );
      }

      if (threadId && authContext.currentWorkspace?.id) {
        try {
          const thread = await chatDO.getThread(
            context,
            threadId,
            authContext.currentWorkspace.id,
            { orgId: authContext.currentOrg.id },
          );
          if (thread) {
            await chatDO.setThreadPreviewAppVisibility(context, authContext.currentOrg.id, threadId, scriptName, updated.is_public);
          }
        } catch (err) {
          console.error('Failed to update preview visibility:', err);
        }
      }

      if (!updated.is_public) await waitForAppPublicAccessRevocation();
      return { success: true, isPublic: updated.is_public };
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to update app' };
    }
  }

  if (intent === 'deleteApp') {
    const scriptName = formData.get('scriptName') as string;

    if (!scriptName) {
      return { error: 'Script name is required' };
    }

    try {
      // First, verify the script belongs to the current org (without deleting)
      const script = await getWorkerScript(
        authEnv,
        authContext.currentOrg.id,
        scriptName
      );

      if (!script) {
        console.warn('[deleteApp] Script not found in org database', {
          scriptName,
          orgId: authContext.currentOrg.id,
        });
        return Response.json(
          { error: 'App not found or you do not have permission to delete it' },
          { status: 404 },
        );
      }

      const hasFullWorkspaceAccess = Boolean(
        script.workspace_id &&
        authContext.workspaces.some(
          (ws) => ws.id === script.workspace_id && ws.access_level === 'full',
        ),
      );
      if (!hasFullWorkspaceAccess) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }

      // Remove the served runtime first so a metadata failure can be retried
      // without leaving a public app orphaned.
      await deleteDeployedAppRuntime(env, {
        scriptName,
        orgSlug: authContext.currentOrg.slug,
      });

      // Finally, delete from database and KV index: only the app instance
      // that was checked above, never a replacement registered meanwhile.
      const deleted = await deleteWorkerScript(
        authEnv,
        authContext.currentOrg.id,
        scriptName,
        authContext.user.id,
        script.app_instance_id ?? null,
      );
      if (!deleted) {
        return { error: 'This app changed while it was being deleted. Refresh and try again.' };
      }

      return { success: true };
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to delete app' };
    }
  }

  return { error: 'Unknown action' };
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const authContext = await requireAuthContext(request, context);
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);
  const hostname = getAppUrlContext(env, request);
  const renderedAt = Date.now();

  // Check filter from URL params
  const url = new URL(request.url);
  const filter = url.searchParams.get('filter') || 'this-workspace';

  const workspaceId = authContext.currentWorkspace?.id;
  const appsPromise: Promise<WorkerScriptWithCreator[]> = workspaceId
    ? (async () => {
        const scripts = await authEnv.ORG.get(
          authEnv.ORG.idFromName(authContext.currentOrg.id),
        ).listWorkerScripts();
        const refreshedScripts = await refreshWorkerScriptCustomDomainStates(
          env,
          authContext.currentOrg.id,
          scripts,
          null,
        );

        const accessibleWorkspaceIds = new Set(
          authContext.workspaces
            .filter((ws) => ws.access_level !== 'none')
            .map((ws) => ws.id),
        );
        const filteredScripts = filter === 'all-workspaces'
          ? refreshedScripts.filter((script) =>
              Boolean(script.workspace_id && accessibleWorkspaceIds.has(script.workspace_id)),
            )
          : refreshedScripts.filter((script) => script.workspace_id === workspaceId);

        const [creatorMap, usageMap] = await Promise.all([
          loadUserProfileSummaries(
            authEnv,
            filteredScripts.map((s) => s.created_by),
            { request, preloadedUsers: [authContext.user] },
          ),
          loadOrgAppUsageMap(env, authContext.currentOrg.id),
        ]);

        return filteredScripts.map((script) => {
          const creator = creatorMap.get(script.created_by);
          const dispatchScriptName = `${script.script_name}--${authContext.currentOrg.slug}`;
          const usage = usageMap.get(dispatchScriptName);
          return {
            org_id: authContext.currentOrg.id,
            script_name: script.script_name,
            workspace_id: script.workspace_id,
            created_by: script.created_by,
            created_at: script.created_at,
            updated_at: script.updated_at,
            is_public: script.is_public,
            preview_key: script.preview_key,
            preview_updated_at: script.preview_updated_at,
            preview_status: script.preview_status,
            preview_error: script.preview_error,
            config_path: script.config_path,
            project_id: script.project_id,
            custom_domain_hostname: script.custom_domain_hostname,
            custom_domain_cf_hostname_id: script.custom_domain_cf_hostname_id,
            custom_domain_status: script.custom_domain_status,
            custom_domain_ssl_status: script.custom_domain_ssl_status,
            custom_domain_error: script.custom_domain_error,
            custom_domain_updated_at: script.custom_domain_updated_at,
            creator: creator
              ? {
                  id: creator.id,
                  name: creator.name,
                  email: creator.email,
                  avatar: creator.avatar,
                }
              : undefined,
            usage,
          };
        });
      })().catch((error) => {
        console.error('Failed to load apps:', error);
        return [];
      })
    : Promise.resolve([]);

  const orgQuotaTier = orgBillingToQuotaTier(
    authContext.currentOrg.billing_plan,
    authContext.currentOrg.billing_status,
  );

  return {
    apps: appsPromise,
    orgId: authContext.currentOrg.id,
    orgSlug: authContext.currentOrg.slug,
    orgQuotaTier,
    hostname,
    renderedAt,
    workspaceId,
    orgCustomDomain: null,
  };
}

export default function AppsPage() {
  const {
    apps,
    orgId,
    orgSlug,
    orgQuotaTier,
    hostname,
    renderedAt,
    workspaceId,
    orgCustomDomain,
  } = useLoaderData<typeof loader>();

  if (!workspaceId) {
    return <NoWorkspacesError />;
  }

  return (
    <Suspense fallback={<AppsLoadingSkeleton />}>
      <Await resolve={apps}>
        {(resolvedApps) => (
          <AppsClient
            key={workspaceId}
            scopeWorkspaceId={workspaceId}
            initialApps={resolvedApps}
            orgId={orgId}
            orgSlug={orgSlug}
            orgQuotaTier={orgQuotaTier}
            hostname={hostname}
            initialNow={renderedAt}
            orgCustomDomain={orgCustomDomain}
          />
        )}
      </Await>
    </Suspense>
  );
}

export function HydrateFallback() {
  return <AppsLoadingSkeleton />;
}
