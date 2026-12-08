import { doCap } from './test-helpers';
/**
 * The resumable integration key reseal backfill (integration-key-reseal.ts):
 * phase progression (KV orgs -> KV workspaces -> D1 orgs -> D1 workspaces),
 * cursor resume, the gate, error counting, D1-only (orphan) ids, and the
 * dry-run audit that proves zero legacy objects remain.
 */
import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import { getAppIndexDatabase } from '../src/app-index-db';
import {
  getIntegrationKeyResealState,
  getIntegrationKeyResealStatus,
  handleIntegrationKeyResealCron,
  isIntegrationKeyResealClean,
  resetIntegrationKeyReseal,
  runIntegrationKeyResealStep,
  startIntegrationKeyReseal,
  type IntegrationKeyResealEnv,
  type IntegrationKeyResealState,
} from '../src/integration-key-reseal';
import { encryptCredentials } from '../../../src/lib/integration-crypto';
import { createOrg, createUser, type TestEnv } from './test-helpers';

const testEnv = env as unknown as TestEnv & IntegrationKeyResealEnv;
const email = () => `backfill-${crypto.randomUUID()}@example.com`;

function envWith(overrides: Record<string, string>): IntegrationKeyResealEnv {
  return Object.create(
    testEnv,
    Object.fromEntries(Object.entries(overrides).map(([key, value]) => [key, { value, enumerable: true }])),
  ) as IntegrationKeyResealEnv;
}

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

/** Every DO the walk will touch: KV-indexed orgs/workspaces plus D1-mirrored ones. */
async function allWalkedIds(): Promise<{ orgs: Set<string>; workspaces: Set<string> }> {
  const listAll = async (prefix: string) => {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await testEnv.APP_KV.list({ prefix, cursor });
      ids.push(...page.keys.map((key) => key.name.slice(prefix.length)));
      if (page.list_complete || !page.cursor) break;
      cursor = page.cursor;
    }
    return ids;
  };
  const db = testEnv.APP_DB!;
  // One query per table: D1 caps compound SELECT terms.
  const d1Orgs: Array<{ id: string }> = [{ id: '' }].slice(1);
  for (const [table, column] of [
    ['orgs', 'id'], ['workspaces', 'org_id'], ['org_memberships', 'org_id'],
    ['threads', 'org_id'], ['apps', 'org_id'], ['invitations', 'org_id'],
  ]) {
    d1Orgs.push(...(await db.prepare(`SELECT DISTINCT ${column} AS id FROM ${table}`).all<{ id: string }>()).results);
  }
  const d1Workspaces = (await db.prepare('SELECT id FROM workspaces').all<{ id: string }>()).results;
  return {
    orgs: new Set([...(await listAll('org_index:')), ...d1Orgs.map((row) => row.id)]),
    workspaces: new Set([...(await listAll('workspace_org:')), ...d1Workspaces.map((row) => row.id)]),
  };
}

async function primeAll(kid: string | null): Promise<void> {
  const { orgs, workspaces } = await allWalkedIds();
  for (const id of orgs) await setPrimary(testEnv.ORG.get(testEnv.ORG.idFromName(id)), kid);
  for (const id of workspaces) await setPrimary(testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(id)), kid);
}

async function runToDone(jobEnv: IntegrationKeyResealEnv, pageSize = 25): Promise<IntegrationKeyResealState> {
  let state = await getIntegrationKeyResealState(jobEnv);
  for (let i = 0; i < 200 && state.status === 'running'; i++) {
    state = await runIntegrationKeyResealStep(jobEnv, pageSize);
  }
  return state;
}

describe('integration key reseal backfill', () => {
  it('walks KV then D1, resumes from its cursor, gates writes, and audits to zero', async () => {
    const appIndex = getAppIndexDatabase(testEnv)!;
    await appIndex.ensureSchema();
    await resetIntegrationKeyReseal(testEnv);

    // Org A: indexed in KV, legacy BYOK + an un-hydrated legacy WorkspaceDO row.
    const { userId } = await createUser(testEnv, email(), 'password123', 'Backfill Owner');
    const { org: orgA, defaultWorkspaceId: wsA } = await createOrg(testEnv, 'Backfill A', userId);
    const orgAStub = testEnv.ORG.get(testEnv.ORG.idFromName(orgA.id));
    await orgAStub.setLlmProviderConfig('anthropic', await encryptCredentials({ api_key: 'a' }, testEnv), '{}', userId, await doCap("OrgDO.setLlmProviderConfig"));
    await testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(wsA)).createIntegration(
      crypto.randomUUID(), 'airtable', 'A legacy', 'saas', 'api_key', '{}',
      await encryptCredentials({ api_key: 'ws-a' }, testEnv), userId, undefined, await doCap('WorkspaceDO.createIntegration'),
    );
    await runInDurableObject(orgAStub, (_instance, state) => {
      state.storage.kv.delete(`workspaceTenantDataMigrated:integrations:${wsA}`);
    });

    // Org B: known to D1 only (its org_index: key is gone) — the orphan phase must find it.
    const { org: orgB, defaultWorkspaceId: wsB } = await createOrg(testEnv, 'Backfill B', userId);
    const orgBStub = testEnv.ORG.get(testEnv.ORG.idFromName(orgB.id));
    await orgBStub.setLlmProviderConfig('openai', await encryptCredentials({ api_key: 'b' }, testEnv), '{}', userId, await doCap("OrgDO.setLlmProviderConfig"));
    await testEnv.APP_KV.delete(`org_index:${orgB.id}`);
    await testEnv.APP_DB!.prepare('INSERT OR IGNORE INTO orgs (id, name, created_at) VALUES (?, ?, ?)')
      .bind(orgB.id, 'Backfill B', Date.now()).run();

    // Workspace C: D1-only workspace with a legacy WorkspaceDO row.
    const wsC = crypto.randomUUID();
    await testEnv.WORKSPACE.get(testEnv.WORKSPACE.idFromName(wsC)).createIntegration(
      crypto.randomUUID(), 'airtable', 'C legacy', 'saas', 'api_key', '{}',
      await encryptCredentials({ api_key: 'ws-c' }, testEnv), userId, undefined, await doCap('WorkspaceDO.createIntegration'),
    );
    await testEnv.APP_DB!.prepare('INSERT OR IGNORE INTO workspaces (id, name, org_id, created_at) VALUES (?, ?, ?, ?)')
      .bind(wsC, 'C', `gone-${crypto.randomUUID()}`, Date.now()).run();
    await testEnv.APP_KV.delete(`workspace_org:${wsC}`);
    void wsB;

    // --- Gate: off by default; on without a primary is still refused.
    await expect(startIntegrationKeyReseal(testEnv, { dryRun: false })).rejects.toThrow(/disabled/);
    await expect(
      startIntegrationKeyReseal(envWith({ INTEGRATION_KEY_RESEAL_ENABLED: '1' }), { dryRun: false }),
    ).rejects.toThrow(/INTEGRATION_KEY_PRIMARY is not set/);
    await expect(
      startIntegrationKeyReseal(
        envWith({ INTEGRATION_KEY_RESEAL_ENABLED: '1', INTEGRATION_KEY_PRIMARY: 'missing' }),
        { dryRun: false },
      ),
    ).rejects.toThrow(/not present in INTEGRATION_KEYRING/);
    // The cron does nothing while the gate is off, even with a job running.
    await startIntegrationKeyReseal(testEnv, { dryRun: true });
    await handleIntegrationKeyResealCron(testEnv);
    expect((await getIntegrationKeyResealState(testEnv)).phase).toBe('orgs');
    expect((await getIntegrationKeyResealState(testEnv)).orgs_visited).toBe(0);

    // --- Audit (dry run) by hand, one DO per page, to show cursor resume.
    // Org B is out of KV, so the KV org walk is one page; the workspace walk
    // (A's and B's default workspaces) needs two, leaving a cursor between.
    let state = await runIntegrationKeyResealStep(testEnv, 1);
    expect(state).toMatchObject({ status: 'running', orgs_visited: 1 });
    while (state.phase === 'orgs') state = await runIntegrationKeyResealStep(testEnv, 1);
    state = await runIntegrationKeyResealStep(testEnv, 1);
    expect(state).toMatchObject({ status: 'running', phase: 'workspaces', workspaces_visited: 1 });
    expect(state.cursor).not.toBeNull();
    // A fresh read resumes from the stored cursor.
    expect((await getIntegrationKeyResealState(testEnv)).cursor).toBe(state.cursor);
    state = await runToDone(testEnv, 1);
    expect(state.status).toBe('done');
    expect(state.phase).toBe('done');
    expect(state.dry_run).toBe(true);
    expect(state.errors).toBe(0);
    expect(state.d1_orphan_orgs_visited).toBeGreaterThanOrEqual(1);
    expect(state.d1_orphan_workspaces_visited).toBeGreaterThanOrEqual(1);
    expect(state.remaining.llm_provider_config).toBeGreaterThanOrEqual(2);
    expect(state.remaining.workspace_integrations).toBeGreaterThanOrEqual(2);
    expect(state.workspaces_unmigrated).toBeGreaterThanOrEqual(1);
    expect(isIntegrationKeyResealClean(state)).toBe(false);
    // The audit wrote nothing.
    const llmA = await runInDurableObject(orgAStub, (_instance, s) =>
      s.storage.sql.exec<{ credentials_encrypted: string }>("SELECT credentials_encrypted FROM llm_provider_config").toArray()[0]!,
    );
    expect(llmA.credentials_encrypted.includes('.')).toBe(false);

    // --- Real reseal: gate on, primary t1 everywhere (job env + every DO).
    const writeEnv = envWith({ INTEGRATION_KEY_RESEAL_ENABLED: '1', INTEGRATION_KEY_PRIMARY: 't1' });
    await primeAll('t1');
    await startIntegrationKeyReseal(writeEnv, { dryRun: false });
    // A step with the gate turned off refuses (kill switch).
    await expect(runIntegrationKeyResealStep(testEnv)).rejects.toThrow(/disabled/);
    // A primary change mid-job refuses too.
    await expect(
      runIntegrationKeyResealStep(envWith({ INTEGRATION_KEY_RESEAL_ENABLED: '1', INTEGRATION_KEY_PRIMARY: 't2' })),
    ).rejects.toThrow(/changed/);
    await handleIntegrationKeyResealCron(writeEnv); // the cron advances it while enabled
    state = await runToDone(writeEnv);
    expect(state.status).toBe('done');
    expect(state.errors).toBe(0);
    expect(state.resealed.llm_provider_config).toBeGreaterThanOrEqual(2);
    expect(state.resealed.workspace_integrations).toBeGreaterThanOrEqual(2);
    expect(state.resealed.integrations).toBeGreaterThanOrEqual(1); // the hydrated copy of A's workspace row
    expect(state.workspaces_migrated).toBeGreaterThanOrEqual(1);
    // A real pass is never the gate, even when it finished with nothing left.
    expect(isIntegrationKeyResealClean(state)).toBe(false);
    expect(isIntegrationKeyResealClean({ ...state, dry_run: true, conflicts: 1 })).toBe(false);

    // --- Audit again: clean.
    await startIntegrationKeyReseal(writeEnv, { dryRun: true });
    state = await runToDone(writeEnv);
    expect(state.remaining).toEqual(Object.fromEntries(Object.keys(state.remaining).map((key) => [key, 0])));
    expect(isIntegrationKeyResealClean(state)).toBe(true);
    expect(Object.keys(state.by_kid)).toEqual(['t1']);
    const status = await getIntegrationKeyResealStatus(writeEnv);
    expect(status).toMatchObject({ clean: true, remaining_total: 0, enabled: true });
    expect(status.key_config).toMatchObject({ keyring_kids: ['t1', 't2'], primary: 't1', writes: 'ik2', error: null });
    expect(JSON.stringify(status)).not.toMatch(/dGVzdC1pbnRlZ3JhdGlvbi/);

    await primeAll(null);
  });

  it('counts a failing DO as an error, records it, and keeps walking', async () => {
    const appIndex = getAppIndexDatabase(testEnv)!;
    await appIndex.ensureSchema();
    await resetIntegrationKeyReseal(testEnv);
    // An org whose blob was sealed under a key this env does not have.
    const { userId } = await createUser(testEnv, email(), 'password123', 'Broken Owner');
    const { org } = await createOrg(testEnv, 'Broken Org', userId);
    const stub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    await stub.setLlmProviderConfig('anthropic', await encryptCredentials({ api_key: 'x' }, 'not-the-legacy-key'), '{}', userId, await doCap("OrgDO.setLlmProviderConfig"));

    const writeEnv = envWith({ INTEGRATION_KEY_RESEAL_ENABLED: '1', INTEGRATION_KEY_PRIMARY: 't1' });
    await primeAll('t1');
    await startIntegrationKeyReseal(writeEnv, { dryRun: false });
    const state = await runToDone(writeEnv);
    expect(state.status).toBe('done');
    expect(state.errors).toBeGreaterThanOrEqual(1);
    expect(state.error_samples.some((sample) => sample.id === org.id && sample.store === 'llm_provider_config')).toBe(true);
    expect(state.last_error).toMatch(/OperationError|decrypt/i);
    expect(isIntegrationKeyResealClean(state)).toBe(false);
    await primeAll(null);
  });
});
