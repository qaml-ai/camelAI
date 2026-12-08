import { describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { createOrg, createUser, type TestEnv } from './test-helpers';
import { OrgDO } from '../src/identity/org-do';
import { UserDO } from '../src/identity/user-do';
import { DynamicServiceBroker } from '../src/dynamic-service-broker';
import type { Env } from '../src/types';
import { AdminJsExecDoBinding, AdminJsExecRuntimeBinding } from '../src/routes/admin-mcp';
import { CodeModeToolsBinding } from '../src/code-mode-tools';
import { WorkspaceDO } from '../src/workspace';
import { decryptCredentials, encryptCredentials } from '../../../src/lib/integration-crypto';
import {
  DO_RPC_CAPABILITY_METHODS,
  OBSERVE_WHEN_MISSING,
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
      undefined,
      undefined,
      await mintDoRpcCapability(testEnv, 'OrgDO.createWorkspaceIntegration'),
    );
    await orgStub.setLlmProviderConfig(
      'anthropic',
      await encryptCredentials({ api_key: 'sk-ant-cap-test' }, testEnv.INTEGRATION_SECRET_KEY),
      '{}',
      userId,
      await mintDoRpcCapability(testEnv, 'OrgDO.setLlmProviderConfig'),
    );
    await orgStub.registerWorkerScript('cap-app', workspaceId, userId);
    await orgStub.setAppEnvVars(
      'cap-app',
      [{ key: 'API_TOKEN', value: 'plain-app-secret', isSecret: true }],
      userId,
      await mintDoRpcCapability(testEnv, 'OrgDO.setAppEnvVars'),
    );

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
      undefined,
      await mintDoRpcCapability(testEnv, 'WorkspaceDO.createIntegration'),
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
      await mintDoRpcCapability(testEnv, 'OrgDO.setAppEnvVars'),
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

// ---------------------------------------------------------------------------
// Write / oracle methods (follow-up to the read gates above).
// ---------------------------------------------------------------------------

type GatedCall = {
  method: DoRpcCapabilityMethod;
  call: (cap: unknown) => Promise<unknown>;
  /**
   * strict (default): the call with a valid capability must resolve.
   * gate-only: it may still fail business validation (fixture-heavy methods),
   * but never with a capability error.
   */
  mode?: 'strict' | 'gate-only';
};

async function expectGatedCall({ method, call, mode = 'strict' }: GatedCall): Promise<void> {
  // Observe-mode methods accept a MISSING capability (logged) until
  // DO_RPC_CAPABILITY_MISSING_MODE=enforce; every other forgery still fails.
  const observe = OBSERVE_WHEN_MISSING.has(method);
  for (const forged of (await forgedCapabilities(method)).filter((value) => !observe || value != null)) {
    await expect(settled(call(forged)), `${method} with forged capability`).rejects.toThrow(CAPABILITY_REJECTED);
  }
  const valid = await mintDoRpcCapability(testEnv, method);
  if (mode === 'strict') {
    await expect(settled(call(valid)), `${method} with capability`).resolves.not.toThrow();
    return;
  }
  try {
    await settled(call(valid));
  } catch (error) {
    expect(String((error as Error)?.message ?? error), `${method} with capability`).not.toMatch(CAPABILITY_REJECTED);
  }
}

const covered = new Set<DoRpcCapabilityMethod>();
async function runGated(calls: GatedCall[]): Promise<void> {
  for (const entry of calls) {
    covered.add(entry.method);
    await expectGatedCall(entry);
  }
}

type AnyStub = Record<string, (...args: unknown[]) => Promise<unknown>>;

describe('UserDO credential, oracle and privilege methods require a capability', () => {
  it('gates password, OAuth, profile, scan-login and deletion methods', async () => {
    const email = testEmail();
    const { userId } = await createUser(testEnv, email, 'correct-horse', 'Gate User');
    const user = testEnv.USER.get(testEnv.USER.idFromName(userId)) as unknown as AnyStub;
    const fresh = () => {
      const id = crypto.randomUUID();
      return { id, email: testEmail(), stub: testEnv.USER.get(testEnv.USER.idFromName(id)) as unknown as AnyStub };
    };
    const a = fresh();
    const b = fresh();
    const c = fresh();
    const doomed = fresh();
    await (doomed.stub.createUser as (...args: unknown[]) => Promise<unknown>)(
      doomed.id, doomed.email, 'pw', null, null, await mintDoRpcCapability(testEnv, 'UserDO.createUser'),
    );
    const scanAccount = { id: `scan-${crypto.randomUUID()}`, orgId: crypto.randomUUID(), workspaceId: crypto.randomUUID(), name: 'scan' };

    await runGated([
      { method: 'UserDO.verifyPassword', call: (cap) => user.verifyPassword('correct-horse', cap) },
      { method: 'UserDO.setPasswordResetNonce', call: (cap) => user.setPasswordResetNonce('reset-nonce', cap) },
      { method: 'UserDO.updateProfile', call: (cap) => user.updateProfile({ name: 'Renamed' }, cap) },
      { method: 'UserDO.markEmailVerified', call: (cap) => user.markEmailVerified(cap) },
      { method: 'UserDO.linkOAuthProvider', call: (cap) => user.linkOAuthProvider('github', 'gh-subject-1', cap) },
      { method: 'UserDO.createUser', call: (cap) => a.stub.createUser(a.id, a.email, 'pw', null, null, cap) },
      {
        method: 'UserDO.createUserFromOAuth',
        call: (cap) => b.stub.createUserFromOAuth(b.id, b.email, null, 'github', `gh-${b.id}`, null, cap),
      },
      {
        method: 'UserDO.createUserFromEnterpriseSso',
        call: (cap) => c.stub.createUserFromEnterpriseSso(c.id, c.email, null, cap),
      },
      // The scan fixtures need the registry; the gate runs before any of it.
      { method: 'UserDO.provisionScanLoginAccount', call: (cap) => user.provisionScanLoginAccount(scanAccount, cap), mode: 'gate-only' },
      { method: 'UserDO.storeScanLoginToken', call: (cap) => user.storeScanLoginToken(scanAccount, 'hash', cap), mode: 'gate-only' },
      { method: 'UserDO.hardDeleteUser', call: (cap) => doomed.stub.hardDeleteUser(cap) },
    ]);

    // The oracle still answers correctly for our own callers.
    await expect(
      user.verifyPassword('correct-horse', await mintDoRpcCapability(testEnv, 'UserDO.verifyPassword')),
    ).resolves.toBe(true);
    await expect(
      user.verifyPassword('wrong', await mintDoRpcCapability(testEnv, 'UserDO.verifyPassword')),
    ).resolves.toBe(false);
    // A forged superuser grant never lands.
    await expect(settled(user.updateProfile({ is_superuser: true }, 'forged'))).rejects.toThrow(CAPABILITY_REJECTED);
    const profile = (await user.getProfile()) as { is_superuser: boolean };
    expect(profile.is_superuser).toBe(false);
  });
});

describe('OrgDO write methods require a capability', () => {
  it('gates SSO, model credentials, connections, app secrets, membership and billing', async () => {
    const { userId, org, workspaceId, orgStub } = await setupOrg();
    const { userId: memberId } = await createUser(testEnv, testEmail(), 'password', 'Gate Member');
    const stub = orgStub as unknown as AnyStub;
    const encrypted = await encryptCredentials({ api_key: 'sk-write-gate' }, testEnv.INTEGRATION_SECRET_KEY);
    const integrationId = crypto.randomUUID();
    const ssoConfig = {
      enabled: true,
      connection_id: crypto.randomUUID(),
      protocol: 'oidc',
      issuer: 'https://idp.example.com',
      client_id: 'client',
      client_secret_encrypted: 'ciphertext',
      client_auth_method: 'client_secret_post',
      email_claim: 'email',
      email_domains: ['example.com'],
      jit_provisioning_enabled: false,
      config_version: 1,
      session_ttl_seconds: 28_800,
      updated_at: Date.now(),
      updated_by: userId,
    };
    await orgStub.registerWorkerScript('gate-app', workspaceId, userId);
    const invitationEmail = testEmail();

    await runGated([
      { method: 'OrgDO.setSsoConfig', call: (cap) => stub.setSsoConfig(ssoConfig, userId, cap) },
      { method: 'OrgDO.getSsoConfig', call: (cap) => stub.getSsoConfig(cap) },
      {
        method: 'OrgDO.bindSsoIdentity',
        call: (cap) => stub.bindSsoIdentity(ssoConfig.connection_id, ssoConfig.issuer, 'sub-1', userId, 'a@example.com', false, cap),
        mode: 'gate-only',
      },
      {
        method: 'OrgDO.claimSsoJitIdentity',
        call: (cap) => stub.claimSsoJitIdentity(ssoConfig.connection_id, ssoConfig.issuer, 'sub-2', 'b@example.com', cap),
      },
      {
        method: 'OrgDO.claimSsoInvitedIdentity',
        call: (cap) => stub.claimSsoInvitedIdentity(ssoConfig.connection_id, ssoConfig.issuer, 'sub-3', 'c@example.com', cap),
      },
      { method: 'OrgDO.disableSsoConfig', call: (cap) => stub.disableSsoConfig(userId, cap) },
      { method: 'OrgDO.setLlmProviderConfig', call: (cap) => stub.setLlmProviderConfig('anthropic', encrypted, '{}', userId, cap) },
      { method: 'OrgDO.deleteLlmProviderConfig', call: (cap) => stub.deleteLlmProviderConfig(cap) },
      { method: 'OrgDO.setOpenAiSubscription', call: (cap) => stub.setOpenAiSubscription(encrypted, null, null, cap) },
      { method: 'OrgDO.deleteOpenAiSubscription', call: (cap) => stub.deleteOpenAiSubscription(cap) },
      {
        method: 'OrgDO.createWorkspaceIntegration',
        call: (cap) => stub.createWorkspaceIntegration(
          workspaceId, integrationId, 'github', 'write-gate', 'devtools', 'api_key', '{}', encrypted, userId, undefined, undefined, cap,
        ),
      },
      {
        method: 'OrgDO.updateWorkspaceIntegration',
        call: (cap) => stub.updateWorkspaceIntegration(workspaceId, integrationId, { name: 'write-gate-renamed' }, userId, cap),
      },
      { method: 'OrgDO.deleteWorkspaceIntegration', call: (cap) => stub.deleteWorkspaceIntegration(workspaceId, integrationId, userId, cap) },
      {
        method: 'OrgDO.createWorkspaceIntegrationDefinition',
        call: (cap) => stub.createWorkspaceIntegrationDefinition(workspaceId, crypto.randomUUID(), 'gate-def', '{}', 'manual', null, userId, cap),
        mode: 'gate-only',
      },
      // Legacy org-level integration writers (no production callers).
      {
        method: 'OrgDO.createIntegration',
        call: (cap) => stub.createIntegration(crypto.randomUUID(), 'github', 'legacy', 'devtools', 'api_key', '{}', encrypted, userId, cap),
        mode: 'gate-only',
      },
      { method: 'OrgDO.updateIntegration', call: (cap) => stub.updateIntegration('missing', { name: 'x' }, cap), mode: 'gate-only' },
      { method: 'OrgDO.deleteIntegration', call: (cap) => stub.deleteIntegration('missing', cap), mode: 'gate-only' },
      {
        method: 'OrgDO.setAppEnvVars',
        call: (cap) => stub.setAppEnvVars('gate-app', [{ key: 'GATE', value: 'v', isSecret: true }], userId, cap),
      },
      { method: 'OrgDO.deleteAppEnvVar', call: (cap) => stub.deleteAppEnvVar('gate-app', 'GATE', userId, cap) },
      { method: 'OrgDO.setWorkerScriptPublic', call: (cap) => stub.setWorkerScriptPublic('gate-app', true, userId, cap) },
      { method: 'OrgDO.addMember', call: (cap) => stub.addMember(memberId, 'member', userId, undefined, cap), mode: 'gate-only' },
      { method: 'OrgDO.updateMemberRole', call: (cap) => stub.updateMemberRole(memberId, 'admin', userId, cap), mode: 'gate-only' },
      {
        method: 'OrgDO.setWorkspaceAccess',
        call: (cap) => stub.setWorkspaceAccess(workspaceId, memberId, 'full', userId, undefined, cap),
        mode: 'gate-only',
      },
      { method: 'OrgDO.removeMember', call: (cap) => stub.removeMember(memberId, userId, cap), mode: 'gate-only' },
      { method: 'OrgDO.transferOwnership', call: (cap) => stub.transferOwnership(userId, memberId, cap), mode: 'gate-only' },
      { method: 'OrgDO.adminTransferOwnership', call: (cap) => stub.adminTransferOwnership(userId, memberId, cap), mode: 'gate-only' },
      {
        method: 'OrgDO.createInvitation',
        call: (cap) => stub.createInvitation(invitationEmail, 'member', userId, undefined, cap),
        mode: 'gate-only',
      },
      {
        method: 'OrgDO.createInvitations',
        call: (cap) => stub.createInvitations([testEmail()], 'member', userId, undefined, cap),
        mode: 'gate-only',
      },
      { method: 'OrgDO.acceptInvitation', call: (cap) => stub.acceptInvitation('missing', memberId, cap), mode: 'gate-only' },
      { method: 'OrgDO.updateBillingState', call: (cap) => stub.updateBillingState({ billing_customer_id: 'cus_gate' }, cap) },
      {
        method: 'OrgDO.syncSubscriptionBillingState',
        call: (cap) => stub.syncSubscriptionBillingState({ billing_customer_id: 'cus_gate' }, 0, undefined, cap),
        mode: 'gate-only',
      },
      { method: 'OrgDO.applyCreditCheckout', call: (cap) => stub.applyCreditCheckout('cs_gate', 100, 'cus_gate', cap), mode: 'gate-only' },
      {
        method: 'OrgDO.applySubscriptionInvoiceGrant',
        call: (cap) => stub.applySubscriptionInvoiceGrant({
          invoiceId: 'in_gate', subscriptionId: 'sub_gate', customerId: 'cus_gate', billingReason: 'subscription_cycle',
          source: 'renewal', plan: 'pro', seatCount: 1, grantCents: 100,
        }, {}, cap),
        mode: 'gate-only',
      },
      { method: 'OrgDO.applyManualCreditGrant', call: (cap) => stub.applyManualCreditGrant(100, 'gate test', null, {}, cap) },
      { method: 'OrgDO.setLlmUsagePricing', call: (cap) => stub.setLlmUsagePricing([], 'gate-test', cap), mode: 'gate-only' },
      { method: 'OrgDO.setUsageLimits', call: (cap) => stub.setUsageLimits([], cap) },
      { method: 'OrgDO.setUserLlmUsageLimits', call: (cap) => stub.setUserLlmUsageLimits(userId, [], 'gate-test', cap), mode: 'gate-only' },
    ]);

    // Credit cannot be minted with a forged capability.
    const before = (await orgStub.getInfo())?.billing_credit_grant_total_cents ?? 0;
    await expect(settled(stub.applyManualCreditGrant(1_000_000, 'forged', null, {}, 'forged'))).rejects.toThrow(CAPABILITY_REJECTED);
    expect((await orgStub.getInfo())?.billing_credit_grant_total_cents ?? 0).toBe(before);

    // hardDeleteOrg last: it wipes the org.
    const { userId: otherOwner } = await createUser(testEnv, testEmail(), 'password', 'Doomed Owner');
    const { org: doomedOrg } = await createOrg(testEnv, 'Doomed Org', otherOwner);
    const doomedStub = testEnv.ORG.get(testEnv.ORG.idFromName(doomedOrg.id)) as unknown as AnyStub;
    await runGated([{ method: 'OrgDO.hardDeleteOrg', call: (cap) => doomedStub.hardDeleteOrg(otherOwner, cap) }]);
    expect(org.id).toBeTruthy();
  });
});

describe('WorkspaceDO write methods require a capability', () => {
  it('gates legacy integration writes and workspace ACL', async () => {
    const { userId, workspaceStub } = await setupOrg();
    const { userId: memberId } = await createUser(testEnv, testEmail(), 'password', 'WS Member');
    const stub = workspaceStub as unknown as AnyStub;
    const integrationId = crypto.randomUUID();
    const encrypted = await encryptCredentials({ api_key: 'legacy' }, testEnv.INTEGRATION_SECRET_KEY);
    await runGated([
      {
        method: 'WorkspaceDO.createIntegration',
        call: (cap) => stub.createIntegration(integrationId, 'github', 'ws-gate', 'devtools', 'api_key', '{}', encrypted, userId, undefined, cap),
      },
      { method: 'WorkspaceDO.updateIntegration', call: (cap) => stub.updateIntegration(integrationId, { name: 'ws-gate-2' }, userId, cap) },
      {
        method: 'WorkspaceDO.updateIntegrationAuthStatus',
        call: (cap) => stub.updateIntegrationAuthStatus(integrationId, 'active', null, null, 'system', cap),
        mode: 'gate-only',
      },
      { method: 'WorkspaceDO.deleteIntegration', call: (cap) => stub.deleteIntegration(integrationId, userId, cap) },
      { method: 'WorkspaceDO.setMemberAccess', call: (cap) => stub.setMemberAccess(memberId, 'full', userId, cap) },
      { method: 'WorkspaceDO.removeMember', call: (cap) => stub.removeMember(memberId, userId, cap) },
    ]);
  });
});

describe('DynamicServiceBroker scope-taking methods (cross-Worker, expand/contract)', () => {
  function brokerFor(extraEnv: Record<string, unknown> = {}) {
    const brokerEnv = {
      DO_RPC_CAPABILITY_KEY: testEnv.DO_RPC_CAPABILITY_KEY,
      OBSERVABILITY_EVENTS: { writeDataPoint() {} },
      ERROR_ANALYTICS: { writeDataPoint() {} },
      ...extraEnv,
    } as unknown as Env;
    const receiver = { env: brokerEnv, ctx: { waitUntil() {} } } as unknown as DynamicServiceBroker;
    return {
      invoke: (cap: unknown) =>
        DynamicServiceBroker.prototype.invoke.call(
          receiver,
          'NotARealService' as never,
          { orgId: 'victim-org', workspaceId: 'victim-ws' },
          'run',
          [],
          { errorsAsValues: false, capability: cap as string },
        ),
      verify: (cap: unknown) =>
        DynamicServiceBroker.prototype.verifyAppAgentToolCall.call(
          receiver,
          { token: 'x', url: 'https://example.com', appId: 'a', orgId: 'victim-org' } as never,
          cap as string,
        ),
    };
  }

  it('rejects a forged capability even in observe mode', async () => {
    const broker = brokerFor();
    for (const method of ['DynamicServiceBroker.invoke', 'DynamicServiceBroker.verifyAppAgentToolCall'] as const) {
      covered.add(method);
      const call = method === 'DynamicServiceBroker.invoke' ? broker.invoke : broker.verify;
      for (const forged of (await forgedCapabilities(method)).filter((value) => value !== undefined)) {
        await expect(settled(call(forged) as Promise<unknown>), `${method} forged`).rejects.toThrow(CAPABILITY_REJECTED);
      }
      // A valid capability passes the gate (the fake service then fails on its own).
      try {
        await call(await mintDoRpcCapability(testEnv, method));
      } catch (error) {
        expect(String((error as Error).message)).not.toMatch(CAPABILITY_REJECTED);
      }
    }
  });

  it('accepts and logs a MISSING capability until DO_RPC_CAPABILITY_MISSING_MODE=enforce', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const observe = brokerFor();
      try {
        await observe.invoke(undefined);
      } catch (error) {
        expect(String((error as Error).message)).not.toMatch(CAPABILITY_REJECTED);
      }
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('[do-rpc-capability] observe'),
        { method: 'DynamicServiceBroker.invoke' },
      );
      const enforce = brokerFor({ DO_RPC_CAPABILITY_MISSING_MODE: 'enforce' });
      await expect(settled(enforce.invoke(undefined) as Promise<unknown>)).rejects.toThrow(CAPABILITY_REJECTED);
      await expect(settled(enforce.verify(undefined) as Promise<unknown>)).rejects.toThrow(CAPABILITY_REJECTED);
    } finally {
      warn.mockRestore();
    }
  });

  it('never accepts a missing capability on a same-Worker method', async () => {
    const { userId } = await createUser(testEnv, testEmail(), 'pw-1', 'Missing Cap');
    const user = testEnv.USER.get(testEnv.USER.idFromName(userId)) as unknown as AnyStub;
    await expect(settled(user.verifyPassword('pw-1', undefined))).rejects.toThrow(CAPABILITY_REJECTED);
  });
});

describe('loopback entrypoints carry their capability in ctx.props', () => {
  it('gates every AdminJsExec runtime/DO binding method on props.capability', async () => {
    const cases: Array<[DoRpcCapabilityMethod, { prototype: object }, (self: Record<string, (...a: unknown[]) => unknown>) => unknown]> = [
      ['AdminJsExecRuntimeBinding.props', AdminJsExecRuntimeBinding, (self) => self.runtime()],
      ['AdminJsExecDoBinding.props', AdminJsExecDoBinding, (self) => self.namespaces()],
    ];
    for (const [method, cls, call] of cases) {
      covered.add(method);
      // Every prototype method is wrapped, so a newly added one is gated too.
      for (const name of Object.getOwnPropertyNames(cls.prototype)) {
        if (name === 'constructor') continue;
        expect((cls.prototype as Record<string, { name?: string }>)[name]?.name, `${method}: ${name}`).toBe('gatedEntrypointMethod');
      }
      const receiverFor = (capability: unknown) => {
        const self = Object.create(cls.prototype) as Record<string, unknown>;
        self.env = testEnv;
        self.ctx = { props: { adminUserId: 'admin', baseUrl: 'https://example.com', capability } };
        return self as Record<string, (...a: unknown[]) => unknown>;
      };
      for (const forged of await forgedCapabilities(method)) {
        await expect(settled(call(receiverFor(forged)) as Promise<unknown>), `${method} forged`).rejects.toThrow(CAPABILITY_REJECTED);
      }
      await expect(settled(call(receiverFor(await mintDoRpcCapability(testEnv, method))) as Promise<unknown>)).resolves.toBeDefined();
    }
  });
});

describe('CodeModeToolsBinding props capability (observe until enforce)', () => {
  const method = 'CodeModeToolsBinding.props' as const;
  const receiverFor = (capability: unknown, extraEnv: Record<string, unknown> = {}) => {
    const self = Object.create(CodeModeToolsBinding.prototype) as Record<string, unknown>;
    self.env = { ...testEnv, ...extraEnv };
    self.ctx = { props: { orgId: 'victim-org', workspaceId: 'victim-ws', capability }, waitUntil() {} };
    return self as unknown as CodeModeToolsBinding;
  };

  it('wraps every method, rejects forged tokens and passes a valid one', async () => {
    covered.add(method);
    for (const name of Object.getOwnPropertyNames(CodeModeToolsBinding.prototype)) {
      if (name === 'constructor') continue;
      expect((CodeModeToolsBinding.prototype as unknown as Record<string, { name?: string }>)[name]?.name, name).toBe('gatedEntrypointMethod');
    }
    for (const forged of (await forgedCapabilities(method)).filter((value) => value !== undefined)) {
      await expect(settled(receiverFor(forged).listTools()), 'forged').rejects.toThrow(CAPABILITY_REJECTED);
    }
    try {
      await receiverFor(await mintDoRpcCapability(testEnv, method)).listTools();
    } catch (error) {
      expect(String((error as Error).message)).not.toMatch(CAPABILITY_REJECTED);
    }
  });

  it('accepts a missing capability with a log in observe mode and rejects it under enforce', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      try {
        await receiverFor(undefined).listTools();
      } catch (error) {
        expect(String((error as Error).message)).not.toMatch(CAPABILITY_REJECTED);
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[do-rpc-capability] observe'), { method });
      await expect(
        settled(receiverFor(undefined, { DO_RPC_CAPABILITY_MISSING_MODE: 'enforce' }).listTools()),
      ).rejects.toThrow(CAPABILITY_REJECTED);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('DO RPC surface classification', () => {
  it('covers every gated DO write method in this file', () => {
    const legacyReadGates = new Set<string>([
      'OrgDO.getLlmProviderConfig', 'OrgDO.getOpenAiSubscription', 'OrgDO.getFreshOpenAiSubscription',
      'OrgDO.getWorkspaceIntegrations', 'OrgDO.getWorkspaceIntegration', 'OrgDO.ensureFreshWorkspaceIntegration',
      'OrgDO.getAppEnvVarsForDeploy', 'OrgDO.getAuthContextBootstrap', 'OrgDO.getProviderContext',
      'OrgDO.getOnboardingWelcomeContext', 'WorkspaceDO.getIntegrations', 'WorkspaceDO.getIntegration',
      'DynamicServiceBroker.resolveLegacyIntegrationEnvVars',
      // Key-rotation reseal (#269): covered by integration-key-reseal*.test.ts.
      'OrgDO.resealIntegrationCredentials', 'WorkspaceDO.resealLegacyIntegrations',
    ]);
    const missing = DO_RPC_CAPABILITY_METHODS.filter((method) => !legacyReadGates.has(method) && !covered.has(method));
    expect(missing).toEqual([]);
  });

  it('removed raw writers are not on the RPC surface', () => {
    const user = Object.getOwnPropertyNames(UserDO.prototype);
    for (const name of ['setProfile', 'setPasswordHash', 'writeProfile', 'deleteUserIdentity']) {
      expect(user, `UserDO.${name} must not be RPC-reachable`).not.toContain(name);
    }
    const orgMethods = Object.getOwnPropertyNames(OrgDO.prototype);
    for (const name of ['setInfo', 'log', 'ensureOwnerExists', 'putAppRegistry', 'refreshIntegrationToken', 'performIntegrationTokenRefresh']) {
      expect(orgMethods, `OrgDO.${name} must not be RPC-reachable`).not.toContain(name);
    }
    expect(Object.getOwnPropertyNames(WorkspaceDO.prototype)).not.toContain('setInfo');
  });

  /**
   * Every prototype method is callable by ANY Worker in the account (TS
   * `private` is not a boundary). A new method must be either capability-gated
   * (DO_RPC_CAPABILITY_METHODS) or consciously listed here as safe to leave
   * open. Prefer `#private` for internals.
   */
  const REVIEWED_UNGATED: Record<string, readonly string[]> = {
    UserDO: [
      'markMirrorDirty', 'alarm', 'requestMirrorResync', 'getMirrorReconcileSnapshot', 'mirrorUserExists',
      'getMirrorOutboxStats', 'drainMirrorNow', 'readOrgExportProfile', 'getProfile', 'getAuthBootstrap',
      'invalidateSessions', 'getSessionInvalidatedAt', 'setPendingSalesPrompt', 'getPendingSalesPrompt',
      'clearPendingSalesPrompt', 'consumePendingSalesPrompt', 'getScanLoginAccount', 'disableScanLoginAccount',
      'revokeScanLoginToken', 'redeemScanLoginToken', 'hasPassword', 'consumeOAuthNonce', 'clearPasswordResetNonce',
      'resetPassword', 'getSignupIp', 'setSignupIp', 'setOrphaned', 'getEmailVerificationStatus', 'getOnboarding',
      'updateOnboarding', 'resetOnboarding', 'claimNewCamelActivation', 'getOrgs', 'addOrg', 'ensureOrg', 'removeOrg',
      'updateOrgRole', 'setOrgLastWorkspace', 'hasOrg', 'getOrgRole', 'getChatGroup', 'getChatGroupForThread',
      'getChatGroupSummary', 'listChatGroups', 'listChatGroupsForMove', 'createChatGroup', 'renameChatGroup',
      'updateChatGroup', 'updateChatGroupAvatar', 'setGeneratedChatGroupIcon', 'claimChatGroupAvatarGenerationForThread',
      'markChatGroupAvatarGenerationFailed', 'claimChatGroupAvatarMigrationBatch', 'hasChatGroupAvatarMigrationCandidates',
      'closeChatGroup', 'addThreadToGroup', 'moveThreadToGroup', 'moveThreadToNewGroup', 'closeThreadTab', 'reopenThreadTab',
      'reorderThreadTabs', 'setGroupActiveThread', 'ensureGroupForThread', 'touchGroupForThread', 'forgetThreadView',
      'markThreadViewed', 'listThreadViews', 'removeThreadMembership', 'pruneMissingThreads',
      'renameEmptySingleThreadGroupForThread', 'getOAuthProviders', 'getOAuthProvider', 'unlinkOAuthProvider',
      'hasOAuthProvider', 'canHardDeleteUser', 'remigrate', 'getSchemaVersion',
      // TS-private test seam (idempotent schema migration).
      'migrate',
    ],
    OrgDO: [
      'markMirrorDirty', 'requestMirrorResync', 'getMirrorReconcileSnapshot', 'mirrorOrgExists', 'getMirrorOutboxStats',
      'drainMirrorNow', 'indexWorkspace', 'unindexWorkspace', 'readOrgExportManifest', 'readOrgExportPage',
      'readOrgExportOwnership', 'getInfo', 'getSlug', 'claimSsoProvisioning', 'releaseSsoProvisioning',
      'allowSsoLoginAttempt', 'createSsoConnectionTest', 'getSsoConnectionTest', 'completeSsoConnectionTest',
      'consumeSuccessfulSsoConnectionTest', 'createSsoTransaction', 'consumeSsoTransaction', 'getSsoIdentityUserId',
      'getSsoIdentity', 'getSsoIdentityByEmail', 'getModelPickerConfig', 'setModelPickerConfig', 'listScanLoginAccounts',
      'changeScanLoginAccount', 'provisionScanLoginOrganization', 'getEligibleScanLoginOrgSlug',
      'archiveScanLoginOrganization', 'createOrg', 'ensureAccessMappedOrg', 'getAccessMappedOrgId', 'updateName',
      'getSubscriptionInvoiceGrant', 'listManualCreditGrants', 'getMembers', 'getMember', 'isMember', 'isAdmin', 'isOwner',
      'getMemberCount', 'getInvitations', 'getInvitation', 'getInvitationByEmail', 'deleteInvitation',
      'updateInvitationWorkspaceAccess', 'ownsWorkspaceIntegrations', 'workspaceIntegrationNameExists',
      'getWorkspaceIntegrationDefinition', 'updateWorkspaceIntegrationAuthStatus', 'updateWorkspaceIntegrationVerification',
      'scheduleNextTokenRefresh', 'alarm', 'dropLegacyIntegrations', 'registerWorkerScript',
      'listWorkerScriptDeployVersions', 'recordBrowserSession', 'hasBrowserSession', 'getBrowserSession',
      'removeBrowserSession', 'reconcileBrowserSessions', 'getWorkerScript', 'listWorkerScripts',
      'listWorkerScriptsPaginated', 'listWorkerScriptsByWorkspace', 'updateWorkerScript', 'updateWorkerScriptProject',
      'writeAppRegistryAfterDeploy', 'updateWorkerScriptPreview', 'updateWorkerScriptCustomDomain',
      'clearWorkerScriptCustomDomain', 'clearWorkerScriptCustomDomains', 'deleteWorkerScript', 'listAppEnvVars',
      'setCustomDomain', 'removeCustomDomain', 'getCustomDomain', 'updateCustomDomainStatus', 'checkWorkspaceNameAvailable',
      'addWorkspace', 'createWorkspaceRecord', 'upsertWorkspaceInfo', 'updateWorkspaceName', 'updateWorkspaceRecord',
      'archiveWorkspace', 'archiveWorkspaceRecord', 'getWorkspaceInfos', 'getWorkspaceRecord',
      'migrateWorkspaceTenantDataFromWorkspaceDO', 'getWorkspaceAccess', 'listWorkspaceAccessRows', 'listWorkspaceMembers',
      'listUserWorkspaces', 'getWorkspaceAccessContext', 'getSettingsSummary', 'getWorkspaceSummaryCounts', 'getWorkspaces',
      'getWorkspaceBySlug', 'archiveOrg', 'getAuditLog', 'getWorkspaceAuditLog', 'getThreads', 'getThreadsByWorkspace',
      'getThreadsPaginated', 'getThreadsAllWorkspacesPaginated', 'getThreadCreators', 'getThreadCreatorsAllWorkspaces',
      'createThread', 'getThread', 'getThreadWithOrgSlug', 'getThreadsByIds', 'downgradeThreadSchemaForTest',
      'downgradeThreadChannelKindsSchemaForTest', 'setSchemaVersionForTest', 'remigrate', 'runThreadSearchBackfillBatchForTest',
      'clearWorkspaceTenantMigrationMarkersForTest', 'updateThread', 'updateThreadModel', 'setThreadFirstUserMessage',
      'recordThreadChannelUsed', 'adminUpdateThread', 'setThreadModelForTest', 'deleteThread', 'getThreadRuntime',
      'listThreadsWithoutRuntime', 'countThreadsWithoutRuntime', 'pinThreadRuntime', 'clearThreadPendingFirstMessage',
      'setThreadRuntimeAgent', 'claimThreadRuntimeAgent', 'listPromotedV2Threads', 'promoteLegacyThreadToV2',
      'getThreadUiState', 'setThreadUiState', 'upsertThreadPreviewTarget', 'setThreadPreviewAppVisibility', 'touchThread',
      'recordThreadUserMessage', 'recordThreadError', 'recordThreadAssistantCompletion', 'touchThreadActivity',
      'validateChatWebSocketAccess', 'validateChatThreadAccess', 'searchThreads', 'notifyByokChanged',
      'hasLlmProviderConfig', 'recordProxyUsage', 'consumeCapabilityAllowance', 'recordUsage', 'getUsageSpend',
      'getCreditChargeableSpendUsd', 'getUsageLog', 'getUsageLogSum', 'getUsageLogAggregate', 'checkUserLlmUsageAccess',
      'getCamelCodeDailyAllowance', 'reserveCamelCodeDailyMessage', 'hasCamelCodeLimitNotice', 'claimCamelCodeLimitNotice',
      'settleCamelCodeDailyMessage', 'getUserLlmUsageReport', 'getUserLlmUsageLimits', 'getLlmUsagePricing',
      'getUsageLimits',
    ],
    WorkspaceDO: [
      'recordThreadStreaming', 'listStreamingThreadStatuses', 'listStreamingThreadIds', 'webSocketMessage',
      'webSocketClose', 'webSocketError', 'fetch', 'getInfo', 'syncWorkspaceInfoFromOrg', 'getModelPickerConfig',
      'setModelPickerConfig', 'createWorkspace', 'updateWorkspace', 'archive', 'hardDeleteWorkspace', 'getMemberAccess',
      'getInfoAndMemberAccess', 'listRestrictedMembers', 'listMembers', 'validateChatThreadAccess',
      'integrationNameExists', 'getAuditLog', 'alarm', 'refreshIntegrationToken',
      // TS-private test seam: fans status out to this workspace's own streams.
      'broadcastThreadStatus',
    ],
  };

  it('classifies every UserDO/OrgDO/WorkspaceDO prototype method as gated or reviewed', () => {
    const classes = { UserDO, OrgDO, WorkspaceDO } as Record<string, { prototype: object }>;
    const unclassified: string[] = [];
    for (const [className, cls] of Object.entries(classes)) {
      const gated = new Set(
        DO_RPC_CAPABILITY_METHODS.filter((method) => method.startsWith(`${className}.`)).map((method) => method.split('.')[1]),
      );
      const reviewed = new Set(REVIEWED_UNGATED[className]);
      for (const name of Object.getOwnPropertyNames(cls.prototype)) {
        if (name === 'constructor') continue;
        if (!gated.has(name) && !reviewed.has(name)) unclassified.push(`${className}.${name}`);
      }
    }
    expect(unclassified, 'new DO RPC methods: gate them or add them to REVIEWED_UNGATED').toEqual([]);
  });
});
