#!/usr/bin/env node
// Node 22+ built-ins only. Importing this module never reads credentials or runs SQL.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const DEFAULT_ACCOUNT = '85bbd288051330fb51ee1c86031a299b';
const HELP = `Read-only Cloudflare Workers Analytics Engine queries (Node 22+; no install).

Usage: node .agents/skills/cloudflare-analytics-engine/scripts/query.mjs [options]
  --sql <query>         One SELECT, WITH, or SHOW statement
  --file <path>         Read SQL from a UTF-8 file; otherwise read stdin
  --tables              Run SHOW TABLES
  --account <id>        Account ID (CLOUDFLARE_ACCOUNT_ID, CF_ANALYTICS_ACCOUNT_ID,
                        then 85bbd288051330fb51ee1c86031a299b)
  --via <method>        auto | env | aws (default: auto)
  --secret <id>         AWS secret (default: camel-bots/CF_ANALYTICS_API_TOKEN)
  --region <region>     AWS region (default: us-west-2)
  --limit <n>           Display at most 1-1000 rows (default: 100)
  --timeout <ms>        Request timeout, 1-60000 ms (default: 20000)
  --format <format>     table | json | tsv (default: table)
  --help               Show help without authentication

auto: CLOUDFLARE_API_TOKEN, then CF_ANALYTICS_API_TOKEN, then AWS Secrets Manager.
Use a token with Account Analytics: Read. No secrets are accepted as CLI flags.
SQL is validated before auth; only one read-only statement is accepted. Include
a timestamp filter and SQL LIMIT. --limit only truncates displayed rows, not scans.
The API defaults to JSON; explicit FORMAT JSON is also accepted.
Exit 2: invalid/unsafe input. Exit 1: authentication, HTTP, or response failure.
Output redaction is a safeguard; select only needed, non-sensitive columns.
`;

class InputError extends Error {}
const MUTATING = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'TRUNCATE', 'CREATE', 'REPLACE',
  'MERGE', 'GRANT', 'REVOKE', 'ATTACH', 'DETACH', 'RENAME', 'OPTIMIZE', 'SYSTEM',
  'KILL', 'SET', 'RESET', 'USE', 'COPY', 'INTO', 'OUTFILE', 'DUMP', 'LOAD',
  'CALL', 'EXEC', 'EXECUTE', 'VACUUM', 'ANALYZE', 'BEGIN', 'START', 'TRANSACTION',
  'COMMIT', 'ROLLBACK', 'PREPARE', 'DEALLOCATE', 'LOCK', 'UNLOCK', 'EXCHANGE',
]);

export function parseArgs(argv, env = {}) {
  const options = {
    account: env.CLOUDFLARE_ACCOUNT_ID || env.CF_ANALYTICS_ACCOUNT_ID || DEFAULT_ACCOUNT,
    via: 'auto', secret: 'camel-bots/CF_ANALYTICS_API_TOKEN', region: 'us-west-2',
    limit: 100, timeout: 20000, format: 'table',
  };
  const booleans = new Set(['help', 'tables']);
  const values = new Set(['sql', 'file', 'account', 'via', 'secret', 'region', 'limit', 'timeout', 'format']);
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].slice(2);
    if (!argv[i].startsWith('--') || (!booleans.has(name) && !values.has(name))) {
      throw new InputError('Unknown option; use --help.');
    }
    if (seen.has(name)) throw new InputError(`Duplicate --${name}.`);
    seen.add(name);
    if (booleans.has(name)) options[name] = true;
    else {
      if (i + 1 >= argv.length || (argv[i + 1].startsWith('--') && name !== 'sql')) {
        throw new InputError(`Missing value for --${name}.`);
      }
      options[name] = argv[++i];
      if (!options[name].trim()) throw new InputError(`Empty --${name}.`);
    }
  }
  for (const [key, max] of [['limit', 1000], ['timeout', 60000]]) {
    if (!/^\d+$/.test(String(options[key])) || Number(options[key]) < 1 || Number(options[key]) > max) {
      throw new InputError(`--${key} must be an integer from 1 to ${max}.`);
    }
    options[key] = Number(options[key]);
  }
  if (!/^[a-f0-9]{32}$/i.test(options.account)) throw new InputError('Invalid --account: expected a 32-character hexadecimal ID.');
  if (!['auto', 'env', 'aws'].includes(options.via)) throw new InputError('Invalid --via: use auto, env, or aws.');
  if (!['table', 'json', 'tsv'].includes(options.format)) throw new InputError('Invalid --format: use table, json, or tsv.');
  if (['sql', 'file', 'tables'].filter(key => options[key] !== undefined).length > 1) {
    throw new InputError('Choose only one of --sql, --file, or --tables.');
  }
  return options;
}

// Conservative lexical guard, not a full SQL parser. Quoted text and comments
// cannot disguise additional statements; rejected SQL never reaches auth.
export function validateSql(input) {
  if (typeof input !== 'string') throw new InputError('Read-only SQL required: expected text.');
  const sql = input.trim();
  const tokens = [];
  let i = 0;
  let semicolon = -1;
  const fail = reason => { throw new InputError(`Read-only SQL required: ${reason}`); };
  while (i < sql.length) {
    if (/\s/.test(sql[i])) { i++; continue; }
    if (sql.startsWith('--', i)) {
      while (i < sql.length && !/[\r\n]/.test(sql[i])) i++;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      // Nested comments differ between SQL dialects; reject rather than guess.
      i += 2;
      while (i < sql.length && !sql.startsWith('*/', i)) {
        if (sql.startsWith('/*', i)) fail('nested comments are unsupported.');
        i++;
      }
      if (i === sql.length) fail('unterminated comment.');
      i += 2;
      continue;
    }
    if (semicolon >= 0) fail('only one statement is allowed.');
    if (sql[i] === ';') { semicolon = i++; continue; }
    if (sql[i] === "'" || sql[i] === '"' || sql[i] === '`') {
      const quote = sql[i++];
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; }
          i++; closed = true; break;
        }
        i++;
      }
      if (!closed) fail('unterminated quoted text.');
      tokens.push({ word: '', quoted: true });
      continue;
    }
    if (/[\\$#\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(sql[i])) fail('unsupported SQL syntax.');
    const word = sql.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
    if (word) { tokens.push({ word: word[0].toUpperCase() }); i += word[0].length; }
    else tokens.push({ word: sql[i++] });
  }
  if (!['SELECT', 'WITH', 'SHOW'].includes(tokens[0]?.word)) fail('only SELECT, WITH, and SHOW are allowed.');
  for (let n = 0; n < tokens.length; n++) {
    if (MUTATING.has(tokens[n].word)) fail('mutating and control keywords are blocked.');
    if (tokens[n].word === 'JOIN') fail('JOIN is not supported by Analytics Engine.');
    if (tokens[n].word === 'FORMAT' && (tokens[n + 1]?.word !== 'JSON' || n + 2 !== tokens.length)) {
      fail('only trailing FORMAT JSON is supported; use --format for display.');
    }
  }
  return (semicolon < 0 ? sql : sql.slice(0, semicolon)).trim();
}

export function redact(value, secrets = []) {
  let result = String(value);
  for (const secret of secrets.filter(secret => typeof secret === 'string' && secret.length).sort((a, b) => b.length - a.length)) {
    result = result.split(secret).join('[REDACTED]');
  }
  return result
    .replace(/postgres(?:ql)?:\/\/[^\s<>"'`]+/gi, '[REDACTED_POSTGRES_URL]')
    .replace(/\bBearer\s+(?:"[^"]*"|'[^']*'|[^\s"'<>;,]+)/gi, 'Bearer [REDACTED]')
    .replace(/(["']?\b(?:[a-zA-Z0-9_-]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key)|authorization|credential)["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_)[a-zA-Z0-9_-]{8,}/g, '[REDACTED_TOKEN]')
    // Cloudflare API tokens are opaque, without a dependable public prefix.
    .replace(/(?<![a-zA-Z0-9_-])[a-zA-Z0-9_-]{40,}(?![a-zA-Z0-9_-])/g, '[REDACTED_TOKEN]')
    .replace(/[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

// A suffix boundary catches CF_ANALYTICS_API_TOKEN and similar prefixed keys,
// while leaving numeric metrics such as input_tokens and outputTokens intact.
const SENSITIVE_FIELD = /(?:^|[_-])(?:token|secret|password|passwd|authorization|cookie|email)$|(?:api[_-]?token|api[_-]?key|access[_-]?token|refresh[_-]?token|postgres(?:ql)?[_-]?url|database[_-]?url|connection[_-]?string)$|^auth$/i;
function scrub(value, secrets, key = '') {
  if (SENSITIVE_FIELD.test(key) && value != null) return '[REDACTED]';
  if (Array.isArray(value)) return value.map(item => scrub(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [redact(name, secrets), scrub(item, secrets, name)]));
  }
  return typeof value === 'string' ? redact(value, secrets) : value;
}

export function formatResponse(payload, { format = 'table', limit = 100, secrets = [] } = {}) {
  if (!payload || !Array.isArray(payload.meta) || !Array.isArray(payload.data) ||
      !payload.meta.every(column => column && typeof column.name === 'string') ||
      !payload.data.every(row => row && typeof row === 'object' && !Array.isArray(row))) {
    throw new Error('Unexpected Analytics Engine JSON response: expected meta and data arrays.');
  }
  const columns = payload.meta.map(column => column.name);
  const visible = payload.data.slice(0, limit);
  const safeRows = visible.map(row => scrub(row, secrets));
  const reportedRows = Number(payload.rows);
  const total = Number.isFinite(reportedRows) ? Math.max(payload.data.length, reportedRows) : payload.data.length;
  const warning = total > visible.length
    ? `Warning: truncated output; showing ${visible.length} of ${total} returned rows. Add a SQL LIMIT to bound server results.` : '';
  if (format === 'json') {
    return { output: JSON.stringify({ meta: scrub(payload.meta, secrets), data: safeRows, rows: visible.length }, null, 2), warning };
  }
  const cell = value => (value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value))
    .replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  // Keep raw keys for lookup so redacting a column name cannot lose its values.
  const rows = [columns.map(name => cell(redact(name, secrets))), ...visible.map(row => columns.map(name => cell(scrub(row[name], secrets, name))))];
  if (format === 'tsv') return { output: rows.map(row => row.join('\t')).join('\n'), warning };
  if (format !== 'table') throw new InputError('Invalid output format.');
  if (!columns.length) return { output: '(no rows)', warning };
  const widths = columns.map((_, n) => Math.max(...rows.map(row => row[n].length)));
  const lines = rows.map(row => row.map((value, n) => value.padEnd(widths[n])).join(' | ').trimEnd());
  lines.splice(1, 0, widths.map(width => '-'.repeat(width)).join('-+-'));
  if (!visible.length) lines.push('(no rows)');
  return { output: lines.join('\n'), warning };
}

function readAwsSecret(options) {
  return new Promise((resolve, reject) => {
    execFile('aws', ['secretsmanager', 'get-secret-value', '--secret-id', options.secret,
      '--region', options.region, '--query', 'SecretString', '--output', 'text', '--no-cli-pager'],
    { env: { ...options.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' }, timeout: options.timeout,
      maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      // Neither child stdout nor stderr is ever included in an error message.
      if (error) reject(new Error('AWS secret lookup failed. Check the AWS CLI, credentials, region, and Secrets Manager read access.'));
      else resolve(stdout);
    });
  });
}

function secretToken(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim() === 'None') throw new Error('AWS secret contains no API token.');
  let token = raw.trim();
  if (token.startsWith('{') || token.startsWith('"')) {
    let parsed;
    try { parsed = JSON.parse(token); } catch { throw new Error('AWS secret is not a token or supported JSON secret.'); }
    token = typeof parsed === 'string' ? parsed : parsed?.CLOUDFLARE_API_TOKEN || parsed?.CF_ANALYTICS_API_TOKEN || parsed?.token;
  }
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token.trim())) throw new Error('AWS secret contains no valid API token.');
  return token.trim();
}

async function stdinText() {
  if (process.stdin.isTTY) throw new InputError('Supply --sql, --file, --tables, or pipe SQL on stdin.');
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

export async function run(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? (text => process.stdout.write(text));
  const stderr = deps.stderr ?? (text => process.stderr.write(text));
  const secrets = [];
  let timeout;
  try {
    const options = parseArgs(argv, env);
    if (options.help) { stdout(HELP); return 0; }
    timeout = options.timeout;
    const input = options.tables ? 'SHOW TABLES' : options.sql ??
      (options.file ? await (deps.readFile ?? readFile)(options.file, 'utf8') : await (deps.stdin ?? stdinText)());
    const sql = validateSql(input);

    // Resolve credentials only after all input and SQL validation succeeds.
    let token;
    if (options.via !== 'aws') {
      for (const name of ['CLOUDFLARE_API_TOKEN', 'CF_ANALYTICS_API_TOKEN']) {
        const value = env[name];
        if (typeof value === 'string' && value.trim()) {
          secrets.push(value, value.trim());
          token ||= value.trim();
        }
      }
    }
    if (!token && options.via === 'env') throw new Error('Set CLOUDFLARE_API_TOKEN or CF_ANALYTICS_API_TOKEN with Account Analytics: Read.');
    if (!token) {
      const raw = await (deps.aws ?? readAwsSecret)({ ...options, env });
      if (typeof raw === 'string' && raw.trim()) secrets.push(raw, raw.trim());
      token = secretToken(raw);
      secrets.push(token);
    }
    if (/\s/.test(token)) throw new Error('API token must not contain whitespace.');
    const response = await (deps.fetch ?? globalThis.fetch)(
      `https://api.cloudflare.com/client/v4/accounts/${options.account}/analytics_engine/sql`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain', Accept: 'application/json' },
        body: sql, signal: AbortSignal.timeout(options.timeout), redirect: 'error',
      });
    const body = await response.text();
    if (!response.ok) throw new Error(`Cloudflare Analytics Engine HTTP ${response.status}: ${redact(body, secrets)}`);
    let payload;
    try { payload = JSON.parse(body); } catch { throw new Error('Cloudflare Analytics Engine returned invalid JSON. Use default output or FORMAT JSON.'); }
    if (payload?.success === false || (Array.isArray(payload?.errors) && payload.errors.length)) {
      throw new Error(`Cloudflare Analytics Engine query failed: ${redact(JSON.stringify(payload.errors ?? []), secrets)}`);
    }
    const rendered = formatResponse(payload, { ...options, secrets });
    stdout(`${rendered.output}\n`);
    if (rendered.warning) stderr(`${rendered.warning}\n`);
    return 0;
  } catch (error) {
    const message = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? `Cloudflare Analytics Engine request timed out (${timeout} ms).`
      : error instanceof Error ? error.message : 'Cloudflare Analytics Engine query failed.';
    stderr(`${redact(message, secrets)}\n`);
    return error instanceof InputError ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run();
}
