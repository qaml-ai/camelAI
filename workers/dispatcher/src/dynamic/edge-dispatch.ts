/**
 * Stateless edge dispatcher for hosted Dynamic Workers.
 *
 * Serves static assets directly from edge Cache API -> AssetsVirtualBinding (R2)
 * with ZERO DO invocations, and runs stateless HTTP requests directly inside
 * `env.USER_APP_LOADER` isolates on `chiridion-dispatcher`.
 */

import { appStorageInstanceId } from '../../../main/src/dynamic-worker-registry';
import type { OrgDO } from '../../../main/src/auth';
import type { DynamicServiceBroker } from '../../../main/src/dynamic-service-broker';
import { PlatformEdgeCache } from '../../../main/src/platform-edge-cache';
import type { UserAppCostControlsEnv } from '../../../main/src/user-app-cost-controls-policy';
import type { WorkerAccessInfo } from '../access-control';
import {
  isDynamicLogsTailEnabled,
  loadDynamicBundleRecord,
  loadDynamicEnvOverlay,
  loadDynamicUserWorker,
  type DynamicRuntimeExports,
} from './bundle-store';
import { dynamicWorkerCpuMs } from './cpu-policy';
import { emitAppUsageMetric, isQuotaExceededError, observedQuotaLimitsForTier, quotaLimitsForTier, resolveAppQuotaTier, type AppTierQuotaEnv } from './quota-policy';

export interface EdgeDispatchEnv extends AppTierQuotaEnv, UserAppCostControlsEnv {
  APP_KV?: KVNamespace;
  R2_BUCKET?: R2Bucket;
  ORG?: DurableObjectNamespace<OrgDO>;
  USER_APP_LOADER?: WorkerLoader;
  APP_USAGE_AE?: AnalyticsEngineDataset;
  ERROR_ANALYTICS?: AnalyticsEngineDataset;
  MAIN_APP_BROKER?: Service<DynamicServiceBroker>;
  MAIN_APP_URL?: string;
  MIGRATION_HMAC_SECRET?: string;
  TOKEN_SIGNING_SECRET?: string;
}

const STATIC_ASSET_PATHS = new Set([
  '/favicon.ico',
  '/favicon.svg',
  '/favicon-16x16.png',
  '/favicon-32x32.png',
  '/apple-touch-icon.png',
  '/android-chrome-192x192.png',
  '/android-chrome-512x512.png',
  '/site.webmanifest',
  '/robots.txt',
]);

function hasStaticExtension(pathname: string): boolean {
  const slash = pathname.lastIndexOf('/');
  const lastSegment = slash === -1 ? pathname : pathname.slice(slash + 1);
  return /\.[A-Za-z0-9]{1,16}$/.test(lastSegment);
}

export function shouldTryEdgeStaticAsset(request: Request, url: URL): boolean {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  // React Router single-fetch responses belong to the app, including under /assets/.
  if (url.pathname.endsWith('.data')) return false;
  return (
    url.pathname.startsWith('/assets/') ||
    STATIC_ASSET_PATHS.has(url.pathname) ||
    hasStaticExtension(url.pathname)
  );
}

async function tryServeEdgeStaticAsset(
  request: Request,
  url: URL,
  dispatchScriptName: string,
  accessInfo: WorkerAccessInfo,
  exports: DynamicRuntimeExports,
  secret: string | undefined,
): Promise<Response | null> {
  if (!shouldTryEdgeStaticAsset(request, url)) return null;
  if (!exports.AssetsVirtualBinding) return null;

  // Only a holder of the secret can address this URL to write it. Signing the
  // body as well would require buffering every streamed asset hit. The app
  // instance is part of the key: a replacement app under the same name with an
  // identical bundle must not be served its predecessor's cached assets.
  const edge = await PlatformEdgeCache.open(secret);
  const instance = accessInfo.app_instance_id ?? 'legacy';
  const cacheKey = edge ? new Request(
    await edge.url('asset', `${encodeURIComponent(dispatchScriptName)}/${instance}/${accessInfo.bundle_sha ?? 'v0'}${url.pathname}`),
    { method: 'GET' },
  ) : null;
  if (edge && cacheKey) {
    try {
      const hit = await edge.cache.match(cacheKey);
      if (hit) {
        return request.method === 'HEAD'
          ? new Response(null, { status: hit.status, headers: hit.headers })
          : hit;
      }
    } catch {
      // Fall through to the asset binding on a cache read failure.
    }
  }

  const binding = exports.AssetsVirtualBinding({
    props: { appId: dispatchScriptName, retryTransientRead: true },
  }) as { fetch?: (req: Request) => Promise<Response> } | undefined;
  if (!binding || typeof binding.fetch !== 'function') return null;

  const response = await binding.fetch(request);
  if (response.status !== 404) {
    if (edge && cacheKey && response.ok && request.method === 'GET') {
      try {
        await edge.cache.put(cacheKey, response.clone());
      } catch {
        // Best-effort cache fill.
      }
    }
    return response;
  }

  return null;
}

export async function dispatchDynamicWorkerEdge(input: {
  request: Request;
  env: EdgeDispatchEnv;
  ctx: ExecutionContext;
  exports: DynamicRuntimeExports;
  dispatchScriptName: string;
  accessInfo: WorkerAccessInfo;
}): Promise<Response> {
  const { request, env, ctx, exports, dispatchScriptName, accessInfo } = input;
  const startedAt = Date.now();
  const url = new URL(request.url);
  const quotaTier = resolveAppQuotaTier(accessInfo.quota_tier, env, dispatchScriptName, accessInfo.org_slug);

  // Fast path: serve static assets directly from edge Cache API -> R2
  // without booting the Dynamic Worker isolate or touching any DO.
  if (accessInfo.has_assets !== false) {
    const assetResponse = await tryServeEdgeStaticAsset(
      request,
      url,
      dispatchScriptName,
      accessInfo,
      exports,
      env.TOKEN_SIGNING_SECRET,
    );
    if (assetResponse) {
      emitAppUsageMetric(env.APP_USAGE_AE, {
        dispatchScriptName,
        orgId: accessInfo.org_id,
        eventKind: 'asset',
        quotaTier,
        durationMs: Date.now() - startedAt,
      });
      return assetResponse;
    }
  }

  if (!env.USER_APP_LOADER) {
    throw new Error('USER_APP_LOADER binding is not configured on dispatcher');
  }
  if (!accessInfo.bundle_r2_key) {
    throw new Error(`Worker not found: missing bundle_r2_key for ${dispatchScriptName}`);
  }

  const record = await loadDynamicBundleRecord(env, accessInfo.bundle_r2_key);
  if (!record) {
    throw new Error(`Worker not found: bundle missing in R2 for ${dispatchScriptName}`);
  }

  const storageInstanceId = appStorageInstanceId(accessInfo);
  const [{ vars, envHash }, enableLogsTail] = await Promise.all([
    loadDynamicEnvOverlay(env, record, accessInfo.env_version, accessInfo.app_instance_id ?? null),
    isDynamicLogsTailEnabled(env, record),
  ]);

  const worker = loadDynamicUserWorker({
    loader: env.USER_APP_LOADER,
    observability: env,
    appInstanceId: storageInstanceId,
    record,
    exports,
    managedOverlay: vars,
    envHash,
    quotaTier,
    cpuMs: dynamicWorkerCpuMs(env, dispatchScriptName),
    quotaLimits: quotaLimitsForTier(quotaTier, env),
    observedQuotaLimits: observedQuotaLimitsForTier(quotaTier, env, dispatchScriptName, accessInfo.org_slug),
    preferBroker: Boolean(env.MAIN_APP_BROKER),
    enableLogsTail,
  });

  let response: Response;
  try {
    response = await worker.getEntrypoint().fetch(request);
  } catch (error) {
    if (isQuotaExceededError(error)) {
      return new Response(error.message, {
        status: 429,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-CamelAI-Quota-Exceeded': 'runtime_trip' },
      });
    }
    throw error;
  }

  const metricEmit = Promise.resolve().then(() => {
    emitAppUsageMetric(env.APP_USAGE_AE, {
      dispatchScriptName,
      orgId: accessInfo.org_id,
      eventKind: 'http',
      quotaTier,
      durationMs: Date.now() - startedAt,
    });
  });
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(metricEmit);
  }
  return response;
}
