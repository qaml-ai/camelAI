/**
 * DynamicServiceBroker — single trusted WorkerEntrypoint exported by `chiridion-app`
 * for `chiridion-dispatcher`'s hosted Dynamic Workers runtime.
 *
 * Why this exists:
 * - User apps deployed as Dynamic Workers run inside `chiridion-dispatcher`, while
 *   platform services (`AIVirtualBinding`, `CamelAiService`, `ConnectionsService`,
 *   `DataProxyService`, `AnalysisAppService`, `WarehouseService`) rely on
 *   `chiridion-app`'s secrets, AI Gateway tokens, egress relay, D1, and Sandbox
 *   Containers (`DbQueryContainer`, `AnalysisContainer`).
 * - Rather than duplicating secrets and container bindings onto `chiridion-dispatcher`
 *   (causing secret-rotation drift), `chiridion-dispatcher` binds this single trusted
 *   service entrypoint (`MAIN_APP_BROKER`) and forwards RPC calls with the app's
 *   verified tenant `props` (`orgId`, `workspaceId`, `userId`).
 * - `R2VirtualBucket`, `KVVirtualNamespace`, and `AssetsVirtualBinding` continue to
 *   run locally on `chiridion-dispatcher` against the exact same `chiridion-sandbox`
 *   R2 bucket and `APP_KV` namespace with zero extra hop.
 */

import { assertDoRpcCapability, mintDoRpcCapability, type DoRpcCapability } from '../../../src/lib/do-rpc-capability';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { verifyAppAgentToolCall, type AppAgentToolCall } from './agent-runtime/app-agent-tool-verifier';
import { decryptCredentials } from '../../../src/lib/integration-crypto';
import { needsIntegrationTokenRefresh } from './integration-token-refresh.js';
import { buildIntegrationEnvVars, getIntegrationEnvVarPrefix } from './legacy-integration-env.js';
import { recordErrorEvent, recordObservabilityEvent } from './observability.js';
import {
  materializeRpcResult,
  toBrokeredFailure,
  type BrokerInvokeOptions,
} from './rpc-result.js';

export type { BrokerInvokeOptions, BrokeredFailure } from './rpc-result.js';
import { executeVirtualAiRun, type AIVirtualBindingProps } from './ai-virtual-binding.js';
import { CAMELRUN_APP_TIMEOUT_MS } from './camelrun-app-routes.js';
import { createCamelRunAppService } from './camelrun-app-service.js';
import { createCamelAiService } from './camelai-service.js';
import { createConnectionsService } from './connections-service.js';
import { createDataProxyService } from './data-proxy-service.js';
import { createAnalysisAppService, type AnalysisServiceProps } from './analysis-service.js';
import { createWarehouseService } from './warehouse-service.js';
import type { VirtualServiceScope } from './virtual-service-scope.js';
import type { Env } from './types.js';

export type BrokeredVirtualServiceName =
  | 'AIVirtualBinding'
  | 'CamelRunAppService'
  | 'CamelAiService'
  | 'ConnectionsService'
  | 'DataProxyService'
  | 'AnalysisAppService'
  | 'WarehouseService';

const ALLOWED_BROKERED_SERVICES: ReadonlySet<string> = new Set<BrokeredVirtualServiceName>([
  'AIVirtualBinding',
  'CamelRunAppService',
  'CamelAiService',
  'ConnectionsService',
  'DataProxyService',
  'AnalysisAppService',
  'WarehouseService',
]);

const ALLOWED_METHODS_BY_SERVICE: Record<BrokeredVirtualServiceName, ReadonlySet<string>> = {
  AIVirtualBinding: new Set(['run']),
  CamelRunAppService: new Set(['fetch']),
  CamelAiService: new Set(['generateImage', 'transcribeAudio']),
  ConnectionsService: new Set([
    'list',
    'get',
    'tools',
    'methods',
    'find',
    'test',
    'verify',
    'invoke',
    '__invoke',
  ]),
  DataProxyService: new Set(['mssqlQuery', 'postgresQuery', 'mysqlQuery']),
  AnalysisAppService: new Set(['runCode', 'listConnections']),
  WarehouseService: new Set(['runCode', 'listConnections']),
};

/**
 * Upper bound on how long `invoke` waits for the brokered method to RETURN
 * (for a streaming AI reply that is the time to the first byte; the stream
 * itself is pumped afterwards and is not subject to this bound). Workers RPC
 * has no wall-clock limit of its own, so without this a wedged service holds
 * the dispatcher's call, and the user app's request, forever. Analysis and
 * warehouse `runCode` execute notebooks in a sandbox container, hence the
 * larger budgets; see `sandbox-exec-deadline.ts` for the container-side bounds.
 */
export const DYNAMIC_SERVICE_BROKER_TIMEOUT_MS: Record<BrokeredVirtualServiceName, number> = {
  AIVirtualBinding: 180_000,
  CamelRunAppService: CAMELRUN_APP_TIMEOUT_MS,
  CamelAiService: 180_000,
  ConnectionsService: 300_000,
  DataProxyService: 300_000,
  AnalysisAppService: 900_000,
  WarehouseService: 900_000,
};

export class DynamicServiceBrokerTimeoutError extends Error {
  constructor(serviceName: string, method: string, timeoutMs: number) {
    super(
      `DynamicServiceBroker: ${serviceName}.${method} did not return within ${timeoutMs} ms`,
    );
    this.name = 'DynamicServiceBrokerTimeoutError';
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  makeError: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(makeError());
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function tenantScope(props: AIVirtualBindingProps): {
  orgId: string | null;
  workspaceId: string | null;
  userId: string | null;
} {
  const pick = (key: keyof AIVirtualBindingProps): string | null => {
    const value = props[key];
    return typeof value === 'string' ? value : null;
  };
  return { orgId: pick('orgId'), workspaceId: pick('workspaceId'), userId: pick('userId') };
}

type BrokerProps = AIVirtualBindingProps & AnalysisServiceProps;
type BrokerScope = VirtualServiceScope<Env, BrokerProps>;
type InProcessDispatch = (
  scope: BrokerScope,
  serviceName: BrokeredVirtualServiceName,
  method: string,
  args: unknown[],
) => Promise<unknown>;

/** No WorkerEntrypoint instances or loopback RPC stubs are created here. */
const dispatchInProcess: InProcessDispatch = async (serviceScope, serviceName, method, args) => {
  const service = (() => {
    switch (serviceName) {
      case 'AIVirtualBinding':
        return { run: (model: string, input: unknown, options?: unknown) =>
          executeVirtualAiRun(serviceScope, model, input, options) };
      case 'CamelRunAppService':
        return createCamelRunAppService(serviceScope, DYNAMIC_SERVICE_BROKER_TIMEOUT_MS.CamelRunAppService);
      case 'CamelAiService': return createCamelAiService(serviceScope);
      case 'ConnectionsService': return createConnectionsService(serviceScope);
      case 'DataProxyService': return createDataProxyService(serviceScope);
      case 'AnalysisAppService': return createAnalysisAppService(serviceScope);
      case 'WarehouseService': return createWarehouseService(serviceScope);
    }
  })();
  const invoke = Reflect.get(service, method);
  if (typeof invoke !== 'function') {
    throw new Error(`Method ${method} not found on ${serviceName}`);
  }
  return Reflect.apply(invoke, service, args);
};

/**
 * Shared invocation boundary. Tests may explicitly supply a dispatcher to exercise
 * deadlines and stream failures; the RPC entrypoint always uses dispatchInProcess.
 */
export async function invokeBrokeredVirtualService(
  scope: BrokerScope,
  serviceName: BrokeredVirtualServiceName,
  method: string,
  args: unknown[],
  dispatch: InProcessDispatch = dispatchInProcess,
  options: BrokerInvokeOptions = {},
): Promise<unknown> {
  if (!ALLOWED_BROKERED_SERVICES.has(serviceName)) {
    throw new Error(`Unsupported brokered virtual service: ${String(serviceName)}`);
  }
  const allowedMethods = ALLOWED_METHODS_BY_SERVICE[serviceName];
  if (!allowedMethods.has(method)) {
    throw new Error(`Unsupported method ${String(method)} on ${serviceName}`);
  }
  const tenant = tenantScope(scope.props);
  const operation = `${serviceName}.${method}`;
  const timeoutMs = DYNAMIC_SERVICE_BROKER_TIMEOUT_MS[serviceName];
  const startedAt = Date.now();
  try {
    const call = dispatch(scope, serviceName, method, args);
    // CAMELRUN applies this budget inside fetch so it can abort the upstream
    // request and return an SDK-readable 504. An SSE body outlives that timer.
    const raw = serviceName === 'CamelRunAppService' && dispatch === dispatchInProcess
      ? await call
      : await withTimeout(
          call,
          timeoutMs,
          () => new DynamicServiceBrokerTimeoutError(serviceName, method, timeoutMs),
        );
    if (raw instanceof ReadableStream) {
      // AI returns a local fetch stream (with usage tracked by scope.waitUntil).
      // No RPC forwarding is needed here. Keep a standard local TransformStream
      // solely for completion telemetry: unlike the native IdentityTransformStream
      // forwarding helper, it propagates cancellation even while the source is idle.
      const { readable, writable } = new TransformStream();
      const onSettled = (error: unknown | null) => {
        recordObservabilityEvent(scope.env, {
          event: 'dynamic_service_broker_stream_closed',
          severity: error ? 'warn' : 'info',
          component: 'dynamic_service_broker',
          operation,
          status: error ? 'error' : 'ok',
          ...tenant,
          durationMs: Date.now() - startedAt,
          errorName: error instanceof Error ? error.name : error ? 'Error' : null,
          errorMessage: error instanceof Error ? error.message : error ? String(error) : null,
        });
      };
      scope.waitUntil(raw.pipeTo(writable).then(
        () => onSettled(null),
        (error: unknown) => onSettled(error ?? new Error('stream pump failed')),
      ));
      return readable;
    }
    // A service may return a DTO obtained from a Durable Object RPC subcall.
    return materializeRpcResult(raw);
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const status = error instanceof DynamicServiceBrokerTimeoutError ? 'timeout' : 'exception';
    // Args and results are never logged: they carry prompts, rows and credentials.
    console.error('[DynamicServiceBroker] invoke failed', {
      serviceName,
      method,
      status,
      durationMs,
      orgId: tenant.orgId,
      workspaceId: tenant.workspaceId,
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    recordErrorEvent(scope.env, {
      event: 'dynamic_service_broker_invoke_failed',
      component: 'dynamic_service_broker',
      operation,
      status,
      ...tenant,
      durationMs,
      error,
    });
    if (options.errorsAsValues) return toBrokeredFailure(error);
    throw error;
  }
}

export class DynamicServiceBroker extends WorkerEntrypoint<Env> {
  // Only the dispatcher can supply the app and org resolved from its registry.
  async verifyAppAgentToolCall(call: AppAgentToolCall, capability?: DoRpcCapability) {
    // The app/org in `call` are caller-supplied; only our dispatcher may ask.
    // A missing capability is accepted+logged (observe mode, independent of
    // which Worker deploys first) until DO_RPC_CAPABILITY_MISSING_MODE=enforce;
    // see OBSERVE_WHEN_MISSING in src/lib/do-rpc-capability.ts.
    await assertDoRpcCapability(this.env, 'DynamicServiceBroker.verifyAppAgentToolCall', capability);
    return verifyAppAgentToolCall(this.env, call);
  }

  // Trusted dispatcher hydration, outside the virtual service invoke allowlist.
  // Returns DECRYPTED integration secrets, and any Worker in the account can
  // service-bind this entrypoint: capability-gated (src/lib/do-rpc-capability.ts).
  async resolveLegacyIntegrationEnvVars(
    orgId: string,
    workspaceId: string,
    neededKeys: string[],
    capability: DoRpcCapability,
  ): Promise<Array<{ key: string; value: string; isSecret: true }>> {
    await assertDoRpcCapability(this.env, 'DynamicServiceBroker.resolveLegacyIntegrationEnvVars', capability);
    if (
      typeof orgId !== 'string' || !orgId.trim() ||
      typeof workspaceId !== 'string' || !workspaceId.trim() ||
      !Array.isArray(neededKeys)
    ) {
      return [];
    }
    const keys = neededKeys.filter((key) => typeof key === 'string' && /^INT_[A-Z0-9_]+$/.test(key));
    if (keys.length === 0) return [];
    const requested = new Set(keys);

    const org = this.env.ORG.get(this.env.ORG.idFromName(orgId));
    // The OrgDO integration read can migrate rows from a legacy WorkspaceDO.
    // Verify ownership before that read so it can only migrate this org's rows.
    const workspace = materializeRpcResult(await org.getWorkspaceRecord(workspaceId));
    if (workspace?.org_id !== orgId) return [];
    const records = materializeRpcResult(await org.getWorkspaceIntegrations(workspaceId, await mintDoRpcCapability(this.env, "OrgDO.getWorkspaceIntegrations")));
    const resolved = new Map<string, string>();
    for (let record of records) {
      const prefix = getIntegrationEnvVarPrefix(record.name, record.integration_type);
      if (!keys.some((key) => key.startsWith(prefix))) continue;
      try {
        let credentials = record.credentials_encrypted
          ? await decryptCredentials(record.credentials_encrypted, this.env, { store: "integrations" })
          : {};
        if (needsIntegrationTokenRefresh(record, credentials)) {
          try {
            const refreshed = materializeRpcResult(
              await org.ensureFreshWorkspaceIntegration(workspaceId, record.id, await mintDoRpcCapability(this.env, "OrgDO.ensureFreshWorkspaceIntegration")),
            );
            if (!refreshed) continue;
            if (refreshed.credentials_encrypted !== record.credentials_encrypted) {
              credentials = refreshed.credentials_encrypted
                ? await decryptCredentials(refreshed.credentials_encrypted, this.env, { store: "integrations" })
                : {};
            }
            record = refreshed;
          } catch {
            console.error('[DynamicServiceBroker] Failed to request integration token refresh', {
              orgId,
              workspaceId,
              integrationId: record.id,
            });
          }
        }
        const config = JSON.parse(record.config) as Record<string, unknown>;
        const vars = buildIntegrationEnvVars([{
          name: record.name,
          integration_type: record.integration_type,
          credentials,
          config,
        }]);
        for (const [key, value] of Object.entries(vars)) {
          if (requested.has(key)) resolved.set(key, value);
        }
      } catch {
        console.error('[DynamicServiceBroker] Failed to resolve legacy integration env vars', {
          orgId,
          workspaceId,
          integrationId: record.id,
        });
      }
    }

    return Array.from(resolved, ([key, value]) => ({ key, value, isSecret: true }));
  }

  async invoke(
    serviceName: BrokeredVirtualServiceName,
    props: BrokerProps,
    method: string,
    args: unknown[],
    options?: BrokerInvokeOptions,
  ): Promise<unknown> {
    // `props` (orgId/workspaceId/userId) is caller-supplied tenant scope, and
    // any Worker in the account can service-bind this entrypoint. Rejecting
    // here (instead of a brokered failure value) is deliberate: a forged call
    // gets no tenant work at all.
    await assertDoRpcCapability(this.env, 'DynamicServiceBroker.invoke', options?.capability);
    return invokeBrokeredVirtualService(
      { env: this.env, props, waitUntil: (promise) => this.ctx.waitUntil(promise) },
      serviceName,
      method,
      args,
      dispatchInProcess,
      { errorsAsValues: options?.errorsAsValues === true },
    );
  }
}
