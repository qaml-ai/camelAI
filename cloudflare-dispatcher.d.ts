import type {
  DurableObjectState as WorkersDurableObjectState,
  WorkerStub as WorkersWorkerStub,
} from '@cloudflare/workers-types/index';

declare global {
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
