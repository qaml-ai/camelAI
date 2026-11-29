import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { generateDynamicWorkerWrapperSource, wrapperDiagnosticRevision } from '../workers/dispatcher/src/dynamic/wrapper-generator';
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

describe('app-side router diagnostic boundary', () => {
  it('keeps unrelated app RPC pipelines unchanged and has no top-level I/O', () => {
    const call = Promise.resolve('ok');
    const router = { rpcObject: vi.fn<(...args: unknown[]) => unknown>(() => call) };
    const fixture = load('unrelated-app', router);
    expect(fixture.uuid).not.toHaveBeenCalled();
    expect(fixture.namespace.getByName('private-instance').read()).toBe(call);
    expect(fixture.log).not.toHaveBeenCalled();
    expect(wrapperDiagnosticRevision('unrelated-app')).toBe('');
  });

  it.each(['telegram-loop-bot--hypcaq', 'spinback--j7ao5f'])('observes settlement without reading values for %s', async (app) => {
    const pending = Promise.withResolvers<unknown>();
    const router = { rpcObject: vi.fn<(...args: unknown[]) => unknown>(() => pending.promise) };
    const fixture = load(app, router);
    expect(fixture.uuid).not.toHaveBeenCalled();
    const value = { stream: new ReadableStream(), capability: { ping: () => 'ok' } };
    const call = fixture.namespace.getByName('private-instance').privateMethod('private-argument');
    expect(fixture.log.mock.calls.map(([, event]: [string, { phase: string }]) => event.phase))
      .toEqual(['call.before', 'call.created']);
    const context = router.rpcObject.mock.calls[0]![5] as { traceId: string; startedAt: number };
    expect(context).toMatchObject({ traceId: expect.any(String), startedAt: expect.any(Number) });
    pending.resolve(value);
    expect(await call).toBe(value);
    expect(fixture.log.mock.calls.map(([, event]: [string, { phase: string }]) => event.phase))
      .toEqual(['call.before', 'call.created', 'call.fulfilled', 'return']);
    for (const [, event] of fixture.log.mock.calls) {
      expect(event).toMatchObject({
        component: 'app.doRpc', appHash: expect.stringMatching(/^[a-f0-9]{24}$/),
        classHash: expect.stringMatching(/^[a-f0-9]{24}$/), traceId: context.traceId,
      });
    }
    const output = JSON.stringify(fixture.log.mock.calls);
    for (const secret of [app, 'private-instance', 'privateMethod', 'private-argument']) expect(output).not.toContain(secret);
    expect(wrapperDiagnosticRevision(app)).not.toBe('');
  });

  it('preserves rejection identity and excludes tenant error text', async () => {
    const error = Object.assign(new Error('private-error-text'), { name: 'PrivateTenantError', code: 'PRIVATE_TENANT_CODE' });
    const router = { rpcObject: vi.fn<(...args: unknown[]) => unknown>(() => Promise.reject(error)) };
    const fixture = load('spinback--j7ao5f', router);
    await expect(fixture.namespace.getByName('private-name').read()).rejects.toBe(error);
    expect(fixture.log.mock.calls.map(([, event]: [string, { phase: string }]) => event.phase))
      .toEqual(['call.before', 'call.created', 'call.rejected', 'throw']);
    const output = JSON.stringify(fixture.log.mock.calls);
    for (const privateValue of ['private-error-text', 'PrivateTenantError', 'PRIVATE_TENANT_CODE']) expect(output).not.toContain(privateValue);
  });

  it('logs the app handler and facet loader boundaries without changing results', async () => {
    const response = new Response('private-response');
    const capability = { ping: () => 'ok' };
    const fixture = load('spinback--j7ao5f', { rpcObject: vi.fn() }, {
      default: { fetch: () => response }, Store: class { read() { return capability; } },
    });
    expect(await fixture.handler.fetch(new Request('https://private-request.invalid'), {}, {})).toBe(response);
    const facet = new fixture.Store({ storage: {} }, {});
    expect(await facet.__chiridionCallMethod('read', [])).toBe(capability);
    const output = JSON.stringify(fixture.log.mock.calls);
    expect(output).toContain('app.fetch');
    expect(output).toContain('app.facetRpc');
    expect(output).toContain('loader.before');
    expect(output).toContain('handler.after');
    expect(output).not.toContain('private-response');
    expect(output).not.toContain('private-request');
  });
});
