/**
 * camelAI Dispatch Worker
 *
 * Routes requests to hosted Dynamic Workers with subdomain routing and
 * private worker access control.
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
  createDispatcherSession,
  getDispatcherSession,
  validateAndConsumeAuthToken,
  sanitizeWorkerAuthReturnPath,
  saveWorkerAuthReturnPath,
  peekWorkerAuthReturnPath,
  saveWorkerAuthBrowserBinding,
  matchesWorkerAuthBrowserBinding,
  getWorkerAuthBrowserNonce,
  deriveDispatcherSessionId,
  LEGACY_DISPATCHER_SESSION_COOKIE,
  WORKER_AUTH_NONCE_COOKIE,
  consumeWorkerAuthReturnPath,
  isWorkerAuthCallbackOriginValid,
  createAuthState,
  DISPATCHER_SESSION_COOKIE,
} from '../../main/src/worker-auth';
import {
  getWorkerAccessInfo,
  isUsageGuardBlocked,
  isSelfhostPublishingMode,
  type WorkerAccessInfo,
} from './access-control';
import { getPlatformAppDomain, handleAppDomainRequest } from './app-domain';
import { resolveCustomDomainRoute, customDomainFailureResponse } from './custom-domain-route';
import { resolveAppPublicAccess, resolveRegistryScriptName, withAppAccessTimeout } from './public-access';
import { checkMemberAdmission, checkPreviewAdmission } from './private-access';
import { isSameOriginCredentialedRequest } from './app-request-origin';
import {
  makeRevocablePublicResponse, makeRevocableResponse,
  APP_PRIVATE_ACCESS_RECHECK_MS, APP_PRIVATE_LIVE_CONNECTION_MAX_MS, APP_PRIVATE_ACCESS_RECHECK_TIMEOUT_MS,
} from './revocable-response';
import { APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS, APP_SESSION_VALIDATION_TIMEOUT_MS } from '../../main/src/app-public-access';
import {
  errorResponse,
  error403Page,
  error404Page,
  error500Page,
  error503Page,
  suspendedAppPage,
} from './error-pages';
import { getSessionCookieName } from '../../main/src/cookies';
import { APP_PREVIEW_COOKIE, verifyAppPreviewToken } from '../../main/src/app-preview-token';
import type { OrgDO, UserDO } from '../../main/src/auth';
import type { WorkerLogsDO } from '../../main/src/worker-logs-do';
import { appStorageInstanceId } from '../../main/src/dynamic-worker-registry';
import type { DynamicServiceBroker } from '../../main/src/dynamic-service-broker';
import { AGENT_TOOL_IDENTITY_HEADER, APP_AGENT_TOOLS_PATH, encodeAgentToolIdentity } from '../../main/src/app-agent-tools';
import type { AppAgentToolVerification } from '../../main/src/agent-runtime/app-agent-tool-verifier';
import { recordObservabilityEvent } from '../../main/src/observability';
import { SELFHOST_WRAPPER_MODULE } from '../../main/src/dynamic-worker-registry';
import { kvBindingProps } from '../../main/src/kv-virtual-namespace';
import { camelRunBindingProps } from '../../main/src/camelrun-app-routes';
import {
  selfhostWorkerKey,
  type SelfhostWorkerModule,
  type SelfhostWorkerRecord,
} from '../../main/src/selfhost-worker-registry';
import {
  PLATFORM_DISPATCH_HEADERS,
  PLATFORM_DISPATCH_WORKSPACE_HEADER,
  PLATFORM_DISPATCH_INSTANCE_HEADER,
  PLATFORM_DISPATCH_SCRIPT_HEADER,
  PLATFORM_DISPATCH_SCRIPT_NAME_HEADER,
} from '../../main/src/workspace-app-fetcher.js';
import { dispatchDynamicWorkerEdge } from './dynamic/edge-dispatch';
import { assertWrapperModuleAvailable, type DynamicRuntimeExports } from './dynamic/bundle-store';
import type { TenantObjectSupervisorDO } from './dynamic/supervisor-do';
import { awaitRpc, forwardRpcResult, materializeRpcResult } from '../../main/src/rpc-result';
import { assertValidClassIdentifier } from './dynamic/wrapper-generator';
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
  DynamicCamelRunService,
  DynamicCamelAiService,
  DynamicConnectionsService,
  DynamicDataProxyService,
  DynamicWarehouseService,
} from './dynamic/service-proxies';

interface Env extends UserAppCostControlsEnv {
  CUSTOM_DOMAIN_REGISTRY_MODE?: string;
  /** Tier quotas are enforced only by an explicit production/runtime opt-in. */
  APP_TIER_QUOTA_MODE?: string;
  APP_TIER_QUOTA_ENFORCE_LIMITS?: string;
  APP_QUOTA_PROTECTED_ORG_SLUGS?: string;
  APP_KV: KVNamespace;
  SESSIONS: KVNamespace;
  ORG: DurableObjectNamespace<OrgDO>;
  /** Session invalidation (logout) check for private-app sessions. */
  USER: DurableObjectNamespace<UserDO>;
  WORKER_LOGS?: DurableObjectNamespace<WorkerLogsDO>;
  USER_APP_LOADER?: WorkerLoader;
  TENANT_DO_SUPERVISOR?: DurableObjectNamespace<TenantObjectSupervisorDO>;
  APP_USAGE_AE?: AnalyticsEngineDataset;
  OBSERVABILITY_EVENTS?: AnalyticsEngineDataset;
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
  // Integration key ring (src/lib/integration-crypto.ts): JSON kid->key secret + write kid var.
  INTEGRATION_KEYRING?: string;
  INTEGRATION_KEY_PRIMARY?: string;
  /** Mints capabilities for sensitive OrgDO RPC methods (src/lib/do-rpc-capability.ts). */
  DO_RPC_CAPABILITY_KEY?: string;
  /** Read compatibility for existing encrypted app-secret envelopes. */
  MIGRATION_HMAC_SECRET?: string;
  TOKEN_SIGNING_SECRET: string;
  // Set to "true" to skip all auth checks: only in a local `wrangler dev` .dev.vars or an
  // isolated smoke config. No committed dispatcher config may set it, since every one
  // binds a shared registry (tests/dispatcher-skip-auth-config.test.ts).
  SKIP_AUTH?: string;
  MAIN_APP_URL?: string;
  CF_ACCOUNT_ID?: string;
  CF_GATEWAY_NAME?: string;
  CF_GATEWAY_TOKEN?: string;
  AI_GATEWAY_AUTH_TOKEN?: string;
  AI_VIRTUAL_MODEL?: string;
  DATA_PROXY_MAX_RESPONSE_BYTES?: string;
  LOCAL_APP_VANITY_DOMAIN?: string;
  LOCAL_APP_IFRAME_DOMAIN?: string;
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
  DynamicCamelRunService?: (options: { props: Record<string, unknown> }) => unknown;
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
    (binding.type === 'service' && selfhostServiceEntrypoint(binding) === 'AssetsVirtualBinding')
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

// Older records can carry tenant-supplied entrypoints and props. Platform
// names always resolve by name, including on the static-asset fast path.
function selfhostServiceEntrypoint(binding: Record<string, unknown>) {
  if (typeof binding.name !== 'string') return;
  switch (binding.name) {
    case 'DATA_PROXY': return 'DataProxyService';
    case 'CONNECTIONS': return 'ConnectionsService';
    case 'CAMELAI': return 'CamelAiService';
    case 'CAMELRUN': return 'DynamicCamelRunService';
    case 'WAREHOUSE':
    case 'ANALYSIS': return undefined;
  }
  switch (binding.entrypoint) {
    case 'R2VirtualBucket':
    case 'KVVirtualNamespace':
    case 'AssetsVirtualBinding':
    case 'AIVirtualBinding': return binding.entrypoint;
  }
}

function addVirtualServiceBinding(
  result: Record<string, unknown>,
  binding: Record<string, unknown>,
  record: SelfhostWorkerRecord,
  exports: SelfhostRuntimeExports,
): void {
  const name = binding.name;
  if (typeof name !== 'string') return;
  const entrypoint = selfhostServiceEntrypoint(binding);
  if (!entrypoint) return;
  const factory = exports[entrypoint];
  if (!factory) throw new Error(`${entrypoint} is not exported`);

  const { workspaceId, orgId, appId, userId } = record;
  let props: Record<string, unknown>;
  switch (entrypoint) {
    case 'R2VirtualBucket':
      props = { workspaceId, bucketName: getServiceBindingProps(binding).bucketName ?? name };
      break;
    case 'KVVirtualNamespace':
      props = kvBindingProps({
        workspaceId, appId, namespaceId: getServiceBindingProps(binding).namespaceId ?? name,
      });
      break;
    case 'AssetsVirtualBinding':
      props = { appId };
      break;
    case 'AIVirtualBinding':
    case 'DataProxyService':
      props = { workspaceId, orgId };
      break;
    case 'ConnectionsService':
    case 'CamelAiService':
      props = { workspaceId, orgId, ...(userId ? { userId } : {}) };
      break;
    case 'DynamicCamelRunService':
      props = camelRunBindingProps({
        workspaceId, orgId, appId: record.dispatchScriptName, ...(userId ? { userId } : {}),
      });
      break;
  }
  result[name] = factory({ props });
}

function getVirtualBindingEnv(
  record: SelfhostWorkerRecord,
  exports: SelfhostRuntimeExports,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const binding of record.bindings) {
    if (typeof binding.name !== 'string') continue;

    if (binding.type === 'service') {
      addVirtualServiceBinding(result, binding, record, exports);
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

const SELFHOST_EXPECTED_WORKSPACE_HEADER = 'x-camelai-selfhost-expected-workspace';
const SELFHOST_EXPECTED_INSTANCE_HEADER = 'x-camelai-selfhost-expected-instance';

/** The workspace and app instance the dispatcher authorized a request for. */
export interface AuthorizedAppInstance {
  workspaceId: string;
  appInstanceId: string | null;
}

/**
 * Whether the self-host record the runner loaded by name is not the app the
 * dispatcher authorized: the name may have been taken by another workspace
 * between the dispatcher's check and this load. Records written before they
 * carried an instance are matched by workspace.
 */
export function selfhostRecordMismatch(record: SelfhostWorkerRecord, headers: Headers): boolean {
  const workspace = headers.get(SELFHOST_EXPECTED_WORKSPACE_HEADER);
  if (workspace !== null && record.workspaceId !== workspace) return true;
  const instance = headers.get(SELFHOST_EXPECTED_INSTANCE_HEADER);
  const recordInstance = (record as { appInstanceId?: string | null }).appInstanceId;
  return instance !== null && recordInstance !== undefined && (recordInstance ?? '') !== instance;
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
      assertWrapperModuleAvailable(env, record, SELFHOST_WRAPPER_MODULE);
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
      const modules: Record<string, WorkerLoaderModule | string> = {};
      for (const [moduleName, module] of Object.entries(record.modules)) {
        modules[moduleName] = workerLoaderModule(module);
      }
      modules[SELFHOST_WRAPPER_MODULE] = dynamicWorkerWrapperSource(record);

      return {
        compatibilityDate: record.compatibilityDate,
        compatibilityFlags: record.compatibilityFlags,
        mainModule: SELFHOST_WRAPPER_MODULE,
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
    if (selfhostRecordMismatch(record, request.headers)) {
      return new Response('This app was replaced', {
        status: 409,
        headers: { 'x-camelai-selfhost-runner-error': 'worker_replaced', 'Cache-Control': 'no-store' },
      });
    }

    const assetResponse = await fetchSelfhostStaticAsset(this.ctx.exports, request, url, record);
    if (assetResponse) return assetResponse;

    const worker = loadSelfhostWorker(this.ctx.exports, this.env, record);
    const headers = new Headers(request.headers);
    headers.delete('x-camelai-selfhost-app-id');
    headers.delete(SELFHOST_EXPECTED_WORKSPACE_HEADER);
    headers.delete(SELFHOST_EXPECTED_INSTANCE_HEADER);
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

/** The app origin a request reached, as sign-in callbacks and session checks both compute it. */
function requestAppOrigin(url: URL, hostname: string): string {
  return `${url.protocol}//${appendCurrentPort(url, hostname)}`;
}

function preparePlatformDispatchRequest(request: Request): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of PLATFORM_DISPATCH_HEADERS) {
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

function sessionCookieMaxAge(expiresAt: number | null): number {
  return expiresAt === null ? SESSION_MAX_AGE : Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
}

// Auth callback route
const AUTH_CALLBACK_PATH = '/__chiridion_auth/callback';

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
    const workspace = request.headers.get(PLATFORM_DISPATCH_WORKSPACE_HEADER);
    const instance = request.headers.get(PLATFORM_DISPATCH_INSTANCE_HEADER);
    let accessInfo: WorkerAccessInfo | null = null;
    if (workspace !== null || instance !== null) {
      try {
        accessInfo = await getWorkerAccessInfo(env.APP_KV, dispatchScriptName);
        const row = accessInfo && resolveRegistryScriptName(dispatchScriptName, accessInfo) === scriptName
          ? await env.ORG.get(env.ORG.idFromName(accessInfo.org_id)).getWorkerScript(scriptName)
          : null;
        if (!accessInfo || !row || workspace !== row.workspace_id || instance !== (row.app_instance_id ?? '')
          || instance !== (accessInfo.app_instance_id ?? '')) {
          return Response.json({ error: 'This app was replaced or removed. Look it up again.' }, {
            status: 409, headers: { 'Cache-Control': 'no-store' },
          });
        }
      } catch (error) {
        console.error('[dispatcher] Workspace app binding check failed:', error);
        return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
    } else {
      // Remove this compatibility path once unbound fetches from older main Workers reach zero.
      recordObservabilityEvent(env, { event: 'platform_app_fetch_unbound', component: 'dispatcher', sampleIndex: dispatchScriptName });
    }
    const authorized = accessInfo && workspace !== null
      ? { workspaceId: workspace, appInstanceId: instance || null }
      : undefined;
    return dispatchToWorker(forwardedRequest, env, ctx, dispatchScriptName, scriptName, accessInfo ?? undefined, authorized);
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

  const customDomainRoute = await resolveCustomDomainRoute(env, hostname, ctx);
  if (customDomainRoute.kind === 'refused' || customDomainRoute.kind === 'unavailable') return customDomainFailureResponse(customDomainRoute);
  if (customDomainRoute.kind === 'route') {
    // Self-host runners resolve the app themselves, without a `script:` record.
    if (customDomainRoute.accessInfo === null && !isSelfhostPublishingMode(env)) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }
    return dispatchToWorker(
      forwardedRequest,
      env,
      ctx,
      customDomainRoute.dispatchScriptName,
      customDomainRoute.scriptName,
      customDomainRoute.accessInfo ?? undefined,
    );
  }

  return new Response(
    JSON.stringify({ error: 'Not a workspace deployed app hostname' }),
    { status: 400, headers: { 'Content-Type': 'application/json' } },
  );
}

/**
 * Default dispatcher entrypoint: public HTTP routing via fetch(), trusted platform
 * workspace-app fetches via fetchWorkspaceApp() RPC from the main app worker.
 *
 * Service bindings are only invocable from workers we configure, so fetchWorkspaceApp
 * skips browser auth. Use the default export (no named service-binding entrypoint) so
 * platform subrequests do not inherit a named entrypoint context.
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

    if (url.pathname === '/__selfhost_do/fetch') {
      // Self-host Durable Objects are routed exclusively through the host-bound
      // SelfhostDoRouter WorkerEntrypoint; the legacy HTTP bridge is disabled.
      return new Response('Not found', { status: 404 });
    }

    const appDomain = getPlatformAppDomain(env);
    if (hostname === appDomain) {
      return handleAppDomainRequest(request.method, url.pathname, appDomain, getMainAppUrl(hostname, env.MAIN_APP_URL));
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
    const customDomainRoute = await resolveCustomDomainRoute(env, hostname, ctx);
    if (customDomainRoute.kind === 'refused' || customDomainRoute.kind === 'unavailable') return customDomainFailureResponse(customDomainRoute);
    if (customDomainRoute.kind === 'route') {
      const { scriptName, orgSlug, dispatchScriptName, accessInfo } = customDomainRoute;
      if (url.pathname === AUTH_CALLBACK_PATH) {
        return handleAuthCallback(request, env, scriptName, orgSlug, dispatchScriptName);
      }
      return handleWorkerRequest(request, env, ctx, scriptName, dispatchScriptName, { accessInfo });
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
export async function handleAuthCallback(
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

  const appOrigin = requestAppOrigin(url, hostname);
  function callbackRedirect(path: string | null): Response {
    const target = new URL(sanitizeWorkerAuthReturnPath(path, AUTH_CALLBACK_PATH) ?? '/', appOrigin);
    return new Response(null, { status: 302, headers: {
      Location: target.origin === new URL(appOrigin).origin ? target.href : new URL('/', appOrigin).href,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    } });
  }
  const nonce = getCookieValue(request.headers.get('Cookie'), WORKER_AUTH_NONCE_COOKIE);
  if (!nonce || !await matchesWorkerAuthBrowserBinding(env.APP_KV, state, nonce)) {
    return callbackRedirect(await peekWorkerAuthReturnPath(env.APP_KV, state));
  }

  // Validate and consume the one-time token
  const sessionId = await deriveDispatcherSessionId(token, nonce);
  const tokenData = await validateAndConsumeAuthToken(env.APP_KV, token);
  if (!tokenData) {
    // This browser already redeemed the grant (a retried or concurrent
    // callback): the session derived from grant and nonce exists.
    const redeemed = await getDispatcherSession(env.SESSIONS, sessionId, { deleteInvalid: false });
    if (redeemed?.app_origin === appOrigin && redeemed.org_id) {
      const response = callbackRedirect(await peekWorkerAuthReturnPath(env.APP_KV, state));
      response.headers.append('Set-Cookie', createSessionCookie(sessionId, sessionCookieMaxAge(redeemed.expires_at)));
      return response;
    }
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

  // Create the dispatcher session for this app origin. Its id derives from the
  // grant and this browser's nonce, so a grant yields one session however
  // often this browser redeems it.
  try {
    await createDispatcherSession(env.SESSIONS, {
      user_id: tokenData.user_id,
      org_id: tokenData.org_id,
      app_origin: appOrigin,
      created_at: tokenData.created_at,
      auth_source: tokenData.auth_source,
      user_email: tokenData.user_email,
      expires_at: tokenData.expires_at,
      sso_connection_id: tokenData.sso_connection_id,
      sso_config_version: tokenData.sso_config_version,
    }, { sessionId });
  } catch (error) {
    // KV takes one write per key per second: a concurrent redemption of this
    // grant in this browser may have written the same session already.
    const existing = await getDispatcherSession(env.SESSIONS, sessionId, { deleteInvalid: false });
    if (!existing || existing.user_id !== tokenData.user_id || existing.app_origin !== appOrigin) throw error;
  }
  const cookieMaxAge = sessionCookieMaxAge(tokenData.expires_at);

  // Return to the page that started sign-in (same-origin path+query only),
  // falling back to the app root. The browser binding stays until it expires,
  // so a retried callback from this browser gets the session it created.
  const response = callbackRedirect(await consumeWorkerAuthReturnPath(env.APP_KV, state));
  response.headers.append('Set-Cookie', createSessionCookie(sessionId, cookieMaxAge));
  response.headers.append('Set-Cookie', `${LEGACY_DISPATCHER_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  return response;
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
  verified?: { accessInfo: WorkerAccessInfo | null },
): Promise<Response> {
  const url = new URL(request.url);
  const hostname = getRequestHostname(request, url);

  // Skip all auth checks in local development mode
  if (env.SKIP_AUTH === 'true' && verified?.accessInfo !== null) {
    console.log(`[dispatcher] SKIP_AUTH enabled, dispatching directly to: ${dispatchScriptName}`);
    return dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName, verified?.accessInfo);
  }

  const cookieHeader = request.headers.get('Cookie');

  let accessInfo: WorkerAccessInfo | null = null;
  try {
    accessInfo = verified ? verified.accessInfo : await getWorkerAccessInfo(env.APP_KV, dispatchScriptName);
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

  // The reserved tools path authenticates at dispatch, whatever the visibility.
  // Anything else is served publicly only when OrgDO (the source of truth, not
  // the eventually consistent KV flag) says so, on every host and in every
  // deployment mode; see public-access.ts for the five-second confirmation.
  if (url.pathname === APP_AGENT_TOOLS_PATH) {
    return dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName, accessInfo);
  }

  // Private admission is checked against OrgDO's row for the exact registry
  // key and the app instance this record executes.
  const registryScriptName = resolveRegistryScriptName(dispatchScriptName, accessInfo);
  const app = {
    origin: requestAppOrigin(url, hostname),
    orgId: accessInfo.org_id,
    scriptName: registryScriptName,
    expectedInstanceId: accessInfo.app_instance_id ?? null,
  };
  const previewToken = getCookieValue(cookieHeader, APP_PREVIEW_COOKIE);
  const dispatcherSessionId = getCookieValue(cookieHeader, DISPATCHER_SESSION_COOKIE);
  // Sibling apps share a site, so SameSite cookies reach this host from their
  // pages too: a cookie admits an unsafe request or a WebSocket only from this
  // origin. Refused credentials are not used at all; a public app still
  // serves the request anonymously.
  const crossOriginRefused = (previewToken !== null || dispatcherSessionId !== null) && !isSameOriginCredentialedRequest(request);
  // Only a navigation (a page, an iframe, a top-level form post) can follow the
  // sign-in redirect. fetch/XHR/EventSource get a 401 instead, with no KV writes:
  // N open tabs polling after a session expiry would otherwise mint N sign-in
  // states per poll and still fail as an opaque cross-origin redirect. Older
  // browsers omit Sec-Fetch-Mode, including on form posts that accept HTML.
  const canRedirectToAuth = isAppNavigation(request);
  let sessionCheckFailed = false;
  let memberDenial: string | null = null;

  function record(operation: 'member' | 'preview' | 'lease', status: string) {
    recordObservabilityEvent(env, {
      event: 'app_private_access_check', component: 'dispatcher', operation, status,
      orgId: app.orgId, sampleIndex: dispatchScriptName,
    });
  }

  // A privately admitted response that can outlive its check (WebSocket,
  // stream, partial download) holds a lease on the credential and app instance
  // that admitted it: rechecked every 30 s, revoked when it stops admitting.
  async function dispatchPrivate(
    authorized: AuthorizedAppInstance, stillAuthorized: () => Promise<boolean>, expiresAt = Infinity,
  ) {
    const recheck = async () => {
      try {
        if (await withAppAccessTimeout(stillAuthorized(), APP_PRIVATE_ACCESS_RECHECK_TIMEOUT_MS)) return true;
      } catch { /* A failed or timed-out recheck revokes this lease. */ }
      record('lease', 'revoked');
      return false;
    };
    let confirmedAt = Date.now();
    const response = await dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName, accessInfo!, authorized);
    // An app can take longer than a lease, or than the credential lives, to
    // return its headers: confirm again before releasing them.
    if (Date.now() - confirmedAt >= APP_PRIVATE_ACCESS_RECHECK_MS || Date.now() >= expiresAt) {
      const checkedAt = Date.now();
      if (!(await recheck())) {
        if (response.webSocket) {
          response.webSocket.accept();
          response.webSocket.close(1008, 'Access to this app ended');
        } else if (response.body) {
          ctx?.waitUntil?.(response.body.cancel().catch(() => {}));
        }
        return Response.json({ error: 'No access to this app' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
      }
      confirmedAt = checkedAt;
    }
    return makeRevocableResponse(response, recheck, {
      method: request.method,
      confirmedAt,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
      recheckMs: APP_PRIVATE_ACCESS_RECHECK_MS,
      maxLifetimeMs: APP_PRIVATE_LIVE_CONNECTION_MAX_MS,
      revokedReason: 'Access to this app ended',
    });
  }

  // An agent's browser testing this app carries a short-lived preview token
  // minted by the main worker for exactly this app, workspace and instance
  // (see app-preview-token.ts). It is stripped before the request reaches the app.
  if (previewToken && !crossOriginRefused) {
    try {
      const claims = await verifyAppPreviewToken(env.TOKEN_SIGNING_SECRET, previewToken, {
        app: dispatchScriptName, org: app.orgId,
      });
      if (claims) {
        const check = () => checkPreviewAdmission(env, app, claims);
        const result = await withAppAccessTimeout(check(), APP_SESSION_VALIDATION_TIMEOUT_MS);
        if (result === 'allowed' && claims.exp > Date.now()) {
          return dispatchPrivate(
            { workspaceId: claims.ws, appInstanceId: app.expectedInstanceId },
            async () => claims.exp > Date.now() && await check() === 'allowed',
            claims.exp,
          );
        }
        if (result !== 'allowed') record('preview', result);
      }
    } catch (error) {
      console.error('[dispatcher] Failed to validate app preview:', error);
      record('preview', 'unavailable');
      sessionCheckFailed = true;
    }
  }

  // A signed-in person: validateWorkerSessionForApp (session, bans, org
  // membership, then access to the app's workspace). A valid session without
  // access gets a 403, never the sign-in redirect it would just loop through.
  if (dispatcherSessionId && !crossOriginRefused) {
    const check = (deleteInvalid: boolean) => checkMemberAdmission(env, app, dispatcherSessionId, deleteInvalid);
    try {
      const result = await withAppAccessTimeout(check(canRedirectToAuth), APP_SESSION_VALIDATION_TIMEOUT_MS);
      if (result.allowed) {
        const authorized = { workspaceId: result.workspaceId, appInstanceId: result.appInstanceId };
        // A session with an absolute expiry (SSO) ends its responses then, not at the next recheck.
        return dispatchPrivate(authorized, async () => (await check(false)).allowed, result.expiresAt ?? Infinity);
      }
      if (result.reason === 'instance_changed') {
        record('member', result.reason);
        sessionCheckFailed = true;
      } else if (result.reason !== 'invalid_session') {
        // Recorded only if it ends in a 403: a public app still serves this
        // person anonymously, under the public lease.
        memberDenial = result.reason;
      }
    } catch (error) {
      console.error('[dispatcher] Failed to revalidate private-app session:', error);
      record('member', 'unavailable');
      sessionCheckFailed = true;
    }
  }

  const input = { dispatchScriptName, scriptName, accessInfo };
  const resolveAccess = () => resolveAppPublicAccess(env, ctx, input);
  const checkedAt = Date.now();
  let publicAccess = await resolveAccess();
  if (publicAccess === 'public') {
    const response = await dispatchToWorker(request, env, ctx, dispatchScriptName, scriptName, accessInfo);
    // An app can take longer than the entire revocation window to return its headers.
    if (Date.now() - checkedAt >= APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS) publicAccess = await resolveAccess();
    if (publicAccess === 'public') {
      return makeRevocablePublicResponse(response, async () => (await resolveAccess()) === 'public', { method: request.method });
    }
    if (response.webSocket) {
      response.webSocket.accept();
      response.webSocket.close(1008, 'App is no longer public');
    } else if (response.body) {
      const canceled = response.body.cancel().catch(() => {});
      ctx?.waitUntil?.(canceled);
    }
  }
  if (publicAccess === 'unavailable' || sessionCheckFailed) {
    const response = errorResponse(error503Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
    response.headers.set('Retry-After', '5');
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  if (crossOriginRefused) {
    return Response.json({ error: 'Invalid request origin' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  if (memberDenial) {
    record('member', memberDenial);
    if (!canRedirectToAuth) {
      return Response.json({ error: 'No access to this app' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    const response = errorResponse(error403Page(getMainAppUrl(hostname, env.MAIN_APP_URL)));
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  if (!canRedirectToAuth) {
    return Response.json({ error: 'Sign in required' }, {
      status: 401,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  // No valid app session - redirect through the main app to mint a host-only
  // dispatcher session for this app host. App hosts never see the main
  // session cookie (it is a host-only __Host- cookie on the main origin), on
  // *.apps.camelai.dev as on *.camelai.app and custom domains.
  return redirectToAuth(env, url, hostname, scriptName, app.orgId, registryScriptName, cookieHeader);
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

async function authenticateAgentToolRequest(
  env: Env, request: Request, headers: Headers, appId: string, resolvedAccess: WorkerAccessInfo,
): Promise<Response | null> {
  const orgId = resolvedAccess.org_id;
  const appInstanceId = appStorageInstanceId(resolvedAccess);
  const startedAt = Date.now();
  const token = /^Bearer +([^\s,]+)$/i.exec(headers.get('Authorization') ?? '')?.[1];
  let result: AppAgentToolVerification | { ok: false; reason: 'missing_token' | 'broker_unavailable' };
  if (!token) {
    result = { ok: false, reason: 'missing_token' };
  } else if (!env.MAIN_APP_BROKER) {
    result = { ok: false, reason: 'not_configured' };
  } else {
    try {
      // The broker constructs this DTO from JSON. The Workers RPC types cannot
      // infer serializability for AgentToolIdentity.context's unknown values.
      result = materializeRpcResult<AppAgentToolVerification>(await awaitRpc(env.MAIN_APP_BROKER.verifyAppAgentToolCall({
        token, url: request.url, appId, orgId, appRegistration: resolvedAccess.app_instance_id ?? null,
        // Older registry records omit the workspace, so the verifier skips that check.
        ...(typeof resolvedAccess.workspace_id === 'string' && resolvedAccess.workspace_id ? { workspaceId: resolvedAccess.workspace_id } : {}),
        ...(appInstanceId ? { appInstanceId } : {}),
      })));
    } catch {
      result = { ok: false, reason: 'broker_unavailable' };
    }
  }
  const unavailable = !result.ok && ['not_configured', 'jwks_unavailable', 'broker_unavailable'].includes(result.reason);
  const statusCode = result.ok ? 200 : unavailable ? 503 : 401;
  recordObservabilityEvent(env, {
    event: 'app_agent_tool_call', component: 'dispatcher', operation: 'verify',
    status: result.ok ? 'ok' : result.reason, severity: result.ok ? 'info' : 'warn',
    orgId, sampleIndex: appId, durationMs: Date.now() - startedAt, statusCode,
  });
  if (!result.ok) {
    const message = unavailable
      ? 'Agent tools are unavailable on this installation.'
      : 'A valid camelRun agent tool token is required.';
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message } }, {
      status: statusCode, headers: { 'Cache-Control': 'no-store' },
    });
  }
  headers.delete('Authorization');
  headers.set(AGENT_TOOL_IDENTITY_HEADER, encodeAgentToolIdentity(result.identity));
  return null;
}

/**
 * Dispatch request to the user worker
 * @param dispatchScriptName - The app registry key ({script}--{org-slug})
 * @param userFacingScriptName - The user-facing script name for error messages
 */
async function dispatchToWorker(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  dispatchScriptName: string,
  userFacingScriptName: string,
  accessInfo?: WorkerAccessInfo,
  authorized?: AuthorizedAppInstance,
): Promise<Response> {
  const url = new URL(request.url);
  const hostname = getRequestHostname(request, url);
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

  try {
    console.log(`[dispatcher] Routing to worker: ${dispatchScriptName}`);
    // Platform app hosts share a parent domain with sibling apps (and, on
    // *.apps.camelai.dev, the product): host-only cookies only. Hosts that are
    // not platform routes reach here only as verified custom domains (or as
    // server-side platform fetches), which own their registrable domain.
    const platformHost = parseWorkerRoute(hostname, env) !== null;
    const headers = new Headers(request.headers);
    stripPlatformAuthMaterial(headers, hostname);
    if (url.pathname === APP_AGENT_TOOLS_PATH) {
      if (!resolvedAccess) return errorResponse(error404Page(pageHomeUrl, userFacingScriptName));
      const refusal = await authenticateAgentToolRequest(
        env, request, headers, dispatchScriptName, resolvedAccess,
      );
      if (refusal) return refusal;
    }

    if (isSelfhostPublishingMode(env)) {
      if (!env.SELFHOST_APP_RUNNER) {
        throw new Error('Self-host app runner is not configured');
      }
      headers.set('x-camelai-selfhost-app-id', dispatchScriptName);
      // The runner reloads the record by name: it must still be the app admitted here.
      headers.delete(SELFHOST_EXPECTED_WORKSPACE_HEADER);
      headers.delete(SELFHOST_EXPECTED_INSTANCE_HEADER);
      if (authorized) {
        headers.set(SELFHOST_EXPECTED_WORKSPACE_HEADER, authorized.workspaceId);
        headers.set(SELFHOST_EXPECTED_INSTANCE_HEADER, authorized.appInstanceId ?? '');
      }
      const runner = env.SELFHOST_APP_RUNNER.get(
        env.SELFHOST_APP_RUNNER.idFromName(dispatchScriptName),
      );
      return applyAppResponseCachePolicy(sanitizeAppResponseCookies(
        await runner.fetch(new Request(request, { headers })),
        { platformHost, hostname },
      ));
    }

    const sanitizedRequest = new Request(request, { headers });
    if (!resolvedAccess) {
      throw new Error(`Worker not found: missing registry entry for ${dispatchScriptName}`);
    }

    const exports = ((ctx as unknown as { exports?: DynamicRuntimeExports })?.exports ?? {}) as DynamicRuntimeExports;
    return applyAppResponseCachePolicy(sanitizeAppResponseCookies(
      await dispatchDynamicWorkerEdge({
        request: sanitizedRequest,
        env,
        ctx,
        exports,
        dispatchScriptName,
        accessInfo: resolvedAccess,
      }),
      { platformHost, hostname },
    ));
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
  }
}

/**
 * Cookie names a deployed app may never set: anything in the platform's
 * `chiridion_` namespace (sessions, dispatcher sessions, OAuth state, preview
 * tokens) and the identity-proxy cookies. Compared case-insensitively and with
 * `__Host-`/`__Secure-` prefixes removed.
 */
export function isReservedAppCookieName(name: string): boolean {
  const unprefixed = name.trim().replace(/^__(Host|Secure)-/i, '').toLowerCase();
  if (unprefixed.startsWith('chiridion_')) return true;
  for (const reserved of PLATFORM_AUTH_COOKIE_NAMES) {
    if (reserved.replace(/^__(Host|Secure)-/i, '').toLowerCase() === unprefixed) return true;
  }
  return false;
}

function hasDisallowedCookieDomain(setCookie: string, hostname: string): boolean {
  for (const attribute of setCookie.split(';').slice(1)) {
    const separator = attribute.indexOf('=');
    const key = (separator >= 0 ? attribute.slice(0, separator) : attribute).trim().toLowerCase();
    if (key === 'domain') {
      const value = separator >= 0 ? attribute.slice(separator + 1).trim() : '';
      if (!value || value.replace(/^\./, '').toLowerCase() !== hostname) return true;
    }
  }
  return false;
}

/**
 * Whether a deployed app's `Set-Cookie` may reach the browser. On platform app
 * hosts (*.apps.camelai.dev, *.camelai.app, ...) every app shares a parent
 * domain with other apps and, on camelai.dev, with the main product, so a
 * `Domain=` cookie would let one app plant cookies on its siblings or the
 * product (session fixation / login CSRF). Apps there may only set host-only
 * cookies. On a verified custom domain the app owns the registrable domain, so
 * `Domain=` is allowed. Platform-reserved names are refused everywhere.
 */
export interface AppCookiePolicy {
  /** Whether the request host is a shared platform app host. */
  platformHost: boolean;
  /** The app host the response is served on. */
  hostname: string;
}

export function isAppSetCookieAllowed(setCookie: string, options: AppCookiePolicy): boolean {
  const separator = setCookie.indexOf('=');
  if (separator <= 0) return false;
  const name = setCookie.slice(0, separator);
  if (isReservedAppCookieName(name)) return false;
  if (options.platformHost && hasDisallowedCookieDomain(setCookie, options.hostname.toLowerCase().replace(/\.$/, ''))) return false;
  return true;
}

/**
 * Drops disallowed `Set-Cookie` headers from a deployed app's response. Returns
 * the original response when nothing is dropped.
 */
export function sanitizeAppResponseCookies(
  response: Response,
  options: AppCookiePolicy,
): Response {
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length === 0) return response;
  const allowed = setCookies.filter((cookie) => isAppSetCookieAllowed(cookie, options));
  if (allowed.length === setCookies.length) return response;
  console.warn(`[dispatcher] dropped ${setCookies.length - allowed.length} disallowed app Set-Cookie header(s)`);
  const headers = new Headers(response.headers);
  headers.delete('Set-Cookie');
  for (const cookie of allowed) headers.append('Set-Cookie', cookie);
  const webSocket = (response as Response & { webSocket?: WebSocket | null }).webSocket;
  if (response.status === 101 || webSocket) {
    return new Response(null, { status: response.status, statusText: response.statusText, headers, webSocket: webSocket ?? null });
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// A quoted field list is a single directive, even when it contains commas or escaped quotes.
function cacheControlDirectives(value: string): string[] {
  const directives: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    if (quoted && value[i] === '\\') i++;
    else if (value[i] === '"') quoted = !quoted;
    else if (!quoted && value[i] === ',') {
      directives.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  directives.push(value.slice(start).trim());
  return directives.filter(Boolean);
}

/** Keep browser cache lifetimes while preventing shared caches from serving an app after revocation. */
export function applyAppResponseCachePolicy(response: Response): Response {
  const cdnHeaders = [...response.headers.keys()].filter(name =>
    /(^|-)cdn-cache-control$/i.test(name) || /^(surrogate-control|edge-control|akamai-cache-control|x-accel-expires)$/i.test(name),
  );
  if (response.status === 101 || response.webSocket) {
    if (!cdnHeaders.length) return response;
    const headers = new Headers(response.headers);
    for (const name of cdnHeaders) headers.delete(name);
    return new Response(null, { status: response.status, statusText: response.statusText, headers, webSocket: response.webSocket });
  }
  const directives = cacheControlDirectives(response.headers.get('Cache-Control') ?? '');
  const kept = directives.filter(directive => {
    const name = directive.split('=', 1)[0].trim().toLowerCase();
    return name !== 'public' && name !== 's-maxage' && name !== 'proxy-revalidate'
      && !(name === 'private' && directive.includes('='));
  });
  const addPrivate = !kept.some(directive => /^(private|no-store)$/i.test(directive));
  const changePolicy = addPrivate || kept.length !== directives.length;
  if (!changePolicy && cdnHeaders.length === 0) return response;

  const headers = new Headers(response.headers);
  if (addPrivate) kept.unshift('private');
  if (changePolicy) headers.set('Cache-Control', kept.join(', '));
  for (const name of cdnHeaders) headers.delete(name);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const PLATFORM_AUTH_COOKIE_NAMES = new Set([
  DISPATCHER_SESSION_COOKIE,
  LEGACY_DISPATCHER_SESSION_COOKIE,
  WORKER_AUTH_NONCE_COOKIE,
  APP_PREVIEW_COOKIE,
  'chiridion_oauth_state',
  '__Host-chiridion_oauth_state',
  'CF_Authorization',
  '_pomerium',
  '_pomerium_csrf',
]);

export function stripPlatformAuthMaterial(headers: Headers, hostname: string): void {
  const referer = headers.get('Referer');
  if (referer) {
    try {
      if (new URL(referer, 'https://app.invalid').pathname === AUTH_CALLBACK_PATH) headers.delete('Referer');
    } catch { /* A malformed Referer has no callback path. */ }
  }
  const reservedCookieNames = new Set(PLATFORM_AUTH_COOKIE_NAMES);
  reservedCookieNames.add(getSessionCookieName(hostname));
  const cookies = headers.get('Cookie')
    ?.split(';')
    .map((cookie) => cookie.trim())
    .filter((cookie) => {
      const separator = cookie.indexOf('=');
      const name = separator >= 0 ? cookie.slice(0, separator).trim() : cookie;
      // The whole chiridion_ namespace (with or without a __Host-/__Secure-
      // prefix) is the platform's, as isReservedAppCookieName already says for
      // app Set-Cookie: a cookie a newer dispatcher sets, such as
      // __Host-chiridion_run_session, never reaches app code on this one either.
      return !reservedCookieNames.has(name) && !isReservedAppCookieName(name);
    });
  if (cookies?.length) headers.set('Cookie', cookies.join('; '));
  else headers.delete('Cookie');

  for (const header of [
    AGENT_TOOL_IDENTITY_HEADER,
    'X-Chiridion-Session-Id',
    'CF-Access-Jwt-Assertion',
    'CF-Access-Authenticated-User-Email',
    'X-Pomerium-Jwt-Assertion',
  ]) {
    headers.delete(header);
  }
}

export function parseAcceptMediaRanges(accept: string): { mediaRange: string; quality: number }[] {
  // Mask quoted parameter values so their commas and semicolons stay inside the value.
  const ranges = accept.replace(/"(?:[^"\\]|\\.)*(?:"|\\?$)/g, '""').split(',');
  return ranges.map(range => range.trim()).filter(Boolean).map(range => {
    const [mediaRange, ...parameters] = range.split(';');
    const weight = parameters.find(parameter => /^q(?:\s*=|$)/i.test(parameter.trim()));
    const value = weight === undefined ? '1' : weight.slice(weight.indexOf('=') + 1).trim();
    const quality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) ? Number(value) : 0;
    return { mediaRange: mediaRange.trim().toLowerCase(), quality };
  });
}

function isAppNavigation(request: Request): boolean {
  const fetchMode = request.headers.get('Sec-Fetch-Mode');
  if (fetchMode !== null) return fetchMode === 'navigate';

  const accept = request.headers.get('Accept');
  const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';
  if (accept === null) return isGetOrHead;

  const ranges = parseAcceptMediaRanges(accept);
  // Browsers and webviews without fetch metadata may send only */* on a page load.
  if (ranges.length === 1 && ranges[0].mediaRange === '*/*') {
    return isGetOrHead && ranges[0].quality > 0;
  }
  return ranges.some(({ mediaRange, quality }) => quality > 0 && (
    mediaRange === 'text/html' || mediaRange === 'application/xhtml+xml' || mediaRange === 'text/*'
  ));
}

/**
 * Redirect to main app for authentication
 */
async function redirectToAuth(
  env: Env,
  url: URL,
  hostname: string,
  scriptName: string,
  requiredOrgId: string,
  registryScriptName: string | null,
  cookieHeader: string | null,
): Promise<Response> {
  // Create auth state with return URL
  const returnUrl = `${url.protocol}//${appendCurrentPort(url, hostname)}`; // Just the origin, callback will add the path
  const state = await createAuthState(env.APP_KV, {
    return_url: returnUrl,
    script_name: scriptName,
    required_org_id: requiredOrgId,
    app_script_name: registryScriptName ?? undefined,
  });
  const returnPath = sanitizeWorkerAuthReturnPath(`${url.pathname}${url.search}`, AUTH_CALLBACK_PATH);
  const nonce = getWorkerAuthBrowserNonce(getCookieValue(cookieHeader, WORKER_AUTH_NONCE_COOKIE));
  await saveWorkerAuthBrowserBinding(env.APP_KV, state, nonce);
  if (returnPath && returnPath !== '/') {
    await saveWorkerAuthReturnPath(env.APP_KV, state, returnPath);
  }

  // Build main app auth URL
  const mainAppUrl = getMainAppUrl(hostname, env.MAIN_APP_URL);
  const authUrl = new URL('/auth/worker', mainAppUrl);
  authUrl.searchParams.set('state', state);

  return new Response(null, {
    status: 302,
    headers: {
      'Location': authUrl.toString(),
      'Set-Cookie': `${WORKER_AUTH_NONCE_COOKIE}=${nonce}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=900`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
