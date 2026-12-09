import {
  APP_PUBLIC_ACCESS_CLOCK_SKEW_MS,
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

function signedBytes({ app, org, public: isPublic, checkedAt }: Confirmation) {
  return new TextEncoder().encode(`camelai-app-public-access.v1.${app}\n${org}\n${isPublic ? 'public' : 'private'}\n${checkedAt}`);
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
  cache: Cache, url: string, secret: string, app: string, org: string, now: () => number,
): Promise<boolean | null> {
  try {
    const response = await cache.match(url);
    if (!response) return null;
    // App code may be able to write this zone's cache (see app-agent-tool-verifier.ts), so an
    // entry counts only when a dispatcher signed it, and an oversized one is never parsed.
    const text = await readCappedText(response);
    if (text === null) return null;
    const entry = JSON.parse(text) as Confirmation & { sig: string };
    if (entry?.v !== 1 || entry.app !== app || entry.org !== org || typeof entry.public !== 'boolean'
      || !Number.isFinite(entry.checkedAt) || typeof entry.sig !== 'string' || !/^[\w-]{43}$/.test(entry.sig)) {
      return null;
    }
    const valid = await crypto.subtle.verify('HMAC', await signingKey(secret), base64urlDecode(entry.sig), signedBytes(entry));
    const age = now() - entry.checkedAt;
    return valid && age < APP_PUBLIC_ACCESS_CONFIRMATION_TTL_MS && age >= -APP_PUBLIC_ACCESS_CLOCK_SKEW_MS
      ? entry.public : null;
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

export async function resolveAppPublicAccess(
  env: {
    ORG?: Pick<DurableObjectNamespace<OrgDO>, 'get' | 'idFromName'>;
    TOKEN_SIGNING_SECRET?: string;
    OBSERVABILITY_EVENTS?: AnalyticsEngineDataset;
  },
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  { dispatchScriptName, scriptName, accessInfo }: {
    dispatchScriptName: string;
    scriptName: string;
    accessInfo: Pick<WorkerAccessInfo, 'org_id' | 'org_slug' | 'is_public'>;
  },
  options: { now?: () => number; cache?: Cache | null } = {},
): Promise<AppPublicAccess> {
  const now = options.now ?? Date.now;
  const start = now();
  const org = accessInfo.org_id;
  function record(status: 'unavailable' | 'name_mismatch' | 'kv_stale_public' | 'kv_stale_private', errorName?: string) {
    recordObservabilityEvent(env, {
      event: 'app_public_access_check', component: 'dispatcher', operation: 'confirm', status,
      severity: status === 'unavailable' || status === 'name_mismatch' ? 'warn' : 'info',
      orgId: org, sampleIndex: dispatchScriptName, durationMs: now() - start, errorName,
    });
  }
  if (typeof accessInfo.org_slug === 'string' && accessInfo.org_slug.length > 0
    && dispatchScriptName !== `${scriptName}--${accessInfo.org_slug}`) {
    record('name_mismatch');
    return 'private';
  }

  const secret = env.TOKEN_SIGNING_SECRET?.trim();
  const cache = secret ? (options.cache === undefined ? defaultCache() : options.cache) : null;
  const url = `https://chiridion-app-public-access.internal/v1/${encodeURIComponent(dispatchScriptName)}`;
  if (cache && secret) {
    const cached = await readConfirmation(cache, url, secret, dispatchScriptName, org, now);
    if (cached !== null) return cached ? 'public' : 'private';
  }

  // Count RPC latency against the lifetime so a delayed answer cannot extend a cached grant.
  const checkedAt = now();
  let isPublic: boolean;
  try {
    const namespace = env.ORG;
    if (!namespace) {
      record('unavailable', 'MissingOrgBinding');
      return 'unavailable';
    }
    const read = () => namespace.get(namespace.idFromName(org)).getWorkerScript(scriptName);
    let script;
    try {
      script = await read();
    } catch (error) {
      if ((error as { retryable?: unknown } | null)?.retryable !== true) throw error;
      script = await read();
    }
    isPublic = script?.is_public === true;
  } catch (error) {
    record('unavailable', error instanceof Error ? error.name : 'Error');
    return 'unavailable';
  }

  if (accessInfo.is_public === true && !isPublic) record('kv_stale_public');
  if (accessInfo.is_public === false && isPublic) record('kv_stale_private');
  if (cache && secret) {
    const put = storeConfirmation(cache, url, secret, { v: 1, app: dispatchScriptName, org, public: isPublic, checkedAt })
      .catch(() => { /* The next request can always confirm with OrgDO. */ });
    if (ctx?.waitUntil) ctx.waitUntil(put);
    else await put;
  }
  return isPublic ? 'public' : 'private';
}
