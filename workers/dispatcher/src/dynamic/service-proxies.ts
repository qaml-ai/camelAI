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

export interface ServiceProxyEnv {
  MAIN_APP_BROKER?: Service<DynamicServiceBroker>;
}

export interface TenantServiceProps {
  orgId: string;
  workspaceId: string;
  userId?: string;
  appId?: string;
  allowedR2Buckets?: readonly string[];
}

abstract class BrokeredServiceProxy extends WorkerEntrypoint<
  ServiceProxyEnv,
  TenantServiceProps
> {
  protected abstract readonly serviceName: BrokeredVirtualServiceName;

  protected async callBroker(method: string, ...args: unknown[]): Promise<unknown> {
    if (!this.env.MAIN_APP_BROKER) {
      throw new Error(
        `MAIN_APP_BROKER service binding is not configured on chiridion-dispatcher (required for ${this.serviceName})`,
      );
    }
    const props: Record<string, unknown> = {
      orgId: this.ctx.props.orgId,
      workspaceId: this.ctx.props.workspaceId,
      ...(this.ctx.props.userId ? { userId: this.ctx.props.userId } : {}),
      ...(typeof this.ctx.props.appId === 'string' && this.ctx.props.appId
        ? { appId: this.ctx.props.appId }
        : {}),
      ...(Array.isArray(this.ctx.props.allowedR2Buckets)
        ? { allowedR2Buckets: this.ctx.props.allowedR2Buckets }
        : {}),
    };
    const call = this.env.MAIN_APP_BROKER.invoke(this.serviceName, props, method, args, {
      errorsAsValues: true,
    });
    let releaseCall = true;
    try {
      const raw = await call;
      if (raw instanceof ReadableStream) {
        // MAIN_APP_BROKER returns this stream over RPC. Forwarding it over RPC
        // again leaves this invocation with no tracked work, so keep a local
        // pump running for as long as it flows, then release the call pipeline
        // once the pump finishes.
        releaseCall = false;
        return forwardRpcStream(this.ctx, raw, () => disposeRpcResource(call));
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
}

export class DynamicAIVirtualBinding extends BrokeredServiceProxy {
  protected readonly serviceName = 'AIVirtualBinding';

  run(model: string, input: unknown, options?: unknown): Promise<unknown> {
    return this.callBroker('run', model, input, options);
  }
}

export class DynamicCamelAiService extends BrokeredServiceProxy {
  protected readonly serviceName = 'CamelAiService';

  generateImage(input: unknown): Promise<unknown> {
    return this.callBroker('generateImage', input);
  }

  transcribeAudio(input: unknown): Promise<unknown> {
    return this.callBroker('transcribeAudio', input);
  }
}

export class DynamicConnectionsService extends BrokeredServiceProxy {
  protected readonly serviceName = 'ConnectionsService';

  list(): Promise<unknown> {
    return this.callBroker('list');
  }

  get(connection: string): Promise<unknown> {
    return this.callBroker('get', connection);
  }

  tools(connection: string): Promise<unknown> {
    return this.callBroker('tools', connection);
  }

  methods(): Promise<unknown> {
    return this.callBroker('methods');
  }

  find(query: unknown): Promise<unknown> {
    return this.callBroker('find', query);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- WorkerEntrypoint reserves optional `test(controller)` in @cloudflare/workers-types
  test(query: any): Promise<any> {
    return this.callBroker('test', query);
  }

  verify(query: unknown): Promise<unknown> {
    return this.callBroker('verify', query);
  }

  invoke(request: unknown): Promise<unknown> {
    return this.callBroker('invoke', request);
  }

  __invoke(request: unknown): Promise<unknown> {
    return this.callBroker('__invoke', request);
  }
}

export class DynamicDataProxyService extends BrokeredServiceProxy {
  protected readonly serviceName = 'DataProxyService';

  mssqlQuery(request: unknown): Promise<unknown> {
    return this.callBroker('mssqlQuery', request);
  }

  postgresQuery(request: unknown): Promise<unknown> {
    return this.callBroker('postgresQuery', request);
  }

  mysqlQuery(request: unknown): Promise<unknown> {
    return this.callBroker('mysqlQuery', request);
  }
}

export class DynamicAnalysisAppService extends BrokeredServiceProxy {
  protected readonly serviceName = 'AnalysisAppService';

  runCode(request: unknown): Promise<unknown> {
    return this.callBroker('runCode', request);
  }

  listConnections(): Promise<unknown> {
    return this.callBroker('listConnections');
  }
}

export class DynamicWarehouseService extends BrokeredServiceProxy {
  protected readonly serviceName = 'WarehouseService';

  runCode(request: unknown): Promise<unknown> {
    return this.callBroker('runCode', request);
  }

  listConnections(): Promise<unknown> {
    return this.callBroker('listConnections');
  }
}
