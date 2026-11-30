import { beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { addLazyShimIdentityResolver, refreshLazyShim } from '../scripts/lib/refresh-lazy-shim';
import { buildWfpExportShimSource, SHIM_RESOLVE_ID_HANDLER } from '../workers/dispatcher/src/dynamic/export-shim';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, signMigrationRequest } from '../workers/dispatcher/src/dynamic/migration-protocol';
import history from './fixtures/export-shim-history.json';

const secret = 'synthetic-shim-secret';
const hex = 'a'.repeat(64);
const bindings = [{ type: 'durable_object_namespace', name: 'STORE', class_name: 'Store', namespace_id: 'ns-id' }];
const regeneration = { hmacSecret: secret, bindings, script: 'app' };
const build = () => buildWfpExportShimSource({ classNames: ['Store'], bindingMap: { STORE: 'Store' }, addressabilityBindings: { STORE: 'ns-id' }, hmacSecret: secret });
const formText = (entry: FormDataEntryValue | null): Promise<string> => {
  if (typeof entry === 'string') return Promise.resolve(entry);
  if (!entry) throw new Error('Missing form part');
  // jsdom's File implements FileReader, but not the newer Blob.text method.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(entry);
  });
};

type Namespace = { id: string; script: string; class: string; dispatch_namespace: string };

function refreshFixture(source: string, installedBindings: Array<Record<string, unknown>> = bindings, namespaces: Namespace[] = [], namespacePageSize = 100) {
  let uploaded: FormData | undefined;
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/content')) return new Response(source, { headers: { 'cf-entrypoint': 'export-shim.js' } });
    if (url.endsWith('/settings')) return Response.json({ success: true, result: {
      bindings: installedBindings, compatibility_date: '2026-07-13', compatibility_flags: ['nodejs_compat'],
    } });
    if (new URL(url).pathname.endsWith('/workers/durable_objects/namespaces')) {
      const page = Number(new URL(url).searchParams.get('page'));
      return Response.json({ success: true, result: namespaces.slice((page - 1) * namespacePageSize, page * namespacePageSize), result_info: {
        total_count: namespaces.length, per_page: namespacePageSize, page,
      } });
    }
    expect(init?.method).toBe('PUT');
    uploaded = init?.body as FormData;
    return Response.json({ success: true });
  });
  return {
    fetcher,
    input: { apiToken: 'fixture', accountId: 'account', namespace: 'ns', script: 'app', hmacSecret: secret, fetcher },
    upload: () => {
      if (!uploaded) throw new Error('Expected one upload');
      return uploaded;
    },
  };
}

beforeEach(() => vi.stubGlobal('crypto', webcrypto));

describe('lazy shim identity resolution', () => {
  it('resolves a signed name without waking the source DO or touching its storage/alarm', async () => {
    const source = build().replace('import { DurableObject } from "cloudflare:workers";', '')
      .replaceAll('export class ', 'class ').replace('export default {', 'return {');
    const worker = new Function('DurableObject', source)(class {}) as {
      fetch(request: Request, env: unknown): Promise<Response>;
    };
    const ns = { idFromName: vi.fn(() => ({ toString: () => hex })), get: vi.fn() };
    const ts = Date.now();
    const url = 'https://shim.internal/__migrate/resolve-id?className=Store&objectId=name%3Acustomer';
    const response = await worker.fetch(new Request(url, {
      headers: {
        [MIGRATION_TS_HEADER]: String(ts),
        [MIGRATION_SIG_HEADER]: await signMigrationRequest(secret, '/__migrate/resolve-id', ts),
      },
    }), { STORE: ns });
    expect(await response.json()).toEqual({ ok: true, hexId: hex });
    expect(ns.idFromName).toHaveBeenCalledWith('customer');
    expect(ns.get).not.toHaveBeenCalled();
    const refused = await worker.fetch(new Request(url), { STORE: ns });
    expect(refused.status).toBe(403);
    expect(ns.get).not.toHaveBeenCalled();
  });

  it.each(history.fixtures)('regenerates the complete historical shim from $revision', async ({ source }) => {
    const historicalBinding = { type: 'durable_object_namespace', name: '__CHIRIDION_MIGRATION_UnusedHistoricalClass', class_name: 'UnusedHistoricalClass', namespace_id: 'e'.repeat(32) };
    const installedBindings = [...bindings, { type: 'secret_text', name: 'KEEP_SECRET' }];
    const fixture = refreshFixture(source, installedBindings, [{ id: historicalBinding.namespace_id, script: 'app', class: historicalBinding.class_name, dispatch_namespace: 'ns' }]);
    await expect(refreshLazyShim(fixture.input)).resolves.toBe('refreshed');
    const expected = buildWfpExportShimSource({ ...history.options,
      bindingMap: { ...history.options.bindingMap, [historicalBinding.name]: historicalBinding.class_name },
      addressabilityBindings: { STORE: 'ns-id', [historicalBinding.name]: historicalBinding.namespace_id }, hmacSecret: secret,
    });
    expect(await formText(fixture.upload().get('export-shim.js'))).toBe(expected);
    const metadata = JSON.parse(await formText(fixture.upload().get('metadata')));
    expect(metadata.bindings).toEqual([...bindings, historicalBinding]);
    expect(metadata.keep_bindings).toEqual(['secret_text', 'secret_key']);
    expect(metadata.keep_assets).toBe(true);
    expect(metadata).not.toHaveProperty('migrations');
    expect(addLazyShimIdentityResolver(expected, {
      ...regeneration, bindings: [...installedBindings, historicalBinding],
    })).toBe(expected);
  });

  it('regenerates an old shim and leaves an identical current shim unchanged', async () => {
    const latest = build();
    const old = latest.replace(SHIM_RESOLVE_ID_HANDLER, '');
    expect(addLazyShimIdentityResolver(old, regeneration)).toBe(latest);
    expect(addLazyShimIdentityResolver(latest, regeneration)).toBe(latest);
    const fixture = refreshFixture(latest);
    await expect(refreshLazyShim(fixture.input)).resolves.toBe('already_current');
    expect(fixture.fetcher.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    expect(fixture.fetcher.mock.calls.some(([url]) => String(url).endsWith('/settings'))).toBe(true);
    expect(fixture.fetcher.mock.calls.some(([url]) => String(url).includes('/workers/durable_objects/namespaces'))).toBe(false);
  });

  it.each(['GatewayDO', 'KpiDO', 'VoiceRoom'])('restores the existing unbound %s namespace without changing its identity', async (className) => {
    const source = buildWfpExportShimSource({ classNames: ['Store', className], bindingMap: { STORE: 'Store' }, hmacSecret: secret });
    const namespaceId = 'b'.repeat(32);
    const fixture = refreshFixture(source, [...bindings, { type: 'secret_text', name: 'KEEP_SECRET' }], [
      { id: 'c'.repeat(32), script: 'another-app', class: className, dispatch_namespace: 'ns' },
      { id: 'd'.repeat(32), script: 'app', class: className, dispatch_namespace: 'another-namespace' },
      { id: namespaceId, script: 'app', class: className, dispatch_namespace: 'ns' },
    ]);
    await expect(refreshLazyShim(fixture.input)).resolves.toBe('refreshed');
    const restoredBinding = { type: 'durable_object_namespace', name: `__CHIRIDION_MIGRATION_${className}`, class_name: className, namespace_id: namespaceId };
    const metadata = JSON.parse(await formText(fixture.upload().get('metadata')));
    expect(metadata.bindings).toEqual([...bindings, restoredBinding]);
    expect(metadata.keep_bindings).toEqual(['secret_text', 'secret_key']);
    expect(metadata.keep_assets).toBe(true);
    expect(metadata).not.toHaveProperty('migrations');
    const generated = await formText(fixture.upload().get('export-shim.js'));
    expect(generated).toContain(`export class ${className}`);
    expect(generated).toContain(`"${restoredBinding.name}":"${className}"`);
    expect(generated).toContain(`"${restoredBinding.name}":"${namespaceId}"`);

    // Execute the generated route: the old hex is checked in the recovered
    // namespace, and a read-only identity probe never constructs its object.
    const worker = new Function('DurableObject', generated.replace('import { DurableObject } from "cloudflare:workers";', '')
      .replaceAll('export class ', 'class ').replace('export default {', 'return {'))(class {}) as {
      fetch(request: Request, env: unknown): Promise<Response>;
    };
    const ns = { idFromString: vi.fn(() => ({ toString: () => hex })), get: vi.fn() };
    const ts = Date.now();
    const url = new URL('https://shim.internal/__migrate/resolve-id');
    url.searchParams.set('className', className);
    url.searchParams.set('objectId', hex);
    const response = await worker.fetch(new Request(url, { headers: {
      [MIGRATION_TS_HEADER]: String(ts),
      [MIGRATION_SIG_HEADER]: await signMigrationRequest(secret, '/__migrate/resolve-id', ts),
    } }), { [restoredBinding.name]: ns });
    expect(await response.json()).toEqual({ ok: true, hexId: hex });
    expect(ns.idFromString).toHaveBeenCalledWith(hex);
    expect(ns.get).not.toHaveBeenCalled();

    // The binding persists in settings, so later refreshes are idempotent and
    // need no namespace enumeration or new binding.
    const retry = refreshFixture(generated, [...bindings, restoredBinding, { type: 'secret_text', name: 'KEEP_SECRET' }]);
    await expect(refreshLazyShim(retry.input)).resolves.toBe('already_current');
    expect(retry.fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  it('paginates namespace discovery and avoids collisions with any installed binding name', async () => {
    const source = buildWfpExportShimSource({ classNames: ['Store', 'OldStore'], bindingMap: { STORE: 'Store' }, hmacSecret: secret });
    const installed = [...bindings, { type: 'plain_text', name: '__CHIRIDION_MIGRATION_OldStore', text: 'keep-value' }];
    const namespaces = Array.from({ length: 100 }, (_, i) => ({
      id: i.toString(16).padStart(32, '0'), script: 'other', class: 'OldStore', dispatch_namespace: 'ns',
    }));
    namespaces.push({ id: 'e'.repeat(32), script: 'app', class: 'OldStore', dispatch_namespace: 'ns' });
    const fixture = refreshFixture(source, installed, namespaces);
    await refreshLazyShim(fixture.input);
    expect(JSON.parse(await formText(fixture.upload().get('metadata'))).bindings).toEqual([...installed, {
      type: 'durable_object_namespace', name: '__CHIRIDION_MIGRATION_OldStore_1', class_name: 'OldStore', namespace_id: 'e'.repeat(32),
    }]);
    expect(fixture.fetcher.mock.calls.filter(([url]) => String(url).includes('/workers/durable_objects/namespaces'))).toHaveLength(2);
  });

  it('honors a smaller page size reported by the namespace API', async () => {
    const source = buildWfpExportShimSource({ classNames: ['Store', 'OldStore'], bindingMap: { STORE: 'Store' }, hmacSecret: secret });
    const fixture = refreshFixture(source, bindings, [
      { id: 'd'.repeat(32), script: 'other', class: 'OldStore', dispatch_namespace: 'ns' },
      { id: 'e'.repeat(32), script: 'app', class: 'OldStore', dispatch_namespace: 'ns' },
    ], 1);
    await expect(refreshLazyShim(fixture.input)).resolves.toBe('refreshed');
    expect(fixture.fetcher.mock.calls.filter(([url]) => String(url).includes('/workers/durable_objects/namespaces'))).toHaveLength(2);
  });

  it('checks later pages for an ambiguous namespace before uploading', async () => {
    const source = buildWfpExportShimSource({ classNames: ['Store', 'OldStore'], bindingMap: { STORE: 'Store' }, hmacSecret: secret });
    const fixture = refreshFixture(source, bindings, [
      { id: 'd'.repeat(32), script: 'app', class: 'OldStore', dispatch_namespace: 'ns' },
      { id: 'e'.repeat(32), script: 'app', class: 'OldStore', dispatch_namespace: 'ns' },
    ], 1);
    await expect(refreshLazyShim(fixture.input)).rejects.toMatchObject({ errorCode: 'SHIM_SETTINGS_INVALID' });
    expect(fixture.fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    expect(fixture.fetcher.mock.calls.filter(([url]) => String(url).includes('/workers/durable_objects/namespaces'))).toHaveLength(2);
  });

  it('does not route a retained class through the same script in another dispatch namespace', async () => {
    const source = buildWfpExportShimSource({ classNames: ['Store', 'OldStore'], bindingMap: { STORE: 'Store' }, hmacSecret: secret });
    const external = { type: 'durable_object_namespace', name: 'OTHER', script_name: 'app', dispatch_namespace: 'another-namespace', class_name: 'OldStore', namespace_id: 'd'.repeat(32) };
    const fixture = refreshFixture(source, [...bindings, external], [
      { id: 'e'.repeat(32), script: 'app', class: 'OldStore', dispatch_namespace: 'ns' },
    ]);
    await refreshLazyShim(fixture.input);
    const generated = await formText(fixture.upload().get('export-shim.js'));
    expect(JSON.parse(/const BINDING_MAP = (.*);/.exec(generated)![1]!)).toEqual({
      STORE: 'Store', __CHIRIDION_MIGRATION_OldStore: 'OldStore',
    });
    expect(JSON.parse(/const ADDRESSABILITY_BINDINGS = (.*);/.exec(generated)![1]!)).toEqual({
      STORE: 'ns-id', OTHER: external.namespace_id, __CHIRIDION_MIGRATION_OldStore: 'e'.repeat(32),
    });
    expect(JSON.parse(await formText(fixture.upload().get('metadata'))).bindings).toEqual([...bindings, external, {
      type: 'durable_object_namespace', name: '__CHIRIDION_MIGRATION_OldStore', class_name: 'OldStore', namespace_id: 'e'.repeat(32),
    }]);
  });

  it.each([
    { result: [], result_info: { total_count: 1 } },
    { result: [], result_info: { total_count: -1 } },
    { result: [], result_info: { per_page: 0 } },
    { result: [], result_info: { page: 2 } },
    { result: [null] },
  ])('refuses incomplete or malformed namespace enumeration before uploading: %j', async (payload) => {
    const source = buildWfpExportShimSource({ classNames: ['Store', 'OldStore'], bindingMap: { STORE: 'Store' }, hmacSecret: secret });
    const fixture = refreshFixture(source);
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/workers/durable_objects/namespaces')) return Response.json({ success: true, ...payload });
      return fixture.fetcher(input, init);
    });
    await expect(refreshLazyShim({ ...fixture.input, fetcher })).rejects.toMatchObject({ errorCode: 'SHIM_SETTINGS_INVALID' });
    expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  it.each(['missing', 'ambiguous', 'invalid'] as const)('refuses an unbound class with %s namespace evidence before uploading', async (kind) => {
    const source = buildWfpExportShimSource({ classNames: ['Store', 'OldStore'], bindingMap: { STORE: 'Store' }, hmacSecret: secret });
    const matching = { id: 'e'.repeat(32), script: 'app', class: 'OldStore', dispatch_namespace: 'ns' };
    const namespaces = kind === 'missing' ? [] : kind === 'ambiguous' ? [matching, { ...matching, id: 'f'.repeat(32) }] : [{ ...matching, id: 'invalid' }];
    const fixture = refreshFixture(source, bindings, namespaces);
    await expect(refreshLazyShim(fixture.input)).rejects.toMatchObject({ errorCode: 'SHIM_SETTINGS_INVALID' });
    expect(fixture.fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  it('uses installed bindings instead of stale or missing source configuration', async () => {
    const source = buildWfpExportShimSource({
      classNames: ['Store', 'UnusedHistoricalClass'], bindingMap: { OLD: 'Store' },
      hmacSecret: 'obsolete-inline-key', secretNames: ['OBSOLETE_SECRET'],
    }).replace(/^const (HMAC_SECRET|BINDING_MAP|SECRET_NAMES) = .*;\n/gm, '');
    const installedBindings = [
      { type: 'durable_object_namespace', name: 'CURRENT', class_name: 'Store', namespace_id: 'keep-ns' },
      { type: 'durable_object_namespace', name: 'ADDED', class_name: 'AddedStore' },
      { type: 'durable_object_namespace', name: 'SELF', class_name: 'SelfStore', script_name: 'app' },
      { type: 'durable_object_namespace', name: 'EXTERNAL', class_name: 'OtherAppStore', script_name: 'another-app', environment: 'prod' },
      { type: 'secret_text', name: 'CURRENT_SECRET', text: 'never-upload-secret-value' },
      { type: 'secret_key', name: 'CURRENT_KEY', algorithm: { name: 'AES-GCM', length: 256 } },
      { type: 'plain_text', name: 'UNCHANGED', text: 'plain-value' },
      { type: 'r2_bucket', name: 'ASSETS', bucket_name: 'kept-bucket' },
    ];
    const historicalBinding = { type: 'durable_object_namespace', name: '__CHIRIDION_MIGRATION_UnusedHistoricalClass', class_name: 'UnusedHistoricalClass', namespace_id: 'e'.repeat(32) };
    const fixture = refreshFixture(source, installedBindings, [{ id: historicalBinding.namespace_id, script: 'app', class: 'UnusedHistoricalClass', dispatch_namespace: 'ns' }]);
    await expect(refreshLazyShim(fixture.input)).resolves.toBe('refreshed');
    const generated = await formText(fixture.upload().get('export-shim.js'));
    expect(generated).toContain('export class UnusedHistoricalClass');
    expect(generated).toContain('export class AddedStore');
    expect(generated).toContain('export class SelfStore');
    expect(generated).not.toContain('export class OtherAppStore');
    expect(generated).toContain('const BINDING_MAP = {"CURRENT":"Store","ADDED":"AddedStore","SELF":"SelfStore","__CHIRIDION_MIGRATION_UnusedHistoricalClass":"UnusedHistoricalClass"};');
    expect(JSON.parse(/const ADDRESSABILITY_BINDINGS = (.*);/.exec(generated)![1]!)).toEqual({
      CURRENT: 'keep-ns', ADDED: '', SELF: '', EXTERNAL: '', [historicalBinding.name]: historicalBinding.namespace_id,
    });
    expect(generated).toContain('const SECRET_NAMES = ["CURRENT_SECRET","CURRENT_KEY"];');
    expect(generated).not.toContain('obsolete-inline-key');
    expect(generated).not.toContain('OBSOLETE_SECRET');
    expect(generated).not.toContain('never-upload-secret-value');
    const metadata = JSON.parse(await formText(fixture.upload().get('metadata')));
    expect(metadata.bindings).toEqual([...installedBindings.filter((binding) => !['secret_text', 'secret_key'].includes(binding.type)), historicalBinding]);
    expect(metadata.keep_bindings).toEqual(['secret_text', 'secret_key']);
    expect(metadata).not.toHaveProperty('migrations');
  });

  it.each(['missing', 'expression', 'pretty'])('regenerates recognized shims with %s constant layouts without evaluating old code', (layout) => {
    const marker = '__shim_source_must_not_execute__';
    const base = build();
    const source = layout === 'missing'
      ? base.replace(/^const (HMAC_SECRET|BINDING_MAP|SECRET_NAMES|DISCOVERY_WEBHOOK_URL) = .*;\n/gm, '')
      : layout === 'expression'
        ? base.replace(/^const (HMAC_SECRET|BINDING_MAP|SECRET_NAMES|DISCOVERY_WEBHOOK_URL) = .*;$/gm,
          `const $1 = (() => { globalThis.${marker} = true; throw new Error("private-source-marker"); })();`)
        : base.replace('const BINDING_MAP = {"STORE":"Store"};', 'const BINDING_MAP = {\n  "STORE": "Store"\n};');
    expect(addLazyShimIdentityResolver(source, { ...regeneration, discoveryWebhookUrl: 'https://fallback.invalid/alarm' }))
      .toBe(buildWfpExportShimSource({
        classNames: ['Store'], bindingMap: { STORE: 'Store' }, hmacSecret: secret,
        addressabilityBindings: { STORE: 'ns-id' },
        discoveryWebhookUrl: layout === 'pretty' ? '' : 'https://fallback.invalid/alarm',
      }));
    expect(Object.prototype.hasOwnProperty.call(globalThis, marker)).toBe(false);
  });

  it('replaces unknown generated class bodies rather than patching them', () => {
    const source = build().replace('  static __shimClassName = "Store";',
      '  static __shimClassName = "LegacyStore";\n  fetch() { throw new Error("old implementation"); }');
    expect(addLazyShimIdentityResolver(source, regeneration)).toBe(build());
  });

  it.each(['export-shim.js', 'app.js'])('refuses restored tenant code at %s with a safe specific code before uploading', async (entrypoint) => {
    const source = 'export default { fetch() { throw new Error("private-tenant-marker"); } };';
    const fixture = refreshFixture(source);
    fixture.fetcher.mockImplementation(async () => new Response(source, { headers: { 'cf-entrypoint': entrypoint } }));
    await expect(refreshLazyShim(fixture.input)).rejects.toMatchObject({ errorCode: 'SHIM_NOT_GENERATED' });
    try { await refreshLazyShim(fixture.input); } catch (error) {
      expect(String(error)).not.toContain('private-tenant-marker');
    }
    expect(fixture.fetcher.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('preserves other modules, all binding metadata, and compatibility settings on upload', async () => {
    const content = new FormData();
    content.append('export-shim.js', build().replace(SHIM_RESOLVE_ID_HANDLER, ''));
    content.append('old-helper.js', new Blob(['export const helper = 1;']), 'old-helper.js');
    let uploaded: FormData | undefined;
    const installedBindings = [...bindings, { type: 'secret_text', name: 'KEEP', text: 'private-secret' }];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/content')) {
        return Object.assign(new Response('', { headers: { 'cf-entrypoint': './export-shim.js', 'Content-Type': 'multipart/form-data; boundary=fixture' } }), {
          formData: async () => content,
        });
      }
      if (String(input).endsWith('/settings')) return Response.json({ success: true, result: {
        bindings: installedBindings, compatibility_date: '2026-11-01', compatibility_flags: ['nodejs_compat', 'custom-flag'],
      } });
      uploaded = init?.body as FormData;
      return Response.json({ success: true });
    });
    await expect(refreshLazyShim({ apiToken: 'fixture', accountId: 'account', namespace: 'ns', script: 'app', hmacSecret: secret, fetcher }))
      .resolves.toBe('refreshed');
    expect(await formText(uploaded!.get('old-helper.js'))).toBe('export const helper = 1;');
    const metadata = JSON.parse(await formText(uploaded!.get('metadata')));
    expect(metadata).toEqual({
      main_module: 'export-shim.js', compatibility_date: '2026-11-01', compatibility_flags: ['nodejs_compat', 'custom-flag'],
      bindings, keep_bindings: ['secret_text', 'secret_key'], keep_assets: true,
    });
    expect(JSON.stringify(metadata)).not.toContain('private-secret');
  });
});
