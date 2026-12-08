import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptCredentials } from '../../../src/lib/integration-crypto.js';
import { DynamicServiceBroker } from '../src/dynamic-service-broker.js';
import { AIVirtualBinding } from '../src/ai-virtual-binding.js';
import { CamelAiService } from '../src/camelai-service.js';
import { ConnectionsService } from '../src/connections-service.js';
import { DataProxyService } from '../src/data-proxy-service.js';
import { AnalysisAppService, AnalysisService } from '../src/analysis-service.js';
import { WarehouseService } from '../src/warehouse-service.js';
import type { AnalysisAccess, AnalysisExecOptions } from '../src/analysis-container.js';
import type { WorkspaceIntegrationRecord } from '../src/workspace.js';
import type { Env } from '../src/types.js';
import { fakeDbQueryContainerNamespace } from './fake-db-query-container.js';

const props = { orgId: 'org-one', workspaceId: 'workspace-one', userId: 'user-one' };
const serviceNames = [
  'AIVirtualBinding', 'CamelAiService', 'ConnectionsService', 'DataProxyService',
  'AnalysisAppService', 'WarehouseService', 'AnalysisService',
] as const;

function brokerFixture(overrides: Record<string, unknown> = {}) {
  const loopback = vi.fn(() => { throw new Error('Same-worker RPC must never be called'); });
  const ctx = createExecutionContext();
  Object.assign(ctx, { exports: Object.fromEntries(serviceNames.map((name) => [name, loopback])) });
  const env = { ...overrides } as unknown as Env;
  // The installed cloudflare:test context is a JS lifecycle fixture, not a native
  // ExecutionContext. Exercise the unchanged public method with an explicit
  // receiver instead of constructing a WorkerEntrypoint with that fake context.
  const receiver = { env, ctx } as unknown as DynamicServiceBroker;
  return {
    loopback,
    invoke: (...args: Parameters<DynamicServiceBroker['invoke']>) =>
      DynamicServiceBroker.prototype.invoke.call(receiver, ...args),
    async done() {
      await waitOnExecutionContext(ctx);
      expect(loopback).not.toHaveBeenCalled();
    },
  };
}

function orgNamespace(stub: Record<string, unknown>) {
  return {
    idFromName: vi.fn((name: string) => name),
    get: vi.fn(() => stub),
  };
}

function exhaustedAiEnv() {
  const getInfo = vi.fn(async () => ({
    billing_status: 'active',
    billing_plan: 'payg',
    billing_credit_purchase_total_cents: 0,
    billing_credit_grant_total_cents: 0,
  }));
  return {
    CF_ACCOUNT_ID: 'account',
    CF_GATEWAY_NAME: 'gateway',
    CF_GATEWAY_TOKEN: 'hosted-token',
    INTEGRATION_SECRET_KEY: 'test-secret',
    DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
    ORG: orgNamespace({
      getLlmProviderConfig: vi.fn(async () => null),
      getInfo,
      getCreditChargeableSpendUsd: vi.fn(async () => 0),
    }),
    getInfo,
  };
}

async function connectionFixture() {
  const record: WorkspaceIntegrationRecord = {
    id: 'pg-main', integration_type: 'postgres', name: 'main', category: 'databases',
    auth_method: 'api_key',
    config: JSON.stringify({ host: 'db.example.com', port: 5432, database: 'appdb', ssl_mode: 'require' }),
    credentials_encrypted: await encryptCredentials({ username: 'app', password: 'secret' }, 'test-secret'),
    created_by: props.userId, created_at: 1, updated_at: 1, deleted_at: null,
    token_expires_at: null, auth_status: 'connected', auth_error_code: null,
    auth_error_message: null, auth_checked_at: null, reauth_required_at: null,
  };
  const getWorkspaceIntegrations = vi.fn(async () => [record]);
  const updateWorkspaceIntegrationVerification = vi.fn(async () => true);
  const db = fakeDbQueryContainerNamespace(() => ({
    ok: true, rows: [{ ok: 1 }], fields: [{ name: 'ok' }], rowCount: 1,
    truncated: false, durationMs: 1,
  }));
  return {
    record, db, getWorkspaceIntegrations, updateWorkspaceIntegrationVerification,
    env: {
      INTEGRATION_SECRET_KEY: 'test-secret',
      DO_RPC_CAPABILITY_KEY: "test-do-rpc-capability-key-for-tests-only",
      ORG: orgNamespace({
        getWorkspaceIntegrations,
        getWorkspaceIntegration: vi.fn(async () => record),
        updateWorkspaceIntegrationVerification,
        updateWorkspaceIntegrationAuthStatus: vi.fn(async () => true),
      }),
      DB_QUERY_SANDBOX: db.namespace,
    },
  };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('DynamicServiceBroker production in-process dispatch', () => {
  it('propagates an actual AI credit refusal without touching populated ctx.exports', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = exhaustedAiEnv();
    const fixture = brokerFixture(env);
    await expect(fixture.invoke('AIVirtualBinding', props, 'run', [
      'openai/gpt-4.1-mini', { messages: [{ role: 'user', content: 'hi' }] },
    ])).rejects.toThrow('Hosted model credits are used up');
    expect(env.getInfo).toHaveBeenCalledOnce();
    await fixture.done();
  });

  it('dispatches both CamelAi methods directly, including nested AI refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = exhaustedAiEnv();
    const run = vi.fn(async () => ({ text: 'hello' }));
    const fixture = brokerFixture({ ...env, AI: { run } });
    await expect(fixture.invoke('CamelAiService', props, 'transcribeAudio', ['AQID']))
      .resolves.toEqual({ text: 'hello' });
    expect(run).toHaveBeenCalledWith('@cf/openai/whisper-large-v3-turbo', { audio: 'AQID' });
    await expect(fixture.invoke('CamelAiService', props, 'generateImage', ['A blue square']))
      .rejects.toThrow('Hosted model credits are used up');
    await fixture.done();
  });

  it('dispatches every Connections method and the legacy invoke alias with tenant scope', async () => {
    const connection = await connectionFixture();
    const fixture = brokerFixture(connection.env);
    const invoke = (method: string, args: unknown[] = []) =>
      fixture.invoke('ConnectionsService', props, method, args);
    await expect(invoke('list')).resolves.toMatchObject([{ id: connection.record.id, type: 'postgres' }]);
    await expect(invoke('get', [connection.record.id])).resolves.toMatchObject({ id: connection.record.id });
    await expect(invoke('tools', [connection.record.id]))
      .resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'execute_sql_readonly' })]));
    const catalog = await invoke('methods') as Array<{ alias: string }>;
    expect(catalog).toHaveLength(1);
    const alias = catalog[0]!.alias;
    await expect(invoke('find', [alias])).resolves.toMatchObject({ alias });
    await expect(invoke('test', [alias])).resolves.toMatchObject({ ok: true, alias });
    await expect(invoke('verify', [alias])).resolves.toMatchObject({ ok: true, status: 'ready' });
    for (const method of ['invoke', '__invoke']) {
      await expect(invoke(method, [{ connection: alias, method: 'query', input: { query: 'SELECT 1 AS ok' } }]))
        .resolves.toBeDefined();
    }
    expect(connection.getWorkspaceIntegrations).toHaveBeenCalledWith(props.workspaceId, expect.any(String));
    expect(connection.env.ORG.idFromName).toHaveBeenCalledWith(props.orgId);
    expect(connection.db.calls).toHaveLength(4);
    expect(connection.updateWorkspaceIntegrationVerification).toHaveBeenCalled();
    await fixture.done();
  });

  it('dispatches all DataProxy engines and preserves their response envelopes', async () => {
    const db = fakeDbQueryContainerNamespace(() => ({
      ok: true, rows: [{ value: 7 }], fields: [{ name: 'value' }], rowCount: 1,
      truncated: false, durationMs: 1,
    }));
    const fixture = brokerFixture({ DB_QUERY_SANDBOX: db.namespace });
    for (const method of ['mssqlQuery', 'postgresQuery', 'mysqlQuery']) {
      await expect(fixture.invoke('DataProxyService', props, method, [{
        server: 'db.example.com', host: 'db.example.com', user: 'app', password: 'secret',
        mode: 'read', query: 'SELECT 7 AS value',
      }])).resolves.toEqual({ ok: true, data: { recordset: [{ value: 7 }] } });
    }
    expect(db.calls.map(({ request }) => request.engine)).toEqual(['mssql', 'postgres', 'mysql']);
    expect(db.names).toEqual(Array(3).fill('ws-workspace-one'));
    await fixture.done();
  });

  it.each(['AnalysisAppService', 'WarehouseService'] as const)(
    '%s runs and lists connections without an AnalysisService loopback', async (serviceName) => {
      const connection = await connectionFixture();
      const prepared: AnalysisAccess[] = [];
      const written: Array<{ path: string; content: unknown }> = [];
      const commands: Array<{ command: string; options: AnalysisExecOptions }> = [];
      const removed: string[][] = [];
      const flushMounts = vi.fn(async () => {});
      const getByName = vi.fn(() => ({
        prepare: async (access: AnalysisAccess) => { prepared.push(access); },
        mkdir: async () => {},
        writeFile: async (path: string, content: unknown) => { written.push({ path, content }); },
        removePaths: async (paths: string[]) => { removed.push(paths); },
        exec: async (command: string, options: AnalysisExecOptions) => {
          commands.push({ command, options });
          return { exitCode: 0, stdout: '42\n', stderr: '', timedOut: false };
        },
        flushMounts,
      }));
      const fixture = brokerFixture({ ...connection.env, ANALYSIS_SANDBOX: { getByName } });
      const appProps = { ...props, appId: 'reports--acme', allowedR2Buckets: ['uploads'] };
      const result = await fixture.invoke(serviceName, appProps, 'runCode', [{
        code: "print(params['n'])", params: { n: 42 },
      }]);
      expect(result).toMatchObject({ ok: true, stdout: '42\n', stderr: '' });
      if (serviceName === 'WarehouseService') {
        expect(result).toHaveProperty('result.logs.stdout', ['42\n']);
      }
      expect(getByName).toHaveBeenCalledWith('app-workspace-one:reports--acme:app');
      expect(prepared).toEqual([{
        mode: 'app',
        workspaceId: props.workspaceId,
        appId: 'reports--acme',
        allowedR2Buckets: ['uploads'],
      }]);
      expect(commands).toHaveLength(1);
      expect(commands[0]!.options.env?.CAMELAI_CONNECTIONS_RPC_URL).toBeUndefined();
      expect(String(written[0]!.content)).toContain("print(params['n'])");
      expect(removed).toHaveLength(1);
      expect(flushMounts).not.toHaveBeenCalled();
      await expect(fixture.invoke(serviceName, props, 'listConnections', []))
        .resolves.toMatchObject([{ id: connection.record.id, exportable: true, exportFormat: 'parquet' }]);
      expect(connection.getWorkspaceIntegrations).toHaveBeenCalledWith(props.workspaceId, expect.any(String));
      await fixture.done();
    },
  );
});


describe('virtual service public RPC surfaces', () => {
  it.each([
    { name: 'AIVirtualBinding', entrypoint: AIVirtualBinding, methods: ['run'] },
    { name: 'CamelAiService', entrypoint: CamelAiService, methods: ['generateImage', 'transcribeAudio'] },
    {
      name: 'ConnectionsService', entrypoint: ConnectionsService,
      methods: ['list', 'get', 'tools', 'methods', 'find', 'test', 'verify', 'invoke', '__invoke'],
    },
    { name: 'DataProxyService', entrypoint: DataProxyService, methods: ['mssqlQuery', 'postgresQuery', 'mysqlQuery'] },
    {
      name: 'AnalysisService', entrypoint: AnalysisService,
      methods: ['setSandbox', 'runNotebook', 'exec', 'addDependency', 'runCode', 'runCodeForApps', 'listConnections'],
    },
    { name: 'AnalysisAppService', entrypoint: AnalysisAppService, methods: ['runCode', 'listConnections'] },
    { name: 'WarehouseService', entrypoint: WarehouseService, methods: ['runCode', 'listConnections'] },
  ])('$name exposes only its existing RPC methods', ({ entrypoint, methods }) => {
    expect(Object.getOwnPropertyNames(entrypoint.prototype).sort())
      .toEqual(['constructor', ...methods].sort());
  });
});
