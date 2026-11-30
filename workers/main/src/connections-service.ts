import { WorkerEntrypoint } from 'cloudflare:workers';
import type { VirtualServiceScope } from './virtual-service-scope.js';
import { assertConnectionsBindingEnabled } from '../../../src/lib/connections-binding';
import {
  getConnection,
  findConnectionMethodEntry,
  invokeConnectionMethod,
  listConnectionMethods,
  listConnections,
  listConnectionTools,
  testConnectionMethodEntry,
  verifyConnection,
  type ConnectionFindQuery,
  type ConnectionInvokeRequest,
  type ConnectionMethodCatalogEntry,
  type ConnectionSmokeTestResult,
  type ConnectionSummary,
  type ConnectionVerificationResult,
  type ConnectionsRuntimeEnv,
} from './connections-runtime.js';

export interface ConnectionsServiceProps {
  orgId: string;
  workspaceId: string;
  userId?: string;
}

const LEGACY_CONNECTION_INVOKE_METHOD = ["_", "_", "invoke"].join("") as "__invoke";

// This named RPC entrypoint exposes the legacy CONNECTIONS.test method. The
// workerd test-runner hook of the same name is outside its RPC contract.
const ConnectionsEntrypoint: abstract new (
  ctx: ExecutionContext,
  env: ConnectionsRuntimeEnv,
) => Omit<WorkerEntrypoint<ConnectionsRuntimeEnv, ConnectionsServiceProps>, 'test'> = WorkerEntrypoint;

/** The same implementation serves the broker and legacy service bindings. */
export function createConnectionsService(
  scope: VirtualServiceScope<ConnectionsRuntimeEnv, ConnectionsServiceProps>,
) {
  const { env, props } = scope;
  return {
    async list(): Promise<ConnectionSummary[]> {
      assertConnectionsBindingEnabled(env);
      return listConnections(env, props);
    },

    async get(connection: string): Promise<ConnectionSummary> {
      assertConnectionsBindingEnabled(env);
      return getConnection(env, props, connection);
    },

    async tools(connection: string): Promise<unknown[]> {
      assertConnectionsBindingEnabled(env);
      return listConnectionTools(env, props, connection);
    },

    async methods(): Promise<ConnectionMethodCatalogEntry[]> {
      assertConnectionsBindingEnabled(env);
      return listConnectionMethods(env, props);
    },

    async find(query: ConnectionFindQuery): Promise<ConnectionMethodCatalogEntry> {
      assertConnectionsBindingEnabled(env);
      return findConnectionMethodEntry(env, props, query);
    },

    async test(query: ConnectionFindQuery): Promise<ConnectionSmokeTestResult> {
      assertConnectionsBindingEnabled(env);
      return testConnectionMethodEntry(env, props, query);
    },

    async verify(query: ConnectionFindQuery): Promise<ConnectionVerificationResult> {
      assertConnectionsBindingEnabled(env);
      return verifyConnection(env, props, query);
    },

    async invoke<T = unknown>(request: ConnectionInvokeRequest): Promise<T> {
      assertConnectionsBindingEnabled(env);
      return invokeConnectionMethod(env, props, request) as Promise<T>;
    },

    async [LEGACY_CONNECTION_INVOKE_METHOD](request: ConnectionInvokeRequest): Promise<unknown> {
      return this.invoke(request);
    },
  };
}

/**
 * Virtual service binding entrypoint for user uploaded workers.
 *
 * User workers bind `CONNECTIONS` as a service binding; cf-api-proxy rewrites
 * that binding to this entrypoint with workspace/org props for tenant isolation.
 *
 * When CONNECTIONS_BINDING_ENABLED is false, every method fails closed so
 * already-deployed apps cannot pull connection-backed data.
 */
export class ConnectionsService extends ConnectionsEntrypoint {
  declare protected ctx: ExecutionContext<ConnectionsServiceProps>;
  declare protected env: ConnectionsRuntimeEnv;

  get #service() {
    return createConnectionsService({
      env: this.env,
      props: this.ctx.props,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
  }

  async list(): Promise<ConnectionSummary[]> {
    return this.#service.list();
  }

  async get(connection: string): Promise<ConnectionSummary> {
    return this.#service.get(connection);
  }

  async tools(connection: string): Promise<unknown[]> {
    return this.#service.tools(connection);
  }

  /** Lists connection method names and JSON schemas for the method facade. */
  async methods(): Promise<ConnectionMethodCatalogEntry[]> {
    return this.#service.methods();
  }

  /** Finds a method by alias, id, type, or name, rejecting missing/ambiguous matches. */
  async find(query: ConnectionFindQuery): Promise<ConnectionMethodCatalogEntry> {
    return this.#service.find(query);
  }

  /** Runs a safe database query or validates the provider's method catalog. */
  async test(query: ConnectionFindQuery): Promise<ConnectionSmokeTestResult> {
    return this.#service.test(query);
  }

  /** Performs the adapter's normalized live or configuration verification. */
  async verify(query: ConnectionFindQuery): Promise<ConnectionVerificationResult> {
    return this.#service.verify(query);
  }

  async invoke<T = unknown>(request: ConnectionInvokeRequest): Promise<T> {
    return this.#service.invoke<T>(request);
  }

  async [LEGACY_CONNECTION_INVOKE_METHOD](request: ConnectionInvokeRequest): Promise<unknown> {
    return this.invoke(request);
  }
}
