import {
  APP_PUBLIC_ACCESS_CLOCK_SKEW_MS,
  APP_PUBLIC_ACCESS_EARLY_REFRESH_MS,
  APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS,
  APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS,
} from '../../main/src/app-public-access';
import type { OrgDO } from '../../main/src/identity/org-do';
import { recordObservabilityEvent } from '../../main/src/observability';
import { PlatformEdgeCache } from '../../main/src/platform-edge-cache';
import type { WorkerAccessInfo } from './access-control';

export type AppPublicAccess = 'public' | 'private' | 'unavailable';

interface Confirmation {
  v: 1;
  app: string;
  org: string;
  instance: string;
  public: boolean;
  checkedAt: number;
}

async function readConfirmation(
  edge: PlatformEdgeCache, url: string, app: string, org: string, instance: string, now: () => number,
): Promise<Confirmation | null> {
  // App code may be able to write the zone cache. Only trust a confirmation
  // after platform-edge-cache.ts verifies its signature.
  const read = await edge.matchSigned(url);
  if (read.status !== 'hit') return null;
  try {
    const entry = JSON.parse(read.text) as Confirmation;
    if (entry?.v !== 1 || entry.app !== app || entry.org !== org || entry.instance !== instance || typeof entry.public !== 'boolean'
      || !Number.isFinite(entry.checkedAt)) {
      return null;
    }
    const age = now() - entry.checkedAt;
    return age < APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS && age >= -APP_PUBLIC_ACCESS_CLOCK_SKEW_MS
      ? entry : null;
  } catch {
    return null;
  }
}

interface PublicAccessEnv {
  ORG?: Pick<DurableObjectNamespace<OrgDO>, 'get' | 'idFromName'>;
  TOKEN_SIGNING_SECRET?: string;
  OBSERVABILITY_EVENTS?: AnalyticsEngineDataset;
}

type ReadOutcome =
  | { ok: true; checkedAt: number; isPublic: boolean; instance: string | null }
  | { ok: false; errorName: string; retryable: boolean };

// Exception to the module-cache rule (also see dynamic/bundle-store): only pending
// reads are shared. No results survive settlement and each waiter checks freshness.
interface PendingRead {
  promise: Promise<ReadOutcome>;
  deadline: number;
}
const pendingReads = new Map<string, PendingRead>();

export async function withAppAccessTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DOMException('App access check timed out', 'TimeoutError')), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function readScript(env: PublicAccessEnv, org: string, scriptName: string, now: () => number): Promise<ReadOutcome> {
  try {
    if (!env.ORG) return { ok: false, errorName: 'MissingOrgBinding', retryable: false };
    const checkedAt = now();
    const script = await env.ORG.get(env.ORG.idFromName(org)).getWorkerScript(scriptName);
    return { ok: true, checkedAt, isPublic: script?.is_public === true, instance: script?.app_instance_id ?? null };
  } catch (error) {
    return {
      ok: false, errorName: error instanceof Error ? error.name : 'Error',
      retryable: (error as { retryable?: unknown } | null)?.retryable === true,
    };
  }
}

async function coalescedRead(
  env: PublicAccessEnv, key: string, org: string, scriptName: string, now: () => number,
): Promise<ReadOutcome> {
  function startRead(): PendingRead {
    const created = now();
    // An owner's request (and its timers) may disappear without settling its RPC.
    for (const [name, entry] of pendingReads) {
      if (entry.deadline <= created) pendingReads.delete(name);
    }
    const entry = { deadline: created + APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS, promise: readScript(env, org, scriptName, now) };
    if (!pendingReads.has(key)) pendingReads.set(key, entry);
    return entry;
  }
  async function wait(entry: PendingRead): Promise<ReadOutcome> {
    try {
      return await withAppAccessTimeout(entry.promise, APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS);
    } finally {
      if (pendingReads.get(key) === entry) pendingReads.delete(key);
    }
  }

  const existing = pendingReads.get(key);
  if (existing && existing.deadline > now()) {
    try {
      return await wait(existing);
    } catch { /* The shared read timed out. Give this request one full attempt of its own. */ }
  }
  try {
    return await wait(startRead());
  } catch {
    return { ok: false, errorName: 'TimeoutError', retryable: false };
  }
}

/**
 * The OrgDO script name for a registry key `{script}--{org slug}`: the
 * record's own `script_name` when it has one, else the key minus the record's
 * `--{org_slug}`, else (legacy records without `org_slug`) the key minus its
 * last `--` segment. Org slugs never contain "--" (generated slugs are
 * alphanumeric; legacy slugs use single hyphens), while app names may.
 * Null when the key and record disagree.
 */
export function resolveRegistryScriptName(
  dispatchScriptName: string,
  accessInfo: { org_slug?: unknown; script_name?: unknown },
): string | null {
  if (typeof accessInfo.script_name === 'string' && accessInfo.script_name.length > 0) {
    return dispatchScriptName.startsWith(`${accessInfo.script_name}--`)
      && dispatchScriptName.length > accessInfo.script_name.length + 2
      ? accessInfo.script_name : null;
  }
  if (typeof accessInfo.org_slug === 'string' && accessInfo.org_slug.length > 0) {
    const suffix = `--${accessInfo.org_slug}`;
    return dispatchScriptName.endsWith(suffix) && dispatchScriptName.length > suffix.length
      ? dispatchScriptName.slice(0, -suffix.length) : null;
  }
  const separator = dispatchScriptName.lastIndexOf('--');
  return separator > 0 && separator + 2 < dispatchScriptName.length
    ? dispatchScriptName.slice(0, separator) : null;
}

export async function resolveAppPublicAccess(
  env: PublicAccessEnv,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  { dispatchScriptName, scriptName, accessInfo }: {
    dispatchScriptName: string;
    scriptName: string;
    accessInfo: Pick<WorkerAccessInfo, 'org_id' | 'org_slug' | 'is_public' | 'app_instance_id'> & { script_name?: unknown };
  },
  options: { now?: () => number; random?: () => number; cache?: Cache | null } = {},
): Promise<AppPublicAccess> {
  const now = options.now ?? Date.now;
  const start = now();
  const org = accessInfo.org_id;
  function record(status: 'unavailable' | 'name_mismatch' | 'instance_mismatch' | 'kv_stale_public' | 'kv_stale_private', errorName?: string) {
    recordObservabilityEvent(env, {
      event: 'app_public_access_check', component: 'dispatcher', operation: 'confirm', status,
      severity: status.startsWith('kv_stale_') ? 'info' : 'warn',
      orgId: org, sampleIndex: dispatchScriptName, durationMs: now() - start, errorName,
    });
  }
  // The OrgDO name comes from the exact registry key, never from the hostname
  // parse, which splits "{script}--{org}" at the FIRST "--" and so cuts app
  // names that contain "--" (e.g. "sales--q4").
  const resolved = resolveRegistryScriptName(dispatchScriptName, accessInfo);
  if (resolved === null) {
    record('name_mismatch');
    return 'private';
  }
  scriptName = resolved;

  const instance = accessInfo.app_instance_id ?? null;
  const key = JSON.stringify([org, dispatchScriptName]);
  const edge = await PlatformEdgeCache.open(env.TOKEN_SIGNING_SECRET, options.cache);
  const url = edge ? await edge.url('visibility', key) : null;

  async function confirm(): Promise<AppPublicAccess> {
    let retriedError = false;
    for (let staleReads = 0; staleReads < 2;) {
      const result = await coalescedRead(env, key, org, scriptName, now);
      if (!result.ok) {
        if (result.retryable && !retriedError) {
          retriedError = true;
          continue;
        }
        record('unavailable', result.errorName);
        return 'unavailable';
      }
      const { checkedAt, isPublic } = result;
      if (now() - checkedAt >= APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS) {
        staleReads++;
        continue;
      }

      if (edge && url) {
        const put = edge.putSigned(url, JSON.stringify({
          v: 1, app: dispatchScriptName, org, instance: result.instance ?? '', public: isPublic, checkedAt,
        }), { 'Cache-Control': `max-age=${Math.ceil(APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS / 1000)}` });
        if (ctx?.waitUntil) ctx.waitUntil(put);
        else await put;
      }
      if (result.instance !== instance) {
        record('instance_mismatch');
        return 'private';
      }
      if (accessInfo.is_public === true && !isPublic) record('kv_stale_public');
      if (accessInfo.is_public === false && isPublic) record('kv_stale_private');
      return isPublic ? 'public' : 'private';
    }
    record('unavailable', 'StaleReply');
    return 'unavailable';
  }

  if (edge && url) {
    const cached = await readConfirmation(edge, url, dispatchScriptName, org, instance ?? '', now);
    if (cached) {
      const remaining = APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS - (now() - cached.checkedAt);
      if (remaining > 0) {
        if (ctx?.waitUntil && remaining <= APP_PUBLIC_ACCESS_EARLY_REFRESH_MS && (options.random ?? Math.random)() < 0.1) {
          ctx.waitUntil(confirm());
        }
        return cached.public ? 'public' : 'private';
      }
    }
  }
  return confirm();
}
