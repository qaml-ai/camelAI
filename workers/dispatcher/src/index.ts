/**
 * camelAI Dispatch Worker
 *
 * Routes requests to user workers deployed in the Workers for Platforms
 * dispatch namespace. Supports subdomain-based routing with private worker
 * access control.
 *
 * Example: hello-world-acme85.apps.camelai.dev -> routes to worker "hello-world--acme85"
 *          hello-world-acme85.camelai.app -> routes to worker "hello-world--acme85"
 *
 * Private worker authentication:
 *
 * Same-site requests (*.camelai.dev):
 * - Main app session cookie is available (same domain)
 * - Validates session directly via RPC, no redirect needed
 * - Checks if user is a member of the workspace that deployed the worker
 *
 * Cross-site requests (*.camelai.app vanity URLs):
 * 1. User visits private worker
 * 2. Dispatcher checks dispatcher session cookie
 * 3. If no session, redirects to main app for auth
 * 4. Main app validates user and redirects back with token
 * 5. Dispatcher validates token and creates session cookie
 */

import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import type { UserAppCostControlsEnv } from '../../main/src/user-app-cost-controls-policy';

import {
  getDispatcherSession,
  createDispatcherSession,
  validateAndConsumeAuthToken,
  validateWorkerSessionForOrg,
  isWorkerAuthCallbackOriginValid,
  destroyDispatcherSession,
  createAuthState,
  DISPATCHER_SESSION_COOKIE,
} from '../../main/src/worker-auth';
import {
  getWorkerAccessInfo,
  isPublicAppRequest,
  isUsageGuardBlocked,
  isSelfhostPublishingMode,
  type WorkerAccessInfo,
} from './access-control';
import {
  errorResponse,
  error401Page,
  error403Page,
  error404Page,
  error500Page,
  error503Page,
  suspendedAppPage,
} from './error-pages';
import { getSessionCookieName } from '../../main/src/cookies';
import { parseSignedSession } from '../../main/src/signed-session';
import { APP_PREVIEW_COOKIE, verifyAppPreviewToken } from '../../main/src/app-preview-token';
import type { OrgDO } from '../../main/src/auth';
import type { DynamicServiceBroker } from '../../main/src/dynamic-service-broker';
import type { WorkerLogsDO } from '../../main/src/worker-logs-do';
import { dynamicCutoverPointerKey, isDynamicRuntimeMode } from '../../main/src/dynamic-worker-registry';
import {
  selfhostWorkerKey,
  type SelfhostWorkerModule,
  type SelfhostWorkerRecord,
} from '../../main/src/selfhost-worker-registry';
import {
  PLATFORM_DISPATCH_SCRIPT_HEADER,
  PLATFORM_DISPATCH_SCRIPT_NAME_HEADER,
} from '../../main/src/workspace-app-fetcher.js';
import { dispatchDynamicWorkerEdge } from './dynamic/edge-dispatch';
import type { DynamicRuntimeExports } from './dynamic/bundle-store';
import {
  MIGRATION_SIG_HEADER,
  MIGRATION_TS_HEADER,
  signMigrationRequest,
  sha256HexString,
  verifyMigrationSignature,
} from './dynamic/migration-protocol';
import { dynamicSecretsR2Key, encryptSecretsPayload } from './dynamic/secret-crypto';
import type { TenantObjectSupervisorDO } from './dynamic/supervisor-do';
import { createRouterDiagnostic, diagnosticId } from './dynamic/router-diagnostics';
import { normalizeImportError } from './dynamic/import-errors';
import { disposeRpcResource, forwardRpcResult, unwrapRpcOutcome, type RpcStreamForwardScope } from '../../main/src/rpc-result';
import {
  LEGACY_CONFLICT_PATH, legacyConflictSigningScope, parseLegacyConflictRequest,
  type LegacyConflictRequest,
} from './dynamic/legacy-conflict-protocol';
import { canonicalLegacyName } from './dynamic/hex-routing';
import { retryDynamicR2Read } from './dynamic/r2-read';
import { assertValidClassIdentifier } from './dynamic/wrapper-generator';
import { assertLiveExecutionPolicy } from './dynamic/live-execution-policy';
import { deriveLiveSourceSecret } from './dynamic/live-protocol';
import { acquireLiveMutation, assertNoLiveMigration, releaseLiveMutation, finishLiveApp, readLiveObjectOwnership, resolveLiveOwnership } from './dynamic/live-ownership';
import { decodeLiveValue, encodeLiveValue, decodeLiveRequest } from './dynamic/live-wire';
export { AIVirtualBinding } from '../../main/src/ai-virtual-binding';
export { AssetsVirtualBinding } from '../../main/src/assets-virtual-binding';
export { CamelAiService } from '../../main/src/camelai-service';
export { ConnectionsService } from '../../main/src/connections-service';
export { DataProxyService } from '../../main/src/data-proxy-service';
export { KVVirtualNamespace } from '../../main/src/kv-virtual-namespace';
export { R2VirtualBucket } from '../../main/src/r2-virtual-bucket';
export { TenantObjectSupervisorDO } from './dynamic/supervisor-do';
export { AppQuotaDO } from './dynamic/app-quota-do';
export {
  AlarmMediator,
  CodemodeLoaderProxy,
  QuotaReporter,
  TenantDoRouter,
  UserLogsTail,
} from './dynamic/entrypoints';
export { OutboundGate } from './dynamic/outbound-gate';
export {
  DynamicAIVirtualBinding,
  DynamicAnalysisAppService,
  DynamicCamelAiService,
  DynamicConnectionsService,
  DynamicDataProxyService,
  DynamicWarehouseService,
} from './dynamic/service-proxies';

interface Env extends UserAppCostControlsEnv {
  /** Tier quotas are enforced only by an explicit production/runtime opt-in. */
  APP_TIER_QUOTA_MODE?: string;
  APP_TIER_QUOTA_ENFORCE_LIMITS?: string;
  APP_QUOTA_PROTECTED_ORG_SLUGS?: string;
  DISPATCHER: {
    get(
      name: string,
      args?: Record<string, unknown>,
      options?: { limits?: { subRequests?: number } }
    ): {
      fetch(request: Request): Promise<Response>;
    };
  };
  APP_KV: KVNamespace;
  SESSIONS: KVNamespace;
  ORG: DurableObjectNamespace<OrgDO>;
  WORKER_LOGS?: DurableObjectNamespace<WorkerLogsDO>;
  WORKSPACE_FS?: DurableObjectNamespace<import('../../main/src/workspace-filesystem-do.js').WorkspaceFilesystemDO>;
  USER_APP_LOADER?: WorkerLoader;
  TENANT_DO_SUPERVISOR?: DurableObjectNamespace<TenantObjectSupervisorDO>;
  APP_USAGE_AE?: AnalyticsEngineDataset;
  // Structured errors from the Dynamic Workers runtime (env overlay reads, secrets).
  ERROR_ANALYTICS?: AnalyticsEngineDataset;
  MAIN_APP_BROKER?: Service<DynamicServiceBroker>;
  SELFHOST_WORKER_LOADER?: WorkerLoader;
  SELFHOST_APP_RUNNER?: DurableObjectNamespace<SelfhostAppRunner>;
  SELFHOST_DO_DISPATCH?: Fetcher;
  SELFHOST_DO_BRIDGE_SECRET?: string;
  R2_BUCKET?: R2Bucket;
  AI?: Ai;
  INTEGRATION_SECRET_KEY?: string;
  MIGRATION_HMAC_SECRET?: string;
  TOKEN_SIGNING_SECRET: string;
  // Set to "true" to skip all auth checks (local development only)
  SKIP_AUTH?: string;
  MAIN_APP_URL?: string;
  CF_ACCOUNT_ID?: string;
  CF_DISPATCH_NAMESPACE?: string;
  LIVE_MIGRATION_SCRIPT?: string;
  CF_GATEWAY_NAME?: string;
  CF_GATEWAY_TOKEN?: string;
  AI_GATEWAY_AUTH_TOKEN?: string;
  AI_VIRTUAL_MODEL?: string;
  DATA_PROXY_MAX_RESPONSE_BYTES?: string;
  LOCAL_APP_VANITY_DOMAIN?: string;
  LOCAL_APP_IFRAME_DOMAIN?: string;
  USER_WORKER_SUBREQUEST_LIMIT?: string;
}

// Cloudflare's own paid-plan default. Virtualized bindings (KV, AI, data
// proxy) are service calls into the main worker and each one counts, so this
// stays well above 1,000; it only needs to stop runaway fan-out loops.
// WfP CPU is capped by `limits.cpu_ms` at upload time. Dynamic Workers apply
// explicit per-app CPU overrides in dynamic/bundle-store.ts, without a default cap.
const DEFAULT_USER_WORKER_SUBREQUEST_LIMIT = 10_000;

function userWorkerSubrequestLimit(env: Env): number {
  const configured = Number(env.USER_WORKER_SUBREQUEST_LIMIT);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_USER_WORKER_SUBREQUEST_LIMIT;
}

function getUserWorker(env: Env, dispatchScriptName: string) {
  return env.DISPATCHER.get(dispatchScriptName, {}, {
    limits: {
      subRequests: userWorkerSubrequestLimit(env),
    },
  });
}
type UserWorkerBinding = ReturnType<typeof getUserWorker>;

async function fetchUserWorker(worker: UserWorkerBinding, request: Request): Promise<Response> {
  return worker.fetch(request);
}

function base64ToArrayBuffer(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

function workerLoaderModule(module: SelfhostWorkerModule): WorkerLoaderModule | string {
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
      return module.content;
  }
}

function getDoBindings(record: SelfhostWorkerRecord): Record<string, string> {
  const result: Record<string, string> = {};
  for (const binding of record.bindings) {
    if (
      binding.type === 'durable_object_namespace' &&
      typeof binding.name === 'string' &&
      typeof binding.class_name === 'string' &&
      !binding.script_name
    ) {
      result[binding.name] = binding.class_name;
    }
  }
  return result;
}

function bindingPartName(binding: Record<string, unknown>): string | null {
  return typeof binding.part === 'string'
    ? binding.part
    : typeof binding.name === 'string'
      ? binding.name
      : null;
}

function moduleBytes(module: SelfhostWorkerModule): ArrayBuffer {
  if (module.type === 'data' || module.type === 'wasm') {
    return base64ToArrayBuffer(module.content);
  }
  return new TextEncoder().encode(module.content).buffer;
}

function moduleText(module: SelfhostWorkerModule): string {
  if (module.type === 'data' || module.type === 'wasm') {
    return new TextDecoder().decode(base64ToArrayBuffer(module.content));
  }
  return module.content;
}

function bindingModule(record: SelfhostWorkerRecord, binding: Record<string, unknown>): SelfhostWorkerModule | null {
  const partName = bindingPartName(binding);
  return partName ? record.modules[partName] ?? null : null;
}

function getPlainEnv(record: SelfhostWorkerRecord): Record<string, unknown> {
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
      const module = bindingModule(record, binding);
      if (module) result[binding.name] = moduleText(module);
    } else if (binding.type === 'data_blob') {
      const module = bindingModule(record, binding);
      if (module) result[binding.name] = moduleBytes(module);
    } else if (binding.type === 'wasm_module') {
      const module = bindingModule(record, binding);
      if (module) result[binding.name] = new WebAssembly.Module(moduleBytes(module));
    }
  }
  return result;
}

type SelfhostRuntimeExports = {
  AIVirtualBinding?: (options: { props: Record<string, unknown> }) => unknown;
  AssetsVirtualBinding?: (options: { props: Record<string, unknown> }) => unknown;
  CamelAiService?: (options: { props: Record<string, unknown> }) => unknown;
  ConnectionsService?: (options: { props: Record<string, unknown> }) => unknown;
  DataProxyService?: (options: { props: Record<string, unknown> }) => unknown;
  KVVirtualNamespace?: (options: { props: Record<string, unknown> }) => unknown;
  OutboundGate?: (options: { props: Record<string, unknown> }) => Fetcher;
  R2VirtualBucket?: (options: { props: Record<string, unknown> }) => unknown;
  SelfhostDoRouter?: (options: { props: SelfhostDoRouterProps }) => unknown;
};

const SELFHOST_STATIC_PATHS = new Set([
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

function hasFileExtension(pathname: string): boolean {
  const slash = pathname.lastIndexOf('/');
  const lastSegment = slash === -1 ? pathname : pathname.slice(slash + 1);
  return /\.[A-Za-z0-9]{1,16}$/.test(lastSegment);
}

function shouldTrySelfhostAssets(request: Request, url: URL): boolean {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  return (
    url.pathname.startsWith('/assets/') ||
    SELFHOST_STATIC_PATHS.has(url.pathname) ||
    hasFileExtension(url.pathname)
  );
}

function hasAssetsBinding(record: SelfhostWorkerRecord): boolean {
  return record.bindings.some((binding) =>
    binding.type === 'assets' ||
    (binding.type === 'service' && binding.entrypoint === 'AssetsVirtualBinding')
  );
}

type FetcherLike = {
  fetch(request: Request): Promise<Response>;
};

function isFetcherLike(value: unknown): value is FetcherLike {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as { fetch?: unknown }).fetch === 'function'
  );
}

function getServiceBindingProps(binding: Record<string, unknown>): Record<string, unknown> {
  return binding.props && typeof binding.props === 'object' && !Array.isArray(binding.props)
    ? binding.props as Record<string, unknown>
    : {};
}

function addVirtualServiceBinding(
  result: Record<string, unknown>,
  binding: Record<string, unknown>,
  exports: SelfhostRuntimeExports,
): void {
  if (typeof binding.name !== 'string') return;
  const props = getServiceBindingProps(binding);
  const entrypoint = typeof binding.entrypoint === 'string' ? binding.entrypoint : '';

  if (entrypoint === 'R2VirtualBucket') {
    if (!exports.R2VirtualBucket) throw new Error('R2VirtualBucket is not exported');
    result[binding.name] = exports.R2VirtualBucket({ props });
    return;
  }
  if (entrypoint === 'KVVirtualNamespace') {
    if (!exports.KVVirtualNamespace) throw new Error('KVVirtualNamespace is not exported');
    result[binding.name] = exports.KVVirtualNamespace({ props });
    return;
  }
  if (entrypoint === 'AssetsVirtualBinding') {
    if (!exports.AssetsVirtualBinding) throw new Error('AssetsVirtualBinding is not exported');
    result[binding.name] = exports.AssetsVirtualBinding({ props });
    return;
  }
  if (entrypoint === 'AIVirtualBinding') {
    if (!exports.AIVirtualBinding) throw new Error('AIVirtualBinding is not exported');
    result[binding.name] = exports.AIVirtualBinding({ props });
    return;
  }
  if (entrypoint === 'DataProxyService') {
    if (!exports.DataProxyService) throw new Error('DataProxyService is not exported');
    result[binding.name] = exports.DataProxyService({ props });
    return;
  }
  if (entrypoint === 'ConnectionsService') {
    if (!exports.ConnectionsService) throw new Error('ConnectionsService is not exported');
    result[binding.name] = exports.ConnectionsService({ props });
    return;
  }
  if (entrypoint === 'CamelAiService') {
    if (!exports.CamelAiService) throw new Error('CamelAiService is not exported');
    result[binding.name] = exports.CamelAiService({ props });
  }
}

function getVirtualBindingEnv(
  record: SelfhostWorkerRecord,
  exports: SelfhostRuntimeExports,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const binding of record.bindings) {
    if (typeof binding.name !== 'string') continue;

    if (binding.type === 'service') {
      addVirtualServiceBinding(result, binding, exports);
      continue;
    }

    if (binding.type === 'r2_bucket') {
      if (!exports.R2VirtualBucket) throw new Error('R2VirtualBucket is not exported');
      result[binding.name] = exports.R2VirtualBucket({
        props: {
          workspaceId: record.workspaceId,
          bucketName: typeof binding.bucket_name === 'string' ? binding.bucket_name : binding.name,
        },
      });
      continue;
    }

    if (binding.type === 'kv_namespace') {
      if (!exports.KVVirtualNamespace) throw new Error('KVVirtualNamespace is not exported');
      result[binding.name] = exports.KVVirtualNamespace({
        props: {
          workspaceId: record.workspaceId,
          appId: record.appId,
          namespaceId: typeof binding.namespace_id === 'string' ? binding.namespace_id : binding.name,
        },
      });
      continue;
    }

    if (binding.type === 'assets') {
      if (!exports.AssetsVirtualBinding) throw new Error('AssetsVirtualBinding is not exported');
      result[binding.name] = exports.AssetsVirtualBinding({
        props: { appId: record.appId },
      });
      continue;
    }

    if (binding.type === 'ai') {
      if (!exports.AIVirtualBinding) throw new Error('AIVirtualBinding is not exported');
      result[binding.name] = exports.AIVirtualBinding({
        props: {
          orgId: record.orgId,
          workspaceId: record.workspaceId,
        },
      });
    }
  }
  return result;
}

function quotedModuleSpecifier(moduleName: string): string {
  return JSON.stringify(moduleName.startsWith('.') ? moduleName : `./${moduleName}`);
}

export function dynamicWorkerWrapperSource(record: SelfhostWorkerRecord): string {
  const classNames = [...new Set(Object.values(getDoBindings(record)))];
  for (const className of classNames) {
    assertValidClassIdentifier(className);
  }
  const durableObjectExports = classNames.map((className) => (
    `export class ${className} extends SelfhostUserDurableObject { ` +
      `static selfhostClassName = ${JSON.stringify(className)}; ` +
    `}`
  )).join('\n');

  return `
import { DurableObject } from "cloudflare:workers";

const SELFHOST_USER_MAIN_MODULE = ${quotedModuleSpecifier(record.mainModule)};

class SelfhostDurableObjectId {
  constructor(value, name) {
    this.value = String(value);
    if (name !== undefined) this.name = name;
  }
  toString() {
    return this.value;
  }
  equals(other) {
    return Boolean(other) && String(other) === this.value;
  }
}

class SelfhostDurableObjectStub {
  #router;
  #className;
  constructor(router, className, id, name) {
    this.#router = router;
    this.#className = className;
    this.id = id;
    if (name !== undefined) this.name = name;
  }
  fetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    return this.#router.fetchObject(this.#className, this.id.toString(), request);
  }
  rpc(method, args) {
    return this.#router.rpcObject(this.#className, this.id.toString(), method, args);
  }
}

class SelfhostDurableObjectNamespace {
  #router;
  #className;
  constructor(router, className) {
    this.#router = router;
    this.#className = className;
  }
  idFromName(name) {
    return new SelfhostDurableObjectId("name:" + String(name), String(name));
  }
  idFromString(id) {
    return new SelfhostDurableObjectId(String(id));
  }
  newUniqueId() {
    return new SelfhostDurableObjectId("unique:" + crypto.randomUUID());
  }
  get(id) {
    const stub = new SelfhostDurableObjectStub(this.#router, this.#className, id, id.name);
    return new Proxy(stub, {
      get(target, property, receiver) {
        if (typeof property !== "string") {
          return Reflect.get(target, property, receiver);
        }
        if (property in target || property === "then") {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args) => target.rpc(property, args);
      },
    });
  }
  getByName(name) {
    return this.get(this.idFromName(name));
  }
  jurisdiction() {
    return this;
  }
}

function unsupportedCacheError() {
  return new Error("Cache API is not supported for self-host deployed apps.");
}

function installUnsupportedCaches() {
  const unsupportedCache = {
    match() { return Promise.reject(unsupportedCacheError()); },
    put() { return Promise.reject(unsupportedCacheError()); },
    delete() { return Promise.reject(unsupportedCacheError()); },
  };
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: unsupportedCache,
      open() { return Promise.reject(unsupportedCacheError()); },
      has() { return Promise.resolve(false); },
      delete() { return Promise.resolve(false); },
      keys() { return Promise.resolve([]); },
    },
  });
}

function withSelfhostNamespaces(env) {
  installUnsupportedCaches();
  const nextEnv = Object.create(env);
  const router = env.__SELFHOST_DO_ROUTER;
  if (router) {
    for (const [bindingName, className] of Object.entries(env.__SELFHOST_DO_BINDINGS || {})) {
      nextEnv[bindingName] = new SelfhostDurableObjectNamespace(router, className);
    }
  }
  Object.defineProperties(nextEnv, {
    __SELFHOST_DO_BINDINGS: { value: undefined, enumerable: false },
    __SELFHOST_DO_ROUTER: { value: undefined, enumerable: false },
  });
  return nextEnv;
}

let userModulePromise;
function getUserModule() {
  installUnsupportedCaches();
  userModulePromise ||= import(SELFHOST_USER_MAIN_MODULE);
  return userModulePromise;
}

async function getUserDefault() {
  return (await getUserModule()).default;
}

class SelfhostUserDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    installUnsupportedCaches();
    this.ctx = ctx;
    this.env = withSelfhostNamespaces(env);
    this.instancePromise = undefined;
    return new Proxy(this, {
      get(target, property, receiver) {
        if (typeof property !== "string") {
          return Reflect.get(target, property, receiver);
        }
        if (property in target || property === "then") {
          return Reflect.get(target, property, receiver);
        }
        return (...args) => target.callUserMethod(property, args);
      },
    });
  }
  async getUserInstance() {
    if (!this.instancePromise) {
      this.instancePromise = getUserModule().then((module) => {
        const className = this.constructor.selfhostClassName;
        const UserDurableObject = module[className];
        if (typeof UserDurableObject !== "function") {
          throw new Error("Self-host Durable Object class not found: " + className);
        }
        return new UserDurableObject(this.ctx, this.env);
      });
    }
    return this.instancePromise;
  }
  async fetch(request) {
    const instance = await this.getUserInstance();
    if (typeof instance.fetch !== "function") {
      return new Response("Durable Object fetch handler not found", { status: 404 });
    }
    return instance.fetch(request);
  }
  async callUserMethod(method, args) {
    const instance = await this.getUserInstance();
    const fn = instance?.[method];
    if (typeof fn !== "function") {
      throw new Error("Durable Object method not found: " + method);
    }
    return fn.apply(instance, args);
  }
}

${durableObjectExports}

export default {
  async fetch(request, env, ctx) {
    const nextEnv = withSelfhostNamespaces(env);
    const userDefault = await getUserDefault();
    return userDefault.fetch(request, nextEnv, ctx);
  }
};
`;
}

export interface SelfhostDoRouterProps {
  appId: string;
  classNames: string[];
}

const DISALLOWED_SELFHOST_RPC_METHODS = new Set([
  'fetch',
  'constructor',
  'getUserInstance',
  'callUserMethod',
]);

function getSelfhostRouterAppId(props: SelfhostDoRouterProps | undefined): string {
  const appId = props?.appId?.trim();
  if (!appId) {
    throw new Error('Self-host Durable Object dispatch is not configured');
  }
  return appId;
}

function assertSelfhostAllowedClass(
  props: SelfhostDoRouterProps | undefined,
  className: string,
): void {
  assertValidClassIdentifier(className);
  const allowed = props?.classNames;
  if (!Array.isArray(allowed) || !allowed.includes(className)) {
    throw new Error(`Durable Object class not bound to app: ${className}`);
  }
}

function getSelfhostAppRunner(env: Env, appId: string): DurableObjectStub<SelfhostAppRunner> {
  if (!env.SELFHOST_APP_RUNNER) {
    throw new Error('Self-host Durable Object dispatch is not configured');
  }
  return env.SELFHOST_APP_RUNNER.get(env.SELFHOST_APP_RUNNER.idFromName(appId));
}

async function fetchSelfhostStaticAsset(
  rawExports: unknown,
  request: Request,
  url: URL,
  record: SelfhostWorkerRecord,
): Promise<Response | null> {
  if (!shouldTrySelfhostAssets(request, url) || !hasAssetsBinding(record)) {
    return null;
  }
  const exports = rawExports as SelfhostRuntimeExports;
  const binding = exports.AssetsVirtualBinding?.({ props: { appId: record.appId } });
  if (!isFetcherLike(binding)) {
    throw new Error('AssetsVirtualBinding is not exported');
  }
  const response = await binding.fetch(request);
  return response.status === 404 ? null : response;
}

async function loadSelfhostRecord(env: Env, appId: string): Promise<SelfhostWorkerRecord | null> {
  const stored = await env.APP_KV.get(selfhostWorkerKey(appId));
  if (!stored) return null;
  return JSON.parse(stored) as SelfhostWorkerRecord;
}

function loadSelfhostWorker(
  rawExports: unknown,
  env: Env,
  record: SelfhostWorkerRecord,
): WorkerStub {
  if (!env.SELFHOST_WORKER_LOADER) {
    throw new Error('Missing SELFHOST_WORKER_LOADER binding');
  }

  const doBindings = getDoBindings(record);
  const classNames = [...new Set(Object.values(doBindings))];
  for (const className of classNames) {
    assertValidClassIdentifier(className);
  }

  return env.SELFHOST_WORKER_LOADER.get(
    `${record.appId}:${record.version}`,
    () => {
      const exports = rawExports as SelfhostRuntimeExports;
      const doRouter = classNames.length > 0
        ? exports.SelfhostDoRouter?.({
            props: {
              appId: record.appId,
              classNames,
            },
          })
        : undefined;
      if (classNames.length > 0 && !doRouter) {
        throw new Error('SelfhostDoRouter is not exported');
      }
      const globalOutbound = exports.OutboundGate
        ? exports.OutboundGate({
            props: {
              dispatchScriptName: record.dispatchScriptName,
              orgId: record.orgId,
            },
          })
        : undefined;
      const modules: Record<string, WorkerLoaderModule | string> = {
        'selfhost-wrapper.js': dynamicWorkerWrapperSource(record),
      };
      for (const [moduleName, module] of Object.entries(record.modules)) {
        modules[moduleName] = workerLoaderModule(module);
      }

      return {
        compatibilityDate: record.compatibilityDate,
        compatibilityFlags: record.compatibilityFlags,
        mainModule: 'selfhost-wrapper.js',
        modules,
        env: {
          ...getPlainEnv(record),
          ...getVirtualBindingEnv(record, exports),
          ...(doRouter
            ? {
                __SELFHOST_DO_BINDINGS: doBindings,
                __SELFHOST_DO_ROUTER: doRouter,
              }
            : {}),
        },
        ...(globalOutbound ? { globalOutbound } : {}),
      };
    },
  );
}

/**
 * Host-bound WorkerEntrypoint that routes self-host Durable Object fetch and
 * RPC calls to the tenant's own `SelfhostAppRunner` using immutable host
 * `props` (`appId`, `classNames`). User worker code can neither forge another
 * tenant's `appId` nor read any dispatcher secret.
 *
 * IMPORTANT: Keep all internal helpers module-scoped (never prototype methods,
 * even TypeScript `private` ones) because Workers RPC exposes every method on
 * a `WorkerEntrypoint` prototype.
 */
export class SelfhostDoRouter extends WorkerEntrypoint<Env, SelfhostDoRouterProps> {
  async fetchObject(className: string, objectId: string, request: Request): Promise<Response> {
    const appId = getSelfhostRouterAppId(this.ctx.props);
    const id = typeof objectId === 'string' ? objectId.trim() : '';
    if (!id) {
      return new Response('Missing Durable Object facet target', { status: 400 });
    }
    try {
      assertSelfhostAllowedClass(this.ctx.props, className);
    } catch {
      return new Response('Forbidden Durable Object class', { status: 403 });
    }
    const runner = getSelfhostAppRunner(this.env, appId);
    return runner.fetchFacet(appId, className, id, request);
  }

  async rpcObject(
    className: string,
    objectId: string,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    const appId = getSelfhostRouterAppId(this.ctx.props);
    const id = typeof objectId === 'string' ? objectId.trim() : '';
    if (!id) {
      throw new Error('Missing Durable Object facet target');
    }
    assertSelfhostAllowedClass(this.ctx.props, className);
    if (
      typeof method !== 'string' ||
      !method ||
      method.startsWith('__') ||
      DISALLOWED_SELFHOST_RPC_METHODS.has(method)
    ) {
      throw new Error('Invalid Durable Object RPC method');
    }
    if (!Array.isArray(args)) {
      throw new Error('Invalid Durable Object RPC arguments');
    }
    const runner = getSelfhostAppRunner(this.env, appId);
    const call = runner.rpcFacet(appId, className, id, method, args);
    return forwardRpcResult(this.ctx, call);
  }
}

export class SelfhostAppRunner extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const appId = request.headers.get('x-camelai-selfhost-app-id')?.trim();
    if (!appId) {
      return new Response('Missing self-host app id', { status: 400 });
    }

    const record = await loadSelfhostRecord(this.env, appId);
    if (!record) {
      return new Response('Worker not found', {
        status: 404,
        headers: { 'x-camelai-selfhost-runner-error': 'worker_not_found' },
      });
    }

    const assetResponse = await fetchSelfhostStaticAsset(this.ctx.exports, request, url, record);
    if (assetResponse) return assetResponse;

    const worker = loadSelfhostWorker(this.ctx.exports, this.env, record);
    const headers = new Headers(request.headers);
    headers.delete('x-camelai-selfhost-app-id');
    return worker.getEntrypoint().fetch(new Request(request, { headers }));
  }

  async fetchFacet(
    appId: string,
    className: string,
    objectId: string,
    request: Request,
  ): Promise<Response> {
    const trimmedAppId = typeof appId === 'string' ? appId.trim() : '';
    const trimmedClass = typeof className === 'string' ? className.trim() : '';
    const trimmedObjectId = typeof objectId === 'string' ? objectId.trim() : '';
    if (!trimmedAppId || !trimmedClass || !trimmedObjectId) {
      return new Response('Missing Durable Object facet target', { status: 400 });
    }
    try {
      assertValidClassIdentifier(trimmedClass);
    } catch {
      return new Response('Invalid Durable Object class name', { status: 400 });
    }

    const record = await loadSelfhostRecord(this.env, trimmedAppId);
    if (!record) {
      return new Response('Worker not found', {
        status: 404,
        headers: { 'x-camelai-selfhost-runner-error': 'worker_not_found' },
      });
    }
    const allowedClasses = Object.values(getDoBindings(record));
    if (!allowedClasses.includes(trimmedClass)) {
      return new Response('Forbidden Durable Object class', { status: 403 });
    }

    const worker = loadSelfhostWorker(this.ctx.exports, this.env, record);
    const facetName = `${record.appId}:${trimmedClass}:${trimmedObjectId}`;
    const facet = this.ctx.facets.get(facetName, () => ({
      id: trimmedObjectId,
      class: worker.getDurableObjectClass(trimmedClass),
    }));
    return facet.fetch(request);
  }

  async rpcFacet(
    appId: string,
    className: string,
    objectId: string,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    const trimmedAppId = typeof appId === 'string' ? appId.trim() : '';
    const trimmedClass = typeof className === 'string' ? className.trim() : '';
    const trimmedObjectId = typeof objectId === 'string' ? objectId.trim() : '';
    if (!trimmedAppId || !trimmedClass || !trimmedObjectId) {
      throw new Error('Missing Durable Object facet target');
    }
    assertValidClassIdentifier(trimmedClass);
    if (
      typeof method !== 'string' ||
      !method ||
      method.startsWith('__') ||
      DISALLOWED_SELFHOST_RPC_METHODS.has(method)
    ) {
      throw new Error('Invalid Durable Object RPC method');
    }
    if (!Array.isArray(args)) {
      throw new Error('Invalid Durable Object RPC arguments');
    }

    const record = await loadSelfhostRecord(this.env, trimmedAppId);
    if (!record) {
      throw new Error('Worker not found');
    }
    const allowedClasses = Object.values(getDoBindings(record));
    if (!allowedClasses.includes(trimmedClass)) {
      throw new Error(`Durable Object class not bound to app: ${trimmedClass}`);
    }

    const worker = loadSelfhostWorker(this.ctx.exports, this.env, record);
    const facetName = `${record.appId}:${trimmedClass}:${trimmedObjectId}`;
    const facet = this.ctx.facets.get(facetName, () => ({
      id: trimmedObjectId,
      class: worker.getDurableObjectClass(trimmedClass),
    }));
    const rpcFacet = facet as unknown as Record<string, (...callArgs: unknown[]) => Promise<unknown>>;
    const targetMethod = rpcFacet[method];
    if (typeof targetMethod !== 'function') {
      throw new Error(`Durable Object method not found: ${method}`);
    }
    return rpcFacet[method](...args);
  }
}

// Helper functions to replace RPC calls

/**
 * New-style org slugs are 6+ purely alphanumeric characters (no hyphens).
 * Old-style slugs (e.g. "ms-workspace-b3c") contain hyphens.
 */
function isNewStyleSlug(slug: string): boolean {
  return /^[a-z0-9]{6,}$/.test(slug);
}

/**
 * Parse worker route from hostname.
 * Returns script name and org slug for the canonical format.
 *
 * New single-hyphen format: {script}-{org-slug}.camelai.app (org slug is 6+ alphanumeric, no hyphens)
 * Double-hyphen format: {script}--{org-slug}.camelai.app (required when the org slug contains hyphens)
 *
 * Dispatch namespace always uses: {script}--{org-slug} (internal, not URL-facing)
 */
interface ParsedWorkerRoute {
  scriptName: string;
  orgSlug: string;
  dispatchScriptName: string;
}

function getConfiguredDomain(configValue: string | null | undefined): string | null {
  const trimmed = configValue?.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return trimmed || null;
}

function getRequestHostname(request: Request, url: URL): string {
  const host = request.headers.get('Host')?.trim();
  if (!host) return url.hostname;
  return host.replace(/:\d+$/, '').toLowerCase();
}

function appendCurrentPort(url: URL, hostname: string): string {
  return url.port ? `${hostname}:${url.port}` : hostname;
}

function preparePlatformDispatchRequest(request: Request): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of [
    PLATFORM_DISPATCH_SCRIPT_HEADER,
    PLATFORM_DISPATCH_SCRIPT_NAME_HEADER,
  ]) {
    headers.delete(name);
  }
  const host = url.port ? `${url.hostname}:${url.port}` : url.hostname;
  headers.set('Host', host);
  const init: RequestInit = {
    headers,
    method: request.method,
    redirect: request.redirect,
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
  }
  return new Request(request.url, init);
}

function parseConfiguredDomainRoute(hostname: string, domain: string): ParsedWorkerRoute | null {
  if (hostname === domain || !hostname.endsWith(`.${domain}`)) {
    return null;
  }
  const prefix = hostname.slice(0, -(domain.length + 1));
  const firstPart = prefix.split('.')[0];
  if (!firstPart) return null;
  return parseScriptSlug(firstPart);
}

function parseWorkerRoute(hostname: string, env?: Pick<Env, 'LOCAL_APP_VANITY_DOMAIN' | 'LOCAL_APP_IFRAME_DOMAIN'>): ParsedWorkerRoute | null {
  const configuredVanityDomain = getConfiguredDomain(env?.LOCAL_APP_VANITY_DOMAIN);
  if (configuredVanityDomain) {
    const route = parseConfiguredDomainRoute(hostname, configuredVanityDomain);
    if (route) return route;
  }

  const configuredIframeDomain = getConfiguredDomain(env?.LOCAL_APP_IFRAME_DOMAIN);
  if (configuredIframeDomain) {
    const route = parseConfiguredDomainRoute(hostname, configuredIframeDomain);
    if (route) return route;
  }

  const parts = hostname.split('.');

  // .camelai.app domain
  if (hostname.endsWith('.camelai.app')) {
    if (parts.length < 3) return null;
    const firstPart = parts[0]!;
    return parseScriptSlug(firstPart);
  }

  // .apps.camelai.dev domain (same-site for iframes)
  if (hostname.endsWith('.camelai.dev') && hostname.includes('.apps.')) {
    if (parts.length < 4) return null;
    const firstPart = parts[0]!;
    return parseScriptSlug(firstPart);
  }

  return null;
}

/**
 * Parse "{script}--{org-slug}" or "{script}-{org-slug}" from a hostname segment.
 * Tries double-hyphen first (old format), then single-hyphen with new-style slug detection.
 */
function parseScriptSlug(segment: string): ParsedWorkerRoute | null {
  // Old format: double-hyphen separator (e.g. "my-app--ms-workspace-b3c")
  if (segment.includes('--')) {
    const separatorIndex = segment.indexOf('--');
    const scriptName = segment.slice(0, separatorIndex);
    const orgSlug = segment.slice(separatorIndex + 2);
    if (!orgSlug || !scriptName) return null;
    return { scriptName, orgSlug, dispatchScriptName: `${scriptName}--${orgSlug}` };
  }

  // New format: last hyphen is the separator, slug is 6+ alphanumeric (e.g. "my-app-k7m2p3")
  const lastHyphen = segment.lastIndexOf('-');
  if (lastHyphen > 0) {
    const candidate = segment.slice(lastHyphen + 1);
    if (isNewStyleSlug(candidate)) {
      const scriptName = segment.slice(0, lastHyphen);
      return {
        scriptName,
        orgSlug: candidate,
        dispatchScriptName: `${scriptName}--${candidate}`,
      };
    }
  }

  return null;
}

/**
 * Check if user is a member of an org
 */
async function isOrgMember(
  orgNamespace: DurableObjectNamespace<OrgDO>,
  userId: string,
  orgId: string
): Promise<boolean> {
  const stub = orgNamespace.get(orgNamespace.idFromName(orgId)) as DurableObjectStub<OrgDO>;
  return stub.isMember(userId);
}

// Cookie settings for dispatcher session
const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

// Main app URL for auth redirects (determined from request hostname)
function getMainAppUrl(hostname: string, configuredMainAppUrl?: string): string {
  const explicitUrl = configuredMainAppUrl?.trim();
  if (explicitUrl) {
    return explicitUrl;
  }

  // Extract environment from hostname
  // Canonical format: worker-orgslug.camelai.app -> camelai.dev (main app)
  // Environment format: worker-orgslug.dev-miguel.camelai.app -> dev-miguel.camelai.dev
  // Local: worker.local.camelai.app -> local.camelai.dev (main app)
  const parts = hostname.split('.');

  const isKnownEnvPrefix = (s: string | undefined): boolean =>
    s !== undefined && (s.startsWith('dev-') || s === 'staging' || s === 'prod' || s === 'local');

  // For .camelai.app domains
  if (hostname.endsWith('.camelai.app')) {
    // Find the environment prefix if any (e.g., dev-miguel, staging, local)
    // It's the part before .camelai.app that looks like an env prefix
    for (let i = parts.length - 3; i >= 1; i--) {
      if (isKnownEnvPrefix(parts[i])) {
        const envPrefix = parts[i];
        return `https://${envPrefix}.camelai.dev`;
      }
    }
    return 'https://camelai.dev';
  }

  // For .camelai.dev domains (same-site)
  if (hostname.endsWith('.camelai.dev')) {
    // Remove worker and org-slug subdomains
    for (let i = parts.length - 3; i >= 1; i--) {
      if (isKnownEnvPrefix(parts[i])) {
        const envPrefix = parts[i];
        return `https://${envPrefix}.camelai.dev`;
      }
    }
    return 'https://camelai.dev';
  }

  // Fallback to camelai.dev
  return 'https://camelai.dev';
}

// Parse cookie value from Cookie header
function getCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(';').map((c) => c.trim());
  for (const cookie of cookies) {
    const [key, ...valueParts] = cookie.split('=');
    if (key === name) {
      return valueParts.join('=');
    }
  }
  return null;
}

// Create Set-Cookie header for session
export function createSessionCookie(
  sessionId: string,
  maxAge = SESSION_MAX_AGE,
): string {
  return [
    `${DISPATCHER_SESSION_COOKIE}=${sessionId}`,
    `Path=/`,
    `Max-Age=${Math.max(1, Math.min(SESSION_MAX_AGE, Math.floor(maxAge)))}`,
    `HttpOnly`,
    `Secure`,
    `SameSite=Lax`,
  ].join('; ');
}

// Check if request is from same-site (any *.camelai.dev subdomain)
// These requests will have the main app session cookie available since they share the same domain
function isSameSiteRequest(hostname: string): boolean {
  return hostname.endsWith('.camelai.dev');
}

// Auth callback route
const AUTH_CALLBACK_PATH = '/__chiridion_auth/callback';

/**
 * Resolve an exact custom domain hostname to a worker route.
 */
async function resolveCustomDomainRoute(
  env: Env,
  hostname: string
): Promise<{ scriptName: string; orgSlug: string; dispatchScriptName: string } | null> {
  const kvData = await env.APP_KV.get(`custom_domain_host:${hostname}`);
  if (!kvData) return null;

  try {
    const data = JSON.parse(kvData) as {
      org_slug: string;
      script_name: string;
      dispatch_script_name?: string;
    };
    const dispatchScriptName = data.dispatch_script_name ?? `${data.script_name}--${data.org_slug}`;
    console.log(`[dispatcher] Custom domain route: ${hostname} -> ${dispatchScriptName}`);
    return {
      scriptName: data.script_name,
      orgSlug: data.org_slug,
      dispatchScriptName,
    };
  } catch (e) {
    console.error(`[dispatcher] Error parsing custom domain host data for ${hostname}:`, e);
  }
  return null;
}

async function fetchPlatformWorkspaceApp(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const hostname = url.hostname;

  const dispatchScriptName = request.headers.get(PLATFORM_DISPATCH_SCRIPT_HEADER)?.trim();
  const scriptName = request.headers.get(PLATFORM_DISPATCH_SCRIPT_NAME_HEADER)?.trim();
  const forwardedRequest = preparePlatformDispatchRequest(request);

  if (dispatchScriptName && scriptName) {
    return dispatchToWorker(
      forwardedRequest,
      env,
      ctx,
      dispatchScriptName,
      scriptName,
    );
  }

  const route = parseWorkerRoute(hostname, env);
  if (route) {
    return dispatchToWorker(
      forwardedRequest,
      env,
      ctx,
      route.dispatchScriptName,
      route.scriptName,
    );
  }

  const customDomainRoute = await resolveCustomDomainRoute(env, hostname);
  if (customDomainRoute) {
    return dispatchToWorker(
      forwardedRequest,
      env,
      ctx,
      customDomainRoute.dispatchScriptName,
      customDomainRoute.scriptName,
    );
  }

  return new Response(
    JSON.stringify({ error: 'Not a workspace deployed app hostname' }),
    { status: 400, headers: { 'Content-Type': 'application/json' } },
  );
}

/** Internal WfP service binding: no public same-zone subrequest is involved. */
export class LiveMigrationAuthority extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    return await handleLiveAuthority(request, this.env, this.ctx) ?? new Response('Not found', { status: 404 });
  }
}
export async function handleLiveAuthority(request: Request, env: Env, scope: RpcStreamForwardScope): Promise<Response | null> {
  const url = new URL(request.url);
    if (['/__chiridion_migrate/live-ownership', '/__chiridion_migrate/live-forward', '/__chiridion_migrate/live-probe'].includes(url.pathname) && request.method === 'POST') {
      const bodyText = await request.text();
      if (new TextEncoder().encode(bodyText).byteLength > 4 * 1024 * 1024) return new Response('Live RPC envelope exceeds 4 MiB', { status: 413 });
      try {
        const body = JSON.parse(bodyText) as { dispatchScriptName: string; className: string; objectId: string; migrationId: string; kind?: string; method?: string; args?: unknown; request?: Parameters<typeof decodeLiveRequest>[0]; hop?: number };
        if (![body.dispatchScriptName, body.className, body.objectId, body.migrationId].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)) return new Response('Invalid identity', { status: 400 });
        const master = env.MIGRATION_HMAC_SECRET?.trim();
        const valid = master && await verifyMigrationSignature(await deriveLiveSourceSecret(master, body.dispatchScriptName),
          `${url.pathname}:${await sha256HexString(bodyText)}`, request.headers.get(MIGRATION_SIG_HEADER), request.headers.get(MIGRATION_TS_HEADER));
        if (!valid) return new Response('Forbidden', { status: 403 });
        if (!env.R2_BUCKET) throw new Error('Live ownership authority unavailable');
        if (url.pathname.endsWith('/live-probe')) {
          await env.R2_BUCKET.get(`dynamic-live-gate/${encodeURIComponent(body.dispatchScriptName)}.json`);
          return Response.json({ ok: true, app: body.dispatchScriptName, authority: 'service-binding' });
        }
        if (url.pathname.endsWith('/live-ownership')) {
          const result = await resolveLiveOwnership(env.R2_BUCKET, body.dispatchScriptName, body, body.migrationId);
          return Response.json({ ownership: result.ownership, migrationId: body.migrationId });
        }
        const pointer = await readLiveObjectOwnership(env.R2_BUCKET, body.dispatchScriptName, body.className, body.objectId);
        if (!pointer || pointer.live_migration.migrationId !== body.migrationId || pointer.live_migration.state !== 'committed') {
          return new Response('Object ownership has not committed', { status: 503, headers: { 'Retry-After': '1' } });
        }
        if (!env.TENANT_DO_SUPERVISOR) throw new Error('Dynamic supervisor unavailable');
        if (!Number.isInteger(body.hop) || body.hop! < 1 || body.hop! > 4) throw new Error('Invalid live forwarding hop');
        const objectId = pointer.live_migration.objectId;
        const supervisorKey = `${body.dispatchScriptName}:${body.className}:${objectId}`;
        const identity = { supervisorKey, dispatchScriptName: body.dispatchScriptName, className: body.className, objectId,
          bundleR2Key: pointer.bundle_r2_key, runtimeMode: 'dynamic' as const };
        const stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
        if (body.kind === 'rpc') {
          if (!body.method || body.method === 'fetch' || body.method.startsWith('__chiridion')) throw new Error('Invalid forwarded RPC method');
          const args = decodeLiveValue(body.args);
          if (!Array.isArray(args)) throw new Error('Invalid forwarded RPC arguments');
          try {
            // Keep failures as data across the supervisor hop, then detach both
            // the JSON result and any customer error before disposing its pipeline.
            // Encode inside unwrap: live RPC cannot transport streams/capabilities.
            const value = await forwardRpcResult(scope,
              stub.rpcCall(identity, body.method, args, { errorsAsValues: true }),
              (reply) => encodeLiveValue(unwrapRpcOutcome(reply)));
            return Response.json({ ok: true, value });
          } catch (error) {
            return Response.json({ ok: false, customerError: true, name: error instanceof Error ? error.name : 'Error', error: error instanceof Error ? error.message : String(error) }, { status: 422 });
          } finally {
            disposeRpcResource(stub);
          }
        }
        if (body.kind !== 'fetch' || !body.request) throw new Error('Invalid forwarded request');
        const forwarded = decodeLiveRequest(body.request);
        forwarded.headers.set('x-chiridion-app-id', body.dispatchScriptName);
        forwarded.headers.set('x-chiridion-do-class', body.className);
        forwarded.headers.set('x-chiridion-do-id', objectId);
        forwarded.headers.set('x-chiridion-supervisor-key', supervisorKey);
        forwarded.headers.set('x-chiridion-runtime-mode', 'dynamic');
        forwarded.headers.set('x-chiridion-live-forward', String(body.hop));
        try { return await stub.fetch(forwarded); }
        catch (error) { return Response.json({ customerError: true, name: error instanceof Error ? error.name : 'Error', error: error instanceof Error ? error.message : String(error) }, { status: 500 }); }
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 503, headers: { 'Retry-After': '1' } });
      }
    }

  return null;
}

/**
 * Default dispatcher entrypoint: public HTTP routing via fetch(), trusted platform
 * workspace-app fetches via fetchWorkspaceApp() RPC from the main app worker.
 *
 * Service bindings are only invocable from workers we configure, so fetchWorkspaceApp
 * skips browser auth. Use the default export (no named service-binding entrypoint) so
 * dispatch-namespace subrequests do not inherit a named entrypoint context.
 */
export default class DispatcherEntrypoint extends WorkerEntrypoint<Env> {
  async fetchWorkspaceApp(request: Request): Promise<Response> {
    return fetchPlatformWorkspaceApp(request, this.env, this.ctx);
  }

  async fetch(request: Request): Promise<Response> {
    const env = this.env;
    const ctx = this.ctx;
    const url = new URL(request.url);
    const hostname = getRequestHostname(request, url);

    // Observational only. Do not resolve a name, import, initialize an identity,
    // wake a tenant constructor, or manufacture a destination to make this pass.
    if (url.pathname === '/__chiridion_migrate/verify-read' && request.method === 'GET') {
      const script = url.searchParams.get('dispatchScriptName') ?? '';
      const className = url.searchParams.get('className') ?? '';
      const objectId = url.searchParams.get('objectId') ?? '';
      const sourceHexId = url.searchParams.get('sourceHexId') ?? '';
      if (!/^[A-Za-z0-9_-]+--[A-Za-z0-9_-]+$/.test(script) ||
        !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(className) ||
        !objectId || objectId.length > 256 || objectId.includes(':') && !/^(?:name|unique):[^:]+$/.test(objectId) ||
        !/^[0-9a-f]{64}$/.test(sourceHexId)) {
        return Response.json({ ok: false, errorCode: 'READ_ONLY_IDENTITY_INVALID' }, { status: 400 });
      }
      const secret = env.MIGRATION_HMAC_SECRET?.trim();
      const valid = secret && await verifyMigrationSignature(secret,
        `verify-read:${script}:${className}:${objectId}:${sourceHexId}`,
        request.headers.get(MIGRATION_SIG_HEADER), request.headers.get(MIGRATION_TS_HEADER));
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.TENANT_DO_SUPERVISOR) return Response.json({ ok: false, errorCode: 'READ_ONLY_UNAVAILABLE' }, { status: 409 });
      const supervisorKey = `${script}:${className}:${objectId}`;
      const stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
      try {
        const result = await forwardRpcResult(ctx, stub.getReadOnlySqlSnapshot({ dispatchScriptName: script, className, objectId, sourceHexId }));
        return Response.json({ ok: true, ...result });
      } catch {
        return Response.json({ ok: false, errorCode: 'READ_ONLY_DESTINATION_NOT_VERIFIABLE' }, { status: 409 });
      } finally {
        disposeRpcResource(stub);
      }
    }

    if (url.pathname === '/__chiridion_migrate/live' && request.method === 'POST') {
      const bodyText = await request.text();
      const secret = env.MIGRATION_HMAC_SECRET?.trim();
      const canonical = `${url.pathname}:${await sha256HexString(bodyText)}`;
      const valid = secret && await verifyMigrationSignature(secret, canonical,
        request.headers.get(MIGRATION_SIG_HEADER), request.headers.get(MIGRATION_TS_HEADER));
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.TENANT_DO_SUPERVISOR) return Response.json({ ok: false, error: 'TENANT_DO_SUPERVISOR not configured' }, { status: 500 });
      try {
        const body = JSON.parse(bodyText) as {
          dispatchScriptName: string; className: string; objectId: string; bundleR2Key?: string;
          migrationId: string; action: 'claim' | 'cancel-claim' | 'start' | 'step' | 'status' | 'verify' | 'switch' | 'abort' | 'finish' | 'restore-done' | 'mutation-check' | 'mutation-acquire' | 'mutation-release'; force?: boolean;
          budgetMs?: number; pageSize?: number; fenceMs?: number;
          inventory?: Array<{ className: string; objectId: string }>;
          restoreToken?: string; mutationToken?: string; mutationKind?: string;
        };
        if (![body.dispatchScriptName, body.className, body.objectId, body.migrationId].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256) ||
          !['claim', 'cancel-claim', 'start', 'step', 'status', 'verify', 'switch', 'abort', 'finish', 'restore-done', 'mutation-check', 'mutation-acquire', 'mutation-release'].includes(body.action) ||
          [body.budgetMs, body.pageSize, body.fenceMs].some(v => v !== undefined && (!Number.isFinite(v) || v <= 0))) {
          return Response.json({ ok: false, error: 'Invalid live migration request' }, { status: 400 });
        }
        if (body.action === 'mutation-check' || body.action === 'mutation-acquire' || body.action === 'mutation-release') {
          if (!env.R2_BUCKET) throw new Error('R2 is required to exclude a live migration');
          if (body.action === 'mutation-check') await assertNoLiveMigration(env.R2_BUCKET, body.dispatchScriptName);
          else if (body.action === 'mutation-acquire') return Response.json({ ok: true, token: await acquireLiveMutation(env.R2_BUCKET, body.dispatchScriptName, body.mutationKind ?? 'legacy') });
          else { if (!body.mutationToken) throw new Error('Missing mutation token'); await releaseLiveMutation(env.R2_BUCKET, body.dispatchScriptName, body.mutationToken); }
          return Response.json({ ok: true });
        }
        assertLiveExecutionPolicy({ namespace: env.CF_DISPATCH_NAMESPACE, allowedScript: env.LIVE_MIGRATION_SCRIPT, script: body.dispatchScriptName });
        if (body.action === 'restore-done') throw new Error('Plain restoration is disabled: retain the WfP bridge after abort');
        if (body.action === 'finish') {
          if (!env.R2_BUCKET || !Array.isArray(body.inventory) || body.inventory.some(item => !item || typeof item.className !== 'string' || typeof item.objectId !== 'string')) throw new Error('A complete object inventory is required');
          const registry = await getWorkerAccessInfo(env.APP_KV, body.dispatchScriptName);
          if (!registry) throw new Error('Missing WfP app registry');
          const result = await finishLiveApp(env.R2_BUCKET, body.dispatchScriptName, registry, body.inventory);
          let registryUpdated = false;
          if (result.pointer) {
            try { await env.APP_KV.put(`script:${body.dispatchScriptName}`, JSON.stringify(result.pointer)); registryUpdated = true; }
            catch { /* R2 is committed; stale KV continues through the WfP forwarding wrapper. */ }
          }
          return Response.json({ ok: true, status: result.pointer ? 'app_committed' : 'objects_remaining', remaining: result.remaining, registryUpdated });
        }
        const prior = env.R2_BUCKET ? await readLiveObjectOwnership(env.R2_BUCKET, body.dispatchScriptName, body.className, body.objectId) : null;
        const canonicalObjectId = prior?.live_migration.objectId ?? body.objectId;
        const supervisorKey = `${body.dispatchScriptName}:${body.className}:${canonicalObjectId}`;
        const stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
        const result = await stub.liveMigration({ supervisorKey, dispatchScriptName: body.dispatchScriptName,
          className: body.className, objectId: canonicalObjectId, bundleR2Key: body.bundleR2Key }, { ...body, action: body.action });
        return Response.json({ ok: true, supervisorKey, ...result });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 409 });
      }
    }

    if (url.pathname === LEGACY_CONFLICT_PATH && request.method === 'POST') {
      let body: LegacyConflictRequest;
      try {
        body = parseLegacyConflictRequest(await request.json());
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : 'Invalid conflict request' }, { status: 400 });
      }
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const valid = secret && await verifyMigrationSignature(
        secret, legacyConflictSigningScope(body),
        request.headers.get(MIGRATION_SIG_HEADER), request.headers.get(MIGRATION_TS_HEADER),
      );
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.TENANT_DO_SUPERVISOR) {
        return Response.json({ ok: false, error: 'TENANT_DO_SUPERVISOR not configured' }, { status: 500 });
      }
      let stub: DurableObjectStub<TenantObjectSupervisorDO> | undefined;
      try {
        let hexId = body.hexId;
        let discovery: { hexId: string; source: 'shim' | 'metadata'; metadataHexIds: string[] } | undefined;
        if (!hexId) {
          const objectId = canonicalLegacyName(body.name);
          const namedIdentity = {
            dispatchScriptName: body.dispatchScriptName, className: body.className, objectId,
            supervisorKey: `${body.dispatchScriptName}:${body.className}:${objectId}`,
          };
          const namedStub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(namedIdentity.supervisorKey));
          try {
            const resolved = await forwardRpcResult<Awaited<ReturnType<TenantObjectSupervisorDO['resolveLegacyConflictName']>>>(
              ctx, namedStub.resolveLegacyConflictName(namedIdentity, body.name),
            );
            discovery = resolved;
            hexId = resolved.hexId.toLowerCase();
            if (!/^[0-9a-f]{64}$/.test(hexId)) throw new Error('Name resolution returned an invalid WfP hex id');
          } finally {
            disposeRpcResource(namedStub);
          }
        }
        const identity = {
          dispatchScriptName: body.dispatchScriptName, className: body.className, objectId: hexId,
          supervisorKey: `${body.dispatchScriptName}:${body.className}:${hexId}`,
        };
        stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(identity.supervisorKey));
        const call = body.apply
          ? stub.resolveLegacyConflict(identity, body.name, body.expectedRevision!, body.winner)
          : stub.inspectLegacyConflict(identity, body.name);
        type ConflictResult = Awaited<ReturnType<TenantObjectSupervisorDO['resolveLegacyConflict']>> |
          Awaited<ReturnType<TenantObjectSupervisorDO['inspectLegacyConflict']>>;
        const result = await forwardRpcResult<ConflictResult>(ctx, call);
        return Response.json({ ok: true, result: { ...result, ...(discovery ? { discovery } : {}) } });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : 'Conflict operation failed' }, { status: body.apply ? 409 : 500 });
      } finally {
        disposeRpcResource(stub);
      }
    }

    if (url.pathname === '/__chiridion_migrate/import' && request.method === 'POST') {
      const startedAt = Date.now();
      let diagnostic: ReturnType<typeof createRouterDiagnostic>;
      let stub: DurableObjectStub<TenantObjectSupervisorDO> | undefined;
      let identity: { dispatchScriptName: string; className: string; objectId: string } | undefined;
      const failure = (error: unknown, status = 500) => {
        const result = normalizeImportError(error, { httpStatus: status });
        diagnostic?.error('supervisor_call.error', error);
        // Emit a safe record even when authentication/JSON parsing fails before
        // a supervisor exists. No source body, tenant text, or arbitrary code.
        try {
          console.error('tenant_import_failure', {
            component: 'dispatcher.import', phase: result.phase,
            errorCode: result.errorCode, retryable: result.retryable,
            errorName: result.errorName, sourceHttpStatus: result.sourceHttpStatus,
            shimVersion: result.shimVersion, responseKind: result.responseKind,
            sourceBody: result.sourceBody,
            elapsedMs: Math.max(0, Date.now() - startedAt),
            ...(identity ? {
              appHash: diagnosticId(identity.dispatchScriptName),
              classHash: diagnosticId(identity.className),
              objectHash: diagnosticId(identity.objectId),
            } : {}),
          });
        } catch { /* Diagnostics cannot change the import result. */ }
        return Response.json(result, {
          status: status === 500 && result.retryable ? 503 : status,
          ...(result.retryAfterSeconds ? { headers: { 'Retry-After': String(result.retryAfterSeconds) } } : {}),
        });
      };
      try {
        const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
        const valid = secret
          ? await verifyMigrationSignature(
              secret,
              url.pathname,
              request.headers.get(MIGRATION_SIG_HEADER),
              request.headers.get(MIGRATION_TS_HEADER),
            )
          : false;
        if (!valid) return failure({ errorCode: 'IMPORT_ACCESS_DENIED' }, 403);
        if (!env.TENANT_DO_SUPERVISOR) {
          return failure({ errorCode: 'IMPORT_CONFIGURATION_ERROR' });
        }
        let body: {
          dispatchScriptName: string;
          className: string;
          objectId: string;
          force?: boolean;
          resume?: boolean;
          budgetMs?: number;
          orgId?: string;
          holdAlarmUntilCutover?: boolean;
          pendingByHex?: boolean;
        };
        try {
          body = await request.json();
        } catch {
          return failure({ errorCode: 'IMPORT_INVALID_REQUEST' }, 400);
        }
        if (!body || typeof body.dispatchScriptName !== 'string' || !body.dispatchScriptName ||
            typeof body.className !== 'string' || !body.className ||
            typeof body.objectId !== 'string' || !body.objectId) {
          return failure({ errorCode: 'IMPORT_INVALID_REQUEST' }, 400);
        }
        identity = body;
        const supervisorKey = `${body.dispatchScriptName}:${body.className}:${body.objectId}`;
        diagnostic = createRouterDiagnostic(body, 'dispatcher.import');
        diagnostic?.phase('start', {
          force: body.force === true,
          resume: body.resume === true,
          pendingByHex: body.pendingByHex === true,
        });
        stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
        diagnostic?.phase('supervisor_call.start');
        const outcome = await forwardRpcResult<Awaited<ReturnType<TenantObjectSupervisorDO['migrateFromWfpShimResult']>>>(ctx, stub.migrateFromWfpShimResult(
          { supervisorKey, dispatchScriptName: identity.dispatchScriptName, className: identity.className, objectId: identity.objectId },
          {
            force: body.force,
            resume: body.resume,
            budgetMs: body.budgetMs,
            orgId: body.orgId,
            holdAlarmUntilCutover: body.holdAlarmUntilCutover === true,
            pendingByHex: body.pendingByHex === true,
            ...(diagnostic ? { diagnostic: diagnostic.context } : {}),
          },
        ));
        if (!outcome.ok) return failure(outcome);
        const result = outcome.value;
        diagnostic?.phase('supervisor_call.ok', { status: result.status });
        return Response.json({ ok: true, supervisorKey, ...result });
      } catch (error) {
        return failure(error);
      } finally {
        disposeRpcResource(stub);
      }
    }

    if (url.pathname === '/__chiridion_migrate/alarm-discovered' && request.method === 'POST') {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const body = (await request.json()) as {
        dispatchScriptName?: string;
        className: string;
        hexId: string;
      };
      const dispatchScriptName =
        body.dispatchScriptName?.trim() || url.searchParams.get('appId')?.trim() || '';
      const valid = secret && dispatchScriptName && body.className && body.hexId
        ? await verifyMigrationSignature(
            secret,
            `alarm:${body.className}:${body.hexId}`,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.TENANT_DO_SUPERVISOR) {
        return Response.json({ ok: false, error: 'TENANT_DO_SUPERVISOR not configured' }, { status: 500 });
      }
      const supervisorKey = `${dispatchScriptName}:${body.className}:${body.hexId}`;
      const stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
      const result = await stub.migrateFromWfpShim({
        supervisorKey,
        dispatchScriptName,
        className: body.className,
        objectId: body.hexId,
      });
      return Response.json({ ok: true, supervisorKey, ...result });
    }

    // Signed operator repair: re-arm one dead alarm chain once (see rearmAlarmOnce). Signed over the
    // exact shard target; skips when an alarm is already pending, so retries are harmless.
    if (url.pathname === '/__chiridion_migrate/rearm-alarm' && request.method === 'POST') {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const dispatchScriptName = url.searchParams.get('dispatchScriptName')?.trim() || '';
      const className = url.searchParams.get('className')?.trim() || '';
      const objectId = url.searchParams.get('objectId')?.trim() || '';
      const valid = secret && dispatchScriptName && className && objectId
        ? await verifyMigrationSignature(
            secret,
            `rearm-alarm:${dispatchScriptName}:${className}:${objectId}`,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.TENANT_DO_SUPERVISOR) {
        return Response.json({ ok: false, error: 'TENANT_DO_SUPERVISOR not configured' }, { status: 500 });
      }
      const supervisorKey = `${dispatchScriptName}:${className}:${objectId}`;
      const stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
      return Response.json({ ok: true, supervisorKey, ...(await stub.rearmAlarmOnce()) });
    }

    if (url.pathname === '/__chiridion_migrate/fetch-wfp-asset' && request.method === 'GET') {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const script = url.searchParams.get('script')?.trim() || '';
      const assetPath = url.searchParams.get('path')?.trim() || '/';
      const valid = secret && script
        ? await verifyMigrationSignature(
            secret,
            `wfp-asset:${script}:${assetPath}`,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.DISPATCHER) {
        return new Response('DISPATCHER not configured', { status: 500 });
      }
      const normalizedPath = assetPath.startsWith('/') ? assetPath : `/${assetPath}`;
      const worker = env.DISPATCHER.get(script);
      return worker.fetch(
        new Request(`https://${script}.camelai.app${normalizedPath}`, { method: 'GET' }),
      );
    }

    if (url.pathname === '/__chiridion_migrate/backfill-assets' && request.method === 'POST') {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const body = (await request.json().catch(() => null)) as {
        script?: string;
        seedPaths?: string[];
        dryRun?: boolean;
        force?: boolean;
        seedFromBundle?: boolean;
      } | null;
      const script = body?.script?.trim() || '';
      const valid = secret && script
        ? await verifyMigrationSignature(
            secret,
            `backfill-assets:${script}`,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.DISPATCHER || !env.R2_BUCKET || !env.APP_KV) {
        return Response.json({ ok: false, error: 'DISPATCHER/R2_BUCKET/APP_KV not configured' }, { status: 500 });
      }

      const kvKey = `selfhost:assets:${script}`;
      const existingRaw = await env.APP_KV.get(kvKey);
      const existingRecord = existingRaw
        ? (JSON.parse(existingRaw) as {
            schemaVersion?: number;
            appId?: string;
            createdAt?: string;
            manifest?: Record<string, { hash: string; size: number; contentType: string }>;
          })
        : null;
      if (existingRecord && !body?.force) {
        return Response.json({ dispatchScriptName: script, status: 'skipped', reason: 'already_has_assets_mirror' });
      }

      const normalizeRelPath = (raw: string): string | null => {
        const cleaned = raw.split('?')[0]!.split('#')[0]!.replace(/^\/+/, '').trim();
        if (!cleaned || cleaned.includes('..') || cleaned.startsWith('http://') || cleaned.startsWith('https://') || cleaned.startsWith('data:')) {
          return null;
        }
        if (!/\.[A-Za-z0-9]{1,12}$/.test(cleaned)) return null;
        return cleaned;
      };
      const extractPaths = (text: string, baseDir = ''): string[] => {
        const found = new Set<string>();
        for (const m of text.matchAll(/["'`(](\/(?:assets|images|img|fonts|icons|static|_assets|src)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,12})["'`)]/g)) {
          const p = normalizeRelPath(m[1]!);
          if (p) found.add(p);
        }
        // Also catch root-level static files referenced in bundles/HTML (e.g. "/undhari-logo.png", "/hero.jpeg")
        for (const m of text.matchAll(/["'`](\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif|svg|ico|woff2?|ttf|css|js|webmanifest|json))["'`]/gi)) {
          const p = normalizeRelPath(m[1]!);
          if (p) found.add(p);
        }
        for (const m of text.matchAll(/(?:href|src)=["']([^"']+\.[A-Za-z0-9]{1,12}(?:\?[^"']*)?)["']/g)) {
          const raw = m[1]!;
          if (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('//') || raw.startsWith('data:')) continue;
          const p = normalizeRelPath(raw.startsWith('./') && baseDir ? `${baseDir}/${raw.slice(2)}` : raw);
          if (p) found.add(p);
        }
        if (baseDir) {
          for (const m of text.matchAll(/["'`(](\.\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,12})["'`)]/g)) {
            const p = normalizeRelPath(`${baseDir}/${m[1]!.slice(2)}`);
            if (p) found.add(p);
          }
        }
        return [...found];
      };

      const standardPaths = [
        'favicon.svg', 'favicon.ico', 'favicon-16x16.png', 'favicon-32x32.png',
        'apple-touch-icon.png', 'android-chrome-192x192.png', 'android-chrome-512x512.png',
        'site.webmanifest', 'manifest.webmanifest', 'manifest.json', 'robots.txt', 'og-image.png', 'index.html',
      ];
      const queue = new Set<string>(body?.force ? [] : standardPaths);
      for (const s of body?.seedPaths ?? []) {
        const p = normalizeRelPath(s);
        if (p) queue.add(p);
      }

      if (body?.seedFromBundle) {
        try {
          const regRaw = await env.APP_KV.get(`script:${script}`);
          const reg = regRaw ? (JSON.parse(regRaw) as { bundle_r2_key?: string; has_assets?: boolean }) : null;
          if (reg?.bundle_r2_key) {
            const obj = await env.R2_BUCKET.get(reg.bundle_r2_key);
            if (obj) {
              const bundle = (await obj.json()) as { modules?: Record<string, { content?: string }> };
              for (const mod of Object.values(bundle.modules ?? {})) {
                if (typeof mod?.content === 'string') {
                  for (const p of extractPaths(mod.content)) queue.add(p);
                }
              }
            }
          }
        } catch {
          // Best-effort bundle scan
        }
      }

      const worker = env.DISPATCHER.get(script);
      if (!body?.seedFromBundle) {
        try {
          const rootResp = await worker.fetch(new Request(`https://${script}.camelai.app/`, { method: 'GET' }));
          if (rootResp.status === 200) {
            const html = await rootResp.text();
            for (const p of extractPaths(html)) queue.add(p);
          }
        } catch {
          // Ignore root fetch failure; seedPaths may still succeed
        }
      }

      const existingManifest = existingRecord?.manifest ?? {};
      const manifest: Record<string, { hash: string; size: number; contentType: string }> = {
        ...existingManifest,
      };
      const visited = new Set<string>();
      // When refreshing an existing manifest, skip paths already present in manifest!
      const pending = [...queue].filter((p) => !(body?.force && p in existingManifest));
      const dryRun = Boolean(body?.dryRun);
      let addedCount = 0;

      if (body?.force && pending.length === 0) {
        return Response.json({
          dispatchScriptName: script,
          status: 'up_to_date',
          existingCount: Object.keys(existingManifest).length,
          checkedPaths: queue.size,
        });
      }

      while (pending.length > 0 && visited.size < 300) {
        const batch: string[] = [];
        while (batch.length < 8 && pending.length > 0 && visited.size + batch.length < 300) {
          const next = pending.shift()!;
          if (!visited.has(next)) {
            visited.add(next);
            batch.push(next);
          }
        }
        if (batch.length === 0) break;

        await Promise.all(
          batch.map(async (relPath) => {
            try {
              const resp = await worker.fetch(
                new Request(`https://${script}.camelai.app/${relPath}`, { method: 'GET' }),
              );
              if (resp.status !== 200) return;
              const contentType = (resp.headers.get('content-type') || 'application/octet-stream').split(';')[0]!.trim();
              const buf = await resp.arrayBuffer();
              if (buf.byteLength === 0) return;
              if (!relPath.endsWith('.html') && contentType === 'text/html') return;

              if (
                (contentType.includes('javascript') || contentType === 'text/css' || relPath.endsWith('.js') || relPath.endsWith('.css')) &&
                buf.byteLength < 5 * 1024 * 1024
              ) {
                const text = new TextDecoder().decode(buf);
                const slash = relPath.lastIndexOf('/');
                const baseDir = slash >= 0 ? relPath.slice(0, slash) : '';
                for (const nextPath of extractPaths(text, baseDir)) {
                  if (!visited.has(nextPath) && !(body?.force && nextPath in manifest)) {
                    pending.push(nextPath);
                  }
                }
              }

              const digestBuf = await crypto.subtle.digest('SHA-256', buf);
              const hash = Array.from(new Uint8Array(digestBuf))
                .map((b) => b.toString(16).padStart(2, '0'))
                .join('');
              if (!dryRun) {
                await env.R2_BUCKET!.put(`selfhost-assets/${script}/${hash}`, buf, {
                  httpMetadata: { contentType },
                });
              }
              manifest[relPath] = { hash, size: buf.byteLength, contentType };
              addedCount += 1;
            } catch {
              // Skip individual asset errors
            }
          }),
        );
      }

      const assetCount = Object.keys(manifest).length;
      if (addedCount === 0 && !existingRecord) {
        return Response.json({ dispatchScriptName: script, status: 'skipped', reason: 'no_static_assets_discovered' });
      }
      if (addedCount === 0 && existingRecord) {
        return Response.json({ dispatchScriptName: script, status: 'up_to_date', existingCount: assetCount, checkedPaths: queue.size });
      }
      if (!dryRun) {
        await env.APP_KV.put(
          kvKey,
          JSON.stringify({
            schemaVersion: 1,
            appId: script,
            createdAt: new Date().toISOString(),
            manifest,
          }),
        );
      }
      return Response.json({
        dispatchScriptName: script,
        status: dryRun ? 'dry_run_ready' : existingRecord ? 'repaired' : 'backfilled',
        addedCount,
        assetCount,
        samplePaths: Object.keys(manifest).slice(-8),
      });
    }

    if (url.pathname === '/__chiridion_migrate/alarm-hold' && request.method === 'POST') {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const dispatchScriptName = url.searchParams.get('dispatchScriptName')?.trim() || '';
      const className = url.searchParams.get('className')?.trim() || '';
      const objectId = url.searchParams.get('objectId')?.trim() || '';
      const valid = secret && dispatchScriptName && className && objectId
        ? await verifyMigrationSignature(
            secret,
            `alarm-hold:${dispatchScriptName}:${className}:${objectId}`,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.TENANT_DO_SUPERVISOR) {
        return Response.json({ ok: false, error: 'TENANT_DO_SUPERVISOR not configured' }, { status: 500 });
      }
      const body = (await request.json()) as { action?: string };
      if (body.action !== 'release' && body.action !== 'cancel') {
        return Response.json({ ok: false, error: 'Expected alarm hold action release or cancel' }, { status: 400 });
      }
      const supervisorKey = `${dispatchScriptName}:${className}:${objectId}`;
      const stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
      return Response.json({ ok: true, supervisorKey, ...(await stub.finishMigrationAlarmHold(body.action)) });
    }

    // Operator read-only views for a lazy import. Both are signed over the exact target so a
    // signature for one shard cannot read another; neither writes to the source or the supervisor.
    if (
      (url.pathname === '/__chiridion_migrate/shim-read' || url.pathname === '/__chiridion_migrate/status') &&
      request.method === 'GET'
    ) {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const dispatchScriptName = url.searchParams.get('dispatchScriptName')?.trim() || '';
      const className = url.searchParams.get('className')?.trim() || '';
      const objectId = url.searchParams.get('objectId')?.trim() || '';
      const isShimRead = url.pathname === '/__chiridion_migrate/shim-read';
      const op = isShimRead ? url.searchParams.get('op')?.trim() || '' : 'status';
      const target = `${op}:${dispatchScriptName}:${className}:${objectId}`;
      const valid = secret && dispatchScriptName && className && objectId
        ? await verifyMigrationSignature(
            secret,
            target,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });

      if (!isShimRead) {
        if (!env.TENANT_DO_SUPERVISOR) {
          return Response.json({ ok: false, error: 'TENANT_DO_SUPERVISOR not configured' }, { status: 500 });
        }
        const supervisorKey = `${dispatchScriptName}:${className}:${objectId}`;
        const stub = env.TENANT_DO_SUPERVISOR.get(env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey));
        return Response.json({ ok: true, supervisorKey, ...(await stub.getMigrationStatus()) });
      }

      // Only the shim's read-only exports; never /__migrate/freeze (it writes the frozen flag).
      const READ_OPS: Record<string, string[]> = {
        'resolve-id': [],
        'export-sql': ['table', 'afterRowid', 'limit'],
        'export-kv': ['afterKey', 'limit'],
        'verify-counts': [],
      };
      const allowed = READ_OPS[op];
      if (!allowed) return Response.json({ ok: false, error: `Unsupported op: ${op}` }, { status: 400 });
      if (!env.DISPATCHER) {
        return Response.json({ ok: false, error: 'DISPATCHER not configured' }, { status: 500 });
      }
      const shimPath = `/__migrate/${op}`;
      const shimUrl = new URL(`https://migrate.internal${shimPath}`);
      shimUrl.searchParams.set('className', className);
      shimUrl.searchParams.set('objectId', objectId);
      for (const key of allowed) {
        const value = url.searchParams.get(key);
        if (value !== null) shimUrl.searchParams.set(key, value);
      }
      const ts = Date.now();
      const shimSig = await signMigrationRequest(secret, shimPath, ts);
      const shimResp = await env.DISPATCHER.get(dispatchScriptName).fetch(
        new Request(shimUrl.toString(), {
          method: 'GET',
          headers: { [MIGRATION_TS_HEADER]: String(ts), [MIGRATION_SIG_HEADER]: shimSig },
        }),
      );
      return new Response(shimResp.body, {
        status: shimResp.ok ? 200 : 502,
        headers: {
          'Content-Type': shimResp.headers.get('Content-Type') || 'application/json',
          'X-Chiridion-Shim-Source-Status': String(shimResp.status),
        },
      });
    }

    if (url.pathname === '/__chiridion_migrate/export-secrets' && request.method === 'POST') {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const body = (await request.json()) as { dispatchScriptName?: string };
      const dispatchScriptName = body.dispatchScriptName?.trim() || '';
      const valid = secret && dispatchScriptName
        ? await verifyMigrationSignature(
            secret,
            `export-secrets:${dispatchScriptName}`,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.DISPATCHER || !env.R2_BUCKET) {
        return Response.json({ ok: false, error: 'DISPATCHER or R2_BUCKET not configured' }, { status: 500 });
      }
      const ts = Date.now();
      const shimSig = await signMigrationRequest(secret, '/__migrate/export-secrets', ts);
      const shimResp = await env.DISPATCHER.get(dispatchScriptName).fetch(
        new Request('https://migrate.internal/__migrate/export-secrets', {
          method: 'POST',
          headers: {
            [MIGRATION_TS_HEADER]: String(ts),
            [MIGRATION_SIG_HEADER]: shimSig,
          },
        }),
      );
      if (!shimResp.ok) {
        return Response.json(
          {
            ok: false,
            error: `WfP shim export-secrets failed (${shimResp.status}): ${(await shimResp.text()).slice(0, 256)}`,
          },
          { status: 502 },
        );
      }
      const payload = (await shimResp.json()) as { ok?: boolean; secrets?: Record<string, string> };
      const secrets = payload.secrets ?? {};
      const secretNames = Object.keys(secrets).sort();
      const envelope = await encryptSecretsPayload(secret, secrets);
      await env.R2_BUCKET.put(dynamicSecretsR2Key(dispatchScriptName), JSON.stringify(envelope), {
        httpMetadata: { contentType: 'application/json' },
      });
      // Never return plaintext secret values — only names & count.
      return Response.json({
        ok: true,
        dispatchScriptName,
        secretCount: secretNames.length,
        secretNames,
      });
    }

    if (url.pathname === '/__chiridion_migrate/worker-logs' && request.method === 'GET') {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const script = url.searchParams.get('script')?.trim() || '';
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') || '30')));
      const valid = secret && script
        ? await verifyMigrationSignature(
            secret,
            `worker-logs:${script}`,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.WORKER_LOGS) {
        return Response.json({ ok: false, error: 'WORKER_LOGS not configured' }, { status: 500 });
      }
      const logsStub = env.WORKER_LOGS.get(env.WORKER_LOGS.idFromName(script));
      // Enable on-demand live tailing for 15 minutes whenever ops inspects worker logs.
      const enableTail = env.APP_KV
        ? env.APP_KV.put(`logs-tail-enabled:${script}`, '1', { expirationTtl: 900 }).catch(() => {})
        : Promise.resolve();
      const [logs, stats] = await Promise.all([
        logsStub.getLogs({ limit }),
        logsStub.getStats(),
        enableTail,
      ]);
      return Response.json({ ok: true, script, stats, logs });
    }

    if (url.pathname === '/__chiridion_migrate/project-wrangler-bindings' && request.method === 'GET') {
      const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
      const projectId = url.searchParams.get('projectId')?.trim() || '';
      const valid = secret && projectId
        ? await verifyMigrationSignature(
            secret,
            `project-wrangler:${projectId}`,
            request.headers.get(MIGRATION_SIG_HEADER),
            request.headers.get(MIGRATION_TS_HEADER),
          )
        : false;
      if (!valid) return new Response('Forbidden', { status: 403 });
      if (!env.WORKSPACE_FS) {
        return Response.json({ ok: false, error: 'WORKSPACE_FS not configured' }, { status: 500 });
      }
      const stub = env.WORKSPACE_FS.get(env.WORKSPACE_FS.idFromName(projectId));
      const candidatePaths = ['/wrangler.jsonc', '/wrangler.json', '/wrangler.toml', '/build/server/wrangler.json'];
      const stripJsonc = (raw: string): string => {
        let out = '';
        let inStr = false;
        let esc = false;
        for (let i = 0; i < raw.length; i += 1) {
          const ch = raw[i]!;
          const next = raw[i + 1];
          if (inStr) {
            out += ch;
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
          }
          if (ch === '"') {
            inStr = true;
            out += ch;
            continue;
          }
          if (ch === '/' && next === '/') {
            while (i < raw.length && raw[i] !== '\n') i += 1;
            out += '\n';
            continue;
          }
          if (ch === '/' && next === '*') {
            i += 2;
            while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
            i += 1;
            continue;
          }
          out += ch;
        }
        return out.replace(/,\s*([}\]])/g, '$1');
      };

      const r2Buckets: Array<{ binding: string; bucket_name: string }> = [];
      const kvNamespaces: Array<{ binding: string; id: string }> = [];
      let matchedPath: string | null = null;

      for (const p of candidatePaths) {
        try {
          const res = await stub.projectReadFile(p);
          const content = (res as { content?: string; found?: boolean })?.content;
          if (typeof content !== 'string' || !content.trim()) continue;
          matchedPath = p;
          if (p.endsWith('.toml')) {
            for (const block of content.split(/\[\[r2_buckets\]\]/i).slice(1)) {
              const section = block.split(/^\s*\[/m)[0] || '';
              const b = /binding\s*=\s*["']([^"']+)["']/.exec(section)?.[1];
              const bn = /bucket_name\s*=\s*["']([^"']+)["']/.exec(section)?.[1];
              if (b && bn) r2Buckets.push({ binding: b, bucket_name: bn });
            }
            for (const block of content.split(/\[\[kv_namespaces\]\]/i).slice(1)) {
              const section = block.split(/^\s*\[/m)[0] || '';
              const b = /binding\s*=\s*["']([^"']+)["']/.exec(section)?.[1];
              const id = /id\s*=\s*["']([^"']+)["']/.exec(section)?.[1];
              if (b && id) kvNamespaces.push({ binding: b, id });
            }
          } else {
            const parsed = JSON.parse(stripJsonc(content)) as {
              r2_buckets?: Array<{ binding?: string; bucket_name?: string }>;
              kv_namespaces?: Array<{ binding?: string; id?: string }>;
            };
            for (const item of parsed.r2_buckets ?? []) {
              if (item?.binding && item?.bucket_name) {
                r2Buckets.push({ binding: item.binding, bucket_name: item.bucket_name });
              }
            }
            for (const item of parsed.kv_namespaces ?? []) {
              if (item?.binding && item?.id) {
                kvNamespaces.push({ binding: item.binding, id: item.id });
              }
            }
          }
          if (r2Buckets.length > 0 || kvNamespaces.length > 0) break;
        } catch {
          // Try next wrangler config path
        }
      }
      return Response.json({ ok: true, projectId, path: matchedPath, r2Buckets, kvNamespaces });
    }

    if (url.pathname === '/__selfhost_do/fetch') {
      // Self-host Durable Objects are routed exclusively through the host-bound
      // SelfhostDoRouter WorkerEntrypoint; the legacy HTTP bridge is disabled.
      return new Response('Not found', { status: 404 });
    }

    // Parse worker route from hostname
    const route = parseWorkerRoute(hostname, env);
    if (route) {
      const { scriptName, orgSlug, dispatchScriptName } = route;

      // Handle auth callback route
      if (url.pathname === AUTH_CALLBACK_PATH) {
        return handleAuthCallback(request, env, scriptName, orgSlug, dispatchScriptName);
      }

      // Check worker access
      return handleWorkerRequest(request, env, ctx, scriptName, dispatchScriptName);
    }

    // Not a known *.camelai.app or *.apps.camelai.dev hostname — try custom domain zone lookup
    // Look up exact custom hostname in KV
    const customDomainRoute = await resolveCustomDomainRoute(env, hostname);
    if (customDomainRoute) {
      const { scriptName, orgSlug, dispatchScriptName } = customDomainRoute;
      if (url.pathname === AUTH_CALLBACK_PATH) {
        return handleAuthCallback(request, env, scriptName, orgSlug, dispatchScriptName);
      }
      return handleWorkerRequest(request, env, ctx, scriptName, dispatchScriptName);
    }

    // Default response for apex domain or unknown hostname
    return new Response(
      JSON.stringify(
        {
          message: 'camelAI Dispatch Worker',
          routes: {
            vanity: '<worker-name>-<org-slug>.camelai.app',
            iframe: '<worker-name>-<org-slug>.apps.camelai.dev',
          },
          example: 'my-app-k7m2p3.camelai.app',
        },
        null,
        2
      ),
      {
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }
}

/**
 * Handle auth callback - validates token and creates session
 */
async function handleAuthCallback(
  request: Request,
  env: Env,
  scriptName: string,
  _orgSlug: string,
  _dispatchScriptName: string,
): Promise<Response> {
  const url = new URL(request.url);
  const hostname = getRequestHostname(request, url);
  const token = url.searchParams.get('token');
  const state = url.searchParams.get('state');

  if (!token || !state) {
    return new Response('Missing token or state parameter', { status: 400 });
  }

  // Validate and consume the one-time token
  const tokenData = await validateAndConsumeAuthToken(env.APP_KV, token);
  if (!tokenData) {
    return new Response('Invalid or expired token', { status: 400 });
  }

  // Verify state matches (CSRF protection)
  if (tokenData.state !== state) {
    return new Response('State mismatch', { status: 400 });
  }

  // Verify script name matches (user-facing name, not dispatch name).
  if (tokenData.script_name !== scriptName) {
    return new Response('Script name mismatch', { status: 400 });
  }
  if (!isWorkerAuthCallbackOriginValid(tokenData.callback_origin, url.toString())) {
    return new Response('Callback origin mismatch', { status: 400 });
  }

  // Create dispatcher session
  const { sessionId } = await createDispatcherSession(env.SESSIONS, {
    user_id: tokenData.user_id,
    org_id: tokenData.org_id,
    auth_source: tokenData.auth_source,
    user_email: tokenData.user_email,
    expires_at: tokenData.expires_at,
    sso_connection_id: tokenData.sso_connection_id,
    sso_config_version: tokenData.sso_config_version,
  });
  const cookieMaxAge = tokenData.expires_at === null
    ? SESSION_MAX_AGE
    : Math.max(1, Math.ceil((tokenData.expires_at - Date.now()) / 1000));

  // Build redirect URL (remove the callback path and query params)
  const redirectUrl = new URL(`${url.protocol}//${appendCurrentPort(url, hostname)}`);
  redirectUrl.pathname = '/';

  // Redirect with session cookie
  return new Response(null, {
    status: 302,
    headers: {
      'Location': redirectUrl.toString(),
      'Set-Cookie': createSessionCookie(sessionId, cookieMaxAge),
    },
  });
}

/**
 * Handle worker request - checks access and dispatches or redirects
 */
export async function handleWorkerRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  scriptName: string,
  dispatchScriptName: string,
): Promise<Response> {
  const url = new URL(request.url);
  const hostname = getRequestHostname(request, url);

  // Skip all auth checks in local development mode
  if (env.SKIP_AUTH === 'true') {
    console.log(`[dispatcher] SKIP_AUTH enabled, dispatching directly to: ${dispatchScriptName}`);
    return dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName);
  }

  const cookieHeader = request.headers.get('Cookie');

  let accessInfo: WorkerAccessInfo | null = null;
  try {
    accessInfo = await getWorkerAccessInfo(env.APP_KV, dispatchScriptName);
  } catch (e) {
    console.error(`[dispatcher] Error getting worker access info: ${e}`);
    return errorResponse(error503Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
  }

  if (!accessInfo) {
    console.warn(`[dispatcher] Worker "${dispatchScriptName}" not in registry, denying access`);
    return errorResponse(error404Page(getMainAppUrl(hostname, env.MAIN_APP_URL), scriptName));
  }

  const quarantine = quarantinedAppResponse(accessInfo, getMainAppUrl(hostname, env.MAIN_APP_URL));
  if (quarantine) return quarantine;

  // Every deployment mode honors the canonical per-app visibility flag.
  // In self-host mode the identity proxy leaves deployed-app hosts reachable,
  // and this dispatcher remains the enforcement point for private apps.
  if (isPublicAppRequest(accessInfo, env)) {
    return dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName, accessInfo);
  }

  // Private worker - an agent's browser testing this app carries a
  // short-lived preview token minted by the main worker for exactly this app
  // (see app-preview-token.ts). It admits only this app, only until it
  // expires, and is stripped before the request reaches the app.
  const previewToken = getCookieValue(cookieHeader, APP_PREVIEW_COOKIE);
  if (previewToken) {
    const claims = await verifyAppPreviewToken(env.TOKEN_SIGNING_SECRET, previewToken, {
      app: dispatchScriptName,
      org: accessInfo.org_id,
    });
    if (claims) {
      return dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName, accessInfo);
    }
  }

  // Private worker - check session
  const dispatcherSessionId = getCookieValue(cookieHeader, DISPATCHER_SESSION_COOKIE);

  if (dispatcherSessionId && !isSameSiteRequest(hostname)) {
    // Validate dispatcher session
    const session = await getDispatcherSession(env.SESSIONS, dispatcherSessionId);
    if (session && session.org_id === accessInfo.org_id) {
      try {
        if (await validateWorkerSessionForOrg(env, session, accessInfo.org_id)) {
          return dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName, accessInfo);
        }
        await destroyDispatcherSession(env.SESSIONS, dispatcherSessionId);
      } catch (error) {
        console.error(`[dispatcher] Failed to revalidate private-app session: ${error}`);
        return errorResponse(error503Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
      }
    }
  }

  // For same-site requests (*.camelai.dev), check main app session cookie directly
  // No redirect dance needed - the cookie is already available or the user isn't logged in
  if (isSameSiteRequest(hostname)) {
    // Use the environment-aware cookie name (matches what the main app sets)
    const currentCookieName = getSessionCookieName(hostname);
    const mainSessionId = getCookieValue(cookieHeader, currentCookieName);

    console.log(`[dispatcher] Same-site auth for ${scriptName}: cookie=${currentCookieName}, found=${mainSessionId ? 'yes' : 'no'}`);

    if (!mainSessionId) {
      // No session cookie - user is not logged in
      console.log(`[dispatcher] No session cookie found for ${scriptName}`);
      return errorResponse(error401Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
    }

    try {
      const session = await parseSignedSession(env.TOKEN_SIGNING_SECRET, mainSessionId);
      if (!session) {
        console.log(`[dispatcher] Session invalid for ${scriptName}, token prefix: ${mainSessionId.slice(0, 8)}...`);
        return errorResponse(error401Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
      }

      const sessionValidForOrg = await validateWorkerSessionForOrg(
        env,
        {
          user_id: session.user_id,
          org_id: session.org_id,
          auth_source: session.auth_source ?? null,
          user_email: session.user_email ?? null,
          expires_at: session.expires_at ?? null,
          sso_connection_id: session.sso_connection_id ?? null,
          sso_config_version: session.sso_config_version ?? null,
        },
        accessInfo.org_id,
      );
      if (!sessionValidForOrg) {
        return errorResponse(error403Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
      }

      // Check if user is a member of the org that owns this worker
      console.log(`[dispatcher] Session found for user ${session.user_id}, checking org membership for org ${accessInfo.org_id}`);
      const memberCheck = await isOrgMember(env.ORG, session.user_id, accessInfo.org_id);
      if (!memberCheck) {
        // User is logged in but not a member of this workspace
        console.log(`[dispatcher] User ${session.user_id} is not a member of org ${accessInfo.org_id}`);
        return errorResponse(error403Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
      }

      console.log(`[dispatcher] Same-site auth: user ${session.user_id} accessing ${scriptName} via main session`);
      return dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName, accessInfo);
    } catch (e) {
      console.error(`[dispatcher] Error validating main session: ${e}`);
      return errorResponse(error503Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
    }
  }

  // Cross-site request (*.camelai.app) - redirect to auth
  return redirectToAuth(env, url, hostname, scriptName, accessInfo.org_id);
}

function quarantinedAppResponse(
  accessInfo: Pick<WorkerAccessInfo, 'usage_guard_status'> | null,
  mainAppUrl: string,
): Response | null {
  if (!isUsageGuardBlocked(accessInfo)) return null;

  const response = errorResponse(suspendedAppPage(mainAppUrl));
  response.headers.set('Retry-After', '300');
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-CamelAI-App-Status', 'suspended');
  return response;
}

async function readDynamicCutoverPointer(bucket: R2Bucket, dispatchScriptName: string) {
  try {
    const object = await retryDynamicR2Read(
      () => bucket.get(dynamicCutoverPointerKey(dispatchScriptName)),
      { operation: 'cutover_pointer' },
    );
    const pointer = await object?.json<Partial<WorkerAccessInfo>>();
    if (isDynamicRuntimeMode(pointer?.runtime_mode) && pointer?.bundle_r2_key) return pointer;
  } catch {
    // An unavailable pointer leaves the original WfP result in place.
  }
  return null;
}

/**
 * Dispatch request to the user worker
 * @param dispatchScriptName - The script name in the dispatch namespace ({org-slug}--{script})
 * @param userFacingScriptName - The user-facing script name for error messages
 */
async function dispatchToWorker(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  dispatchScriptName: string,
  userFacingScriptName: string,
  accessInfo?: WorkerAccessInfo,
): Promise<Response> {
  const hostname = getRequestHostname(request, new URL(request.url));
  const pageHomeUrl = getMainAppUrl(hostname, env.MAIN_APP_URL);
  let resolvedAccess = accessInfo ?? null;
  if (!resolvedAccess && env.APP_KV) {
    try {
      resolvedAccess = await getWorkerAccessInfo(env.APP_KV, dispatchScriptName);
    } catch (error) {
      console.error(`[dispatcher] Error getting worker access info: ${error}`);
      return errorResponse(error503Page(pageHomeUrl));
    }
  }
  const quarantine = quarantinedAppResponse(resolvedAccess, pageHomeUrl);
  if (quarantine) return quarantine;

  // Live-migration KV is only a hint. Its strongly consistent R2 pointer decides
  // the default route; absent/stale hints still serve through the WfP bridge.
  if (resolvedAccess?.live_routing && !isDynamicRuntimeMode(resolvedAccess.runtime_mode) && env.R2_BUCKET) {
    const pointer = await readDynamicCutoverPointer(env.R2_BUCKET, dispatchScriptName);
    if (pointer) resolvedAccess = { ...resolvedAccess, ...pointer };
  }

  let retryRequest: Request | undefined;
  try {
    console.log(`[dispatcher] Routing to worker: ${dispatchScriptName}`);
    const headers = new Headers(request.headers);
    stripPlatformAuthMaterial(headers, hostname);

    if (isSelfhostPublishingMode(env)) {
      if (!env.SELFHOST_APP_RUNNER) {
        throw new Error('Self-host app runner is not configured');
      }
      headers.set('x-camelai-selfhost-app-id', dispatchScriptName);
      const runner = env.SELFHOST_APP_RUNNER.get(
        env.SELFHOST_APP_RUNNER.idFromName(dispatchScriptName),
      );
      return runner.fetch(
        new Request(request, { headers }),
      );
    }

    const sanitizedRequest = new Request(request, { headers });
    if (!resolvedAccess || !isDynamicRuntimeMode(resolvedAccess.runtime_mode)) {
      const cutoverBucket = env.USER_APP_LOADER ? env.R2_BUCKET : undefined;
      let wfpResponse: Response | undefined;
      let missingWorker: Error | undefined;
      try {
        const userWorker = getUserWorker(env, dispatchScriptName);
        if (cutoverBucket && sanitizedRequest.body) retryRequest = sanitizedRequest.clone() as Request;
        wfpResponse = await fetchUserWorker(userWorker, sanitizedRequest);
        if (!cutoverBucket || wfpResponse.status !== 503 || wfpResponse.headers.get('x-chiridion-migrating') !== '1') {
          return wfpResponse;
        }
      } catch (error) {
        if (!cutoverBucket || !(error instanceof Error) || !error.message.startsWith('Worker not found')) {
          throw error;
        }
        missingWorker = error;
      }

      // A stale KV record can outlive the WfP export shim. R2 holds the cutover pointer.
      const pointer = await readDynamicCutoverPointer(cutoverBucket, dispatchScriptName);
      if (!pointer) {
        if (wfpResponse) return wfpResponse;
        throw missingWorker;
      }

      void wfpResponse?.body?.cancel().catch(() => {});
      const cutoverQuarantine = quarantinedAppResponse(pointer, pageHomeUrl);
      if (cutoverQuarantine) return cutoverQuarantine;
      resolvedAccess = {
        ...(resolvedAccess ?? { org_id: '', is_public: false }),
        ...pointer,
      };
    }

    const dynamicRequest = retryRequest ?? sanitizedRequest;
    retryRequest = undefined; // Transfer ownership of the retained body to Dynamic Workers.
    const exports = ((ctx as unknown as { exports?: DynamicRuntimeExports })?.exports ?? {}) as DynamicRuntimeExports;
    return await dispatchDynamicWorkerEdge({
      request: dynamicRequest,
      env,
      ctx,
      exports,
      dispatchScriptName,
      accessInfo: resolvedAccess,
    });
  } catch (e) {
    const error = e as Error;
    console.error('[dispatcher] failed to route user worker', {
      dispatchScriptName,
      userFacingScriptName,
      error: error.message,
      stack: error.stack,
    });
    if (error.message?.startsWith('Worker not found')) {
      return errorResponse(error404Page(pageHomeUrl, userFacingScriptName));
    }
    return errorResponse(error500Page(pageHomeUrl));
  } finally {
    // Release the unused branch without waiting for the WfP consumer to finish.
    // `body.cancel()` can throw synchronously if the response was already sent.
    try {
      void retryRequest?.body?.cancel().catch(() => {});
    } catch {}
  }
}

const PLATFORM_AUTH_COOKIE_NAMES = new Set([
  DISPATCHER_SESSION_COOKIE,
  APP_PREVIEW_COOKIE,
  'chiridion_oauth_state',
  '__Host-chiridion_oauth_state',
  'CF_Authorization',
  '_pomerium',
  '_pomerium_csrf',
]);

export function stripPlatformAuthMaterial(headers: Headers, hostname: string): void {
  const reservedCookieNames = new Set(PLATFORM_AUTH_COOKIE_NAMES);
  reservedCookieNames.add(getSessionCookieName(hostname));
  const cookies = headers.get('Cookie')
    ?.split(';')
    .map((cookie) => cookie.trim())
    .filter((cookie) => {
      const separator = cookie.indexOf('=');
      const name = separator >= 0 ? cookie.slice(0, separator).trim() : cookie;
      return !reservedCookieNames.has(name) && !name.startsWith('chiridion_session_');
    });
  if (cookies?.length) headers.set('Cookie', cookies.join('; '));
  else headers.delete('Cookie');

  for (const header of [
    'X-Chiridion-Session-Id',
    'X-Chiridion-Live-Forward',
    'CF-Access-Jwt-Assertion',
    'CF-Access-Authenticated-User-Email',
    'X-Pomerium-Jwt-Assertion',
  ]) {
    headers.delete(header);
  }
}

/**
 * Redirect to main app for authentication
 */
async function redirectToAuth(
  env: Env,
  url: URL,
  hostname: string,
  scriptName: string,
  requiredOrgId: string
): Promise<Response> {
  // Create auth state with return URL
  const returnUrl = `${url.protocol}//${appendCurrentPort(url, hostname)}`; // Just the origin, callback will add the path
  const state = await createAuthState(env.APP_KV, {
    return_url: returnUrl,
    script_name: scriptName,
    required_org_id: requiredOrgId,
  });

  // Build main app auth URL
  const mainAppUrl = getMainAppUrl(hostname, env.MAIN_APP_URL);
  const authUrl = new URL('/auth/worker', mainAppUrl);
  authUrl.searchParams.set('state', state);

  return new Response(null, {
    status: 302,
    headers: {
      'Location': authUrl.toString(),
    },
  });
}
