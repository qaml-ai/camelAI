import { SHIM_RESOLVE_ID_HANDLER } from '../../workers/dispatcher/src/dynamic/export-shim';

const SHIM_TAIL = '    const stub = ns.get(doId);\n    return stub.fetch(request);';

/** Upgrade only our installed shim, preserving its secret, namespaces and class exports. */
export function addLazyShimIdentityResolver(source: string): string {
  if (
    !source.includes('class ChiridionExportShimDO extends DurableObject') ||
    !source.includes('const FROZEN_KEY = "__chiridion_migration_frozen";') ||
    !source.includes('const BINDING_MAP = ') ||
    !source.includes('export default {')
  ) {
    throw new Error('Refusing to update a WfP script that is not the installed export shim');
  }
  if (source.includes(SHIM_RESOLVE_ID_HANDLER)) return source;
  if (source.includes('/__migrate/resolve-id')) {
    throw new Error('Installed shim has an unrecognized identity resolver; review it before updating');
  }
  if (source.split(SHIM_TAIL).length !== 2) {
    throw new Error('Installed export shim has an unrecognized namespace dispatch path');
  }
  return source.replace(SHIM_TAIL, SHIM_RESOLVE_ID_HANDLER + SHIM_TAIL);
}

interface ShimSettings {
  bindings?: Array<Record<string, unknown>>;
  compatibility_date?: string;
  compatibility_flags?: string[];
}

/** No calls occur until invoked by the real-run operator; dry runs never use this. */
export async function refreshLazyShim(input: {
  apiToken: string;
  accountId: string;
  namespace: string;
  script: string;
  fetcher: typeof fetch;
}): Promise<'refreshed' | 'already_current'> {
  const root = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(input.accountId)}/workers/dispatch/namespaces/${encodeURIComponent(input.namespace)}/scripts/${encodeURIComponent(input.script)}`;
  const headers = { Authorization: `Bearer ${input.apiToken}` };
  const content = await input.fetcher(`${root}/content`, { headers });
  if (!content.ok) throw new Error(`Read installed WfP shim failed (${content.status})`);
  const mainModule = (content.headers.get('cf-entrypoint') || 'index.js').replace(/^\.\//, '');
  if (mainModule !== 'export-shim.js') {
    throw new Error('Refusing to refresh WfP script: its entrypoint is not export-shim.js (possible rollback)');
  }
  const modules = new FormData();
  let original: string | undefined;
  if ((content.headers.get('Content-Type') ?? '').includes('multipart/form-data')) {
    const form = await content.formData();
    for (const [name, value] of form.entries()) {
      if (name.replace(/^\.\//, '') === mainModule) {
        original = typeof value === 'string' ? value : await value.text();
      } else {
        modules.append(name, value);
      }
    }
  } else {
    original = await content.text();
  }
  if (original === undefined) throw new Error('Installed WfP export shim module is missing');
  const updated = addLazyShimIdentityResolver(original);
  if (updated === original) return 'already_current';

  const response = await input.fetcher(`${root}/settings`, { headers });
  if (!response.ok) throw new Error(`Read installed WfP shim settings failed (${response.status})`);
  const payload = await response.json() as { success?: boolean; result?: ShimSettings };
  if (payload.success === false || !payload.result || !Array.isArray(payload.result.bindings)) {
    throw new Error('Installed WfP shim settings are incomplete');
  }
  const settings = payload.result;
  // Do not regenerate from the user bundle or change namespace bindings. Keep
  // the installed shim's exports and secrets, with no migrations or deletions.
  const metadata = {
    main_module: mainModule,
    compatibility_date: settings.compatibility_date || '2026-07-13',
    compatibility_flags: settings.compatibility_flags ?? ['nodejs_compat'],
    bindings: settings.bindings!.filter((binding) => binding.type !== 'secret_text' && binding.type !== 'secret_key'),
    keep_bindings: ['secret_text', 'secret_key'],
    keep_assets: true,
  };
  modules.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  modules.append(mainModule, new Blob([updated], { type: 'application/javascript+module' }), mainModule);
  const uploaded = await input.fetcher(root, { method: 'PUT', headers, body: modules });
  if (!uploaded.ok) throw new Error(`Refresh installed WfP shim failed (${uploaded.status})`);
  return 'refreshed';
}
