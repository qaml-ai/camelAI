import { beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { addLazyShimIdentityResolver, refreshLazyShim } from '../scripts/lib/refresh-lazy-shim';
import { buildWfpExportShimSource, SHIM_RESOLVE_ID_HANDLER } from '../workers/dispatcher/src/dynamic/export-shim';
import { MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, signMigrationRequest } from '../workers/dispatcher/src/dynamic/migration-protocol';

const secret = 'synthetic-shim-secret';
const hex = 'a'.repeat(64);
const build = () => buildWfpExportShimSource({ classNames: ['Store'], bindingMap: { STORE: 'Store' }, hmacSecret: secret });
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

  it('patches only a recognized old shim and is idempotent', () => {
    const latest = build();
    const old = latest.replace(SHIM_RESOLVE_ID_HANDLER, '');
    expect(addLazyShimIdentityResolver(old)).toBe(latest);
    expect(addLazyShimIdentityResolver(latest)).toBe(latest);
    expect(() => addLazyShimIdentityResolver('export default { fetch() {} }')).toThrow(/not the installed export shim/);
  });

  it('refreshes the existing module while preserving bindings and omitting migrations', async () => {
    const old = build().replace(SHIM_RESOLVE_ID_HANDLER, '');
    const bindings = [
      { type: 'durable_object_namespace', name: 'STORE', class_name: 'Store', namespace_id: 'ns-id' },
      { type: 'secret_text', name: 'OTHER_SECRET', text: 'fixture-secret' },
    ];
    let uploaded: FormData | undefined;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/content')) return new Response(old, { headers: { 'cf-entrypoint': 'export-shim.js' } });
      if (url.endsWith('/settings')) return Response.json({ success: true, result: {
        bindings, compatibility_date: '2026-07-13', compatibility_flags: ['nodejs_compat'],
      } });
      expect(init?.method).toBe('PUT');
      uploaded = init?.body as FormData;
      return Response.json({ success: true });
    });
    await expect(refreshLazyShim({ apiToken: 'fixture', accountId: 'account', namespace: 'ns', script: 'app', fetcher })).resolves.toBe('refreshed');
    const metadata = JSON.parse(await formText(uploaded!.get('metadata')));
    expect(metadata.bindings).toEqual([bindings[0]]);
    expect(metadata.keep_bindings).toEqual(['secret_text', 'secret_key']);
    expect(metadata).not.toHaveProperty('migrations');
    expect(await formText(uploaded!.get('export-shim.js'))).toBe(build());
  });

  it('does no PUT for an up-to-date shim and refuses a restored user script', async () => {
    const fetcher = vi.fn(async () => new Response(build(), { headers: { 'cf-entrypoint': 'export-shim.js' } }));
    const input = { apiToken: 'fixture', accountId: 'account', namespace: 'ns', script: 'app', fetcher };
    await expect(refreshLazyShim(input)).resolves.toBe('already_current');
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockImplementation(async () => new Response('export default {}', { headers: { 'cf-entrypoint': 'app.js' } }));
    await expect(refreshLazyShim(input)).rejects.toThrow(/possible rollback/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
