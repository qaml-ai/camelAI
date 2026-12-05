import { testRuntime } from '@camelai/run/testing';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_AGENT_TOOLS_PATH, decodeAgentToolIdentity } from '../src/app-agent-tools';
import { verifyAppAgentToolCall } from '../src/agent-runtime/app-agent-tool-verifier';
import { v2RuntimeUrl } from '../src/agent-runtime/runtime-api';

const env = { AGENT_RUNTIME_V2_TENANT: 'tenant', WORKER_BASE_URL: 'https://staging.camelai.dev' };
const issuer = v2RuntimeUrl(env);
const audience = 'https://orders.example.test' + APP_AGENT_TOOLS_PATH;
const call = { appId: 'orders--acme', orgId: 'org-1', url: audience + '?session=test' };
const context = {
  app: call.appId, org: call.orgId, workspace: 'ws', key: '相棒', billing: 'hosted', thread: 'thread',
  locale: '日本語', custom: { org: 'nested' },
};
const identity = { agent: 'agt_runtime_id', context, tenant: env.AGENT_RUNTIME_V2_TENANT };

let runtime: Awaited<ReturnType<typeof testRuntime>>;
beforeAll(async () => { runtime = await testRuntime({ url: issuer }); });
beforeEach(async () => { await caches.default.delete(issuer + '/.well-known/jwks.json'); });

async function check(claims: Record<string, unknown> = {}) {
  const token = await runtime.token(identity, audience, { claims });
  return verifyAppAgentToolCall(env, { ...call, token }, runtime.fetch);
}

describe('app agent tool JWT verification', () => {
  it('returns null for an absent, malformed or incomplete app identity header', () => {
    for (const header of [null, '!', btoa('irrelevant'), btoa('{}').replace(/=+$/, '')]) {
      expect(decodeAgentToolIdentity(header)).toBeNull();
    }
  });

  it('projects the signed identity and excludes platform context and unrelated claims', async () => {
    expect(await check({
      sub: 'account', act: 'visitor', req: 'run', tcid: 'call', aud: ['alternate', audience], origin: 'extra',
    })).toEqual({
      ok: true, identity: {
        agent: '相棒', subject: 'account', actor: 'visitor', context: { locale: '日本語', custom: { org: 'nested' } },
        runId: 'run', toolCallId: 'call',
      },
    });
  });

  it('represents the default subject and absent call metadata as null during discovery', async () => {
    expect(await check()).toMatchObject({
      ok: true, identity: { subject: null, actor: null, runId: null, toolCallId: null },
    });
  });

  it.each([
    ['wrong_issuer', { iss: issuer + '/' }],
    ['wrong_audience', { aud: audience + '/' }],
    ['wrong_audience', { aud: call.url }],
    ['wrong_audience', { aud: ['https://other.test' + APP_AGENT_TOOLS_PATH] }],
    ['expired', { exp: 1 }],
    ['invalid_time', { exp: 'tomorrow' }],
    ['invalid_time', { iat: 9_999_999_999 }],
    ['invalid_time', { nbf: 9_999_999_999 }],
    ['invalid_time', { nbf: '0' }],
    ['wrong_tenant', { tenant: 'another' }],
    ['wrong_app', { ctx: { ...context, app: 'another--acme' } }],
    ['wrong_org', { ctx: { ...context, org: 'another' } }],
    ['malformed_token', { ctx: { ...context, key: null } }],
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
    expect(await verifyAppAgentToolCall(env, { ...call, token }, runtime.fetch))
      .toEqual({ ok: false, reason: 'invalid_signature' });
  });

  it('rejects a non-EdDSA alg before fetching keys', async () => {
    const fetcher = vi.fn(runtime.fetch);
    const token = await runtime.token(identity, audience, { header: { alg: 'HS256' } });
    expect(await verifyAppAgentToolCall(env, { ...call, token }, fetcher))
      .toEqual({ ok: false, reason: 'invalid_algorithm' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reuses cached JWKS, refreshes once on rotation and caches the new key', async () => {
    const fetcher = vi.fn(runtime.fetch);
    const old = { ...call, token: await runtime.token(identity, audience) };
    expect((await verifyAppAgentToolCall(env, old, fetcher)).ok).toBe(true);
    expect((await verifyAppAgentToolCall(env, old, fetcher)).ok).toBe(true);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(issuer + '/.well-known/jwks.json',
      expect.objectContaining({ signal: expect.any(AbortSignal), cache: 'no-store' }));

    const rotated = await testRuntime({ url: issuer });
    fetcher.mockImplementation(rotated.fetch);
    const current = { ...call, token: await rotated.token(identity, audience) };
    expect((await verifyAppAgentToolCall(env, current, fetcher)).ok).toBe(true);
    expect((await verifyAppAgentToolCall(env, current, fetcher)).ok).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await verifyAppAgentToolCall(env, old, fetcher)).toEqual({ ok: false, reason: 'unknown_kid' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('distinguishes an unconfigured tenant from an unavailable JWKS endpoint', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 503 }));
    const input = { ...call, token: await runtime.token(identity, audience) };
    expect(await verifyAppAgentToolCall({}, input, fetcher)).toEqual({ ok: false, reason: 'not_configured' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await verifyAppAgentToolCall(env, input, fetcher)).toEqual({ ok: false, reason: 'jwks_unavailable' });
  });
});
