/**
 * Whether deployed apps can run agents on camelRun through the `CAMELRUN`
 * binding: only where chiridion has a hosted camelRun v2 tenant (self-host
 * runs the v1 runtime container, which apps cannot reach).
 */
export function appAgentsAvailable(env: { AGENT_RUNTIME_V2_API_TOKEN?: string; AGENT_RUNTIME_V2_TENANT?: string }): boolean {
  return Boolean(env.AGENT_RUNTIME_V2_API_TOKEN?.trim() && env.AGENT_RUNTIME_V2_TENANT?.trim());
}
