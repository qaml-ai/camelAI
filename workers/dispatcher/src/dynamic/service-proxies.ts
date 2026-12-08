/**
 * Zero-drift forwarding WorkerEntrypoint proxies exported by `chiridion-dispatcher`
 * for hosted Dynamic Workers.
 *
 * Each proxy carries tenant-isolated `props` (`orgId`, `workspaceId`, `userId`)
 * attached by the dispatcher when constructing the Dynamic Worker's `env`, and
 * delegates RPC calls straight to `chiridion-app`'s `DynamicServiceBroker` via
 * the `MAIN_APP_BROKER` service binding.
 */

import { WorkerEntrypoint } from 'cloudflare:workers';
import { mintDoRpcCapabilityIfConfigured, type DoRpcCapabilityEnv } from '../../../../src/lib/do-rpc-capability';
import { camelRunUnavailableResponse, matchCamelRunAppRoute } from '../../../main/src/camelrun-app-routes';
import { recordObservabilityEvent, type ObservabilityEnv } from '../../../main/src/observability';
import type {
  BrokeredVirtualServiceName,
  DynamicServiceBroker,
} from '../../../main/src/dynamic-service-broker';
import {
  brokeredFailureToError,
  disposeRpcResource,
  forwardRpcStream,
  isBrokeredFailure,
  materializeRpcResult,
} from '../../../main/src/rpc-result';

export interface ServiceProxyEnv extends ObservabilityEnv, DoRpcCapabilityEnv {
  MAIN_APP_BROKER?: Service<DynamicServiceBroker>;
}

export interface TenantServiceProps {
  orgId: string;
  workspaceId: string;
  userId?: string;
  appId?: string;
  allowedR2Buckets?: readonly string[];
}

async function callDynamicBroker(
  env: ServiceProxyEnv,
  ctx: ExecutionContext<TenantServiceProps>,
  serviceName: BrokeredVirtualServiceName,
  method: string,
  ...args: unknown[]
): Promise<unknown> {
  if (!env.MAIN_APP_BROKER) {
    throw new Error(
      `MAIN_APP_BROKER service binding is not configured on chiridion-dispatcher (required for ${serviceName})`,
    );
  }
  const props = {
    orgId: ctx.props.orgId,
    workspaceId: ctx.props.workspaceId,
    ...(ctx.props.userId ? { userId: ctx.props.userId } : {}),
    ...(typeof ctx.props.appId === 'string' && ctx.props.appId
      ? { appId: ctx.props.appId }
      : {}),
    ...(Array.isArray(ctx.props.allowedR2Buckets)
      ? { allowedR2Buckets: ctx.props.allowedR2Buckets }
      : {}),
  };
  const call = env.MAIN_APP_BROKER.invoke(serviceName, props, method, args, {
    errorsAsValues: true,
    capability: await mintDoRpcCapabilityIfConfigured(env, 'DynamicServiceBroker.invoke'),
  });
  let releaseCall = true;
  try {
    const raw: unknown = await call;
    if (serviceName === 'CamelRunAppService' && raw instanceof Response) {
      if (!raw.body) return new Response(null, raw);
      const body = forwardRpcStream(ctx, raw.body, () => disposeRpcResource(call));
      releaseCall = false;
      return new Response(body, raw);
    }
    if (raw instanceof ReadableStream) {
      // MAIN_APP_BROKER returns this stream over RPC. Forwarding it over RPC
      // again leaves this invocation with no tracked work, so keep a local
      // pump running for as long as it flows, then release the call pipeline
      // once the pump finishes.
      releaseCall = false;
      return forwardRpcStream(ctx, raw, () => disposeRpcResource(call));
    }
    const result = materializeRpcResult(raw);
    // The broker hands failures back as values (a rejected invoke leaves its
    // invocation reported as hung); surface them as a local throw.
    if (isBrokeredFailure(result)) throw brokeredFailureToError(result);
    // A non-cloneable result owns live capabilities (e.g. Response or nested
    // stream). Keep the call pipeline alive until the caller finishes with it.
    if (
      result === raw &&
      raw !== null &&
      (typeof raw === 'object' || typeof raw === 'function') &&
      (typeof (raw as Partial<Disposable>)[Symbol.dispose] === 'function' ||
        raw instanceof Request ||
        raw instanceof Response ||
        raw instanceof WritableStream)
    ) {
      releaseCall = false;
    }
    return result;
  } finally {
    // This call owns a pipeline separately from MAIN_APP_BROKER. Leaving a
    // settled DTO, brokered failure, or rejected pipeline open pins
    // DynamicServiceBroker.jsrpc in the callee.
    if (releaseCall) disposeRpcResource(call);
  }
}

export class DynamicAIVirtualBinding extends WorkerEntrypoint<ServiceProxyEnv, TenantServiceProps> {
  run(model: string, input: unknown, options?: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'AIVirtualBinding', 'run', model, input, options);
  }
}

export class DynamicCamelRunService extends WorkerEntrypoint<ServiceProxyEnv, TenantServiceProps> {
  async fetch(request: Request): Promise<Response> {
    if (!this.env.MAIN_APP_BROKER) {
      const { orgId, workspaceId } = this.ctx.props;
      const route = matchCamelRunAppRoute(request.method, new URL(request.url).pathname);
      recordObservabilityEvent(this.env, { event: 'app_agent_proxy', component: 'app_agents',
        operation: route?.operation ?? 'blocked_route', status: 'refused', orgId, workspaceId, statusCode: 501, durationMs: 0 });
      return camelRunUnavailableResponse();
    }
    const response = await callDynamicBroker(this.env, this.ctx, 'CamelRunAppService', 'fetch', request);
    if (!(response instanceof Response)) throw new Error('Invalid CAMELRUN broker response');
    return response;
  }
}

export class DynamicCamelAiService extends WorkerEntrypoint<ServiceProxyEnv, TenantServiceProps> {
  generateImage(input: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'CamelAiService', 'generateImage', input);
  }

  transcribeAudio(input: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'CamelAiService', 'transcribeAudio', input);
  }
}

export class DynamicConnectionsService extends WorkerEntrypoint<ServiceProxyEnv, TenantServiceProps> {
  list(): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', 'list');
  }

  get(connection: string): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', 'get', connection);
  }

  tools(connection: string): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', 'tools', connection);
  }

  methods(): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', 'methods');
  }

  find(query: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', 'find', query);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- WorkerEntrypoint reserves optional `test(controller)` in @cloudflare/workers-types
  test(query: any): Promise<any> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', 'test', query);
  }

  verify(query: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', 'verify', query);
  }

  invoke(request: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', 'invoke', request);
  }

  __invoke(request: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'ConnectionsService', '__invoke', request);
  }
}

export class DynamicDataProxyService extends WorkerEntrypoint<ServiceProxyEnv, TenantServiceProps> {
  mssqlQuery(request: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'DataProxyService', 'mssqlQuery', request);
  }

  postgresQuery(request: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'DataProxyService', 'postgresQuery', request);
  }

  mysqlQuery(request: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'DataProxyService', 'mysqlQuery', request);
  }
}

export class DynamicAnalysisAppService extends WorkerEntrypoint<ServiceProxyEnv, TenantServiceProps> {
  runCode(request: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'AnalysisAppService', 'runCode', request);
  }

  listConnections(): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'AnalysisAppService', 'listConnections');
  }
}

export class DynamicWarehouseService extends WorkerEntrypoint<ServiceProxyEnv, TenantServiceProps> {
  runCode(request: unknown): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'WarehouseService', 'runCode', request);
  }

  listConnections(): Promise<unknown> {
    return callDynamicBroker(this.env, this.ctx, 'WarehouseService', 'listConnections');
  }
}
