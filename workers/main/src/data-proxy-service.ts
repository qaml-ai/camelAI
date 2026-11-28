import { WorkerEntrypoint } from 'cloudflare:workers';
import type { VirtualServiceScope } from './virtual-service-scope.js';
import {
  mysqlQuery as dataProxyMysqlQuery,
  mssqlQuery as dataProxyMssqlQuery,
  postgresQuery as dataProxyPostgresQuery,
  type DataProxyEnv,
  type MysqlQueryRequest,
  type MysqlQueryResponse,
  type MssqlQueryRequest,
  type MssqlQueryResponse,
  type PostgresQueryRequest,
  type PostgresQueryResponse,
} from './data-proxy.js';

export interface DataProxyServiceProps {
  orgId: string;
  workspaceId: string;
}

export interface DataProxyServiceError {
  message: string;
  status?: number;
  code?: string;
  number?: number;
}

export type DataProxyServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: DataProxyServiceError };

function toServiceError(error: unknown, fallbackMessage: string): DataProxyServiceError {
  return {
    message: error instanceof Error ? error.message : fallbackMessage,
    status: typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : undefined,
    code: typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code
      : undefined,
    number: typeof (error as { number?: unknown })?.number === 'number'
      ? (error as { number: number }).number
      : undefined,
  };
}

/** The same implementation serves the broker and legacy service bindings. */
export function createDataProxyService(
  scope: VirtualServiceScope<DataProxyEnv, DataProxyServiceProps>,
) {
  async function query<T>(execute: () => Promise<T>): Promise<DataProxyServiceResult<T>> {
    try {
      return { ok: true, data: await execute() };
    } catch (error) {
      return { ok: false, error: toServiceError(error, 'Data proxy query failed') };
    }
  }

  return {
    async mssqlQuery(request: MssqlQueryRequest): Promise<DataProxyServiceResult<MssqlQueryResponse>> {
      return query(() => dataProxyMssqlQuery(scope.env, scope.props, request));
    },

    async postgresQuery(request: PostgresQueryRequest): Promise<DataProxyServiceResult<PostgresQueryResponse>> {
      return query(() => dataProxyPostgresQuery(scope.env, scope.props, request));
    },

    async mysqlQuery(request: MysqlQueryRequest): Promise<DataProxyServiceResult<MysqlQueryResponse>> {
      return query(() => dataProxyMysqlQuery(scope.env, scope.props, request));
    },
  };
}

/**
 * Virtual service binding entrypoint for user uploaded workers.
 *
 * User workers bind `DATA_PROXY` as a service binding; cf-api-proxy rewrites that
 * binding to this entrypoint with workspace/org props for tenant isolation.
 */
export class DataProxyService extends WorkerEntrypoint<DataProxyEnv, DataProxyServiceProps> {
  get #service() {
    return createDataProxyService({
      env: this.env,
      props: this.ctx.props,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    });
  }

  async mssqlQuery(request: MssqlQueryRequest): Promise<DataProxyServiceResult<MssqlQueryResponse>> {
    return this.#service.mssqlQuery(request);
  }

  async postgresQuery(request: PostgresQueryRequest): Promise<DataProxyServiceResult<PostgresQueryResponse>> {
    return this.#service.postgresQuery(request);
  }

  async mysqlQuery(request: MysqlQueryRequest): Promise<DataProxyServiceResult<MysqlQueryResponse>> {
    return this.#service.mysqlQuery(request);
  }
}
