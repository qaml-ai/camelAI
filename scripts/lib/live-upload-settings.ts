import type { DynamicWorkerBundleRecord } from '../../workers/main/src/dynamic-worker-registry';

export const LIVE_ENTRY = '__chiridion_live_entry.js';
export const AUTHORITY_BINDING = '__CHIRIDION_AUTHORITY';
export type WfpSettings = Record<string, unknown> & { bindings?: Array<Record<string, unknown>>; compatibility_date?: string; compatibility_flags?: string[] };
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
function customerBindings(settings: WfpSettings) {
  return (settings.bindings ?? []).filter(b => b.name !== AUTHORITY_BINDING && b.type !== 'secret_text' && b.type !== 'secret_key').sort((a, b) => String(a.name).localeCompare(String(b.name)));
}
export function assertLiveSettings(bundle: DynamicWorkerBundleRecord, settings: WfpSettings): void {
  if (settings.compatibility_date !== bundle.compatibilityDate || canonical([...(settings.compatibility_flags ?? [])].sort()) !== canonical([...bundle.compatibilityFlags].sort()) || canonical(customerBindings(settings)) !== canonical(customerBindings({ bindings: bundle.bindings }))) {
    throw new Error('Current WfP bindings or compatibility settings differ from the saved bundle');
  }
}
/** Carry every returned setting. Unknown fields fail closed rather than silently
 * disappearing from a code upload. Never replay historical DO migrations. */
export function uploadMetadata(settings: WfpSettings, mainModule: string, service?: string): Record<string, unknown> {
  const supported = new Set(['bindings', 'compatibility_date', 'compatibility_flags', 'cache_options', 'limits', 'logpush', 'observability', 'placement', 'tail_consumers', 'streaming_tail_consumers', 'usage_model', 'tags', 'assets', 'annotations', 'keep_assets', 'keep_bindings', 'main_module', 'body_part', 'migrations']);
  for (const key of Object.keys(settings)) if (!supported.has(key)) throw new Error(`Unsupported WfP upload setting ${key}; refusing lossy code update`);
  const result: WfpSettings & { bindings: Array<Record<string, unknown>> } = { ...settings, main_module: mainModule, bindings: customerBindings(settings), keep_bindings: ['secret_text', 'secret_key'], keep_assets: true };
  delete result['migrations' as keyof typeof result];
  delete result['body_part' as keyof typeof result];
  // Keep asset routing settings as well as blobs; only the one-use upload JWT
  // is omitted when reusing the already attached asset upload.
  if (result.assets && typeof result.assets === 'object' && !Array.isArray(result.assets)) {
    const assetSettings = Object.fromEntries(Object.entries(result.assets).filter(([key]) => key !== 'jwt'));
    if (Object.keys(assetSettings).length) result.assets = assetSettings;
    else delete result.assets;
  }
  if (service) result.bindings.push({ type: 'service', name: AUTHORITY_BINDING, service, entrypoint: 'LiveMigrationAuthority' });
  return result;
}
export function assertSettingsPreserved(before: WfpSettings, after: WfpSettings): void {
  const normalize = (value: WfpSettings) => {
    const result: WfpSettings = {...value, bindings: customerBindings(value)};
    // The wrapper deliberately changes the entry module. Historical migration
    // declarations and one-use asset upload tokens do not describe live settings.
    for (const key of ['main_module', 'body_part', 'migrations']) delete result[key as keyof typeof result];
    if (result.assets && typeof result.assets === 'object' && !Array.isArray(result.assets)) {
      const settings = Object.fromEntries(Object.entries(result.assets as Record<string, unknown>).filter(([key]) => key !== 'jwt'));
      if (Object.keys(settings).length) result.assets = settings;
      else delete result.assets;
    }
    return result;
  };
  if (canonical(normalize(before)) !== canonical(normalize(after))) throw new Error('WfP settings changed across wrapper upload; refusing to start or fence');
}
export function liveUploadForm(bundle: DynamicWorkerBundleRecord, source: string | null, settings: WfpSettings, service?: string): FormData {
  if (bundle.modules[LIVE_ENTRY]) throw new Error('Live wrapper module name already exists');
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(uploadMetadata(settings, source === null ? bundle.mainModule : LIVE_ENTRY, source === null ? undefined : service))], { type: 'application/json' }));
  const modules = source === null ? bundle.modules : { ...bundle.modules, [LIVE_ENTRY]: { name: LIVE_ENTRY, type: 'js', content: source } };
  for (const [name, mod] of Object.entries(modules)) {
    const binary = mod.type === 'wasm' || mod.type === 'data';
    const mime = mod.type === 'wasm' ? 'application/wasm' : mod.type === 'data' ? 'application/octet-stream' : mod.type === 'text' ? 'text/plain' : mod.type === 'json' ? 'application/json' : 'application/javascript+module';
    form.append(name, new Blob([binary ? Buffer.from(mod.content, 'base64') : mod.content], { type: mime }), name);
  }
  return form;
}
