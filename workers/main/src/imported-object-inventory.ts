import type { Env } from './types';
import { appStorageInstanceId, type DynamicWorkerRegistryFields } from './dynamic-worker-registry';
import { PlatformEdgeCache } from './platform-edge-cache';

const OBJECT_ID = /^[0-9a-f]{64}$/i;
const PAGE_SIZE = 10_000;

function canonicalId(id: unknown): string {
  if (typeof id !== 'string' || !OBJECT_ID.test(id)) throw new Error('Invalid imported object ID');
  return id.toLowerCase();
}

interface InventoryResponse {
  success: boolean;
  errors: unknown[];
  result: unknown;
  result_info?: { count?: number; total_count?: number; total_pages?: number; cursor?: string };
}

/**
 * The retained WfP namespaces are read-only after cutover. Use the same namespace
 * inventory as the importer, but reject ANY listed ID, even hasStoredData=false.
 * The installed shim's verify-counts omits some SQLite tables and wakes the DO.
 * Reading script settings and object IDs never invokes a source object or touches its alarm.
 */
export async function isImportedObjectAbsent(
  env: Env, appId: string, className: string, hexId: string,
): Promise<boolean> {
  const { CF_ACCOUNT_ID: account, CF_DISPATCH_NAMESPACE: dispatch, CF_API_TOKEN: token } = env;
  if (!account || !dispatch || !token || !/^[\w-]+$/.test(appId) || !className) {
    throw new Error('Imported object inventory is not configured or identity is invalid');
  }
  const target = canonicalId(hexId);
  const raw = await env.APP_KV.get(`script:${appId}`);
  const registry: DynamicWorkerRegistryFields | null = raw ? JSON.parse(raw) : null;
  if (registry?.runtime_mode !== 'dynamic' || appStorageInstanceId(registry)) {
    throw new Error('Imported app cutover is not confirmed');
  }

  // Share a complete small inventory across new names for one API rate-limit
  // window. Never cache script settings, credentials, or partial inventories.
  const cache = await PlatformEdgeCache.open(env.TOKEN_SIGNING_SECRET);
  const url = await cache?.url('imported_objects', JSON.stringify([account, dispatch, appId, className]));
  if (cache && url) {
    const cached = await cache.matchSigned(url);
    if (cached.status === 'hit') {
      const ids: unknown = JSON.parse(cached.text);
      if (!Array.isArray(ids)) throw new Error('Invalid cached imported object inventory');
      return !ids.some(id => canonicalId(id) === target);
    }
  }

  const signal = AbortSignal.timeout(10_000);
  async function read(path: string): Promise<InventoryResponse> {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/${path}`, {
      headers: { Authorization: `Bearer ${token}` }, signal, redirect: 'manual',
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Imported object inventory unavailable (HTTP ${response.status})`);
    }
    const data = await response.json<InventoryResponse>();
    if (data?.success !== true || !Array.isArray(data.errors) || data.errors.length) {
      throw new Error('Invalid imported object inventory response');
    }
    return data;
  }

  const settings = await read(`dispatch/namespaces/${encodeURIComponent(dispatch)}/scripts/${appId}/settings`);
  const { bindings } = settings.result as { bindings?: Record<string, unknown>[] };
  if (!Array.isArray(bindings)) throw new Error('Missing imported object bindings');
  const namespaces = new Set<string>();
  for (const binding of bindings) {
    if (binding.type !== 'durable_object_namespace') continue;
    if (typeof binding.class_name !== 'string' || !binding.class_name) throw new Error('Missing imported object class');
    if (binding.class_name !== className) continue;
    const id = binding.namespace_id;
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/i.test(id) ||
        (binding.script_name != null && binding.script_name !== appId) ||
        (binding.dispatch_namespace != null && binding.dispatch_namespace !== dispatch)) {
      throw new Error('Invalid imported object namespace');
    }
    namespaces.add(id);
  }
  if (namespaces.size !== 1) throw new Error('Missing or ambiguous imported object namespace');
  const [namespace] = namespaces;
  const cursors = new Set<string>();
  let cursor = '';
  let seen = 0;
  let total: number | undefined;
  let pages: number | undefined;
  do {
    const query = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const { result, result_info: info } = await read(`durable_objects/namespaces/${namespace}/objects?limit=${PAGE_SIZE}${query}`);
    if (!Array.isArray(result) || !info || info.count !== result.length || result.length > PAGE_SIZE ||
        (info.cursor !== undefined && (typeof info.cursor !== 'string' || cursors.has(info.cursor)))) {
      throw new Error('Invalid imported object inventory page');
    }
    total ??= info.total_count;
    pages ??= info.total_pages;
    if ((info.total_count !== undefined && info.total_count !== total) ||
        (info.total_pages !== undefined && info.total_pages !== pages)) {
      throw new Error('Imported object inventory changed during lookup');
    }
    const ids = result.map(row => canonicalId(row?.id));
    seen += result.length;
    cursor = info.cursor ?? '';
    if (!cursor && ((total !== undefined && seen !== total) ||
        (pages !== undefined && cursors.size + 1 !== pages) ||
        (result.length === PAGE_SIZE && total === undefined))) {
      throw new Error('Incomplete imported object inventory');
    }
    if (cache && url && !cursor && !cursors.size) {
      await cache.putSigned(url, JSON.stringify(ids), { 'Cache-Control': 'public, max-age=300' });
    }
    if (ids.includes(target)) return false;
    cursors.add(cursor);
  } while (cursor);
  return true;
}
