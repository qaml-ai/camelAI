import type {
  DurableObjectState as WorkersDurableObjectState,
  WorkerStub as WorkersWorkerStub,
} from '@cloudflare/workers-types/index';

declare global {
  // Dynamic Worker resource limits are supported by the deployed runtime but
  // absent from the older generated declarations above.
  // https://developers.cloudflare.com/dynamic-workers/usage/limits/
  interface WorkerLoaderWorkerCode {
    limits?: { cpuMs?: number; subRequests?: number };
  }

  // The root project still uses the older Wrangler-generated runtime declarations.
  interface DurableObjectState<Props = unknown> {
    facets: WorkersDurableObjectState<Props>['facets'];
  }

  interface WorkerStub {
    getDurableObjectClass: WorkersWorkerStub['getDurableObjectClass'];
  }

  // lib.dom supplies the global CacheStorage in this mixed browser/Workers project.
  interface CacheStorage {
    readonly default: Cache;
  }
}
