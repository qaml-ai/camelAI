/**
 * Deploy side effects service
 */

import { type Env } from '../types.js';
import type { DeploySideEffectsInfo } from '../cf-api-proxy.js';
import type { AppDeployTarget } from '../direct-dispatch-deploy.js';
import type { ExpectedAppInstance } from '../identity/org-do.js';
import {
  orgBillingToQuotaTier,
  type AppQuotaTier,
} from '../dynamic-worker-registry.js';
import type { AppScreenshotJob } from '../screenshot-queue.js';
import {
  resolveEnvPrefix,
} from '../cf-api-proxy.js';
import { getOrgStub } from '../helpers/stubs.js';
import { recordErrorEvent } from '../observability.js';

export async function assertAppDeployAllowed(
  env: Pick<Env, 'ORG'>,
  { orgId, scriptName, workspaceId }: AppDeployTarget,
): Promise<void> {
  const script = await env.ORG.get(env.ORG.idFromName(orgId)).getWorkerScript(scriptName);
  if (script && script.workspace_id !== workspaceId) {
    throw new Error(
      `Script name "${scriptName}" is already in use by another workspace in this organization. Please choose a different name.`,
    );
  }
}

export async function handleDeploySideEffects(env: Env, info: DeploySideEffectsInfo): Promise<void> {
  const { scriptName, orgId, orgSlug, workspaceId, hostname, threadId, projectId, configPath, commitSha, artifactCacheKey } = info;
  const orgStub = getOrgStub(env, orgId);

  // Register ownership (stores user-facing scriptName in OrgDO)
  let createdBy = 'system:deploy';
  if (threadId) {
    try {
      const thread = await orgStub.getThread(threadId);
      if (thread?.created_by && thread.workspace_id === workspaceId) {
        createdBy = thread.created_by;
      }
    } catch (error) {
      // Attribution only: the deploy stands, but the miss must be countable.
      recordErrorEvent(env, {
        event: 'deploy_side_effect_read_failed',
        component: 'deploy',
        operation: 'getThread',
        status: 'attribution_fallback',
        orgId,
        workspaceId,
        threadId,
        error,
      });
    }
  }

  const script = await orgStub.registerWorkerScript(scriptName, workspaceId, createdBy, configPath, projectId, commitSha, artifactCacheKey);

  let orgQuotaTier: AppQuotaTier | undefined;
  if (info.dynamicBundle && !info.dynamicBundle.quota_tier) {
    // The tier is set only here, and the dispatcher reads a missing tier as
    // `free` (the strictest). A transient OrgDO failure used to silently
    // throttle a Pro/Enterprise app until its next deploy; now the registry
    // keeps its existing tier (refreshAppRegistryAfterDeploy) and the failure
    // is recorded.
    try {
      const org = await orgStub.getInfo();
      if (org?.billing_plan || org?.billing_status) {
        orgQuotaTier = orgBillingToQuotaTier(org.billing_plan, org.billing_status);
      }
    } catch (error) {
      recordErrorEvent(env, {
        event: 'deploy_side_effect_read_failed',
        component: 'deploy',
        operation: 'getInfo',
        status: 'quota_tier_kept',
        orgId,
        workspaceId,
        threadId,
        error,
      });
    }
  }

  const enrichedInfo: DeploySideEffectsInfo =
    orgQuotaTier && info.dynamicBundle && !info.dynamicBundle.quota_tier
      ? { ...info, dynamicBundle: { ...info.dynamicBundle, quota_tier: orgQuotaTier } }
      : info;

  await refreshAppRegistryAfterDeploy(env, enrichedInfo, {
    workspaceId, appInstanceId: script.app_instance_id ?? null,
  });

  // Update preview status
  const envPrefix = resolveEnvPrefix(env.WORKER_BASE_URL, hostname);
  const previewResult = await orgStub.updateWorkerScriptPreview(scriptName, {
    status: 'pending',
    preview_key: null,
    preview_error: null,
    deploy_ts: script.updated_at,
  });

  if (previewResult.stale) return;

  // Queue screenshot
  if (!env.APP_SCREENSHOT_QUEUE) return;

  const jobBase: AppScreenshotJob = {
    script_name: scriptName,
    org_id: orgId,
    org_slug: orgSlug,
    workspace_id: workspaceId,
    deploy_ts: script.updated_at,
    env_prefix: envPrefix,
    // Registration can read visibility while a change is still being written;
    // this row was read after the registry write, which waits for that change.
    is_public: previewResult.script?.is_public ?? script.is_public,
  };

  try {
    const sendOptions = {
      contentType: 'json',
      messageId: `${scriptName}:${script.updated_at}`,
    } as unknown as QueueSendOptions;
    await env.APP_SCREENSHOT_QUEUE.send(jobBase, sendOptions);
  } catch (err) {
    await orgStub.updateWorkerScriptPreview(scriptName, {
      status: 'failed',
      preview_key: null,
      preview_error: String(err),
      deploy_ts: script.updated_at,
    });
  }
}

/**
 * Re-points the dispatcher's KV app registry and the usage guard at the newly
 * uploaded script version. Shared by user deploys and platform re-uploads
 * (the cost-controls backfill), which keep the app's existing visibility.
 */
export async function refreshAppRegistryAfterDeploy(
  env: Env,
  info: DeploySideEffectsInfo,
  expected?: ExpectedAppInstance,
): Promise<void> {
  const { orgId, scriptName, artifactCacheKey, scriptVersion, dynamicBundle } = info;
  await getOrgStub(env, orgId).writeAppRegistryAfterDeploy(scriptName, {
    artifactCacheKey,
    scriptVersion,
    dynamicBundle,
    ...(expected && { expected }),
  });
}
