/**
 * Real local workerd/SQLite comparison, once per revision, with no account access.
 *   bun scripts/benchmark-shim-import.ts [--rows 500000] [--latency-ms 0]
 *     [--variant both|before|after] [--output /tmp/shim-benchmark.jsonl]
 *
 * Source, target, and supervisor run in separate local Worker isolates. The actual
 * generated shim/importer and supervisor migration loop are used; only the facet
 * mount is adapted to a target DO binding. This measures local workerd, not WAN RTT
 * or production. --latency-ms explicitly adds a synthetic delay per source/import
 * request. Both variants use identical generated rows, storage, and verification.
 */
import { Miniflare, Log, LogLevel } from 'miniflare';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
function option(name: string, fallback: string) {
  const index = args.indexOf(name);
  return index < 0 ? fallback : (args[index + 1] ?? '');
}
const rows = Number(option('--rows', '500000'));
const latencyMs = Number(option('--latency-ms', '0'));
const baselineRef = option('--baseline', 'dfb6c4c56');
const variant = option('--variant', 'both');
const output = option('--output', '');
if (!Number.isSafeInteger(rows) || rows < 1 || !Number.isFinite(latencyMs) || latencyMs < 0) {
  throw new Error('Expected --rows positive integer and --latency-ms nonnegative number');
}
if (!['both', 'before', 'after'].includes(variant)) throw new Error('Expected --variant both, before, or after');
if (output) await writeFile(output, '');
async function record(value: unknown) {
  const line = JSON.stringify(value);
  console.log(line);
  if (output) await appendFile(output, `${line}\n`);
}
const temporary = await mkdtemp(path.join(tmpdir(), 'chiridion-workerd-benchmark-'));
const dynamicDir = path.join(root, 'workers/dispatcher/src/dynamic');

async function sourceAt(filename: string, ref: string | null) {
  if (!ref) return readFile(filename, 'utf8');
  const result = Bun.spawnSync(['git', 'show', `${ref}:${path.relative(root, filename)}`], { cwd: root });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

async function generatedSources(ref: string | null) {
  const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'bun' });
  const load = async (name: string) => {
    const source = transpiler.transformSync(await sourceAt(path.join(dynamicDir, name), ref));
    return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  };
  const [shim, importer] = await Promise.all([load('export-shim.ts'), load('importer-facet.ts')]);
  return {
    shim: shim.buildWfpExportShimSource({ classNames: ['BenchmarkShim'], bindingMap: {}, hmacSecret: 'local-benchmark-only' }),
    importer: importer.MIGRATION_IMPORTER_FACET_SOURCE,
  };
}

async function bundleWorker(label: string, ref: string | null) {
  const generated = await generatedSources(ref);
  const entry = path.join(temporary, `${label}.ts`);
  await Bun.write(path.join(temporary, `${label}-shim.mjs`), generated.shim);
  await Bun.write(path.join(temporary, `${label}-importer.mjs`), generated.importer);
  await Bun.write(entry, `
import { DurableObject } from 'cloudflare:workers';
import { TenantObjectSupervisorDO } from ${JSON.stringify(path.join(dynamicDir, 'supervisor-do.ts'))};
import { BenchmarkShim } from './${label}-shim.mjs';
import { ChiridionMigrationImporterDO } from './${label}-importer.mjs';

async function fingerprint(storage) {
  let after = Number.MIN_SAFE_INTEGER;
  let digest = '';
  let count = 0;
  while (true) {
    const page = [...storage.sql.exec('SELECT * FROM freight WHERE rowid > ? ORDER BY rowid LIMIT 5000', after).raw()];
    if (page.length === 0) break;
    count += page.length;
    after = page[page.length - 1][0];
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(digest + ':' + JSON.stringify(page)));
    digest = [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  return { count, digest, sequence: storage.sql.exec('SELECT name, seq FROM sqlite_sequence ORDER BY name').toArray() };
}

export class BenchmarkSource extends BenchmarkShim {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/__bench_seed') {
      const first = Number(url.searchParams.get('first'));
      const last = Number(url.searchParams.get('last'));
      const total = Number(url.searchParams.get('total'));
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        if (first === 1) sql.exec('CREATE TABLE freight (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, status TEXT NOT NULL, amount INTEGER NOT NULL, payload TEXT NOT NULL)');
        const payload = 'Synthetic freight data; local benchmark only. '.repeat(4);
        for (let id = first; id <= last; id++) {
          sql.exec('INSERT INTO freight (id, account, status, amount, payload) VALUES (?, ?, ?, ?, ?)', id, 'customer-' + id % 1000, id % 3 ? 'received' : 'shipped', id % 100000, payload);
        }
        if (last === total) {
          sql.exec('INSERT INTO freight (id, account, status, amount, payload) VALUES (?, ?, ?, ?, ?)', total + 123, 'deleted', 'deleted', 0, payload);
          sql.exec('DELETE FROM freight WHERE id = ?', total + 123);
        }
      });
      return Response.json({ ok: true, last });
    }
    if (url.pathname === '/__bench_fingerprint') return Response.json(await fingerprint(this.ctx.storage));
    return super.fetch(request);
  }
}

export class BenchmarkTarget extends ChiridionMigrationImporterDO {
  async fetch(request) {
    if (new URL(request.url).pathname === '/__bench_fingerprint') return Response.json(await fingerprint(this.ctx.storage));
    return super.fetch(request);
  }
}

export class BenchmarkSupervisor extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.shimPages = 0;
    this.importerPages = 0;
    const source = env.SOURCE.getByName('source');
    const target = env.TARGET.getByName('target');
    const delay = async () => { if (${latencyMs} > 0) await new Promise(resolve => setTimeout(resolve, ${latencyMs})); };
    const importer = { fetch: async request => {
      await delay();
      if (new URL(request.url).pathname === '/__import/rows') this.importerPages++;
      return target.fetch(request);
    } };
    this.supervisor = Object.create(TenantObjectSupervisorDO.prototype, {
      ctx: { value: { storage: ctx.storage, facets: { get: () => importer, abort: () => {} } } },
      env: { value: {
        APP_KV: { put: async () => {} },
        MIGRATION_HMAC_SECRET: 'local-benchmark-only',
        USER_APP_LOADER: { get: () => ({ getDurableObjectClass: () => ({}) }) },
        DISPATCHER: { get: () => ({ fetch: async request => {
          await delay();
          if (new URL(request.url).pathname === '/__migrate/export-sql') this.shimPages++;
          return source.fetch(request);
        } }) },
      } },
    });
  }
  async fetch(request) {
    if (new URL(request.url).pathname === '/status') return Response.json(await this.supervisor.getMigrationStatus());
    const { force } = await request.json();
    const identity = { supervisorKey: 'benchmark:FreightDO:name:global', dispatchScriptName: 'benchmark', className: 'FreightDO', objectId: 'name:global' };
    const result = await this.supervisor.migrateFromWfpShim(identity, { force, budgetMs: 20000, holdAlarmUntilCutover: true });
    return Response.json({ ...result, shimPages: this.shimPages, importerPages: this.importerPages });
  }
}

export default { fetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/__bench_seed') || url.pathname === '/__bench_fingerprint_source') {
    if (url.pathname === '/__bench_fingerprint_source') url.pathname = '/__bench_fingerprint';
    return env.SOURCE.getByName('source').fetch(new Request(url, request));
  }
  if (url.pathname === '/__bench_fingerprint_target') {
    url.pathname = '/__bench_fingerprint';
    return env.TARGET.getByName('target').fetch(new Request(url, request));
  }
  return env.SUPERVISOR.getByName('supervisor').fetch(request);
} };
`);
  const build = await Bun.build({
    entrypoints: [entry], target: 'browser', format: 'esm', external: ['cloudflare:workers', 'node:buffer'],
    plugins: [{ name: 'baseline-sources', setup(builder) {
      if (ref) builder.onLoad({ filter: /\/(?:supervisor-do|importer-facet)\.ts$/ }, async ({ path: filename }) => ({ contents: await sourceAt(filename, ref), loader: 'ts' }));
    } }],
  });
  if (!build.success) throw new Error(build.logs.map(String).join('\n'));
  return build.outputs[0]!.text();
}

async function run(label: string, ref: string | null) {
  const script = await bundleWorker(label, ref);
  const workers = ['source', 'target', 'supervisor'].map(role => ({
    name: `${label}-${role}`, script, modules: true,
    compatibilityDate: '2026-07-13', compatibilityFlags: ['nodejs_compat'],
    durableObjects: {
      SOURCE: { className: 'BenchmarkSource', scriptName: `${label}-source`, useSQLite: true },
      TARGET: { className: 'BenchmarkTarget', scriptName: `${label}-target`, useSQLite: true },
      SUPERVISOR: { className: 'BenchmarkSupervisor', scriptName: `${label}-supervisor`, useSQLite: true },
    },
    // No external network can be reached by any of the fixture workers.
    outboundService: async () => new Response('External network forbidden in benchmark', { status: 599 }),
  }));
  const mf = new Miniflare({ workers, cf: false, durableObjectsPersist: path.join(temporary, label), log: new Log(LogLevel.WARN) });
  try {
    const worker = await mf.getWorker(`${label}-supervisor`);
    const json = async (url: string, init?: RequestInit) => {
      const response = await worker.fetch(url, init);
      if (!response.ok) throw new Error(`${label} ${url}: ${response.status} ${await response.text()}`);
      return response.json() as Promise<Record<string, any>>;
    };
    for (let first = 1; first <= rows; first += 10000) {
      await json(`https://benchmark.invalid/__bench_seed?first=${first}&last=${Math.min(rows, first + 9999)}&total=${rows}`);
    }
    const source = await json('https://benchmark.invalid/__bench_fingerprint_source');
    if (source.count !== rows) throw new Error(`${label}: expected ${rows} seeded rows, found ${source.count}`);
    let chunks = 0;
    let result;
    const startedAt = performance.now();
    do {
      result = await json('https://benchmark.invalid/import', { method: 'POST', body: JSON.stringify({ force: chunks === 0 }) });
      chunks++;
      if (result.status !== 'in_progress' && result.status !== 'migrated') throw new Error(JSON.stringify(result));
      if (result.status === 'in_progress') {
        console.log(`[benchmark] ${label}: ${result.progress?.rowsCopied ?? '?'} / ${rows} rows, chunk ${chunks}`);
      }
    } while (result.status !== 'migrated');
    const durationMs = performance.now() - startedAt;
    const target = await json('https://benchmark.invalid/__bench_fingerprint_target');
    if (JSON.stringify(source) !== JSON.stringify(target)) throw new Error(`${label}: independent full row/sequence fingerprint mismatch`);
    const status = await json('https://benchmark.invalid/status');
    if (status.checkpoint !== null || status.state?.status !== 'migrated' || !status.verification?.target.integrityOk) throw new Error(`${label}: missing completed verification receipt`);
    const measurement = { label, rows, durationMs: Math.round(durationMs), rowsPerSecond: Math.round(rows * 1000 / durationMs), shimPages: result.shimPages, importerPages: result.importerPages, chunks, digest: source.digest };
    await record(measurement);
    return measurement;
  } finally {
    await mf.dispose();
  }
}

try {
  await record({ benchmark: 'shim-import-workerd', rows, baselineRef, variant, latencyMs, transport: 'local workerd, separate source/target/supervisor isolates; facet binding adapter', storage: 'real Durable Object SQLite', rowPayloadBytes: 184 });
  const before = variant !== 'after' ? await run('before', baselineRef) : null;
  const after = variant !== 'before' ? await run('after', null) : null;
  await record({ ...(before && after ? { speedup: Number((after.rowsPerSecond / before.rowsPerSecond).toFixed(2)) } : {}), rows, latencyMs, correctness: 'all page SHA-256 checks, final quick_check/count/sequence receipt, independent full-row SHA-256, and exact sequence equality passed' });
} finally {
  await rm(temporary, { recursive: true, force: true });
}
