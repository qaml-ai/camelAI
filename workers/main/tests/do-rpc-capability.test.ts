import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { createOrg, createUser, type TestEnv } from './test-helpers';
import { OrgDO } from '../src/identity/org-do';
import { WorkspaceDO } from '../src/workspace';
import { decryptCredentials, encryptCredentials } from '../../../src/lib/integration-crypto';
import {
  assertDoRpcCapability,
  mintDoRpcCapability,
  type DoRpcCapabilityMethod,
} from '../../../src/lib/do-rpc-capability';

type CapEnv = TestEnv & { INTEGRATION_SECRET_KEY: string; DO_RPC_CAPABILITY_KEY: string };
const testEnv = env as unknown as CapEnv;
const testEmail = () => `dorpc-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

const CAPABILITY_REJECTED = /DO RPC capability check failed/;

/**
 * Hand expect() a native promise, never the RPC stub's RpcPromise: probing
 * properties on an RpcPromise pipelines new RPC calls whose rejections would
 * surface as unhandled.
 */
async function settled<T>(rpc: Promise<T>): Promise<T> {
  return await rpc;
}

/** Every token a foreign Worker could plausibly forge without DO_RPC_CAPABILITY_KEY. */
async function forgedCapabilities(method: DoRpcCapabilityMethod): Promise<unknown[]> {
  const otherMethod: DoRpcCapabilityMethod =
    method === 'OrgDO.getLlmProviderConfig' ? 'OrgDO.getWorkspaceIntegrations' : 'OrgDO.getLlmProviderConfig';
  return [
    undefined,
    '',
    'not-a-capability',
    // The integration master key itself must not work as a capability.
    testEnv.INTEGRATION_SECRET_KEY,
    // A capability for a different method must not be replayable.
    await mintDoRpcCapability(testEnv, otherMethod),
    // A capability minted with a different key (an attacker's own secret).
    await mintDoRpcCapability({ DO_RPC_CAPABILITY_KEY: 'attacker-chosen-key' }, method),
  ];
}

async function setupOrg() {
  const { userId } = await createUser(testEnv, testEmail(), 'password', 'DO RPC User');
  const { org, defaultWorkspaceId } = await createOrg(testEnv, 'DO RPC Org', userId);
  const workspaceId = defaultWorkspaceId as string;
  const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
  const workspaceStub = testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(workspaceId));
  return { userId, org, workspaceId, orgStub, workspaceStub };
}

describe('do-rpc-capability helpers', () => {
  it('fails closed when DO_RPC_CAPABILITY_KEY is not configured', async () => {
    await expect(mintDoRpcCapability({}, 'OrgDO.getLlmProviderConfig')).rejects.toThrow(
      /DO_RPC_CAPABILITY_KEY is not configured/,
    );
    const token = await mintDoRpcCapability(testEnv, 'OrgDO.getLlmProviderConfig');
    await expect(assertDoRpcCapability({}, 'OrgDO.getLlmProviderConfig', token)).rejects.toThrow(
      /DO_RPC_CAPABILITY_KEY is not configured/,
    );
  });

  it('binds each capability to one method and never reveals the key', async () => {
    const a = await mintDoRpcCapability(testEnv, 'OrgDO.getLlmProviderConfig');
    const b = await mintDoRpcCapability(testEnv, 'OrgDO.getAppEnvVarsForDeploy');
    expect(a).not.toBe(b);
    expect(a).not.toContain(testEnv.DO_RPC_CAPABILITY_KEY);
    await expect(assertDoRpcCapability(testEnv, 'OrgDO.getLlmProviderConfig', a)).resolves.toBeUndefined();
    await expect(assertDoRpcCapability(testEnv, 'OrgDO.getLlmProviderConfig', b)).rejects.toThrow(
      CAPABILITY_REJECTED,
    );
  });
});

describe('integration master key is not reachable over DO RPC', () => {
  it('has no prototype method that returns key material or mints tokens', () => {
    const orgMethods = Object.getOwnPropertyNames(OrgDO.prototype);
    for (const name of [
      'getIntegrationSecretKey',
      'hydrateBigQueryCredentials',
      'refreshNotionToken',
      'refreshGoogleAnalyticsToken',
      // Legacy org-level getters of encrypted blobs; no callers.
      'getIntegrations',
      'getIntegration',
    ]) {
      expect(orgMethods, `OrgDO.${name} must not be RPC-reachable`).not.toContain(name);
    }
    const workspaceMethods = Object.getOwnPropertyNames(WorkspaceDO.prototype);
    for (const name of ['hydrateBigQueryCredentials', 'refreshNotionToken']) {
      expect(workspaceMethods, `WorkspaceDO.${name} must not be RPC-reachable`).not.toContain(name);
    }
    // Nothing on the RPC surface is even named like a key getter.
    for (const name of [...orgMethods, ...workspaceMethods]) {
      expect(name).not.toMatch(/secretkey|masterkey|integrationsecret/i);
    }
  });

  it('rejects a foreign call to getIntegrationSecretKey over the stub', async () => {
    const { orgStub } = await setupOrg();
    const stub = orgStub as unknown as { getIntegrationSecretKey(): Promise<unknown> };
    let leaked: unknown = null;
    let error: unknown = null;
    try {
      leaked = await stub.getIntegrationSecretKey();
    } catch (caught) {
      error = caught;
    }
    expect(leaked).toBeNull();
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(testEnv.INTEGRATION_SECRET_KEY);
  });
});

describe('sensitive DO RPC methods require a capability', () => {
  it('gates every OrgDO credential/secret getter', async () => {
    const { userId, workspaceId, orgStub } = await setupOrg();
    const integrationId = crypto.randomUUID();
    await orgStub.createWorkspaceIntegration(
      workspaceId,
      integrationId,
      'github',
      'cap-test',
      'devtools',
      'api_key',
      '{}',
      await encryptCredentials({ api_key: 'ghp_cap_test_value' }, testEnv.INTEGRATION_SECRET_KEY),
      userId,
    );
    await orgStub.setLlmProviderConfig(
      'anthropic',
      await encryptCredentials({ api_key: 'sk-ant-cap-test' }, testEnv.INTEGRATION_SECRET_KEY),
      '{}',
      userId,
    );
    await orgStub.registerWorkerScript('cap-app', workspaceId, userId);
    await orgStub.setAppEnvVars('cap-app', [{ key: 'API_TOKEN', value: 'plain-app-secret', isSecret: true }], userId);

    const stub = orgStub as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const calls: Array<[DoRpcCapabilityMethod, (cap: unknown) => Promise<unknown>]> = [
      ['OrgDO.getLlmProviderConfig', (cap) => stub.getLlmProviderConfig(cap)],
      ['OrgDO.getOpenAiSubscription', (cap) => stub.getOpenAiSubscription(cap)],
      ['OrgDO.getFreshOpenAiSubscription', (cap) => stub.getFreshOpenAiSubscription(cap)],
      ['OrgDO.getWorkspaceIntegrations', (cap) => stub.getWorkspaceIntegrations(workspaceId, cap)],
      ['OrgDO.getWorkspaceIntegration', (cap) => stub.getWorkspaceIntegration(workspaceId, integrationId, cap)],
      [
        'OrgDO.ensureFreshWorkspaceIntegration',
        (cap) => stub.ensureFreshWorkspaceIntegration(workspaceId, integrationId, cap),
      ],
      ['OrgDO.getAppEnvVarsForDeploy', (cap) => stub.getAppEnvVarsForDeploy('cap-app', cap)],
      ['OrgDO.getAuthContextBootstrap', (cap) => stub.getAuthContextBootstrap(userId, cap)],
      ['OrgDO.getProviderContext', (cap) => stub.getProviderContext(cap)],
      ['OrgDO.getOnboardingWelcomeContext', (cap) => stub.getOnboardingWelcomeContext(workspaceId, cap)],
      ['OrgDO.resealIntegrationCredentials', (cap) => stub.resealIntegrationCredentials({ dryRun: true }, cap)],
    ];

    for (const [method, call] of calls) {
      for (const forged of await forgedCapabilities(method)) {
        await expect(settled(call(forged)), `${method} with forged capability`).rejects.toThrow(CAPABILITY_REJECTED);
      }
      await expect(settled(call(await mintDoRpcCapability(testEnv, method))), `${method} with capability`).resolves.not.toThrow();
    }

    // The legitimate path still returns what our own workers need.
    const provider = (await stub.getLlmProviderConfig(
      await mintDoRpcCapability(testEnv, 'OrgDO.getLlmProviderConfig'),
    )) as { provider: string } | null;
    expect(provider?.provider).toBe('anthropic');
    const integrations = (await stub.getWorkspaceIntegrations(
      workspaceId,
      await mintDoRpcCapability(testEnv, 'OrgDO.getWorkspaceIntegrations'),
    )) as Array<{ id: string }>;
    expect(integrations.map((row) => row.id)).toContain(integrationId);
  });

  it('gates WorkspaceDO integration getters', async () => {
    const { userId, workspaceStub } = await setupOrg();
    const integrationId = crypto.randomUUID();
    await workspaceStub.createIntegration(
      integrationId,
      'github',
      'legacy-cap-test',
      'devtools',
      'api_key',
      '{}',
      await encryptCredentials({ api_key: 'ghp_legacy' }, testEnv.INTEGRATION_SECRET_KEY),
      userId,
    );
    const stub = workspaceStub as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const calls: Array<[DoRpcCapabilityMethod, (cap: unknown) => Promise<unknown>]> = [
      ['WorkspaceDO.getIntegrations', (cap) => stub.getIntegrations(cap)],
      ['WorkspaceDO.getIntegration', (cap) => stub.getIntegration(integrationId, cap)],
      ['WorkspaceDO.resealLegacyIntegrations', (cap) => stub.resealLegacyIntegrations({ dryRun: true }, cap)],
    ];
    for (const [method, call] of calls) {
      for (const forged of await forgedCapabilities(method)) {
        await expect(settled(call(forged)), `${method} with forged capability`).rejects.toThrow(CAPABILITY_REJECTED);
      }
    }
    const row = (await stub.getIntegration(
      integrationId,
      await mintDoRpcCapability(testEnv, 'WorkspaceDO.getIntegration'),
    )) as { id: string } | null;
    expect(row?.id).toBe(integrationId);
  });
});

describe('app env var secrets at rest', () => {
  it('stores every value encrypted and decrypts only on the gated deploy path', async () => {
    const { userId, orgStub, workspaceId } = await setupOrg();
    await orgStub.registerWorkerScript('rest-app', workspaceId, userId);
    await orgStub.setAppEnvVars(
      'rest-app',
      [
        { key: 'STRIPE_SECRET', value: 'sk_live_plaintext_must_not_be_stored', isSecret: true },
        { key: 'PUBLIC_LABEL', value: 'visible-label', isSecret: false },
      ],
      userId,
    );

    const rows = await runInDurableObject(orgStub, (_instance, state) =>
      state.storage.sql
        .exec<{ key: string; value_encrypted: string; is_secret: number }>(
          'SELECT key, value_encrypted, is_secret FROM worker_script_env_vars WHERE script_name = ? ORDER BY key',
          'rest-app',
        )
        .toArray(),
    );
    expect(rows.map((row) => row.key)).toEqual(['PUBLIC_LABEL', 'STRIPE_SECRET']);
    for (const row of rows) {
      expect(row.value_encrypted).not.toContain('sk_live_plaintext_must_not_be_stored');
      expect(row.value_encrypted).not.toContain('visible-label');
    }
    const secretRow = rows.find((row) => row.key === 'STRIPE_SECRET')!;
    expect(secretRow.is_secret).toBe(1);
    await expect(
      decryptCredentials<{ value: string }>(secretRow.value_encrypted, testEnv.INTEGRATION_SECRET_KEY),
    ).resolves.toEqual({ value: 'sk_live_plaintext_must_not_be_stored' });

    // The listing never carries a secret value.
    const listed = await orgStub.listAppEnvVars('rest-app');
    expect(JSON.stringify(listed)).not.toContain('sk_live_plaintext_must_not_be_stored');

    // Deploy decrypts, but only with the capability.
    await expect(settled(orgStub.getAppEnvVarsForDeploy('rest-app', ''))).rejects.toThrow(CAPABILITY_REJECTED);
    await expect(
      orgStub.getAppEnvVarsForDeploy('rest-app', await mintDoRpcCapability(testEnv, 'OrgDO.getAppEnvVarsForDeploy')),
    ).resolves.toEqual([
      { key: 'PUBLIC_LABEL', value: 'visible-label', isSecret: false },
      { key: 'STRIPE_SECRET', value: 'sk_live_plaintext_must_not_be_stored', isSecret: true },
    ]);
  });
});
