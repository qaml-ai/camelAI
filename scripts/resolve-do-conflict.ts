#!/usr/bin/env bun
/**
 * Inspect legacy DO conflict metadata. Read-only unless --apply is explicit.
 * Requires MIGRATION_HMAC_SECRET in the operator's environment; never loads secret files.
 *
 * bun scripts/resolve-do-conflict.ts --env prod --app APP --class CLASS --name NAME [--hex HEX]
 * bun scripts/resolve-do-conflict.ts --env prod --app APP --class CLASS --name NAME --apply --expected-revision REV [--winner IDENTITY] [--hex HEX]
 * The dispatcher resolves name -> WfP hex when --hex is omitted.
 *
 * Keep both physical facets. This changes only the coordinator's routing decision.
 */
import {
  LEGACY_CONFLICT_PATH, legacyConflictSigningScope, parseLegacyConflictRequest,
  type LegacyConflictRequest,
} from '../workers/dispatcher/src/dynamic/legacy-conflict-protocol';
import {
  MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, signMigrationRequest,
} from '../workers/dispatcher/src/dynamic/migration-protocol';

const ORIGINS = {
  prod: 'https://custom-domains.camelai.app',
  staging: 'https://chiridion-dispatcher-staging.miguel-85b.workers.dev',
};

export interface ConflictOptions {
  env: keyof typeof ORIGINS;
  request: LegacyConflictRequest;
}

export function parseArgs(args: string[]): ConflictOptions {
  let env: keyof typeof ORIGINS = 'staging';
  const body: Record<string, unknown> = { apply: false };
  const keys: Record<string, string> = {
    '--app': 'dispatchScriptName', '--class': 'className', '--hex': 'hexId',
    '--name': 'name', '--expected-revision': 'expectedRevision', '--winner': 'winner',
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') { body.apply = true; continue; }
    if (arg === '--dry-run') { body.apply = false; continue; }
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--env') {
      if (value !== 'prod' && value !== 'staging') throw new Error('--env must be prod or staging');
      env = value;
    } else if (keys[arg]) body[keys[arg]!] = value;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { env, request: parseLegacyConflictRequest(body) };
}

export async function resolveConflict(
  options: ConflictOptions,
  secret: string,
  fetcher: typeof fetch = fetch,
): Promise<unknown> {
  if (!secret.trim()) throw new Error('MIGRATION_HMAC_SECRET is required for metadata inspection and resolution');
  const timestamp = Date.now();
  const signature = await signMigrationRequest(secret.trim(), legacyConflictSigningScope(options.request), timestamp);
  const response = await fetcher(ORIGINS[options.env] + LEGACY_CONFLICT_PATH, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/json',
      [MIGRATION_TS_HEADER]: String(timestamp),
      [MIGRATION_SIG_HEADER]: signature,
    },
    body: JSON.stringify(options.request),
  });
  const result = await response.json() as { ok?: boolean; error?: string; result?: unknown };
  if (!response.ok || result.ok !== true) {
    throw new Error(`Conflict ${options.request.apply ? 'resolution' : 'inspection'} HTTP ${response.status}: ${result.error ?? 'request failed'}`);
  }
  return result.result;
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(args);
  const result = await resolveConflict(options, process.env.MIGRATION_HMAC_SECRET ?? '');
  console.log(JSON.stringify({ mode: options.request.apply ? 'apply' : 'dry-run', result }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Conflict command failed');
    process.exitCode = 1;
  });
}
