import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('production limit configuration', () => {
  const root = process.cwd();
  const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
  const value = (source: string, key: string) => new RegExp(`"${key}":\\s*"([^"]*)"`).exec(source)?.[1];

  it('enforces nothing new in production: only the pre-existing daily row limits block', () => {
    const dispatcher = read('workers/dispatcher/wrangler.prod.jsonc');
    expect(value(dispatcher, 'APP_TIER_QUOTA_MODE')).toBe('enforce');
    expect(value(dispatcher, 'APP_TIER_QUOTA_ENFORCE_LIMITS')!.split(',').sort()).toEqual(['daily_rows_read', 'daily_rows_written']);
    expect(value(dispatcher, 'APP_PROTECTED_CEILING_MODE')).toBe('observe');
    expect(value(dispatcher, 'APP_QUOTA_ORG_OVERRIDES')).toBe('');
    const guard = read('workers/app-usage-guard/wrangler.jsonc');
    const guardProd = guard.slice(guard.indexOf('"prod"'), guard.indexOf('"staging"'));
    expect(value(guardProd, 'USAGE_GUARD_MODE')).toBe('observe');
  });

  it('keeps the guard and dispatcher protected and override lists identical', () => {
    const dispatcher = read('workers/dispatcher/wrangler.prod.jsonc');
    const guard = read('workers/app-usage-guard/wrangler.jsonc');
    const guardProd = guard.slice(guard.indexOf('"prod"'), guard.indexOf('"staging"'));
    for (const key of ['APP_QUOTA_PROTECTED_ORG_SLUGS', 'APP_QUOTA_ORG_OVERRIDES']) {
      expect(value(guardProd, key)).toBeDefined();
      expect(value(guardProd, key)).toBe(value(dispatcher, key));
    }
  });
});
