import { describe, expect, it } from 'vitest';
import { createDataProxyService } from '../src/data-proxy-service.js';
import { fakeDbQueryContainerNamespace } from './fake-db-query-container.js';

const props = { orgId: 'org-one', workspaceId: 'workspace-one' };
const credentials = { host: 'db.example.com', user: 'user', password: 'password' };

describe('DataProxyService in-process implementation', () => {
  it('runs all query engines in the caller workspace and preserves result envelopes', async () => {
    const fake = fakeDbQueryContainerNamespace(() => ({
      ok: true, rows: [{ value: 1 }], fields: [{ name: 'value' }],
      rowCount: 1, truncated: false, durationMs: 1,
    }));
    const service = createDataProxyService({
      env: { DB_QUERY_SANDBOX: fake.namespace } as never,
      props,
      waitUntil: () => {},
    });

    await expect(service.mssqlQuery({
      server: credentials.host, user: credentials.user, password: credentials.password,
      query: 'SELECT 1', mode: 'read',
    })).resolves.toEqual({ ok: true, data: { recordset: [{ value: 1 }] } });
    await expect(service.postgresQuery({ ...credentials, query: 'SELECT 1', mode: 'read' }))
      .resolves.toEqual({ ok: true, data: { recordset: [{ value: 1 }] } });
    await expect(service.mysqlQuery({ ...credentials, query: 'SELECT 1', mode: 'read' }))
      .resolves.toEqual({ ok: true, data: { recordset: [{ value: 1 }] } });

    expect(fake.names).toEqual(Array(3).fill('ws-workspace-one'));
    expect(fake.calls.map(({ request }) => request.engine)).toEqual(['mssql', 'postgres', 'mysql']);
  });

  it('returns query errors with their database metadata instead of rejecting', async () => {
    const fake = fakeDbQueryContainerNamespace(() => ({
      ok: false,
      error: { message: 'connection refused', status: 503, code: 'ECONNREFUSED', number: 42 },
    }));
    const service = createDataProxyService({
      env: { DB_QUERY_SANDBOX: fake.namespace } as never,
      props,
      waitUntil: () => {},
    });

    await expect(service.postgresQuery({ ...credentials, query: 'SELECT 1', mode: 'read' }))
      .resolves.toEqual({
        ok: false,
        error: { message: 'connection refused', status: 503, code: 'ECONNREFUSED', number: 42 },
      });
  });
});
