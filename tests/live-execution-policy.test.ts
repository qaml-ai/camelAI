import { describe, expect, it } from 'vitest';
import { assertLiveCliPolicy, assertLiveExecutionPolicy } from '../workers/dispatcher/src/dynamic/live-execution-policy';

describe('live migration execution policy', () => {
  const app = 'po-ack-validator--gmie6a';
  it('requires the exact opt-in even for a read-only plan', () => {
    for (const selection of [undefined, '', 'accounts-by-state--gmie6a']) {
      expect(() => assertLiveCliPolicy({ env: 'prod', app, dryRun: true }, selection)).toThrow('COMPLETE_ENTERPRISE_SCRIPT');
    }
    expect(() => assertLiveCliPolicy({ env: 'prod', app, dryRun: true }, app)).not.toThrow();
  });
  it('refuses production copy, fence, switch and abort before network or journal writes', () => {
    expect(() => assertLiveCliPolicy({ env: 'prod', app, dryRun: false }, app)).toThrow('LIVE_PRODUCTION_BLOCKED');
  });
  it('also refuses production server calls with a correct script opt-in', () => {
    for (const namespace of [undefined, '', 'chiridion-platform', 'unknown']) {
      expect(() => assertLiveExecutionPolicy({ namespace, script: app, allowedScript: app })).toThrow('LIVE_PRODUCTION_BLOCKED');
    }
  });
  it('allows only the selected staging or eval app', () => {
    expect(() => assertLiveExecutionPolicy({ namespace: 'chiridion-platform-staging', script: app, allowedScript: app })).not.toThrow();
    expect(() => assertLiveExecutionPolicy({ namespace: 'chiridion-platform-evals', script: app, allowedScript: 'other--test' })).toThrow('LIVE_SCRIPT_NOT_ENABLED');
  });
});
