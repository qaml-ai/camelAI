/**
 * Read-only compatibility for completed imports whose WfP idFromName mapping
 * was never persisted. The installed shim computes an ID without constructing
 * or waking the source Durable Object. No tenant request or data is forwarded.
 */
export interface PersistedNameLookupEnv {
  R2_BUCKET?: R2Bucket;
  MIGRATION_HMAC_SECRET?: string;
  TOKEN_SIGNING_SECRET?: string;
  DISPATCHER?: { get(name: string): { fetch(request: Request): Promise<Response> } };
}

export async function hasPersistedNameLookupMarker(env: PersistedNameLookupEnv, appId: string): Promise<boolean> {
  if (!env.R2_BUCKET) return false;
  return (await env.R2_BUCKET.get(`dynamic-bundles/${encodeURIComponent(appId)}/hex-routing.json`)) !== null;
}

export async function lookupImportedNameHex(
  env: PersistedNameLookupEnv,
  appId: string,
  className: string,
  objectId: string,
): Promise<string> {
  const secret = env.MIGRATION_HMAC_SECRET?.trim() || env.TOKEN_SIGNING_SECRET?.trim();
  if (!env.DISPATCHER || !secret) throw new Error('Imported app name lookup is not configured');
  const path = '/__migrate/resolve-id';
  const timestamp = Date.now();
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}:${path}`)));
  const url = new URL(`https://migrate.internal${path}`);
  url.searchParams.set('className', className);
  url.searchParams.set('objectId', objectId);
  const response = await env.DISPATCHER.get(appId).fetch(new Request(url, {
    method: 'GET',
    signal: AbortSignal.timeout(10_000),
    headers: {
      'x-chiridion-migration-ts': String(timestamp),
      'x-chiridion-migration-sig': [...signature].map((value) => value.toString(16).padStart(2, '0')).join(''),
    },
  }));
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Imported app name lookup failed (HTTP ${response.status})`);
  }
  const result = await response.json() as { ok?: boolean; hexId?: unknown };
  if (result.ok !== true || typeof result.hexId !== 'string' || !/^[0-9a-f]{64}$/i.test(result.hexId)) {
    throw new Error('Imported app name lookup returned an invalid object ID');
  }
  return result.hexId.toLowerCase();
}
