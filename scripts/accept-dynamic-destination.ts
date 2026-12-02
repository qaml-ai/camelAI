#!/usr/bin/env bun
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  DYNAMIC_DO_ALIAS_PREFIX, dynamicCutoverPointerKey, dynamicDoAliasKey, dynamicDoHexRoutingKey,
} from '../workers/main/src/dynamic-worker-registry';
import { legacyBareCandidate } from '../workers/dispatcher/src/dynamic/hex-routing';
import { compareReadOnlySqlSnapshots } from '../workers/dispatcher/src/dynamic/read-only-snapshot';
import type { TenantObjectSupervisorDO } from '../workers/dispatcher/src/dynamic/supervisor-do';
import {
  flipToDynamic, isExcludedApp, kvGetText, listDoNamespaces, listKvKeys, listObjects, readR2Object, readShard, type Ctx,
} from './complete-lazy-migrations';
import { validatedSnapshot, validateVerificationSelection, type VerificationManifest } from './verify-dynamic-migration';

const RECEIPT_MAX_AGE_HOURS = 6;
const RECEIPT_MAX_AGE_MS = RECEIPT_MAX_AGE_HOURS * 60 * 60_000;
const HEX_ID = /^[0-9a-f]{64}$/;
type Selection = Pick<VerificationManifest, 'env' | 'script'>;
type Instance = VerificationManifest['instances'][number];
type PhysicalStatus = ReturnType<TenantObjectSupervisorDO['getAcceptDestinationStatus']> & { supervisorKey: string };

interface Options extends Selection {
  receiptPath: string;
  execute: boolean;
  hmacSecretFile?: string;
}

export function parseAcceptDestinationArgs(argv: string[], optIn = process.env.COMPLETE_ENTERPRISE_SCRIPT): Options {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (flags.has(arg) || values.has(arg)) throw new Error(`Duplicate option ${arg}`);
    if (['--accept-destination', '--execute', '--dry-run'].includes(arg)) {
      flags.add(arg);
    } else if (['--env', '--script', '--receipt', '--hmac-secret-file'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      values.set(arg, value);
    } else {
      throw new Error(`Unknown option ${arg}`);
    }
  }
  const env = values.get('--env');
  const script = values.get('--script');
  const receiptPath = values.get('--receipt');
  if (env !== 'staging' && env !== 'prod') throw new Error('Use --env staging or --env prod');
  if (!script || script !== optIn) throw new Error('Exact COMPLETE_ENTERPRISE_SCRIPT and --script required');
  if (!receiptPath || !flags.has('--accept-destination')) throw new Error('--accept-destination and --receipt required');
  if (flags.has('--dry-run') && flags.has('--execute')) throw new Error('--dry-run and --execute are mutually exclusive');
  return { env, script, receiptPath, execute: flags.has('--execute'), hmacSecretFile: values.get('--hmac-secret-file') };
}

function assertFresh(observedAt: string, now: number): void {
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed) || new Date(observed).toISOString() !== observedAt ||
      observed > now || now - observed > RECEIPT_MAX_AGE_MS) {
    throw new Error(`Receipt observation must be within the last ${RECEIPT_MAX_AGE_HOURS} hours`);
  }
}

export function validateDestinationReceipt(value: unknown, selected: Selection, now = Date.now()) {
  const receipt = value as VerificationManifest & {
    observedAt: string; sourceReadOnly: boolean; snapshotReadOnly: boolean; destinationStartup: string;
    cutoverAuthorized: boolean; sqlMatches: boolean;
  };
  validateVerificationSelection(selected.script, selected.script, receipt);
  if (receipt.env !== selected.env || receipt.sourceReadOnly !== true || receipt.snapshotReadOnly !== true ||
      receipt.destinationStartup !== 'normal-request-path' || receipt.cutoverAuthorized !== false) {
    throw new Error('Receipt does not describe an exact-environment read-only verification');
  }
  assertFresh(receipt.observedAt, now);

  const destinations = new Set<string>();
  const instances = receipt.instances.map((item) => {
    const entry = item as Instance & { status: string; sourceStable: boolean; source: unknown; destination: unknown };
    const label = `${entry.className}:${entry.objectId}`;
    if (destinations.has(label) || (entry.objectId !== entry.sourceHexId && !entry.objectId.startsWith('name:'))) {
      throw new Error(`Receipt has an invalid or duplicate destination ${label}`);
    }
    destinations.add(label);
    if (entry.sourceStable !== true || (entry.status !== 'mismatch' && entry.status !== 'sql_match')) {
      throw new Error(`Receipt has no successful observation of ${label}`);
    }
    const source = validatedSnapshot(entry.source);
    const destination = validatedSnapshot(entry.destination);
    const schemas = new Map(source.tables.map((table) => [table.name, table.schemaSha256]));
    if (schemas.size !== destination.tables.length || destination.tables.some((table) => schemas.get(table.name) !== table.schemaSha256)) {
      throw new Error(`Receipt schema mismatch for ${label}`);
    }
    if (!destination.tables.some((table) => table.name !== 'sqlite_sequence' && table.rowCount > 0)) {
      throw new Error(`Receipt destination is empty for ${label}`);
    }
    const { matches, tables } = compareReadOnlySqlSnapshots(source, destination);
    if ((entry.status === 'sql_match') !== matches) throw new Error(`Receipt status is inconsistent for ${label}`);
    const { className, namespaceId, sourceHexId, objectId } = entry;
    return { className, namespaceId, sourceHexId, objectId, sqlMatches: matches, tables };
  });
  if (receipt.sqlMatches !== instances.every((item) => item.sqlMatches)) throw new Error('Receipt SQL summary is inconsistent');
  return { ...selected, observedAt: receipt.observedAt, instances };
}

async function physicalStatus(ctx: Ctx, script: string, className: string, objectId: string): Promise<PhysicalStatus> {
  const status = await readShard<PhysicalStatus>(ctx, { dispatchScriptName: script, className, objectId }, 'accept-destination-status');
  const label = `${className}:${objectId}`;
  if (status.acceptDestinationVersion !== 1 || status.supervisorKey !== `${script}:${label}` ||
      typeof status.tenantServed !== 'boolean' || status.state === undefined ||
      status.hexRoute === undefined || status.legacyRoute === undefined) {
    throw new Error(`Physical destination status unavailable for ${label}`);
  }
  if (status.importInProgress !== false || status.hasCheckpoint !== false || status.state?.status === 'in_progress') {
    throw new Error(`Import or checkpoint in progress for ${label}`);
  }
  if (status.conflictHold !== false || status.alarmHeld !== false) throw new Error(`Conflict or alarm hold for ${label}`);
  if (status.routeInProgress !== false) throw new Error(`Legacy routing is in progress for ${label}`);
  return status;
}

async function checkInstances(ctx: Ctx, script: string, instances: Instance[]): Promise<void> {
  const sources = new Map(instances.map((item) => [`${item.namespaceId}:${item.sourceHexId}`, item]));
  const allowedAliases = new Set<string>();
  const namespaces = (await listDoNamespaces(ctx)).get(script) ?? [];
  for (const ns of namespaces) {
    for (const { id, hasStoredData } of await listObjects(ctx, ns.id)) {
      if (!HEX_ID.test(id)) throw new Error(`Invalid source object in ${ns.class}`);
      const item = sources.get(`${ns.id}:${id}`);
      if (!item) {
        if (hasStoredData !== false) throw new Error(`Stored source omitted from receipt: ${ns.class}:${id}`);
        const empty = await physicalStatus(ctx, script, ns.class, id);
        if (empty.state !== null || empty.tenantServed || empty.legacyRoute !== null || empty.hexRoute !== null) {
          throw new Error(`Unverified legacy route or destination for ${ns.class}:${id}`);
        }
        continue;
      }
      if (ns.class !== item.className || hasStoredData !== true) throw new Error(`Receipt source identity changed for ${ns.class}:${id}`);
      sources.delete(`${ns.id}:${id}`);
      const aliasKey = dynamicDoAliasKey(script, ns.class, id);
      const alias = await kvGetText(ctx, aliasKey);
      if (alias !== (item.objectId === id ? null : item.objectId)) throw new Error(`Legacy alias does not point to receipt destination for ${ns.class}:${id}`);
      if (alias) allowedAliases.add(aliasKey);
    }
  }
  if (sources.size) throw new Error('One or more receipt sources are missing from the exact script inventory');
  const aliases = await listKvKeys(ctx, `${DYNAMIC_DO_ALIAS_PREFIX}${script}:`);
  if (aliases.some((key) => !allowedAliases.has(key))) throw new Error('Legacy alias inventory contains a route omitted from the receipt');

  for (const { className, objectId, sourceHexId } of instances) {
    const bare = legacyBareCandidate(objectId);
    const ids = new Set([sourceHexId, ...(bare ? [bare] : []), objectId]);
    const statuses = new Map<string, PhysicalStatus>();
    for (const id of ids) statuses.set(id, await physicalStatus(ctx, script, className, id));
    const hexRoute = statuses.get(sourceHexId)!.hexRoute;
    if (hexRoute !== null && (hexRoute.objectId !== objectId || hexRoute.served !== true || hexRoute.conflict?.requiresReview)) {
      throw new Error(`Pending or conflicting legacy route for ${className}:${sourceHexId}`);
    }
    for (const [id, status] of statuses) {
      if ((id !== sourceHexId && status.hexRoute !== null) ||
          (status.legacyRoute !== null && (!hexRoute || status.legacyRoute.objectId !== objectId || status.legacyRoute.hexId !== sourceHexId))) {
        throw new Error(`Pending or conflicting legacy route for ${className}:${id}`);
      }
      if (id === objectId) {
        if (!status.tenantServed || (status.state?.status !== 'migrated' && status.state?.status !== 'empty') ||
            status.state.legacyHexId !== sourceHexId) throw new Error(`Destination has not served with terminal state for ${className}:${objectId}`);
      } else if (status.state !== null || status.tenantServed) {
        throw new Error(`Competing physical destination for ${className}:${id}`);
      }
    }
  }
}

export async function acceptDynamicDestination(ctx: Ctx, script: string, value: unknown, execute: boolean) {
  if (!script || ctx.enterpriseScript !== script) throw new Error('Exact COMPLETE_ENTERPRISE_SCRIPT and --script required');
  const receipt = validateDestinationReceipt(value, { env: ctx.env, script });
  const registryKey = `script:${script}`;
  const registryRaw = await kvGetText(ctx, registryKey);
  const registry = registryRaw && JSON.parse(registryRaw);
  if (registry?.runtime_mode === 'dynamic') throw new Error('Selected app already reports dynamic in the registry');
  if (!registry || isExcludedApp(script, registry, ctx.enterpriseScript) || registry.runtime_mode !== 'dynamic_migrating') {
    throw new Error('Selected app must be eligible and dynamic_migrating');
  }
  if (typeof registry.bundle_r2_key !== 'string' || !registry.bundle_r2_key.startsWith(`dynamic-bundles/${encodeURIComponent(script)}/`) ||
      !Array.isArray(registry.do_classes) || receipt.instances.some((item) => !registry.do_classes.includes(item.className))) {
    throw new Error('Registry does not point to the verified Dynamic app and classes');
  }

  const pointerKey = dynamicCutoverPointerKey(script);
  const pointerRaw = await readR2Object(ctx, pointerKey);
  const pointer = pointerRaw === null ? null : JSON.parse(pointerRaw);
  if (pointerRaw !== null && (!pointer || (pointer.runtime_mode !== 'dynamic' && pointer.runtime_mode !== 'dynamic_migrating') ||
      pointer.bundle_r2_key !== registry.bundle_r2_key || pointer.bundle_sha !== registry.bundle_sha || pointer.org_id !== registry.org_id)) {
    throw new Error('R2 cutover pointer does not match the serving Dynamic deployment');
  }
  const markerKey = dynamicDoHexRoutingKey(script);
  if (await readR2Object(ctx, markerKey) !== null) throw new Error('Hex-routing marker requires the legacy shim');
  await checkInstances(ctx, script, receipt.instances);
  assertFresh(receipt.observedAt, Date.now());

  const plan = {
    ...receipt,
    action: execute ? 'execute' : 'dry_run',
    runtimeMode: { from: 'dynamic_migrating', to: 'dynamic' },
    registryKey,
    bundleR2Key: registry.bundle_r2_key,
    r2Pointer: { key: pointerKey, action: pointer === null ? 'absent' : pointer.runtime_mode === 'dynamic' ? 'already_dynamic' : 'update' },
  };
  if (execute) {
    if (await readR2Object(ctx, markerKey) !== null) throw new Error('Hex-routing marker appeared before cutover');
    const evidenceExpiresAt = Date.parse(receipt.observedAt) + RECEIPT_MAX_AGE_MS;
    if (!await flipToDynamic(ctx, script, { registryRaw, pointerRaw, evidenceExpiresAt })) throw new Error('Registry no longer eligible for cutover');
  }
  return { ...plan, flipped: execute };
}

async function main(): Promise<void> {
  const opts = parseAcceptDestinationArgs(process.argv.slice(2));
  const raw = fs.readFileSync(opts.receiptPath, 'utf8');
  let receipt: unknown;
  try { receipt = JSON.parse(raw); }
  catch { throw new Error('Verifier receipt is not valid JSON'); }
  const apiToken = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '';
  const hmacSecret = (opts.hmacSecretFile ? fs.readFileSync(opts.hmacSecretFile, 'utf8') : process.env.MIGRATION_HMAC_SECRET || '').trim();
  if (!apiToken || !hmacSecret) throw new Error('CF_API_TOKEN and MIGRATION_HMAC_SECRET required');
  const fetcher: typeof fetch = (input, init) => fetch(input, { signal: AbortSignal.timeout(30_000), ...init, redirect: 'error' });
  const plan = await acceptDynamicDestination({ env: opts.env, apiToken, hmacSecret, enterpriseScript: opts.script, fetcher, log: () => {} },
    opts.script, receipt, opts.execute);
  console.log(JSON.stringify({ ...plan, receiptSha256: createHash('sha256').update(raw).digest('hex') }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'Destination acceptance failed'); process.exitCode = 1; });
}
