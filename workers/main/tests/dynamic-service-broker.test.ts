import { mintDoRpcCapability } from '../../../src/lib/do-rpc-capability';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptCredentials } from '../../../src/lib/integration-crypto';
import {
  DynamicAIVirtualBinding,
  DynamicAnalysisAppService,
} from '../../dispatcher/src/dynamic/service-proxies';
import {
  DYNAMIC_SERVICE_BROKER_TIMEOUT_MS,
  DynamicServiceBroker,
  DynamicServiceBrokerTimeoutError,
  invokeBrokeredVirtualService,
} from '../src/dynamic-service-broker';
import type { Env } from '../src/types';

const orgId = 'org-1';
const workspaceId = 'workspace-1';
const secretKey = 'integration-test-key';
const capabilityKey = 'broker-test-capability-key';

interface IntegrationRow {
  id: string;
  name: string;
  integration_type: string;
  credentials_encrypted: string;
  config: string;
  auth_method?: string;
  token_expires_at?: number | null;
}

function createBroker(records: IntegrationRow[] = [], ownerOrgId: string | null = orgId) {
  const getWorkspaceIntegrations = vi.fn(async (_workspaceId: string) => records);
  const getWorkspaceRecord = vi.fn(async (_workspaceId: string) =>
    ownerOrgId === null ? null : { org_id: ownerOrgId });
  const ensureFreshWorkspaceIntegration = vi.fn(async (_workspaceId: string, integrationId: string) =>
    records.find((record) => record.id === integrationId) ?? null);
  const get = vi.fn((_orgId: string) => ({
    getWorkspaceRecord, getWorkspaceIntegrations, ensureFreshWorkspaceIntegration,
  }));
  const idFromName = vi.fn((name: string) => name);
  const observabilityWrites = vi.fn();
  const errorWrites = vi.fn();
  const env = {
    ORG: { get, idFromName },
    INTEGRATION_SECRET_KEY: secretKey,
    DO_RPC_CAPABILITY_KEY: capabilityKey,
    OBSERVABILITY_EVENTS: { writeDataPoint: observabilityWrites },
    ERROR_ANALYTICS: { writeDataPoint: errorWrites },
  } as unknown as Env;
  // Call the methods on an explicit receiver; no platform class is constructed.
  const receiver = { env } as unknown as DynamicServiceBroker;
  const resolveWithCapability = DynamicServiceBroker.prototype.resolveLegacyIntegrationEnvVars.bind(receiver);
  const broker = {
    invoke: DynamicServiceBroker.prototype.invoke.bind(receiver),
    // The dispatcher (the only legitimate caller) always mints the capability.
    resolveLegacyIntegrationEnvVars: async (org: string, workspace: string, keys: string[]) =>
      resolveWithCapability(
        org,
        workspace,
        keys,
        await mintDoRpcCapability({ DO_RPC_CAPABILITY_KEY: capabilityKey }, 'DynamicServiceBroker.resolveLegacyIntegrationEnvVars'),
      ),
    resolveWithCapability,
  };
  const tasks: Promise<unknown>[] = [];
  const scope = {
    env,
    props: { orgId, workspaceId, userId: 'user-1' },
    waitUntil: (task: Promise<unknown>) => { tasks.push(task); },
  };
  return {
    broker, scope, settled: () => Promise.allSettled(tasks),
    idFromName, getWorkspaceRecord, getWorkspaceIntegrations, ensureFreshWorkspaceIntegration,
    observabilityWrites, errorWrites,
  };
}

afterEach(() => vi.restoreAllMocks());

function disposableResult<T extends object>(result: T, cleanup?: () => void) {
  const dispose = vi.fn(cleanup);
  return { result: Object.defineProperty(result, Symbol.dispose, { value: dispose }), dispose };
}

function createProxy(invoke: (...args: unknown[]) => Promise<unknown>) {
  const receiver = {
    env: { MAIN_APP_BROKER: { invoke } },
    ctx: { props: { orgId, workspaceId }, waitUntil: (task: Promise<unknown>) => { void task; } },
    serviceName: 'AIVirtualBinding',
    callBroker: Reflect.get(DynamicAIVirtualBinding.prototype, 'callBroker'),
  } as unknown as DynamicAIVirtualBinding;
  return { run: DynamicAIVirtualBinding.prototype.run.bind(receiver) };
}

describe.each([
  {
    name: 'DynamicServiceBroker',
    forward: (result: unknown) => {
      const { scope } = createBroker();
      return invokeBrokeredVirtualService(scope, 'AIVirtualBinding', 'run', ['test-model', {}],
        async () => result);
    },
  },
  {
    name: 'BrokeredServiceProxy',
    forward: (result: unknown) => createProxy(async () => result).run('test-model', {}),
  },
])('$name result lifetime', ({ forward }) => {
  it('clones a DTO received from a downstream RPC before disposing it', async () => {
    const payload = { items: [{ id: 1 }], bytes: new Uint8Array([2, 3]) };
    const { result, dispose } = disposableResult(payload, () => { payload.items[0].id = 9; });
    const forwarded = await forward(result);
    expect(forwarded).not.toBe(result);
    expect(forwarded).toEqual({ items: [{ id: 1 }], bytes: new Uint8Array([2, 3]) });
    expect(Object.getOwnPropertySymbols(forwarded as object)).not.toContain(Symbol.dispose);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes an RPC result even when reading its data fails', async () => {
    const { result, dispose } = disposableResult({
      get broken() { throw new Error('cannot read result'); },
    });
    await expect(forward(result)).rejects.toThrow('cannot read result');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('pumps a byte stream without disposing it before consumption', async () => {
    const { result, dispose } = disposableResult(new Response('streamed text').body!);
    const forwarded = await forward(result);
    expect(forwarded).toBeInstanceOf(ReadableStream);
    expect(forwarded).not.toBe(result);
    expect(dispose).not.toHaveBeenCalled();
    await expect(new Response(forwarded as ReadableStream).text()).resolves.toBe('streamed text');
  });

  it('retains a Response body and headers', async () => {
    const { result, dispose } = disposableResult(new Response('response body', {
      status: 202, headers: { 'X-Test': 'forwarded' },
    }));
    const forwarded = await forward(result) as Response;
    expect(forwarded).toBe(result);
    expect(forwarded.status).toBe(202);
    expect(forwarded.headers.get('X-Test')).toBe('forwarded');
    expect(dispose).not.toHaveBeenCalled();
    await expect(forwarded.text()).resolves.toBe('response body');
  });

  it('passes binary buffers and views through without copying them', async () => {
    const view = new Uint8Array([0, 255]);
    for (const bytes of [view.buffer, view]) {
      const { result, dispose } = disposableResult(bytes);
      expect(await forward(result)).toBe(result);
      expect(dispose).not.toHaveBeenCalled();
    }
  });

  it('keeps ownership of a stream embedded in an RPC object with the reply', async () => {
    const stream = new Response('nested stream').body!;
    const { result, dispose } = disposableResult({ stream });
    expect(await forward(result)).toBe(result);
    expect(dispose).not.toHaveBeenCalled();
    await expect(new Response(stream).text()).resolves.toBe('nested stream');
  });
});

describe('BrokeredServiceProxy RPC call lifetime', () => {
  const forward = (call: Promise<unknown>) => createProxy(() => call).run('m', {});

  it.each(['object', 'function'] as const)(
    'releases a rejected %s call pipeline and preserves the credit error',
    async (kind) => {
      const error = new Error('Hosted model credits are used up. You have used 0.00 of 0.00 credits.');
      const rejected = Promise.reject(error);
      const call = kind === 'function'
        ? Object.assign(() => {}, {
          then: rejected.then.bind(rejected),
          catch: rejected.catch.bind(rejected),
          finally: rejected.finally.bind(rejected),
          [Symbol.toStringTag]: 'Promise',
        })
        : rejected;
      const { result, dispose } = disposableResult(call);
      await expect(forward(result)).rejects.toBe(error);
      expect(dispose).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves the service error when disposing the call also throws', async () => {
    const error = new Error('credits used up');
    const { result, dispose } = disposableResult(Promise.reject(error), () => {
      throw new Error('already disconnected');
    });
    await expect(forward(result)).rejects.toBe(error);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('does not dispose the successful call that owns a streaming response', async () => {
    const { result, dispose } = disposableResult(Promise.resolve(new Response('stream remains usable').body!));
    const forwarded = await forward(result);
    expect(dispose).not.toHaveBeenCalled();
    await expect(new Response(forwarded as ReadableStream).text()).resolves.toBe('stream remains usable');
  });
});

describe('DynamicServiceBroker.invoke bounds and telemetry', () => {
  function blobsOf(write: ReturnType<typeof vi.fn>): string[] {
    expect(write).toHaveBeenCalledTimes(1);
    return write.mock.calls[0][0].blobs;
  }

  it.each(['closed', 'errored', 'cancelled'] as const)('records stream completion when %s', async (state) => {
    const { scope, settled, observabilityWrites } = createBroker();
    const cancelled = vi.fn();
    const stream = new ReadableStream({
      start(controller) {
        if (state === 'closed') {
          controller.enqueue(new TextEncoder().encode('a'));
          controller.close();
        } else if (state === 'errored') {
          controller.error(new Error('upstream disconnected'));
        }
      },
      cancel: cancelled,
    });
    const out = await invokeBrokeredVirtualService(scope, 'AIVirtualBinding', 'run', ['m', {}], async () => stream);
    if (state === 'cancelled') {
      await (out as ReadableStream).cancel('client disconnected');
    } else if (state === 'errored') {
      await expect(new Response(out as ReadableStream).text()).rejects.toThrow('upstream disconnected');
    } else {
      await expect(new Response(out as ReadableStream).text()).resolves.toBe('a');
    }
    await settled();
    if (state === 'cancelled') expect(cancelled).toHaveBeenCalledOnce();
    const blobs = blobsOf(observabilityWrites);
    expect([blobs[0], blobs[2], blobs[3]]).toEqual([
      'dynamic_service_broker_stream_closed', 'dynamic_service_broker', 'AIVirtualBinding.run',
    ]);
    // workerd may treat a client cancellation as a clean pipe completion.
    // Either way it must cancel the source and settle telemetry exactly once.
    if (state !== 'cancelled') {
      expect([blobs[1], blobs[4]]).toEqual(state === 'closed' ? ['info', 'ok'] : ['warn', 'error']);
    }
  });

  it('bounds a stuck in-process call without logging arguments', async () => {
    const { scope, errorWrites } = createBroker();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = DYNAMIC_SERVICE_BROKER_TIMEOUT_MS.AIVirtualBinding;
    DYNAMIC_SERVICE_BROKER_TIMEOUT_MS.AIVirtualBinding = 25;
    try {
      const pending = invokeBrokeredVirtualService(scope, 'AIVirtualBinding', 'run',
        ['m', { prompt: 'secret prompt' }], () => new Promise(() => {}));
      await expect(pending).rejects.toBeInstanceOf(DynamicServiceBrokerTimeoutError);
      await expect(pending).rejects.toThrow('DynamicServiceBroker: AIVirtualBinding.run did not return within 25 ms');
    } finally {
      DYNAMIC_SERVICE_BROKER_TIMEOUT_MS.AIVirtualBinding = previous;
    }
    expect(consoleError).toHaveBeenCalledOnce();
    expect(blobsOf(errorWrites).slice(0, 5)).toEqual([
      'dynamic_service_broker_invoke_failed', 'dynamic_service_broker', 'AIVirtualBinding.run', 'timeout',
      'DynamicServiceBrokerTimeoutError',
    ]);
    expect(JSON.stringify([errorWrites.mock.calls, consoleError.mock.calls])).not.toContain('secret prompt');
  });

  it.each([false, true])('logs and propagates an in-process error (synchronous: %s)', async (sync) => {
    const { scope, errorWrites } = createBroker();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error('Hosted model credits are used up.');
    await expect(invokeBrokeredVirtualService(scope, 'AIVirtualBinding', 'run',
      ['m', { prompt: 'secret prompt' }], () => {
        if (sync) throw error;
        return Promise.reject(error);
      })).rejects.toBe(error);
    expect(blobsOf(errorWrites).slice(0, 6)).toEqual([
      'dynamic_service_broker_invoke_failed', 'dynamic_service_broker', 'AIVirtualBinding.run', 'exception',
      'Error', 'Hosted model credits are used up.',
    ]);
    expect(JSON.stringify([errorWrites.mock.calls, consoleError.mock.calls])).not.toContain('secret prompt');
  });

  it('returns a refusal as a value, never a rejection, when the dispatcher opts in', async () => {
    const { scope, errorWrites } = createBroker();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = Object.assign(new Error('Hosted model credits are used up.'), { code: 'credits', cause: { x: 1 } });
    const out = await invokeBrokeredVirtualService(scope, 'AIVirtualBinding', 'run', ['m', {}],
      () => Promise.reject(error), { errorsAsValues: true });
    expect(out).toEqual({
      __brokerFailure: true, name: 'Error', message: 'Hosted model credits are used up.',
      fields: { code: 'credits' },
    });
    expect(blobsOf(errorWrites)[3]).toBe('exception');
  });

  it('the proxy rethrows a brokered failure locally and asks for value failures', async () => {
    const invoke = vi.fn(async () => ({
      __brokerFailure: true, name: 'TypeError', message: 'nope', fields: { code: 'X' },
    }));
    const failure = await createProxy(invoke).run('m', {}).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ name: 'TypeError', message: 'nope', code: 'X' });
    expect(invoke.mock.calls[0]?.[4]).toEqual({ errorsAsValues: true });
  });

  it('DynamicAnalysisAppService forwards appId and allowedR2Buckets props to MAIN_APP_BROKER', async () => {
    const invoke = vi.fn(async () => ({ ok: true, stdout: 'ok\n', stderr: '' }));
    const receiver = {
      env: { MAIN_APP_BROKER: { invoke } },
      ctx: {
        props: {
          orgId,
          workspaceId,
          appId: 'analytics--acme',
          allowedR2Buckets: ['freight-data'],
        },
        waitUntil: (task: Promise<unknown>) => { void task; },
      },
      serviceName: 'AnalysisAppService',
      callBroker: Reflect.get(DynamicAnalysisAppService.prototype, 'callBroker'),
    } as unknown as DynamicAnalysisAppService;
    await DynamicAnalysisAppService.prototype.runCode.call(receiver, { code: 'print("ok")' });
    expect(invoke).toHaveBeenCalledWith(
      'AnalysisAppService',
      {
        orgId,
        workspaceId,
        appId: 'analytics--acme',
        allowedR2Buckets: ['freight-data'],
      },
      'runCode',
      [{ code: 'print("ok")' }],
      { errorsAsValues: true },
    );
  });

  it('rejects services and methods before invoking any implementation', async () => {
    const { scope } = createBroker();
    const dispatch = vi.fn();
    await expect(invokeBrokeredVirtualService(scope, 'NoSuchService' as never, 'run', [], dispatch))
      .rejects.toThrow('Unsupported brokered virtual service');
    await expect(invokeBrokeredVirtualService(scope, 'AnalysisAppService', 'runNotebook', [], dispatch))
      .rejects.toThrow('Unsupported method runNotebook on AnalysisAppService');
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('DynamicServiceBroker.resolveLegacyIntegrationEnvVars', () => {
  it('decrypts workspace integrations and returns only exact requested legacy keys', async () => {
    const { broker, idFromName, getWorkspaceRecord, getWorkspaceIntegrations } = createBroker([
      {
        id: 'stripe-1',
        name: ' Production / Billing ',
        integration_type: 'stripe',
        credentials_encrypted: await encryptCredentials({ api_key: 'stripe-fixture' }, secretKey),
        config: '{}',
      },
      {
        id: 'notion-1',
        name: 'Docs',
        integration_type: 'notion',
        credentials_encrypted: await encryptCredentials({ access_token: 'notion-fixture' }, secretKey),
        config: '{}',
      },
    ]);

    const key = 'INT_STRIPE_PRODUCTION_BILLING_API_KEY';
    await expect(broker.resolveLegacyIntegrationEnvVars(orgId, workspaceId, [
      key, key, 'INT_STRIPE_PRODUCTION_BILLING_UNKNOWN', 'NOTION_API_KEY', 'INT_lowercase', 'INT_',
    ])).resolves.toEqual([{ key, value: 'stripe-fixture', isSecret: true }]);
    expect(idFromName).toHaveBeenCalledWith(orgId);
    expect(getWorkspaceRecord).toHaveBeenCalledWith(workspaceId);
    expect(getWorkspaceIntegrations).toHaveBeenCalledWith(workspaceId, expect.any(String));
  });

  it.each([
    ['', workspaceId, ['INT_STRIPE_TEST_API_KEY']],
    [orgId, ' ', ['INT_STRIPE_TEST_API_KEY']],
    [orgId, workspaceId, []],
    [orgId, workspaceId, ['NOT_AN_INTEGRATION_KEY', 'INT_', 'INT_BAD-NAME']],
  ] as const)('skips OrgDO for invalid inputs (%s, %s, %j)', async (org, workspace, keys) => {
    const { broker, idFromName } = createBroker();
    await expect(broker.resolveLegacyIntegrationEnvVars(org, workspace, [...keys])).resolves.toEqual([]);
    expect(idFromName).not.toHaveBeenCalled();
  });

  it('rejects a caller without the dispatcher capability before touching OrgDO', async () => {
    const { broker, idFromName } = createBroker();
    for (const forged of [undefined, '', 'forged', secretKey]) {
      await expect(
        broker.resolveWithCapability(orgId, workspaceId, ['INT_STRIPE_TEST_API_KEY'], forged as string),
      ).rejects.toThrow(/DO RPC capability check failed/);
    }
    expect(idFromName).not.toHaveBeenCalled();
  });

  it.each([null, 'other-org'])('skips the integration read for a mismatched workspace owner (%s)', async (owner) => {
    const { broker, getWorkspaceIntegrations } = createBroker([], owner);
    await expect(broker.resolveLegacyIntegrationEnvVars(orgId, workspaceId, ['INT_STRIPE_TEST_API_KEY']))
      .resolves.toEqual([]);
    expect(getWorkspaceIntegrations).not.toHaveBeenCalled();
  });

  it('uses the fresh stored BigQuery token and never returns its private service account JSON', async () => {
    const { broker, ensureFreshWorkspaceIntegration } = createBroker([{
      id: 'bigquery-1',
      name: 'Warehouse',
      integration_type: 'bigquery',
      token_expires_at: Date.now() + 60 * 60_000,
      credentials_encrypted: await encryptCredentials({
        access_token: 'bigquery-fixture',
        service_account_json: 'private-key-fixture',
      }, secretKey),
      config: '{"project_id":"example-project"}',
    }]);

    await expect(broker.resolveLegacyIntegrationEnvVars(orgId, workspaceId, [
      'INT_BIGQUERY_WAREHOUSE_ACCESS_TOKEN',
      'INT_BIGQUERY_WAREHOUSE_PROJECT_ID',
      'INT_BIGQUERY_WAREHOUSE_SERVICE_ACCOUNT_JSON',
    ])).resolves.toEqual([
      { key: 'INT_BIGQUERY_WAREHOUSE_ACCESS_TOKEN', value: 'bigquery-fixture', isSecret: true },
      { key: 'INT_BIGQUERY_WAREHOUSE_PROJECT_ID', value: 'example-project', isSecret: true },
    ]);
    expect(ensureFreshWorkspaceIntegration).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'expired', expiresInMs: -60_000, accessToken: 'stale-token' },
    { state: 'expiring', expiresInMs: 5 * 60_000, accessToken: 'stale-token' },
    { state: 'missing an expiry', expiresInMs: null, accessToken: 'stale-token' },
    { state: 'missing an access token', expiresInMs: 60 * 60_000, accessToken: undefined },
  ])('hydrates the refreshed token when matching BigQuery is $state', async ({ expiresInMs, accessToken }) => {
    const record = {
      id: 'bigquery-erp',
      name: 'ERP',
      integration_type: 'bigquery',
      token_expires_at: expiresInMs === null ? null : Date.now() + expiresInMs,
      credentials_encrypted: await encryptCredentials({
        access_token: accessToken,
        service_account_json: 'private-key-fixture',
      }, secretKey),
      config: '{"project_id":"example-project"}',
    };
    const { broker, ensureFreshWorkspaceIntegration } = createBroker([
      { ...record, id: 'bigquery-unrelated', name: 'Other warehouse', token_expires_at: Date.now() - 60_000 },
      record,
    ]);
    ensureFreshWorkspaceIntegration.mockResolvedValueOnce({
      ...record,
      token_expires_at: Date.now() + 60 * 60_000,
      credentials_encrypted: await encryptCredentials({ access_token: 'fresh-token' }, secretKey),
    });

    const key = 'INT_BIGQUERY_ERP_ACCESS_TOKEN';
    await expect(broker.resolveLegacyIntegrationEnvVars(orgId, workspaceId, [key]))
      .resolves.toEqual([{ key, value: 'fresh-token', isSecret: true }]);
    expect(ensureFreshWorkspaceIntegration).toHaveBeenCalledExactlyOnceWith(workspaceId, 'bigquery-erp', expect.any(String));
  });

  it('refreshes matching OAuth integrations with an expiring token', async () => {
    const credentials_encrypted = await encryptCredentials({ access_token: 'stored-token' }, secretKey);
    const expiring = { token_expires_at: Date.now() + 60_000, credentials_encrypted, config: '{}' };
    const { broker, ensureFreshWorkspaceIntegration } = createBroker([
      { ...expiring, id: 'notion-oauth', name: 'Docs', integration_type: 'notion' },
      { ...expiring, id: 'notion-no-expiry', name: 'Notes', integration_type: 'notion', token_expires_at: null },
      { ...expiring, id: 'salesforce-oauth', name: 'Sales', integration_type: 'salesforce', auth_method: 'oauth2' },
      { ...expiring, id: 'salesforce-api-key', name: 'Test', integration_type: 'salesforce', auth_method: 'api_key' },
    ]);

    const keys = [
      'INT_NOTION_DOCS_API_KEY', 'INT_NOTION_NOTES_API_KEY',
      'INT_SALESFORCE_SALES_ACCESS_TOKEN', 'INT_SALESFORCE_TEST_ACCESS_TOKEN',
    ];
    await expect(broker.resolveLegacyIntegrationEnvVars(orgId, workspaceId, keys))
      .resolves.toEqual(keys.map((key) => ({ key, value: 'stored-token', isSecret: true })));
    expect(ensureFreshWorkspaceIntegration.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [workspaceId, 'notion-oauth'],
      [workspaceId, 'salesforce-oauth'],
    ]);
  });

  it('uses stored values and resolves other integrations if the refresh RPC fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { broker, ensureFreshWorkspaceIntegration } = createBroker([
      {
        id: 'bigquery-erp',
        name: 'ERP',
        integration_type: 'bigquery',
        token_expires_at: null,
        credentials_encrypted: await encryptCredentials({ access_token: 'stored-token' }, secretKey),
        config: '{}',
      },
      {
        id: 'stripe-1',
        name: 'Billing',
        integration_type: 'stripe',
        credentials_encrypted: await encryptCredentials({ api_key: 'stripe-fixture' }, secretKey),
        config: '{}',
      },
    ]);
    ensureFreshWorkspaceIntegration.mockRejectedValueOnce(new Error('RPC temporarily unavailable'));

    await expect(broker.resolveLegacyIntegrationEnvVars(orgId, workspaceId, [
      'INT_BIGQUERY_ERP_ACCESS_TOKEN', 'INT_STRIPE_BILLING_API_KEY',
    ])).resolves.toEqual([
      { key: 'INT_BIGQUERY_ERP_ACCESS_TOKEN', value: 'stored-token', isSecret: true },
      { key: 'INT_STRIPE_BILLING_API_KEY', value: 'stripe-fixture', isSecret: true },
    ]);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      '[DynamicServiceBroker] Failed to request integration token refresh',
      { orgId, workspaceId, integrationId: 'bigquery-erp' },
    );
  });

  it('skips unrelated records and lets valid records hydrate when another credential cannot be decrypted', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { broker } = createBroker([
      { id: 'unrelated', name: 'Unrelated', integration_type: 'stripe', credentials_encrypted: 'invalid', config: '{}' },
      { id: 'broken', name: 'Broken', integration_type: 'stripe', credentials_encrypted: 'invalid', config: '{}' },
      {
        id: 'working',
        name: 'Working',
        integration_type: 'stripe',
        credentials_encrypted: await encryptCredentials({ api_key: 'working-fixture' }, secretKey),
        config: '{}',
      },
    ]);

    await expect(broker.resolveLegacyIntegrationEnvVars(orgId, workspaceId, [
      'INT_STRIPE_BROKEN_API_KEY', 'INT_STRIPE_WORKING_API_KEY',
    ])).resolves.toEqual([
      { key: 'INT_STRIPE_WORKING_API_KEY', value: 'working-fixture', isSecret: true },
    ]);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      '[DynamicServiceBroker] Failed to resolve legacy integration env vars',
      { orgId, workspaceId, integrationId: 'broken' },
    );
  });

  it('keeps secret hydration outside the virtual service invoke allowlist', async () => {
    const { broker, idFromName } = createBroker();
    await expect(broker.invoke('ConnectionsService', { orgId, workspaceId }, 'resolveLegacyIntegrationEnvVars', [
      orgId, workspaceId, ['INT_STRIPE_TEST_API_KEY'],
    ])).rejects.toThrow('Unsupported method resolveLegacyIntegrationEnvVars on ConnectionsService');
    expect(idFromName).not.toHaveBeenCalled();
  });
});
