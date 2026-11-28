#!/usr/bin/env node
// Node 22+, built-ins only. Reuse a repo's pg installation, or installed psql/pscale.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HELP = `Read-only PlanetScale Postgres queries (Node 22+; no npm install).

Usage: node .agents/skills/planetscale-postgres/scripts/query.mjs [options]
  --db <alias>          Database alias/name (default: camel-bots)
  --via <method>        auto | aws | env | pscale (default: auto)
  --secret <id>         AWS secret (camel-bots: camel-bots/PLANETSCALE_DATABASE_URL)
  --region <region>     AWS region (default: us-west-2)
  --env <name>          Read this variable; otherwise PLANETSCALE_DATABASE_URL,
                        then DATABASE_URL. Export it first; .env files are not loaded.
  --org <org>           PlanetScale org (default: miguel-vercantez)
  --branch <branch>     PlanetScale branch (default: main)
  --sql <query>         One SELECT/WITH/EXPLAIN/SHOW/TABLE/VALUES statement
  --file <path>         Read SQL from a file; otherwise read stdin
  --tables              Public tables and estimated row counts
  --schema <table>      Columns, types, nullability, defaults (public by default)
  --limit <n>           Output rows: default 100, maximum 1000
  --timeout <ms>        Statement timeout: default 15000, maximum 60000
  --format <format>     table | json | tsv (default: table)
  --help                Show this help without authentication

Every query uses BEGIN TRANSACTION READ ONLY and SET LOCAL statement_timeout.
auto: exported env -> alias's AWS secret -> pscale. pg is resolved from cwd or
NODE_PATH; otherwise use psql. pscale shell requires pscale + psql, uses a reader
role and can mint a temporary credential. No SQL writes or write override.
Errors: exit 2 for invalid/unsafe input; exit 1 for auth/connection/query failures.
Rows are redacted as a safeguard; select only necessary non-sensitive columns.
`;

class InputError extends Error {}
const ALLOWED = new Set(['SELECT', 'WITH', 'EXPLAIN', 'SHOW', 'TABLE', 'VALUES']);
const MUTATING = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'DROP', 'ALTER',
  'TRUNCATE', 'CREATE', 'GRANT', 'REVOKE', 'COPY', 'VACUUM', 'CALL', 'DO',
  'SET', 'RESET', 'COMMIT', 'ROLLBACK', 'BEGIN', 'START', 'PREPARE',
  'EXECUTE', 'DEALLOCATE', 'LOCK', 'DISCARD', 'REINDEX', 'CLUSTER', 'REFRESH',
  'COMMENT', 'SECURITY', 'INTO', 'LISTEN', 'UNLISTEN', 'NOTIFY', 'CHECKPOINT']);
const SENSITIVE = /password|passwd|secret|token|api.?key|access.?key|credential|authorization|cookie|connection.?string|database.?url|private.?key|phone|address|birth|full.?name/i;

export function parseArgs(args) {
  const options = { db: 'camel-bots', via: 'auto', region: 'us-west-2',
    org: 'miguel-vercantez', branch: 'main', limit: 100, timeout: 15000, format: 'table' };
  const booleans = new Set(['help', 'tables']);
  const values = new Set(['db', 'via', 'secret', 'region', 'env', 'org', 'branch',
    'sql', 'file', 'schema', 'limit', 'timeout', 'format']);
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const name = args[i].replace(/^--/, '');
    if (!args[i].startsWith('--') || (!booleans.has(name) && !values.has(name))) {
      throw new InputError('Unknown option; use --help.');
    }
    if (seen.has(name)) throw new InputError(`Duplicate --${name}.`);
    seen.add(name);
    if (booleans.has(name)) options[name] = true;
    else {
      if (i + 1 === args.length || (args[i + 1].startsWith('--') && name !== 'sql')) {
        throw new InputError(`Missing value for --${name}.`);
      }
      options[name] = args[++i];
    }
  }
  for (const [key, max] of [['limit', 1000], ['timeout', 60000]]) {
    if (!/^\d+$/.test(String(options[key])) || Number(options[key]) < 1 || Number(options[key]) > max) {
      throw new InputError(`--${key} must be an integer from 1 to ${max}.`);
    }
    options[key] = Number(options[key]);
  }
  if (!['auto', 'aws', 'env', 'pscale'].includes(options.via)) throw new InputError('Invalid --via.');
  if (!['table', 'json', 'tsv'].includes(options.format)) throw new InputError('Invalid --format.');
  if (['sql', 'file', 'tables', 'schema'].filter(key => options[key] !== undefined).length > 1) {
    throw new InputError('Choose only one of --sql, --file, --tables or --schema.');
  }
  for (const key of ['db', 'org', 'branch']) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.\/-]*$/.test(options[key])) throw new InputError(`Invalid --${key}.`);
  }
  if (options.env && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(options.env)) throw new InputError('Invalid --env name.');
  return options;
}

// Lex just enough SQL to fail closed before auth, without confusing comments or
// quoted text with keywords. This is a conservative guard, not a SQL parser.
export function validateSql(input) {
  const sql = input.trim();
  const tokens = [];
  let i = 0;
  let semicolon = -1;
  const fail = (reason) => { throw new InputError(`Read-only SQL required: ${reason}`); };
  while (i < sql.length) {
    const start = i;
    if (/\s/.test(sql[i])) { i++; continue; }
    if (sql.startsWith('--', i)) {
      const newline = sql.slice(i).search(/[\r\n]/);
      i = newline < 0 ? sql.length : i + newline;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
      if (depth) fail('unterminated comment.');
      continue;
    }
    if (semicolon >= 0) fail('only one statement is allowed.');
    if (/^[uU]&["']/.test(sql.slice(i))) fail('Unicode escape literals/identifiers are unsupported.');
    if (sql[i] === ';') { semicolon = i++; continue; }
    if (sql[i] === '\\' || (sql[i] === ':' && sql[i + 1] !== ':')) fail('psql commands/variables are not allowed.');
    if (sql.startsWith('::', i)) { tokens.push({ word: '::' }); i += 2; continue; }
    if (sql[i] === "'" || sql[i] === '"') {
      const quote = sql[i++];
      const escaped = quote === "'" && /(?:^|[^a-zA-Z0-9_$])[eE]$/.test(sql.slice(0, start));
      let value = '';
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { value += quote; i += 2; }
          else { i++; closed = true; break; }
        } else if (sql[i] === '\\' && quote === "'") {
          if (!escaped) fail('use E-strings or dollar quotes for backslashes.');
          i += 2;
        } else value += sql[i++];
      }
      if (!closed) fail('unterminated quoted text.');
      tokens.push({ word: quote === '"' ? value.toUpperCase() : '', quoted: true });
      continue;
    }
    if (sql[i] === '$') {
      const match = sql.slice(i).match(/^\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$/);
      if (!match) fail('unsupported dollar parameter.');
      const end = sql.indexOf(match[0], i + match[0].length);
      if (end < 0) fail('unterminated dollar quote.');
      i = end + match[0].length;
      tokens.push({ word: '', quoted: true });
      continue;
    }
    const word = sql.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_$]*/);
    if (word) { tokens.push({ word: word[0].toUpperCase() }); i += word[0].length; }
    else { tokens.push({ word: sql[i++] }); }
  }
  const kind = tokens[0]?.word;
  if (tokens[0]?.quoted || !ALLOWED.has(kind)) fail('allowed statements: SELECT, WITH, EXPLAIN, SHOW, TABLE, VALUES.');
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token.quoted && MUTATING.has(token.word)) fail('write/control statements and SELECT INTO are blocked.');
    if (tokens[index + 1]?.word === '(' && /^(SET_CONFIG|NEXTVAL|SETVAL|PG_NOTIFY|PG_ADVISORY.*|PG_TRY_ADVISORY.*|PG_(CANCEL|TERMINATE)_BACKEND|LO_.*|DBLINK.*)$/i.test(token.word)) {
      fail('functions with configuration or external side effects are blocked.');
    }
  }
  return { sql: semicolon < 0 ? sql : sql.slice(0, semicolon), kind };
}

export function buildQuery(sql, kind, limit) {
  // Fetch one extra row to distinguish exact-limit results from truncation.
  return ['SELECT', 'WITH', 'TABLE', 'VALUES'].includes(kind)
    ? `SELECT * FROM (\n${sql}\n) AS _psdb_read_only_result LIMIT ${limit + 1}` : sql;
}

export function redact(value, secrets = []) {
  let result = String(value);
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    result = result.split(secret).join('[REDACTED]');
  }
  return result
    .replace(/postgres(?:ql)?:\/\/[^\s<>"'`]+/gi, '[REDACTED_POSTGRES_URL]')
    .replace(/(["']?\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|authorization)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_)[a-zA-Z0-9_-]{8,}/g, '[REDACTED_TOKEN]')
    .replace(/[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

function redactCell(value, column, secrets) {
  if (value === null || value === undefined) return null;
  if (SENSITIVE.test(column)) return '[REDACTED]';
  // JSON columns may carry secrets below otherwise harmless column names.
  const scrub = (item, key = '') => {
    if (SENSITIVE.test(key)) return '[REDACTED]';
    if (Array.isArray(item)) return item.map(entry => scrub(entry));
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([k, v]) => [redact(k, secrets), scrub(v, k)]));
    return typeof item === 'string' ? redact(item, secrets) : item;
  };
  const string = String(value);
  if (/^[\[{]/.test(string.trim())) {
    try { return JSON.stringify(scrub(JSON.parse(string))); } catch { /* Plain text. */ }
  }
  return redact(string, secrets);
}

function run(command, args, { env = process.env, input = '', timeout = 30000 } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let expired = false;
    const timer = setTimeout(() => { expired = true; child.kill('SIGTERM'); }, timeout);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', () => { clearTimeout(timer); reject(new Error('Required executable could not be started.')); });
    child.on('close', code => {
      clearTimeout(timer);
      if (expired) reject(new Error('Command timed out.'));
      // Do not include args or stdout: either can contain credentials.
      else if (code !== 0) reject(new Error(stderr.trim() || 'Authentication or query command failed.'));
      else resolveRun(stdout);
    });
    child.stdin.on('error', () => {}); // Early auth failures can close stdin.
    child.stdin.end(input);
  });
}

async function executable(name) {
  for (const directory of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    const path = resolve(directory, name);
    try { await access(path, constants.X_OK); return path; } catch { /* Next PATH entry. */ }
  }
  return null;
}

async function loadPg() {
  // createRequire resolves from cwd's node_modules and walks ancestors. NODE_PATH
  // also works when this self-contained folder is copied outside the repo.
  const roots = [process.cwd(), ...(process.env.NODE_PATH || '').split(delimiter).filter(Boolean)];
  for (const root of roots) {
    try {
      const require = createRequire(join(resolve(root), '__psdb_resolve__.cjs'));
      let location;
      try { location = require.resolve('pg'); }
      catch { location = require.resolve(join(resolve(root), 'pg')); }
      const imported = await import(pathToFileURL(location).href);
      const Client = imported.Client || imported.default?.Client;
      if (Client) return Client;
    } catch { /* pg absent here; try the next root or a CLI backend. */ }
  }
  return null;
}

function connectionUrl(raw, secrets) {
  secrets.push(raw);
  let url;
  try { url = new URL(raw); } catch { throw new Error('Expected a postgres:// or postgresql:// connection URL.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw new Error('Invalid Postgres connection URL.');
  for (const component of [url.username, url.password]) {
    secrets.push(component);
    try { secrets.push(decodeURIComponent(component)); } catch { throw new Error('Invalid URL encoding in credentials.'); }
  }
  return url;
}

async function authenticate(options, secrets) {
  if (options.via === 'pscale') return null;
  if (options.via === 'env' || options.via === 'auto') {
    for (const name of options.env ? [options.env] : ['PLANETSCALE_DATABASE_URL', 'DATABASE_URL']) {
      if (process.env[name]) return connectionUrl(process.env[name], secrets);
    }
    if (options.env || options.via === 'env') throw new Error('No connection URL in the requested environment variable(s).');
  }
  const secret = options.secret || (options.db === 'camel-bots' ? 'camel-bots/PLANETSCALE_DATABASE_URL' : undefined);
  if (secret && (options.via === 'auto' || options.via === 'aws')) {
    try {
      const raw = (await run('aws', ['secretsmanager', 'get-secret-value', `--secret-id=${secret}`,
        `--region=${options.region}`, '--query=SecretString', '--output=text', '--no-cli-pager'],
      { env: { ...process.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' } })).trim();
      // The documented secret is a URL string, not a JSON credential object.
      return connectionUrl(raw, secrets);
    } catch (error) {
      if (options.via === 'aws' || options.secret) throw error;
      process.stderr.write('AWS credentials/secret unavailable; trying pscale reader authentication.\n');
    }
  } else if (options.via === 'aws') throw new Error('No AWS secret configured; supply --secret.');
  return null;
}

async function queryPg(Client, url, sql, options) {
  // Ignore connection-supplied session options; the safety settings are ours.
  url.searchParams.delete('options');
  const client = new Client({ connectionString: url.href, connectionTimeoutMillis: options.timeout,
    options: `-c default_transaction_read_only=on -c statement_timeout=${options.timeout} -c standard_conforming_strings=on`,
    ...(url.searchParams.has('sslmode') ? {} : { ssl: { rejectUnauthorized: true } }) });
  client.on?.('error', () => {}); // query/connect promises report errors without dumping the client.
  try {
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${options.timeout}ms'`);
    await client.query('SET LOCAL standard_conforming_strings = on');
    const result = await client.query({ text: sql, rowMode: 'array', types: { getTypeParser: () => value => value } });
    await client.query('COMMIT');
    return { columns: result.fields.map(field => field.name), rows: result.rows };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await client.end().catch(() => {}); }
}

export function parseCsv(csv) {
  const records = [];
  let row = [], cell = '', quoted = false, wasQuoted = false;
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (quoted) {
      if (char === '"' && csv[i + 1] === '"') { cell += '"'; i++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && cell === '') { quoted = true; wasQuoted = true; }
    else if (char === ',' || char === '\n' || (char === '\r' && csv[i + 1] === '\n')) {
      row.push(cell === '' && !wasQuoted ? null : cell);
      cell = ''; wasQuoted = false;
      if (char !== ',') { records.push(row); row = []; if (char === '\r') i++; }
    } else cell += char;
  }
  if (quoted) throw new Error('Incomplete CSV result from psql.');
  if (cell !== '' || row.length || wasQuoted) { row.push(cell === '' && !wasQuoted ? null : cell); records.push(row); }
  if (!records.length) throw new Error('No CSV result from psql.');
  const columns = records.shift().map(value => value ?? '');
  if (records.some(record => record.length !== columns.length)) throw new Error('Unexpected output from psql/pscale; refusing mixed results.');
  return { columns, rows: records };
}

const PSQL_ARGS = ['--no-psqlrc', '--no-password', '--quiet', '--csv', '--set=ON_ERROR_STOP=1', '--pset=footer=off'];

async function queryCli(url, sql, options) {
  const psql = await executable('psql-17') || await executable('psql');
  if (!psql) throw new Error('Install psql (also required by pscale shell), or use an existing repo pg package with --via env/aws.');
  const env = { ...process.env, PGOPTIONS: `-c default_transaction_read_only=on -c statement_timeout=${options.timeout} -c standard_conforming_strings=on`,
    PGCONNECT_TIMEOUT: String(Math.ceil(options.timeout / 1000)), PSQL_HISTORY: '/dev/null', PSQLRC: '/dev/null', PAGER: 'cat', PSQL_PAGER: '' };
  const marker = randomUUID();
  const begin = `PSDB_BEGIN_${marker}`;
  const end = `PSDB_END_${marker}`;
  const input = `BEGIN TRANSACTION READ ONLY;\nSET LOCAL statement_timeout = '${options.timeout}ms';\nSET LOCAL standard_conforming_strings = on;\n\\echo ${begin}\n${sql}\n;\nCOMMIT;\n\\echo ${end}\n`;
  const resultFromOutput = output => {
    // Role readiness/progress and cleanup output from pscale is not query data.
    const start = output.indexOf(`${begin}\n`);
    const finish = output.indexOf(`${end}\n`, start + begin.length + 1);
    if (start < 0 || finish < 0) throw new Error('Missing complete query result from psql/pscale.');
    return parseCsv(output.slice(start + begin.length + 1, finish));
  };
  if (url) {
    // Keep the URI/password out of argv and process listings. Explicitly override
    // inherited PG* targeting variables rather than accidentally using another DB.
    env.PGHOST = url.hostname;
    env.PGPORT = url.port || '5432';
    env.PGUSER = decodeURIComponent(url.username);
    env.PGPASSWORD = decodeURIComponent(url.password);
    env.PGDATABASE = decodeURIComponent(url.pathname.slice(1)) || 'postgres';
    env.PGSSLMODE = url.searchParams.get('sslmode') || 'require';
    for (const [parameter, variable] of [['sslrootcert', 'PGSSLROOTCERT'], ['sslcert', 'PGSSLCERT'],
      ['sslkey', 'PGSSLKEY'], ['sslpassword', 'PGSSLPASSWORD'], ['channel_binding', 'PGCHANNELBINDING']]) {
      if (url.searchParams.has(parameter)) env[variable] = url.searchParams.get(parameter);
      else delete env[variable];
    }
    delete env.PGSERVICE;
    delete env.PGHOSTADDR;
    return resultFromOutput(await run(psql, [...PSQL_ARGS, '--file=-'], { env, input, timeout: options.timeout * 3 + 30000 }));
  }
  if (!await executable('pscale')) throw new Error('No connection URL or pscale CLI. Export a URL or install/login with pscale auth login.');
  // pscale shell does not forward psql flags. A private temporary PATH wrapper
  // enforces -X and ON_ERROR_STOP before even psql startup can run user SQL.
  const directory = await mkdtemp(join(tmpdir(), 'psdb-reader-'));
  try {
    const wrapper = `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst result = spawnSync(${JSON.stringify(psql)}, [...process.argv.slice(2), ...${JSON.stringify(PSQL_ARGS)}, '--file=-'], { stdio: 'inherit', env: process.env });\nprocess.exit(result.status ?? 1);\n`;
    await writeFile(join(directory, 'psql'), wrapper, { mode: 0o700 });
    await writeFile(join(directory, 'psql-17'), wrapper, { mode: 0o700 });
    env.PATH = `${directory}${delimiter}${env.PATH || ''}`;
    env.PSCALE_ALLOW_NONINTERACTIVE_SHELL = 'true';
    // Do not let inherited libpq overrides redirect pscale's selected database.
    for (const key of ['PGDATABASE', 'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGSERVICE', 'PGSSLMODE']) delete env[key];
    return resultFromOutput(await run('pscale', ['shell', options.db, options.branch, '--org', options.org,
      '--role', 'reader', '--no-color', '--debug=false'], { env, input, timeout: options.timeout * 3 + 30000 }));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function sourceSql(options) {
  if (options.tables) return `SELECT schemaname, relname AS table_name, n_live_tup AS estimated_rows
FROM pg_stat_user_tables WHERE schemaname = 'public' ORDER BY relname`;
  if (options.schema !== undefined) {
    const parts = options.schema.split('.');
    if (parts.length > 2 || parts.some(part => !/^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(part))) {
      throw new InputError('--schema expects table or schema.table using ordinary identifiers.');
    }
    const [schema, table] = parts.length === 1 ? ['public', parts[0]] : parts;
    return `SELECT column_name, data_type, udt_name, is_nullable, column_default
FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = '${table}' ORDER BY ordinal_position`;
  }
  if (options.sql !== undefined) return options.sql;
  if (options.file !== undefined) return readFile(options.file, 'utf8');
  if (process.stdin.isTTY) throw new InputError('Provide --sql, --file, --tables, --schema or piped SQL.');
  let sql = '';
  for await (const chunk of process.stdin) sql += chunk;
  return sql;
}

function printResult(result, options, secrets) {
  const truncated = result.rows.length > options.limit;
  const columns = result.columns.map(column => redact(column, secrets));
  const rows = result.rows.slice(0, options.limit).map(row => row.map((cell, i) => redactCell(cell, result.columns[i], secrets)));
  if (options.format === 'json') console.log(JSON.stringify({ columns, rows, truncated }, null, 2));
  else {
    const plain = value => value === null ? 'NULL' : String(value).replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
    const display = [columns, ...rows].map(row => row.map(plain));
    if (options.format === 'tsv') console.log(display.map(row => row.join('\t')).join('\n'));
    else {
      const widths = columns.map((_, i) => Math.max(...display.map(row => row[i].length)));
      const line = row => row.map((cell, i) => cell.padEnd(widths[i])).join(' | ');
      console.log([line(display[0]), widths.map(width => '-'.repeat(width)).join('-+-'), ...display.slice(1).map(line)].join('\n'));
      console.log(`(${rows.length} row${rows.length === 1 ? '' : 's'})`);
    }
  }
  if (truncated) process.stderr.write(`Output truncated to ${options.limit} rows; narrow the query or raise --limit (max 1000).\n`);
}

export async function main(args = process.argv.slice(2)) {
  const secrets = [];
  try {
    const options = parseArgs(args);
    if (options.help) { process.stdout.write(HELP); return; }
    const checked = validateSql(await sourceSql(options)); // MUST precede credential lookup and connection.
    const sql = buildQuery(checked.sql, checked.kind, options.limit);
    const url = await authenticate(options, secrets);
    const Client = url ? await loadPg() : null;
    const result = Client ? await queryPg(Client, url, sql, options) : await queryCli(url, sql, options);
    printResult(result, options, secrets);
  } catch (error) {
    process.stderr.write(`${redact(error.message || 'Query failed.', secrets)}\n`);
    process.exitCode = error instanceof InputError ? 2 : 1;
  }
}

if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => '') === fileURLToPath(import.meta.url)) await main();
