import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { generateDynamicWorkerWrapperSource } from '../workers/dispatcher/src/dynamic/wrapper-generator';
import type { DynamicWorkerBundleRecord } from '../workers/main/src/dynamic-worker-registry';

function load(app: string, router: { rpcObject: ReturnType<typeof vi.fn> }, userModule: object = {}) {
  const record: DynamicWorkerBundleRecord = {
    schemaVersion: 2, appId: app, scriptName: 'fixture', dispatchScriptName: app,
    orgId: 'org', orgSlug: 'org', workspaceId: 'workspace', bundleSha: 'fixture',
    createdAt: '2026-11-29T00:00:00Z', compatibilityDate: '2026-07-13', compatibilityFlags: [],
    mainModule: 'index.js', modules: {}, bindings: [], doBindings: { STORE: 'Store' },
    doClasses: ['Store'], hasAssets: false, hasCodemodeLoader: false,
  };
  const source = generateDynamicWorkerWrapperSource(record)
    .replace('import { DurableObject } from "cloudflare:workers";', '')
    .replace('import(USER_MAIN_MODULE)', 'Promise.resolve(__testUserModule)')
    .replace('export class Store ', 'class Store ')
    .replace('export default {', 'const handler = {');
  const log = vi.fn();
  const uuid = vi.fn(randomUUID);
  class DurableObject { constructor(_ctx: unknown, _env: unknown) {} }
  const exports = new Function('DurableObject', 'crypto', 'console', '__testUserModule',
    source + '\nreturn { DynamicDurableObjectNamespace, Store, handler };')(DurableObject, { randomUUID: uuid }, { log }, userModule);
  const namespace = new exports.DynamicDurableObjectNamespace(router, app, 'Store');
  return { ...exports, namespace, log, uuid };
}

describe('Dynamic wrapper RPC forwarding', () => {
  it.each(['unrelated-app', 'telegram-loop-bot--hypcaq', 'spinback--j7ao5f'])(
    'returns the original RPC pipeline without top-level I/O for %s',
    async (app) => {
      const pending = Promise.withResolvers<unknown>();
      const router = { rpcObject: vi.fn<(...args: unknown[]) => unknown>(() => pending.promise) };
      const fixture = load(app, router);
      expect(fixture.uuid).not.toHaveBeenCalled();
      const call = fixture.namespace.getByName('private-instance').read('argument');
      expect(call).toBe(pending.promise);
      expect(router.rpcObject).toHaveBeenCalledExactlyOnceWith(app, 'Store', 'name:private-instance', 'read', ['argument']);
      const value = { stream: new ReadableStream(), capability: { ping: () => 'ok' } };
      pending.resolve(value);
      expect(await call).toBe(value);
      expect(fixture.log).not.toHaveBeenCalled();
    },
  );

  it('preserves rejection identity', async () => {
    const error = Object.assign(new Error('private-error-text'), { name: 'PrivateTenantError', code: 'PRIVATE_TENANT_CODE' });
    const router = { rpcObject: vi.fn<(...args: unknown[]) => unknown>(() => Promise.reject(error)) };
    const fixture = load('test-app', router);
    await expect(fixture.namespace.getByName('private-name').read()).rejects.toBe(error);
    expect(fixture.log).not.toHaveBeenCalled();
  });

  it('preserves app handler responses and facet capabilities', async () => {
    const response = new Response('private-response');
    const capability = { ping: () => 'ok' };
    const fixture = load('test-app', { rpcObject: vi.fn() }, {
      default: { fetch: () => response }, Store: class { read() { return capability; } },
    });
    expect(await fixture.handler.fetch(new Request('https://private-request.invalid'), {}, {})).toBe(response);
    const facet = new fixture.Store({ storage: {} }, {});
    expect(await facet.__chiridionCallMethod('read', [])).toBe(capability);
    expect(fixture.log).not.toHaveBeenCalled();
  });
});
