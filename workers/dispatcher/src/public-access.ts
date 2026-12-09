import {
  APP_PUBLIC_ACCESS_CLOCK_SKEW_MS,
  APP_PUBLIC_ACCESS_EARLY_REFRESH_MS,
  APP_PUBLIC_ACCESS_RPC_TIMEOUT_MS,
  APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS,
} from '../../main/src/app-public-access';
import { bytesToBase64 } from '../../main/src/base64-codec';
import type { OrgDO } from '../../main/src/identity/org-do';
import { recordObservabilityEvent } from '../../main/src/observability';
import { base64urlDecode } from '../../main/src/signed-session';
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

function defaultCache(): Cache | null {
  try {
    return caches.default;
  } catch {
    return null;
  }
}

function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  );
}

function signedBytes({ app, org, instance, public: isPublic, checkedAt }: Confirmation) {
  return new TextEncoder().encode(`camelai-app-public-access.v1.${app}\n${org}\n${instance}\n${isPublic ? 'public' : 'private'}\n${checkedAt}`);
}

/** A signed entry is about 250 bytes; anything far larger was not written by a dispatcher. */
const MAX_CONFIRMATION_BYTES = 2048;

async function readCappedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_CONFIRMATION_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readConfirmation(
  cache: Cache, url: string, secret: string, app: string, org: string, instance: string, now: () => number,
): Promise<Confirmation | null> {
  try {
    const response = await cache.match(url);
    if (!response) return null;
    // App code may be able to write this zone's cache (see app-agent-tool-verifier.ts), so an
    // entry counts only when a dispatcher signed it, and an oversized one is never parsed.
    const text = await readCappedText(response);
    if (text === null) return null;
    const entry = JSON.parse(text) as Confirmation & { sig: string };
    if (entry?.v !== 1 || entry.app !== app || entry.org !== org || entry.instance !== instance || typeof entry.public !== 'boolean'
      || !Number.isFinite(entry.checkedAt) || typeof entry.sig !== 'string' || !/^[\w-]{43}$/.test(entry.sig)) {
      return null;
    }
    const valid = await crypto.subtle.verify('HMAC', await signingKey(secret), base64urlDecode(entry.sig), signedBytes(entry));
    const age = now() - entry.checkedAt;
    return valid && age < APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS && age >= -APP_PUBLIC_ACCESS_CLOCK_SKEW_MS
      ? entry : null;
  } catch {
    return null;
  }
}

async function storeConfirmation(cache: Cache, url: string, secret: string, entry: Confirmation): Promise<void> {
  const signature = await crypto.subtle.sign('HMAC', await signingKey(secret), signedBytes(entry));
  const sig = bytesToBase64(new Uint8Array(signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await cache.put(url, Response.json({ ...entry, sig }, {
    headers: { 'Cache-Control': `max-age=${Math.ceil(APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS / 1000)}` },
  }));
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

export async function resolveAppPublicAccess(
  env: PublicAccessEnv,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  { dispatchScriptName, scriptName, accessInfo }: {
    dispatchScriptName: string;
    scriptName: string;
    accessInfo: Pick<WorkerAccessInfo, 'org_id' | 'org_slug' | 'is_public' | 'app_instance_id'>;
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
  if (typeof accessInfo.org_slug === 'string' && accessInfo.org_slug.length > 0) {
    const suffix = `--${accessInfo.org_slug}`;
    if (!dispatchScriptName.endsWith(suffix) || dispatchScriptName.length === suffix.length) {
      record('name_mismatch');
      return 'private';
    }
    scriptName = dispatchScriptName.slice(0, -suffix.length);
  }

  const secret = env.TOKEN_SIGNING_SECRET?.trim();
  const cache = secret ? (options.cache === undefined ? defaultCache() : options.cache) : null;
  const url = `https://chiridion-app-public-access.internal/v1/${encodeURIComponent(dispatchScriptName)}`;
  const instance = accessInfo.app_instance_id ?? null;
  const key = JSON.stringify([org, dispatchScriptName]);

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

      if (cache && secret) {
        const put = storeConfirmation(cache, url, secret, {
          v: 1, app: dispatchScriptName, org, public: isPublic, instance: result.instance ?? '', checkedAt,
        }).catch(() => { /* A later request can confirm with OrgDO. */ });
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

  if (cache && secret) {
    const cached = await readConfirmation(cache, url, secret, dispatchScriptName, org, instance ?? '', now);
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
