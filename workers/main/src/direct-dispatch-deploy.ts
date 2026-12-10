import {
  mapVirtualizedBindings,
  validateBindings,
  type DeploySideEffectsInfo,
  type WorkerBinding,
} from "./cf-api-proxy.js";
import { connectionsBindingEnabled, type ConnectionsBindingEnv } from "../../../src/lib/connections-binding.js";
import {
  normalizeSelfhostAssetPath,
  selfhostAssetObjectKey,
  selfhostAssetsKey,
  type SelfhostAssetsRecord,
} from "./selfhost-assets-registry.js";
import {
  selfhostWorkerKey,
  type SelfhostWorkerModule,
  type SelfhostWorkerRecord,
} from "./selfhost-worker-registry.js";
import {
  dynamicBundleObjectKey,
  extractHasAssetsBinding,
  extractHasCodemodeLoaderBinding,
  extractLocalDoBindings,
  findWrapperModuleCollision,
  HOSTED_WRAPPER_MODULE,
  SELFHOST_WRAPPER_MODULE,
  type DynamicWorkerBundleRecord,
  type DynamicWorkerRegistryFields,
} from "./dynamic-worker-registry.js";
import {
  userAppCostControlsConfig,
  userAppCostControlsForScript,
  type UserAppCostControlsEnv,
} from "./user-app-cost-controls.js";

const DIRECT_DEPLOY_WRITE_CONCURRENCY = 16;
const CLOUDFLARE_STATIC_ASSET_MAX_BYTES = 25 * 1024 * 1024;

// Assets are streamed through the deploy in bounded batches so peak isolate
// memory stays flat regardless of how many (or how large) a project's static
// assets are. Only this many asset payloads are ever materialized at once for
// hashing or R2 rollback writes. The Durable Object isolate cap is 128 MB, and
// an asset-heavy build (game textures/models, media) would otherwise exceed it
// if every asset were read up front (see collectWorkerBundleFromSandbox).
const DIRECT_DEPLOY_ASSET_BATCH_SIZE = 8;

export interface DirectDispatchDeployEnv extends UserAppCostControlsEnv, ConnectionsBindingEnv {
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  CF_DISPATCH_NAMESPACE?: string;
  CF_WORKER_NAME?: string;
  TAIL_WORKER_NAME?: string;
  APP_KV?: KVNamespace;
  APP_DB?: D1Database;
  R2_BUCKET?: R2Bucket;
}

export interface DirectDispatchDeployIdentity {
  orgId: string;
  orgSlug: string;
  workspaceId: string;
  userId?: string;
  threadId?: string;
  projectId?: string;
}

export interface DirectWorkerMetadata {
  main_module: string;
  bindings?: WorkerBinding[];
  compatibility_date?: string;
  compatibility_flags?: string[];
  config_path?: string;
  [key: string]: unknown;
}

/**
 * A deploy asset the pipeline reads on demand rather than buffering up front.
 * `read()` fetches the bytes from wherever they live (build sandbox, R2), so an
 * asset-heavy project never materializes every asset in the isolate at once.
 * `size` is the listed byte length; the actual bytes are only touched inside a
 * bounded batch (fingerprint, R2 rollback write, or native upload).
 */
export interface DirectDeployAsset {
  path: string;
  contentType?: string;
  size: number;
  read(): Promise<Uint8Array>;
}

export interface DirectWorkerModule {
  name: string;
  contentType: string;
  content: string | Uint8Array | ArrayBuffer;
}

export interface DirectDispatchDeployRequest {
  scriptName: string;
  hostname: string;
  identity: DirectDispatchDeployIdentity;
  metadata: DirectWorkerMetadata;
  modules: DirectWorkerModule[];
  assets?: DirectDeployAsset[];
  commitSha?: string;
}

export interface DirectDispatchDeployResult {
  success: boolean;
  scriptName: string;
  dispatchScriptName: string;
  status: number;
  timings?: DirectDispatchDeployTimings;
  result?: unknown;
  error?: string;
  warnings?: string[];
  skippedAssets?: DirectDeploySkippedAsset[];
  sideEffects: DeploySideEffectsInfo;
}

export interface DirectDeploySkippedAsset {
  path: string;
  size: number;
  limit: number;
  reason: "asset_too_large";
}

export interface DirectDispatchDeployTimings {
  totalMs: number;
  prepareAssetsMs: number;
  nativeAssetsMs: number;
  storeAssetsMs: number;
  migrationsMs: number;
  artifactCacheMs: number;
  cloudflareUploadMs: number;
  publishAssetsRecordMs: number;
  moduleCount: number;
  assetCount: number;
  moduleBytes: number;
  assetBytes: number;
}

export interface DirectDeployRollbackRequest {
  artifactCacheKey: string;
  hostname: string;
  expected: {
    orgId: string;
    orgSlug: string;
    workspaceId: string;
    scriptName: string;
  };
  threadId?: string;
}

export interface DirectDeployArtifactCacheRecord {
  schemaVersion: 1;
  createdAt: string;
  scriptName: string;
  dispatchScriptName: string;
  identity: DirectDispatchDeployIdentity;
  metadata: DirectWorkerMetadata;
  modules: Array<{ name: string; contentType: string; contentBase64: string }>;
  assetsRecord: SelfhostAssetsRecord | null;
}

type PreparedDeployArtifactCache = {
  key: string;
  record: Promise<DirectDeployArtifactCacheRecord>;
};

export interface AppDeployTarget {
  orgId: string;
  scriptName: string;
  workspaceId: string;
}

export interface DirectDispatchDeployOptions {
  assertDeployAllowed: (target: AppDeployTarget) => Promise<void>;
  fetcher?: typeof fetch;
  onDeploySideEffects?: (info: DeploySideEffectsInfo) => Promise<void>;
}

export async function deployWorkerModulesDirect(
  env: DirectDispatchDeployEnv,
  request: DirectDispatchDeployRequest,
  options: DirectDispatchDeployOptions,
): Promise<DirectDispatchDeployResult> {
  const startedAt = Date.now();
  const selfhostPublishingMode = isSelfhostDirectPublishingMode(env);
  const requestedAssets = request.assets ?? [];
  const skippedAssets: DirectDeploySkippedAsset[] = selfhostPublishingMode
    ? []
    : requestedAssets
        .filter((asset) => asset.size > CLOUDFLARE_STATIC_ASSET_MAX_BYTES)
        .map((asset) => ({
          path: asset.path,
          size: asset.size,
          limit: CLOUDFLARE_STATIC_ASSET_MAX_BYTES,
          reason: "asset_too_large",
        }));
  const deployableAssets = selfhostPublishingMode
    ? requestedAssets
    : requestedAssets.filter((asset) => asset.size <= CLOUDFLARE_STATIC_ASSET_MAX_BYTES);
  const warnings = skippedAssets.map((asset) =>
    `Skipped static asset ${JSON.stringify(asset.path)} (${formatMiB(asset.size)} MiB, ${asset.size} bytes): ` +
    `Cloudflare Workers allows at most 25 MiB per asset. The deployed app will return 404 for this file.`
  );
  const collision = findWrapperModuleCollision(
    selfhostPublishingMode ? SELFHOST_WRAPPER_MODULE : HOSTED_WRAPPER_MODULE,
    request.metadata.main_module,
    request.modules.map((module) => module.name),
  );
  if (collision !== undefined) {
    throw new Error(`Module name "${collision}" is reserved by the platform. Rename it.`);
  }
  if (!request.modules.some((module) => module.name === request.metadata.main_module)) {
    throw new Error(`Direct deploy bundle is missing main module: ${request.metadata.main_module}`);
  }

  const bindings = request.metadata.bindings ?? [];
  // Self-host service bindings are rewritten by name below, so a stored
  // entrypoint is ignored (apps from the retired starter declare CAMELAI with
  // one); props would carry another scope and are refused.
  if (selfhostPublishingMode) {
    const override = bindings.find(binding => binding.type === "service" && "props" in binding);
    if (override) {
      throw new Error(`Service binding "${override.name}" cannot set props. Remove them from wrangler.jsonc.`);
    }
  }
  const validation = validateBindings(bindings);
  if (!validation.valid) {
    const forbiddenList = validation.forbiddenBindings.map((binding) => `${binding.name} (${binding.type})`).join(", ");
    throw new Error(`Deploy blocked: forbidden bindings: ${forbiddenList}`);
  }

  // A different workspace can still claim a brand-new name after this check.
  // registerWorkerScript rejects that race after the live writes.
  await options.assertDeployAllowed({
    orgId: request.identity.orgId,
    scriptName: request.scriptName,
    workspaceId: request.identity.workspaceId,
  });

  const dispatchScriptName = `${request.scriptName}--${request.identity.orgSlug}`;
  const baseTimings: DirectDispatchDeployTimings = {
    totalMs: 0,
    prepareAssetsMs: 0,
    nativeAssetsMs: 0,
    storeAssetsMs: 0,
    migrationsMs: 0,
    artifactCacheMs: 0,
    cloudflareUploadMs: 0,
    publishAssetsRecordMs: 0,
    moduleCount: request.modules.length,
    assetCount: deployableAssets.length,
    moduleBytes: request.modules.reduce((sum, module) => sum + contentBytes(module.content).byteLength, 0),
    assetBytes: deployableAssets.reduce((sum, asset) => sum + asset.size, 0),
  };
  if (selfhostPublishingMode) {
    return deploySelfhostWorkerModulesDirect(
      env,
      request,
      dispatchScriptName,
      deployableAssets,
      warnings,
      baseTimings,
      startedAt,
      options,
    );
  }
  const result = await deployDynamicWorkerModulesDirect(
    env,
    request,
    dispatchScriptName,
    deployableAssets,
    warnings,
    baseTimings,
    startedAt,
    options,
  );
  return { ...result, ...(skippedAssets.length > 0 ? { skippedAssets } : {}) };
}

function isSelfhostDirectPublishingMode(env: DirectDispatchDeployEnv): boolean {
  const accountId = env.CF_ACCOUNT_ID?.trim().toLowerCase();
  const namespace = env.CF_DISPATCH_NAMESPACE?.trim().toLowerCase();
  return accountId === "selfhost" || namespace === "selfhost";
}

function selfhostModuleType(
  module: DirectWorkerModule,
  metadata: DirectWorkerMetadata,
): SelfhostWorkerModule["type"] {
  const binding = metadata.bindings?.find((candidate) => {
    const part = typeof candidate.part === "string" ? candidate.part : null;
    return part === module.name || (!part && candidate.name === module.name);
  });
  if (binding?.type === "wasm_module") return "wasm";
  if (binding?.type === "data_blob") return "data";
  if (binding?.type === "text_blob") return "text";

  const lowerName = module.name.toLowerCase();
  const lowerType = module.contentType.toLowerCase();
  if (lowerName.endsWith(".wasm") || lowerType.includes("application/wasm")) {
    return "wasm";
  }
  if (
    lowerType.startsWith("text/") &&
    !lowerName.endsWith(".js") &&
    !lowerName.endsWith(".mjs")
  ) {
    return "text";
  }
  if (lowerType.includes("application/json") && lowerName.endsWith(".json")) {
    return "json";
  }
  return "js";
}

function selfhostWorkerModules(
  modules: DirectWorkerModule[],
  metadata: DirectWorkerMetadata,
): Record<string, SelfhostWorkerModule> {
  return Object.fromEntries(
    modules.map((module) => {
      const type = selfhostModuleType(module, metadata);
      const bytes = contentBytes(module.content);
      const content = type === "data" || type === "wasm"
        ? bytesToBase64(bytes)
        : typeof module.content === "string"
          ? module.content
          : new TextDecoder().decode(bytes);
      return [module.name, { name: module.name, type, content }];
    }),
  );
}

async function deploySelfhostWorkerModulesDirect(
  env: DirectDispatchDeployEnv,
  request: DirectDispatchDeployRequest,
  dispatchScriptName: string,
  deployableAssets: DirectDeployAsset[],
  warnings: string[],
  timings: DirectDispatchDeployTimings,
  startedAt: number,
  options: DirectDispatchDeployOptions,
): Promise<DirectDispatchDeployResult> {
  if (!env.APP_KV) {
    throw new Error("APP_KV is required for self-host app publishing");
  }

  const bindings = normalizedDirectBindings(request.metadata);
  const nativeBindings = bindings.filter(binding =>
    binding.type !== "service" && binding.type !== "worker_loader" && binding.name !== "CAMELRUN"
  );
  // Default services fill unused names. CAMELRUN is reserved even if declared as a native binding.
  const nativeNames = new Set(nativeBindings.map(binding => binding.name));
  const serviceBindings = mapVirtualizedBindings(
    bindings.filter(binding => binding.type === "service"),
    request.identity.workspaceId,
    request.identity.orgId,
    request.identity.userId,
    env.CF_WORKER_NAME?.trim() || "chiridion-app",
    dispatchScriptName,
    { connectionsBindingEnabled: connectionsBindingEnabled(env) },
  );
  const version = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const record: SelfhostWorkerRecord = {
    schemaVersion: 1,
    appId: dispatchScriptName,
    scriptName: request.scriptName,
    dispatchScriptName,
    orgId: request.identity.orgId,
    orgSlug: request.identity.orgSlug,
    workspaceId: request.identity.workspaceId,
    userId: request.identity.userId,
    version,
    createdAt,
    compatibilityDate:
      typeof request.metadata.compatibility_date === "string" &&
      request.metadata.compatibility_date.trim()
        ? request.metadata.compatibility_date.trim()
        : "2026-06-09",
    compatibilityFlags: Array.isArray(request.metadata.compatibility_flags)
      ? request.metadata.compatibility_flags.filter(
          (flag): flag is string => typeof flag === "string",
        )
      : [],
    mainModule: request.metadata.main_module,
    modules: selfhostWorkerModules(request.modules, request.metadata),
    bindings: [...nativeBindings, ...serviceBindings.filter(binding => !nativeNames.has(binding.name))],
  };

  const storeAssetsStartedAt = Date.now();
  const storedAssets = await fingerprintAndStoreSelfhostAssets(
    env,
    dispatchScriptName,
    request,
    deployableAssets,
  );
  timings.assetCount = storedAssets.assetCount;
  timings.assetBytes = storedAssets.assetBytes;
  if (storedAssets.record) {
    await publishDirectAssetsRecord(env, dispatchScriptName, storedAssets.record);
  }
  timings.storeAssetsMs = Date.now() - storeAssetsStartedAt;

  await env.APP_KV.put(selfhostWorkerKey(dispatchScriptName), JSON.stringify(record));

  let artifactCacheKey: string | undefined;
  const artifactCacheStartedAt = Date.now();
  try {
    const preparedArtifactCache = await prepareDeployArtifactCache(env, {
      scriptName: request.scriptName,
      dispatchScriptName,
      identity: request.identity,
      metadata: request.metadata,
      modules: request.modules,
      assetsRecord: storedAssets.record,
    });
    if (preparedArtifactCache) {
      await storePreparedDeployArtifactCache(
        env,
        preparedArtifactCache,
      );
      artifactCacheKey = preparedArtifactCache.key;
    }
  } catch (error) {
    warnings.push(`Deploy artifact cache unavailable: ${errorMessage(error)}`);
  }
  timings.artifactCacheMs = Date.now() - artifactCacheStartedAt;
  timings.totalMs = Date.now() - startedAt;

  const sideEffects: DeploySideEffectsInfo = {
    scriptName: request.scriptName,
    dispatchScriptName,
    orgId: request.identity.orgId,
    orgSlug: request.identity.orgSlug,
    workspaceId: request.identity.workspaceId,
    hostname: request.hostname,
    threadId: request.identity.threadId,
    projectId: request.identity.projectId,
    configPath:
      typeof request.metadata.config_path === "string"
        ? request.metadata.config_path
        : undefined,
    commitSha: request.commitSha,
    artifactCacheKey,
    scriptVersion: version,
  };
  await options.onDeploySideEffects?.(sideEffects);

  return {
    success: true,
    scriptName: request.scriptName,
    dispatchScriptName,
    status: 200,
    timings,
    sideEffects,
    ...(warnings.length > 0 ? { warnings } : {}),
    result: {
      id: dispatchScriptName,
      script_name: dispatchScriptName,
      deployment_id: version,
      source: "selfhost",
    },
  };
}

async function deployDynamicWorkerModulesDirect(
  env: DirectDispatchDeployEnv,
  request: DirectDispatchDeployRequest,
  dispatchScriptName: string,
  deployableAssets: DirectDeployAsset[],
  warnings: string[],
  timings: DirectDispatchDeployTimings,
  startedAt: number,
  options: DirectDispatchDeployOptions,
): Promise<DirectDispatchDeployResult> {
  if (!env.R2_BUCKET) {
    throw new Error("R2_BUCKET is required for Dynamic Worker publishing");
  }
  if (!env.APP_KV) {
    throw new Error("APP_KV is required for Dynamic Worker publishing");
  }

  const workerServiceName = env.CF_WORKER_NAME?.trim() || "chiridion-app";
  const normalizedBindings = normalizedDirectBindings(request.metadata);
  const virtualizedBindings = mapDirectDispatchBindings(
    normalizedBindings,
    request.identity.workspaceId,
    request.identity.orgId,
    request.identity.userId,
    workerServiceName,
    dispatchScriptName,
  ) as Array<Record<string, unknown>>;

  const modules = selfhostWorkerModules(request.modules, request.metadata);
  const doBindings = extractLocalDoBindings(virtualizedBindings);
  const doClasses = [...new Set(Object.values(doBindings))];
  const hasAssets = extractHasAssetsBinding(virtualizedBindings) || deployableAssets.length > 0;
  const hasCodemodeLoader = extractHasCodemodeLoaderBinding(virtualizedBindings);
  const costControls = userAppCostControlsForScript(
    userAppCostControlsConfig(env),
    dispatchScriptName,
  );

  const deterministicFingerprint = JSON.stringify({
    mainModule: request.metadata.main_module,
    compatibilityDate: request.metadata.compatibility_date ?? "2026-07-13",
    compatibilityFlags: request.metadata.compatibility_flags ?? [],
    bindings: virtualizedBindings,
    modules: Object.keys(modules)
      .sort()
      .map((name) => [name, modules[name]!.type, modules[name]!.content]),
  });
  const bundleSha = (await sha256Hex(new TextEncoder().encode(deterministicFingerprint))).slice(0, 16);
  const bundleR2Key = dynamicBundleObjectKey(dispatchScriptName, bundleSha);
  const createdAt = new Date().toISOString();

  const bundleRecord: DynamicWorkerBundleRecord = {
    schemaVersion: 2,
    appId: dispatchScriptName,
    scriptName: request.scriptName,
    dispatchScriptName,
    orgId: request.identity.orgId,
    orgSlug: request.identity.orgSlug,
    workspaceId: request.identity.workspaceId,
    bundleSha,
    createdAt,
    compatibilityDate:
      typeof request.metadata.compatibility_date === "string" &&
      request.metadata.compatibility_date.trim()
        ? request.metadata.compatibility_date.trim()
        : "2026-07-13",
    compatibilityFlags: Array.isArray(request.metadata.compatibility_flags)
      ? request.metadata.compatibility_flags.filter(
          (flag): flag is string => typeof flag === "string",
        )
      : ["nodejs_compat"],
    mainModule: request.metadata.main_module,
    modules,
    bindings: virtualizedBindings,
    doBindings,
    doClasses,
    hasAssets,
    hasCodemodeLoader,
    ...(costControls.cpuMs > 0 ? { cpuMs: costControls.cpuMs } : {}),
  };

  const storeAssetsStartedAt = Date.now();
  const storedAssets = await fingerprintAndStoreSelfhostAssets(
    env,
    dispatchScriptName,
    request,
    deployableAssets,
  );
  timings.assetCount = storedAssets.assetCount;
  timings.assetBytes = storedAssets.assetBytes;
  if (storedAssets.record) {
    await publishDirectAssetsRecord(env, dispatchScriptName, storedAssets.record);
  }
  timings.storeAssetsMs = Date.now() - storeAssetsStartedAt;

  const uploadStartedAt = Date.now();
  await env.R2_BUCKET.put(bundleR2Key, JSON.stringify(bundleRecord), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    customMetadata: {
      type: "dynamic-worker-bundle",
      orgId: request.identity.orgId,
      workspaceId: request.identity.workspaceId,
      scriptName: request.scriptName,
      dispatchScriptName,
      bundleSha,
    },
  });
  timings.cloudflareUploadMs = Date.now() - uploadStartedAt;

  let artifactCacheKey: string | undefined;
  const artifactCacheStartedAt = Date.now();
  try {
    const preparedArtifactCache = await prepareDeployArtifactCache(env, {
      scriptName: request.scriptName,
      dispatchScriptName,
      identity: request.identity,
      metadata: request.metadata,
      modules: request.modules,
      assetsRecord: storedAssets.record,
    });
    if (preparedArtifactCache) {
      await storePreparedDeployArtifactCache(env, preparedArtifactCache);
      artifactCacheKey = preparedArtifactCache.key;
    }
  } catch (error) {
    warnings.push(`Deploy artifact cache unavailable: ${errorMessage(error)}`);
  }
  timings.artifactCacheMs = Date.now() - artifactCacheStartedAt;
  timings.totalMs = Date.now() - startedAt;

  const dynamicBundle: DynamicWorkerRegistryFields = {
    runtime_mode: "dynamic",
    bundle_r2_key: bundleR2Key,
    bundle_sha: bundleSha,
    do_classes: doClasses,
    has_assets: hasAssets,
  };

  const sideEffects: DeploySideEffectsInfo = {
    scriptName: request.scriptName,
    dispatchScriptName,
    orgId: request.identity.orgId,
    orgSlug: request.identity.orgSlug,
    workspaceId: request.identity.workspaceId,
    hostname: request.hostname,
    threadId: request.identity.threadId,
    projectId: request.identity.projectId,
    configPath:
      typeof request.metadata.config_path === "string"
        ? request.metadata.config_path
        : undefined,
    commitSha: request.commitSha,
    artifactCacheKey,
    scriptVersion: bundleSha,
    dynamicBundle,
  };
  await options.onDeploySideEffects?.(sideEffects);

  return {
    success: true,
    scriptName: request.scriptName,
    dispatchScriptName,
    status: 200,
    timings,
    sideEffects,
    ...(warnings.length > 0 ? { warnings } : {}),
    result: {
      id: dispatchScriptName,
      script_name: dispatchScriptName,
      deployment_id: bundleSha,
      bundle_r2_key: bundleR2Key,
      source: "dynamic",
    },
  };
}

function formatMiB(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function mapDirectDispatchBindings(
  bindings: WorkerBinding[],
  workspaceId: string,
  orgId: string,
  userId: string | undefined,
  workerServiceName: string,
  appId: string,
): WorkerBinding[] {
  const assetBindings = bindings.filter((binding) => binding.type === "assets");
  const mapped = mapVirtualizedBindings(
    bindings.filter((binding) => binding.type !== "assets"),
    workspaceId,
    orgId,
    userId,
    workerServiceName,
    appId,
  );
  return [...assetBindings, ...mapped];
}

export async function rollbackWorkerDeployFromArtifactCache(
  env: DirectDispatchDeployEnv,
  request: DirectDeployRollbackRequest,
  options: DirectDispatchDeployOptions,
): Promise<DirectDispatchDeployResult> {
  if (!env.R2_BUCKET) throw new Error("R2_BUCKET is required for direct rollback");

  const artifactCacheKey = request.artifactCacheKey.trim();
  if (!artifactCacheKey) throw new Error("artifactCacheKey is required for direct rollback");
  const { expected } = request;
  const workspacePrefix = `deploy-artifacts/${encodeURIComponent(expected.orgId)}/${encodeURIComponent(expected.workspaceId)}/`;
  if (!artifactCacheKey.startsWith(workspacePrefix)) {
    throw new Error("Deploy artifact cache belongs to a different workspace");
  }
  const object = await env.R2_BUCKET.get(artifactCacheKey);
  if (!object) throw new Error(`Deploy artifact cache not found: ${artifactCacheKey}`);
  const record = validateArtifactCacheRecord(JSON.parse(await object.text()), artifactCacheKey);
  if (record.identity.orgId !== expected.orgId) {
    throw new Error("Deploy artifact cache belongs to a different org");
  }
  if (record.identity.workspaceId !== expected.workspaceId) {
    throw new Error("Deploy artifact cache belongs to a different workspace");
  }
  if (record.scriptName !== expected.scriptName) {
    throw new Error("Deploy artifact cache belongs to a different app");
  }

  const dispatchScriptName = `${expected.scriptName}--${expected.orgSlug}`;
  const replayResult = await deployWorkerModulesDirect(env, {
    scriptName: expected.scriptName,
    hostname: request.hostname,
    identity: {
      ...record.identity,
      orgId: expected.orgId,
      orgSlug: expected.orgSlug,
      workspaceId: expected.workspaceId,
      ...(request.threadId ? { threadId: request.threadId } : {}),
    },
    metadata: record.metadata,
    modules: record.modules.map((mod) => ({
      name: mod.name,
      contentType: mod.contentType,
      content: base64ToBytes(mod.contentBase64),
    })),
    assets: record.assetsRecord
      ? loadDirectAssetsFromRecord(env, dispatchScriptName, record.assetsRecord)
      : [],
  }, {
    ...options,
    onDeploySideEffects: options.onDeploySideEffects
      ? (info) => options.onDeploySideEffects!({ ...info, artifactCacheKey })
      : undefined,
  });
  return {
    ...replayResult,
    sideEffects: { ...replayResult.sideEffects, artifactCacheKey },
  };
}

// Return lazy handles that fetch each rollback blob from R2 on demand, so a
// rollback of an asset-heavy app streams its assets through the same bounded
// batches as a fresh deploy instead of loading every blob into the isolate.
function loadDirectAssetsFromRecord(
  env: DirectDispatchDeployEnv,
  appId: string,
  record: SelfhostAssetsRecord,
): DirectDeployAsset[] {
  if (!env.R2_BUCKET) throw new Error("R2_BUCKET is required for direct deploy assets");
  return Object.entries(record.manifest).map(([path, entry]) => ({
    path,
    size: entry.size ?? 0,
    ...(entry.contentType ? { contentType: entry.contentType } : {}),
    read: async () => {
      if (!env.R2_BUCKET) throw new Error("R2_BUCKET is required for direct deploy assets");
      const object = await env.R2_BUCKET.get(selfhostAssetObjectKey(appId, entry.hash));
      if (!object) throw new Error(`Deploy artifact asset blob not found: ${path}`);
      return new Uint8Array(await object.arrayBuffer());
    },
  }));
}

function validateArtifactCacheRecord(value: unknown, key: string): DirectDeployArtifactCacheRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Deploy artifact cache is invalid: ${key}`);
  }
  const record = value as DirectDeployArtifactCacheRecord;
  if (
    record.schemaVersion !== 1 ||
    typeof record.scriptName !== "string" ||
    typeof record.dispatchScriptName !== "string" ||
    !record.identity ||
    typeof record.identity.orgId !== "string" ||
    typeof record.identity.orgSlug !== "string" ||
    typeof record.identity.workspaceId !== "string" ||
    !record.metadata ||
    typeof record.metadata.main_module !== "string" ||
    !Array.isArray(record.modules)
  ) {
    throw new Error(`Deploy artifact cache is invalid: ${key}`);
  }
  for (const module of record.modules) {
    if (!module || typeof module.name !== "string" || typeof module.contentType !== "string" || typeof module.contentBase64 !== "string") {
      throw new Error(`Deploy artifact cache is invalid: ${key}`);
    }
  }
  return record;
}

function normalizedDirectBindings(metadata: DirectWorkerMetadata): WorkerBinding[] {
  const bindings = metadata.bindings ?? [];
  if (!metadata.assets || bindings.some((binding) => binding.type === "assets")) return bindings;
  return [...bindings, { type: "assets", name: assetsBindingName(metadata.assets) }];
}

function assetsBindingName(assets: unknown): string {
  if (assets && typeof assets === "object" && !Array.isArray(assets)) {
    const record = assets as Record<string, unknown>;
    const configured = record.binding ?? record.binding_name ?? record.name;
    if (typeof configured === "string" && configured.trim()) return configured.trim();
  }
  return "ASSETS";
}

// Single-pass bounded streaming for Dynamic Workers and self-host deploys:
// reads each asset from the build sandbox ONCE (instead of once for
// fingerprinting and again for R2 upload), skips unused Cloudflare base64/cfHash
// work, and skips R2 PUTs for content-addressed hashes already referenced by
// the app's currently active self-host assets manifest.
async function fingerprintAndStoreSelfhostAssets(
  env: DirectDispatchDeployEnv,
  appId: string,
  request: DirectDispatchDeployRequest,
  assets: DirectDeployAsset[],
): Promise<{ record: SelfhostAssetsRecord | null; assetCount: number; assetBytes: number }> {
  if (assets.length === 0) return { record: null, assetCount: 0, assetBytes: 0 };
  const hasAssetsBinding =
    request.metadata.bindings?.some((binding) => binding.type === "assets") ||
    Boolean(request.metadata.assets);
  if (!hasAssetsBinding) {
    return {
      record: null,
      assetCount: assets.length,
      assetBytes: assets.reduce((sum, asset) => sum + asset.size, 0),
    };
  }
  if (!env.APP_KV) throw new Error("APP_KV is required for direct deploy assets");
  if (!env.R2_BUCKET) throw new Error("R2_BUCKET is required for direct deploy assets");

  const existingHashes = new Set<string>();
  if (typeof env.APP_KV.get === "function") {
    try {
      const existingRaw = await env.APP_KV.get(selfhostAssetsKey(appId));
      if (existingRaw) {
        const parsed = JSON.parse(existingRaw) as Partial<SelfhostAssetsRecord>;
        if (parsed?.manifest && typeof parsed.manifest === "object") {
          for (const entry of Object.values(parsed.manifest)) {
            if (entry && typeof entry.hash === "string" && entry.hash) {
              existingHashes.add(entry.hash);
            }
          }
        }
      }
    } catch {
      // Ignore malformed/unavailable prior manifest and upload all assets safely.
    }
  }

  const uploadedHashes = new Map<string, Promise<void>>();
  const entries = await mapWithConcurrency(assets, DIRECT_DEPLOY_ASSET_BATCH_SIZE, async (asset) => {
    const bytes = await asset.read();
    const normalizedPath = normalizeSelfhostAssetPath(asset.path);
    const r2Hash = await sha256Hex(bytes);
    if (!existingHashes.has(r2Hash)) {
      let upload = uploadedHashes.get(r2Hash);
      if (!upload) {
        upload = env.R2_BUCKET!.put(
          selfhostAssetObjectKey(appId, r2Hash),
          bytes,
          asset.contentType ? { httpMetadata: { contentType: asset.contentType } } : undefined,
        ).then(() => {
          existingHashes.add(r2Hash);
        });
        uploadedHashes.set(r2Hash, upload);
      }
      await upload;
    }
    return {
      normalizedPath,
      hash: r2Hash,
      size: bytes.byteLength,
      ...(asset.contentType ? { contentType: asset.contentType } : {}),
    };
  });

  const manifest: SelfhostAssetsRecord["manifest"] = {};
  let assetBytes = 0;
  for (const entry of entries) {
    manifest[entry.normalizedPath] = {
      hash: entry.hash,
      size: entry.size,
      ...(entry.contentType ? { contentType: entry.contentType } : {}),
    };
    assetBytes += entry.size;
  }

  return {
    record: {
      schemaVersion: 1 as const,
      appId,
      createdAt: new Date().toISOString(),
      manifest,
    },
    assetCount: entries.length,
    assetBytes,
  };
}

async function publishDirectAssetsRecord(
  env: DirectDispatchDeployEnv,
  appId: string,
  record: SelfhostAssetsRecord,
): Promise<void> {
  if (!env.APP_KV) throw new Error("APP_KV is required for direct deploy assets");
  await env.APP_KV.put(selfhostAssetsKey(appId), JSON.stringify(record));
}

async function prepareDeployArtifactCache(
  env: DirectDispatchDeployEnv,
  input: {
    scriptName: string;
    dispatchScriptName: string;
    identity: DirectDispatchDeployIdentity;
    metadata: DirectWorkerMetadata;
    modules: DirectWorkerModule[];
    assetsRecord: SelfhostAssetsRecord | null;
  },
): Promise<PreparedDeployArtifactCache | undefined> {
  if (!env.R2_BUCKET) return undefined;
  const moduleFingerprints = await mapWithConcurrency(input.modules, DIRECT_DEPLOY_WRITE_CONCURRENCY, async (module) => {
    const bytes = contentBytes(module.content);
    return {
      name: module.name,
      contentType: module.contentType,
      size: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    };
  });
  const deterministicForKey = {
    schemaVersion: 1 as const,
    scriptName: input.scriptName,
    dispatchScriptName: input.dispatchScriptName,
    identity: input.identity,
    metadata: input.metadata,
    modules: moduleFingerprints,
    assetsRecord: input.assetsRecord,
  };
  const encoded = new TextEncoder().encode(JSON.stringify(deterministicForKey));
  const digest = await sha256Hex(encoded);
  const projectSegment = input.identity.projectId ? encodeURIComponent(input.identity.projectId) : "workspace";
  const key = `deploy-artifacts/${encodeURIComponent(input.identity.orgId)}/${encodeURIComponent(input.identity.workspaceId)}/${projectSegment}/${encodeURIComponent(input.dispatchScriptName)}/${digest}.json`;
  const record = (async (): Promise<DirectDeployArtifactCacheRecord> => ({
    schemaVersion: 1 as const,
    scriptName: input.scriptName,
    dispatchScriptName: input.dispatchScriptName,
    identity: input.identity,
    metadata: input.metadata,
    modules: await mapWithConcurrency(input.modules, DIRECT_DEPLOY_WRITE_CONCURRENCY, async (module) => ({
      name: module.name,
      contentType: module.contentType,
      contentBase64: bytesToBase64(contentBytes(module.content)),
    })),
    assetsRecord: input.assetsRecord,
    createdAt: new Date().toISOString(),
  }))();
  return { key, record };
}

async function storePreparedDeployArtifactCache(
  env: DirectDispatchDeployEnv,
  prepared: PreparedDeployArtifactCache,
): Promise<void> {
  if (!env.R2_BUCKET) return;
  const record = await prepared.record;
  await env.R2_BUCKET.put(prepared.key, JSON.stringify(record), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    customMetadata: {
      type: "direct-deploy-artifact-cache",
      orgId: record.identity.orgId,
      workspaceId: record.identity.workspaceId,
      scriptName: record.scriptName,
      dispatchScriptName: record.dispatchScriptName,
      ...(record.identity.projectId ? { projectId: record.identity.projectId } : {}),
    },
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", content);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function contentBytes(content: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  return content;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index]!, index);
    }
  }));
  return results;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
