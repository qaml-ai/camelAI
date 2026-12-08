import { doCap } from './test-helpers';
/**
 * OrgDO.resealIntegrationCredentials / WorkspaceDO.resealLegacyIntegrations:
 * every sealed store moves to the INTEGRATION_KEY_PRIMARY kid with the
 * plaintext and every other column unchanged; dry runs write nothing; an
 * in-flight OAuth refresh is skipped and keeps its rotated tokens; a lost CAS
 * leaves the row alone; both RPCs are capability-gated.
 *
 * wrangler.test.jsonc ships INTEGRATION_KEYRING (t1, t2) without a primary,
 * so writes default to legacy; tests flip the primary per DO instance.
 */
import { describe, expect, it, vi } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { mintDoRpcCapability } from '../../../src/lib/do-rpc-capability';
import {
  decryptCredentials,
  encryptCredentials,
  integrationCiphertextKid,
  prepareIntegrationKeys,
} from '../../../src/lib/integration-crypto';
import type { OrgDO } from '../src/identity/org-do';
import {
  newResealResult,
  resealIntegrationsTable,
} from '../src/identity/org/integration-reseal';
import { createOrg, createUser, type TestEnv } from './test-helpers';

type KeyEnv = TestEnv & { INTEGRATION_KEYRING: string; INTEGRATION_KEY_PRIMARY?: string };
const testEnv = env as unknown as KeyEnv;
const email = () => `reseal-${crypto.randomUUID()}@example.com`;

/**
 * Point one live DO instance at INTEGRATION_KEY_PRIMARY=kid. Prefers swapping
 * the instance's env for a derived object (nothing shared changes); falls back
 * to setting the property on env when `env` cannot be redefined.
 */
async function setPrimary(stub: DurableObjectStub<any>, kid: string | null): Promise<void> {
  await runInDurableObject(stub, (instance) => {
    const holder = instance as unknown as { env: Record<string, unknown> };
    const base = (holder.env as { __base?: Record<string, unknown> }).__base ?? holder.env;
    const next = Object.create(base, {
      __base: { value: base },
      ...(kid ? { INTEGRATION_KEY_PRIMARY: { value: kid, enumerable: true } } : {}),
    });
    try {
      Object.defineProperty(instance, 'env', { value: next, configurable: true, writable: true });
    } catch {
      if (kid) holder.env.INTEGRATION_KEY_PRIMARY = kid;
      else delete holder.env.INTEGRATION_KEY_PRIMARY;
    }
  });
}

/** Await an RPC promise inside an async frame so a rejection is not reported as unhandled. */
async function settled<T>(rpc: Promise<T>): Promise<T> {
  return await rpc;
}

const orgCap = () => mintDoRpcCapability(testEnv, 'OrgDO.resealIntegrationCredentials');
const wsCap = () => mintDoRpcCapability(testEnv, 'WorkspaceDO.resealLegacyIntegrations');
const legacySeal = (creds: Record<string, unknown>) => encryptCredentials(creds, testEnv);

async function seedOrg() {
  const { userId } = await createUser(testEnv, email(), 'password123', 'Reseal Owner');
  const { org, defaultWorkspaceId } = await createOrg(testEnv, 'Reseal Org', userId);
  const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
  const wsStub = testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(defaultWorkspaceId));

  // A' — a legacy WorkspaceDO row OrgDO has not hydrated yet.
  const wsIntegrationId = crypto.randomUUID();
  await wsStub.createIntegration(
    wsIntegrationId, 'airtable', 'Airtable legacy', 'saas', 'api_key', '{}',
    await legacySeal({ api_key: 'ws-legacy-key' }), userId, undefined, await doCap('WorkspaceDO.createIntegration'),
  );

  // A — one live and one soft-deleted OrgDO integration (raw rows, so nothing hydrates yet).
  const liveId = crypto.randomUUID();
  const deletedId = crypto.randomUUID();
  const liveBlob = await legacySeal({ api_key: 'live-key', nested: { a: 1 } });
  const deletedBlob = await legacySeal({ api_key: 'deleted-key' });
  await runInDurableObject(orgStub, (_instance, state) => {
    state.storage.kv.delete(`workspaceTenantDataMigrated:integrations:${defaultWorkspaceId}`);
    for (const [id, blob, deletedAt] of [[liveId, liveBlob, null], [deletedId, deletedBlob, 1234]] as const) {
      state.storage.sql.exec(
        `INSERT INTO integrations
         (id, workspace_id, integration_type, name, category, auth_method, config,
          credentials_encrypted, created_by, created_at, updated_at, deleted_at, refresh_failures)
         VALUES (?, ?, 'postgres', ?, 'databases', 'password', '{}', ?, 'test', 111, 222, ?, 3)`,
        id, defaultWorkspaceId, `pg ${id.slice(0, 6)}`, blob, deletedAt,
      );
    }
  });

  // B, C — BYOK and the OpenAI subscription.
  await orgStub.setLlmProviderConfig('anthropic', await legacySeal({ api_key: 'sk-ant-byok' }), '{}', userId, await doCap("OrgDO.setLlmProviderConfig"));
  await orgStub.setOpenAiSubscription(
    await legacySeal({ access_token: 'oa-at', refresh_token: 'oa-rt', account_id: 'acct', expires_at: Date.now() + 3_600_000 }),
    'owner@example.com',
    'plus',
    await doCap("OrgDO.setOpenAiSubscription"),
  );

  // D — app env vars (sealed inside OrgDO, legacy since no primary) + its KV env_version.
  await orgStub.registerWorkerScript('resealapp', defaultWorkspaceId, userId);
  const kvKey = `script:resealapp--${org.slug}`;
  await testEnv.APP_KV.put(kvKey, JSON.stringify({ org_id: org.id, org_slug: org.slug, is_public: true, env_version: 5 }));
  await orgStub.setAppEnvVars(
    'resealapp',
    [
      { key: 'SECRET_A', value: 'secret-a', isSecret: true },
      { key: 'PLAIN_B', value: 'plain-b', isSecret: false },
    ],
    userId,
    await doCap("OrgDO.setAppEnvVars"),
  );
  const envVersion = JSON.parse((await testEnv.APP_KV.get(kvKey))!).env_version as number;

  // E — enterprise SSO client secret.
  await orgStub.setSsoConfig(
    {
      enabled: true,
      connection_id: 'conn-1',
      protocol: 'oidc',
      issuer: 'https://idp.example.com',
      client_id: 'client-1',
      client_secret_encrypted: await legacySeal({ client_secret: 'sso-secret' }),
      client_auth_method: 'client_secret_post',
      email_claim: 'email',
      email_domains: ['example.com'],
      jit_provisioning_enabled: false,
      config_version: 7,
      session_ttl_seconds: 3600,
      updated_at: 4242,
      updated_by: userId,
    },
    userId,
    await doCap("OrgDO.setSsoConfig"),
  );

  return { org, orgStub, wsStub, defaultWorkspaceId, wsIntegrationId, liveId, deletedId, kvKey, envVersion };
}

type Snapshot = Record<string, unknown>;
async function snapshotOrg(orgStub: DurableObjectStub<OrgDO>, workspaceId: string): Promise<Snapshot> {
  return runInDurableObject(orgStub, (_instance, state) => ({
    integrations: state.storage.sql.exec('SELECT * FROM integrations ORDER BY id').toArray(),
    llm: state.storage.sql.exec('SELECT * FROM llm_provider_config').toArray(),
    openai: state.storage.sql.exec('SELECT * FROM openai_subscription').toArray(),
    envVars: state.storage.sql.exec('SELECT * FROM worker_script_env_vars ORDER BY key').toArray(),
    sso: state.storage.sql.exec("SELECT value FROM org_info WHERE key = 'enterprise_oidc_config'").toArray(),
    migrated: state.storage.kv.get(`workspaceTenantDataMigrated:integrations:${workspaceId}`) ?? null,
  }));
}

describe('integration key reseal', () => {
  it('re-seals stores A-E and the hydrated WorkspaceDO copy, changing nothing else', async () => {
    const seeded = await seedOrg();
    const { orgStub, wsStub, defaultWorkspaceId } = seeded;

    // Audit with no primary: counts legacy everywhere, writes nothing.
    const before = await snapshotOrg(orgStub, defaultWorkspaceId);
    const audit = await orgStub.resealIntegrationCredentials({ dryRun: true }, await orgCap());
    expect(audit).toMatchObject({
      dry_run: true,
      primary: null,
      workspaces_unmigrated: 1,
      workspaces_migrated: 0,
      errors: 0,
      legacy: { integrations: 2, llm_provider_config: 1, openai_subscription: 1, worker_script_env_vars: 2, sso_config: 1 },
      remaining: { integrations: 2, llm_provider_config: 1, openai_subscription: 1, worker_script_env_vars: 2, sso_config: 1 },
      resealed: { integrations: 0, llm_provider_config: 0, openai_subscription: 0, worker_script_env_vars: 0, sso_config: 0 },
    });
    expect(audit.by_kid).toEqual({ legacy: 7 });
    expect(await snapshotOrg(orgStub, defaultWorkspaceId)).toEqual(before);
    // Results never carry ciphertext or plaintext.
    expect(JSON.stringify(audit)).not.toMatch(/ik2\.|live-key|sk-ant|secret-a|sso-secret/);

    // A real pass needs a primary.
    await expect(settled(orgStub.resealIntegrationCredentials({ dryRun: false }, await orgCap()))).rejects.toThrow(
      /INTEGRATION_KEY_PRIMARY is not set/,
    );
    expect(await snapshotOrg(orgStub, defaultWorkspaceId)).toEqual(before);

    // Primary t1: the dry run with a primary still writes nothing.
    await setPrimary(orgStub, 't1');
    const dryWithPrimary = await orgStub.resealIntegrationCredentials({ dryRun: true }, await orgCap());
    expect(dryWithPrimary).toMatchObject({ primary: 't1', resealed: { integrations: 0 }, stale: { integrations: 2 } });
    expect(await snapshotOrg(orgStub, defaultWorkspaceId)).toEqual(before);

    const result = await orgStub.resealIntegrationCredentials({ dryRun: false }, await orgCap());
    expect(result).toMatchObject({
      dry_run: false,
      primary: 't1',
      workspaces_migrated: 1,
      skipped_inflight: 0,
      conflicts: 0,
      errors: 0,
      // 2 OrgDO rows + the hydrated WorkspaceDO copy.
      resealed: { integrations: 3, llm_provider_config: 1, openai_subscription: 1, worker_script_env_vars: 2, sso_config: 1 },
      remaining: { integrations: 0, llm_provider_config: 0, openai_subscription: 0, worker_script_env_vars: 0, sso_config: 0 },
    });

    const after = await snapshotOrg(orgStub, defaultWorkspaceId);
    const integrations = after.integrations as Array<Record<string, unknown>>;
    expect(integrations).toHaveLength(3);
    const plaintext = async (blob: unknown) => decryptCredentials(blob as string, testEnv);
    for (const row of integrations) {
      expect(integrationCiphertextKid(row.credentials_encrypted as string)).toBe('t1');
    }
    const byId = new Map(integrations.map((row) => [row.id, row]));
    expect(await plaintext(byId.get(seeded.liveId)!.credentials_encrypted)).toEqual({ api_key: 'live-key', nested: { a: 1 } });
    expect(await plaintext(byId.get(seeded.deletedId)!.credentials_encrypted)).toEqual({ api_key: 'deleted-key' });
    expect(await plaintext(byId.get(seeded.wsIntegrationId)!.credentials_encrypted)).toEqual({ api_key: 'ws-legacy-key' });
    // Nothing else on the integration rows moved.
    const beforeById = new Map((before.integrations as Array<Record<string, unknown>>).map((row) => [row.id, row]));
    for (const id of [seeded.liveId, seeded.deletedId]) {
      expect({ ...byId.get(id), credentials_encrypted: null }).toEqual({ ...beforeById.get(id), credentials_encrypted: null });
    }
    expect(byId.get(seeded.liveId)).toMatchObject({ updated_at: 222, refresh_failures: 3 });

    const [llm] = after.llm as Array<Record<string, unknown>>;
    expect(integrationCiphertextKid(llm!.credentials_encrypted as string)).toBe('t1');
    expect(await plaintext(llm!.credentials_encrypted)).toEqual({ api_key: 'sk-ant-byok' });
    expect({ ...llm, credentials_encrypted: null }).toEqual({ ...(before.llm as unknown[])[0] as object, credentials_encrypted: null });

    const [openai] = after.openai as Array<Record<string, unknown>>;
    expect(integrationCiphertextKid(openai!.credentials_encrypted as string)).toBe('t1');
    expect(await plaintext(openai!.credentials_encrypted)).toMatchObject({ access_token: 'oa-at', refresh_token: 'oa-rt' });
    expect(openai!.updated_at).toBe(((before.openai as unknown[])[0] as Record<string, unknown>).updated_at);

    // D: values identical for the dispatcher, env_version not bumped.
    for (const row of after.envVars as Array<Record<string, unknown>>) {
      expect(integrationCiphertextKid(row.value_encrypted as string)).toBe('t1');
    }
    expect(
      await orgStub.getAppEnvVarsForDeploy('resealapp', await mintDoRpcCapability(testEnv, 'OrgDO.getAppEnvVarsForDeploy')),
    ).toEqual([
      { key: 'PLAIN_B', value: 'plain-b', isSecret: false },
      { key: 'SECRET_A', value: 'secret-a', isSecret: true },
    ]);
    expect(JSON.parse((await testEnv.APP_KV.get(seeded.kvKey))!).env_version).toBe(seeded.envVersion);

    // E: same config (config_version / updated_at untouched), new seal.
    const ssoBefore = JSON.parse(((before.sso as Array<{ value: string }>)[0]!).value);
    const ssoAfter = JSON.parse(((after.sso as Array<{ value: string }>)[0]!).value);
    expect(integrationCiphertextKid(ssoAfter.client_secret_encrypted)).toBe('t1');
    expect(await plaintext(ssoAfter.client_secret_encrypted)).toEqual({ client_secret: 'sso-secret' });
    expect({ ...ssoAfter, client_secret_encrypted: null }).toEqual({ ...ssoBefore, client_secret_encrypted: null });
    expect(ssoAfter.config_version).toBe(7);
    expect(Object.keys(ssoAfter)).toEqual(Object.keys(ssoBefore));

    // Idempotent: a second pass finds nothing.
    const again = await orgStub.resealIntegrationCredentials({ dryRun: false }, await orgCap());
    expect(Object.values(again.resealed).every((n) => n === 0)).toBe(true);
    expect(Object.values(again.stale).every((n) => n === 0)).toBe(true);
    expect(again.by_kid).toEqual({ t1: 8 });

    // The WorkspaceDO's dead copy: dry run counts it, real run re-seals it.
    await setPrimary(wsStub, 't1');
    const wsAudit = await wsStub.resealLegacyIntegrations({ dryRun: true }, await wsCap());
    expect(wsAudit).toMatchObject({ legacy: { workspace_integrations: 1 }, resealed: { workspace_integrations: 0 } });
    const wsResult = await wsStub.resealLegacyIntegrations({ dryRun: false }, await wsCap());
    expect(wsResult).toMatchObject({ resealed: { workspace_integrations: 1 }, remaining: { workspace_integrations: 0 } });
    const wsRow = await runInDurableObject(wsStub, (_instance, state) =>
      state.storage.sql
        .exec<{ credentials_encrypted: string; updated_at: number }>(
          'SELECT credentials_encrypted, updated_at FROM integrations WHERE id = ?',
          seeded.wsIntegrationId,
        )
        .toArray()[0]!,
    );
    expect(integrationCiphertextKid(wsRow.credentials_encrypted)).toBe('t1');
    expect(await plaintext(wsRow.credentials_encrypted)).toEqual({ api_key: 'ws-legacy-key' });

    // Rotation to a second kid works the same way (t1 -> t2).
    await setPrimary(orgStub, 't2');
    const rotated = await orgStub.resealIntegrationCredentials({ dryRun: false }, await orgCap());
    expect(rotated.by_kid).toEqual({ t1: 8 });
    expect(rotated.resealed.integrations).toBe(3);
    expect(Object.values(rotated.remaining).every((n) => n === 0)).toBe(true);
    expect(rotated.errors).toBe(0);
    await setPrimary(orgStub, null);
    await setPrimary(wsStub, null);
  });

  it('skips an integration whose OAuth refresh is in flight; the refresh keeps its rotated tokens (sealed with the primary)', async () => {
    const tokenUrl = 'https://reseal-token.test/token';
    const orgStub = testEnv.ORG.get(testEnv.ORG.newUniqueId());
    const workspaceId = crypto.randomUUID();
    const integrationId = crypto.randomUUID();
    const key = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    );
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', (key as CryptoKeyPair).privateKey));
    const serviceAccountJson = JSON.stringify({
      client_email: 'reseal@example.com',
      private_key: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`,
      token_uri: tokenUrl,
    });
    const blob = await legacySeal({ service_account_json: serviceAccountJson, access_token: 'old-token' });
    await runInDurableObject(orgStub, (_instance, state) => {
      const now = Date.now();
      state.storage.sql.exec(
        `INSERT INTO integrations
         (id, workspace_id, integration_type, name, category, auth_method, config,
          credentials_encrypted, created_by, created_at, updated_at, token_expires_at)
         VALUES (?, ?, 'bigquery', 'ERP', 'databases', 'service_account', '{}', ?, 'test', ?, ?, ?)`,
        integrationId, workspaceId, blob, now, now, now - 60_000,
      );
    });
    await setPrimary(orgStub, 't1');

    await runInDurableObject(orgStub, async (instance, state) => {
      const org = instance as unknown as OrgDO;
      let release!: (response: Response) => void;
      const providerResponse = new Promise<Response>((resolve) => { release = resolve; });
      let providerCalled!: () => void;
      const called = new Promise<void>((resolve) => { providerCalled = resolve; });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        providerCalled();
        return providerResponse;
      });
      try {
        const refresh = org.ensureFreshWorkspaceIntegration(
          workspaceId,
          integrationId,
          await mintDoRpcCapability(testEnv, 'OrgDO.ensureFreshWorkspaceIntegration'),
        );
        await called;

        const during = await org.resealIntegrationCredentials({ dryRun: false }, await orgCap());
        expect(during).toMatchObject({ skipped_inflight: 1, resealed: { integrations: 0 }, remaining: { integrations: 1 } });
        const stored = state.storage.sql
          .exec<{ credentials_encrypted: string }>('SELECT credentials_encrypted FROM integrations WHERE id = ?', integrationId)
          .toArray()[0]!;
        expect(stored.credentials_encrypted).toBe(blob);

        release(Response.json({ access_token: 'fresh-token', token_type: 'Bearer', expires_in: 3600 }));
        const refreshed = await refresh;
        // The refresh landed (its CAS on the ciphertext still matched) and sealed with the primary.
        expect(integrationCiphertextKid(refreshed!.credentials_encrypted)).toBe('t1');
        expect(await decryptCredentials(refreshed!.credentials_encrypted, testEnv)).toMatchObject({
          access_token: 'fresh-token',
          service_account_json: serviceAccountJson,
        });

        const next = await org.resealIntegrationCredentials({ dryRun: false }, await orgCap());
        expect(next).toMatchObject({ skipped_inflight: 0, stale: { integrations: 0 }, remaining: { integrations: 0 } });
      } finally {
        fetchSpy.mockRestore();
      }
    });
    await setPrimary(orgStub, null);
  });

  it('a lost CAS leaves the newer row untouched and counts a conflict', async () => {
    const orgStub = testEnv.ORG.get(testEnv.ORG.newUniqueId());
    const workspaceId = crypto.randomUUID();
    const integrationId = crypto.randomUUID();
    const original = await legacySeal({ api_key: 'v1' });
    const keys = prepareIntegrationKeys(
      Object.create(testEnv, { INTEGRATION_KEY_PRIMARY: { value: 't1' } }) as KeyEnv,
    );
    const concurrent = await encryptCredentials({ api_key: 'v2-from-user-save' }, keys);
    await runInDurableObject(orgStub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO integrations
         (id, workspace_id, integration_type, name, category, auth_method, config,
          credentials_encrypted, created_by, created_at, updated_at)
         VALUES (?, ?, 'postgres', 'pg', 'databases', 'password', '{}', ?, 'test', 1, 2)`,
        integrationId, workspaceId, original,
      );
      // A user save lands between the reseal's read and its CAS write.
      const realSql = state.storage.sql;
      const racingSql = new Proxy(realSql, {
        get(target, prop, receiver) {
          if (prop !== 'exec') return Reflect.get(target, prop, receiver);
          return (query: string, ...args: unknown[]) => {
            if (query.startsWith('UPDATE integrations SET credentials_encrypted')) {
              target.exec('UPDATE integrations SET credentials_encrypted = ? WHERE id = ?', concurrent, integrationId);
            }
            return target.exec(query, ...(args as SqlStorageValue[]));
          };
        },
      });
      const result = newResealResult(false, keys);
      await resealIntegrationsTable({
        sql: racingSql,
        result,
        keys,
        store: 'integrations',
        scopedByWorkspace: true,
      });
      expect(result).toMatchObject({ conflicts: 1, resealed: { integrations: 0 }, remaining: { integrations: 1 }, errors: 0 });
      const row = realSql
        .exec<{ credentials_encrypted: string }>('SELECT credentials_encrypted FROM integrations WHERE id = ?', integrationId)
        .toArray()[0]!;
      expect(row.credentials_encrypted).toBe(concurrent);
      expect(await decryptCredentials(row.credentials_encrypted, keys)).toEqual({ api_key: 'v2-from-user-save' });
    });
  });

  it('counts an undecryptable or malformed blob as an error and keeps going', async () => {
    const orgStub = testEnv.ORG.get(testEnv.ORG.newUniqueId());
    const workspaceId = crypto.randomUUID();
    const good = await legacySeal({ api_key: 'ok' });
    const foreign = await encryptCredentials({ api_key: 'x' }, 'some-other-legacy-key');
    await runInDurableObject(orgStub, (_instance, state) => {
      for (const [id, blob] of [['a-good', good], ['b-foreign', foreign], ['c-malformed', 'ik2.nope']]) {
        state.storage.sql.exec(
          `INSERT INTO integrations
           (id, workspace_id, integration_type, name, category, auth_method, config,
            credentials_encrypted, created_by, created_at, updated_at)
           VALUES (?, ?, 'postgres', ?, 'databases', 'password', '{}', ?, 'test', 1, 2)`,
          id, workspaceId, id, blob,
        );
      }
    });
    await setPrimary(orgStub, 't1');
    const result = await orgStub.resealIntegrationCredentials({ dryRun: false }, await orgCap());
    expect(result).toMatchObject({ errors: 2, resealed: { integrations: 1 }, remaining: { integrations: 2 } });
    expect(result.error_samples.map((sample) => sample.id).sort()).toEqual(['b-foreign', 'c-malformed']);
    expect(JSON.stringify(result.error_samples)).not.toContain(foreign);
    await setPrimary(orgStub, null);
  });

  it('rejects calls without a valid capability', async () => {
    const orgStub = testEnv.ORG.get(testEnv.ORG.newUniqueId());
    const wsStub = testEnv.WORKSPACE.get(testEnv.WORKSPACE.newUniqueId());
    await expect(settled(orgStub.resealIntegrationCredentials({ dryRun: true }, 'forged'))).rejects.toThrow(/capability/);
    await expect(
      settled(
        orgStub.resealIntegrationCredentials(
          { dryRun: true },
          await mintDoRpcCapability(testEnv, 'OrgDO.getLlmProviderConfig'),
        ),
      ),
    ).rejects.toThrow(/capability/);
    await expect(settled(wsStub.resealLegacyIntegrations({ dryRun: true }, 'forged'))).rejects.toThrow(/capability/);
  });

  it('defaults to a dry run when dryRun is omitted', async () => {
    const orgStub = testEnv.ORG.get(testEnv.ORG.newUniqueId());
    const blob = await legacySeal({ api_key: 'k' });
    await runInDurableObject(orgStub, (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO llm_provider_config (id, provider, credentials_encrypted, config, created_by, created_at, updated_at)
         VALUES ('active', 'anthropic', ?, '{}', 'u', 1, 2)`,
        blob,
      );
    });
    await setPrimary(orgStub, 't1');
    const result = await orgStub.resealIntegrationCredentials({}, await orgCap());
    expect(result).toMatchObject({ dry_run: true, stale: { llm_provider_config: 1 }, resealed: { llm_provider_config: 0 } });
    await setPrimary(orgStub, null);
  });
});
