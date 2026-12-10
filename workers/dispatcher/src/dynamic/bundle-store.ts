/**
 * Immutable R2 bundle loader with in-isolate LRU + signed Cache API entries,
 * live secret and managed env overlays, and WorkerLoader option assembly.
 */

import { Buffer } from 'node:buffer';
import type { OrgDO } from '../../../main/src/auth';
import type { DynamicServiceBroker } from '../../../main/src/dynamic-service-broker';
import {
  APP_ENV_INSTANCE_MISMATCH,
  findWrapperModuleCollision,
  HOSTED_WRAPPER_MODULE,
  type AppQuotaTier,
  type DynamicWorkerBundleRecord,
  type DynamicWorkerModule,
} from '../../../main/src/dynamic-worker-registry';
import { recordErrorEvent, recordObservabilityEvent, type ObservabilityEnv } from '../../../main/src/observability';
import { PlatformEdgeCache } from '../../../main/src/platform-edge-cache';
import { sanitizeAllowedR2Buckets } from '../../../main/src/r2-virtual-bucket';
import { kvBindingProps } from '../../../main/src/kv-virtual-namespace';
import { camelRunBindingProps } from '../../../main/src/camelrun-app-routes';
import type { TenantDoRouterProps } from './entrypoints';
import type { ShardQuotaLimits } from './quota-policy';
import { retryDynamicR2Read } from './r2-read';
import { mintDoRpcCapability } from '../../../../src/lib/do-rpc-capability';
import {
  decryptSecretsPayload,
  dynamicSecretsR2Key,
  type EncryptedSecretsEnvelope,
} from './secret-crypto';
import { generateDynamicWorkerWrapperSource } from './wrapper-generator';

type BrokeredFactory = (options: { props: Record<string, unknown> }) => unknown;

export interface DynamicRuntimeExports {
  AIVirtualBinding?: BrokeredFactory;
  AssetsVirtualBinding?: BrokeredFactory;
  CamelAiService?: BrokeredFactory;
  ConnectionsService?: BrokeredFactory;
  DataProxyService?: BrokeredFactory;
  AnalysisAppService?: BrokeredFactory;
  WarehouseService?: BrokeredFactory;
  DynamicAIVirtualBinding?: BrokeredFactory;
  DynamicCamelRunService?: BrokeredFactory;
  DynamicCamelAiService?: BrokeredFactory;
  DynamicConnectionsService?: BrokeredFactory;
  DynamicDataProxyService?: BrokeredFactory;
  DynamicAnalysisAppService?: BrokeredFactory;
  DynamicWarehouseService?: BrokeredFactory;
  KVVirtualNamespace?: (options: { props: Record<string, unknown> }) => unknown;
  R2VirtualBucket?: (options: { props: Record<string, unknown> }) => unknown;
  TenantDoRouter?: (options: { props: TenantDoRouterProps }) => unknown;
  AlarmMediator?: (options: { props: Record<string, unknown> }) => unknown;
  QuotaReporter?: (options: { props: Record<string, unknown> }) => unknown;
  OutboundGate?: (options: { props: Record<string, unknown> }) => Fetcher;
  CodemodeLoaderProxy?: (options: { props: Record<string, unknown> }) => unknown;
  UserLogsTail?: (options: { props: Record<string, unknown> }) => unknown;
}

export interface BundleStoreEnv extends ObservabilityEnv {
  APP_KV?: KVNamespace;
  R2_BUCKET?: R2Bucket;
  ORG?: DurableObjectNamespace<OrgDO>;
  /** Mints the capability OrgDO.getAppEnvVarsForDeploy requires. */
  DO_RPC_CAPABILITY_KEY?: string;
  USER_APP_LOADER?: WorkerLoader;
  MAIN_APP_BROKER?: Pick<Service<DynamicServiceBroker>, 'resolveLegacyIntegrationEnvVars'>;
  /** Read compatibility for existing encrypted app-secret envelopes. */
  MIGRATION_HMAC_SECRET?: string;
  TOKEN_SIGNING_SECRET?: string;
}

export interface ManagedAppEnvVar {
  key: string;
  value: string;
  isSecret: boolean;
}

const BUNDLE_LRU_MAX_ENTRIES = 16;
const BUNDLE_LRU_MAX_BYTES = 12 * 1024 * 1024;
const BUNDLE_LRU_MAX_ENTRY_BYTES = 3 * 1024 * 1024;
const bundleLru = new Map<string, { record: DynamicWorkerBundleRecord; bytes: number }>();
let bundleLruBytes = 0;

const MAX_METADATA_CACHE_ENTRIES = 512;
const ENV_CACHE_TTL_MS = 60_000;
/**
 * A cold managed-env miss has no last-good value to fall back on, and most apps
 * (no env vars at all) would 5xx on a single transient OrgDO blip. One short
 * retry absorbs that; a second failure is still fail-closed (never an empty overlay).
 */
export const MANAGED_ENV_COLD_RETRY_DELAY_MS = 150;
const envVarCache = new Map<string, { expiresAt: number; vars: ManagedAppEnvVar[]; envHash: string }>();
const SECRETS_CACHE_TTL_MS = 5 * 60_000;
const migratedSecretsCache = new Map<string, { expiresAt: number; vars: ManagedAppEnvVar[] }>();
const legacyIntegrationEnvCache = new Map<
  string,
  { expiresAt: number; vars: ManagedAppEnvVar[]; envHash: string }
>();

function setMetadataCacheEntry<T>(cache: Map<string, T>, key: string, entry: T): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_METADATA_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
}

/**
 * A live env overlay (managed env vars, migrated secrets, legacy integration
 * tokens) could not be read and no last-good value was available to serve.
 *
 * The overlays are part of the isolate's identity: serving an empty overlay in
 * their place would boot the app without its secrets AND rotate the live facet
 * (its env hash changes), so a read failure must surface as an error instead.
 */
export class DynamicEnvOverlayError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DynamicEnvOverlayError';
  }
}

type OverlayOperation = 'managed_env' | 'migrated_secrets' | 'legacy_integration_env';

/**
 * Recover from a failed overlay read: serve the last-good cached entry past its
 * TTL when there is one, otherwise fail the load. Never returns an empty overlay.
 */
function recoverOverlayRead<T>(
  env: BundleStoreEnv,
  context: { operation: OverlayOperation; dispatchScriptName: string; orgId: string },
  error: unknown,
  stale: T | undefined,
): T {
  const { operation, dispatchScriptName, orgId } = context;
  const status = stale === undefined ? 'failed' : 'stale_served';
  console.error(`[bundle-store] ${operation} overlay read failed`, {
    dispatchScriptName,
    status,
    error: error instanceof Error ? error.message : String(error),
  });
  recordErrorEvent(env, {
    event: 'dynamic_env_overlay_read_failed',
    component: 'dispatcher_bundle_store',
    operation,
    status,
    orgId,
    path: dispatchScriptName,
    error,
  });
  if (stale !== undefined) return stale;
  throw new DynamicEnvOverlayError(
    `Failed to load ${operation} overlay for ${dispatchScriptName}: ${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}

function isRedactedSecretBinding(binding: Record<string, unknown>): boolean {
  return (
    binding.type === 'secret_text' &&
    typeof binding.text !== 'string' &&
    typeof binding.value !== 'string'
  );
}

export async function loadMigratedSecretsOverlay(
  env: BundleStoreEnv,
  record: Pick<DynamicWorkerBundleRecord, 'dispatchScriptName' | 'orgId' | 'bindings'>,
  appInstanceId: string | null = null,
): Promise<ManagedAppEnvVar[]> {
  // WfP imports predate registration UUIDs.
  if (appInstanceId !== null) return [];
  // Fast zero-cost path: 99.5% of bundles have no redacted WfP secret_text bindings.
  const hasRedactedSecret = (record.bindings ?? []).some(isRedactedSecretBinding);
  if (!hasRedactedSecret) return [];

  const masterSecret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
  const bucket = env.R2_BUCKET;
  if (!masterSecret || !bucket) return [];

  const now = Date.now();
  const cached = migratedSecretsCache.get(record.dispatchScriptName);
  if (cached && cached.expiresAt > now) {
    return cached.vars;
  }

  const context = { operation: 'migrated_secrets', dispatchScriptName: record.dispatchScriptName, orgId: record.orgId } as const;
  try {
    const key = dynamicSecretsR2Key(record.dispatchScriptName);
    const obj = await retryDynamicR2Read(() => bucket.get(key), { operation: 'migrated_secrets' });
    if (!obj) {
      // A genuine absence (R2 errors throw): nothing was exported for this app.
      setMetadataCacheEntry(migratedSecretsCache, record.dispatchScriptName, {
        expiresAt: now + 30_000,
        vars: [],
      });
      return [];
    }
    // A parse or decrypt failure (wrong master key, corrupt envelope) must never
    // degrade into an empty overlay: the app would boot without its secrets.
    const envelope = (await obj.json()) as EncryptedSecretsEnvelope;
    const decrypted = await decryptSecretsPayload(masterSecret, envelope);
    const vars: ManagedAppEnvVar[] = Object.entries(decrypted).map(([key, value]) => ({
      key,
      value,
      isSecret: true,
    }));
    setMetadataCacheEntry(migratedSecretsCache, record.dispatchScriptName, {
      expiresAt: now + SECRETS_CACHE_TTL_MS,
      vars,
    });
    return vars;
  } catch (error) {
    return recoverOverlayRead(env, context, error, cached?.vars);
  }
}

export const DYNAMIC_LOGS_TAIL_KV_PREFIX = 'logs-tail-enabled:';
const POST_DEPLOY_TAIL_WINDOW_MS = 60 * 60 * 1000;
const TAIL_ENABLED_CACHE_TTL_MS = 30_000;
const TAIL_DISABLED_CACHE_TTL_MS = 120_000;
const tailEnabledCache = new Map<string, { expiresAt: number; enabled: boolean }>();

export async function isDynamicLogsTailEnabled(
  env: BundleStoreEnv,
  record: Pick<DynamicWorkerBundleRecord, 'dispatchScriptName' | 'createdAt'>,
): Promise<boolean> {
  // Always capture logs during the first 60 minutes after a deploy so active builder
  // iteration and `get_logs` work out of the box with zero extra KV reads.
  const createdMs = record.createdAt ? Date.parse(record.createdAt) : NaN;
  if (Number.isFinite(createdMs) && Date.now() - createdMs < POST_DEPLOY_TAIL_WINDOW_MS) {
    return true;
  }
  if (!env.APP_KV) return false;
  const now = Date.now();
  const cached = tailEnabledCache.get(record.dispatchScriptName);
  if (cached && cached.expiresAt > now) {
    return cached.enabled;
  }
  try {
    const flag = await env.APP_KV.get(`${DYNAMIC_LOGS_TAIL_KV_PREFIX}${record.dispatchScriptName}`);
    const enabled = Boolean(flag);
    setMetadataCacheEntry(tailEnabledCache, record.dispatchScriptName, {
      enabled,
      expiresAt: now + (enabled ? TAIL_ENABLED_CACHE_TTL_MS : TAIL_DISABLED_CACHE_TTL_MS),
    });
    return enabled;
  } catch {
    return false;
  }
}

function setBundleLru(key: string, record: DynamicWorkerBundleRecord, text: string): void {
  // Use the serialized UTF-8 size as a heap estimate without allocating another byte buffer.
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > BUNDLE_LRU_MAX_ENTRY_BYTES) return;

  // Concurrent misses can fill the same immutable key more than once.
  const previous = bundleLru.get(key);
  if (previous) {
    bundleLru.delete(key);
    bundleLruBytes -= previous.bytes;
  }
  bundleLru.set(key, { record, bytes });
  bundleLruBytes += bytes;
  while (bundleLru.size > BUNDLE_LRU_MAX_ENTRIES || bundleLruBytes > BUNDLE_LRU_MAX_BYTES) {
    const oldest = bundleLru.entries().next();
    if (oldest.done) break;
    const [oldestKey, entry] = oldest.value;
    bundleLru.delete(oldestKey);
    bundleLruBytes -= entry.bytes;
  }
}

export function clearBundleStoreCachesForTest(): void {
  bundleLru.clear();
  bundleLruBytes = 0;
  envVarCache.clear();
  tailEnabledCache.clear();
  migratedSecretsCache.clear();
  legacyIntegrationEnvCache.clear();
}

export async function loadDynamicBundleRecord(
  env: BundleStoreEnv,
  bundleR2Key: string,
): Promise<DynamicWorkerBundleRecord | null> {
  const cached = bundleLru.get(bundleR2Key);
  if (cached) {
    bundleLru.delete(bundleR2Key);
    bundleLru.set(bundleR2Key, cached);
    return cached.record;
  }

  const edge = await PlatformEdgeCache.open(env.TOKEN_SIGNING_SECRET);
  const cacheUrl = edge ? await edge.url('bundle', bundleR2Key) : null;
  if (edge && cacheUrl) {
    const read = await edge.matchSigned(cacheUrl);
    if (read.status === 'hit') {
      let parsed: DynamicWorkerBundleRecord | undefined;
      try {
        parsed = JSON.parse(read.text);
      } catch {
        // Reload invalid cached JSON from R2.
      }
      if (parsed?.schemaVersion === 2) {
        setBundleLru(bundleR2Key, parsed, read.text);
        return parsed;
      }
    } else if (read.status === 'rejected') {
      recordObservabilityEvent(env, {
        event: 'platform_cache_entry_rejected',
        severity: 'error',
        component: 'dispatcher_bundle_store',
        operation: 'bundle',
        status: read.reason,
        path: bundleR2Key,
      });
    }
  }

  const bucket = env.R2_BUCKET;
  if (!bucket) return null;
  const object = await retryDynamicR2Read(() => bucket.get(bundleR2Key), { operation: 'bundle' });
  if (!object) return null;

  const text = await object.text();
  const parsed = JSON.parse(text) as DynamicWorkerBundleRecord;
  if (!parsed || parsed.schemaVersion !== 2) return null;

  setBundleLru(bundleR2Key, parsed, text);
  if (edge && cacheUrl) {
    await edge.putSigned(cacheUrl, text, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=86400, immutable',
    });
  }
  return parsed;
}

async function computeEnvHash(vars: ManagedAppEnvVar[]): Promise<string> {
  if (vars.length === 0) return '0';
  const sorted = [...vars].sort((a, b) => a.key.localeCompare(b.key));
  const payload = JSON.stringify(sorted.map((entry) => [entry.key, entry.value]));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return [...new Uint8Array(digest)]
    .slice(0, 6)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function loadManagedEnvOverlay(
  env: BundleStoreEnv,
  orgId: string,
  scriptName: string,
  envVersion = 0,
  dispatchScriptName = scriptName,
  appInstanceId: string | null = null,
): Promise<{ vars: ManagedAppEnvVar[]; envHash: string }> {
  if (!env.ORG) return { vars: [], envHash: '0' };
  const cacheKey = `${orgId}:${scriptName}:${envVersion}${appInstanceId ? `@${appInstanceId}` : ''}`;
  const now = Date.now();
  const cached = envVarCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { vars: cached.vars, envHash: cached.envHash };
  }

  const read = async () => {
    const stub = env.ORG!.get(env.ORG!.idFromName(orgId)) as unknown as {
      getAppEnvVarsForDeploy?: (name: string, capability: string, expectedInstanceId: string | null) => Promise<ManagedAppEnvVar[]>;
    };
    if (typeof stub.getAppEnvVarsForDeploy !== 'function') {
      return { vars: [] as ManagedAppEnvVar[], envHash: '0' };
    }
    const vars = await stub.getAppEnvVarsForDeploy(
      scriptName,
      await mintDoRpcCapability(env, 'OrgDO.getAppEnvVarsForDeploy'),
      appInstanceId,
    );
    const envHash = await computeEnvHash(vars);
    setMetadataCacheEntry(envVarCache, cacheKey, { expiresAt: now + ENV_CACHE_TTL_MS, vars, envHash });
    return { vars, envHash };
  };
  try {
    return await read();
  } catch (firstError) {
    const context = { operation: 'managed_env', dispatchScriptName, orgId } as const;
    const instanceChanged = firstError instanceof Error && firstError.message === APP_ENV_INSTANCE_MISMATCH;
    if (instanceChanged || cached) {
      const stale = cached && !instanceChanged ? { vars: cached.vars, envHash: cached.envHash } : undefined;
      return recoverOverlayRead(env, context, firstError, stale);
    }
    await new Promise((resolve) => setTimeout(resolve, MANAGED_ENV_COLD_RETRY_DELAY_MS));
    try {
      return await read();
    } catch (error) {
      return recoverOverlayRead<{ vars: ManagedAppEnvVar[]; envHash: string }>(
        env, context, error, undefined,
      );
    }
  }
}

async function loadLegacyIntegrationEnvOverlay(
  env: BundleStoreEnv,
  record: Pick<DynamicWorkerBundleRecord, 'dispatchScriptName' | 'orgId' | 'workspaceId' | 'bindings'>,
  managedVars: ManagedAppEnvVar[],
  appInstanceId: string | null,
): Promise<{ vars: ManagedAppEnvVar[]; envHash: string }> {
  const missingKeys = new Set<string>();
  for (const binding of record.bindings ?? []) {
    if (
      isRedactedSecretBinding(binding) &&
      typeof binding.name === 'string' &&
      binding.name.startsWith('INT_')
    ) {
      missingKeys.add(binding.name);
    }
  }
  if (missingKeys.size === 0) return { vars: [], envHash: '0' };

  // Exported integration secrets are fallbacks. Only explicit app overrides skip hydration.
  for (const { key } of managedVars) missingKeys.delete(key);
  if (missingKeys.size === 0) return { vars: [], envHash: '0' };

  const { dispatchScriptName, orgId, workspaceId } = record;
  const broker = env.MAIN_APP_BROKER;
  if (!broker) {
    console.error('Missing MAIN_APP_BROKER for legacy integration env hydration', dispatchScriptName);
    return { vars: [], envHash: '0' };
  }

  const sortedKeys = [...missingKeys].sort();
  const cacheKey = JSON.stringify([dispatchScriptName, orgId, workspaceId, appInstanceId, sortedKeys]);
  const now = Date.now();
  const cached = legacyIntegrationEnvCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached;

  try {
    const resolved = await broker.resolveLegacyIntegrationEnvVars(
      orgId,
      workspaceId,
      sortedKeys,
      await mintDoRpcCapability(env, 'DynamicServiceBroker.resolveLegacyIntegrationEnvVars'),
    );
    const vars = resolved.filter(({ key }) => missingKeys.has(key));
    const envHash = await computeEnvHash(vars);
    setMetadataCacheEntry(legacyIntegrationEnvCache, cacheKey, {
      expiresAt: now + SECRETS_CACHE_TTL_MS,
      vars,
      envHash,
    });
    return { vars, envHash };
  } catch (error) {
    const stale = cached ? { vars: cached.vars, envHash: cached.envHash } : undefined;
    return recoverOverlayRead(env, { operation: 'legacy_integration_env', dispatchScriptName, orgId }, error, stale);
  }
}

export async function loadDynamicEnvOverlay(
  env: BundleStoreEnv,
  record: Pick<DynamicWorkerBundleRecord, 'dispatchScriptName' | 'orgId' | 'workspaceId' | 'scriptName' | 'bindings'>,
  envVersion = 0,
  appInstanceId: string | null = null,
): Promise<{ vars: ManagedAppEnvVar[]; envHash: string }> {
  const [managed, migratedSecrets] = await Promise.all([
    loadManagedEnvOverlay(env, record.orgId, record.scriptName, envVersion, record.dispatchScriptName, appInstanceId),
    loadMigratedSecretsOverlay(env, record, appInstanceId),
  ]);
  const legacy = await loadLegacyIntegrationEnvOverlay(env, record, managed.vars, appInstanceId);

  if (migratedSecrets.length === 0 && legacy.vars.length === 0) return managed;

  let envHash = managed.envHash;
  if (migratedSecrets.length > 0) envHash += `:ms${await computeEnvHash(migratedSecrets)}`;
  if (legacy.vars.length > 0) envHash += `:li${legacy.envHash}`;
  return { vars: [...migratedSecrets, ...legacy.vars, ...managed.vars], envHash };
}

function base64ToArrayBuffer(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

const TEXT_MODULE_EXTENSIONS = /\.(?:html?|txt|css|svg|md|markdown|sql|xml|csv|yaml|yml)$/i;

function normalizeModuleName(name: string): string {
  return name.replace(/^\.\//, '');
}

function toWorkerLoaderModule(module: DynamicWorkerModule): WorkerLoaderModule | string {
  const cleanName = normalizeModuleName(module.name);
  switch (module.type) {
    case 'text':
      return { text: module.content };
    case 'json':
      return { json: JSON.parse(module.content) };
    case 'data':
      return { data: base64ToArrayBuffer(module.content) };
    case 'wasm':
      return { wasm: base64ToArrayBuffer(module.content) };
    case 'js':
    default:
      // Guard against WfP multipart uploads where text/html/json parts arrived as plain strings.
      if (TEXT_MODULE_EXTENSIONS.test(cleanName)) {
        return { text: module.content };
      }
      if (/\.json$/i.test(cleanName)) {
        return { json: JSON.parse(module.content) };
      }
      // WorkerLoader requires explicit `{ js }` object when module name doesn't end with `.js`.
      return cleanName.endsWith('.js') ? module.content : { js: module.content };
  }
}

function moduleBytes(module: DynamicWorkerModule): ArrayBuffer {
  if (module.type === 'data' || module.type === 'wasm') {
    return base64ToArrayBuffer(module.content);
  }
  const encoded = new TextEncoder().encode(module.content);
  return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
}

function moduleText(module: DynamicWorkerModule): string {
  if (module.type === 'data' || module.type === 'wasm') {
    return new TextDecoder().decode(base64ToArrayBuffer(module.content));
  }
  return module.content;
}

function bindingModule(
  record: DynamicWorkerBundleRecord,
  binding: Record<string, unknown>,
): DynamicWorkerModule | null {
  const partName =
    typeof binding.part === 'string'
      ? binding.part
      : typeof binding.name === 'string'
        ? binding.name
        : null;
  return partName ? record.modules[partName] ?? null : null;
}

function buildPlainAndBlobEnv(
  record: DynamicWorkerBundleRecord,
  managedOverlay: ManagedAppEnvVar[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const binding of record.bindings) {
    if (typeof binding.name !== 'string') continue;
    if (binding.type === 'plain_text' || binding.type === 'secret_text') {
      result[binding.name] =
        typeof binding.text === 'string'
          ? binding.text
          : typeof binding.value === 'string'
            ? binding.value
            : '';
    } else if (binding.type === 'json') {
      if (typeof binding.json === 'string') {
        result[binding.name] = JSON.parse(binding.json);
      } else if ('json' in binding) {
        result[binding.name] = binding.json;
      }
    } else if (binding.type === 'text_blob') {
      const mod = bindingModule(record, binding);
      if (mod) result[binding.name] = moduleText(mod);
    } else if (binding.type === 'data_blob') {
      const mod = bindingModule(record, binding);
      if (mod) result[binding.name] = moduleBytes(mod);
    } else if (binding.type === 'wasm_module') {
      const mod = bindingModule(record, binding);
      if (mod) {
        const WasmModuleCtor = WebAssembly.Module as unknown as new (bytes: BufferSource) => WebAssembly.Module;
        result[binding.name] = new WasmModuleCtor(moduleBytes(mod));
      }
    }
  }
  for (const entry of managedOverlay) {
    result[entry.key] = entry.value;
  }
  return result;
}

const BROKERED_PROXY_NAME: Record<string, keyof DynamicRuntimeExports> = {
  AIVirtualBinding: 'DynamicAIVirtualBinding',
  CamelAiService: 'DynamicCamelAiService',
  CamelRunAppService: 'DynamicCamelRunService',
  ConnectionsService: 'DynamicConnectionsService',
  DataProxyService: 'DynamicDataProxyService',
  AnalysisAppService: 'DynamicAnalysisAppService',
  WarehouseService: 'DynamicWarehouseService',
};

function resolveServiceFactory(
  entrypoint: string,
  exports: DynamicRuntimeExports,
  preferBroker: boolean,
): BrokeredFactory | undefined {
  if (preferBroker || entrypoint === 'CamelRunAppService') {
    const brokeredKey = BROKERED_PROXY_NAME[entrypoint];
    if (brokeredKey && typeof exports[brokeredKey] === 'function') {
      return exports[brokeredKey] as BrokeredFactory;
    }
  }
  const direct = (
    exports as Record<string, BrokeredFactory | undefined>
  )[entrypoint];
  return typeof direct === 'function' ? direct : undefined;
}

const APP_ANALYSIS_ENTRYPOINTS = new Set(['AnalysisAppService', 'WarehouseService']);

function extractAllowedR2Buckets(bindings: ReadonlyArray<Record<string, unknown>>): string[] {
  const candidates: unknown[] = [];
  for (const binding of bindings) {
    if (binding.type === 'r2_bucket') {
      candidates.push(typeof binding.bucket_name === 'string' ? binding.bucket_name : binding.name);
    } else if (
      binding.type === 'service' &&
      binding.entrypoint === 'R2VirtualBucket' &&
      binding.props &&
      typeof binding.props === 'object' &&
      !Array.isArray(binding.props)
    ) {
      candidates.push((binding.props as Record<string, unknown>).bucketName);
    }
  }
  return sanitizeAllowedR2Buckets(candidates);
}

function buildVirtualBindingsEnv(
  record: DynamicWorkerBundleRecord,
  exports: DynamicRuntimeExports,
  preferBroker: boolean,
  appInstanceId?: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const allowedR2Buckets = extractAllowedR2Buckets(record.bindings);
  const appId = record.appId || record.dispatchScriptName;
  for (const binding of record.bindings) {
    if (typeof binding.name !== 'string') continue;

    if (binding.type === 'service') {
      const props =
        binding.props && typeof binding.props === 'object' && !Array.isArray(binding.props)
          ? (binding.props as Record<string, unknown>)
          : {};
      const entrypoint = typeof binding.entrypoint === 'string' ? binding.entrypoint : '';
      const factory = resolveServiceFactory(entrypoint, exports, preferBroker);
      if (factory) {
        let effectiveProps = props;
        if (entrypoint === 'KVVirtualNamespace') {
          effectiveProps = kvBindingProps(props, appInstanceId);
        } else if (entrypoint === 'CamelRunAppService') {
          effectiveProps = camelRunBindingProps(props, appInstanceId);
        } else if (APP_ANALYSIS_ENTRYPOINTS.has(entrypoint)) {
          effectiveProps = { ...props, ...(appId ? { appId } : {}), allowedR2Buckets };
        }
        result[binding.name] = factory({ props: effectiveProps });
      }
      continue;
    }

    if (binding.type === 'r2_bucket' && exports.R2VirtualBucket) {
      result[binding.name] = exports.R2VirtualBucket({
        props: {
          workspaceId: record.workspaceId,
          bucketName: typeof binding.bucket_name === 'string' ? binding.bucket_name : binding.name,
        },
      });
    } else if (binding.type === 'kv_namespace' && exports.KVVirtualNamespace) {
      result[binding.name] = exports.KVVirtualNamespace({
        props: kvBindingProps({
          workspaceId: record.workspaceId,
          appId: record.appId,
          namespaceId: typeof binding.namespace_id === 'string' ? binding.namespace_id : binding.name,
        }, appInstanceId),
      });
    } else if (binding.type === 'assets' && exports.AssetsVirtualBinding) {
      result[binding.name] = exports.AssetsVirtualBinding({
        props: { appId: record.appId, retryTransientRead: true },
      });
    } else if (binding.type === 'ai') {
      const aiFactory = resolveServiceFactory('AIVirtualBinding', exports, preferBroker);
      if (aiFactory) {
        result[binding.name] = aiFactory({
          props: { orgId: record.orgId, workspaceId: record.workspaceId },
        });
      }
    }
  }
  return result;
}

interface DynamicWorkerOptions {
  loader: WorkerLoader;
  observability?: ObservabilityEnv;
  exports: DynamicRuntimeExports;
  managedOverlay: ManagedAppEnvVar[];
  envHash: string;
  quotaTier: AppQuotaTier;
  /** Explicit app override; undefined preserves inherited HTTP/facet limits. */
  cpuMs?: number;
  quotaLimits?: ShardQuotaLimits | null;
  observedQuotaLimits?: ShardQuotaLimits | null;
  appInstanceId?: string;
  supervisorKey?: string;
  dailyRowsRead?: number;
  dailyRowsWritten?: number;
  dailyQuotaDay?: number;
  preferBroker?: boolean;
  enableLogsTail?: boolean;
}

export type LoadDynamicWorkerOptions = DynamicWorkerOptions & (
  | { record: DynamicWorkerBundleRecord }
  | {
      bundleIdentity: Pick<DynamicWorkerBundleRecord, 'bundleSha' | 'dispatchScriptName'>;
      loadRecord: () => Promise<DynamicWorkerBundleRecord>;
    }
);

export function assertWrapperModuleAvailable(
  env: ObservabilityEnv | undefined,
  record: Pick<DynamicWorkerBundleRecord, 'mainModule' | 'modules' | 'dispatchScriptName' | 'orgId' | 'workspaceId'>,
  wrapper: string,
): void {
  if (findWrapperModuleCollision(wrapper, record.mainModule, Object.keys(record.modules)) === undefined) return;
  recordObservabilityEvent(env, {
    event: 'dynamic_bundle_wrapper_collision',
    severity: 'warn',
    component: 'dispatcher_bundle_store',
    status: 'refused',
    orgId: record.orgId,
    workspaceId: record.workspaceId,
    sampleIndex: record.dispatchScriptName,
  });
  throw new Error(`Stored bundle conflicts with reserved platform module "${wrapper}".`);
}

export function loadDynamicUserWorker(opts: LoadDynamicWorkerOptions): WorkerStub {
  const {
    loader,
    exports,
    managedOverlay,
    envHash,
    quotaTier,
    cpuMs,
    quotaLimits,
    observedQuotaLimits,
    appInstanceId,
    supervisorKey,
    dailyRowsRead = 0,
    dailyRowsWritten = 0,
    dailyQuotaDay,
    preferBroker = false,
    enableLogsTail = false,
  } = opts;

  const { bundleSha, dispatchScriptName } = 'record' in opts ? opts.record : opts.bundleIdentity;
  // Quota mode changes must replace warm HTTP and DO isolates, whose native
  // metering patches capture an immutable limits snapshot at construction.
  const quotaIdentity = observedQuotaLimits || quotaLimits
    ? JSON.stringify([observedQuotaLimits ?? null, quotaLimits ?? null])
    : 'unlimited';
  const httpAppId = appInstanceId ? `${dispatchScriptName}@${appInstanceId}` : dispatchScriptName;
  const isolateIdBase = supervisorKey
    ? `do:${supervisorKey}:${bundleSha}:${envHash}:${quotaTier}:${quotaIdentity}:${enableLogsTail ? 't1' : 't0'}`
    : `http:${httpAppId}:${bundleSha}:${envHash}:${quotaTier}:${quotaIdentity}:${enableLogsTail ? 't1' : 't0'}`;
  // Worker Loader caches code and limits together. Only explicit overrides change
  // the ID; unlisted apps must retain the existing warm isolate identity.
  const isolateId = cpuMs === undefined ? isolateIdBase : `${isolateIdBase}:cpu${cpuMs}`;

  const buildCode = (record: DynamicWorkerBundleRecord): WorkerLoaderWorkerCode => {
    assertWrapperModuleAvailable(opts.observability, record, HOSTED_WRAPPER_MODULE);
    const modules: Record<string, WorkerLoaderModule | string> = {};
    for (const [moduleName, module] of Object.entries(record.modules)) {
      const normalized = normalizeModuleName(moduleName);
      modules[normalized] = toWorkerLoaderModule({ ...module, name: normalized });
    }
    modules[HOSTED_WRAPPER_MODULE] = generateDynamicWorkerWrapperSource(record);

    const dynamicEnv: Record<string, unknown> = {
      ...buildPlainAndBlobEnv(record, managedOverlay),
      ...buildVirtualBindingsEnv(record, exports, preferBroker, appInstanceId),
      __CHIRIDION_APP_ID: record.dispatchScriptName,
      __CHIRIDION_DO_BINDINGS: record.doBindings,
      __CHIRIDION_QUOTA_TIER: quotaTier,
    };

    if (exports.TenantDoRouter) {
      dynamicEnv.__CHIRIDION_DO_ROUTER = exports.TenantDoRouter({
        props: {
          dispatchScriptName: record.dispatchScriptName,
          ...(appInstanceId ? { appInstanceId } : {}),
          orgId: record.orgId,
          quotaTier,
          bundleR2Key: `dynamic-bundles/${encodeURIComponent(record.dispatchScriptName)}/${record.bundleSha}.json`,
          classNames: [...new Set(Object.values(record.doBindings))],
        },
      });
    }

    if (supervisorKey && exports.AlarmMediator) {
      dynamicEnv.__CHIRIDION_ALARM_MEDIATOR = exports.AlarmMediator({
        props: {
          supervisorKey,
          dispatchScriptName: record.dispatchScriptName,
          orgId: record.orgId,
          quotaTier,
        },
      });
    }

    if (supervisorKey && exports.QuotaReporter) {
      dynamicEnv.__CHIRIDION_QUOTA_REPORTER = exports.QuotaReporter({
        props: {
          supervisorKey,
          dispatchScriptName: record.dispatchScriptName,
          orgId: record.orgId,
          quotaTier,
        },
      });
    }

    if (record.hasCodemodeLoader && exports.CodemodeLoaderProxy) {
      dynamicEnv.__CHIRIDION_CODEMODE_PROXY = exports.CodemodeLoaderProxy({
        props: {
          dispatchScriptName: record.dispatchScriptName,
          ...(appInstanceId ? { appInstanceId } : {}),
          orgId: record.orgId,
        },
      });
    }

    if (observedQuotaLimits || quotaLimits) {
      dynamicEnv.__CHIRIDION_QUOTA_LIMITS = observedQuotaLimits ?? quotaLimits;
      dynamicEnv.__CHIRIDION_ENFORCED_QUOTA_LIMITS = quotaLimits ?? null;
      dynamicEnv.__CHIRIDION_DAILY_ROWS_READ = dailyRowsRead;
      dynamicEnv.__CHIRIDION_DAILY_ROWS_WRITTEN = dailyRowsWritten;
      dynamicEnv.__CHIRIDION_DAILY_QUOTA_DAY = dailyQuotaDay;
    }

    const globalOutbound = exports.OutboundGate
      ? exports.OutboundGate({
          props: {
            dispatchScriptName: record.dispatchScriptName,
            orgId: record.orgId,
            quotaTier,
          },
        })
      : undefined;

    const tails =
      enableLogsTail && exports.UserLogsTail
        ? [
            exports.UserLogsTail({
              props: {
                dispatchScriptName: record.dispatchScriptName,
                orgId: record.orgId,
              },
            }),
          ]
        : undefined;

    return {
      compatibilityDate: record.compatibilityDate || '2026-07-13',
      compatibilityFlags: record.compatibilityFlags,
      mainModule: HOSTED_WRAPPER_MODULE,
      modules,
      env: dynamicEnv,
      ...(cpuMs === undefined ? {} : { limits: { cpuMs } }),
      ...(globalOutbound ? { globalOutbound } : {}),
      ...(tails ? { tails } : {}),
    } as WorkerLoaderWorkerCode;
  };
  return loader.get(isolateId, 'record' in opts
    ? () => buildCode(opts.record)
    : () => opts.loadRecord().then(buildCode));
}
