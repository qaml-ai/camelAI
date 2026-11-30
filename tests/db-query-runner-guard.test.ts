import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import {
  blockedAddressReason,
  blockedHostnameReason,
  isPublicIpAddress,
  assertPublicAddress,
  assertReadOnlySql,
  executePostgresReadQuery,
  validateQueryRequest,
  parquetKindForPostgres,
  parquetKindForMysql,
  parquetKindForMssql,
  parquetValueFor,
  ensureExportParentDirectory,
  exportFileSizeAfterClose,
  streamMysqlRows,
  writeResultAndExit,
  queryTimeoutError,
  DEFAULT_ROW_LIMIT,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MAX_QUERY_TIMEOUT_MS,
  MAX_EXPORT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  PARQUET_KIND,
} from '../workers/main/db-query-sandbox-assets/runner/db-query-runner.mjs';

describe('queryTimeoutError', () => {
  it('blames the query, not the sandbox, once the database connected', () => {
    const error = queryTimeoutError(30_000, 412);
    expect(error.message).toMatch(/^Query timed out after 30000ms: the database connected in 412ms/);
    expect(error.message).toMatch(/cannot be raised/);
    expect(error.message).toMatch(/export/);
    // The legacy mapping keys off these, so the 504/ETIMEOUT contract holds.
    expect(error).toMatchObject({ status: 504, code: 'ETIMEOUT' });
  });

  it('says the query was never sent when the login handshake never finished', () => {
    const error = queryTimeoutError(30_000, null);
    expect(error.message).toMatch(/^Query timed out after 30000ms before the database finished/);
    expect(error.message).toMatch(/never sent/);
    expect(error).toMatchObject({ status: 504, code: 'ETIMEOUT' });
  });
});

describe('Parquet export finalization', () => {
  it('creates the per-connection parent directory before opening an export', async () => {
    const mkdir = vi.fn(async () => undefined);
    await ensureExportParentDirectory(
      '/warehouse/workspace-id/connection-id/export.parquet',
      mkdir,
    );
    expect(mkdir).toHaveBeenCalledWith(
      '/warehouse/workspace-id/connection-id',
      { recursive: true },
    );
  });

  it('tolerates an R2 mount evicting the local file after a successful close', async () => {
    await expect(exportFileSizeAfterClose('/warehouse/export.parquet', async () => {
      throw Object.assign(new Error('missing after upload'), { code: 'ENOENT' });
    })).resolves.toBe(0);

    await expect(exportFileSizeAfterClose('/warehouse/export.parquet', async () => {
      throw Object.assign(new Error('I/O failure'), { code: 'EIO' });
    })).rejects.toMatchObject({ code: 'EIO' });
  });
});

describe('MySQL export streaming', () => {
  it('uses the Readable stream to apply backpressure and drains every row', async () => {
    const stream = new Readable({ objectMode: true, read() {} });
    const query = { stream: vi.fn(() => stream) };
    const raw = { query: vi.fn(() => query) };
    const appended: unknown[] = [];
    const sink = {
      start: vi.fn(async () => {}),
      append: vi.fn(async (row: unknown) => {
        appended.push(row);
      }),
    };
    const request = { sql: 'SELECT 1', params: undefined, timeoutMs: 120_000 };

    const running = streamMysqlRows(raw, request, sink);
    queueMicrotask(() => {
      stream.emit('fields', [{ name: 'smoke_value', type: 3, flags: 0 }]);
      stream.push({ smoke_value: 1 });
      stream.push({ smoke_value: 2 });
      stream.push(null);
    });

    await expect(running).resolves.toBeUndefined();
    expect(query.stream).toHaveBeenCalledWith({ objectMode: true, highWaterMark: 16 });
    expect(sink.start).toHaveBeenCalledTimes(1);
    expect(appended).toEqual([{ smoke_value: 1 }, { smoke_value: 2 }]);
  });
});

// The runner's client-side SSRF guard is the primary destination filter for
// the static-IP db egress relay (the VM-side gost bypass list is the same
// policy as defense in depth) — so these are security tests, not shape tests.

describe('blockedAddressReason — IPv4', () => {
  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '52.10.0.4', // public cloud IP
    '172.32.0.1', // just past 172.16/12
    '100.128.0.1', // just past CGNAT 100.64/10
    '9.255.255.255', // just before 10/8
    '11.0.0.1', // just after 10/8
    '198.17.255.255', // just before benchmarking 198.18/15
    '223.255.255.255', // just before multicast
  ])('allows public %s', (address) => {
    expect(blockedAddressReason(address)).toBeNull();
    expect(isPublicIpAddress(address)).toBe(true);
  });

  it.each([
    ['10.0.0.1', '10.0.0.0/8'],
    ['10.255.255.255', '10.0.0.0/8'],
    ['127.0.0.1', '127.0.0.0/8'],
    ['169.254.169.254', '169.254.0.0/16'], // Azure/AWS IMDS
    ['169.254.0.1', '169.254.0.0/16'],
    ['192.168.1.50', '192.168.0.0/16'],
    ['172.16.0.1', '172.16.0.0/12'],
    ['172.31.255.254', '172.16.0.0/12'],
    ['100.64.0.1', '100.64.0.0/10'],
    ['100.127.255.255', '100.64.0.0/10'],
    ['0.0.0.0', '0.0.0.0/8'],
    ['192.0.2.10', '192.0.2.0/24'],
    ['198.18.0.1', '198.18.0.0/15'],
    ['198.19.255.255', '198.18.0.0/15'],
    ['203.0.113.7', '203.0.113.0/24'],
    ['224.0.0.1', '224.0.0.0/4'],
    ['239.255.255.255', '224.0.0.0/4'],
    ['240.0.0.1', '240.0.0.0/4'],
    ['255.255.255.255', '240.0.0.0/4'],
  ])('blocks %s (%s)', (address, range) => {
    expect(blockedAddressReason(address)).toContain(range);
    expect(isPublicIpAddress(address)).toBe(false);
  });

  it.each(['1.2.3', '1.2.3.4.5', '256.1.1.1', '10.0.0.-1', 'db.example.com', ''])(
    'rejects non-IP input %j',
    (input) => {
      expect(blockedAddressReason(input)).not.toBeNull();
    },
  );

  it.each([
    '012.0.0.1', // octal 012 → 10.0.0.1 (private) in many resolvers
    '0177.0.0.1', // octal 0177 → 127.0.0.1 (loopback)
    '08.8.8.8', // leading zero, even if the value is "public" decimal
    '8.8.8.08',
  ])('rejects zero-padded octets %j (octal-vs-decimal SSRF bypass)', (input) => {
    // Must NOT vet as public: the guard reads decimal, resolvers read octal, so
    // a padded literal could dial a private host while passing the check.
    expect(isPublicIpAddress(input)).toBe(false);
    expect(blockedAddressReason(input)).not.toBeNull();
  });
});

describe('blockedAddressReason — IPv6', () => {
  it.each(['2600:1f14::1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('allows public %s', (address) => {
    expect(blockedAddressReason(address)).toBeNull();
  });

  it.each([
    '::1', // loopback
    '::', // unspecified
    'fe80::1', // link-local
    'fe80::1%eth0', // link-local with zone
    'fc00::1', // ULA
    'fd12:3456:789a::1', // ULA
    'ff02::1', // multicast
    '2001:db8::1', // documentation
    '::ffff:127.0.0.1', // v4-mapped loopback
    '::ffff:169.254.169.254', // v4-mapped IMDS
    '::ffff:10.0.0.5', // v4-mapped private
    '::10.0.0.5', // v4-compatible private
  ])('blocks %s', (address) => {
    expect(blockedAddressReason(address)).not.toBeNull();
  });

  it.each([':::', '1:2:3:4:5:6:7:8:9', '::ffff:999.0.0.1', 'g::1'])('rejects unparseable %j', (input) => {
    expect(blockedAddressReason(input)).not.toBeNull();
  });
});

describe('assertPublicAddress', () => {
  it('throws with the blocked range in the message', () => {
    expect(() => assertPublicAddress('169.254.169.254')).toThrow(/169\.254\.0\.0\/16/);
  });

  it('passes public addresses through', () => {
    expect(() => assertPublicAddress('8.8.8.8')).not.toThrow();
  });
});

describe('blockedHostnameReason', () => {
  it.each(['db.example.com', 'my-db.abc123.us-east-1.rds.amazonaws.com'])('allows %s', (name) => {
    expect(blockedHostnameReason(name)).toBeNull();
  });

  it.each([
    'localhost',
    'LOCALHOST',
    'localhost.', // trailing dot
    'foo.localhost',
    'db.local',
    'runtime.internal',
    'connections.internal',
    'metadata.google.internal',
    'metadata',
    '',
  ])('blocks %j', (name) => {
    expect(blockedHostnameReason(name)).not.toBeNull();
  });
});

describe('validateQueryRequest', () => {
  const validBody = () => ({
    engine: 'postgres',
    sql: 'SELECT 1',
    target: { host: 'db.example.com', port: 5432, user: 'u', password: 'p', database: 'd' },
  });

  it('normalizes a minimal valid request with defaults', () => {
    const request = validateQueryRequest(validBody());
    expect(request.engine).toBe('postgres');
    expect(request.op).toBe('query');
    expect(request.mode).toBe('read');
    expect(request.target.sslMode).toBe('require');
    expect(request.rowLimit).toBe(DEFAULT_ROW_LIMIT);
    expect(request.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(request.maxResponseBytes).toBe(DEFAULT_MAX_RESPONSE_BYTES);
    expect(request.params).toEqual([]);
  });

  it('keeps explicit options', () => {
    const request = validateQueryRequest({
      ...validBody(),
      engine: 'mysql',
      mode: 'modify',
      params: [42],
      rowLimit: 5,
      timeoutMs: 2_000,
      maxResponseBytes: 1_000,
      target: { ...validBody().target, sslMode: 'verify-full', charset: 'utf8mb4' },
    });
    expect(request.engine).toBe('mysql');
    expect(request.mode).toBe('modify');
    expect(request.params).toEqual([42]);
    expect(request.rowLimit).toBe(5);
    expect(request.timeoutMs).toBe(2_000);
    expect(request.maxResponseBytes).toBe(1_000);
    expect(request.target.sslMode).toBe('verify-full');
    expect(request.target.charset).toBe('utf8mb4');
  });

  it('rowLimit null means uncapped (legacy data-proxy parity)', () => {
    expect(validateQueryRequest({ ...validBody(), rowLimit: null }).rowLimit).toBeNull();
  });

  it('mysql may omit the database; other engines may not', () => {
    const mysqlBody = { ...validBody(), engine: 'mysql', target: { ...validBody().target, database: '' } };
    expect(validateQueryRequest(mysqlBody).target.database).toBe('');
    expect(() => validateQueryRequest({ ...mysqlBody, engine: 'postgres' })).toThrow(/database/);
    expect(() => validateQueryRequest({ ...mysqlBody, engine: 'mssql', params: {} })).toThrow(/database/);
  });

  it('mssql takes named params and strips a leading @', () => {
    const request = validateQueryRequest({
      ...validBody(),
      engine: 'mssql',
      params: { '@id': 7, name: 'x' },
    });
    expect(request.params).toEqual({ id: 7, name: 'x' });
  });

  it('export op is read-only and defaults to the max timeout', () => {
    const request = validateQueryRequest({ ...validBody(), op: 'export' });
    expect(request.op).toBe('export');
    expect(request.timeoutMs).toBe(MAX_EXPORT_TIMEOUT_MS);
    expect(MAX_TIMEOUT_MS).toBe(MAX_EXPORT_TIMEOUT_MS);
    expect(() => validateQueryRequest({ ...validBody(), op: 'export', mode: 'modify' })).toThrow(/read-only/);
  });

  it('allows five-minute exports while keeping inline queries capped at two minutes', () => {
    expect(validateQueryRequest({
      ...validBody(),
      op: 'export',
      timeoutMs: MAX_EXPORT_TIMEOUT_MS,
    }).timeoutMs).toBe(300_000);
    expect(() => validateQueryRequest({
      ...validBody(),
      timeoutMs: MAX_QUERY_TIMEOUT_MS + 1,
    })).toThrow(`1000-${MAX_QUERY_TIMEOUT_MS}`);
  });

  it.each([
    [{ ...validBody(), engine: 'sqlite' }, /engine/],
    [{ ...validBody(), mode: 'delete' }, /mode/],
    [{ ...validBody(), op: 'stream' }, /op/],
    [{ ...validBody(), sql: '  ' }, /sql/],
    [{ ...validBody(), target: { ...validBody().target, port: 0 } }, /port/],
    [{ ...validBody(), target: { ...validBody().target, port: 70_000 } }, /port/],
    [{ ...validBody(), target: { ...validBody().target, host: '' } }, /host/],
    [{ ...validBody(), target: { ...validBody().target, sslMode: 'preferred' } }, /sslMode/],
    [{ ...validBody(), target: { ...validBody().target, charset: 'utf8mb4; DROP' } }, /charset/],
    [{ ...validBody(), rowLimit: 0 }, /rowLimit/],
    [{ ...validBody(), rowLimit: 10_001 }, /rowLimit/],
    [{ ...validBody(), timeoutMs: 1 }, /timeoutMs/],
    [{ ...validBody(), maxResponseBytes: 0 }, /maxResponseBytes/],
    [{ ...validBody(), params: 'not-an-array' }, /params/],
    [{ ...validBody(), engine: 'mssql', params: [1] }, /params/],
    [null, /object/],
    [[1, 2], /object/],
  ])('rejects invalid body %#', (body, pattern) => {
    expect(() => validateQueryRequest(body)).toThrow(pattern);
  });
});

describe('parquet column typing (Go encoder parity)', () => {
  it('postgres: unambiguous ints/floats/bool are native, everything else UTF8', () => {
    expect(parquetKindForPostgres(20)).toBe(PARQUET_KIND.INT64); // int8
    expect(parquetKindForPostgres(21)).toBe(PARQUET_KIND.INT64); // int2
    expect(parquetKindForPostgres(23)).toBe(PARQUET_KIND.INT64); // int4
    expect(parquetKindForPostgres(700)).toBe(PARQUET_KIND.DOUBLE);
    expect(parquetKindForPostgres(701)).toBe(PARQUET_KIND.DOUBLE);
    expect(parquetKindForPostgres(16)).toBe(PARQUET_KIND.BOOL);
    expect(parquetKindForPostgres(1700)).toBe(PARQUET_KIND.STRING); // numeric: precision
    expect(parquetKindForPostgres(1184)).toBe(PARQUET_KIND.STRING); // timestamptz
    expect(parquetKindForPostgres(2950)).toBe(PARQUET_KIND.STRING); // uuid
  });

  it('mysql: unsigned BIGINT stays a string (can exceed int64); BIT/DECIMAL stay strings', () => {
    const UNSIGNED = 32;
    expect(parquetKindForMysql(8, 0)).toBe(PARQUET_KIND.INT64); // signed bigint
    expect(parquetKindForMysql(8, UNSIGNED)).toBe(PARQUET_KIND.STRING); // unsigned bigint
    expect(parquetKindForMysql(1, 0)).toBe(PARQUET_KIND.INT64); // tinyint
    expect(parquetKindForMysql(3, 0)).toBe(PARQUET_KIND.INT64); // int
    expect(parquetKindForMysql(5, 0)).toBe(PARQUET_KIND.DOUBLE); // double
    expect(parquetKindForMysql(246, 0)).toBe(PARQUET_KIND.STRING); // newdecimal
    expect(parquetKindForMysql(16, 0)).toBe(PARQUET_KIND.STRING); // bit
    expect(parquetKindForMysql(253, 0)).toBe(PARQUET_KIND.STRING); // varchar
  });

  it('mssql: Int variants native, Bit/Decimal/Money stay strings', () => {
    expect(parquetKindForMssql('Int')).toBe(PARQUET_KIND.INT64);
    expect(parquetKindForMssql('IntN')).toBe(PARQUET_KIND.INT64);
    expect(parquetKindForMssql('BigInt')).toBe(PARQUET_KIND.INT64);
    expect(parquetKindForMssql('FloatN')).toBe(PARQUET_KIND.DOUBLE);
    expect(parquetKindForMssql('Bit')).toBe(PARQUET_KIND.STRING);
    expect(parquetKindForMssql('DecimalN')).toBe(PARQUET_KIND.STRING);
    expect(parquetKindForMssql(undefined)).toBe(PARQUET_KIND.STRING);
  });

  it('parquetValueFor coerces like the Go export encoder', () => {
    expect(parquetValueFor(PARQUET_KIND.INT64, '9007199254740993')).toBe(9007199254740993n); // pg int8 comes as string
    expect(parquetValueFor(PARQUET_KIND.INT64, 42)).toBe(42);
    expect(parquetValueFor(PARQUET_KIND.INT64, null)).toBeNull();
    expect(parquetValueFor(PARQUET_KIND.DOUBLE, '1.5')).toBe(1.5);
    expect(parquetValueFor(PARQUET_KIND.BOOL, 1)).toBe(true);
    expect(parquetValueFor(PARQUET_KIND.BOOL, 'f')).toBe(false);
    expect(parquetValueFor(PARQUET_KIND.STRING, new Date('2026-01-02T03:04:05Z'))).toBe('2026-01-02T03:04:05.000Z');
    expect(parquetValueFor(PARQUET_KIND.STRING, Buffer.from('bytes'))).toBe('bytes');
    expect(parquetValueFor(PARQUET_KIND.STRING, { a: 1 })).toBe('{"a":1}'); // json columns
    expect(parquetValueFor(PARQUET_KIND.STRING, true)).toBe('true');
  });
});

describe('runner result delivery', () => {
  it('exits only after the result line has flushed', () => {
    const calls: string[] = [];
    let flush: () => void = () => {};
    writeResultAndExit('{"ok":true}', {
      write: (chunk: string, done: () => void) => {
        calls.push(`write:${chunk}`);
        flush = done;
      },
      exit: (code: number) => calls.push(`exit:${code}`),
    });
    expect(calls).toEqual(['write:{"ok":true}']);
    flush();
    expect(calls).toEqual(['write:{"ok":true}', 'exit:0']);
  });

  it('exits even while a peer socket that never closes keeps the event loop alive', () => {
    // Regression for 2026-09-18: over the relay a lost FIN left the driver
    // socket open, node never exited, and the sandbox exec timed out with the
    // successful result stranded in an unreturned stdout.
    const runner = pathToFileURL(
      resolve(__dirname, '../workers/main/db-query-sandbox-assets/runner/db-query-runner.mjs'),
    ).href;
    const script = `
      import net from 'node:net';
      import { writeResultAndExit } from ${JSON.stringify(runner)};
      const server = net.createServer({ allowHalfOpen: true }, () => {}).listen(0, '127.0.0.1', () => {
        const socket = net.connect(server.address().port, '127.0.0.1');
        socket.on('connect', () => writeResultAndExit('{"ok":true}'));
      });
    `;
    const started = Date.now();
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stdout).toBe('{"ok":true}');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('read-only SQL enforcement (Postgres, MySQL & MSSQL)', () => {
  describe('Postgres', () => {
    it('runs inside READ ONLY tx with extended queryMode and rolls back without mutating session characteristics', async () => {
      const queries: unknown[] = [];
      const client = {
        query: vi.fn(async (arg: unknown) => {
          queries.push(arg);
          if (typeof arg === 'object' && arg !== null) {
            return { rows: [{ ok: 1 }], fields: [{ name: 'ok' }] };
          }
          return { rows: [], fields: [] };
        }),
      };

      const result = await executePostgresReadQuery(client, {
        sql: 'SELECT 1 AS ok',
        params: [],
        rowLimit: 100,
      });

      expect(result).toEqual({
        rows: [{ ok: 1 }],
        fields: [{ name: 'ok' }],
        rowCount: 1,
        truncated: false,
      });
      expect(queries).toEqual([
        'BEGIN TRANSACTION READ ONLY',
        { text: 'SELECT 1 AS ok', values: [], queryMode: 'extended' },
        'ROLLBACK',
      ]);
    });

    it('always rolls back when the Postgres read query throws', async () => {
      const queries: unknown[] = [];
      const client = {
        query: vi.fn(async (arg: unknown) => {
          queries.push(arg);
          if (typeof arg === 'object' && arg !== null) {
            throw new Error('permission denied');
          }
          return { rows: [], fields: [] };
        }),
      };

      await expect(
        executePostgresReadQuery(client, { sql: 'SELECT * FROM secret', params: [], rowLimit: 10 }),
      ).rejects.toThrow('permission denied');
      expect(queries.at(-1)).toBe('ROLLBACK');
    });

    it.each([
      'COMMIT; DROP TABLE users; BEGIN TRANSACTION READ ONLY; SELECT 1',
      'SELECT 1; DELETE FROM users',
      'SELECT 1; SELECT 2',
      '/* bypass */ COMMIT; CREATE TABLE evil(x int)',
      'CALL write_proc()',
      'DO $$ BEGIN INSERT INTO t VALUES (1); END $$',
      'SET TRANSACTION READ WRITE',
      'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE',
      'ROLLBACK',
      "COPY users TO PROGRAM 'id'",
      'LOCK TABLE users IN ACCESS EXCLUSIVE MODE',
      'VACUUM FULL users',
      'LISTEN secret_channel',
      "NOTIFY secret_channel, 'payload'",
      'SELECT /* unclosed /* nested */',
      "SELECT 'unterminated",
      'SELECT $$unterminated',
      'SELECT 1--\rCOMMIT; DROP TABLE users; BEGIN TRANSACTION READ ONLY; SELECT 1',
      'SELECT 1 -- comment\r\nCOMMIT; DELETE FROM users',
    ])('rejects Postgres read-only bypass %j', (sql) => {
      expect(() => assertReadOnlySql('postgres', sql)).toThrow();
    });

    it.each([
      'SELECT 1',
      'SELECT 1; -- trailing comment',
      '-- leading comment\rSELECT 1',
      '-- leading comment\r\nSELECT 1',
      'WITH cte AS (SELECT id FROM users) SELECT * FROM cte;',
      "SELECT 'COMMIT; DROP TABLE users;' AS txt, E'don\\'t; DELETE' AS esc",
      'SELECT $$COMMIT; DROP TABLE users;$$ AS dollar, $tag$; SELECT 2;$tag$ WHERE id = $1',
      'SELECT /* /* nested ; COMMIT; */ */ 1',
      'SHOW server_version',
      'EXPLAIN SELECT * FROM users',
      'TABLE users',
    ])('allows legitimate Postgres read query %j', (sql) => {
      expect(() => assertReadOnlySql('postgres', sql)).not.toThrow();
    });
  });

  describe('MSSQL', () => {
    it.each([
      'COMMIT TRANSACTION; DROP TABLE users; BEGIN TRANSACTION; SELECT 1',
      'COMMIT TRAN; INSERT INTO users VALUES (1); BEGIN TRAN; SELECT 1',
      '/* comment */ COMMIT TRANSACTION; DELETE FROM users; BEGIN TRANSACTION; SELECT 1',
      'SELECT 1; DROP TABLE users',
      'SELECT 1 COMMIT TRAN DROP TABLE users BEGIN TRAN SELECT 2',
      'WITH cte AS (SELECT 1 AS a) DELETE FROM users WHERE id IN (SELECT a FROM cte)',
      'WITH cte AS (SELECT 1 AS a) UPDATE users SET active = 0 WHERE id IN (SELECT a FROM cte)',
      'WITH cte AS (SELECT 1 AS a) INSERT INTO users SELECT a FROM cte',
      'WITH cte AS (SELECT 1 AS a) MERGE INTO users USING cte ON users.id = cte.a WHEN MATCHED THEN DELETE',
      'SELECT * INTO dbo.exfil FROM dbo.users',
      "EXEC sp_executesql N'DROP TABLE users'",
      "EXECUTE ('DROP TABLE users')",
      "SELECT 1 EXEC sys.sp_executesql N'SELECT 1'",
      "SELECT dbo.xp_cmdshell('whoami')",
      'SAVE TRANSACTION sp1',
      'ROLLBACK TRANSACTION',
      'BEGIN TRANSACTION',
      'TRUNCATE TABLE users',
      'ALTER TABLE users ADD pwn int',
      'CREATE TABLE pwn (id int)',
      'GRANT CONTROL TO public',
      'REVOKE SELECT ON users FROM app',
      'DENY SELECT ON users TO app',
      "BULK INSERT users FROM '/tmp/x'",
      'WRITETEXT users.bio 0x1 0',
      'UPDATETEXT users.bio 0x1 0 0',
      'SELECT /* nested /* unclosed */',
      "SELECT N'unterminated",
      'SELECT [unterminated FROM users',
      'SELECT 1--\rCOMMIT TRANSACTION; UPDATE users SET active = 0; BEGIN TRANSACTION; SELECT 1',
      'SELECT 1 -- comment\r\nCOMMIT TRANSACTION; DROP TABLE users',
      '-- comment\rCOMMIT TRANSACTION; DELETE FROM users',
      'SELECT 1. COMMIT',
      'SELECT 1.COMMIT',
      'SELECT 1COMMIT',
      "SELECT 1EXEC('DROP TABLE users')",
      "SELECT 1. EXEC('DROP TABLE users')",
      'SELECT t. COMMIT',
      'SELECT t.COMMIT',
      'SELECT t./**/COMMIT',
      'SELECT t.SAVE',
      'SELECT t. backup FROM dbo.users t',
      'SELECT t .backup FROM dbo.users t',
    ])('rejects MSSQL read-only bypass %j', (sql) => {
      expect(() => assertReadOnlySql('mssql', sql)).toThrow();
    });

    it.each([
      'SELECT 1',
      'SELECT 1.5 FROM t',
      'SELECT .5 + 1.5e-2 AS total FROM t',
      'SELECT 1; -- trailing comment',
      '-- leading comment\rSELECT 1',
      '-- leading comment\r\nSELECT 1',
      'SELECT 1 -- trailing comment\r\n',
      'WITH cte AS (SELECT id, name FROM dbo.users) SELECT * FROM cte;',
      ';WITH cte AS (SELECT id FROM dbo.users) SELECT id FROM cte',
      'SHOW PLAN_ALL',
      "SELECT 'COMMIT; DROP TABLE users' AS msg, N'don''t; DELETE' AS nmsg",
      'SELECT [commit], [delete], [into], "update", t.[save], t.[commit], t.backup FROM [dbo].[users] t',
      'SELECT u.status FROM dbo.users u',
      'SELECT /* /* nested ; COMMIT; DROP TABLE */ */ u.update_time, u.created_at FROM dbo.users u WHERE u.id = @id',
    ])('allows legitimate MSSQL read query %j', (sql) => {
      expect(() => assertReadOnlySql('mssql', sql)).not.toThrow();
    });

    it('still permits DML statements in modify mode via validateQueryRequest', () => {
      const target = { host: 'db.example.com', port: 1433, user: 'u', password: 'p', database: 'd' };
      expect(() =>
        validateQueryRequest({
          engine: 'mssql',
          mode: 'modify',
          sql: 'UPDATE dbo.users SET active = 1 WHERE id = @id',
          params: { id: 1 },
          target,
        }),
      ).not.toThrow();
      expect(() =>
        validateQueryRequest({
          engine: 'mssql',
          mode: 'read',
          sql: 'COMMIT TRAN; DROP TABLE users; BEGIN TRAN; SELECT 1',
          params: {},
          target,
        }),
      ).toThrow(/read-only|Multiple SQL statements/);
    });
  });

  describe('MySQL', () => {
    it.each([
      'DROP TABLE users',
      'TRUNCATE TABLE users',
      'ALTER TABLE users ADD COLUMN pwn INT',
      'RENAME TABLE users TO users_bak',
      'CREATE TABLE evil (id INT)',
      'INSERT INTO users VALUES (1)',
      'UPDATE users SET active = 0',
      'DELETE FROM users',
      'REPLACE INTO users VALUES (1)',
      'CALL write_proc()',
      'COMMIT',
      'ROLLBACK',
      'SET SESSION TRANSACTION READ WRITE',
      'LOCK TABLES users WRITE',
      'UNLOCK TABLES',
      'GRANT ALL ON *.* TO root',
      'REVOKE SELECT ON *.* FROM app',
      "LOAD DATA INFILE '/etc/passwd' INTO TABLE users",
      'HANDLER users OPEN',
      'DO SLEEP(5)',
      "PREPARE stmt FROM 'DROP TABLE users'",
      'EXECUTE stmt',
      "SELECT * FROM users INTO OUTFILE '/tmp/pwn'",
      "SELECT 1 INTO DUMPFILE '/tmp/pwn'",
      'SELECT 1; DROP TABLE users',
      '/*!50000 DROP TABLE users */',
      'SELECT 1 /*! ; DROP TABLE users */',
      'SELECT /* /* */ 1; DROP TABLE users; -- */',
      'WITH cte AS (SELECT 1 AS a) DELETE FROM users WHERE id = 1',
      'WITH cte AS (SELECT 1 AS a) INSERT INTO users SELECT a FROM cte',
      'EXPLAIN DELETE FROM users',
      'EXPLAIN INSERT INTO users VALUES (1)',
      'EXPLAIN REPLACE INTO users VALUES (1)',
      "SELECT 1--2 INTO OUTFILE '/tmp/probe'",
      'SELECT 1--2; DROP TABLE users',
      "SELECT 1---2 INTO OUTFILE '/tmp/probe'",
      "SELECT 'a\\' INTO OUTFILE '/tmp/probe' -- '",
      "SELECT 'a\\\\' INTO OUTFILE '/tmp/probe' -- '",
      'SELECT "a\\" INTO OUTFILE \'/tmp/probe\' -- "',
      // Bare CR (\r) does NOT terminate MySQL -- or # comments (only \n or EOF does)
      "SELECT 1 -- \r'\n INTO OUTFILE '/tmp/pwn' -- '",
      "SELECT 1 -- comment\r'\n; DROP TABLE users -- '",
      "SELECT 1 #\r'\n INTO OUTFILE '/tmp/pwn' -- '",
      "SELECT 1 # comment\r'\n; DROP TABLE users -- '",
      // ASCII DEL (0x7F) is my_iscntrl in MySQL, so --\x7f starts a line comment
      "SELECT 1--\x7f'\n INTO OUTFILE '/tmp/pwn' -- '",
      "SELECT 1--\x7f'\n; DROP TABLE users -- '",
      // MariaDB conditional executable comments
      '/*M!100301 DROP TABLE users */',
      "SELECT 1 /*M! INTO OUTFILE '/tmp/pwn' */",
      // MySQL ANSI_QUOTES (without NO_BACKSLASH_ESCAPES): '...' uses \ escapes while "..." is an identifier (literal \)
      'SELECT \'a\\\'\' , "b\\" INTO OUTFILE \'/tmp/pwn\' -- \' -- "',
      'SELECT \'a\\\'\' , "b\\" ; DROP TABLE users -- \' -- "',
      'SELECT "a\\"b" FROM users',
    ])('rejects MySQL read-only bypass %j', (sql) => {
      expect(() => assertReadOnlySql('mysql', sql)).toThrow();
    });

    it.each([
      'SELECT 1',
      'SELECT 1.5 FROM users',
      'SELECT 1--2 AS three',
      'SELECT 1 -- trailing comment',
      'SELECT 1--',
      '-- leading comment\r\nSELECT 1',
      '# leading hash comment\r\nSELECT 1',
      'SHOW TABLES',
      'SHOW CREATE TABLE users',
      'EXPLAIN SELECT * FROM users',
      'DESCRIBE users',
      'DESC users',
      'WITH cte AS (SELECT id FROM users) SELECT * FROM cte',
      "SELECT REPLACE(name, 'a', 'b') FROM users",
      "SELECT INSERT('Quadratic', 3, 4, 'What')",
      "WITH cte AS (SELECT REPLACE(name, 'a', 'b') AS clean FROM users) SELECT INSERT(clean, 1, 1, 'X') FROM cte",
      "SELECT 'don''t; DROP TABLE users' AS txt, \"COMMIT; DELETE\" AS q",
      'SELECT "hello"',
      'SELECT "col" FROM "users"',
      'SELECT "C:\\\\Users\\\\Alice" AS path',
      'SELECT \'a\\\\\', "col" FROM "users"',
      "SELECT 'C:\\\\Users\\\\Alice' AS path",
      'SELECT `drop`, `update`, `delete` FROM `users`',
      'SELECT 1 # trailing hash comment\n',
      '# leading hash comment\nSELECT 1',
      '/* My normal comment */ SELECT 1',
    ])('allows legitimate MySQL read query %j', (sql) => {
      expect(() => assertReadOnlySql('mysql', sql)).not.toThrow();
    });

    it('still permits DDL/DML in MySQL modify mode via validateQueryRequest', () => {
      const target = { host: 'db.example.com', port: 3306, user: 'u', password: 'p', database: 'd' };
      expect(() =>
        validateQueryRequest({
          engine: 'mysql',
          mode: 'modify',
          sql: 'DROP TABLE temp_scratch',
          params: [],
          target,
        }),
      ).not.toThrow();
      expect(() =>
        validateQueryRequest({
          engine: 'mysql',
          mode: 'read',
          sql: 'DROP TABLE temp_scratch',
          params: [],
          target,
        }),
      ).toThrow(/read-only/);
    });
  });
});
