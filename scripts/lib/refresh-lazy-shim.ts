import { buildWfpExportShimSource } from '../../workers/dispatcher/src/dynamic/export-shim';

export class ShimRefreshError extends Error {
  constructor(readonly errorCode: 'SHIM_NOT_GENERATED' | 'SHIM_SETTINGS_INVALID' | 'SHIM_KEY_MISSING', message: string) {
    super(message);
    this.name = 'ShimRefreshError';
  }
}

function assertGeneratedShim(source: string): void {
  // These markers predate every installed shim. Constant/class body formatting
  // is not a version check: early generators had no SECRET_NAMES at all.
  if (
    !/\bclass\s+ChiridionExportShimDO\s+extends\s+DurableObject\b/.test(source) ||
    !/["']__chiridion_migration_frozen["']/.test(source) ||
    !source.includes('/__migrate/freeze') || !source.includes('/__migrate/export-sql') ||
    !/\bexport\s+default\b/.test(source)
  ) {
    throw new ShimRefreshError('SHIM_NOT_GENERATED', 'Refusing to replace a script that is not a Chiridion-generated export shim');
  }
}

function installedDiscoveryUrl(source: string): string | undefined {
  // Optional configuration only. Never evaluate installed code or require its
  // layout to match a generator revision; callers supply a trusted fallback.
  const match = /\bconst\s+DISCOVERY_WEBHOOK_URL\s*=\s*("(?:[^"\\]|\\.)*")\s*;/.exec(source);
  if (!match) return undefined;
  try { return JSON.parse(match[1]!) as string; } catch { return undefined; }
}

function exportedClassNames(source: string): string[] {
  return [...new Set([...source.matchAll(/\bexport\s+class\s+([$A-Z_a-z][$\w]*)\b/g)].map((match) => match[1]!))];
}

interface ExistingNamespace {
  id: string;
  script: string;
  class: string;
  dispatch_namespace?: string;
}

function isLocalBinding(binding: Record<string, unknown>, script?: string, namespace?: string): boolean {
  return (!binding.script_name || binding.script_name === script) &&
    (!namespace || !binding.dispatch_namespace || binding.dispatch_namespace === namespace);
}

/** Restore access to retained classes only after locating their existing namespace. */
async function restoreUnboundClassBindings(
  source: string,
  bindings: Array<Record<string, unknown>>,
  input: { accountId: string; namespace: string; script: string; fetcher: typeof fetch },
  headers: Record<string, string>,
): Promise<Array<Record<string, unknown>>> {
  const boundClasses = new Set(bindings.filter((binding) =>
    binding.type === 'durable_object_namespace' && isLocalBinding(binding, input.script, input.namespace),
  ).map((binding) => binding.class_name));
  const unbound = exportedClassNames(source).filter((className) => !boundClasses.has(className));
  if (unbound.length === 0) return bindings;

  const namespaces: ExistingNamespace[] = [];
  const perPage = 100;
  let pageSize: number | undefined;
  let totalCount: number | undefined;
  for (let page = 1; ; page += 1) {
    const response = await input.fetcher(
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(input.accountId)}/workers/durable_objects/namespaces?per_page=${perPage}&page=${page}`,
      { headers },
    );
    if (!response.ok) throw new ShimRefreshError('SHIM_SETTINGS_INVALID', 'Existing export shim namespaces could not be verified');
    const payload = await response.json() as {
      success?: boolean;
      result?: ExistingNamespace[];
      result_info?: { total_count?: number; per_page?: number; page?: number };
    };
    if (payload.success === false || !Array.isArray(payload.result)) {
      throw new ShimRefreshError('SHIM_SETTINGS_INVALID', 'Existing export shim namespace metadata is incomplete');
    }
    const info = payload.result_info;
    const size = info?.per_page ?? perPage;
    const total = info?.total_count;
    const knownTotal = total ?? totalCount;
    const invalidPage = !Number.isSafeInteger(size) || size < 1 ||
      (info?.page !== undefined && info.page !== page) ||
      (pageSize !== undefined && pageSize !== size) || payload.result.length > size;
    const invalidTotal = knownTotal !== undefined && (!Number.isSafeInteger(knownTotal) || knownTotal < 0 ||
      (total !== undefined && totalCount !== undefined && totalCount !== total) || (page - 1) * size + payload.result.length > knownTotal);
    const invalidRow = payload.result.some((ns) => !ns || typeof ns.id !== 'string' ||
      typeof ns.script !== 'string' || typeof ns.class !== 'string' ||
      (ns.dispatch_namespace !== undefined && typeof ns.dispatch_namespace !== 'string'));
    if (invalidPage || invalidTotal || invalidRow) {
      throw new ShimRefreshError('SHIM_SETTINGS_INVALID', 'Existing export shim namespace pagination is inconsistent');
    }
    pageSize = size;
    totalCount = total ?? totalCount;
    namespaces.push(...payload.result);
    if (totalCount !== undefined) {
      if ((page - 1) * size + payload.result.length === totalCount) break;
      if (payload.result.length !== size) {
        throw new ShimRefreshError('SHIM_SETTINGS_INVALID', 'Existing export shim namespace enumeration is incomplete');
      }
    } else if (payload.result.length < size) break;
  }

  const occupiedNames = new Set(bindings.map((binding) => binding.name));
  const restored = [...bindings];
  for (const className of unbound) {
    const matches = namespaces.filter((ns) => ns.script === input.script &&
      ns.dispatch_namespace === input.namespace && ns.class === className);
    if (matches.length !== 1 || !/^[0-9a-f]{32}$/i.test(matches[0]!.id)) {
      // Never guess a namespace, mint one, or mark an inaccessible class empty.
      throw new ShimRefreshError('SHIM_SETTINGS_INVALID', 'Retained export shim class has no unique verified namespace');
    }
    const baseName = `__CHIRIDION_MIGRATION_${className}`;
    let name = baseName;
    for (let suffix = 1; occupiedNames.has(name); suffix += 1) name = `${baseName}_${suffix}`;
    occupiedNames.add(name);
    restored.push({ type: 'durable_object_namespace', name, class_name: className, namespace_id: matches[0]!.id });
  }
  return restored;
}

interface RegenerateShimOptions {
  hmacSecret: string;
  bindings: Array<Record<string, unknown>>;
  script?: string;
  namespace?: string;
  discoveryWebhookUrl?: string;
}

/** Historical name retained: always generate fresh code from installed metadata. */
export function addLazyShimIdentityResolver(source: string, options: RegenerateShimOptions): string {
  assertGeneratedShim(source);
  const hmacSecret = options.hmacSecret.trim();
  if (!hmacSecret) throw new ShimRefreshError('SHIM_KEY_MISSING', 'Current migration HMAC secret is required');

  // The API metadata is authoritative. Do not recover bindings, secret names or
  // the signing key from constants in the older generated source.
  const bindingMap: Record<string, string> = Object.create(null);
  const addressabilityBindings: Record<string, string> = Object.create(null);
  const secretNames: string[] = [];
  for (const binding of options.bindings) {
    if (binding.type === 'secret_text' || binding.type === 'secret_key') {
      if (typeof binding.name === 'string') secretNames.push(binding.name);
    }
    if (binding.type !== 'durable_object_namespace') continue;
    if (typeof binding.name !== 'string') {
      throw new ShimRefreshError('SHIM_SETTINGS_INVALID', 'Installed export shim namespace metadata is incomplete');
    }
    // External bindings cannot be exported as local classes, but still prove
    // that a stale class/namespace association may hold reachable source data.
    addressabilityBindings[binding.name] = typeof binding.namespace_id === 'string' ? binding.namespace_id : '';
    if (!isLocalBinding(binding, options.script, options.namespace)) continue;
    if (typeof binding.name !== 'string' || typeof binding.class_name !== 'string') {
      throw new ShimRefreshError('SHIM_SETTINGS_INVALID', 'Installed export shim namespace metadata is incomplete');
    }
    bindingMap[binding.name] = binding.class_name;
  }

  // CF can require historical unbound classes to remain exported. Keep them even
  // when their old static field/body has a different shape; no old code is run.
  const classNames = exportedClassNames(source);
  classNames.push(...Object.values(bindingMap));
  return buildWfpExportShimSource({
    classNames,
    bindingMap,
    addressabilityBindings,
    hmacSecret,
    secretNames: [...new Set(secretNames)],
    discoveryWebhookUrl: installedDiscoveryUrl(source) ?? options.discoveryWebhookUrl ?? '',
  });
}

interface ShimSettings {
  bindings?: Array<Record<string, unknown>>;
  compatibility_date?: string;
  compatibility_flags?: string[];
}

/** No calls occur until invoked by the real-run operator; dry runs never use this. */
export async function refreshLazyShim(input: {
  apiToken: string;
  /** The current dispatcher key; refresh old inline keys without printing them. */
  hmacSecret: string;
  /** Trusted environment/script URL if an older source cannot supply its literal. */
  discoveryWebhookUrl?: string;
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
  const modules = new FormData();
  let original: string | undefined;
  if ((content.headers.get('Content-Type') ?? '').includes('multipart/form-data')) {
    const form = await content.formData();
    for (const [name, value] of form.entries()) {
      if (name.replace(/^\.\//, '') === mainModule) {
        original = typeof value === 'string' ? value : await value.text();
      } else if (name !== 'metadata') {
        modules.append(name, value);
      }
    }
  } else {
    original = await content.text();
  }
  if (original === undefined) throw new Error('Installed WfP export shim module is missing');
  assertGeneratedShim(original);

  const response = await input.fetcher(`${root}/settings`, { headers });
  if (!response.ok) throw new Error(`Read installed WfP shim settings failed (${response.status})`);
  const payload = await response.json() as { success?: boolean; result?: ShimSettings };
  if (payload.success === false || !payload.result || !Array.isArray(payload.result.bindings)) {
    throw new ShimRefreshError('SHIM_SETTINGS_INVALID', 'Installed WfP shim settings are incomplete');
  }
  const settings = payload.result;
  const bindings = await restoreUnboundClassBindings(original, settings.bindings!, input, headers);
  const updated = addLazyShimIdentityResolver(original, {
    hmacSecret: input.hmacSecret,
    bindings,
    script: input.script,
    namespace: input.namespace,
    discoveryWebhookUrl: input.discoveryWebhookUrl,
  });
  if (updated === original) return 'already_current';
  // Keep every installed binding and retained class. Added bindings point only to
  // verified existing namespaces; there are no namespace migrations or deletions.
  const metadata = {
    main_module: mainModule,
    compatibility_date: settings.compatibility_date || '2026-07-13',
    compatibility_flags: settings.compatibility_flags ?? ['nodejs_compat'],
    bindings: bindings.filter((binding) => binding.type !== 'secret_text' && binding.type !== 'secret_key'),
    keep_bindings: ['secret_text', 'secret_key'],
    keep_assets: true,
  };
  modules.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  modules.append(mainModule, new Blob([updated], { type: 'application/javascript+module' }), mainModule);
  const uploaded = await input.fetcher(root, { method: 'PUT', headers, body: modules });
  if (!uploaded.ok) throw new Error(`Refresh installed WfP shim failed (${uploaded.status})`);
  return 'refreshed';
}
