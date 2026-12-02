import { describe, expect, it, vi } from 'vitest';
import { handleLiveAuthority } from '../../dispatcher/src/index';
import { deriveLiveSourceSecret } from '../../dispatcher/src/dynamic/live-protocol';
import { decodeLiveValue, encodeLiveValue } from '../../dispatcher/src/dynamic/live-wire';
import { sha256HexString, signMigrationRequest } from '../../dispatcher/src/dynamic/migration-protocol';

const APP = 'synthetic-live--test';
const MASTER = 'synthetic-master-secret';
const PATH = '/__chiridion_migrate/live-forward';

async function forward(reply: unknown) {
  const releaseCall = vi.fn();
  const releaseStub = vi.fn();
  const call = Object.assign(Promise.resolve(reply), { [Symbol.dispose]: releaseCall });
  const rpcCall = vi.fn(() => call);
  const stub = { rpcCall, [Symbol.dispose]: releaseStub };
  const pointer = {
    runtime_mode: 'dynamic', bundle_r2_key: 'synthetic-bundle.json',
    live_migration: { migrationId: 'generation', state: 'committed', objectId: 'name:global', className: 'Store' },
  };
  const env = {
    MIGRATION_HMAC_SECRET: MASTER,
    R2_BUCKET: { get: vi.fn(async () => ({ json: async () => pointer })) },
    TENANT_DO_SUPERVISOR: { idFromName: (name: string) => name, get: () => stub },
  } as unknown as Parameters<typeof handleLiveAuthority>[1];
  const body = JSON.stringify({
    dispatchScriptName: APP, className: 'Store', objectId: 'name:global',
    migrationId: 'generation', kind: 'rpc', method: 'work', args: encodeLiveValue(['input']), hop: 1,
  });
  const timestamp = Date.now();
  const signature = await signMigrationRequest(await deriveLiveSourceSecret(MASTER, APP), `${PATH}:${await sha256HexString(body)}`, timestamp);
  const request = new Request(`https://synthetic.invalid${PATH}`, {
    method: 'POST', body, headers: {
      'content-type': 'application/json', 'x-chiridion-migration-ts': String(timestamp), 'x-chiridion-migration-sig': signature,
    },
  });
  const response = await handleLiveAuthority(request, env, { waitUntil: () => { throw new Error('Live JSON RPC must not retain streams'); } });
  return { response: response!, rpcCall, releaseCall, releaseStub };
}

describe('live authority RPC ownership', () => {
  it('forwards the detached value and releases both call pipeline and supervisor stub', async () => {
    const result = await forward({ ok: true, value: { answer: 42 } });
    expect(result.response.status).toBe(200);
    expect(decodeLiveValue((await result.response.json<{value: unknown}>()).value)).toEqual({ answer: 42 });
    expect(result.rpcCall).toHaveBeenCalledWith(expect.any(Object), 'work', ['input'], { errorsAsValues: true });
    expect(result.releaseCall).toHaveBeenCalledOnce();
    expect(result.releaseStub).toHaveBeenCalledOnce();
  });

  it('keeps customer failures as values across RPC and releases the failed pipeline', async () => {
    const result = await forward({ ok: false, error: { __brokerFailure: true, name: 'RangeError', message: 'missing item' } });
    expect(result.response.status).toBe(422);
    expect(await result.response.json()).toMatchObject({ ok: false, customerError: true, name: 'RangeError', error: 'missing item' });
    expect(result.rpcCall).toHaveBeenCalledWith(expect.any(Object), 'work', ['input'], { errorsAsValues: true });
    expect(result.releaseCall).toHaveBeenCalledOnce();
    expect(result.releaseStub).toHaveBeenCalledOnce();
  });

  it('rejects unsupported live capabilities before releasing their RPC owner', async () => {
    const result = await forward({ ok: true, value: new ReadableStream() });
    expect(result.response.status).toBe(422);
    expect(await result.response.json()).toMatchObject({ ok: false, error: 'Unsupported live RPC capability' });
    expect(result.releaseCall).toHaveBeenCalledOnce();
    expect(result.releaseStub).toHaveBeenCalledOnce();
  });
});
