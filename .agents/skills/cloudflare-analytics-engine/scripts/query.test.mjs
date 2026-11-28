#!/usr/bin/env node
// Offline only: fetch, AWS, files and stdin are injected. No live credentials are used.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs, validateSql, redact, formatResponse, run } from './query.mjs';

const account = '85bbd288051330fb51ee1c86031a299b';
const overrideAccount = '11111111111111111111111111111111';
const token = 'fake_cf_api_token_only_for_offline_tests_0123456789';
const sql = "SELECT SUM(_sample_interval) AS events FROM camelrun_runs_prod WHERE timestamp >= NOW() - INTERVAL '24' HOUR LIMIT 10";
const payload = {
  meta: [{ name: 'model', type: 'String' }, { name: 'events', type: 'UInt64' }],
  data: [{ model: 'test-model', events: 7 }, { model: 'other-model', events: 3 }],
  rows: 2,
};

function fixture(options = {}) {
  const calls = { fetch: [], aws: [], files: [], stdin: 0 };
  const output = [];
  const errors = [];
  const deps = {
    env: options.env ?? { CLOUDFLARE_API_TOKEN: token },
    fetch: async (...args) => {
      calls.fetch.push(args);
      if (options.fetchError) throw options.fetchError;
      return new Response(options.body ?? JSON.stringify(options.payload ?? payload), {
        status: options.status ?? 200,
        headers: { 'Content-Type': options.contentType ?? 'application/json' },
      });
    },
    aws: async (...args) => {
      calls.aws.push(args);
      if (options.awsError) throw options.awsError;
      return options.awsToken ?? 'fake-aws-token';
    },
    readFile: async path => {
      calls.files.push(path);
      if (options.fileError) throw options.fileError;
      return options.fileSql ?? sql;
    },
    stdin: async () => {
      calls.stdin++;
      return options.stdinSql ?? sql;
    },
    stdout: value => output.push(String(value)),
    stderr: value => errors.push(String(value)),
  };
  return { calls, deps, output, errors, invoke: args => run(args, deps) };
}

function allOutput(f) { return [...f.output, ...f.errors].join('\n'); }
function parsedOutput(f) { return JSON.parse(f.output.join('')); }
function assertNoBackend(f) {
  assert.equal(f.calls.fetch.length, 0);
  assert.equal(f.calls.aws.length, 0);
}

test('argument defaults are self-contained', () => {
  const parsed = parseArgs([], {});
  assert.equal(parsed.account, account);
  assert.equal(parsed.via, 'auto');
  assert.equal(parsed.secret, 'camel-bots/CF_ANALYTICS_API_TOKEN');
  assert.equal(parsed.region, 'us-west-2');
  assert.equal(parsed.limit, 100);
  assert.equal(parsed.timeout, 20_000);
  assert.equal(parsed.format, 'table');
  assert.equal(parsed.sql, undefined);
  assert.equal(parsed.file, undefined);
});

test('account environment precedence and explicit override', () => {
  assert.equal(parseArgs([], { CF_ANALYTICS_ACCOUNT_ID: overrideAccount }).account, overrideAccount);
  assert.equal(parseArgs([], { CLOUDFLARE_ACCOUNT_ID: account, CF_ANALYTICS_ACCOUNT_ID: overrideAccount }).account, account);
  assert.equal(parseArgs(['--account', overrideAccount], { CLOUDFLARE_ACCOUNT_ID: account }).account, overrideAccount);
});

test('all valued flags parse without extra dependencies', () => {
  const parsed = parseArgs(['--sql', sql, '--account', overrideAccount, '--via', 'aws', '--secret', 'team/read-token', '--region', 'us-east-1', '--limit', '1000', '--timeout', '60000', '--format', 'json'], {});
  assert.equal(parsed.sql, sql);
  assert.equal(parsed.account, overrideAccount);
  assert.equal(parsed.via, 'aws');
  assert.equal(parsed.secret, 'team/read-token');
  assert.equal(parsed.region, 'us-east-1');
  assert.equal(parsed.limit, 1000);
  assert.equal(parsed.timeout, 60000);
  assert.equal(parsed.format, 'json');
  assert.equal(parseArgs(['--tables'], {}).tables, true);
  assert.equal(parseArgs(['--help'], {}).help, true);
  assert.equal(parseArgs(['--file', 'query.sql'], {}).file, 'query.sql');
});

test('invalid options and incompatible query sources fail before authentication', async t => {
  const cases = [
    ['--unknown'], ['--sql'], ['--file'], ['--account'], ['--via', 'nope'],
    ['--format', 'csv'], ['--account', 'not-an-account'], ['--sql', sql, '--tables'],
    ['--sql', sql, '--file', 'query.sql'], ['--tables', '--file', 'query.sql'],
    ['--limit', '0'], ['--limit', '1001'], ['--limit', '-2'], ['--limit', '1.5'],
    ['--limit', 'NaN'], ['--limit', '2oops'], ['--timeout', '0'],
    ['--timeout', '60001'], ['--timeout', '1.5'], ['--timeout', '2oops'],
  ];
  for (const args of cases) await t.test(args.join(' '), async () => {
    const f = fixture({ env: {} });
    assert.equal(await f.invoke(args), 2, allOutput(f));
    assertNoBackend(f);
    assert.equal(f.output.length, 0);
  });
});

test('SELECT, WITH, SHOW and quoted/commented SQL remain valid', () => {
  const cases = [
    sql, 'SELECT 1;', 'SHOW TABLES', 'show tables;',
    'WITH n AS (SELECT 1 AS value) SELECT value FROM n',
    "SELECT 'DELETE; DROP TABLE x' AS message",
    'SELECT "drop" FROM camelrun_runs_prod',
    '-- DELETE is only a comment\nSELECT 1',
    '/* UPDATE is only a comment */ SELECT 1',
    "SELECT 'it''s a semicolon; and UPDATE' AS label; -- trailing comment",
    'SELECT 1 FORMAT JSON',
  ];
  for (const input of cases) assert.equal(typeof validateSql(input), 'string', input);
});

test('mutations, multiple statements and malformed SQL are rejected', () => {
  const cases = [
    '', '   ', '-- comment only', 'DELETE FROM camelrun_runs_prod',
    'DROP TABLE camelrun_runs_prod', 'UPDATE x SET y = 1', 'INSERT INTO x VALUES (1)',
    'ALTER TABLE x ADD y String', 'TRUNCATE TABLE x', 'CREATE TABLE x (n Int)',
    'GRANT SELECT ON x TO y', 'REVOKE SELECT ON x FROM y', 'SET x = 1',
    'SELECT 1; SELECT 2', 'SELECT 1; DROP TABLE x',
    'WITH changed AS (DELETE FROM x RETURNING id) SELECT id FROM changed',
    'SELECT 1 INTO OUTFILE \'results.tsv\'', 'SELECT 1 /* comment */; DROP TABLE x',
    '/* comment */ DROP TABLE x', '-- comment\nDELETE FROM x',
    "SELECT 'unterminated", 'SELECT 1 /* unterminated',
    'SELECT 1 FORMAT TSV', 'SELECT 1 FORMAT CSV',
  ];
  for (const input of cases) assert.throws(() => validateSql(input), undefined, input);
});

test('SQL rejection happens before any environment credential lookup, AWS or network', async t => {
  for (const input of ['DROP TABLE camelrun_runs_prod', 'DELETE FROM x', 'SELECT 1; SELECT 2', "WITH x AS (DELETE FROM y RETURNING *) SELECT * FROM x"]) {
    await t.test(input, async () => {
      const env = new Proxy({}, { get: (_, key) => {
        if (String(key).includes('TOKEN')) throw new Error('Credential lookup happened before validation');
        return undefined;
      } });
      const f = fixture({ env });
      assert.equal(await f.invoke(['--sql', input]), 2, allOutput(f));
      assertNoBackend(f);
      assert.equal(f.calls.stdin, 0);
      assert.equal(f.calls.files.length, 0);
    });
  }
});

test('--help is credential-free and lists the supported flags', async () => {
  const f = fixture({ env: {} });
  assert.equal(await f.invoke(['--help']), 0);
  assertNoBackend(f);
  assert.equal(f.calls.stdin, 0);
  for (const flag of ['--sql', '--file', '--tables', '--account', '--via', '--secret', '--region', '--limit', '--timeout', '--format', '--help']) assert.ok(allOutput(f).includes(flag), flag);
});

test('empty stdin fails validation before authentication', async () => {
  const f = fixture({ env: {}, stdinSql: '  ' });
  assert.equal(await f.invoke([]), 2, allOutput(f));
  assertNoBackend(f);
});

test('file and stdin sources are read once and sent as SQL', async t => {
  await t.test('file', async () => {
    const f = fixture();
    assert.equal(await f.invoke(['--file', 'local-query.sql', '--format', 'json']), 0, allOutput(f));
    assert.deepEqual(f.calls.files, ['local-query.sql']);
    assert.equal(f.calls.stdin, 0);
    assert.equal(f.calls.fetch[0][1].body, sql);
  });
  await t.test('stdin', async () => {
    const f = fixture();
    assert.equal(await f.invoke(['--format', 'json']), 0, allOutput(f));
    assert.equal(f.calls.stdin, 1);
    assert.equal(f.calls.fetch[0][1].body, sql);
  });
  await t.test('unsafe file', async () => {
    const f = fixture({ fileSql: 'DROP TABLE x', env: {} });
    assert.equal(await f.invoke(['--file', 'unsafe.sql']), 2);
    assertNoBackend(f);
  });
});

test('default response format is JSON without modifying query text', async () => {
  const f = fixture();
  assert.equal(await f.invoke(['--sql', sql, '--format', 'json']), 0, allOutput(f));
  const [url, init] = f.calls.fetch[0];
  assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`);
  assert.equal(init.method, 'POST');
  assert.equal(init.body, sql);
  assert.equal(init.redirect, 'error');
  assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${token}`);
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(parsedOutput(f), payload);
  assert.equal(f.calls.aws.length, 0);
  assert.ok(!allOutput(f).includes(token));
});

test('--tables sends SHOW TABLES and supports account override', async () => {
  const f = fixture();
  assert.equal(await f.invoke(['--tables', '--account', overrideAccount]), 0, allOutput(f));
  assert.match(f.calls.fetch[0][0], new RegExp(`/accounts/${overrideAccount}/`));
  assert.match(f.calls.fetch[0][1].body, /^SHOW TABLES\s*;?$/i);
});

test('environment token order and nonempty fallback', async t => {
  const cases = [
    [{ CLOUDFLARE_API_TOKEN: token, CF_ANALYTICS_API_TOKEN: 'secondary-token' }, token],
    [{ CF_ANALYTICS_API_TOKEN: 'secondary-token' }, 'secondary-token'],
    [{ CLOUDFLARE_API_TOKEN: '  ', CF_ANALYTICS_API_TOKEN: 'secondary-token' }, 'secondary-token'],
  ];
  for (const [env, expected] of cases) await t.test(Object.keys(env).join(', '), async () => {
    const f = fixture({ env });
    assert.equal(await f.invoke(['--sql', sql]), 0, allOutput(f));
    assert.equal(new Headers(f.calls.fetch[0][1].headers).get('Authorization'), `Bearer ${expected}`);
    assert.equal(f.calls.aws.length, 0);
  });
});

test('auto falls back to AWS and explicit AWS ignores environment token', async t => {
  for (const [via, env] of [['auto', {}], ['aws', { CLOUDFLARE_API_TOKEN: token }]]) await t.test(via, async () => {
    const f = fixture({ env, awsToken: 'aws-read-token' });
    assert.equal(await f.invoke(['--sql', sql, '--via', via, '--secret', 'team/analytics-token', '--region', 'eu-west-1']), 0, allOutput(f));
    assert.equal(f.calls.aws.length, 1);
    const options = f.calls.aws[0][0];
    assert.equal(options.secret, 'team/analytics-token');
    assert.equal(options.region, 'eu-west-1');
    assert.equal(new Headers(f.calls.fetch[0][1].headers).get('Authorization'), 'Bearer aws-read-token');
    assert.ok(!allOutput(f).includes('aws-read-token'));
  });
});

test('explicit env authentication never falls back to AWS', async () => {
  const f = fixture({ env: {} });
  assert.equal(await f.invoke(['--sql', sql, '--via', 'env']), 1, allOutput(f));
  assertNoBackend(f);
  assert.match(allOutput(f), /CLOUDFLARE_API_TOKEN|CF_ANALYTICS_API_TOKEN|environment/i);
});

test('configured timeout aborts an outstanding request', async () => {
  const f = fixture();
  f.deps.fetch = async (_url, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    // Keep the event loop alive while AbortSignal.timeout's unref'd timer runs.
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    } finally { clearTimeout(keepAlive); }
  };
  assert.equal(await f.invoke(['--sql', sql, '--timeout', '10']), 1, allOutput(f));
  assert.match(allOutput(f), /timeout|abort|timed out/i);
});

test('table output shows named columns and row values', () => {
  const result = formatResponse(payload);
  assert.match(result.output, /model/);
  assert.match(result.output, /events/);
  assert.match(result.output, /test-model/);
  assert.match(result.output, /7/);
  assert.ok(!result.warning);
});

test('JSON preserves WAE metadata and typed values', () => {
  const input = { meta: [{ name: 'value', type: 'Nullable(Float64)' }], data: [{ value: null }, { value: 3.5 }, { value: false }], rows: 3 };
  const result = formatResponse(input, { format: 'json' });
  assert.deepEqual(JSON.parse(result.output), input);
  assert.ok(!result.warning);
});

test('TSV emits ordered headers and rows', () => {
  const result = formatResponse(payload, { format: 'tsv' });
  assert.deepEqual(result.output.trimEnd().split('\n'), ['model\tevents', 'test-model\t7', 'other-model\t3']);
});

test('table and TSV escape embedded control characters', () => {
  const input = { meta: [{ name: 'label', type: 'String' }], data: [{ label: 'a\tb\nc\rd\u001b[31m' }], rows: 1 };
  for (const format of ['table', 'tsv']) {
    const result = formatResponse(input, { format });
    assert.ok(!result.output.includes('\u001b'));
    assert.ok(!result.output.includes('\r'));
    assert.ok(!result.output.includes('a\tb'));
    assert.ok(!result.output.includes('b\nc'));
  }
});

test('all formats truncate displayed rows and emit a separate warning', () => {
  for (const format of ['table', 'json', 'tsv']) {
    const result = formatResponse(payload, { format, limit: 1 });
    assert.ok(!result.output.includes('other-model'));
    assert.match(result.warning, /truncat|limit|showing/i);
    if (format === 'json') {
      const parsed = JSON.parse(result.output);
      assert.equal(parsed.rows, 1);
      assert.equal(parsed.data.length, 1);
    }
  }
});

test('reported row count can reveal truncation beyond returned data', () => {
  const result = formatResponse({ ...payload, rows: 50 }, { limit: 100 });
  assert.match(result.warning, /truncat|limit|showing/i);
});

test('empty results retain column metadata across formats', () => {
  const input = { ...payload, data: [], rows: 0 };
  for (const format of ['table', 'json', 'tsv']) {
    const result = formatResponse(input, { format });
    assert.ok(result.output.includes('model'));
    assert.ok(!result.warning);
  }
});

test('known tokens, bearer strings, Postgres URLs and emails are redacted', () => {
  const secrets = [token, 'another-known-secret'];
  const source = `token=${token}; another-known-secret; Bearer unknown-token-123; postgresql://reader:pass@db.example/postgres; postgres://reader:pass@host/db; person+tag@example.com`;
  const output = redact(source, secrets);
  for (const value of [...secrets, 'unknown-token-123', 'reader:pass', 'person+tag@example.com']) assert.ok(!output.includes(value), value);
  assert.match(output, /redact/i);
  assert.equal(redact('aggregate 123 plain-text'), 'aggregate 123 plain-text');
});

test('result redaction applies to metadata, values and all formats', () => {
  const source = { meta: [{ name: 'contact@example.com', type: 'String' }], data: [{ 'contact@example.com': `Bearer ${token} postgres://u:p@host/db owner@example.com` }], rows: 1 };
  for (const format of ['table', 'json', 'tsv']) {
    const result = formatResponse(source, { format, secrets: [token] });
    for (const value of [token, 'u:p', 'contact@example.com', 'owner@example.com']) assert.ok(!result.output.includes(value), `${format}: ${value}`);
    if (format === 'json') assert.doesNotThrow(() => JSON.parse(result.output));
  }
});

test('HTTP errors redact credentials and include useful status', async t => {
  for (const body of [`Denied Bearer ${token}, owner@example.com, postgres://u:p@host/db`, JSON.stringify({ errors: [{ code: 10000, message: `Invalid token ${token} owner@example.com` }] })]) await t.test(body.startsWith('{') ? 'JSON' : 'text', async () => {
    const f = fixture({ body, status: 403 });
    assert.equal(await f.invoke(['--sql', sql]), 1, allOutput(f));
    assert.match(allOutput(f), /403/);
    assert.equal(f.output.length, 0);
    for (const value of [token, 'owner@example.com', 'u:p']) assert.ok(!allOutput(f).includes(value));
  });
});

test('Cloudflare JSON error envelopes are not treated as successful results', async () => {
  const f = fixture({ payload: { success: false, errors: [{ code: 123, message: 'query failed' }] } });
  assert.equal(await f.invoke(['--sql', sql]), 1, allOutput(f));
  assert.equal(f.output.length, 0);
});

test('malformed response JSON and invalid result shapes fail cleanly', async t => {
  for (const body of ['not json', '{', 'null', '{}', '{"data":"unexpected","meta":[]}']) await t.test(body, async () => {
    const f = fixture({ body });
    assert.equal(await f.invoke(['--sql', sql]), 1, allOutput(f));
    assert.equal(f.output.length, 0);
    assert.ok(f.errors.length > 0);
  });
});

test('network, secret and file errors are redacted without stacks', async t => {
  const secretError = new Error(`Failed ${token} Bearer extra-secret person@example.com postgres://u:p@host/db`);
  const cases = [
    { options: { fetchError: secretError }, args: ['--sql', sql] },
    { options: { env: {}, awsError: secretError }, args: ['--sql', sql] },
    { options: { fileError: secretError }, args: ['--file', 'query.sql'] },
  ];
  for (const { options, args } of cases) await t.test(args.join(' ') + Object.keys(options).join(','), async () => {
    const f = fixture(options);
    assert.equal(await f.invoke(args), 1, allOutput(f));
    for (const value of [token, 'extra-secret', 'person@example.com', 'u:p']) assert.ok(!allOutput(f).includes(value), value);
    assert.ok(!allOutput(f).includes('at TestContext'));
    assert.equal(f.output.length, 0);
  });
});

test('CLI truncation warning goes to stderr and leaves JSON parseable', async () => {
  const f = fixture();
  assert.equal(await f.invoke(['--sql', sql, '--limit', '1', '--format', 'json']), 0, allOutput(f));
  assert.equal(parsedOutput(f).data.length, 1);
  assert.match(f.errors.join('\n'), /truncat|limit|showing/i);
});

test('carriage-return comments and quoted semicolons cannot hide a second statement', () => {
  for (const input of [
    'SELECT 1 -- comment\r; DROP TABLE x',
    'SELECT 1; -- comment\rUPDATE x SET y = 1',
    "SELECT 'text;'; SELECT 2",
    'SELECT 1; /* trailing comment */ SELECT 2',
    '/* outer /* nested */ comment */ SELECT 1',
  ]) assert.throws(() => validateSql(input), undefined, input);
  assert.equal(validateSql('SELECT 1; /* trailing comment */'), 'SELECT 1');
});

test('named credential fields redact short tokens even without recognizable token syntax', () => {
  const row = {
    CF_ANALYTICS_API_TOKEN: 'short-cf-token',
    CLOUDFLARE_API_TOKEN: 'short-cloudflare-token',
    api_key: 'short-api-key', token: 'short-token', password: 'short-password',
    DATABASE_URL: 'a-connection-string', email: 'not-a-valid-email', count: 8,
  };
  const input = { meta: Object.keys(row).map(name => ({ name, type: 'String' })), data: [row], rows: 1 };
  for (const format of ['table', 'json', 'tsv']) {
    const result = formatResponse(input, { format });
    for (const value of Object.values(row).filter(value => typeof value === 'string')) assert.ok(!result.output.includes(value), `${format}: ${value}`);
    assert.ok(result.output.includes('8'));
  }
});

test('AWS supports raw strings and expected JSON secret shapes without echoing them', async t => {
  for (const secret of [
    'aws-short-secret', JSON.stringify('aws-short-secret'),
    JSON.stringify({ CLOUDFLARE_API_TOKEN: 'aws-short-secret' }),
    JSON.stringify({ CF_ANALYTICS_API_TOKEN: 'aws-short-secret' }),
    JSON.stringify({ token: 'aws-short-secret' }),
  ]) await t.test(secret.startsWith('{') ? 'object' : secret.startsWith('"') ? 'JSON string' : 'raw string', async () => {
    const f = fixture({ env: {}, awsToken: secret });
    assert.equal(await f.invoke(['--sql', sql]), 0, allOutput(f));
    assert.equal(new Headers(f.calls.fetch[0][1].headers).get('Authorization'), 'Bearer aws-short-secret');
    assert.ok(!allOutput(f).includes('aws-short-secret'));
  });
});

test('malformed or empty AWS secrets never reach fetch', async t => {
  for (const secret of ['', ' ', 'None', '{}', '{not json', JSON.stringify({ unrelated: 'value' }), 'contains spaces']) {
    await t.test(JSON.stringify(secret), async () => {
      const f = fixture({ env: {}, awsToken: secret });
      assert.equal(await f.invoke(['--sql', sql]), 1, allOutput(f));
      assert.equal(f.calls.fetch.length, 0);
      assert.equal(f.calls.aws.length, 1);
      assert.equal(f.output.length, 0);
    });
  }
});

test('both configured environment tokens are masked even when only the first is sent', async () => {
  const f = fixture({
    env: { CLOUDFLARE_API_TOKEN: 'primary-short-secret', CF_ANALYTICS_API_TOKEN: 'secondary-short-secret' },
    body: 'Rejected primary-short-secret and secondary-short-secret', status: 401,
  });
  assert.equal(await f.invoke(['--sql', sql]), 1, allOutput(f));
  assert.ok(!allOutput(f).includes('primary-short-secret'));
  assert.ok(!allOutput(f).includes('secondary-short-secret'));
});

test('bearer redaction covers authorization headers before generic secret fields', () => {
  for (const source of [
    'Authorization: Bearer short-header-secret',
    'authorization = bearer short-header-secret',
    '"Authorization": "Bearer short-header-secret"',
    'HTTP request failed with Bearer short-header-secret',
    'Bearer "short-header-secret"',
    "Bearer 'short-header-secret'",
    'Authorization: Bearer "short-header-secret"',
  ]) assert.ok(!redact(source).includes('short-header-secret'), source);
});

test('--sql accepts a leading SQL comment as its argument', async () => {
  const source = `-- a leading comment\n${sql}`;
  const f = fixture();
  assert.equal(await f.invoke(['--sql', source, '--format', 'json']), 0, allOutput(f));
  assert.equal(f.calls.fetch[0][1].body, source);
  assert.equal(f.calls.stdin, 0);
});
