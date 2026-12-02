import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import {
  dynamicBundleObjectKey,
  type DynamicWorkerBundleRecord,
} from '../../workers/main/src/dynamic-worker-registry';
import {
  MIGRATION_SIG_HEADER, MIGRATION_TS_HEADER, signMigrationRequest,
} from '../../workers/dispatcher/src/dynamic/migration-protocol';
import {
  READ_ONLY_VERIFICATION_PATH, readOnlyVerificationScope,
} from '../../workers/dispatcher/src/dynamic/read-only-verification-auth';
import type { ReadOnlySqlSnapshot } from '../../workers/dispatcher/src/dynamic/read-only-snapshot';
import type { TenantObjectSupervisorDO } from '../../workers/dispatcher/src/dynamic/supervisor-do';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const configPath = join(root, 'workers/dispatcher/wrangler.prod.jsonc');
const app = 'accounts-by-state--gmie6a';
const unrelated = 'wrangler-fixture--localtest';
const className = 'Store';
const objectId = 'name:fixture';
const sourceHexId = 'e'.repeat(64);
const secret = 'synthetic-migration-secret';
const bundleSha = 'synthetic-bundle';
const domain = 'dispatcher-fixture.invalid';

const customer = `
  import { DurableObject } from 'cloudflare:workers';
  export class Store extends DurableObject {
    constructor(ctx, env) {
      super(ctx, env);
      ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS events (kind TEXT)');
      ctx.storage.sql.exec("INSERT INTO events VALUES ('constructor')");
    }
    getData() {
      return this.ctx.storage.sql.exec('SELECT kind FROM events ORDER BY kind').toArray();
    }
    fetch() {
      return Response.json(this.getData());
    }
    armAlarm() {
      return this.ctx.storage.setAlarm(Date.now() + 10);
    }
    alarm() {
      this.ctx.storage.sql.exec("INSERT INTO events VALUES ('alarm')");
    }
    exceedWriteQuota() {
      this.ctx.storage.sql.exec(
        "WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM numbers WHERE n <= 100000) " +
        "INSERT INTO events SELECT 'quota' FROM numbers"
      );
    }
  }
  export default {
    async fetch(request, env) {
      const stub = env.STORE.getByName('fixture');
      try {
        switch (new URL(request.url).pathname) {
          case '/do-fetch': return await stub.fetch(request);
          case '/do-alarm': await stub.armAlarm(); return new Response(null, { status: 204 });
          case '/quota': await stub.exceedWriteQuota(); return new Response(null, { status: 204 });
          default: return Response.json(await stub.getData());
        }
      } catch (error) {
        // Preserve the failing RPC's message in the synthetic HTTP response.
        if (error.message.startsWith('This app reached its ')) throw error;
        return new Response(error.message, { status: 500 });
      }
    }
  };
`;

function bundleRecord(dispatchScriptName: string): DynamicWorkerBundleRecord {
  const [scriptName, orgSlug] = dispatchScriptName.split('--') as [string, string];
  return {
    schemaVersion: 2, appId: dispatchScriptName, scriptName, dispatchScriptName,
    orgId: 'local-test-org', orgSlug, workspaceId: 'local-test-workspace',
    bundleSha, createdAt: '', compatibilityDate: '2026-07-13', compatibilityFlags: [],
    mainModule: 'customer.mjs',
    modules: { 'customer.mjs': { type: 'js', name: 'customer.mjs', content: customer } },
    bindings: [{ type: 'durable_object_namespace', name: 'STORE', class_name: className }],
    doBindings: { STORE: className }, doClasses: [className], hasAssets: false, hasCodemodeLoader: false,
  };
}

let outDir: string | undefined;
let mf: Miniflare | undefined;

beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), 'dispatcher-wrangler-'));
  // This is the same dry-run build from the production config and the lockfile's
  // Wrangler. Miniflare below connects the resulting modules only to local bindings.
  await exec(join(root, 'node_modules/.bin/wrangler'), [
    'deploy', '--dry-run', '--config', configPath, '--outdir', outDir,
  ], { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });

  const config = unstable_readConfig({ config: configPath });
  const buildDir = outDir;
  const main = { type: 'ESModule' as const, path: 'index.js', contents: await readFile(join(buildDir, 'index.js'), 'utf8') };
  const files = await readdir(buildDir, { recursive: true });
  const additionalModules = await Promise.all(files.filter((file) => file.endsWith('db-query-runner.mjs')).map(async (file) => ({
    type: 'Text' as const, path: file, contents: await readFile(join(buildDir, file), 'utf8'),
  })));
  const compatibility = {
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
  };
  // Expose the internal generator only in a separate inspection worker. The
  // dispatcher under test below runs the original unmodified Wrangler artifact.
  const probe = `
    import { generateDynamicWorkerWrapperSource } from './probe-dispatcher.js';
    export default { async fetch(request, env) {
      if (request.method === 'POST') {
        return new Response(generateDynamicWorkerWrapperSource(await request.json()));
      }
      // Miniflare ingress replaces Host. Construct the incoming tenant request
      // inside workerd and forward it through the dispatcher's public fetch.
      const host = request.headers.get('X-Test-Host');
      return env.DISPATCHER.fetch(new Request('https://' + host + new URL(request.url).pathname, {
        headers: { Host: host },
      }));
    } };
  `;
  mf = new Miniflare({
    cf: false,
    workers: [
      {
        name: 'dispatcher', ...compatibility, modules: [main, ...additionalModules],
        bindings: {
          ...config.vars,
          LOCAL_APP_VANITY_DOMAIN: domain,
          MIGRATION_HMAC_SECRET: secret,
        },
        durableObjects: { TENANT_DO_SUPERVISOR: { className: 'TenantObjectSupervisorDO', useSQLite: true } },
        kvNamespaces: ['APP_KV'], r2Buckets: ['R2_BUCKET'], workerLoaders: { USER_APP_LOADER: {} },
      },
      {
        name: 'probe', ...compatibility, modules: [
          { type: 'ESModule', path: 'probe.js', contents: probe },
          { ...main, path: 'probe-dispatcher.js', contents: main.contents + '\nexport { generateDynamicWorkerWrapperSource };\n' },
          ...additionalModules,
        ],
        serviceBindings: { DISPATCHER: 'dispatcher' },
      },
    ],
  });
  const kv = await mf.getKVNamespace('APP_KV', 'dispatcher');
  const bucket = await mf.getR2Bucket('R2_BUCKET', 'dispatcher');
  for (const dispatchScriptName of [app, unrelated]) {
    const record = bundleRecord(dispatchScriptName);
    const bundleKey = dynamicBundleObjectKey(dispatchScriptName, bundleSha);
    await bucket.put(bundleKey, JSON.stringify(record));
    await kv.put(`script:${dispatchScriptName}`, JSON.stringify({
      org_id: record.orgId, org_slug: record.orgSlug, is_public: true,
      runtime_mode: 'dynamic', bundle_r2_key: bundleKey, bundle_sha: bundleSha,
      has_assets: false, quota_tier: 'free',
    }));
  }
});

afterAll(async () => {
  try {
    await mf?.dispose();
  } finally {
    if (outDir) await rm(outDir, { recursive: true, force: true });
  }
});

async function appRequest(dispatchScriptName: string, path: string) {
  const probe = await mf!.getWorker('probe');
  return probe.fetch(`https://probe.invalid${path}`, {
    headers: { 'X-Test-Host': `${dispatchScriptName}.${domain}` },
  });
}

async function jsonResult(response: Awaited<ReturnType<typeof appRequest>>) {
  const text = await response.text();
  return { status: response.status, body: response.headers.get('Content-Type')?.includes('application/json')
    ? JSON.parse(text) as unknown : text };
}

async function verify(dispatchScriptName: string, authenticated = true) {
  const identity = { dispatchScriptName, className, objectId, sourceHexId };
  const ts = Date.now();
  const headers = authenticated ? {
    [MIGRATION_TS_HEADER]: String(ts),
    [MIGRATION_SIG_HEADER]: await signMigrationRequest(secret, readOnlyVerificationScope(identity), ts),
  } : undefined;
  return jsonResult(await mf!.dispatchFetch(
    `https://${domain}${READ_ONLY_VERIFICATION_PATH}?${new URLSearchParams(identity)}`, { headers },
  ));
}

describe('production Wrangler dispatcher bundle in workerd', () => {
  it('serves opted-in DO RPC, fetch and alarms with repeatable verifier reads', async () => {
    const supervisorKey = `${app}:${className}:${objectId}`;
    const supervisors = await mf!.getDurableObjectNamespace('TENANT_DO_SUPERVISOR', 'dispatcher');
    const supervisor = supervisors.get(supervisors.idFromName(supervisorKey)) as unknown as
      Pick<TenantObjectSupervisorDO, 'setMigrationState'>;
    // Seed only the migration marker. The ordinary request establishes the
    // destination identity, starts the normal facet, and writes tenant SQL.
    await supervisor.setMigrationState({ status: 'migrated', legacyHexId: sourceHexId });
    expect(await verify(app, false)).toEqual({ status: 403, body: { ok: false, errorCode: 'READ_ONLY_FORBIDDEN' } });
    expect(await verify(app)).toEqual({ status: 409, body: { ok: false, errorCode: 'READ_ONLY_DESTINATION_NOT_VERIFIABLE' } });

    const initialRows = [{ kind: 'constructor' }];
    expect(await jsonResult(await appRequest(app, '/getData'))).toEqual({ status: 200, body: initialRows });
    expect(await jsonResult(await appRequest(app, '/do-fetch'))).toEqual({ status: 200, body: initialRows });
    const initial = await verify(app);
    expect(initial).toMatchObject({
      status: 200, body: { ok: true, supervisorKey, sourceHexId, snapshot: {
        tables: [{ name: 'events', rowCount: 1, contentSha256: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      } },
    });
    const initialSnapshot = (initial.body as { snapshot: ReadOnlySqlSnapshot }).snapshot;
    expect(await verify(app)).toMatchObject({ status: 200, body: { snapshot: initialSnapshot } });
    expect(await jsonResult(await appRequest(app, '/getData'))).toEqual({ status: 200, body: initialRows });

    expect((await appRequest(app, '/do-alarm')).status).toBe(204);
    await expect.poll(async () => jsonResult(await appRequest(app, '/getData')), { timeout: 5_000 })
      .toEqual({ status: 200, body: [{ kind: 'alarm' }, ...initialRows] });
    const afterAlarm = await verify(app);
    expect(afterAlarm).toMatchObject({
      status: 200, body: { snapshot: { tables: [{ name: 'events', rowCount: 2,
        schemaSha256: initialSnapshot.tables[0]!.schemaSha256 }] } },
    });
    expect((afterAlarm.body as { snapshot: ReadOnlySqlSnapshot }).snapshot.tables[0]!.contentSha256)
      .not.toBe(initialSnapshot.tables[0]!.contentSha256);
  });

  it('serves an unrelated app, preserves its quota response, and refuses verification', async () => {
    expect(await jsonResult(await appRequest(unrelated, '/getData')))
      .toEqual({ status: 200, body: [{ kind: 'constructor' }] });
    expect(await verify(unrelated)).toEqual({
      status: 409, body: { ok: false, errorCode: 'READ_ONLY_DESTINATION_NOT_VERIFIABLE' },
    });
    expect(await jsonResult(await appRequest(unrelated, '/quota'))).toEqual({
      status: 429, body: "This app reached its free plan's daily database limit. It resets at midnight UTC; upgrade the plan for higher limits.",
    });
  });

  it('emits the baseline wrapper byte for byte for an unrelated app', async () => {
    const probe = await mf!.getWorker('probe');
    const response = await probe.fetch('https://probe.invalid/', {
      method: 'POST', body: JSON.stringify(bundleRecord(unrelated)),
    });
    expect(response.status).toBe(200);
    // SHA-256 of this same fixture rendered by the Wrangler bundle of main at 054cb92ff.
    expect(createHash('sha256').update(await response.text()).digest('hex'))
      .toBe('b85f25f2683493195c7c96993d392ef76ad76be37ecfb4eb73c335de7b352d0f');
  });
});
