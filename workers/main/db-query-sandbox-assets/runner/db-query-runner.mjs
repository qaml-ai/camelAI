/**
 * db-query runner — shipped from the worker, executed once per query/export.
 *
 * This whole file is embedded in the worker and piped into `node
 * --input-type=module` over stdin by db-query-service.ts (a single stateless
 * exec — no file is written). It is NOT baked into the image, so changing how
 * we query is a worker-only change — no image rebuild. Only the runtime (node),
 * the drivers (pg/pg-cursor/mysql2/tedious/@dsnp/parquetjs/socks, baked at
 * /opt/db-query-runner/node_modules), and cloudflared live in the image.
 *
 * This runner is the full replacement for the retired Go data-proxy
 * (project-runtime-service cmd/data-proxy) and mirrors its contract:
 *   - engines: postgres, mysql, mssql
 *   - mode "read": the query runs inside a transaction that is ALWAYS rolled
 *     back (safety net when callers cannot guarantee read-only credentials);
 *     mode "modify": plain execution returning rowsAffected.
 *   - op "query": point query, result as one JSON line on stdout, response
 *     size capped (maxResponseBytes) instead of row-capped when rowLimit is
 *     null.
 *   - op "export": bulk read-only extract streamed as a Snappy-compressed
 *     Apache Parquet file written DIRECTLY to the workspace's warehouse R2
 *     prefix via the sandbox SDK's credential-less bucket mount (the worker
 *     mounts it before the exec; DB_EXPORT_PATH points inside it). No size
 *     cap; the same column-typing rules as the Go encoder (unambiguous
 *     ints/floats/bools native, everything else UTF8 for DuckDB to CAST).
 *
 * Two consumers, deliberately:
 *   1. Piped into `node --input-type=module` inside the container — the
 *      DB_QUERY_REQUEST env var selects query vs export dispatch.
 *   2. vitest (`tests/db-query-runner-guard.test.ts`) imports the pure
 *      guard/validate/typing functions below. Nothing runs there (no
 *      DB_QUERY_REQUEST env), and the DB drivers are imported *dynamically*
 *      inside the engine functions, so importing this module never resolves
 *      pg/mysql2/tedious.
 *
 * Inputs (env, set by db-query-service.ts on the exec — never baked):
 *   DB_QUERY_REQUEST                 JSON of the validated query request
 *   DB_EGRESS_RELAY_SOCKS_USERNAME   gost SOCKS auth (absent = direct dial)
 *   DB_EGRESS_RELAY_SOCKS_PASSWORD
 *   DB_RELAY_LOCAL_PORT              local port of the cloudflared access-tcp forwarder
 *   DB_EXPORT_PATH                   op "export": file path inside the mounted R2 prefix
 *
 * Transport: the hostname is resolved HERE and only a vetted public IP literal
 * is handed to the SOCKS relay (see the guard section); TLS to the database
 * still verifies against the original hostname via `servername`.
 */

// ===========================================================================
// Pure guard / validation (no imports — safe to import from tests)
// ===========================================================================

/** IPv4 ranges that must never be relay CONNECT targets. */
export const BLOCKED_IPV4_CIDRS = [
  "0.0.0.0/8", // "this network"
  "10.0.0.0/8", // private (includes the relay VM's Azure VNet)
  "100.64.0.0/10", // CGNAT
  "127.0.0.0/8", // loopback
  "169.254.0.0/16", // link-local, includes Azure IMDS 169.254.169.254
  "172.16.0.0/12", // private
  "192.0.0.0/24", // IETF protocol assignments
  "192.0.2.0/24", // documentation
  "192.168.0.0/16", // private
  "198.18.0.0/15", // benchmarking
  "198.51.100.0/24", // documentation
  "203.0.113.0/24", // documentation
  "224.0.0.0/4", // multicast
  "240.0.0.0/4", // reserved + broadcast
];

/** Hostnames/suffixes rejected before DNS resolution is even attempted. */
export const BLOCKED_HOSTNAME_SUFFIXES = [
  "localhost",
  ".localhost",
  ".local",
  ".internal",
];

function parseIpv4(text) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return null;
  let value = 0;
  for (let index = 1; index <= 4; index += 1) {
    const group = match[index];
    // Reject leading-zero octets ("012", "0177"): we read them as decimal, but
    // resolvers/SOCKS commonly read them as OCTAL (012 → 10, 0177 → 127), so a
    // padded literal could vet as public here yet dial a private/loopback host.
    // Refusing them (→ "not an IP" → blocked) closes that SSRF-guard bypass.
    if (group.length > 1 && group[0] === "0") return null;
    const octet = Number(group);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function ipv4InCidr(value, cidr) {
  const [base, bitsText] = cidr.split("/");
  const bits = Number(bitsText);
  const baseValue = parseIpv4(base);
  const mask = bits === 0 ? 0 : (-1 << (32 - bits)) >>> 0;
  return ((value & mask) >>> 0) === ((baseValue & mask) >>> 0);
}

/**
 * Expand an IPv6 string into an array of eight 16-bit words, or null if it
 * does not parse. Handles `::` compression and a trailing embedded IPv4
 * (`::ffff:192.0.2.1`).
 */
export function parseIpv6(text) {
  let body = text;
  // Zone index (fe80::1%eth0) — strip; the zone never changes range class.
  const zone = body.indexOf("%");
  if (zone !== -1) body = body.slice(0, zone);
  if (body.includes(":::")) return null;

  // Embedded IPv4 tail.
  let tailWords = [];
  const lastColon = body.lastIndexOf(":");
  if (lastColon !== -1 && body.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(body.slice(lastColon + 1));
    if (v4 === null) return null;
    tailWords = [Math.floor(v4 / 65536), v4 % 65536];
    body = body.slice(0, lastColon + 1); // keep the colon: "::ffff:" stays valid
  }

  const doubleIndex = body.indexOf("::");
  if (doubleIndex !== body.lastIndexOf("::")) return null;

  const parseGroups = (part) => {
    if (part === "") return [];
    const groups = [];
    for (const piece of part.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
      groups.push(Number.parseInt(piece, 16));
    }
    return groups;
  };

  let words;
  if (doubleIndex === -1) {
    const groups = parseGroups(body);
    if (!groups) return null;
    words = [...groups, ...tailWords];
    if (words.length !== 8) return null;
  } else {
    const head = parseGroups(body.slice(0, doubleIndex));
    const tail = parseGroups(body.slice(doubleIndex + 2).replace(/:$/, ""));
    if (!head || !tail) return null;
    const filled = [...tail, ...tailWords];
    if (head.length + filled.length > 7) return null;
    words = [...head, ...Array.from({ length: 8 - head.length - filled.length }, () => 0), ...filled];
  }
  return words;
}

function blockedIpv6Reason(words) {
  const isAllZero = words.every((word) => word === 0);
  if (isAllZero) return "unspecified address";
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return "loopback address";
  // v4-mapped / v4-compatible (::ffff:a.b.c.d and ::a.b.c.d): apply IPv4 policy.
  if (words.slice(0, 5).every((word) => word === 0) && (words[5] === 0xffff || words[5] === 0)) {
    const v4 = words[6] * 65536 + words[7];
    const blocked = BLOCKED_IPV4_CIDRS.find((cidr) => ipv4InCidr(v4, cidr));
    if (blocked) return `maps to blocked IPv4 range ${blocked}`;
    return words[5] === 0xffff ? null : "IPv4-compatible IPv6 address";
  }
  const top = words[0];
  if ((top & 0xfe00) === 0xfc00) return "unique-local range fc00::/7";
  if ((top & 0xffc0) === 0xfe80) return "link-local range fe80::/10";
  if ((top & 0xff00) === 0xff00) return "multicast range ff00::/8";
  if (top === 0x2001 && words[1] === 0x0db8) return "documentation range 2001:db8::/32";
  return null;
}

/**
 * Why `address` may not be a relay CONNECT target, or null if it is a public
 * unicast IP. Non-IP input is rejected (the runner resolves names first).
 */
export function blockedAddressReason(address) {
  if (typeof address !== "string" || !address.trim()) return "empty address";
  const text = address.trim();
  const v4 = parseIpv4(text);
  if (v4 !== null) {
    const blocked = BLOCKED_IPV4_CIDRS.find((cidr) => ipv4InCidr(v4, cidr));
    return blocked ? `blocked IPv4 range ${blocked}` : null;
  }
  if (text.includes(":")) {
    const words = parseIpv6(text);
    if (!words) return "unparseable IPv6 address";
    return blockedIpv6Reason(words);
  }
  return "not an IP address";
}

/** True when `address` is a public unicast IP the relay may CONNECT to. */
export function isPublicIpAddress(address) {
  return blockedAddressReason(address) === null;
}

/** Throws (with the range that matched) unless the address is public. */
export function assertPublicAddress(address) {
  const reason = blockedAddressReason(address);
  if (reason) {
    throw new Error(`Refusing to relay to ${address}: ${reason}`);
  }
}

/**
 * Why `hostname` must not even be resolved, or null if resolution may
 * proceed. Pre-resolution backstop; the resolved IPs still go through
 * assertPublicAddress.
 */
export function blockedHostnameReason(hostname) {
  if (typeof hostname !== "string" || !hostname.trim()) return "empty hostname";
  const name = hostname.trim().toLowerCase().replace(/\.$/, "");
  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (suffix.startsWith(".") ? name.endsWith(suffix) : name === suffix) {
      return `hostname matches blocked suffix "${suffix}"`;
    }
  }
  if (name === "metadata.google.internal" || name === "metadata") return "metadata hostname";
  return null;
}

export const SUPPORTED_ENGINES = ["postgres", "mysql", "mssql"];
export const QUERY_MODES = ["read", "modify"];
export const DEFAULT_ROW_LIMIT = 1_000;
export const MAX_ROW_LIMIT = 10_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
// Initial socket establishment precedes the query timer. Keep this bound in
// sync with DB_QUERY_SOCKET_CONNECT_TIMEOUT_MS in db-query-service.ts.
export const SOCKET_CONNECT_TIMEOUT_MS = 20_000;
export const MAX_QUERY_TIMEOUT_MS = 120_000;
// Bulk exports stream to R2 and can legitimately spend longer in a remote
// GROUP BY than inline queries. Keep this in sync with db-query-compat.ts and
// db-query-service.ts: the Worker assigns 300s to export requests, while the
// Python helper's 330s is only the outer HTTP transport wait.
export const MAX_EXPORT_TIMEOUT_MS = 300_000;
// Backward-compatible aggregate bound for callers/tests that imported the old
// single maximum. Request validation below still keeps inline queries at 120s.
export const MAX_TIMEOUT_MS = MAX_EXPORT_TIMEOUT_MS;
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
// "prefer" (mysql semantics): try TLS, fall back to plaintext when the server
// doesn't support it — the parity mode for go-sql-driver's default "preferred".
const SSL_MODES = ["disable", "require", "verify-ca", "verify-full", "prefer"];

function fail(message) {
  const error = new Error(message);
  error.status = 400;
  throw error;
}

// ===========================================================================
// Read-only SQL lexer & statement guard
// ===========================================================================

const POSTGRES_DISALLOWED_LEADING_KEYWORDS = new Set([
  "BEGIN",
  "CALL",
  "COMMIT",
  "COPY",
  "DEALLOCATE",
  "DISCARD",
  "DO",
  "END",
  "EXECUTE",
  "LISTEN",
  "LOCK",
  "NOTIFY",
  "PREPARE",
  "RELEASE",
  "RESET",
  "ROLLBACK",
  "SAVEPOINT",
  "SET",
  "START",
  "VACUUM",
]);

const MYSQL_ALLOWED_LEADING_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "SHOW",
  "EXPLAIN",
  "DESCRIBE",
  "DESC",
]);

const MYSQL_FORBIDDEN_KEYWORDS = new Set([
  "ALTER",
  "CALL",
  "COMMIT",
  "CREATE",
  "DELETE",
  "DO",
  "DROP",
  "EXECUTE",
  "GRANT",
  "HANDLER",
  "INSERT",
  "LOAD",
  "LOCK",
  "PREPARE",
  "RENAME",
  "REPLACE",
  "REVOKE",
  "ROLLBACK",
  "SET",
  "TRUNCATE",
  "UNLOCK",
  "UPDATE",
]);

const MSSQL_ALLOWED_LEADING_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "SHOW",
]);

const MSSQL_FORBIDDEN_KEYWORDS = new Set([
  "ALTER",
  "BACKUP",
  "BEGIN",
  "BULK",
  "COMMIT",
  "CREATE",
  "DBCC",
  "DECLARE",
  "DELETE",
  "DENY",
  "DROP",
  "EXEC",
  "EXECUTE",
  "GRANT",
  "INSERT",
  "INTO",
  "KILL",
  "MERGE",
  "OPENDATASOURCE",
  "OPENQUERY",
  "OPENROWSET",
  "RECONFIGURE",
  "RESTORE",
  "REVOKE",
  "ROLLBACK",
  "SAVE",
  "SET",
  "SHUTDOWN",
  "TRUNCATE",
  "UPDATE",
  "UPDATETEXT",
  "USE",
  "WAITFOR",
  "WRITETEXT",
]);

const MSSQL_NEVER_EXEMPT_KEYWORDS = new Set([
  "ALTER",
  "BEGIN",
  "BULK",
  "COMMIT",
  "CREATE",
  "DBCC",
  "DECLARE",
  "DELETE",
  "DENY",
  "DROP",
  "EXEC",
  "EXECUTE",
  "GRANT",
  "INSERT",
  "MERGE",
  "REVOKE",
  "ROLLBACK",
  "SAVE",
  "SET",
  "TRUNCATE",
  "UPDATE",
  "UPDATETEXT",
  "USE",
  "WRITETEXT",
]);

/**
 * Lex SQL into structural tokens while properly stripping line comments (`--`),
 * nested block comments (`/* ... *\/`), string literals (`'...'`, `N'...'`,
 * Postgres `E'...'` and `$tag$...$tag$`), and quoted identifiers (`"..."`,
 * MSSQL `[...]`).
 *
 * @param {string} sql
 * @param {"postgres" | "mssql" | "mysql"} dialect
 * @param {{ backslashEscapes?: boolean; doubleQuoteBackslashEscapes?: boolean }} [options]
 */
export function tokenizeSql(sql, dialect = "mssql", options = {}) {
  const mysqlBackslashEscapes = options.backslashEscapes !== false;
  const mysqlDoubleQuoteBackslashEscapes =
    options.doubleQuoteBackslashEscapes !== undefined
      ? options.doubleQuoteBackslashEscapes
      : mysqlBackslashEscapes;
  const tokens = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Line comment: -- ... (and `# ...` in MySQL).
    // In MySQL, `--` starts a comment ONLY when followed by whitespace,
    // a control character (<= 0x20 or 0x7F DEL), or end-of-input; otherwise
    // `--` is subtraction + unary minus (e.g. `SELECT 1--2 INTO OUTFILE ...`).
    // MySQL line comments terminate ONLY at `\n` (0x0A) or EOF, NEVER bare `\r`.
    const nextCode = i + 2 < len ? sql.charCodeAt(i + 2) : -1;
    const isDashLineComment =
      ch === "-" &&
      sql[i + 1] === "-" &&
      (dialect !== "mysql" || i + 2 >= len || nextCode <= 0x20 || nextCode === 0x7f);
    if (isDashLineComment || (dialect === "mysql" && ch === "#")) {
      i += ch === "#" ? 1 : 2;
      if (dialect === "mysql") {
        while (i < len && sql[i] !== "\n") i += 1;
        if (i < len) i += 1;
      } else {
        while (i < len && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
        if (sql[i] === "\r" && sql[i + 1] === "\n") {
          i += 2;
        } else if (i < len) {
          i += 1;
        }
      }
      continue;
    }

    // Block comment (nested in Postgres and T-SQL; non-nested in MySQL; reject MySQL/MariaDB /*! ... */ / /*M! ... */): /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      if (
        dialect === "mysql" &&
        (sql[i + 2] === "!" || (sql[i + 2] === "M" && sql[i + 3] === "!"))
      ) {
        return { ok: false, error: "MySQL conditional comments (/*! ... */) are not allowed in read-only mode." };
      }
      const allowNested = dialect === "postgres" || dialect === "mssql";
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (allowNested && sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth !== 0) {
        return { ok: false, error: "Unterminated block comment in SQL." };
      }
      continue;
    }

    // PostgreSQL dollar-quoted string literal: $$...$$ or $tag$...$tag$
    if (dialect === "postgres" && ch === "$") {
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (match) {
        const start = i;
        const tag = match[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        if (closeIdx === -1) {
          return { ok: false, error: "Unterminated dollar-quoted string in SQL." };
        }
        i = closeIdx + tag.length;
        tokens.push({ type: "string", start, end: i });
        continue;
      }
    }

    // Single-quoted string literal, including MSSQL N'...' and Postgres E'...'
    const isPrefixedString =
      ((dialect === "mssql" && (ch === "N" || ch === "n")) ||
        (dialect === "postgres" && (ch === "E" || ch === "e" || ch === "B" || ch === "b" || ch === "X" || ch === "x"))) &&
      sql[i + 1] === "'";
    if (ch === "'" || isPrefixedString) {
      const start = i;
      const allowBackslashEscape =
        (dialect === "mysql" && mysqlBackslashEscapes) ||
        (dialect === "postgres" && (ch === "E" || ch === "e") && sql[i + 1] === "'");
      i += isPrefixedString ? 2 : 1;
      let closed = false;
      while (i < len) {
        if (allowBackslashEscape && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: "Unterminated string literal in SQL." };
      }
      tokens.push({ type: "string", start, end: i });
      continue;
    }

    // Double-quoted identifier (or string in MySQL): "..." (with "" escaping, and \" in MySQL non-ANSI_QUOTES mode)
    if (ch === '"') {
      const start = i;
      const allowBackslashEscape = dialect === "mysql" && mysqlDoubleQuoteBackslashEscapes;
      i += 1;
      let closed = false;
      while (i < len) {
        if (allowBackslashEscape && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: "Unterminated quoted identifier in SQL." };
      }
      tokens.push({ type: "quoted", start, end: i });
      continue;
    }

    // MySQL backtick-quoted identifier: `...` (with `` escaping)
    if (dialect === "mysql" && ch === "`") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === "`") {
          if (sql[i + 1] === "`") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: "Unterminated backtick identifier in SQL." };
      }
      tokens.push({ type: "quoted", start, end: i });
      continue;
    }

    // MSSQL bracketed identifier: [...] (with ]] escaping)
    if (dialect === "mssql" && ch === "[") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === "]") {
          if (sql[i + 1] === "]") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { ok: false, error: "Unterminated bracketed identifier in SQL." };
      }
      tokens.push({ type: "quoted", start, end: i });
      continue;
    }

    if (ch === ";") {
      tokens.push({ type: "semicolon", start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen", start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen", start: i, end: i + 1 });
      i += 1;
      continue;
    }
    // Leading-decimal numeric literal (e.g. `.5`, `.5e-2`)
    if (ch === "." && i + 1 < len && /[0-9]/.test(sql[i + 1])) {
      const start = i;
      i += 1;
      while (i < len && /[0-9]/.test(sql[i])) i += 1;
      if (
        (sql[i] === "e" || sql[i] === "E") &&
        ((i + 1 < len && /[0-9]/.test(sql[i + 1])) ||
          ((sql[i + 1] === "+" || sql[i + 1] === "-") && i + 2 < len && /[0-9]/.test(sql[i + 2])))
      ) {
        i += 1;
        if (sql[i] === "+" || sql[i] === "-") i += 1;
        while (i < len && /[0-9]/.test(sql[i])) i += 1;
      }
      tokens.push({ type: "number", start, end: i });
      continue;
    }
    if (ch === ".") {
      tokens.push({ type: "dot", start: i, end: i + 1 });
      i += 1;
      continue;
    }

    // Unquoted keyword or identifier
    if (/[A-Za-z_@#]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_@#$]/.test(sql[i])) i += 1;
      const value = sql.slice(start, i);
      tokens.push({ type: "word", value, upper: value.toUpperCase(), start, end: i });
      continue;
    }

    // Numeric literals (hex, integer, decimal including trailing dot like `1.`, scientific notation)
    if (/[0-9]/.test(ch)) {
      const start = i;
      if (ch === "0" && (sql[i + 1] === "x" || sql[i + 1] === "X")) {
        i += 2;
        while (i < len && /[0-9A-Fa-f]/.test(sql[i])) i += 1;
      } else {
        i += 1;
        while (i < len && /[0-9]/.test(sql[i])) i += 1;
        if (sql[i] === ".") {
          i += 1;
          while (i < len && /[0-9]/.test(sql[i])) i += 1;
        }
        if (
          (sql[i] === "e" || sql[i] === "E") &&
          ((i + 1 < len && /[0-9]/.test(sql[i + 1])) ||
            ((sql[i + 1] === "+" || sql[i + 1] === "-") && i + 2 < len && /[0-9]/.test(sql[i + 2])))
        ) {
          i += 1;
          if (sql[i] === "+" || sql[i] === "-") i += 1;
          while (i < len && /[0-9]/.test(sql[i])) i += 1;
        }
      }
      tokens.push({ type: "number", start, end: i });
      continue;
    }

    tokens.push({ type: "other", value: ch, start: i, end: i + 1 });
    i += 1;
  }

  return { ok: true, tokens };
}

/**
 * Validate that a read-only SQL statement cannot escape the read-only
 * transaction wrapper via stacked queries, transaction control, or write/exec
 * statements. Throws Error{status:400} on violation.
 */
export function assertReadOnlySql(engine, sql) {
  if (engine !== "postgres" && engine !== "mssql" && engine !== "mysql") return;
  if (engine === "mysql") {
    // Validate under all MySQL quoting sql_modes without mutating pooled
    // session state:
    // 1. Default (backslash escapes in both '...' and "...")
    // 2. NO_BACKSLASH_ESCAPES (no backslash escapes in '...' or "...")
    // 3. ANSI_QUOTES without NO_BACKSLASH_ESCAPES (backslash escapes in '...',
    //    while "..." is a quoted identifier where backslashes are literal).
    assertReadOnlySqlPass(engine, sql, {
      backslashEscapes: true,
      doubleQuoteBackslashEscapes: true,
    });
    if (sql.includes("\\")) {
      assertReadOnlySqlPass(engine, sql, {
        backslashEscapes: false,
        doubleQuoteBackslashEscapes: false,
      });
      if (sql.includes('"')) {
        assertReadOnlySqlPass(engine, sql, {
          backslashEscapes: true,
          doubleQuoteBackslashEscapes: false,
        });
      }
    }
    return;
  }
  assertReadOnlySqlPass(engine, sql);
}

function assertReadOnlySqlPass(engine, sql, tokenizeOptions) {
  const lexed = tokenizeSql(sql, engine, tokenizeOptions);
  if (!lexed.ok) fail(lexed.error);

  const tokens = lexed.tokens;
  if (tokens.length === 0) {
    fail("sql must contain a statement");
  }

  // Determine allowed slice after an optional single trailing semicolon
  // (and for T-SQL, an optional single leading `;` immediately before `WITH`).
  let startIndex = 0;
  let endIndex = tokens.length;
  if (engine === "mssql" && tokens[0].type === "semicolon" && tokens[1]?.type === "word" && tokens[1].upper === "WITH") {
    startIndex = 1;
  }
  if (endIndex > startIndex && tokens[endIndex - 1].type === "semicolon") {
    endIndex -= 1;
  }

  const body = tokens.slice(startIndex, endIndex);
  if (body.length === 0) {
    fail("sql must contain a statement");
  }

  // Reject any remaining semicolon (multiple statements).
  if (body.some((token) => token.type === "semicolon")) {
    fail("Multiple SQL statements are not allowed in read-only mode.");
  }

  // Locate leading keyword (skipping outer parentheses, e.g. `(SELECT 1)`).
  let leadIndex = 0;
  while (leadIndex < body.length && body[leadIndex].type === "lparen") {
    leadIndex += 1;
  }
  const lead = body[leadIndex];
  if (!lead || lead.type !== "word") {
    fail("Read-only mode requires a valid read query.");
  }

  if (engine === "postgres") {
    if (POSTGRES_DISALLOWED_LEADING_KEYWORDS.has(lead.upper)) {
      fail(`Statement "${lead.upper}" is not allowed in read-only mode.`);
    }
    return;
  }

  if (engine === "mysql") {
    if (!MYSQL_ALLOWED_LEADING_KEYWORDS.has(lead.upper)) {
      fail(`Statement "${lead.upper}" is not allowed in MySQL read-only mode. Only SELECT, WITH, SHOW, EXPLAIN, and DESCRIBE queries are permitted.`);
    }

    for (let idx = 0; idx < body.length; idx += 1) {
      const token = body[idx];
      if (token.type !== "word") continue;

      // Block `INTO OUTFILE` / `INTO DUMPFILE` file-write clauses.
      if (token.upper === "INTO") {
        const next = body[idx + 1];
        if (next?.type === "word" && (next.upper === "OUTFILE" || next.upper === "DUMPFILE")) {
          fail(`Clause "INTO ${next.upper}" is not allowed in MySQL read-only mode.`);
        }
      }

      // Allow `SHOW CREATE TABLE/VIEW/...` read-only metadata queries.
      if (token.upper === "CREATE" && lead.upper === "SHOW" && idx === leadIndex + 1) {
        continue;
      }

      // Allow MySQL's `REPLACE(...)` and `INSERT(...)` string functions inside
      // already-validated read statements (DML INSERT/REPLACE never take `(` immediately).
      if (
        (token.upper === "REPLACE" || token.upper === "INSERT") &&
        body[idx + 1]?.type === "lparen"
      ) {
        continue;
      }

      if (MYSQL_FORBIDDEN_KEYWORDS.has(token.upper)) {
        fail(`Keyword "${token.upper}" is not allowed in MySQL read-only mode.`);
      }
    }
    return;
  }

  // MSSQL: T-SQL allows statement chaining without semicolons AND CTE-attached
  // DML (`WITH cte AS (...) DELETE FROM ...`), so validate both the leading
  // keyword and every unquoted keyword in the batch.
  if (!MSSQL_ALLOWED_LEADING_KEYWORDS.has(lead.upper)) {
    fail(`Statement "${lead.upper}" is not allowed in MSSQL read-only mode. Only SELECT, WITH ... SELECT, and SHOW queries are permitted.`);
  }

  for (let idx = 0; idx < body.length; idx += 1) {
    const token = body[idx];
    if (token.type !== "word") continue;

    // System execution procedures must be blocked even when schema-qualified
    // (e.g. `sys.sp_executesql`, `master..xp_cmdshell`).
    if (token.upper === "SP_EXECUTESQL" || token.upper.startsWith("XP_")) {
      fail(`Procedure "${token.value}" is not allowed in MSSQL read-only mode.`);
    }

    // Qualified column/table references immediately after `<ident>.` (zero
    // whitespace/comments around `.`) are identifiers, not SQL commands.
    // High-risk statement keywords are never exempted even after `.`.
    const prev = idx > 0 ? body[idx - 1] : null;
    const prevPrev = idx > 1 ? body[idx - 2] : null;
    const isAdjacentQualifiedIdentifier =
      prev !== null &&
      prev.type === "dot" &&
      prev.end === token.start &&
      prevPrev !== null &&
      (prevPrev.type === "word" || prevPrev.type === "quoted") &&
      prevPrev.end === prev.start;
    if (
      isAdjacentQualifiedIdentifier &&
      !MSSQL_NEVER_EXEMPT_KEYWORDS.has(token.upper)
    ) {
      continue;
    }

    if (MSSQL_FORBIDDEN_KEYWORDS.has(token.upper)) {
      fail(`Keyword "${token.upper}" is not allowed in MSSQL read-only mode.`);
    }
  }
}

/**
 * Validate and normalize a query/export request. Throws Error{status:400}
 * with a caller-safe message on any shape problem. The worker validates too,
 * but this stays the authoritative gate since it runs next to the actual dial.
 */
export function validateQueryRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("request body must be an object");
  const { engine, target, sql } = body;
  if (!SUPPORTED_ENGINES.includes(engine)) fail(`engine must be one of: ${SUPPORTED_ENGINES.join(", ")}`);
  const op = body.op ?? "query";
  if (op !== "query" && op !== "export") fail('op must be "query" or "export"');
  const mode = body.mode ?? "read";
  if (!QUERY_MODES.includes(mode)) fail(`mode must be one of: ${QUERY_MODES.join(", ")}`);
  if (op === "export" && mode !== "read") fail("export is always read-only");
  if (typeof sql !== "string" || !sql.trim()) fail("sql must be a non-empty string");
  if (mode === "read") {
    assertReadOnlySql(engine, sql);
  }
  if (!target || typeof target !== "object" || Array.isArray(target)) fail("target must be an object");
  if (typeof target.host !== "string" || !target.host.trim()) fail("target.host must be a non-empty string");
  const port = target.port;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) fail("target.port must be an integer in 1-65535");
  if (typeof target.user !== "string" || !target.user) fail("target.user must be a non-empty string");
  if (typeof target.password !== "string") fail("target.password must be a string");
  // mysql allows connecting without selecting a database (Go parity); the
  // other engines require one (the worker compat layer supplies the legacy
  // defaults: postgres → "postgres", mssql → "master").
  if (typeof target.database !== "string" || (!target.database && engine !== "mysql")) {
    fail("target.database must be a non-empty string");
  }
  const sslMode = target.sslMode ?? "require";
  if (!SSL_MODES.includes(sslMode)) fail(`target.sslMode must be one of: ${SSL_MODES.join(", ")}`);
  if (target.charset !== undefined && (typeof target.charset !== "string" || !/^[a-zA-Z0-9_]+$/.test(target.charset))) {
    fail("target.charset must be an identifier string");
  }

  // rowLimit: undefined → default; null → uncapped (the byte cap below still
  // bounds the response). Only meaningful for op "query" in read mode.
  let rowLimit = body.rowLimit === undefined ? DEFAULT_ROW_LIMIT : body.rowLimit;
  if (rowLimit !== null && (!Number.isInteger(rowLimit) || rowLimit < 1 || rowLimit > MAX_ROW_LIMIT)) {
    fail(`rowLimit must be null (uncapped) or an integer in 1-${MAX_ROW_LIMIT}`);
  }
  const maxTimeoutMs = op === "export" ? MAX_EXPORT_TIMEOUT_MS : MAX_QUERY_TIMEOUT_MS;
  const timeoutMs = body.timeoutMs ?? (op === "export" ? MAX_EXPORT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > maxTimeoutMs) {
    fail(`timeoutMs must be an integer in 1000-${maxTimeoutMs}`);
  }
  const maxResponseBytes = body.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > MAX_MAX_RESPONSE_BYTES) {
    fail(`maxResponseBytes must be an integer in 1-${MAX_MAX_RESPONSE_BYTES}`);
  }

  // Params: positional array for postgres/mysql, named map for mssql (legacy
  // data-proxy contract).
  let params;
  if (engine === "mssql") {
    const raw = body.params ?? {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("params must be an object of named parameters for mssql");
    params = {};
    for (const [key, value] of Object.entries(raw)) {
      const name = String(key).trim().replace(/^@/, "");
      if (!name) continue;
      params[name] = value;
    }
  } else {
    params = body.params ?? [];
    if (!Array.isArray(params)) fail("params must be an array");
  }

  return {
    op,
    engine,
    mode,
    sql,
    params,
    rowLimit,
    timeoutMs,
    maxResponseBytes,
    target: {
      host: target.host.trim(),
      port,
      user: target.user,
      password: target.password,
      database: target.database,
      sslMode,
      charset: target.charset,
    },
  };
}

// ===========================================================================
// Parquet column typing (pure — mirrors the Go encoder's rules)
// ===========================================================================
//
// Only promote to a native numeric/bool type when the driver's column type is
// unambiguous; everything else — DECIMAL/NUMERIC/MONEY (precision), BIT
// (ambiguous across engines), dates/timestamps/uuid/json/blob — is stored as
// a UTF8 string for DuckDB to CAST as needed.

export const PARQUET_KIND = { STRING: "UTF8", INT64: "INT64", DOUBLE: "DOUBLE", BOOL: "BOOLEAN" };

/** Postgres type OID → parquet kind (pg's field.dataTypeID). */
export function parquetKindForPostgres(dataTypeID) {
  switch (dataTypeID) {
    case 21: // int2
    case 23: // int4
    case 20: // int8
    case 26: // oid
      return PARQUET_KIND.INT64;
    case 700: // float4
    case 701: // float8
      return PARQUET_KIND.DOUBLE;
    case 16: // bool
      return PARQUET_KIND.BOOL;
    default: // numeric(1700), text, timestamps, json, uuid, bytea, ...
      return PARQUET_KIND.STRING;
  }
}

/** MySQL column type code + flags → parquet kind (mysql2's field.type/flags). */
export function parquetKindForMysql(type, flags) {
  const UNSIGNED = 32;
  switch (type) {
    case 8: // LONGLONG (BIGINT) — unsigned can exceed int64; keep as string.
      return (flags & UNSIGNED) !== 0 ? PARQUET_KIND.STRING : PARQUET_KIND.INT64;
    case 1: // TINY
    case 2: // SHORT
    case 3: // LONG
    case 9: // INT24
    case 13: // YEAR
      return PARQUET_KIND.INT64;
    case 4: // FLOAT
    case 5: // DOUBLE
      return PARQUET_KIND.DOUBLE;
    default: // DECIMAL(0/246), BIT(16), dates, strings, blobs, json, ...
      return PARQUET_KIND.STRING;
  }
}

/** tedious column metadata type name → parquet kind. */
export function parquetKindForMssql(typeName) {
  switch (String(typeName ?? "")) {
    case "Int":
    case "IntN":
    case "BigInt":
    case "SmallInt":
    case "TinyInt":
      return PARQUET_KIND.INT64;
    case "Float":
    case "FloatN":
    case "Real":
      return PARQUET_KIND.DOUBLE;
    default: // Bit (Go parity: BIT stays string), Decimal, Money, dates, ...
      return PARQUET_KIND.STRING;
  }
}

/** Coerce a driver value to the parquet kind (Go toInt64/toFloat64/toStringValue parity). */
export function parquetValueFor(kind, raw) {
  if (raw === null || raw === undefined) return null;
  switch (kind) {
    case PARQUET_KIND.INT64: {
      if (typeof raw === "bigint") return raw;
      if (typeof raw === "number") return Math.trunc(raw);
      if (typeof raw === "boolean") return raw ? 1 : 0;
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      try {
        return BigInt(text.trim());
      } catch {
        const parsed = Number.parseFloat(text);
        if (Number.isFinite(parsed)) return Math.trunc(parsed);
        throw new Error(`export: cannot convert ${typeof raw} to int64`);
      }
    }
    case PARQUET_KIND.DOUBLE: {
      const parsed = typeof raw === "number" ? raw : Number.parseFloat(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
      if (!Number.isFinite(parsed) && typeof raw !== "number") throw new Error(`export: cannot convert ${typeof raw} to float64`);
      return parsed;
    }
    case PARQUET_KIND.BOOL: {
      if (typeof raw === "boolean") return raw;
      if (typeof raw === "number" || typeof raw === "bigint") return raw !== 0 && raw !== 0n;
      const text = (Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw)).trim().toLowerCase();
      if (["1", "true", "t", "yes", "y"].includes(text)) return true;
      if (["0", "false", "f", "no", "n", ""].includes(text)) return false;
      throw new Error(`export: cannot convert ${typeof raw} to bool`);
    }
    default: {
      if (Buffer.isBuffer(raw)) return raw.toString("utf8");
      if (raw instanceof Date) return raw.toISOString();
      if (typeof raw === "object") return JSON.stringify(raw);
      return String(raw);
    }
  }
}

// ===========================================================================
// Query execution (dynamic driver imports — only pulled in when dispatched)
// ===========================================================================

/** null when host is not an IP literal; the literal when it is public. Throws when blocked. */
function assertPublicOrNull(host) {
  if (!/^[0-9.]+$/.test(host) && !host.includes(":")) return null;
  assertPublicAddress(host);
  return host;
}

/**
 * Resolve + vet the target host, then open a TCP socket to it. The SSRF guard
 * runs in BOTH modes; only the transport differs:
 *   - relay mode (relay != null): SOCKS-CONNECT through the static-IP egress
 *     relay, so the database sees the VM's IP.
 *   - direct mode (relay == null): dial the vetted IP straight from the
 *     container, so the database sees whatever IP the Cloudflare container
 *     uses. This is the opt-out when no relay is configured.
 * Either way the returned socket is a plain TCP stream; the driver negotiates
 * TLS over it (verified against the original hostname via `servername`).
 */
async function openSocket(target, timeoutMs, relay) {
  // Non-literal specifiers: the drivers are baked in the container, not deps of
  // this repo, so the worker/test bundler must NOT try to statically resolve
  // them. Node resolves them at runtime against /opt/db-query-runner.
  const { lookup } = await import("node:dns/promises");

  const hostnameProblem = blockedHostnameReason(target.host);
  if (hostnameProblem) {
    throw Object.assign(new Error(`Refusing target host "${target.host}": ${hostnameProblem}`), { status: 400 });
  }
  // Relay mode egresses from the VM's static IPv4 (SANDBOX_OUTBOUND_IP) — the
  // address customers allowlist. An IPv6 target would leave via the VM's v6 /
  // default egress instead (or fail on a v4-only VM), silently breaking that
  // contract, so on the relay path we resolve/accept ONLY IPv4. Direct mode has
  // no static-IP contract, so it keeps dual-stack resolution.
  const ipv4Only = relay !== null;
  let address = assertPublicOrNull(target.host);
  if (address !== null && ipv4Only && address.includes(":")) {
    throw Object.assign(
      new Error(`Refusing IPv6 target "${target.host}": the static-IP relay egresses IPv4 only`),
      { status: 400 },
    );
  }
  if (address === null) {
    const resolved = await lookup(target.host, { family: ipv4Only ? 4 : 0 });
    address = resolved.address;
    assertPublicAddress(address);
  }

  if (relay) {
    const { SocksClient } = await import(String("socks"));
    const { socket } = await SocksClient.createConnection({
      proxy: {
        host: "127.0.0.1",
        port: relay.localPort,
        type: 5,
        userId: relay.socksUsername,
        password: relay.socksPassword,
      },
      command: "connect",
      destination: { host: address, port: target.port },
      timeout: Math.min(timeoutMs, SOCKET_CONNECT_TIMEOUT_MS),
    });
    socket.setNoDelay(true);
    return socket;
  }

  // Direct mode: no relay configured — dial the vetted IP from the container.
  const net = await import("node:net");
  return await new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port: target.port });
    const onError = (error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(Math.min(timeoutMs, SOCKET_CONNECT_TIMEOUT_MS), () => onError(new Error(`Connect to ${target.host}:${target.port} timed out`)));
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.setTimeout(0);
      socket.removeListener("error", onError);
      socket.setNoDelay(true);
      resolve(socket);
    });
  });
}

function tlsOptions(target) {
  switch (target.sslMode) {
    case "disable":
      return undefined;
    case "verify-full":
      // Socket was dialed by IP; verify the cert against the original hostname.
      return { servername: target.host, rejectUnauthorized: true };
    case "verify-ca":
      // Chain verification without hostname verification (lib/pq parity).
      return { servername: target.host, rejectUnauthorized: true, checkServerIdentity: () => undefined };
    default: // "require", and the TLS attempt of "prefer"
      return { servername: target.host, rejectUnauthorized: false };
  }
}

function normalizeReadResult(rows, fields, rowLimit) {
  const truncated = rowLimit !== null && rows.length > rowLimit;
  return {
    rows: truncated ? rows.slice(0, rowLimit) : rows,
    fields: (fields ?? []).map((field) => ({ name: field.name })),
    rowCount: rows.length,
    truncated,
  };
}

function modifyResult(affected) {
  return { rows: [], fields: [], rowCount: 0, truncated: false, rowsAffected: [affected ?? 0] };
}

// --- postgres ---------------------------------------------------------------

async function connectPostgres(socket, request) {
  const pg = (await import(String("pg"))).default;
  const client = new pg.Client({
    host: request.target.host,
    port: request.target.port,
    user: request.target.user,
    password: request.target.password,
    database: request.target.database,
    ssl: tlsOptions(request.target),
    stream: () => socket,
    connectionTimeoutMillis: request.timeoutMs,
    query_timeout: request.timeoutMs,
  });
  await client.connect();
  return client;
}

/**
 * Execute a read-only PostgreSQL query with defense-in-depth:
 *   1. Validate single-statement read-only SQL client-side.
 *   2. Wrap in `BEGIN TRANSACTION READ ONLY` ... `ROLLBACK` without mutating
 *      session-level transaction characteristics (so transaction-pooling proxies
 *      like PgBouncer/Supavisor/Neon never inherit read-only state on backend
 *      connections).
 *   3. Force `queryMode: "extended"` so `node-pg` uses the Extended Query
 *      Protocol even when `values` is empty (`[]`), causing PostgreSQL's Parse
 *      phase to strictly reject stacked/multi-statement SQL (`42601`).
 */
export async function executePostgresReadQuery(client, request) {
  assertReadOnlySql("postgres", request.sql);
  await client.query("BEGIN TRANSACTION READ ONLY");
  try {
    const result = await client.query({
      text: request.sql,
      values: request.params,
      queryMode: "extended",
    });
    return normalizeReadResult(result.rows ?? [], result.fields, request.rowLimit);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

async function runPostgresQuery(socket, request, progress) {
  if (request.mode !== "modify") {
    assertReadOnlySql("postgres", request.sql);
  }
  const client = await connectPostgres(socket, request);
  progress.connectedAtMs = Date.now();
  try {
    if (request.mode === "modify") {
      const result = await client.query({ text: request.sql, values: request.params });
      return modifyResult(result.rowCount ?? 0);
    }
    return await executePostgresReadQuery(client, request);
  } finally {
    client.end().catch(() => socket.destroy());
  }
}

// --- mysql -------------------------------------------------------------------

/**
 * Start a read-only transaction, falling back to a plain transaction when the
 * server doesn't support START TRANSACTION READ ONLY (Go beginReadTransaction
 * parity) — either way the transaction is always rolled back.
 */
async function beginMysqlReadTransaction(query) {
  try {
    await query("START TRANSACTION READ ONLY");
  } catch {
    await query("START TRANSACTION");
  }
}

async function connectMysql(socket, request, plaintext = false) {
  const mysql = (await import(String("mysql2/promise"))).default;
  return mysql.createConnection({
    stream: socket,
    host: request.target.host,
    port: request.target.port,
    user: request.target.user,
    password: request.target.password,
    database: request.target.database || undefined,
    ssl: plaintext || request.target.sslMode === "disable" ? undefined : tlsOptions(request.target),
    charset: request.target.charset,
    connectTimeout: request.timeoutMs,
  });
}

/** True when the error means "server has no TLS" and sslMode prefer should retry plaintext. */
function mysqlTlsUnsupported(error) {
  const message = String(error?.message ?? "");
  return error?.code === "HANDSHAKE_NO_SSL_SUPPORT" || /does not support secure connection|SSL is required but the server/i.test(message);
}

async function runMysqlQuery(socket, request, relay, progress) {
  let connection;
  try {
    connection = await connectMysql(socket, request);
  } catch (error) {
    // "prefer": try TLS first, fall back to plaintext when the server lacks it
    // (go-sql-driver "preferred" parity). Needs a fresh socket — the first one
    // was consumed by the failed handshake.
    if (request.target.sslMode !== "prefer" || !mysqlTlsUnsupported(error)) throw error;
    socket = await openSocket(request.target, request.timeoutMs, relay);
    connection = await connectMysql(socket, request, true /* plaintext */);
  }
  progress.connectedAtMs = Date.now();
  try {
    if (request.mode === "modify") {
      const [result] = await connection.query({ sql: request.sql, values: request.params, timeout: request.timeoutMs });
      return modifyResult(Number(result?.affectedRows ?? 0));
    }
    assertReadOnlySql("mysql", request.sql);
    await beginMysqlReadTransaction((sql) => connection.query(sql));
    try {
      const [rows, fields] = await connection.query({ sql: request.sql, values: request.params, timeout: request.timeoutMs });
      const rowArray = Array.isArray(rows) ? rows : [];
      return normalizeReadResult(rowArray, fields, request.rowLimit);
    } finally {
      await connection.query("ROLLBACK").catch(() => {});
    }
  } finally {
    connection.end().catch(() => socket.destroy());
  }
}

// --- mssql (tedious) ----------------------------------------------------------

async function connectMssql(socket, request) {
  const { Connection } = (await import(String("tedious"))).default;
  const target = request.target;
  // encrypt/trust mapping: sslMode disable → no TLS; require → TLS without
  // verification (trustServerCertificate, the legacy default); verify-full →
  // full verification against the original hostname.
  const encrypt = target.sslMode !== "disable";
  const trustServerCertificate = target.sslMode !== "verify-full" && target.sslMode !== "verify-ca";
  const connection = new Connection({
    server: target.host, // used as TLS servername; never dialed (custom connector below)
    authentication: { type: "default", options: { userName: target.user, password: target.password } },
    options: {
      port: target.port,
      database: target.database,
      encrypt,
      trustServerCertificate,
      connector: async () => socket,
      connectTimeout: request.timeoutMs,
      requestTimeout: request.timeoutMs,
      rowCollectionOnRequestCompletion: false,
      useColumnNames: false,
      validateBulkLoadParameters: true,
    },
  });
  await new Promise((resolve, reject) => {
    connection.connect((error) => (error ? reject(error) : resolve()));
  });
  return connection;
}

function mssqlParamType(TYPES, value) {
  if (value === null || value === undefined) return TYPES.NVarChar;
  switch (typeof value) {
    case "boolean":
      return TYPES.Bit;
    case "bigint":
      return TYPES.BigInt;
    case "number":
      if (!Number.isInteger(value)) return TYPES.Float;
      return Math.abs(value) <= 2_147_483_647 ? TYPES.Int : TYPES.BigInt;
    default:
      return value instanceof Date ? TYPES.DateTimeOffset : TYPES.NVarChar;
  }
}

/**
 * Execute one statement on a tedious connection, collecting only the FIRST
 * result set (Go readSQLRecordset parity — later sets are drained and
 * dropped). Callbacks receive the tedious `request` so streaming consumers
 * can request.pause()/resume() for backpressure.
 */
async function mssqlExecute(connection, sql, params, { onColumns, onRow }) {
  const { Request, TYPES } = (await import(String("tedious"))).default;
  return await new Promise((resolve, reject) => {
    let resultSetIndex = 0;
    const request = new Request(sql, (error, rowCount) => {
      if (error) reject(error);
      else resolve(rowCount ?? 0);
    });
    for (const [name, value] of Object.entries(params ?? {})) {
      request.addParameter(name, mssqlParamType(TYPES, value), value);
    }
    request.on("columnMetadata", (columns) => {
      resultSetIndex += 1;
      if (onColumns) onColumns(columns, resultSetIndex, request);
    });
    request.on("row", (columns) => {
      if (onRow) onRow(columns, resultSetIndex, request);
    });
    connection.execSql(request);
  });
}

/** tedious row (array of column objects) → plain record, last duplicate wins. */
function mssqlRowToRecord(columns) {
  const row = {};
  for (const column of columns) {
    row[column.metadata.colName] = column.value;
  }
  return row;
}

function mssqlTransaction(connection, method) {
  return new Promise((resolve, reject) => {
    connection[method]((error) => (error ? reject(error) : resolve()));
  });
}

async function runMssqlQuery(socket, request, progress) {
  if (request.mode !== "modify") {
    assertReadOnlySql("mssql", request.sql);
  }
  const connection = await connectMssql(socket, request);
  progress.connectedAtMs = Date.now();
  try {
    if (request.mode === "modify") {
      const rowCount = await mssqlExecute(connection, request.sql, request.params, {});
      return modifyResult(rowCount);
    }
    // Read mode validates read-only single-statement SQL and runs inside a
    // transaction that is always rolled back (mssql has no read-only tx).
    await mssqlTransaction(connection, "beginTransaction");
    try {
      const rows = [];
      let fields = [];
      await mssqlExecute(connection, request.sql, request.params, {
        onColumns: (columns, setIndex) => {
          if (setIndex === 1) fields = columns.map((column) => ({ name: column.colName }));
        },
        onRow: (columns, setIndex) => {
          if (setIndex === 1) rows.push(mssqlRowToRecord(columns));
        },
      });
      return normalizeReadResult(rows, fields, request.rowLimit);
    } finally {
      await mssqlTransaction(connection, "rollbackTransaction").catch(() => {});
    }
  } finally {
    connection.close();
  }
}

// --- shared runner ------------------------------------------------------------

/**
 * Write the single stdout result line, then exit once it has flushed.
 *
 * Never wait for the event loop to drain: a driver socket whose peer FIN never
 * arrives (the relay path is `cloudflared access tcp` → tunnel → gost, and a
 * lost half-close anywhere on it leaves the socket open) keeps node alive after
 * the result is written. The sandbox exec only returns on process exit, so the
 * worker would see a 45s exec timeout with no stdout even though the query
 * succeeded — every MySQL query failed exactly this way from 2026-09-18.
 *
 * @param {string} payload
 * @param {{ write?: (chunk: string, done: () => void) => unknown, exit?: (code: number) => unknown }} [io]
 */
export function writeResultAndExit(
  payload,
  { write = (chunk, done) => process.stdout.write(chunk, done), exit = (code) => process.exit(code) } = {},
) {
  write(payload, () => exit(0));
}

/** JSON.stringify replacer: keep bigints and binary columns transportable. */
function jsonSafe(_key, value) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
  return value;
}

/**
 * The error for a query that hit `timeoutMs`, worded by where the time went.
 *
 * Prod saw a burst of bare "Query timed out after 30000ms" errors, and the
 * agent could not tell a slow database from a slow login. When the driver
 * finished connecting, the database spent the rest of the budget running the
 * statement: that is the user's query being slow, and the fix is a narrower
 * query. When it never finished connecting, the query was never sent.
 *
 * @param {number} timeoutMs
 * @param {number | null} connectedAfterMs ms from the timer start to a finished
 *   connect + login, or null when the connection never finished.
 */
export function queryTimeoutError(timeoutMs, connectedAfterMs) {
  const message =
    connectedAfterMs === null
      ? `Query timed out after ${timeoutMs}ms before the database finished the connection and login ` +
        `handshake, so the query was never sent. The database is unreachable, overloaded, or not ` +
        `answering logins; retry later or check the database.`
      : `Query timed out after ${timeoutMs}ms: the database connected in ${connectedAfterMs}ms and spent ` +
        `the rest running the query. This limit cannot be raised. Make the query cheaper (filter on ` +
        `indexed columns, aggregate in SQL, add LIMIT, drop unneeded joins) or split it into smaller ` +
        `queries; for a large extract, use the connection's export instead.`;
  return Object.assign(new Error(message), { status: 504, code: "ETIMEOUT" });
}

async function runQuery(request, relay) {
  const socket = await openSocket(request.target, request.timeoutMs, relay);
  // Set by the engine runner once connect + login finished.
  const progress = { connectedAtMs: null };
  const startedAtMs = Date.now();
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      socket.destroy();
      reject(queryTimeoutError(
        request.timeoutMs,
        progress.connectedAtMs === null ? null : progress.connectedAtMs - startedAtMs,
      ));
    }, request.timeoutMs);
  });
  try {
    const run =
      request.engine === "postgres"
        ? runPostgresQuery(socket, request, progress)
        : request.engine === "mysql"
          ? runMysqlQuery(socket, request, relay, progress)
          : runMssqlQuery(socket, request, progress);
    return await Promise.race([run, deadline]);
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function relayFromEnv() {
  // Relay is optional: with SOCKS creds we tunnel through the static-IP relay;
  // without them we dial the database directly from the container's own IP.
  return process.env.DB_EGRESS_RELAY_SOCKS_USERNAME
    ? {
        localPort: Number(process.env.DB_RELAY_LOCAL_PORT || 11080),
        socksUsername: process.env.DB_EGRESS_RELAY_SOCKS_USERNAME,
        socksPassword: process.env.DB_EGRESS_RELAY_SOCKS_PASSWORD || "",
      }
    : null;
}

function errorPayload(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    code: typeof error?.code === "string" ? error.code : undefined,
    // mysql2 exposes errno, tedious exposes number — either is the legacy
    // data-proxy "number" field.
    number:
      typeof error?.number === "number"
        ? error.number
        : typeof error?.errno === "number"
          ? error.errno
          : undefined,
    status: typeof error?.status === "number" ? error.status : undefined,
  };
}

async function main() {
  let payload;
  try {
    const request = validateQueryRequest(JSON.parse(process.env.DB_QUERY_REQUEST));
    const started = Date.now();
    const query = await runQuery(request, relayFromEnv());
    payload = JSON.stringify({ ok: true, ...query, durationMs: Date.now() - started }, jsonSafe);
    if (Buffer.byteLength(payload) > request.maxResponseBytes) {
      const size = Buffer.byteLength(payload);
      payload = JSON.stringify({
        ok: false,
        error: { message: `Query response too large (${size} bytes > limit ${request.maxResponseBytes} bytes)`, status: 413 },
      });
    }
  } catch (error) {
    payload = JSON.stringify({ ok: false, error: errorPayload(error) }, jsonSafe);
  }
  // The single line of stdout IS the result the worker parses; keep it clean.
  writeResultAndExit(payload);
}

// ===========================================================================
// Export: stream a Parquet extract straight into the mounted R2 prefix
// ===========================================================================
//
// The worker mounts the workspace's warehouse R2 prefix into the container
// (sandbox SDK credential-less bucket mount) and execs this runner with
// op:"export" + DB_EXPORT_PATH pointing inside the mount. Rows stream from
// the database into a Snappy Parquet file at that path — s3fs persists it to
// R2 on close, so nothing is buffered in (or streamed through) the Worker.
// On any failure the partial file is unlinked so a truncated extract is never
// staged; the worker additionally HEAD-verifies the object after success.

// Rows buffered per Parquet row group; bounds memory on huge exports (the Go
// encoder used 50k — we use less headroom on a standard-1 container).
const PARQUET_ROW_GROUP_SIZE = 10_000;

/**
 * Parquet sink for one export: schema fixed on start(fields), rows appended
 * as they stream, footer written on close(). The query deadline races
 * start/append (DB time); close() runs after — the s3fs flush of a large file
 * must not count against the database timeout (the exec timeout still bounds
 * it).
 */
async function createParquetSink(path) {
  const parquet = (await import(String("@dsnp/parquetjs"))).default;
  const fs = await import("node:fs/promises");
  let writer = null;
  let fields = [];
  let rowCount = 0;
  return {
    async start(exportFields) {
      fields = exportFields;
      if (fields.length === 0) {
        // A statement with no result-set metadata cannot become a typed
        // Parquet file — fail loudly instead of staging an unreadable object.
        throw Object.assign(new Error("export query returned no result set"), { status: 400 });
      }
      const schemaFields = {};
      for (const field of fields) {
        schemaFields[field.name] = { type: field.kind, optional: true, compression: "SNAPPY" };
      }
      // Fresh prefix-scoped R2 mounts contain the workspace root, but not the
      // per-connection directory embedded in DB_EXPORT_PATH. parquetjs opens
      // the file directly and does not create parents, so the first export for
      // a connection otherwise fails with ENOENT.
      await ensureExportParentDirectory(path, (target, options) => fs.mkdir(target, options));
      writer = await parquet.ParquetWriter.openFile(new parquet.ParquetSchema(schemaFields), path);
      writer.setRowGroupSize(PARQUET_ROW_GROUP_SIZE);
    },
    async append(record) {
      const row = {};
      for (const field of fields) {
        const value = parquetValueFor(field.kind, record[field.name]);
        if (value !== null) row[field.name] = value;
      }
      await writer.appendRow(row);
      rowCount += 1;
    },
    async close() {
      if (!writer) throw Object.assign(new Error("export query returned no result set"), { status: 400 });
      await writer.close(); // footer + s3fs upload of the staged file
      // A successful close on the credential-less R2 FUSE mount can upload and
      // immediately evict the local directory entry. Treat that post-close
      // ENOENT as an unknown byte count instead of aborting (and unlinking) an
      // object that is already in R2. The Worker HEAD-verifies the key before
      // reporting export success, so 0 is only metadata — never proof of write.
      const bytes = await exportFileSizeAfterClose(path, (target) => fs.stat(target));
      return { rowCount, bytes };
    },
    async abort() {
      await fs.unlink(path).catch(() => {});
    },
  };
}

export async function ensureExportParentDirectory(path, mkdir) {
  const separator = path.lastIndexOf("/");
  if (separator <= 0) throw Object.assign(new Error("DB_EXPORT_PATH has no parent directory"), { status: 400 });
  await mkdir(path.slice(0, separator), { recursive: true });
}

export async function exportFileSizeAfterClose(path, stat) {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return 0;
    throw error;
  }
}

async function exportPostgres(socket, request, sink) {
  assertReadOnlySql("postgres", request.sql);
  const client = await connectPostgres(socket, request);
  const Cursor = (await import(String("pg-cursor"))).default;
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    try {
      const cursor = client.query(new Cursor(request.sql, request.params));
      const read = (count) =>
        new Promise((resolve, reject) => {
          cursor.read(count, (error, rows, result) => (error ? reject(error) : resolve({ rows, result })));
        });
      let started = false;
      for (;;) {
        const { rows, result } = await read(1024);
        if (!started) {
          await sink.start(
            (result?.fields ?? []).map((field) => ({ name: field.name, kind: parquetKindForPostgres(field.dataTypeID) })),
          );
          started = true;
        }
        for (const record of rows) await sink.append(record);
        if (rows.length === 0) break;
      }
    } finally {
      await client.query("ROLLBACK").catch(() => {});
    }
  } finally {
    client.end().catch(() => socket.destroy());
  }
}

/**
 * Consume mysql2's supported Readable stream surface with bounded buffering.
 *
 * The old manual `query.on("result")` + `connection.pause()/resume()` loop can
 * lose its resume while another async sink operation is pending. The query
 * then remains paused until the outer 120s database deadline destroys its
 * socket (surfacing as the misleading `shutdown EINVAL`). mysql2's Readable
 * owns that backpressure state and resumes from `_read`, so use it directly.
 */
export async function streamMysqlRows(raw, request, sink) {
  const query = raw.query({
    sql: request.sql,
    values: request.params,
    timeout: request.timeoutMs,
  });
  const stream = query.stream({ objectMode: true, highWaterMark: 16 });
  let streamError;
  const rememberError = (error) => {
    streamError = error;
  };
  // Keep an error listener installed while sink.start awaits the mounted file;
  // the async iterator attaches its own listener only once iteration begins.
  stream.on("error", rememberError);
  try {
    const columns = await new Promise((resolve, reject) => {
      stream.once("fields", resolve);
      stream.once("error", reject);
      stream.once("end", () => reject(new Error("export query returned no result set")));
    });
    await sink.start(
      (columns ?? []).map((column) => ({
        name: column.name,
        kind: parquetKindForMysql(column.type ?? column.columnType, column.flags ?? 0),
      })),
    );
    if (streamError) throw streamError;
    for await (const record of stream) {
      await sink.append(record);
    }
  } finally {
    stream.off("error", rememberError);
  }
}

async function exportMysql(socket, request, relay, sink) {
  assertReadOnlySql("mysql", request.sql);
  let connection;
  try {
    connection = await connectMysql(socket, request);
  } catch (error) {
    if (request.target.sslMode !== "prefer" || !mysqlTlsUnsupported(error)) throw error;
    socket = await openSocket(request.target, request.timeoutMs, relay);
    connection = await connectMysql(socket, request, true /* plaintext */);
  }
  // The promise wrapper is fine for the tx statements; row streaming uses the
  // underlying callback connection's Readable surface for backpressure.
  const raw = connection.connection;
  try {
    await beginMysqlReadTransaction((sql) => connection.query(sql));
    try {
      await streamMysqlRows(raw, request, sink);
    } finally {
      await connection.query("ROLLBACK").catch(() => {});
    }
  } finally {
    connection.end().catch(() => socket.destroy());
  }
}

async function exportMssql(socket, request, sink) {
  assertReadOnlySql("mssql", request.sql);
  const connection = await connectMssql(socket, request);
  try {
    await mssqlTransaction(connection, "beginTransaction");
    try {
      let pending = Promise.resolve();
      await new Promise((resolve, reject) => {
        mssqlExecute(connection, request.sql, request.params, {
          onColumns: (columns, setIndex) => {
            if (setIndex !== 1) return;
            pending = pending.then(() =>
              sink.start(columns.map((column) => ({ name: column.colName, kind: parquetKindForMssql(column.type?.name) }))),
            );
          },
          onRow: (columns, setIndex, request) => {
            if (setIndex !== 1) return;
            // Backpressure lives on the tedious Request, not the connection.
            request.pause();
            pending = pending
              .then(() => sink.append(mssqlRowToRecord(columns)))
              .then(() => request.resume())
              .catch(reject);
          },
        }).then(resolve, reject);
      });
      await pending;
    } finally {
      await mssqlTransaction(connection, "rollbackTransaction").catch(() => {});
    }
  } finally {
    connection.close();
  }
}

async function runExport(request, relay) {
  const path = process.env.DB_EXPORT_PATH;
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("..")) {
    throw Object.assign(new Error("DB_EXPORT_PATH missing or invalid"), { status: 400 });
  }
  const sink = await createParquetSink(path);
  const socket = await openSocket(request.target, request.timeoutMs, relay);
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error(`Export timed out after ${request.timeoutMs}ms`), { status: 504, code: "ETIMEOUT" }));
    }, request.timeoutMs);
  });
  try {
    const run =
      request.engine === "postgres"
        ? exportPostgres(socket, request, sink)
        : request.engine === "mysql"
          ? exportMysql(socket, request, relay, sink)
          : exportMssql(socket, request, sink);
    // The deadline bounds DATABASE time (connect + rows); the footer write +
    // s3fs flush in close() run after it, bounded by the worker's exec timeout.
    await Promise.race([run, deadline]);
    return await sink.close();
  } catch (error) {
    socket.destroy();
    await sink.abort();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function exportMain() {
  // A driver crash surfacing as an unhandled EventEmitter error would bypass
  // the promise chain, kill node mid-write, and leave a partial file for the
  // worker's HEAD check to mistake for a successful export. Catch it at the
  // process level: unlink the artifact and keep the stdout JSON contract.
  const onFatal = (error) => {
    import("node:fs").then(({ unlinkSync }) => {
      try {
        if (process.env.DB_EXPORT_PATH) unlinkSync(process.env.DB_EXPORT_PATH);
      } catch {
        // Nothing staged yet.
      }
      process.stdout.write(JSON.stringify({ ok: false, error: errorPayload(error) }));
      process.exit(1);
    });
  };
  process.on("uncaughtException", onFatal);
  process.on("unhandledRejection", onFatal);

  let payload;
  try {
    const request = validateQueryRequest(JSON.parse(process.env.DB_QUERY_REQUEST));
    const started = Date.now();
    const result = await runExport(request, relayFromEnv());
    payload = JSON.stringify({ ok: true, ...result, durationMs: Date.now() - started });
  } catch (error) {
    payload = JSON.stringify({ ok: false, error: errorPayload(error) });
  }
  // The single line of stdout IS the result the worker parses; keep it clean.
  writeResultAndExit(payload);
}

// Only run as a script (DB_QUERY_REQUEST present); importing this module for
// its pure functions must have no side effects.
if (process.env.DB_QUERY_REQUEST) {
  let op = "query";
  try {
    op = JSON.parse(process.env.DB_QUERY_REQUEST)?.op ?? "query";
  } catch {
    // main() re-parses and reports the JSON error on stdout.
  }
  if (op === "export") exportMain();
  else main();
}
