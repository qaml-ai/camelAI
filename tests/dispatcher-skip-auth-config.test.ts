import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getPlatformAppDomain } from '../workers/dispatcher/src/app-domain';

// SKIP_AUTH makes the dispatcher serve every app in its registry without
// sign-in. Every dispatcher config here binds a registry other environments
// share (the evals and local-dev ones read staging's APP_KV), so no committed
// config may set it. Local `wrangler dev` can still opt in through the
// gitignored workers/dispatcher/.dev.vars, which is never deployed.

const dispatcherDir = 'workers/dispatcher';
const LOCAL_DEV_CONFIG = 'wrangler.jsonc';

interface WranglerConfig {
  vars?: Record<string, string>;
  routes?: { pattern: string }[];
  env?: Record<string, WranglerConfig>;
}

/** Wrangler JSONC: drop comments and trailing commas outside strings (values hold `//` in URLs). */
function parseJsonc(source: string): unknown {
  const scan = (input: string, onCode: (index: number) => number | null): string => {
    let out = '';
    let inString = false;
    for (let i = 0; i < input.length; i += 1) {
      const char = input[i]!;
      if (inString) {
        out += char;
        if (char === '\\') out += input[++i] ?? '';
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      const skipTo = char === '"' ? null : onCode(i);
      if (skipTo === null) out += char;
      else i = skipTo;
    }
    return out;
  };
  const withoutComments = scan(source, (i) => {
    if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i);
      return end === -1 ? source.length : end - 1;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      return end === -1 ? source.length : end + 1;
    }
    return null;
  });
  const withoutTrailingCommas = scan(withoutComments, (i) =>
    withoutComments[i] === ',' && /^\s*[\]}]/.test(withoutComments.slice(i + 1)) ? i : null,
  );
  return JSON.parse(withoutTrailingCommas);
}

function readConfig(name: string): WranglerConfig {
  return parseJsonc(readFileSync(join(dispatcherDir, name), 'utf8')) as WranglerConfig;
}

const configs = readdirSync(dispatcherDir).filter(name => /^wrangler.*\.jsonc$/.test(name));

describe('dispatcher app domain configuration', () => {
  it.each(configs)('%s routes apps under its platform app domain', name => {
    const { vars, routes } = readConfig(name);
    const domain = getPlatformAppDomain(vars ?? {});
    expect(routes?.map(route => route.pattern)).toContain(`*.${domain}/*`);
  });
});

describe('dispatcher SKIP_AUTH configuration', () => {
  it('parses wrangler JSONC with comments, URLs and trailing commas', () => {
    expect(parseJsonc('{\n  // note\n  "a": "https://x.test/*", /* b */ "c": ["d",],\n}')).toEqual({
      a: 'https://x.test/*', c: ['d'],
    });
  });

  it('covers the local-dev, staging, production and evals dispatchers', () => {
    expect(configs).toEqual(expect.arrayContaining([
      LOCAL_DEV_CONFIG, 'wrangler.prod.jsonc', 'wrangler.staging.jsonc', 'wrangler.evals.jsonc',
    ]));
  });

  it.each(configs)('%s never skips sign-in', name => {
    const config = readConfig(name);
    expect(config.vars, 'top-level vars').toBeDefined();
    for (const { vars } of [config, ...Object.values(config.env ?? {})]) {
      expect(vars ?? {}).not.toHaveProperty('SKIP_AUTH');
    }
  });

  it('no script deploys the local-dev dispatcher config', () => {
    const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
    for (const [name, command] of Object.entries(scripts)) {
      if (/\bwrangler\s+deploy\b/.test(command)) {
        expect(command, name).not.toContain(`${dispatcherDir}/${LOCAL_DEV_CONFIG}`);
      }
    }
  });
});
