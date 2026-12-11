import { testRuntime } from '@camelai/run/testing';
import { env as bindings } from 'cloudflare:test';
import { Buffer } from 'node:buffer';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_AGENT_TOOLS_PATH, decodeAgentToolIdentity } from '../src/app-agent-tools';
import { createAppAgentToolVerifier } from '../src/agent-runtime/app-agent-tool-verifier';
import type { TestEnv } from './test-helpers';

const env = { AGENT_RUNTIME_V2_TENANT: 'tenant', WORKER_BASE_URL: 'https://staging.camelai.dev', ORG: (bindings as unknown as TestEnv).ORG };
// Staging shares production camelRun (its own tenant), so the issuer is the prod URL.
const issuer = 'https://run.camelai.com/v2';
const audience = 'https://orders.example.test' + APP_AGENT_TOOLS_PATH;
const call = { appId: 'orders--acme', orgId: 'org-1', url: audience + '?session=test' };
const context = {
  app: call.appId, org: call.orgId, workspace: 'ws', key: '相棒', billing: 'hosted', thread: 'thread',
  locale: '日本語', custom: { org: 'nested' },
};
const identity = { agent: 'agt_runtime_id', context, tenant: env.AGENT_RUNTIME_V2_TENANT };

let runtime: Awaited<ReturnType<typeof testRuntime>>;
beforeAll(async () => { runtime = await testRuntime({ url: issuer }); });
let verify: ReturnType<typeof createAppAgentToolVerifier>;
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(() => {
  // Build a real Request first so workerd rejects fetch options it does not implement, as production fetch does.
  fetcher = vi.fn<typeof fetch>((input, init) => runtime.fetch(new Request(input, init)));
  verify = createAppAgentToolVerifier(fetcher);
});

async function check(claims: Record<string, unknown> = {}, appInstanceId?: string | null, workspaceId?: string) {
  const token = await runtime.token(identity, audience, { claims });
  return verify(env, { ...call, token, appInstanceId, workspaceId });
}

describe('app agent tool JWT verification', () => {
  it('returns null for an absent, malformed or incomplete app identity header', () => {
    for (const header of [null, '!', btoa('irrelevant'), btoa('{}').replace(/=+$/, '')]) {
      expect(decodeAgentToolIdentity(header)).toBeNull();
    }
  });

  it('projects the signed identity and excludes platform context and unrelated claims', async () => {
    const approval = { input: 'in-1', by: { id: 'reviewer' }, at: 123 };
    const origin = { channel: 'slack' };
    expect(await check({
      sub: 'account', act: 'visitor', req: 'run', tcid: 'call', aud: ['alternate', audience], approval, origin,
    })).toEqual({
      ok: true, identity: {
        agent: '相棒', subject: 'account', actor: 'visitor', context: { locale: '日本語', custom: { org: 'nested' } },
        runId: 'run', toolCallId: 'call', approval, origin,
      },
    });
  });

  it('represents the default subject and absent call metadata as null during discovery', async () => {
    expect(await check()).toMatchObject({
      ok: true, identity: { subject: null, actor: null, runId: null, toolCallId: null, approval: null, origin: null },
    });
  });

  it('decodes approval and origin objects, nulls, and headers from an older main worker', () => {
    const base = { agent: 'chat', context: {}, subject: null, actor: null, runId: null, toolCallId: null };
    const decode = (fields: Record<string, unknown>) =>
      decodeAgentToolIdentity(Buffer.from(JSON.stringify({ ...base, ...fields })).toString('base64url'));
    const claims = { approval: { input: 'in-1', by: { id: 'reviewer' }, at: 123 }, origin: { channel: 'slack' } };
    const absent = { approval: null, origin: null };
    expect(decode(claims)).toEqual({ ...base, ...claims });
    expect(decode({})).toEqual({ ...base, ...absent });
    expect(decode(absent)).toEqual({ ...base, ...absent });
    expect(decode({ approval: 'yes' })).toBeNull();
    expect(decode({ origin: [] })).toBeNull();
  });

  it.each(['ws', undefined])('admits a matching or omitted dispatcher workspace (%j)', async workspaceId => {
    expect((await check({}, undefined, workspaceId)).ok).toBe(true);
  });

  it.each(['other', ''])('refuses an invalid dispatcher workspace (%j)', async workspaceId => {
    expect(await check({}, undefined, workspaceId)).toEqual({ ok: false, reason: 'wrong_workspace' });
  });

  it('admits a matching instance and forwards only custom context', async () => {
    const result = await check({ ctx: { ...context, app: `${call.appId}@current`, appInstance: 'custom' } }, 'current');
    expect(result.ok && result.identity.context).toEqual({ locale: '日本語', custom: { org: 'nested' }, appInstance: 'custom' });
  });

  it('skips the registration lookup for an old dispatcher', async () => {
    const token = await runtime.token(identity, audience);
    const org = vi.spyOn(env.ORG, 'idFromName');
    try {
      expect((await verify(env, { ...call, token, appRegistration: undefined })).ok).toBe(true);
      expect(org).not.toHaveBeenCalled();
    } finally {
      org.mockRestore();
    }
  });

  it.each([call.appId, `${call.appId}@previous`])('refuses signed app %j even when custom appInstance matches', async app => {
    const current = 'c8e1137a-15a6-4df3-b869-6acc4fb34d3b';
    expect(await check({ ctx: { ...context, app, appInstance: current } }, current)).toEqual({ ok: false, reason: 'wrong_app_instance' });
  });

  it.each([undefined, null, ''])('preserves custom appInstance context for unscoped instance %j', async appInstanceId => {
    const result = await check({ ctx: { ...context, appInstance: 'custom' } }, appInstanceId);
    expect(result.ok && result.identity.context).toEqual({ locale: '日本語', custom: { org: 'nested' }, appInstance: 'custom' });
  });

  it('verifies with runtime keys without consulting or populating the shared Cache API', async () => {
    const read = vi.spyOn(caches.default, 'match');
    const write = vi.spyOn(caches.default, 'put');
    try {
      expect((await check()).ok).toBe(true);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });

  it.each([
    ['invalid_token', { iss: issuer + '/' }],
    ['invalid_token', { aud: audience + '/' }],
    ['invalid_token', { aud: call.url }],
    ['invalid_token', { aud: ['https://other.test' + APP_AGENT_TOOLS_PATH] }],
    ['invalid_token', { exp: 1 }],
    ['invalid_token', { exp: 'tomorrow' }],
    ['invalid_token', { iat: 9_999_999_999 }],
    ['invalid_token', { nbf: 9_999_999_999 }],
    ['invalid_token', { nbf: '0' }],
    ['invalid_token', { tenant: 'another' }],
    ['wrong_app', { ctx: { ...context, app: 'another--acme' } }],
    ['wrong_org', { ctx: { ...context, org: 'another' } }],
    ['malformed_token', { ctx: { ...context, key: null } }],
    ['malformed_token', { approval: { input: 'in-1', by: {}, at: 'now' } }],
    ['malformed_token', { approval: { input: 'in-1', by: 'reviewer', at: 1 } }],
    ['malformed_token', { approval: { by: {}, at: 1 } }],
    ['malformed_token', { approval: null }],
    ['malformed_token', { origin: 'channel' }],
    ['malformed_token', { origin: null }],
  ] as const)('rejects %s (%j)', async (reason, claims) => {
    expect(await check(claims)).toEqual({ ok: false, reason });
  });

  it('accepts an expiry inside the 60-second skew', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await check({ iat: now - 150, exp: now - 30 })).ok).toBe(true);
  });

  it('rejects a signature from another key with the same kid', async () => {
    const other = await testRuntime({ url: issuer });
    const token = await other.token(identity, audience, { header: { kid: runtime.jwk.kid } });
    expect(await verify(env, { ...call, token }))
      .toEqual({ ok: false, reason: 'invalid_token' });
  });

  it('rejects malformed tokens before fetching keys', async () => {
    for (const token of ['invalid', 'e30.e30.AA', 'bnVsbA.e30.AA', 'eyJraWQiOiJrIn0.bnVsbA.AA']) {
      expect(await verify(env, { ...call, token })).toEqual({ ok: false, reason: 'malformed_token' });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects a non-EdDSA alg before fetching keys', async () => {
    const token = await runtime.token(identity, audience, { header: { alg: 'HS256' } });
    expect(await verify(env, { ...call, token }))
      .toEqual({ ok: false, reason: 'invalid_token' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reuses keys and throttles unknown kids before and after a rotation', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const old = { ...call, token: await runtime.token(identity, audience) };
      expect((await verify(env, old)).ok).toBe(true);
      expect((await verify(env, old)).ok).toBe(true);
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(issuer + '/.well-known/jwks.json',
        expect.objectContaining({ signal: expect.any(AbortSignal), cache: 'no-store' }));

      const rotated = await testRuntime({ url: issuer });
      fetcher.mockImplementation(rotated.fetch);
      const current = { ...call, token: await rotated.token(identity, audience) };
      for (let index = 0; index < 5; index++) {
        const token = await rotated.token(identity, audience, { header: { kid: 'missing-' + index } });
        expect(await verify(env, { ...call, token })).toEqual({ ok: false, reason: 'invalid_token' });
      }
      expect(fetcher).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 10_001);
      expect((await verify(env, current)).ok).toBe(true);
      expect((await verify(env, current)).ok).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(await verify(env, old)).toEqual({ ok: false, reason: 'invalid_token' });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('distinguishes configuration and JWKS failures, and bounds refetches during an outage', async () => {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const input = { ...call, token: await runtime.token(identity, audience) };
    expect(await verify({ ORG: env.ORG }, input)).toEqual({ ok: false, reason: 'not_configured' });
    expect(fetcher).not.toHaveBeenCalled();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const unknown = { ...call, token: await runtime.token(identity, audience, { header: { kid: 'missing' } }) };
      expect(await verify(env, unknown)).toEqual({ ok: false, reason: 'jwks_unavailable' });
      clock.mockReturnValue(now + 9_999);
      expect(await verify(env, unknown)).toEqual({ ok: false, reason: 'jwks_unavailable' });
      expect(fetcher).toHaveBeenCalledOnce();
      clock.mockReturnValue(now + 10_001);
      expect((await verify(env, input)).ok).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('refuses redirected keys and logs why the keys are unreadable', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      fetcher.mockResolvedValueOnce(Response.redirect('https://keys.example.test/jwks.json', 302));
      const input = { ...call, token: await runtime.token(identity, audience) };
      expect(await verify(env, input)).toEqual({ ok: false, reason: 'jwks_unavailable' });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(issuer + '/.well-known/jwks.json',
        expect.objectContaining({ redirect: 'manual' }));
      expect(log).toHaveBeenCalledWith('[app-agent-tools] Could not read camelRun keys:',
        expect.objectContaining({ message: 'JWKS request failed: HTTP 302' }));
    } finally {
      log.mockRestore();
    }
  });
});
