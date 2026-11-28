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

import { WorkerEntrypoint } from 'cloudflare:workers';
import { decryptCredentials } from '../../../src/lib/integration-crypto';
import { needsIntegrationTokenRefresh } from './integration-token-refresh.js';
import { buildIntegrationEnvVars, getIntegrationEnvVarPrefix } from './legacy-integration-env.js';
import { recordErrorEvent, recordObservabilityEvent } from './observability.js';
import { disposeRpcResource, forwardRpcStream, materializeRpcResult } from './rpc-result.js';
import type { Env } from './types.js';

export type BrokeredVirtualServiceName =
  | 'AIVirtualBinding'
  | 'CamelAiService'
  | 'ConnectionsService'
  | 'DataProxyService'
  | 'AnalysisAppService'
  | 'WarehouseService';

const ALLOWED_BROKERED_SERVICES: ReadonlySet<string> = new Set<BrokeredVirtualServiceName>([
  'AIVirtualBinding',
  'CamelAiService',
  'ConnectionsService',
  'DataProxyService',
  'AnalysisAppService',
  'WarehouseService',
]);

const ALLOWED_METHODS_BY_SERVICE: Record<BrokeredVirtualServiceName, ReadonlySet<string>> = {
  AIVirtualBinding: new Set(['run']),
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

function tenantScope(props: Record<string, unknown>): {
  orgId: string | null;
  workspaceId: string | null;
  userId: string | null;
} {
  const pick = (key: string): string | null =>
    typeof props[key] === 'string' ? (props[key] as string) : null;
  return { orgId: pick('orgId'), workspaceId: pick('workspaceId'), userId: pick('userId') };
}

type ExportFactoryMap = Record<
  string,
  ((options: { props: Record<string, unknown> }) => Record<string, (...args: unknown[]) => Promise<unknown>>) | undefined
>;

function isLiveRpcCapability(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (
    value instanceof ReadableStream ||
    value instanceof WritableStream ||
    value instanceof Request ||
    value instanceof Response
  ) {
    return true;
  }
  return typeof (value as Partial<Disposable>)[Symbol.dispose] === 'function';
}

export class DynamicServiceBroker extends WorkerEntrypoint<Env> {
  // Trusted dispatcher hydration, outside the virtual service invoke allowlist.
  async resolveLegacyIntegrationEnvVars(
    orgId: string,
    workspaceId: string,
    neededKeys: string[],
  ): Promise<Array<{ key: string; value: string; isSecret: true }>> {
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
    const records = materializeRpcResult(await org.getWorkspaceIntegrations(workspaceId));
    const resolved = new Map<string, string>();
    for (let record of records) {
      const prefix = getIntegrationEnvVarPrefix(record.name, record.integration_type);
      if (!keys.some((key) => key.startsWith(prefix))) continue;
      try {
        let credentials = record.credentials_encrypted
          ? await decryptCredentials(record.credentials_encrypted, this.env.INTEGRATION_SECRET_KEY)
          : {};
        if (needsIntegrationTokenRefresh(record, credentials)) {
          try {
            const refreshed = materializeRpcResult(
              await org.ensureFreshWorkspaceIntegration(workspaceId, record.id),
            );
            if (!refreshed) continue;
            if (refreshed.credentials_encrypted !== record.credentials_encrypted) {
              credentials = refreshed.credentials_encrypted
                ? await decryptCredentials(refreshed.credentials_encrypted, this.env.INTEGRATION_SECRET_KEY)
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
    props: Record<string, unknown>,
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    if (!ALLOWED_BROKERED_SERVICES.has(serviceName)) {
      throw new Error(`Unsupported brokered virtual service: ${String(serviceName)}`);
    }
    const allowedMethods = ALLOWED_METHODS_BY_SERVICE[serviceName];
    if (!allowedMethods.has(method)) {
      throw new Error(`Unsupported method ${String(method)} on ${serviceName}`);
    }
    const exportsMap = (this.ctx as unknown as { exports?: ExportFactoryMap }).exports;
    const factory = exportsMap?.[serviceName];
    if (typeof factory !== 'function') {
      throw new Error(`Virtual service entrypoint is not exported on chiridion-app: ${serviceName}`);
    }
    const stub = factory({ props });
    if (!stub || typeof stub[method] !== 'function') {
      disposeRpcResource(stub);
      throw new Error(`Method ${method} not found on ${serviceName}`);
    }
    const scope = tenantScope(props);
    const operation = `${serviceName}.${method}`;
    const timeoutMs = DYNAMIC_SERVICE_BROKER_TIMEOUT_MS[serviceName];
    const startedAt = Date.now();
    let releaseStub = true;
    let call: Promise<unknown> | undefined;
    try {
      // IMPORTANT: Call directly as `stub[method](...args)` — never `fn.apply(stub, args)`.
      // On Cloudflare Workers JSRPC stubs, `.apply` is intercepted as a remote RPC method name.
      call = stub[method](...args);
      const raw = await withTimeout(
        call,
        timeoutMs,
        () => new DynamicServiceBrokerTimeoutError(serviceName, method, timeoutMs),
      );
      if (raw instanceof ReadableStream) {
        // The stream is backed by the loopback stub: keep the stub until the
        // pump settles, and make the pump this invocation's own tracked work.
        releaseStub = false;
        return forwardRpcStream(this.ctx, raw, (error) => {
          disposeRpcResource(stub);
          recordObservabilityEvent(this.env, {
            event: 'dynamic_service_broker_stream_closed',
            severity: error ? 'warn' : 'info',
            component: 'dynamic_service_broker',
            operation,
            status: error ? 'error' : 'ok',
            ...scope,
            durationMs: Date.now() - startedAt,
            errorName: error instanceof Error ? error.name : error ? 'Error' : null,
            errorMessage: error instanceof Error ? error.message : error ? String(error) : null,
          });
        });
      }
      const materialized = materializeRpcResult(raw);
      if (materialized === raw && isLiveRpcCapability(raw)) {
        releaseStub = false;
      }
      return materialized;
    } catch (error) {
      // A rejected JsRpcPromise can retain the callee's response pipeline even
      // after await throws (cloudflare/workerd commit 1efc2db). Releasing the
      // service stub alone does not release this pipeline. Dispose on failures
      // and timeouts only; successful streams still need their call's lifetime.
      disposeRpcResource(call);
      const durationMs = Date.now() - startedAt;
      const status = error instanceof DynamicServiceBrokerTimeoutError ? 'timeout' : 'exception';
      // Args and results are never logged: they carry prompts, rows and credentials.
      console.error('[DynamicServiceBroker] invoke failed', {
        serviceName,
        method,
        status,
        durationMs,
        orgId: scope.orgId,
        workspaceId: scope.workspaceId,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      recordErrorEvent(this.env, {
        event: 'dynamic_service_broker_invoke_failed',
        component: 'dynamic_service_broker',
        operation,
        status,
        ...scope,
        durationMs,
        error,
      });
      throw error;
    } finally {
      if (releaseStub) {
        disposeRpcResource(stub);
      }
    }
  }
}
