/**
 * Host WorkerEntrypoint RPC services injected into Dynamic Workers:
 * - TenantDoRouter: sharded DO fetch (preserving WebSockets) + structured-clone RPC
 * - AlarmMediator: stateless alarm bridge to TenantObjectSupervisorDO (workerd #6810)
 * - QuotaReporter: out-of-band reporter for candidate and enforced quota trips
 * - CodemodeLoaderProxy: nested sandboxed Dynamic Worker execution for legacy LOADER apps
 * - UserLogsTail: forwards Dynamic Worker console/exception tail events to WorkerLogsDO
 */

import { WorkerEntrypoint } from 'cloudflare:workers';
import type { WorkerLogsDO } from '../../../main/src/worker-logs-do';
import {
  dynamicDoAliasKey,
  type AppQuotaTier,
  type AppRuntimeMode,
  type DynamicWorkerRegistryFields,
} from '../../../main/src/dynamic-worker-registry';
import { forwardRpcResult, forwardRpcStream, materializeRpcResult, unwrapRpcOutcome, type RpcStreamForwardScope } from '../../../main/src/rpc-result';
import { currentUtcDayBucket, observedQuotaLimitsForTier, quotaExceededMessage, quotaExceededResponse, quotaLimitsForTier, reportTierQuotaTrip, resolveQuotaTier, type AppTierQuotaEnv } from './quota-policy';
import type { SupervisorIdentity, TenantObjectSupervisorDO } from './supervisor-do';
import { createRouterDiagnostic, diagnosticId, diagnosticObjectKind, type RouterDiagnostic, type RouterDiagnosticContext } from './router-diagnostics';
import { assertValidClassIdentifier } from './wrapper-generator';
import { readLiveObjectOwnership, type LiveOwnershipPointer } from './live-ownership';
import { deriveLiveSourceSecret } from './live-protocol';
import { sha256HexString, signMigrationRequest } from './migration-protocol';
import { encodeLiveValue, decodeLiveRpcResponse, encodeLiveRequest } from './live-wire';

export interface EntrypointsEnv extends AppTierQuotaEnv {
  APP_KV: KVNamespace;
  R2_BUCKET?: R2Bucket;
  MIGRATION_HMAC_SECRET?: string;
  DISPATCHER?: { get(name: string): { fetch(request: Request): Promise<Response> } };
  TENANT_DO_SUPERVISOR?: DurableObjectNamespace<TenantObjectSupervisorDO>;
  USER_APP_LOADER?: WorkerLoader;
  WORKER_LOGS?: DurableObjectNamespace<WorkerLogsDO>;
  APP_USAGE_AE?: AnalyticsEngineDataset;
}

export interface TenantDoRouterProps {
  dispatchScriptName: string;
  orgId: string;
  quotaTier?: AppQuotaTier;
  bundleR2Key?: string;
  runtimeMode?: AppRuntimeMode;
  classNames?: string[];
  liveMigration?: DynamicWorkerRegistryFields['live_migration'];
  liveRouting?: boolean;
}

const HEX_DO_ID_RE = /^[0-9a-f]{64}$/i;
const MAX_BUFFERED_DO_RESPONSE_BYTES = 4 * 1024 * 1024;

function replayBody(
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  prefix: Uint8Array<ArrayBuffer>[],
): ReadableStream<Uint8Array> {
  let canceled = false;
  return new ReadableStream({
    type: 'bytes',
    start(controller) {
      for (const chunk of prefix) controller.enqueue(chunk);
    },
    async pull(controller) {
      try {
        let next = await reader.read();
        while (!next.done && next.value.byteLength === 0) next = await reader.read();
        if (canceled) return;
        if (next.done) {
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        if (!canceled) {
          void reader.cancel(error).catch(() => {});
          reader.releaseLock();
          throw error;
        }
      }
    },
    async cancel(reason) {
      canceled = true;
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  });
}

/**
 * A streamed reply crosses two RPC hops here (facet → supervisor → this entrypoint →
 * user worker). Returned as-is, its bytes flow between the remote peers and this
 * invocation has no work of its own, so the runtime cancels it as hung and tears
 * the stream down (see forwardRpcStream). Re-home the body on a local pump.
 */
function pumpResponseBody(scope: RpcStreamForwardScope, response: Response, body: ReadableStream): Response {
  return new Response(forwardRpcStream(scope, body), response);
}

async function materializeDoResponse(scope: RpcStreamForwardScope, response: Response, method: string): Promise<Response> {
  const body = response.body;
  if (!body || method === 'HEAD' || response.status === 101 || response.webSocket) return response;
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (
    contentType.includes('text/event-stream') || contentType.includes('application/x-ndjson') ||
    Number(response.headers.get('content-length')) > MAX_BUFFERED_DO_RESPONSE_BYTES
  ) {
    return pumpResponseBody(scope, response, body);
  }

  // Drain small replies before returning them through RPC so the caller can drop
  // the reply without leaving a pipe back to the supervisor open.
  const reader = body.getReader();
  let buffer = new Uint8Array(0);
  let size = 0;
  let streaming = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new Response(buffer.subarray(0, size), response);

      const nextSize = size + value.byteLength;
      if (nextSize > MAX_BUFFERED_DO_RESPONSE_BYTES) {
        // Replay the bytes already read, then stream the rest from the same reader.
        const prefix = size ? [buffer.subarray(0, size), value] : [value];
        const forwarded = pumpResponseBody(scope, response, replayBody(reader, prefix));
        streaming = true;
        return forwarded;
      }
      if (nextSize > buffer.byteLength) {
        const capacity = Math.max(nextSize, Math.min(buffer.byteLength * 2, MAX_BUFFERED_DO_RESPONSE_BYTES));
        const expanded = new Uint8Array(capacity);
        expanded.set(buffer);
        buffer = expanded;
      }
      buffer.set(value, size);
      size = nextSize;
    }
  } finally {
    if (!streaming) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

function cancelRequestBody(request: Request): void {
  try {
    const body = request.body;
    if (body && !body.locked) {
      // Cancellation can wait for another tee branch. Start it without delaying the error.
      void body.cancel().catch(() => {});
    }
  } catch {}
}

const tenantDoRouterHopCounts = new WeakMap<TenantDoRouter, { count: number; observedDay?: number }>();

async function tenantDoHopBudgetExceeded(router: TenantDoRouter, env: EntrypointsEnv, ctx: Pick<ExecutionContext, 'waitUntil'>, props?: TenantDoRouterProps): Promise<boolean> {
  const tier = resolveQuotaTier(props?.quotaTier);
  const app = props?.dispatchScriptName;
  const limits = observedQuotaLimitsForTier(tier, env, app);
  const maxHops = limits?.maxDoHopsPerRequest ?? 0;
  let state = tenantDoRouterHopCounts.get(router);
  if (!state) {
    state = { count: 0 };
    tenantDoRouterHopCounts.set(router, state);
  }
  const hopCount = state.count;
  if (maxHops > 0 && hopCount >= maxHops) {
    const enforced = (quotaLimitsForTier(tier, env, app)?.maxDoHopsPerRequest ?? 0) > 0;
    const day = currentUtcDayBucket();
    if (enforced || state.observedDay !== day) {
      if (!enforced) state.observedDay = day;
      const reporting = reportTierQuotaTrip(env, {
        dispatchScriptName: props?.dispatchScriptName ?? 'unknown',
        orgId: props?.orgId ?? '',
        quotaTier: tier,
        reason: 'do_hops',
        limit: maxHops,
        observed: hopCount,
      });
      if (enforced) await reporting;
      else ctx.waitUntil(reporting);
    }
    if (enforced) return true;
  }
  state.count += 1;
  return false;
}

async function resolveCanonicalObjectId(
  env: EntrypointsEnv,
  appId: string,
  className: string,
  rawObjectId: string,
  diagnostic?: RouterDiagnostic,
): Promise<string> {
  diagnostic?.phase('alias.lookup.before', { rawKind: diagnosticObjectKind(rawObjectId) });
  if (HEX_DO_ID_RE.test(rawObjectId)) {
    const aliased = await env.APP_KV.get(dynamicDoAliasKey(appId, className, rawObjectId));
    diagnostic?.phase('alias.lookup.after', {
      found: Boolean(aliased), aliasKind: aliased ? diagnosticObjectKind(aliased) : undefined,
      aliasHash: aliased ? diagnosticId(aliased) : undefined,
    });
    if (aliased) return aliased;
  }
  diagnostic?.phase('alias.identity', { canonicalHash: diagnosticId(rawObjectId) });
  return rawObjectId;
}

async function readTenantLiveOwnership(
  env: EntrypointsEnv,
  props: TenantDoRouterProps | undefined,
  appId: string,
  className: string,
  objectId: string,
): Promise<LiveOwnershipPointer | null | undefined> {
  if (!props?.liveMigration && !props?.liveRouting) return undefined;
  if (!env.R2_BUCKET) throw new Error('Live object ownership storage is unavailable');
  let pointer: LiveOwnershipPointer | null;
  try { pointer = await readLiveObjectOwnership(env.R2_BUCKET, appId, className, objectId); }
  catch {
    // The WfP wrapper checks its durable marker before admitting a writer.
    // Unknown objects keep serving there even if the ownership store is down.
    return null;
  }
  if (pointer?.live_migration.state === 'committed' && pointer.runtime_mode !== 'dynamic') {
    throw new Error('Invalid live object ownership');
  }
  return pointer;
}

async function forwardTenantWfpObject(
  env: EntrypointsEnv,
  appId: string,
  className: string,
  objectId: string,
  action: 'object-fetch' | 'object-rpc',
  body: Record<string, unknown>,
): Promise<Response> {
  if (!env.DISPATCHER || !env.MIGRATION_HMAC_SECRET) throw new Error('Live WfP object bridge is unavailable');
  const url = new URL('/__chiridion_live/' + action, 'https://wfp-live.internal');
  url.searchParams.set('dispatchScriptName', appId);
  url.searchParams.set('className', className);
  url.searchParams.set('objectId', objectId);
  const text = JSON.stringify({ ...body, hop: 0 }), timestamp = Date.now();
  const secret = await deriveLiveSourceSecret(env.MIGRATION_HMAC_SECRET, appId);
  const signature = await signMigrationRequest(secret, url.pathname + url.search + ':' + await sha256HexString(text), timestamp);
  return env.DISPATCHER.get(appId).fetch(new Request(url, {
    method: 'POST', headers: {
      'Content-Type': 'application/json', 'x-chiridion-migration-ts': String(timestamp), 'x-chiridion-migration-sig': signature,
    }, body: text,
  }));
}

async function getTenantDoSupervisor(
  env: EntrypointsEnv,
  props: TenantDoRouterProps | undefined,
  appId: string,
  className: string,
  rawObjectId: string,
  diagnostic?: RouterDiagnostic,
  live?: LiveOwnershipPointer | null,
): Promise<{
  stub: DurableObjectStub<TenantObjectSupervisorDO>;
  identity: SupervisorIdentity;
}> {
  if (!env.TENANT_DO_SUPERVISOR) {
    throw new Error('TENANT_DO_SUPERVISOR binding is not configured on dispatcher');
  }
  const canonicalId = live?.live_migration.state === 'committed'
    ? live.live_migration.objectId
    : await resolveCanonicalObjectId(env, appId, className, rawObjectId, diagnostic);
  const supervisorKey = `${appId}:${className}:${canonicalId}`;
  diagnostic?.phase('supervisor.stub.before', { canonicalHash: diagnosticId(canonicalId), canonicalKind: diagnosticObjectKind(canonicalId) });
  const stub = env.TENANT_DO_SUPERVISOR.get(
    env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey),
  );
  diagnostic?.phase('supervisor.stub.created');
  return {
    stub,
    identity: {
      supervisorKey,
      dispatchScriptName: appId,
      className,
      objectId: canonicalId,
      ...(live?.bundle_r2_key || props?.bundleR2Key ? { bundleR2Key: live?.bundle_r2_key || props?.bundleR2Key } : {}),
      ...(props?.quotaTier ? { quotaTier: props.quotaTier } : {}),
      ...(live?.live_migration.state === 'committed' ? { runtimeMode: 'dynamic' as const } : props?.runtimeMode ? { runtimeMode: props.runtimeMode } : {}),
    },
  };
}

function isAllowedTenantDoClass(props: TenantDoRouterProps | undefined, className: string): boolean {
  if (!Array.isArray(props?.classNames)) return true;
  return props.classNames.includes(className);
}

/**
 * IMPORTANT: Keep all internal helpers module-scoped (never prototype methods,
 * even TypeScript `private` ones) because Workers RPC exposes every method and
 * getter on a `WorkerEntrypoint` prototype.
 */
export class TenantDoRouter extends WorkerEntrypoint<EntrypointsEnv, TenantDoRouterProps> {
  async fetchObject(
    appId: string,
    className: string,
    objectId: string,
    request: Request,
  ): Promise<Response> {
    let uploadAbort: AbortController | undefined;
    try {
      if (await tenantDoHopBudgetExceeded(this, this.env, this.ctx, this.ctx.props)) {
        cancelRequestBody(request);
        return quotaExceededResponse(resolveQuotaTier(this.ctx.props?.quotaTier), 'do_hops');
      }
      const expectedApp = this.ctx.props?.dispatchScriptName?.trim();
      if (!expectedApp || appId !== expectedApp) {
        cancelRequestBody(request);
        return new Response('Cross-app Durable Object access denied', { status: 403 });
      }
      try {
        assertValidClassIdentifier(className);
      } catch {
        cancelRequestBody(request);
        return new Response('Invalid Durable Object class name', { status: 400 });
      }
      if (!isAllowedTenantDoClass(this.ctx.props, className)) {
        cancelRequestBody(request);
        return new Response('Forbidden Durable Object class', { status: 403 });
      }
      const live = await readTenantLiveOwnership(this.env, this.ctx.props, appId, className, objectId);
      if (live !== undefined && live?.live_migration.state !== 'committed') {
        const response = await forwardTenantWfpObject(this.env, appId, className, objectId, 'object-fetch', { request: await encodeLiveRequest(request) });
        return await materializeDoResponse(this.ctx, response, request.method);
      }
      const { stub, identity } = await getTenantDoSupervisor(this.env, this.ctx.props, appId, className, objectId, undefined, live);
      const headers = new Headers(request.headers);
      headers.set('x-chiridion-app-id', identity.dispatchScriptName);
      headers.set('x-chiridion-do-class', identity.className);
      headers.set('x-chiridion-do-id', identity.objectId);
      headers.set('x-chiridion-supervisor-key', identity.supervisorKey);
      headers.delete('x-chiridion-legacy-forwarded');
      if (identity.bundleR2Key) headers.set('x-chiridion-bundle-key', identity.bundleR2Key);
      if (identity.quotaTier) headers.set('x-chiridion-quota-tier', identity.quotaTier);
      if (identity.runtimeMode) {
        headers.set('x-chiridion-runtime-mode', identity.runtimeMode);
      } else {
        headers.delete('x-chiridion-runtime-mode');
      }

      const init: RequestInit = { method: request.method, headers };
      if (request.body && request.method !== 'GET' && request.method !== 'HEAD') {
        uploadAbort = new AbortController();
        init.body = request.body;
        init.signal = uploadAbort.signal;
      }
      const response = await stub.fetch(new Request(request.url, init));
      return await materializeDoResponse(this.ctx, response, request.method);
    } catch (error) {
      // The outgoing fetch may still hold the request body lock when reading the reply fails.
      uploadAbort?.abort();
      cancelRequestBody(request);
      throw error;
    }
  }

  async rpcObject(
    appId: string,
    className: string,
    objectId: string,
    method: string,
    args: unknown[],
    diagnosticContext?: RouterDiagnosticContext,
  ): Promise<unknown> {
    const diagnostic = createRouterDiagnostic({ dispatchScriptName: appId, className, objectId }, 'router.rpcObject', diagnosticContext);
    diagnostic?.phase('enter', { methodHash: diagnosticId(method), runtimeMode: this.ctx.props?.runtimeMode });
    if (await tenantDoHopBudgetExceeded(this, this.env, this.ctx, this.ctx.props)) {
      throw new Error(quotaExceededMessage(resolveQuotaTier(this.ctx.props?.quotaTier), 'do_hops'));
    }
    const expectedApp = this.ctx.props?.dispatchScriptName?.trim();
    if (!expectedApp || appId !== expectedApp) {
      throw new Error('Cross-app Durable Object RPC access denied');
    }
    assertValidClassIdentifier(className);
    if (!isAllowedTenantDoClass(this.ctx.props, className)) {
      throw new Error('Forbidden Durable Object class');
    }
    if (!method || method === 'fetch' || method.startsWith('__chiridion')) {
      throw new Error(`Disallowed Durable Object RPC method: ${method}`);
    }
    diagnostic?.phase('guards.passed');
    const live = await readTenantLiveOwnership(this.env, this.ctx.props, appId, className, objectId);
    if (live !== undefined && live?.live_migration.state !== 'committed') {
      const response = await forwardTenantWfpObject(this.env, appId, className, objectId, 'object-rpc', { method, args: encodeLiveValue(args) });
      return decodeLiveRpcResponse(response);
    }
    const { stub, identity } = await getTenantDoSupervisor(this.env, this.ctx.props, appId, className, objectId, diagnostic, live);
    // Rejections across an RPC hop can pin its invocation in workerd. Receive
    // failures as data, release that pipeline, and throw in this invocation.
    diagnostic?.phase('supervisor.call.before');
    const call = stub.rpcCall(identity, method, args, {
      errorsAsValues: true,
      ...(diagnostic ? { diagnostic: diagnostic.context } : {}),
    });
    diagnostic?.phase('supervisor.call.created');
    return forwardRpcResult(this.ctx, call, unwrapRpcOutcome, diagnostic?.phase);
  }
}

export interface AlarmMediatorProps {
  supervisorKey: string;
  dispatchScriptName: string;
  orgId: string;
  quotaTier?: AppQuotaTier;
}

function getAlarmSupervisorStub(
  env: EntrypointsEnv,
  props: AlarmMediatorProps | undefined,
): DurableObjectStub<TenantObjectSupervisorDO> {
  if (!env.TENANT_DO_SUPERVISOR) {
    throw new Error('TENANT_DO_SUPERVISOR binding is not configured');
  }
  const supervisorKey = props?.supervisorKey?.trim();
  if (!supervisorKey) {
    throw new Error('AlarmMediator is missing supervisorKey scope');
  }
  return env.TENANT_DO_SUPERVISOR.get(
    env.TENANT_DO_SUPERVISOR.idFromName(supervisorKey),
  );
}

export class AlarmMediator extends WorkerEntrypoint<EntrypointsEnv, AlarmMediatorProps> {
  async setAlarm(
    scheduledTimeMs: number,
    options?: DurableObjectSetAlarmOptions,
  ): Promise<void> {
    await getAlarmSupervisorStub(this.env, this.ctx.props).setFacetAlarm(
      scheduledTimeMs,
      options,
      this.ctx.props.quotaTier,
    );
  }

  async getAlarm(options?: DurableObjectGetAlarmOptions): Promise<number | null> {
    return getAlarmSupervisorStub(this.env, this.ctx.props).getFacetAlarm(options);
  }

  async deleteAlarm(options?: DurableObjectSetAlarmOptions): Promise<void> {
    await getAlarmSupervisorStub(this.env, this.ctx.props).deleteFacetAlarm(options);
  }
}

export interface QuotaReporterProps {
  supervisorKey: string;
  dispatchScriptName: string;
  orgId: string;
  quotaTier?: AppQuotaTier;
}

export class QuotaReporter extends WorkerEntrypoint<EntrypointsEnv, QuotaReporterProps> {
  async reportQuotaTrip(
    reason: string,
    limit: number,
    observed: number,
    tripCountInEvent: number,
  ): Promise<void> {
    if (!this.env.TENANT_DO_SUPERVISOR) return;
    const stub = this.env.TENANT_DO_SUPERVISOR.get(
      this.env.TENANT_DO_SUPERVISOR.idFromName(this.ctx.props.supervisorKey),
    );
    await stub.reportQuotaTrip(reason, limit, observed, tripCountInEvent);
  }
}

export interface CodemodeLoaderProxyProps {
  dispatchScriptName: string;
  orgId: string;
}

export interface CodemodeWorkerSpec {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, string | WorkerLoaderModule>;
  env?: Record<string, unknown>;
}

function disposeQuietly(resource: unknown): void {
  if (typeof resource === 'object' && resource !== null && Symbol.dispose in resource) {
    try {
      (resource as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
    } catch {}
  }
}

/**
 * Hand a nested stub's Response back over RPC: pump its body locally and release
 * the stubs once the pump settles; a WebSocket stays bound to its stubs for life;
 * a body-less response needs nothing kept. Returns whether release was deferred.
 */
function forwardNestedResponse(
  scope: RpcStreamForwardScope,
  response: Response,
  release: () => void,
): { response: Response; deferred: boolean } {
  if (response.webSocket || response.status === 101) return { response, deferred: true };
  const body = response.body;
  if (!body) return { response, deferred: false };
  return { response: new Response(forwardRpcStream(scope, body, release), response), deferred: true };
}

function spawnCodemodeWorker(
  env: EntrypointsEnv,
  props: CodemodeLoaderProxyProps | undefined,
  id: string | null,
  spec: CodemodeWorkerSpec,
): WorkerStub {
  if (!env.USER_APP_LOADER) {
    throw new Error('USER_APP_LOADER binding is not configured for codemode proxy');
  }
  const dispatchScriptName = props?.dispatchScriptName?.trim();
  if (!dispatchScriptName) {
    throw new Error('CodemodeLoaderProxy is missing dispatchScriptName scope');
  }
  const normalizedModules: Record<string, string | WorkerLoaderModule> = {};
  for (const [modName, modVal] of Object.entries(spec.modules)) {
    if (typeof modVal === 'string' && !modName.endsWith('.js') && !modName.endsWith('.py')) {
      normalizedModules[modName] = { js: modVal };
    } else {
      normalizedModules[modName] = modVal;
    }
  }
  const code: WorkerLoaderWorkerCode = {
    compatibilityDate: spec.compatibilityDate || '2026-07-13',
    compatibilityFlags: spec.compatibilityFlags ?? ['nodejs_compat'],
    mainModule: spec.mainModule,
    modules: normalizedModules,
    ...(spec.env ? { env: spec.env } : {}),
    // Always enforce zero raw network egress inside nested codemode sandboxes.
    globalOutbound: null,
  };
  const loader = env.USER_APP_LOADER as WorkerLoader & {
    load?: (c: WorkerLoaderWorkerCode) => WorkerStub;
  };
  if (!id && typeof loader.load === 'function') {
    return loader.load(code);
  }
  const scopedId = `cm:${dispatchScriptName}:${id ?? crypto.randomUUID()}`;
  return loader.get(scopedId, () => code);
}

export class CodemodeLoaderProxy extends WorkerEntrypoint<EntrypointsEnv, CodemodeLoaderProxyProps> {
  /**
   * 2-hop RPC execution matching `@cloudflare/codemode`'s DynamicWorkerExecutor:
   * forwards `dispatchers` / `connectors` containing UserApp `RpcTarget`s directly
   * into the nested sandbox entrypoint's method (e.g. `evaluate(...)`).
   */
  async invokeEntrypoint(
    id: string | null,
    spec: CodemodeWorkerSpec,
    entrypointName: string | undefined,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    const worker = spawnCodemodeWorker(this.env, this.ctx.props, id, spec);
    let ep: Record<string, (...a: unknown[]) => Promise<unknown>> | undefined;
    const release = () => {
      disposeQuietly(ep);
      disposeQuietly(worker);
    };
    let releaseNow = true;
    try {
      ep = worker.getEntrypoint(entrypointName) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const raw = await ep[method]!(...args);
      if (raw instanceof ReadableStream) {
        // The nested stub backs the stream: keep it until the pump settles, and make
        // the pump this invocation's own tracked work (see forwardRpcStream).
        releaseNow = false;
        return forwardRpcStream(this.ctx, raw, release);
      }
      if (raw instanceof Response) {
        const forwarded = forwardNestedResponse(this.ctx, raw, release);
        releaseNow = !forwarded.deferred;
        return forwarded.response;
      }
      // Anything else (data, or a capability returned by identity) releases the nested
      // stubs now: a pinned stub with no pump to settle would never be released.
      return materializeRpcResult(raw);
    } finally {
      if (releaseNow) release();
    }
  }

  async fetchEntrypoint(
    id: string | null,
    spec: CodemodeWorkerSpec,
    entrypointName: string | undefined,
    request: Request,
  ): Promise<Response> {
    const worker = spawnCodemodeWorker(this.env, this.ctx.props, id, spec);
    let ep: Fetcher | undefined;
    const release = () => {
      disposeQuietly(ep);
      disposeQuietly(worker);
    };
    let releaseNow = true;
    try {
      ep = worker.getEntrypoint(entrypointName);
      const forwarded = forwardNestedResponse(this.ctx, await ep.fetch(request), release);
      releaseNow = !forwarded.deferred;
      return forwarded.response;
    } finally {
      if (releaseNow) release();
    }
  }
}

export interface UserLogsTailProps {
  dispatchScriptName: string;
  orgId: string;
}

interface NormalizedLogEvent {
  timestamp: number;
  level: string;
  message: string | null;
  exception: string | null;
  scriptVersion: string | null;
}

function formatTraceMessage(parts: unknown[] | undefined): string | null {
  if (!parts || parts.length === 0) return null;
  return parts
    .map((part) => {
      if (typeof part === 'string') return part;
      try {
        return JSON.stringify(part);
      } catch {
        return String(part);
      }
    })
    .join(' ');
}

export class UserLogsTail extends WorkerEntrypoint<EntrypointsEnv, UserLogsTailProps> {
  async tail(events: TraceItem[]): Promise<void> {
    if (!this.env.WORKER_LOGS) return;
    const scriptName = this.ctx.props?.dispatchScriptName;
    if (!scriptName) return;

    const normalized: NormalizedLogEvent[] = [];
    for (const item of events) {
      const timestamp = item.eventTimestamp ?? Date.now();
      const scriptVersion = item.scriptVersion ? String(item.scriptVersion) : null;
      if (item.logs && item.logs.length > 0) {
        for (const log of item.logs) {
          normalized.push({
            timestamp: log.timestamp ?? timestamp,
            level: log.level ?? 'log',
            message: formatTraceMessage(log.message as unknown[] | undefined),
            exception: null,
            scriptVersion,
          });
        }
      }
      if (item.exceptions && item.exceptions.length > 0) {
        for (const ex of item.exceptions) {
          normalized.push({
            timestamp: ex.timestamp ?? timestamp,
            level: 'error',
            message: ex.message ?? null,
            exception: ex.name ? `${ex.name}: ${ex.message ?? ''}` : (ex.message ?? null),
            scriptVersion,
          });
        }
      }
    }

    if (normalized.length === 0) return;
    try {
      const id = this.env.WORKER_LOGS.idFromName(scriptName);
      const stub = this.env.WORKER_LOGS.get(id) as unknown as {
        ingestLogs(events: NormalizedLogEvent[]): Promise<void>;
      };
      await stub.ingestLogs(normalized);
    } catch (error) {
      console.error('[dynamic-logs-tail] failed to store logs', {
        scriptName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
