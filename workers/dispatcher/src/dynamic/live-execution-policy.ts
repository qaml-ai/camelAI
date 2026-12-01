/** The prototype cannot promise uninterrupted serving across a WfP code upload.
 * Keep production disabled even if an operator accidentally copies a rehearsal
 * command. Removing this guard requires resolving that platform boundary first. */
export function assertLiveExecutionPolicy(input: {
  namespace?: string;
  allowedScript?: string;
  script: string;
}): void {
  if (!['chiridion-platform-staging', 'chiridion-platform-evals'].includes(input.namespace ?? '')) {
    throw new Error('LIVE_PRODUCTION_BLOCKED: WfP wrapper installation can reset in-flight requests; uninterrupted production serving is not proven');
  }
  if (!input.allowedScript || input.allowedScript !== input.script) {
    throw new Error('LIVE_SCRIPT_NOT_ENABLED: LIVE_MIGRATION_SCRIPT must match the exact selected script');
  }
}

export function assertLiveCliPolicy(input: {
  env: 'staging' | 'prod';
  app: string;
  dryRun: boolean;
}, exactScript: string | undefined): void {
  if (exactScript !== input.app) {
    throw new Error('COMPLETE_ENTERPRISE_SCRIPT must match the exact --script before any I/O');
  }
  if (input.env === 'prod' && !input.dryRun) {
    throw new Error('LIVE_PRODUCTION_BLOCKED: only read-only --dry-run is permitted in production');
  }
}
