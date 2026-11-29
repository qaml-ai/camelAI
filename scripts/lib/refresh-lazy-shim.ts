import { buildWfpExportShimSource } from '../../workers/dispatcher/src/dynamic/export-shim';

function installedConstant(source: string, name: string): unknown {
  const matches = [...source.matchAll(new RegExp(`^const ${name} = (.+);$`, 'gm'))];
  if (matches.length !== 1) throw new Error('Installed export shim has an unrecognized constant layout');
  try {
    return JSON.parse(matches[0]![1]!);
  } catch {
    // Never evaluate source or include its potentially secret contents in an error.
    throw new Error('Installed export shim has a non-JSON configuration constant');
  }
}

/**
 * Historical API name retained for callers. Refresh the entire generated shim,
 * not just resolve-id: its presence says nothing about freeze implementation or
 * which HMAC key the installed source contains.
 */
export function addLazyShimIdentityResolver(source: string, hmacSecret?: string): string {
  if (
    !source.includes('class ChiridionExportShimDO extends DurableObject') ||
    !source.includes('const FROZEN_KEY = "__chiridion_migration_frozen";') ||
    !source.includes('const BINDING_MAP = ') ||
    !source.includes('export default {')
  ) {
    throw new Error('Refusing to update a WfP script that is not the installed export shim');
  }
  const embeddedSecret = installedConstant(source, 'HMAC_SECRET');
  const bindingMap = installedConstant(source, 'BINDING_MAP');
  const secretNames = installedConstant(source, 'SECRET_NAMES');
  const discoveryWebhookUrl = installedConstant(source, 'DISCOVERY_WEBHOOK_URL');
  if (typeof embeddedSecret !== 'string' ||
      typeof discoveryWebhookUrl !== 'string' ||
      !Array.isArray(secretNames) || secretNames.some((name) => typeof name !== 'string') ||
      !bindingMap || typeof bindingMap !== 'object' || Array.isArray(bindingMap) ||
      Object.values(bindingMap).some((name) => typeof name !== 'string')) {
    throw new Error('Installed export shim configuration has an unexpected shape');
  }
  const declarations = [...source.matchAll(/^export class ([$A-Z_a-z][$\w]*) extends ChiridionExportShimDO \{\r?\n  static __shimClassName = ("(?:[^"\\]|\\.)*");\r?\n\}/gm)];
  const classNames = declarations.map((match) => {
    let declaredName: unknown;
    try { declaredName = JSON.parse(match[2]!); } catch { /* Rejected below. */ }
    if (declaredName !== match[1]) throw new Error('Installed export shim class identity is inconsistent');
    return match[1]!;
  });
  if (classNames.length !== (source.match(/^export class /gm) ?? []).length ||
      new Set(classNames).size !== classNames.length ||
      Object.values(bindingMap).some((name) => !classNames.includes(name as string))) {
    throw new Error('Installed export shim has an unrecognized class declaration');
  }
  const expectedSecret = hmacSecret === undefined ? embeddedSecret : hmacSecret.trim();
  if (hmacSecret !== undefined && !expectedSecret) throw new Error('Migration HMAC secret is empty');
  return buildWfpExportShimSource({
    classNames,
    bindingMap: bindingMap as Record<string, string>,
    hmacSecret: expectedSecret,
    secretNames,
    discoveryWebhookUrl,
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
  hmacSecret?: string;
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
  const updated = addLazyShimIdentityResolver(original, input.hmacSecret);
  if (updated === original) return 'already_current';

  const response = await input.fetcher(`${root}/settings`, { headers });
  if (!response.ok) throw new Error(`Read installed WfP shim settings failed (${response.status})`);
  const payload = await response.json() as { success?: boolean; result?: ShimSettings };
  if (payload.success === false || !payload.result || !Array.isArray(payload.result.bindings)) {
    throw new Error('Installed WfP shim settings are incomplete');
  }
  const settings = payload.result;
  // Do not regenerate from the user bundle or change namespace bindings. Keep
  // the installed class exports and application secret bindings, with no migrations
  // or deletions. Only the inline migration key is aligned above when supplied.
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
