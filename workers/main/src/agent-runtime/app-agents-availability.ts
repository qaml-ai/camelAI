import { v2RuntimeConfigured } from "../../../../src/lib/agent-runtime-shared";

type AppAgentsEnv = Parameters<typeof v2RuntimeConfigured>[0] & {
  /**
   * "1" where deployed apps reach a main worker other than this one through
   * the dispatcher's broker, so this worker's own camelRun config says nothing
   * about them: the eval stack runs threads on a local runtime but deploys to
   * testing grounds, whose broker is the staging worker.
   */
  APP_AGENTS_AVAILABLE?: string;
};

/**
 * Whether deployed apps can run agents on camelRun through the `CAMELRUN`
 * binding: where chiridion has a hosted camelRun v2 tenant, the same check the
 * app proxy (`camelrun-app-service.ts`) refuses on. Self-host runs the v1
 * runtime container, which apps cannot reach.
 */
export function appAgentsAvailable(env: AppAgentsEnv): boolean {
  return env.APP_AGENTS_AVAILABLE?.trim() === "1" || v2RuntimeConfigured(env);
}
