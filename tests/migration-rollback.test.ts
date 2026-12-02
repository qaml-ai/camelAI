import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { main } from '../scripts/migrate-dynamic-workers';
import { assertRollbackSelection } from '../scripts/lib/migration-rollback';

vi.mock('esbuild', () => ({ transform: vi.fn() }));

const app = 'stateless--ordinary';

describe('lossless legacy rollback boundary', () => {
  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-only');
    vi.stubEnv('MIGRATION_HMAC_SECRET', 'synthetic-only');
    vi.stubEnv('COMPLETE_ENTERPRISE_SCRIPT', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  async function run(script = app, extra: string[] = []) {
    const old = process.argv;
    process.argv = ['bun', 'scripts/migrate-dynamic-workers.ts', '--env', 'prod', '--rollback', script, ...extra];
    try { await main(); } finally { process.argv = old; }
  }

  it.each([
    ['apparently stateless', { runtime_mode: 'dynamic', do_classes: [] }],
    ['DO with writes after cutover', { runtime_mode: 'dynamic', do_classes: ['Store'], writesAfterCutover: 7 }],
    ['incomplete migration', { runtime_mode: 'dynamic_migrating', do_classes: ['Store'] }],
    ['stale stateless metadata', { runtime_mode: 'wfp', do_classes: [], stale: true }],
    ['missing metadata', {}],
  ])('refuses %s rollback before any metadata read or mutation', async (_label, registry) => {
    // Even plausible metadata cannot prove there is no newer unpublished or
    // eventually consistent revision. No endpoint may be consulted or changed.
    const fetcher = vi.fn(async () => Response.json(registry));
    vi.stubGlobal('fetch', fetcher);
    await expect(run()).rejects.toThrow('ROLLBACK_DISABLED');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('refuses before credentials are required', async () => {
    vi.stubEnv('CLOUDFLARE_API_TOKEN', undefined);
    vi.stubEnv('CF_API_TOKEN', undefined);
    vi.stubEnv('MIGRATION_HMAC_SECRET', undefined);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(run()).rejects.toThrow('no reads or changes made');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps an explicitly disabled offline plan without network access', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await run(app, ['--dry-run']);
    const receipt = JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string);
    expect(receipt).toMatchObject({ status: 'offline_plan', action: 'rollback', writes: false, disabled: true, eligible: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('requires an exact enterprise opt-in before network access', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(run('accounts-by-state--gmie6a')).rejects.toThrow('COMPLETE_ENTERPRISE_SCRIPT');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('an enterprise opt-in cannot enable rollback', async () => {
    vi.stubEnv('COMPLETE_ENTERPRISE_SCRIPT', 'accounts-by-state--gmie6a');
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(run('accounts-by-state--gmie6a', ['--script', 'accounts-by-state--gmie6a']))
      .rejects.toThrow('ROLLBACK_DISABLED');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects broad or mismatched selection even for an offline plan', async () => {
    expect(() => assertRollbackSelection(app, 'different--ordinary', false)).toThrow('same exact app');
    expect(() => assertRollbackSelection(app, app, false, 'different--ordinary')).toThrow('COMPLETE_ENTERPRISE_SCRIPT');
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(run(app, ['--dry-run', '--cohort', 'a'])).rejects.toThrow('cannot be combined');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
