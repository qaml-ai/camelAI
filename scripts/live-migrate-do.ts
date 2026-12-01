#!/usr/bin/env bun
/**
 * Opt-in live WfP copy and per-object ownership transfer. App routing changes
 * only after the dispatcher verifies the complete persisted-object inventory.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildWfpLiveSource } from '../workers/dispatcher/src/dynamic/live-source';
import { deriveLiveSourceSecret } from '../workers/dispatcher/src/dynamic/live-protocol';
import { sha256HexString, signMigrationRequest, MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER } from '../workers/dispatcher/src/dynamic/migration-protocol';
import type { DynamicWorkerBundleRecord, DynamicWorkerModule } from '../workers/main/src/dynamic-worker-registry';
import { ENV_CONFIG, fetchWfpScriptContent, kvGet, r2GetJson } from './migrate-dynamic-workers';
import { auditLiveSource } from './lib/live-source-audit';
import { LIVE_ENTRY, AUTHORITY_BINDING, assertLiveSettings, assertSettingsPreserved, liveUploadForm, type WfpSettings } from './lib/live-upload-settings';
export { assertLiveSettings, assertSettingsPreserved, liveUploadForm } from './lib/live-upload-settings';
import { assertLiveCliPolicy } from '../workers/dispatcher/src/dynamic/live-execution-policy';
import { listLiveObjectInventory } from './lib/live-object-inventory';
export { listLiveObjectInventory } from './lib/live-object-inventory';

const CONTROL_PATH = '/__chiridion_migrate/live';

export interface LiveOptions {
  app: string;
  env: 'staging' | 'prod';
  className?: string;
  objectId: string;
  dryRun: boolean;
  switch: boolean;
  abort: boolean;
  verify: boolean;
  finish: boolean;
  uploadAt?: string;
}

export function parseLiveArgs(args: string[]): LiveOptions {
  // Match the exact-script interface used by the enterprise completer.
  if (args[0] === '--script' && args[1]) args = [args[1], ...args.slice(2)];
  const app = args[0] ?? '';
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*--[A-Za-z0-9_-]+$/.test(app)) {
    throw new Error('Usage: bun scripts/live-migrate-do.ts --script <app--org> [--env staging|prod] [--class X --object name:global] [--dry-run|--abort|--rehearse|--switch|--finish]');
  }
  const result: LiveOptions = { app, env: 'staging', objectId: 'name:global', dryRun: false, switch: false, abort: false, verify: false, finish: false };
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dry-run') result.dryRun = true;
    else if (arg === '--switch') result.switch = true;
    else if (arg === '--abort') result.abort = true;
    else if (arg === '--rehearse') result.verify = true;
    else if (arg === '--verify') throw new Error('--verify is not read-only; use verify-dynamic-migration.ts or --rehearse for a staging fence');
    else if (arg === '--finish') result.finish = true;
    else if (arg === '--class' || arg === '--object' || arg === '--env' || arg === '--upload-at') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      if (arg === '--upload-at') {
        if (!Number.isFinite(Date.parse(value))) throw new Error(`${arg} requires an ISO timestamp`);
        result.uploadAt = value;
      } else if (arg === '--class') result.className = value;
      else if (arg === '--object') result.objectId = value;
      else {
        if (value !== 'staging' && value !== 'prod') throw new Error('--env must be staging or prod');
        result.env = value;
      }
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!/^name:.+$/.test(result.objectId) && !/^[0-9a-f]{64}$/.test(result.objectId)) throw new Error('--object must be name:<name> or a 64-character hex ID');
  if (result.abort && (result.switch || result.verify)) throw new Error('--abort cannot be combined with --verify or --switch');
  if (result.finish && (result.abort || result.switch || result.verify)) throw new Error('--finish cannot be combined with --abort, --verify or --switch');
  return result;
}

export function assertLiveWfp(registry: Record<string, unknown>, pointer: unknown): void {
  if (registry.runtime_mode !== 'wfp' || pointer) throw new Error('Live migration requires WfP and no dynamic cutover pointer');
}

export function sameModules(a: Record<string, DynamicWorkerModule>, b: Record<string, DynamicWorkerModule>): boolean {
  const names = Object.keys(a).sort();
  return JSON.stringify(names) === JSON.stringify(Object.keys(b).sort()) && names.every((name) => a[name]?.content === b[name]?.content && a[name]?.type === b[name]?.type);
}


interface LocalSession { migrationId: string; app: string; env: LiveOptions['env']; className: string; objectId: string; bundleR2Key: string; bundleSha: string; startedAt: string; phase: 'prepared' | 'uploaded' | 'cleaned' | 'committed' }
interface Progress { status: string; rowsCopied?: number; rowsPerSecond?: number; changesApplied?: number; backlog?: number; elapsedMs?: number; fenceDurationMs?: number; kvCount?: number; kvBytes?: number; [key: string]: unknown }

async function callLiveControl(origin: string, secret: string, value: Record<string, unknown>): Promise<Progress> {
  const body = JSON.stringify(value), timestamp = Date.now();
  const signature = await signMigrationRequest(secret, `${CONTROL_PATH}:${await sha256HexString(body)}`, timestamp);
  const response = await fetch(`${origin}${CONTROL_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', [MIGRATION_TS_HEADER]: String(timestamp), [MIGRATION_SIG_HEADER]: signature }, body, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Live ${String(value.action)} failed (HTTP ${response.status}); session journal retained. Re-run this command to reconcile, or --abort`);
  return await response.json() as Progress;
}

async function main(): Promise<void> {
  const options = parseLiveArgs(process.argv.slice(2));
  assertLiveCliPolicy(options, process.env.COMPLETE_ENTERPRISE_SCRIPT);
  const cfg = ENV_CONFIG[options.env];
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
  if (!token) throw new Error('CLOUDFLARE_API_TOKEN or CF_API_TOKEN is required');
  const raw = await kvGet(token, cfg.accountId, cfg.appKvId, `script:${options.app}`);
  if (!raw) throw new Error('App registry entry not found');
  const registry = JSON.parse(raw) as Record<string, unknown>;
  const pointer = await r2GetJson(token, cfg.accountId, cfg.r2Bucket, `dynamic-bundles/${encodeURIComponent(options.app)}/latest.json`);
  const finishedPointer = (pointer as Record<string, unknown> | null)?.live_routing === true && (pointer as Record<string, unknown>).runtime_mode === 'dynamic';
  if (!finishedPointer) assertLiveWfp(registry, pointer);
  const bundleKey = typeof registry.bundle_r2_key === 'string' ? registry.bundle_r2_key : '';
  if (!bundleKey) throw new Error('App has no saved customer bundle; prepare and verify a bundle before live migration');
  const bundle = await r2GetJson<DynamicWorkerBundleRecord>(token, cfg.accountId, cfg.r2Bucket, bundleKey);
  if (!bundle || bundle.schemaVersion !== 2 || bundle.dispatchScriptName !== options.app) throw new Error('Saved customer bundle is missing or belongs to another app');
  if (bundle.bindings.some(binding => binding.name === AUTHORITY_BINDING)) throw new Error('Customer bundle uses the reserved live authority binding name');
  const className = options.className ?? (bundle.doClasses.length === 1 ? bundle.doClasses[0] : undefined);
  if (!className || !bundle.doClasses.includes(className)) throw new Error('Select an existing DO class with --class');
  const journalKey = await sha256HexString(JSON.stringify([className, options.objectId]));
  const sessionPath = resolve('.wrangler', 'live-migration', `${options.env}-${options.app}-${journalKey.slice(0, 32)}.json`);
  let previous: LocalSession | undefined;
  try { previous = JSON.parse(await readFile(sessionPath, 'utf8')) as LocalSession; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const secret = (process.env.MIGRATION_HMAC_SECRET ?? await readFile(join(homedir(), '.config/chiridion/migration-hmac-secret'), 'utf8')).trim();
  if (!secret) throw new Error('MIGRATION_HMAC_SECRET is empty');
  if (previous && (previous.bundleR2Key !== bundleKey || previous.bundleSha !== bundle.bundleSha || previous.className !== className || previous.objectId !== options.objectId)) throw new Error('Local session does not match the current app, bundle, or object');
  if (finishedPointer) {
    const record = await r2GetJson<{ live_migration?: { migrationId: string; state: string } }>(token, cfg.accountId, cfg.r2Bucket, `dynamic-live/${encodeURIComponent(options.app)}/${encodeURIComponent(className)}/${encodeURIComponent(options.objectId)}.json`);
    if (options.abort) throw new Error('Committed app ownership cannot be aborted');
    if (options.finish || (previous && record?.live_migration?.state === 'committed' && record.live_migration.migrationId === previous.migrationId)) {
      console.log(JSON.stringify({ status: 'already_dynamic', app: options.app, routingWrites: false })); return;
    }
    throw new Error('App default is already Dynamic; unknown objects remain on the WfP fallback and need a separate sweep');
  }
  if (options.finish) {
    if (previous?.phase !== 'committed') throw new Error('--finish requires the committed object journal; it never resumes an import');
    const inventory = await listLiveObjectInventory({ accountId: cfg.accountId, dispatchNamespace: cfg.dispatchNamespace, app: options.app, token });
    if (options.dryRun) { console.log(JSON.stringify({ status: 'dry_run', action: 'finish', app: options.app, persistedObjects: inventory.length, routingWrites: false })); return; }
    console.log(JSON.stringify(await callLiveControl(cfg.dispatcherOrigin, secret, { action: 'finish', dispatchScriptName: options.app, className, objectId: options.objectId, migrationId: previous.migrationId, bundleR2Key: bundleKey, inventory })));
    return;
  }
  const current = await fetchWfpScriptContent(token, cfg.accountId, cfg.dispatchNamespace, options.app);
  const wrapped = current.mainModule === LIVE_ENTRY;
  if (options.abort && previous?.phase === 'committed') throw new Error('Committed ownership cannot be aborted');
  const plainMatches = current.mainModule === bundle.mainModule && sameModules(current.modules, bundle.modules);
  const customerModules = { ...current.modules };
  delete customerModules[LIVE_ENTRY];
  if ((!wrapped && !plainMatches) || (wrapped && !sameModules(customerModules, bundle.modules))) throw new Error('Saved bundle differs from the current WfP code; refusing to overwrite a newer deploy');
  const source = buildWfpLiveSource({
    dispatchScriptName: options.app, customerModule: `./${bundle.mainModule}`, classNames: bundle.doClasses,
    bindingMap: bundle.doBindings, hmacSecret: await deriveLiveSourceSecret(secret, options.app),
    authorityBindingName: AUTHORITY_BINDING, extraRpcMethods: auditLiveSource(bundle.modules),
  });
  if (wrapped && current.modules[LIVE_ENTRY]?.content !== source) throw new Error('Existing live wrapper differs from this generated version; refusing to overwrite active object migrations');
  if (options.abort && !previous) throw new Error('Abort needs the local session journal');
  // A failed upload can cancel its claim without uploading or removing code.
  if (options.abort && plainMatches && previous && (previous.phase === 'prepared' || previous.phase === 'cleaned')) {
    if (!options.dryRun) {
      if (previous.phase === 'prepared') {
        await callLiveControl(cfg.dispatcherOrigin, secret, { action: 'cancel-claim', dispatchScriptName: options.app, className, objectId: options.objectId, migrationId: previous.migrationId, bundleR2Key: bundleKey });
      }
      // Keep the journal and the aborted ownership tombstone for safe recovery.
    }
    console.log(JSON.stringify({ status: options.dryRun ? 'dry_run' : 'aborted', app: options.app, alreadyPlain: true }));
    return;
  }
  if (options.abort && !wrapped) throw new Error('Plain code was restored outside this journal; tracking cleanup cannot be proven');
  const settingsResponse = await fetch(`https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/workers/dispatch/namespaces/${cfg.dispatchNamespace}/scripts/${encodeURIComponent(options.app)}/settings`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!settingsResponse.ok) throw new Error(`Read WfP settings failed (HTTP ${settingsResponse.status})`);
  const settingsResult = await settingsResponse.json() as { result: WfpSettings };
  let settings = settingsResult.result;
  assertLiveSettings(bundle, settings);
  const readSettings = async (): Promise<WfpSettings> => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/workers/dispatch/namespaces/${cfg.dispatchNamespace}/scripts/${encodeURIComponent(options.app)}/settings`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Read WfP settings failed (HTTP ${response.status})`);
    const value = await response.json() as { success?: boolean; result: WfpSettings };
    if (value.success === false || !value.result) throw new Error('Invalid WfP settings');
    return value.result;
  };
  const uploadCode = async (): Promise<void> => {
    const scheduled = options.uploadAt;
    if (!scheduled) throw new Error(`A code upload can reset active Durable Objects. Set --upload-at to schedule this update explicitly`);
    console.warn(`Scheduled wrapper upload at ${scheduled}. Cloudflare can reset active objects ("code was updated"); durable storage survives, in-flight calls may need retry.`);
    while (Date.now() < Date.parse(scheduled)) await new Promise(resolve => setTimeout(resolve, Math.min(1_000, Date.parse(scheduled) - Date.now())));
    settings = await readSettings(); // Preserve the latest cost controls, tails and limits.
    assertLiveSettings(bundle, settings);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/workers/dispatch/namespaces/${cfg.dispatchNamespace}/scripts/${encodeURIComponent(options.app)}`, { method: 'PUT', headers: { Authorization: `Bearer ${token}` }, body: liveUploadForm(bundle, source, settings, cfg.dispatcherService), signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`WfP code upload failed (HTTP ${response.status}); journal retained`);
    assertSettingsPreserved(settings, await readSettings());
  };
  if (options.dryRun) {
    console.log(JSON.stringify({ status: 'dry_run', app: options.app, env: options.env, className, objectId: options.objectId, bundleSha: bundle.bundleSha, modules: Object.keys(bundle.modules).length, action: options.abort ? 'abort' : options.switch ? 'switch_object' : 'copy', routingWrites: false, reuseWrapper: wrapped, productionReady: false, blockers: ['wrapper_upload_can_reset_requests', 'stale_dynamic_routes_before_wrapper'] }));
    return;
  }
  const session: LocalSession = previous ?? { migrationId: crypto.randomUUID(), app: options.app, env: options.env, className, objectId: options.objectId, bundleR2Key: bundleKey, bundleSha: bundle.bundleSha, startedAt: new Date().toISOString(), phase: 'prepared' };
  const saveSession = async (create = false) => {
    await mkdir(dirname(sessionPath), { recursive: true });
    if (create) {
      // Two operators must not both pass the earlier read and replace one
      // another's generation before uploading a wrapper.
      await writeFile(sessionPath, JSON.stringify(session, null, 2), { mode: 0o600, flag: 'wx' });
      return;
    }
    const temporary = `${sessionPath}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(session, null, 2), { mode: 0o600, flag: 'wx' });
    await rename(temporary, sessionPath);
  };
  const control = async (action: string, extra: Record<string, unknown> = {}): Promise<Progress> => {
    return callLiveControl(cfg.dispatcherOrigin, secret, { action, dispatchScriptName: options.app, className, objectId: options.objectId, migrationId: session.migrationId, bundleR2Key: bundleKey, ...extra });
  };
  if (options.abort) {
    const result = await control('abort'); // Never remove a wrapper another object still needs.
    session.phase = 'cleaned';
    await saveSession();
    console.log(JSON.stringify({ ...result, app: options.app, restoredPlainBundle: false, bridgeRetained: true }));
    return;
  }
  // Journal first: even a lost upload/start response has a discoverable abort target.
  await saveSession(!previous);
  if (session.phase !== 'committed') await control('claim'); // Exclude legacy writers before the external code upload.
  if (!wrapped) await uploadCode();
  session.phase = 'uploaded';
  await saveSession();
  // Reconcile R2 before issuing another step: an acknowledged or lost switch
  // response must not reset the destination or require journal editing.
  const durable = await r2GetJson<{ live_migration?: { migrationId: string; state: string } }>(token, cfg.accountId, cfg.r2Bucket, `dynamic-live/${encodeURIComponent(options.app)}/${encodeURIComponent(className)}/${encodeURIComponent(options.objectId)}.json`);
  if (durable?.live_migration?.state === 'committed' && durable.live_migration.migrationId === session.migrationId) {
    session.phase = 'committed'; await saveSession();
  }
  let progress: Progress = session.phase === 'committed' ? { status: 'committed' } : await control('start', { force: true, pageSize: 10_000 });
  console.log(JSON.stringify(progress));
  if (progress.status === 'verified' && options.switch) progress = await control('step', { budgetMs: 15_000, pageSize: 10_000 });
  while (!['caught_up', 'verified', 'committed'].includes(progress.status)) {
    progress = await control('step', { budgetMs: 15_000, pageSize: 10_000 });
    console.log(JSON.stringify(progress));
    if (progress.status === 'caught_up' || progress.status === 'verified') break;
    if (progress.status === 'failed' || progress.status === 'aborted') throw new Error(`Live copy ${progress.status}; --abort removes tracking`);
  }
  if (options.switch) {
    const latestSettings = await readSettings();
    assertLiveSettings(bundle, latestSettings);
    settings = latestSettings; // Keep current operational settings; only code/binding drift blocks transfer.
    const switched = progress.status === 'committed' ? progress : await control('switch', { fenceMs: 5_000 });
    console.log(JSON.stringify(switched));
    if (switched.status !== 'committed') throw new Error('Object ownership did not commit; journal retained');
    session.phase = 'committed';
    await saveSession();
    const inventory = await listLiveObjectInventory({ accountId: cfg.accountId, dispatchNamespace: cfg.dispatchNamespace, app: options.app, token });
    const finished = await control('finish', { inventory });
    console.log(JSON.stringify({ ...finished, app: options.app, objectId: options.objectId, journal: sessionPath }));
    return;
  }
  if (options.verify) console.log(JSON.stringify(await control('verify', { fenceMs: 5_000 })));
  console.log(JSON.stringify({ status: 'copy_complete', app: options.app, routingWrites: false, journal: sessionPath, next: 'Re-run with --switch to continue this same generation, or --abort to remove tracking' }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
