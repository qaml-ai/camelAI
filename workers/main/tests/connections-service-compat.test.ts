import { describe, expect, it, vi } from 'vitest';
import {
  CONNECTIONS_BINDING_DISABLED_CODE,
  CONNECTIONS_BINDING_DISABLED_MESSAGE,
} from '../../../src/lib/connections-binding';
import { ConnectionsService, createConnectionsService } from '../src/connections-service';

describe('ConnectionsService compatibility', () => {
  it('fails closed when CONNECTIONS_BINDING_ENABLED is false', async () => {
    const service = createConnectionsService({
      env: { CONNECTIONS_BINDING_ENABLED: 'false' } as never,
      props: { orgId: 'org_1', workspaceId: 'ws_1' },
      waitUntil: () => {},
    });

    await expect(service.list()).rejects.toMatchObject({
      message: CONNECTIONS_BINDING_DISABLED_MESSAGE,
      status: 503,
      code: CONNECTIONS_BINDING_DISABLED_CODE,
    });
    const calls = [
      () => service.get('db'),
      () => service.tools('db'),
      () => service.methods(),
      () => service.find('db'),
      () => service.test('db'),
      () => service.verify('db'),
      () => service.invoke({ connection: 'db', method: 'query' }),
      () => service.__invoke({ connection: 'db', method: 'query' }),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({
        code: CONNECTIONS_BINDING_DISABLED_CODE,
        status: 503,
      });
    }
  });

  it('keeps the legacy hidden invoke entrypoint for already-deployed apps', async () => {
    const legacyInvokeMethod = ['_', '_', 'invoke'].join('');
    const invoke = vi.fn(async (request: unknown) => ({ ok: true, request }));
    const service = { invoke };
    const request = {
      connection: 'remoteMcpAdmin',
      method: 'getDashboardSummary',
      input: { date: '2026-05-29' },
    };

    const result = await (ConnectionsService.prototype as any)[legacyInvokeMethod].call(
      service,
      request,
    );

    expect(result).toEqual({ ok: true, request });
    expect(invoke).toHaveBeenCalledWith(request);
  });
});
