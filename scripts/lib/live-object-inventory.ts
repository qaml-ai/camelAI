/** Complete read-only inventory; injected fetch keeps pagination testable locally. */
export async function listLiveObjectInventory(options: {
  accountId: string; dispatchNamespace: string; app: string; token: string;
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<Array<{ className: string; objectId: string }>> {
  const fetcher = options.fetcher ?? fetch;
  const root = `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/workers/durable_objects/namespaces`;
  const read = async <T>(url: string): Promise<T> => {
    const response = await fetcher(url, { headers: { Authorization: `Bearer ${options.token}` }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Read DO inventory failed (HTTP ${response.status})`);
    const value = await response.json() as T & { success?: boolean };
    if (value.success === false) throw new Error('Read DO inventory returned an unsuccessful result');
    return value;
  };
  const namespaces: Array<{ id: string; class: string }> = [];
  for (let page = 1; ; page++) {
    const value = await read<{ result: Array<{ id: string; script: string; class: string; dispatch_namespace?: string }>; result_info: { total_count: number; per_page: number } }>(`${root}?per_page=100&page=${page}`);
    if (!Array.isArray(value.result) || !Number.isSafeInteger(value.result_info?.total_count) || !Number.isSafeInteger(value.result_info?.per_page) || value.result_info.per_page <= 0) throw new Error('Incomplete DO namespace inventory');
    namespaces.push(...value.result.filter(ns => ns.script === options.app && ns.dispatch_namespace === options.dispatchNamespace));
    if (page * value.result_info.per_page >= value.result_info.total_count) break;
    if (!value.result.length) throw new Error('DO namespace inventory ended before its declared total');
  }
  const inventory: Array<{ className: string; objectId: string }> = [];
  for (const namespace of namespaces) {
    let cursor = '';
    const seen = new Set<string>();
    for (;;) {
      const value = await read<{ result: Array<{ id: string; hasStoredData?: boolean }>; result_info?: { cursor?: string } }>(`${root}/${encodeURIComponent(namespace.id)}/objects?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (!Array.isArray(value.result)) throw new Error('Incomplete DO object inventory');
      for (const object of value.result) {
        if (object.hasStoredData === false) continue;
        if (!/^[0-9a-f]{64}$/i.test(object.id)) throw new Error('Invalid persisted DO identity');
        inventory.push({ className: namespace.class, objectId: object.id.toLowerCase() });
      }
      cursor = value.result_info?.cursor ?? '';
      if (!cursor) break;
      if (!value.result.length || seen.has(cursor)) throw new Error('DO object inventory cursor did not advance');
      seen.add(cursor);
    }
  }
  return inventory.sort((a, b) => a.className.localeCompare(b.className) || a.objectId.localeCompare(b.objectId));
}
