import type { WorkerAccessInfo } from '../access-control';
import { dynamicCutoverPointerKey } from '../../../main/src/dynamic-worker-registry';

export function liveObjectKey(app: string, className: string, objectId: string): string {
  return `dynamic-live/${encodeURIComponent(app)}/${encodeURIComponent(className)}/${encodeURIComponent(objectId)}.json`;
}
function liveAliasKey(app: string, className: string, hexId: string): string {
  return `dynamic-live-alias/${encodeURIComponent(app)}/${encodeURIComponent(className)}/${encodeURIComponent(hexId)}.json`;
}
export interface LiveObjectIdentity { className: string; objectId: string }

/** The R2 pointer, never the eventually consistent KV copy, decides ownership. */
export interface LiveTransfer {
  migrationId: string;
  className: string;
  objectId: string;
  hexId: string;
  expiresAt: number;
  state: 'tracking' | 'prepared' | 'committed' | 'aborted';
}
export interface LiveOwnershipPointer extends WorkerAccessInfo {
  live_migration: LiveTransfer;
}
export interface LiveOwnershipResult {
  ownership: 'wfp' | 'pending' | 'dynamic';
  migrationId: string;
  pointer: LiveOwnershipPointer;
}

interface LiveWrapperGate {
  active: Record<string, string>;
  restoring?: { token: string; identity: string; migrationId: string };
  lastRestoredToken?: string;
  mutation?: { token: string; kind: string };
}
function wrapperGateKey(app: string): string { return `dynamic-live-gate/${encodeURIComponent(app)}.json`; }
function wrapperIdentity(identity: LiveObjectIdentity): string { return JSON.stringify([identity.className, identity.objectId]); }
async function readWrapperGate(bucket: R2Bucket, app: string): Promise<{ object: R2ObjectBody | null; gate: LiveWrapperGate }> {
  const object = await bucket.get(wrapperGateKey(app));
  const gate = object ? await object.json<LiveWrapperGate>() : { active: {} };
  if (!gate.active || typeof gate.active !== 'object' || Array.isArray(gate.active) ||
    Object.values(gate.active).some(value => typeof value !== 'string') ||
    (gate.restoring && (typeof gate.restoring.token !== 'string' || typeof gate.restoring.identity !== 'string' || typeof gate.restoring.migrationId !== 'string'))) {
    throw new Error('Invalid durable live wrapper gate');
  }
  return { object, gate };
}
async function writeWrapperGate(bucket: R2Bucket, app: string, object: R2ObjectBody | null, gate: LiveWrapperGate): Promise<boolean> {
  return !!await bucket.put(wrapperGateKey(app), JSON.stringify(gate), {
    onlyIf: object ? { etagMatches: object.etag } : new Headers({ 'If-None-Match': '*' }),
  });
}

async function finishedLiveApp(bucket: R2Bucket, app: string): Promise<boolean> {
  const object = await bucket.get(dynamicCutoverPointerKey(app));
  if (!object) return false;
  const pointer = await object.json<WorkerAccessInfo>();
  return pointer.runtime_mode === 'dynamic' && pointer.live_routing === true;
}
async function onlyCommittedOrAborted(bucket: R2Bucket, app: string): Promise<boolean> {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `dynamic-live/${encodeURIComponent(app)}/`, cursor });
    for (const item of page.objects) {
      const object = await bucket.get(item.key);
      const state = object && (await object.json<LiveOwnershipPointer>()).live_migration?.state;
      if (state !== 'committed' && state !== 'aborted') return false;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return true;
}

/** Every legacy writer checks the same durable gate. Missing storage and read
 * failures are errors, never permission to replace a live wrapper. */
export async function assertNoLiveMigration(bucket: R2Bucket | undefined, app: string, allowMutation = false, dynamicDeploy = false): Promise<void> {
  if (!bucket) throw new Error('R2 is required to exclude a live migration');
  const { gate } = await readWrapperGate(bucket, app);
  // A pointer is relevant only to an enrolled app. Still scan ownership below:
  // an orphaned record must not become permission to overwrite a live source.
  const finished = Object.keys(gate.active).length > 0 && dynamicDeploy && await finishedLiveApp(bucket, app) && await onlyCommittedOrAborted(bucket, app);
  if ((!finished && Object.keys(gate.active).length) || gate.restoring || (!allowMutation && gate.mutation)) throw new Error('Live migration or WfP mutation blocks this operation');
  if (!finished && !await canRestoreLiveWrapper(bucket, app)) throw new Error('Live migration ownership blocks this operation');
}

/** Nonexpiring: an ambiguous external upload must be recovered, not outlive its
 * lock and overwrite a subsequently installed live wrapper. */
export async function acquireLiveMutation(bucket: R2Bucket | undefined, app: string, kind: string, dynamicDeploy = false): Promise<string> {
  if (!bucket) throw new Error('R2 is required to exclude a live migration');
  for (let attempt = 0; attempt < 4; attempt++) {
    const { object, gate } = await readWrapperGate(bucket, app);
    const hasClaims = Object.keys(gate.active).length > 0;
    const finished = hasClaims && dynamicDeploy && await finishedLiveApp(bucket, app) && await onlyCommittedOrAborted(bucket, app);
    if ((!finished && Object.keys(gate.active).length) || gate.restoring || gate.mutation) throw new Error('Live migration or WfP mutation blocks this operation');
    if (!finished && !await canRestoreLiveWrapper(bucket, app)) throw new Error('Live migration ownership blocks this operation');
    const token = crypto.randomUUID();
    gate.mutation = { token, kind };
    if (await writeWrapperGate(bucket, app, object, gate)) return token;
  }
  throw new Error('Concurrent WfP mutation');
}
export async function releaseLiveMutation(bucket: R2Bucket, app: string, token: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { object, gate } = await readWrapperGate(bucket, app);
    if (!gate.mutation) return;
    if (gate.mutation.token !== token) throw new Error('WfP mutation token mismatch');
    delete gate.mutation;
    if (await writeWrapperGate(bucket, app, object, gate)) return;
  }
  throw new Error('Concurrent WfP mutation release');
}

/** Claims precede tracking, so a restoration permit excludes every new start. */
export async function claimLiveWrapper(bucket: R2Bucket, app: string, identity: LiveObjectIdentity, migrationId: string): Promise<void> {
  const key = wrapperIdentity(identity);
  for (let attempt = 0; attempt < 4; attempt++) {
    const { object, gate } = await readWrapperGate(bucket, app);
    if (gate.mutation) throw new Error('WfP mutation is in progress; recover that operation before live migration');
    if (gate.restoring) throw new Error('Plain WfP restoration is pending; complete or recover that operation before starting another object');
    if (gate.active[key] && gate.active[key] !== migrationId) throw new Error('Object already holds a live wrapper claim');
    if (gate.active[key] === migrationId) return;
    gate.active[key] = migrationId;
    if (await writeWrapperGate(bucket, app, object, gate)) return;
  }
  throw new Error('Concurrent live wrapper claims; retry without replacing the generation');
}

/** A nonexpiring permit spans the external WfP upload. Its owner must acknowledge
 * the upload; expiry could let a delayed plain upload overwrite a newer wrapper. */
export async function reserveLiveWrapperRestore(bucket: R2Bucket, app: string, identity: LiveObjectIdentity, migrationId: string): Promise<string | null> {
  const key = wrapperIdentity(identity);
  for (let attempt = 0; attempt < 4; attempt++) {
    const { object, gate } = await readWrapperGate(bucket, app);
    if (gate.restoring) {
      if (gate.restoring.identity === key && gate.restoring.migrationId === migrationId) return gate.restoring.token;
      return null;
    }
    if (gate.active[key] && gate.active[key] !== migrationId) throw new Error('Cannot release another live wrapper generation');
    delete gate.active[key];
    if (Object.keys(gate.active).length || !await canRestoreLiveWrapper(bucket, app)) {
      if (await writeWrapperGate(bucket, app, object, gate)) return null;
      continue;
    }
    const token = crypto.randomUUID();
    gate.restoring = { token, identity: key, migrationId };
    if (await writeWrapperGate(bucket, app, object, gate)) return token;
  }
  throw new Error('Concurrent live wrapper restoration; retry the same generation');
}

export async function finishLiveWrapperRestore(bucket: R2Bucket, app: string, token: string, beforeRelease?: () => Promise<void>): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { object, gate } = await readWrapperGate(bucket, app);
    if (!gate.restoring && gate.lastRestoredToken === token) return;
    if (!gate.restoring || gate.restoring.token !== token) throw new Error('Live wrapper restoration token does not match');
    await beforeRelease?.();
    delete gate.restoring;
    gate.lastRestoredToken = token;
    if (await writeWrapperGate(bucket, app, object, gate)) return;
  }
  throw new Error('Concurrent live wrapper restoration acknowledgement');
}

function checked(pointer: LiveOwnershipPointer | undefined, migrationId: string): LiveOwnershipPointer {
  if (!pointer?.live_migration || pointer.live_migration.migrationId !== migrationId) {
    throw new Error('Missing or conflicting durable live ownership record');
  }
  const transfer = pointer.live_migration;
  if (!['tracking', 'prepared', 'committed', 'aborted'].includes(transfer.state) ||
    (transfer.state === 'committed' ? pointer.runtime_mode !== 'dynamic' : pointer.runtime_mode !== 'wfp')) {
    throw new Error('Invalid durable live ownership record');
  }
  return pointer;
}

export async function prepareLiveOwnership(
  bucket: R2Bucket, app: string, registry: WorkerAccessInfo, transfer: Omit<LiveTransfer, 'state'>,
): Promise<LiveOwnershipPointer> {
  const key = liveObjectKey(app, transfer.className, transfer.objectId);
  const old = await bucket.get(key);
  if (old) {
    const previous = await old.json<LiveOwnershipPointer>();
    if (previous.live_migration?.migrationId === transfer.migrationId) {
      const same = checked(previous, transfer.migrationId);
      if (same.live_migration.state === 'prepared') {
        if (transfer.hexId !== transfer.objectId) await bucket.put(liveAliasKey(app, transfer.className, transfer.hexId), JSON.stringify({ objectId: transfer.objectId }));
        return same;
      }
      if (!['tracking', 'aborted'].includes(same.live_migration.state)) throw new Error('Live ownership generation is already terminal');
    }
    if (!['tracking', 'aborted'].includes(previous.live_migration?.state) || previous.runtime_mode !== 'wfp' ||
      (previous.live_migration.state === 'tracking' && previous.live_migration.migrationId !== transfer.migrationId)) {
      throw new Error('Another cutover pointer already exists');
    }
  }
  if (registry.runtime_mode !== 'wfp' || !registry.bundle_r2_key || transfer.expiresAt <= Date.now()) {
    throw new Error('Live ownership preparation requires WfP and an active fence');
  }
  const next: LiveOwnershipPointer = { ...registry, runtime_mode: 'wfp', live_migration: { ...transfer, state: 'prepared' } };
  const written = await bucket.put(key, JSON.stringify(next), {
    onlyIf: old ? { etagMatches: old.etag } : new Headers({ 'If-None-Match': '*' }),
    httpMetadata: { contentType: 'application/json' },
  });
  if (!written) throw new Error('Concurrent live ownership preparation');
  // The alias points to a record, never asserts ownership itself. Writing it
  // before commit makes both name and hex readers observe the same decision.
  if (transfer.hexId !== transfer.objectId) {
    await bucket.put(liveAliasKey(app, transfer.className, transfer.hexId), JSON.stringify({ objectId: transfer.objectId }));
  }
  return next;
}

export async function beginLiveTracking(bucket: R2Bucket, app: string, registry: WorkerAccessInfo, identity: LiveObjectIdentity, migrationId: string): Promise<void> {
  const key = liveObjectKey(app, identity.className, identity.objectId);
  const old = await bucket.get(key);
  if (old) {
    const previous = await old.json<LiveOwnershipPointer>();
    if (previous.live_migration?.migrationId === migrationId && previous.live_migration.state === 'tracking') return;
    if (previous.live_migration?.state !== 'aborted') throw new Error('Object already has an active live generation');
  }
  const value: LiveOwnershipPointer = { ...registry, runtime_mode: 'wfp', live_migration: {
    ...identity, migrationId, hexId: '', expiresAt: 0, state: 'tracking',
  } };
  if (!await bucket.put(key, JSON.stringify(value), { onlyIf: old ? { etagMatches: old.etag } : new Headers({ 'If-None-Match': '*' }) })) throw new Error('Concurrent live tracking generation');
}

/** Restoring plain code is safe only after every live object has been cleaned. */
export async function canRestoreLiveWrapper(bucket: R2Bucket, app: string): Promise<boolean> {
  const prefix = `dynamic-live/${encodeURIComponent(app)}/`;
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    for (const item of page.objects) {
      const object = await bucket.get(item.key);
      if (!object || (await object.json<LiveOwnershipPointer>()).live_migration?.state !== 'aborted') return false;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return true;
}

/** Inventory is a point-in-time list. Unknown/new objects keep the WfP fallback. */
export async function finishLiveApp(
  bucket: R2Bucket, app: string, registry: WorkerAccessInfo, inventory: LiveObjectIdentity[],
): Promise<{ remaining: LiveObjectIdentity[]; pointer?: WorkerAccessInfo }> {
  if (registry.runtime_mode !== 'wfp' || !registry.bundle_r2_key || !inventory.length) throw new Error('Finishing live migration requires a WfP registry and a complete nonempty object inventory');
  const remaining: LiveObjectIdentity[] = [];
  for (const identity of inventory) {
    const object = await readLiveObjectOwnership(bucket, app, identity.className, identity.objectId);
    if (!object || object.live_migration.state !== 'committed' || object.bundle_r2_key !== registry.bundle_r2_key) remaining.push(identity);
  }
  // A fresh API inventory is required, but also reconcile every durable claim:
  // an object started by another operator must not disappear from this sweep.
  const { gate } = await readWrapperGate(bucket, app);
  for (const key of Object.keys(gate.active)) {
    const [className, objectId] = JSON.parse(key) as [string, string];
    const record = await readLiveObjectOwnership(bucket, app, className, objectId);
    if ((!record || record.live_migration.state !== 'committed' || record.bundle_r2_key !== registry.bundle_r2_key) &&
      !remaining.some(item => item.className === className && item.objectId === objectId)) remaining.push({ className, objectId });
  }
  if (remaining.length) return { remaining };
  const key = dynamicCutoverPointerKey(app);
  const previous = await bucket.get(key);
  if (previous) {
    const value = await previous.json<WorkerAccessInfo>();
    if (value.runtime_mode === 'dynamic' && value.live_routing && value.bundle_r2_key === registry.bundle_r2_key) return { remaining, pointer: value };
    throw new Error('Another app cutover pointer exists');
  }
  const pointer: WorkerAccessInfo = { ...registry, runtime_mode: 'dynamic', live_routing: true, migrated_at: new Date().toISOString() };
  delete pointer.live_migration;
  if (!await bucket.put(key, JSON.stringify(pointer), { onlyIf: new Headers({ 'If-None-Match': '*' }) })) throw new Error('Concurrent app cutover');
  return { remaining, pointer };
}

export async function readLiveObjectOwnership(
  bucket: R2Bucket, app: string, className: string, objectId: string,
): Promise<LiveOwnershipPointer | null> {
  if (/^[0-9a-f]{64}$/i.test(objectId)) {
    const alias = await bucket.get(liveAliasKey(app, className, objectId));
    if (alias) objectId = (await alias.json<{ objectId: string }>()).objectId;
  }
  const record = await bucket.get(liveObjectKey(app, className, objectId));
  return record ? record.json<LiveOwnershipPointer>() : null;
}

/** Expiry and commit compete on one ETag. A delayed commit cannot resurrect an abort. */
export async function resolveLiveOwnership(
  bucket: R2Bucket, app: string, identity: LiveObjectIdentity, migrationId: string, now = Date.now(), options: { abort?: boolean } = {},
): Promise<LiveOwnershipResult> {
  const key = liveObjectKey(app, identity.className, identity.objectId);
  for (let attempt = 0; attempt < 4; attempt++) {
    const object = await bucket.get(key);
    const pointer = checked(await object?.json<LiveOwnershipPointer>(), migrationId);
    const transfer = pointer.live_migration;
    if (transfer.state === 'committed') return { ownership: 'dynamic', migrationId, pointer };
    if (transfer.state === 'aborted') return { ownership: 'wfp', migrationId, pointer };
    if (transfer.state === 'tracking' && !options.abort) return { ownership: 'wfp', migrationId, pointer };
    if (!options.abort && now < transfer.expiresAt) return { ownership: 'pending', migrationId, pointer };
    const next: LiveOwnershipPointer = { ...pointer, runtime_mode: 'wfp', live_migration: { ...transfer, state: 'aborted' } };
    if (await bucket.put(key, JSON.stringify(next), { onlyIf: { etagMatches: object!.etag } })) {
      return { ownership: 'wfp', migrationId, pointer: next };
    }
  }
  throw new Error('Live ownership changed repeatedly; refusing uncertain ownership');
}

export async function commitLiveOwnership(
  bucket: R2Bucket, app: string, identity: LiveObjectIdentity, migrationId: string, now = Date.now(),
): Promise<LiveOwnershipResult> {
  const key = liveObjectKey(app, identity.className, identity.objectId);
  const object = await bucket.get(key);
  const pointer = checked(await object?.json<LiveOwnershipPointer>(), migrationId);
  if (pointer.live_migration.state !== 'prepared' || now >= pointer.live_migration.expiresAt) {
    return resolveLiveOwnership(bucket, app, identity, migrationId, now);
  }
  const next: LiveOwnershipPointer = {
    ...pointer, runtime_mode: 'dynamic', migrated_at: new Date(now).toISOString(),
    live_migration: { ...pointer.live_migration, state: 'committed' },
  };
  if (await bucket.put(key, JSON.stringify(next), { onlyIf: { etagMatches: object!.etag } })) {
    return { ownership: 'dynamic', migrationId, pointer: next };
  }
  return resolveLiveOwnership(bucket, app, identity, migrationId, Date.now());
}
