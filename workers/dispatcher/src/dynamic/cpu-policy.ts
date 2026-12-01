import {
  parseUserAppCpuMsOverrides,
  type UserAppCostControlsEnv,
} from '../../../main/src/user-app-cost-controls-policy';

// Paid Workers / Durable Objects support at most five minutes of active CPU.
// https://developers.cloudflare.com/durable-objects/platform/limits/
export const MAX_DYNAMIC_WORKER_CPU_MS = 300_000;

/** Preserve inherited limits unless this app has an explicit CPU override. */
export function dynamicWorkerCpuMs(env: UserAppCostControlsEnv, dispatchScriptName: string): number | undefined {
  const cpuMs = parseUserAppCpuMsOverrides(env.USER_APP_CPU_MS_OVERRIDES).get(dispatchScriptName);
  if (cpuMs === undefined) return undefined;
  return cpuMs === 0 ? MAX_DYNAMIC_WORKER_CPU_MS : Math.min(cpuMs, MAX_DYNAMIC_WORKER_CPU_MS);
}
