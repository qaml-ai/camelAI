#!/usr/bin/env node
// Offline only: database and authentication backends are temporary local fakes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const helper = fileURLToPath(new URL('./query.mjs', import.meta.url));
const fakeUrl = 'postgresql://test-reader:never-print-me@database.invalid:5432/postgres?sslmode=require';

function fixture(t, { pg = false, localPg = false, executables = [] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'planetscale-query-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  const modules = join(directory, 'modules');
  const calls = join(directory, 'calls.jsonl');
  mkdirSync(bin);
  mkdirSync(modules);
  const env = {
    PATH: bin, HOME: directory, LANG: 'C.UTF-8', NODE_PATH: modules,
    PS_TEST_CALLS: calls,
    PS_TEST_ROWS: JSON.stringify([['1', 'Ada'], ['2', 'Bob'], ['3', 'Cam']]),
    PS_TEST_FIELDS: JSON.stringify(['id', 'name']),
  };
  const executable = (name, source) => writeFileSync(join(bin, name), `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  if (pg || localPg) {
    const target = join(localPg ? join(directory, 'node_modules') : modules, 'pg');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'pg', main: 'index.cjs' }));
    writeFileSync(join(target, 'index.cjs'), `
const fs = require('node:fs');
const log = (entry) => fs.appendFileSync(process.env.PS_TEST_CALLS, JSON.stringify(entry) + '\\n');
class Client {
  constructor(config) { this.config = config; }
  on() { return this; }
  async connect() { log({ backend: 'pg', operation: 'connect' }); if (process.env.PS_TEST_ERROR) throw new Error(process.env.PS_TEST_ERROR); }
  async query(query) {
    const sql = typeof query === 'string' ? query : query.text;
    log({ backend: 'pg', operation: 'query', sql });
    if (/^\\s*(BEGIN|SET|COMMIT|ROLLBACK|CLOSE)\\b/i.test(sql)) return { rows: [], fields: [] };
    const fields = JSON.parse(process.env.PS_TEST_FIELDS).map(name => ({ name }));
    const rows = JSON.parse(process.env.PS_TEST_ROWS);
    return { rows, fields, rowCount: rows.length };
  }
  async end() { log({ backend: 'pg', operation: 'end' }); }
}
module.exports = { Client };
`);
  }
  for (const name of executables) {
    if (name === 'aws') executable(name, `
const fs = require('node:fs');
fs.appendFileSync(process.env.PS_TEST_CALLS, JSON.stringify({ backend: 'aws', args: process.argv.slice(2) }) + '\\n');
if (process.env.PS_TEST_ERROR) { process.stderr.write(process.env.PS_TEST_ERROR); process.exitCode = 1; }
else process.stdout.write(process.env.PS_TEST_SECRET || '');
`);
    if (name === 'psql') executable(name, `
const fs = require('node:fs');
if (process.argv.includes('--version')) { process.stdout.write('psql (PostgreSQL) 17.0\\n'); process.exit(0); }
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.PS_TEST_CALLS, JSON.stringify({ backend: 'psql', args: process.argv.slice(2), sql: input, env: { PGDATABASE: process.env.PGDATABASE, PGPASSWORD: process.env.PGPASSWORD, PGOPTIONS: process.env.PGOPTIONS } }) + '\\n');
if (process.env.PS_TEST_ERROR) { process.stderr.write(process.env.PS_TEST_ERROR); process.exitCode = 1; }
else {
  const markers = [...input.matchAll(/\\\\echo (PSDB_(?:BEGIN|END)_[^\\s]+)/g)].map(match => match[1]);
  if (markers[0]) process.stdout.write(markers[0] + '\\n');
  process.stdout.write(process.env.PS_TEST_CSV || 'id,name\\n1,Ada\\n2,Bob\\n3,Cam\\n');
  if (markers[1]) process.stdout.write(markers[1] + '\\n');
}
`);
    if (name === 'pscale') executable(name, `
const fs = require('node:fs');
const cp = require('node:child_process');
fs.appendFileSync(process.env.PS_TEST_CALLS, JSON.stringify({ backend: 'pscale', args: process.argv.slice(2), noninteractive: process.env.PSCALE_ALLOW_NONINTERACTIVE_SHELL }) + '\\n');
const version = cp.spawnSync('psql-17', ['--version'], { env: process.env, encoding: 'utf8' });
if (version.status !== 0) process.exit(1);
const psql = cp.spawnSync('psql-17', ['-h', 'database.invalid', '-U', 'fake-reader', '-d', 'postgres'], { env: { ...process.env, PGPASSWORD: 'temporary-secret' }, input: fs.readFileSync(0), encoding: 'utf8' });
process.stdout.write(psql.stdout || ''); process.stderr.write(psql.stderr || '');
process.exitCode = psql.status ?? 1;
`);
  }
  return {
    directory, env,
    run(args, options = {}) {
      return spawnSync(process.execPath, [helper, ...args], {
        cwd: directory, env: { ...env, ...options.env }, input: options.input,
        encoding: 'utf8', timeout: 10_000,
      });
    },
    calls() {
      try { return readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    },
  };
}

function success(result) { assert.equal(result.status, 0, result.stderr || result.error?.message); }
function rows(result) { return JSON.parse(result.stdout).rows; }

test('--help does not use any backend', t => {
  const f = fixture(t, { pg: true, executables: ['aws', 'psql', 'pscale'] });
  const result = f.run(['--help']);
  success(result);
  for (const option of ['--via', '--tables', '--schema', '--file', '--limit', '--timeout']) assert.ok(result.stdout.includes(option));
  assert.deepEqual(f.calls(), []);
});

test('unsafe SQL is rejected before resolving credentials or connecting', t => {
  const f = fixture(t, { pg: true, executables: ['aws', 'psql', 'pscale'] });
  const statements = [
    'DELETE FROM users', '/* leading /* nested */ comment */ UPDATE users SET id = 1',
    '-- comment\nINSERT INTO users VALUES (1)', 'DROP TABLE users',
    'ALTER TABLE users ADD COLUMN x text', 'TRUNCATE users', 'CREATE TABLE x (id int)',
    'GRANT SELECT ON users TO public', 'REVOKE SELECT ON users FROM public',
    'COPY users TO STDOUT', 'VACUUM users', 'SET ROLE postgres',
    'SELECT 1; COMMIT; DELETE FROM users', 'SELECT 1; SELECT 2', 'SELECT 1 \\gexec',
    'SELECT :injected', 'SELECT 1 INTO temporary_copy',
    'WITH changed AS (DELETE FROM users RETURNING id) SELECT id FROM changed',
    'EXPLAIN ANALYZE DELETE FROM users', "SELECT set_config('transaction_read_only', 'off', true)",
    'SHOW ALL -- trailing\r; COMMIT; SET default_transaction_read_only=off; DELETE FROM users;',
    'EXPLAIN SELECT 1 -- trailing\r; COMMIT; DELETE FROM users;',
    String.raw`SELECT U&"set\005fconfig"('transaction_read_only','off',true)`,
    "SELECT 'unterminated", 'SELECT 1 /* unterminated',
  ];
  for (const sql of statements) {
    const result = f.run(['--db', 'camel-bots', '--sql', sql]);
    assert.equal(result.status, 2, `${sql}: ${result.stderr}`);
    assert.match(result.stderr, /read.only|unsafe|allowed|statement|blocked|unterminated|syntax/i);
  }
  assert.deepEqual(f.calls(), []);
});

test('invalid limits and timeouts are rejected before connecting', t => {
  const f = fixture(t, { pg: true });
  for (const [option, value] of [['--limit', '1001'], ['--limit', '0'], ['--limit', '2.5'], ['--timeout', '60001'], ['--timeout', '-1']]) {
    const result = f.run(['--sql', 'SELECT 1', option, value], { env: { PLANETSCALE_DATABASE_URL: fakeUrl } });
    assert.equal(result.status, 2, result.stderr);
  }
  assert.deepEqual(f.calls(), []);
});

test('pg resolves from NODE_PATH and sends guarded, bounded SQL', t => {
  const f = fixture(t, { pg: true });
  const result = f.run(['--via', 'env', '--sql', "/* safe */ SELECT 'DELETE; DROP' AS note; -- tail", '--limit', '2', '--timeout', '9000', '--format', 'json'], { env: { PLANETSCALE_DATABASE_URL: fakeUrl } });
  success(result);
  assert.equal(rows(result).length, 2);
  assert.match(result.stderr, /truncat|limit|more rows/i);
  const sql = f.calls().filter(call => call.operation === 'query').map(call => call.sql).join('\n');
  assert.match(sql, /BEGIN(?:\s+TRANSACTION)?\s+READ\s+ONLY/i);
  assert.match(sql, /SET\s+LOCAL\s+statement_timeout\s*=\s*'9000ms'/i);
  assert.match(sql, /LIMIT\s+3\b/i);
  assert.match(sql, /COMMIT/i);
});

test('pg resolves from the working repo node_modules', t => {
  const f = fixture(t, { localPg: true });
  const result = f.run(['--sql', 'VALUES (1)', '--format', 'json'], { env: { DATABASE_URL: fakeUrl } });
  success(result);
  assert.ok(f.calls().some(call => call.backend === 'pg' && call.operation === 'connect'));
});

test('stdin, files, and output formats work with only bundled code', t => {
  const f = fixture(t, { pg: true });
  const env = { DATABASE_URL: fakeUrl };
  const path = join(f.directory, 'query.sql');
  writeFileSync(path, 'SELECT id, name FROM users LIMIT 3;');
  const fileResult = f.run(['--file', path, '--format', 'json'], { env });
  success(fileResult);
  assert.equal(rows(fileResult).length, 3);
  const stdinResult = f.run(['--format', 'tsv'], { env, input: 'SELECT id, name FROM users LIMIT 3;' });
  success(stdinResult);
  assert.match(stdinResult.stdout, /id\tname/);
  assert.match(stdinResult.stdout, /1\tAda/);
  const tableResult = f.run(['--sql', 'SELECT id, name FROM users LIMIT 3;'], { env });
  success(tableResult);
  assert.match(tableResult.stdout, /Ada/);
  assert.match(tableResult.stdout, /name/);
});

test('AWS is the camel-bots default, while explicit env bypasses it', t => {
  const f = fixture(t, { pg: true, executables: ['aws'] });
  const result = f.run(['--db', 'camel-bots', '--sql', 'SELECT 1', '--format', 'json'], { env: { PS_TEST_SECRET: fakeUrl } });
  success(result);
  const aws = f.calls().find(call => call.backend === 'aws');
  assert.ok(aws);
  assert.ok(aws.args.some(arg => arg.endsWith('camel-bots/PLANETSCALE_DATABASE_URL')));
  assert.ok(aws.args.some(arg => arg.endsWith('us-west-2')));
  assert.ok(!result.stdout.includes(fakeUrl));
  assert.ok(!result.stderr.includes('never-print-me'));
  const envResult = f.run(['--db', 'camel-bots', '--env', 'TEAM_DATABASE', '--sql', 'SELECT 1'], { env: { TEAM_DATABASE: fakeUrl } });
  success(envResult);
  assert.equal(f.calls().filter(call => call.backend === 'aws').length, 1);
});

test('errors redact PostgreSQL URLs and known passwords', t => {
  const f = fixture(t, { pg: true });
  const result = f.run(['--via', 'env', '--sql', 'SELECT 1'], { env: {
    DATABASE_URL: fakeUrl,
    PS_TEST_ERROR: `connection failed for ${fakeUrl}; password=never-print-me; second postgres://other:other-secret@host.invalid/db; {"token":"prefix\\"quoted-secret"}`,
  } });
  assert.notEqual(result.status, 0);
  for (const secret of [fakeUrl, 'never-print-me', 'other-secret', 'quoted-secret']) {
    assert.ok(!result.stderr.includes(secret));
    assert.ok(!result.stdout.includes(secret));
  }
});

test('psql fallback receives guarded stdin, with no credentials in argv', t => {
  const f = fixture(t, { executables: ['psql'] });
  const result = f.run(['--via', 'env', '--sql', 'SELECT id, name FROM users', '--limit', '2', '--format', 'json'], { env: { DATABASE_URL: fakeUrl } });
  success(result);
  assert.equal(rows(result).length, 2);
  const call = f.calls().find(item => item.backend === 'psql');
  assert.ok(call);
  assert.match(call.sql, /BEGIN(?:\s+TRANSACTION)?\s+READ\s+ONLY/i);
  assert.match(call.sql, /SET\s+LOCAL\s+statement_timeout/i);
  assert.match(call.sql, /LIMIT\s+3/i);
  assert.ok(!JSON.stringify(call.args).includes('never-print-me'));
  assert.ok(!JSON.stringify(call.args).includes(fakeUrl));
});

test('pscale requests reader role and uses safe psql settings', t => {
  const f = fixture(t, { executables: ['psql', 'pscale'] });
  const result = f.run(['--via', 'pscale', '--db', 'camelrun-proto', '--sql', 'SELECT 1', '--format', 'json']);
  success(result);
  const pscale = f.calls().find(call => call.backend === 'pscale');
  assert.ok(pscale);
  for (const arg of ['shell', 'camelrun-proto', 'main', 'miguel-vercantez', 'reader']) assert.ok(pscale.args.includes(arg));
  assert.ok(pscale.noninteractive);
  const psql = f.calls().find(call => call.backend === 'psql');
  assert.ok(psql);
  assert.ok(psql.args.includes('-X') || psql.args.includes('--no-psqlrc'));
  assert.match(psql.sql, /BEGIN(?:\s+TRANSACTION)?\s+READ\s+ONLY/i);
});

test('CSV preserves commas, newlines, and escaped quotes', t => {
  const f = fixture(t, { executables: ['psql'] });
  const result = f.run(['--via', 'env', '--sql', 'SELECT id, name FROM users', '--format', 'json'], { env: {
    DATABASE_URL: fakeUrl,
    PS_TEST_CSV: 'id,name\n1,"comma, and ""quote"""\n2,"two\nlines"\n',
  } });
  success(result);
  assert.deepEqual(rows(result), [['1', 'comma, and "quote"'], ['2', 'two\nlines']]);
});

test('result rows mask email and credential-like columns before rendering', t => {
  const f = fixture(t, { pg: true });
  const result = f.run(['--sql', 'SELECT email, token, note FROM users', '--format', 'json'], { env: {
    DATABASE_URL: fakeUrl,
    PS_TEST_FIELDS: JSON.stringify(['email', 'token', 'note']),
    PS_TEST_ROWS: JSON.stringify([['person@example.invalid', 'abc-secret-token', fakeUrl]]),
  } });
  success(result);
  for (const secret of ['person@example.invalid', 'abc-secret-token', 'never-print-me']) assert.ok(!result.stdout.includes(secret));
});

test('explicit auth selection does not silently switch databases', t => {
  const f = fixture(t, { pg: true, executables: ['aws', 'pscale', 'psql'] });
  const missing = f.run(['--via', 'env', '--env', 'MISSING_DATABASE', '--db', 'camel-bots', '--sql', 'SELECT 1']);
  assert.notEqual(missing.status, 0);
  assert.deepEqual(f.calls(), []);
  const aws = f.run(['--via', 'aws', '--db', 'camel-bots', '--sql', 'SELECT 1'], { env: {
    DATABASE_URL: 'postgres://ignored:ignored-secret@ignored.invalid/postgres',
    PS_TEST_SECRET: fakeUrl,
  } });
  success(aws);
  assert.ok(f.calls().some(call => call.backend === 'aws'));
});

test('psql errors cannot expose a URL or password', t => {
  const f = fixture(t, { executables: ['psql'] });
  const result = f.run(['--via', 'env', '--sql', 'SELECT 1'], { env: {
    DATABASE_URL: fakeUrl,
    PS_TEST_ERROR: `failed: ${fakeUrl}; password=never-print-me`,
  } });
  assert.notEqual(result.status, 0);
  assert.ok(!result.stderr.includes(fakeUrl));
  assert.ok(!result.stderr.includes('never-print-me'));
});

test('helper also runs when invoked through a skill symlink', t => {
  const f = fixture(t);
  const linked = join(f.directory, 'query-via-symlink.mjs');
  symlinkSync(helper, linked);
  const result = spawnSync(process.execPath, [linked, '--help'], {
    cwd: f.directory, env: f.env, encoding: 'utf8', timeout: 10_000,
  });
  success(result);
  assert.match(result.stdout, /Read-only PlanetScale Postgres/);
  assert.deepEqual(f.calls(), []);
});
