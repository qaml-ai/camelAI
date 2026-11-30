/**
 * Zero-migration WfP Storage Export Shim generator.
 *
 * Uploads cleanly over an existing WfP dispatch script with ZERO `migrations`
 * array while exporting the exact same Durable Object class names — preserving
 * 100% of SQLite tables, DO KV keys, and pending alarms untouched (the same
 * mechanism proven in `workers/app-usage-guard/src/quarantine.ts`).
 *
 * Security:
 * - Every `/__migrate/*` endpoint requires a valid HMAC-SHA256 signature
 *   (`X-Chiridion-Migration-Sig` + `X-Chiridion-Migration-Ts` within 60s).
 * - Public traffic receives a clean `503 Maintenance` (`Retry-After: 5`) during
 *   the brief singleton cutover window.
 * - Cohort C alarm auto-discovery: if an unmigrated WfP DO's alarm fires while
 *   the shim is live, `alarm()` POSTs `{ className, hexId }` to the configured
 *   discovery callback URL (HMAC-signed) so the platform can migrate dormant shards.
 */

function assertIdentifier(name: string): void {
  if (!/^[$A-Z_a-z][$\w]*$/.test(name) || name === 'default') {
    throw new Error(`Unsafe Durable Object class name for export shim: ${name}`);
  }
}

export const WFP_EXPORT_SHIM_VERSION = 4;

export interface BuildExportShimOptions {
  classNames: string[];
  bindingMap: Record<string, string>; // bindingName -> className
  /** All installed DO bindings, including external ones; values are namespace IDs. */
  addressabilityBindings?: Record<string, string>;
  hmacSecret: string;
  discoveryWebhookUrl?: string;
  secretNames?: string[];
}

/** Also inserted into already-installed shims by the lazy completion operator. */
export const SHIM_RESOLVE_ID_HANDLER = `    if (url.pathname === "/__migrate/resolve-id") {
      if (!(await verifyRequest(request, "/__migrate/resolve-id"))) {
        return new Response("Forbidden", { status: 403 });
      }
      // Resolving a namespace id never constructs or wakes the source object. This
      // must remain outside the DO: adoption cannot scan rows or touch its alarm.
      return Response.json({ ok: true, hexId: doId.toString() });
    }
`;

export function buildWfpExportShimSource(options: BuildExportShimOptions): string {
  const uniqueClasses = [...new Set(options.classNames)];
  for (const cls of uniqueClasses) {
    assertIdentifier(cls);
  }
  const addressabilityBindings = {
    ...Object.fromEntries(Object.keys(options.bindingMap).map((name) => [name, ''])),
    ...options.addressabilityBindings,
  };

  const classExports = uniqueClasses
    .map(
      (className) =>
        `export class ${className} extends ChiridionExportShimDO {\n` +
        `  static __shimClassName = ${JSON.stringify(className)};\n` +
        `}`,
    )
    .join('\n\n');

  return `
import { DurableObject } from "cloudflare:workers";

const HMAC_SECRET = ${JSON.stringify(options.hmacSecret.trim())};
const BINDING_MAP = ${JSON.stringify(options.bindingMap)};
const ADDRESSABILITY_BINDINGS = ${JSON.stringify(addressabilityBindings)};
const SECRET_NAMES = ${JSON.stringify(options.secretNames ?? [])};
const DISCOVERY_WEBHOOK_URL = ${JSON.stringify(options.discoveryWebhookUrl ?? '')};
const FROZEN_KEY = "__chiridion_migration_frozen";
const MAX_SKEW_MS = 60_000;
const SHIM_VERSION = ${WFP_EXPORT_SHIM_VERSION};

const SHIM_FAILURES = {
  WFP_AUTH_MISSING: ["Migration authentication headers are missing.", false, 503],
  WFP_AUTH_TIMESTAMP_INVALID: ["Migration authentication timestamp is invalid.", false, 503],
  WFP_AUTH_TIMESTAMP_EXPIRED: ["Migration authentication timestamp is outside the allowed window.", true, 503],
  WFP_AUTH_SIGNATURE_MISMATCH: ["Migration authentication signature does not match the installed shim key.", false, 503],
  WFP_BINDING_NOT_FOUND: ["The export shim namespace binding is unavailable.", false, 500],
  WFP_IDENTITY_INVALID: ["The export shim object identity is invalid.", false, 400],
  WFP_HEX_UNADDRESSABLE: ["No installed source namespace accepts this object identity.", false, 400],
  WFP_HEX_CLASS_MISMATCH: ["Another installed source class accepts this object identity.", false, 400],
  WFP_DO_NOT_READY: ["The source object does not expose the migration fetch handler.", true, 503],
  WFP_DO_UNVERSIONED_RESPONSE: ["The source object returned an error without current shim metadata.", true, 503],
  WFP_DO_HTTP_ERROR: ["The source object returned an HTTP error without shim failure metadata.", true, 503],
  WFP_DO_INITIALIZATION_FAILED: ["The source object failed before its migration handler could run.", true, 503],
  WFP_DO_MEMORY_LIMIT: ["The source object exceeded its memory limit.", true, 503],
  WFP_DO_RUNTIME_RESET: ["The source object runtime was interrupted.", true, 503],
  WFP_FREEZE_STORAGE_FAILED: ["The source freeze marker could not be stored.", true, 503],
  WFP_FREEZE_SCHEMA_FAILED: ["The source SQLite schema or table counts could not be inspected.", false, 500],
  WFP_FREEZE_KV_FAILED: ["The source KV keys could not be counted.", true, 503],
  WFP_FREEZE_ALARM_FAILED: ["The source alarm could not be inspected.", true, 503],
  WFP_SHIM_INTERNAL: ["The export shim operation failed.", true, 500],
  WFP_MAINTENANCE: ["The source is serving migration maintenance responses.", true, 503],
};

function errorMessage(error) {
  try {
    const value = Object.getOwnPropertyDescriptor(error, "message")?.value;
    return typeof value === "string" ? value.slice(0, 2048) : "";
  } catch { return ""; }
}

function safeErrorName(error) {
  if (error === undefined) return "Error";
  const names = ["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError", "AggregateError", "AbortError", "TimeoutError", "DataCloneError", "QuotaExceededError", "UnknownError"];
  try {
    let current = error;
    for (let depth = 0; current !== null && depth < 5; depth += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(current, "name");
      if (descriptor) return "value" in descriptor && names.includes(descriptor.value) ? descriptor.value : "UnknownError";
      current = Object.getPrototypeOf(current);
    }
  } catch {}
  return "UnknownError";
}

function runtimeFailure(error, fallback) {
  const message = errorMessage(error);
  if (/memory limit|exceeded.*memory|out of memory/i.test(message)) return "WFP_DO_MEMORY_LIMIT";
  if (/reset|code had hung|never generate a response|disconnected|canceled|cancelled/i.test(message)) return "WFP_DO_RUNTIME_RESET";
  if (/handler does not export a fetch|does not implement.*fetch|no fetch handler/i.test(message)) return "WFP_DO_NOT_READY";
  if (fallback === "WFP_SHIM_INTERNAL" && /blockConcurrencyWhile|constructor|initiali[sz](?:ation|e|ing).*fail|failed.*initiali[sz]/i.test(message)) return "WFP_DO_INITIALIZATION_FAILED";
  return fallback;
}

function shimFailure(code, phase, status, error, sourceHttpStatus, unaddressableEvidence) {
  const [reason, retryable, defaultStatus] = SHIM_FAILURES[code] || SHIM_FAILURES.WFP_SHIM_INTERNAL;
  const errorName = safeErrorName(error);
  const metadata = { errorCode: code, errorName, retryable, phase, shimVersion: SHIM_VERSION,
    ...(Number.isInteger(sourceHttpStatus) && sourceHttpStatus >= 100 && sourceHttpStatus <= 599 ? { sourceHttpStatus } : {}),
    ...(unaddressableEvidence ? { unaddressableEvidence } : {}) };
  try { console.error("wfp_shim_failure", { component: "wfp.export_shim", ...metadata }); } catch {}
  return Response.json({ ok: false, reason, ...metadata }, {
    status: status || defaultStatus,
    headers: {
      "x-chiridion-shim-version": String(SHIM_VERSION),
      "x-chiridion-shim-error-code": code,
      "x-chiridion-shim-error-name": errorName,
      "x-chiridion-shim-phase": phase,
      ...((status || defaultStatus) === 503 ? { "X-Chiridion-Migrating": "1" } : {}),
      ...(retryable ? { "Retry-After": "5" } : {}),
    },
  });
}

function freezePhase(phase, status) {
  try { console.log("wfp_shim_phase", { component: "wfp.export_shim", phase, shimVersion: SHIM_VERSION,
    ...(status === undefined ? {} : { status }) }); } catch {}
}

function shimJson(value) {
  return Response.json(value, { headers: { "x-chiridion-shim-version": String(SHIM_VERSION) } });
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function encodeTyped(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return { __t: "bi", v: value.toString() };
  if (value instanceof Uint8Array) {
    let bin = "";
    for (let i = 0; i < value.length; i += 0x8000) {
      bin += String.fromCharCode(...value.subarray(i, i + 0x8000));
    }
    return { __t: "u8", b64: btoa(bin) };
  }
  if (value instanceof ArrayBuffer) return encodeTyped(new Uint8Array(value));
  if (value instanceof Date) return { __t: "date", ms: value.getTime() };
  if (Array.isArray(value)) return value.map(encodeTyped);
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeTyped(v);
    return out;
  }
  return value;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isNamespaceIdentityRejection(error) {
  // Only the namespace API's native identity validation proves an ID cannot be
  // addressed. Operational failures and arbitrary TypeErrors do not prove it.
  return safeErrorName(error) === "TypeError"
    && /^Durable Object ID is not valid for this namespace\\.?$/i.test(errorMessage(error));
}

async function signHmac(message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(HMAC_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function authenticationFailure(request, canonicalTarget) {
  const sig = request.headers.get("x-chiridion-migration-sig");
  const tsRaw = request.headers.get("x-chiridion-migration-ts");
  if (!sig || !tsRaw) return "WFP_AUTH_MISSING";
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts)) return "WFP_AUTH_TIMESTAMP_INVALID";
  if (Math.abs(Date.now() - ts) > MAX_SKEW_MS) return "WFP_AUTH_TIMESTAMP_EXPIRED";
  const expected = await signHmac(ts + ":" + canonicalTarget);
  if (expected.length !== sig.length) return "WFP_AUTH_SIGNATURE_MISMATCH";
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0 ? null : "WFP_AUTH_SIGNATURE_MISMATCH";
}

async function verifyRequest(request, canonicalTarget) {
  return (await authenticationFailure(request, canonicalTarget)) === null;
}

function getSql(storage) {
  try {
    const sql = storage.sql;
    if (sql == null) return null;
    // On legacy namespaces workerd may expose sql but reject databaseSize.
    void sql.databaseSize;
    return sql;
  } catch (error) {
    // Only a known unsupported backend is KV-only. Operational SQL errors must
    // never hide SQL state and let an incomplete import pass as an empty source.
    if (/not backed by SQLite|SQL is not enabled|SQL(?:ite)? (?:storage|API).*(?:not (?:available|enabled|supported)|disabled)/i.test(errorMessage(error))) return null;
    throw error;
  }
}

function isVirtualTableSql(sqlText) {
  return /^CREATE\\s+VIRTUAL\\s+TABLE\\b/i.test(String(sqlText || "").trim());
}

function isExternalContentFtsSql(sqlText) {
  const m = /\\bcontent\\s*=\\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z0-9_]+))/i.exec(String(sqlText || ""));
  if (!m) return false;
  const target = (m[1] ?? m[2] ?? m[3] ?? "").trim();
  return target.length > 0;
}

function getFtsShadowTableNames(schema) {
  const shadows = new Set();
  for (const item of schema) {
    if (item.type === "table" && isVirtualTableSql(item.sql)) {
      const base = String(item.name).toLowerCase();
      for (const suffix of ["_data", "_idx", "_content", "_docsize", "_config"]) {
        shadows.add(base + suffix);
      }
    }
  }
  return shadows;
}

function inspectTables(sql) {
  if (!sql) return { schema: [], tables: [], sqliteSequence: [] };
  const masterRows = sql
    .exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 WHEN 'view' THEN 4 ELSE 5 END, name")
    .toArray();
  const rawSchema = masterRows.map((r) => ({
    type: String(r.type),
    name: String(r.name),
    tblName: String(r.tbl_name),
    sql: String(r.sql),
  }));
  const ftsShadows = getFtsShadowTableNames(rawSchema);
  const schema = rawSchema.filter(
    (item) => !(item.type === "table" && ftsShadows.has(item.name.toLowerCase())),
  );
  const tables = [];
  for (const item of schema) {
    if (item.type !== "table") continue;
    // External-content FTS5 virtual tables are rebuilt from their content table during finalize.
    if (isVirtualTableSql(item.sql) && isExternalContentFtsSql(item.sql)) continue;
    const infoRows = sql.exec("PRAGMA table_info(" + quoteIdent(item.name) + ")").toArray();
    const columns = infoRows.map((c) => String(c.name));
    const pkCols = infoRows
      .filter((c) => Number(c.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((c) => String(c.name));
    let hasRowid = true;
    try {
      sql.exec("SELECT rowid FROM " + quoteIdent(item.name) + " LIMIT 0").toArray();
    } catch {
      hasRowid = false;
    }
    const countRow = sql.exec("SELECT count(*) AS c FROM " + quoteIdent(item.name)).one();
    tables.push({
      name: item.name,
      rowCount: Number(countRow?.c ?? 0),
      hasRowid,
      primaryKeyColumns: pkCols,
      columns,
    });
  }
  let sqliteSequence = [];
  try {
    sqliteSequence = sql
      .exec("SELECT name, seq FROM sqlite_sequence")
      .toArray()
      .map((r) => ({ name: String(r.name), seq: Number(r.seq) }));
  } catch {
    // sqlite_sequence only exists when AUTOINCREMENT is used.
  }
  return { schema, tables, sqliteSequence };
}

function inspectSingleTable(sql, table) {
  if (!sql || !table) return null;
  const exists = sql
    .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table)
    .toArray();
  if (exists.length === 0) return null;
  const infoRows = sql.exec("PRAGMA table_info(" + quoteIdent(table) + ")").toArray();
  const columns = infoRows.map((c) => String(c.name));
  let hasRowid = true;
  try {
    sql.exec("SELECT rowid FROM " + quoteIdent(table) + " LIMIT 0").toArray();
  } catch {
    hasRowid = false;
  }
  return { name: table, columns, hasRowid };
}

// list() materialises values; DO KV values reach 128 KiB, so keep pages small (16 x 128 KiB = 2 MiB).
const KV_COUNT_PAGE = 16;

async function countKvEntries(storage) {
  let kvCount = 0;
  let startAfter = undefined;
  while (true) {
    const page = await storage.list({
      ...(startAfter ? { startAfter } : {}),
      limit: KV_COUNT_PAGE,
    });
    if (page.size === 0) break;
    let lastKey = null;
    for (const key of page.keys()) {
      lastKey = key;
      if (key !== FROZEN_KEY) kvCount += 1;
    }
    if (page.size < KV_COUNT_PAGE || lastKey === null) break;
    startAfter = lastKey;
  }
  return kvCount;
}

class ChiridionExportShimDO extends DurableObject {
  async alarm() {
    if (!DISCOVERY_WEBHOOK_URL) return;
    const ts = Date.now();
    const className = this.constructor.__shimClassName;
    const hexId = this.ctx.id.toString();
    const sig = await signHmac(ts + ":alarm:" + className + ":" + hexId);
    try {
      await fetch(DISCOVERY_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-chiridion-migration-ts": String(ts),
          "x-chiridion-migration-sig": sig,
        },
        body: JSON.stringify({ className, hexId }),
      });
    } catch {}
  }

  async fetch(request) {
    try { return await this.fetchMigration(request); }
    catch (error) { return shimFailure(runtimeFailure(error, "WFP_SHIM_INTERNAL"), "transport", undefined, error); }
  }

  async fetchMigration(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const authFailure = await authenticationFailure(request, path);
    if (authFailure) return shimFailure(authFailure, "auth");

    if (path === "/__migrate/freeze") {
      let phase = "storage";
      try {
        freezePhase("do.storage.before");
        await this.ctx.storage.put(FROZEN_KEY, true);
        phase = "schema";
        freezePhase("do.schema.before");
        const sql = getSql(this.ctx.storage);
        const { schema, tables, sqliteSequence } = inspectTables(sql);
        const databaseSize = sql ? Number(sql.databaseSize) || 0 : 0;
        phase = "alarm";
        freezePhase("do.alarm.before");
        const alarmMs = await this.ctx.storage.getAlarm();
        phase = "kv";
        freezePhase("do.kv.before");
        const kvCount = await countKvEntries(this.ctx.storage);
        freezePhase("do.freeze.complete");
        return shimJson({ ok: true, hexId: this.ctx.id.toString(), databaseSize,
          alarmMs: alarmMs ?? null, kvCount, schema, tables, sqliteSequence });
      } catch (error) {
        const codes = { storage: "WFP_FREEZE_STORAGE_FAILED", schema: "WFP_FREEZE_SCHEMA_FAILED", alarm: "WFP_FREEZE_ALARM_FAILED", kv: "WFP_FREEZE_KV_FAILED" };
        return shimFailure(runtimeFailure(error, codes[phase]), phase, undefined, error);
      }
    }

    const sql = getSql(this.ctx.storage);

    if (path === "/__migrate/export-sql") {
      if (!sql) return Response.json({ ok: false, error: "No SQLite storage" }, { status: 400 });
      const table = url.searchParams.get("table") || "";
      const afterRowid = Number(url.searchParams.get("afterRowid") ?? String(Number.MIN_SAFE_INTEGER));
      const meta = inspectSingleTable(sql, table);
      if (!meta) return Response.json({ ok: false, error: "Table not found: " + table }, { status: 404 });

      // Opt-in only: already-installed shims ignore maxBytes and retain their 1000-row cap.
      // Keep OFFSET tables on the old path; large pages are for indexed rowid keysets.
      const requestedBytes = Number(url.searchParams.get("maxBytes"));
      const largePage = meta.hasRowid && Number.isFinite(requestedBytes) && requestedBytes > 0;
      const requestedLimit = Number(url.searchParams.get("limit") ?? "1000");
      const limit = Math.max(1, Math.min(largePage ? 10000 : 1000,
        Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 1000));
      // Preserve the legacy byte allowance for wide rows, even for a smaller requested budget.
      const maxBytes = largePage ? Math.max(768 * 1024, Math.min(4 * 1024 * 1024, requestedBytes)) : 768 * 1024;
      const encoder = new TextEncoder();

      const colSql = meta.columns.map(quoteIdent).join(", ");
      // Keep only the serialized rows: reuse them for byte accounting, the digest,
      // and the response instead of retaining encoded objects and stringifying three times.
      const rowJsonParts = [];
      let nextCursor = null;
      let done = true;

      let pageBytes = 2; // JSON array brackets; each subsequent row also needs a comma.

      if (meta.hasRowid) {
        const raw = sql
          .exec(
            "SELECT rowid AS __chiridion_rowid, " + colSql +
              " FROM " + quoteIdent(table) +
              " WHERE rowid > ? ORDER BY rowid ASC LIMIT ?",
            afterRowid,
            limit + 1,
          )
          .raw();
        let seen = 0;
        let truncated = false;
        for (const tuple of raw) {
          seen += 1;
          if (seen > limit) {
            truncated = true;
            break;
          }
          const rowid = Number(tuple[0]);
          const values = tuple.slice(1).map(encodeTyped);
          const itemJson = JSON.stringify({ rowid, values });
          const itemBytes = encoder.encode(itemJson).byteLength + (rowJsonParts.length > 0 ? 1 : 0);
          // Always return at least one row, including an individually oversized value.
          if (rowJsonParts.length > 0 && pageBytes + itemBytes > maxBytes) {
            truncated = true;
            break;
          }
          rowJsonParts.push(itemJson);
          pageBytes += itemBytes;
          nextCursor = rowid;
        }
        done = !truncated;
      } else {
        const offset = Math.max(0, afterRowid < 0 ? 0 : afterRowid);
        const raw = sql
          .exec(
            "SELECT " + colSql + " FROM " + quoteIdent(table) + " LIMIT ? OFFSET ?",
            limit + 1,
            offset,
          )
          .raw();
        let seen = 0;
        let truncated = false;
        for (const tuple of raw) {
          seen += 1;
          if (seen > limit) {
            truncated = true;
            break;
          }
          const itemJson = JSON.stringify({ rowid: null, values: tuple.map(encodeTyped) });
          const itemBytes = encoder.encode(itemJson).byteLength + (rowJsonParts.length > 0 ? 1 : 0);
          if (rowJsonParts.length > 0 && pageBytes + itemBytes > maxBytes) {
            truncated = true;
            break;
          }
          rowJsonParts.push(itemJson);
          pageBytes += itemBytes;
        }
        done = !truncated;
        nextCursor = done ? null : offset + rowJsonParts.length;
      }

      const rowsJson = "[" + rowJsonParts.join(",") + "]";
      rowJsonParts.length = 0;
      const pageDigest = await sha256Hex(rowsJson);
      // Serialize all metadata normally; only splice in row JSON we just encoded above.
      // Splitting before/after rows preserves the existing response field order, too.
      const prefix = JSON.stringify({ ok: true, table, columns: meta.columns, hasRowid: meta.hasRowid });
      const suffix = JSON.stringify({ nextCursor, done, pageDigest });
      return new Response(prefix.slice(0, -1) + ',"rows":' + rowsJson + "," + suffix.slice(1), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (path === "/__migrate/export-kv") {
      const afterKey = url.searchParams.get("afterKey") || undefined;
      const limit = Math.max(1, Math.min(256, Number(url.searchParams.get("limit") ?? "256")));
      const listed = await this.ctx.storage.list({
        ...(afterKey ? { startAfter: afterKey } : {}),
        limit: limit + 1,
      });
      const rawEntries = [...listed.entries()];
      const done = rawEntries.length <= limit;
      const page = done ? rawEntries : rawEntries.slice(0, limit);
      const nextAfterKey = done || page.length === 0 ? null : page[page.length - 1][0];
      const entries = page
        .filter(([k]) => k !== FROZEN_KEY)
        .map(([key, value]) => ({ key, value: encodeTyped(value) }));
      return Response.json({ ok: true, entries, nextAfterKey, done });
    }

    if (path === "/__migrate/verify-counts") {
      const { tables } = inspectTables(sql);
      const tableCounts = {};
      for (const meta of tables) {
        tableCounts[meta.name] = meta.rowCount;
      }
      const alarmMs = await this.ctx.storage.getAlarm();
      const kvCount = await countKvEntries(this.ctx.storage);
      const frozen = Boolean(await this.ctx.storage.get(FROZEN_KEY));
      return Response.json({
        ok: true,
        hexId: this.ctx.id.toString(),
        alarmMs: alarmMs ?? null,
        kvCount,
        tableCounts,
        frozen,
      });
    }

    if (path === "/__migrate/verify") {
      const { tables } = inspectTables(sql);
      const tableCounts = {};
      const tableDigests = {};
      for (const meta of tables) {
        tableCounts[meta.name] = meta.rowCount;
        const colSql = meta.columns.map(quoteIdent).join(", ");
        const orderClause = meta.hasRowid ? " ORDER BY rowid ASC" : "";
        const cursor = sql
          .exec("SELECT " + colSql + " FROM " + quoteIdent(meta.name) + orderClause)
          .raw();
        let digest = "v2";
        let chunk = [];
        let chunkBytes = 0;
        for (const tuple of cursor) {
          const encoded = tuple.map(encodeTyped);
          const sz = JSON.stringify(encoded).length;
          if (chunk.length >= 200 || (chunk.length > 0 && chunkBytes + sz > 1024 * 1024)) {
            digest = await sha256Hex(digest + ":" + JSON.stringify(chunk));
            chunk = [];
            chunkBytes = 0;
          }
          chunk.push(encoded);
          chunkBytes += sz;
        }
        if (chunk.length > 0) {
          digest = await sha256Hex(digest + ":" + JSON.stringify(chunk));
        }
        tableDigests[meta.name] = digest;
      }
      const alarmMs = await this.ctx.storage.getAlarm();
      const kvAll = await this.ctx.storage.list();
      let kvCount = 0;
      for (const key of kvAll.keys()) {
        if (key !== FROZEN_KEY) kvCount += 1;
      }
      const overallDigest = await sha256Hex(
        JSON.stringify({ tableCounts, tableDigests, kvCount }),
      );
      return Response.json({
        ok: true,
        hexId: this.ctx.id.toString(),
        alarmMs: alarmMs ?? null,
        kvCount,
        tableCounts,
        tableDigests,
        overallDigest,
      });
    }

    return Response.json({ ok: false, error: "Unknown migration path" }, { status: 404 });
  }
}

${classExports}

async function dispatchShimRequest(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/__migrate/export-secrets") {
      const authFailure = await authenticationFailure(request, url.pathname);
      if (authFailure) return shimFailure(authFailure, "auth", 403);
      const secrets = {};
      for (const name of SECRET_NAMES) {
        if (typeof env[name] === "string") secrets[name] = env[name];
      }
      return shimJson({ ok: true, secrets });
    }
    if (!url.pathname.startsWith("/__migrate/")) return shimFailure("WFP_MAINTENANCE", "routing");
    // Authenticate before waking a DO. This distinguishes a stale inline key
    // from a current worker dispatching to an old resident DO implementation.
    const authFailure = await authenticationFailure(request, url.pathname);
    if (authFailure) return shimFailure(authFailure, "auth", url.pathname === "/__migrate/resolve-id" ? 403 : undefined);
    const className = url.searchParams.get("className") || "";
    const objectId = url.searchParams.get("objectId") || "";
    const bindingEntries = Object.entries(BINDING_MAP);
    const classBindings = bindingEntries.filter(([, cls]) => cls === className);
    if (!classBindings.length || !objectId) return shimFailure("WFP_IDENTITY_INVALID", "routing");
    let ns;
    let doId;
    if (/^[0-9a-f]{64}$/i.test(objectId)) {
      const hexId = objectId.toLowerCase();
      let missingBinding = false;
      let validationError;
      let operationalError;
      let hasOperationalError = false;
      let bindingsChecked = 0;
      for (const [binding] of classBindings) {
        const candidate = env[binding];
        if (!candidate) { missingBinding = true; continue; }
        try {
          doId = candidate.idFromString(hexId);
          ns = candidate;
          break;
        } catch (error) {
          bindingsChecked += 1;
          if (isNamespaceIdentityRejection(error)) validationError = error;
          else { operationalError = error; hasOperationalError = true; }
        }
      }
      if (!ns) {
        if (missingBinding) return shimFailure("WFP_BINDING_NOT_FOUND", "routing");
        if (hasOperationalError) return shimFailure("WFP_IDENTITY_INVALID", "routing", undefined, operationalError);
        // A stale class association must not hide data reachable through another
        // installed namespace. These checks never construct a stub or wake a DO.
        for (const binding of Object.keys(ADDRESSABILITY_BINDINGS)) {
          if (classBindings.some(([name]) => name === binding)) continue;
          const candidate = env[binding];
          if (!candidate) return shimFailure("WFP_BINDING_NOT_FOUND", "routing");
          try {
            candidate.idFromString(hexId);
            return shimFailure("WFP_HEX_CLASS_MISMATCH", "routing");
          } catch (error) {
            if (!isNamespaceIdentityRejection(error)) return shimFailure("WFP_IDENTITY_INVALID", "routing", undefined, error);
            bindingsChecked += 1;
          }
        }
        return shimFailure("WFP_HEX_UNADDRESSABLE", "routing", undefined, validationError, undefined, {
          kind: "namespace_id_rejected", hexHash: await sha256Hex(hexId), bindingsChecked,
          bindingFingerprint: await sha256Hex(JSON.stringify(Object.entries(ADDRESSABILITY_BINDINGS)
            .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))),
        });
      }
    } else {
      ns = env[classBindings[0][0]];
      if (!ns) return shimFailure("WFP_BINDING_NOT_FOUND", "routing");
      try { doId = ns.idFromName(objectId.startsWith("name:") ? objectId.slice(5) : objectId); }
      catch (error) { return shimFailure("WFP_IDENTITY_INVALID", "routing", undefined, error); }
    }
${SHIM_RESOLVE_ID_HANDLER}    let response;
    const isFreeze = url.pathname === "/__migrate/freeze";
    if (isFreeze) freezePhase("worker.dispatch.before");
    try { response = await ns.get(doId).fetch(request); }
    catch (error) { return shimFailure(runtimeFailure(error, "WFP_SHIM_INTERNAL"), "transport", undefined, error); }
    if (isFreeze) freezePhase("worker.dispatch.after", response.status);
    if (!response.ok) {
      // Do not consume a possibly huge tenant response from a resident old DO.
      void response.body?.cancel().catch(() => {});
      const sourceCode = response.headers.get("x-chiridion-shim-error-code");
      const recognized = Object.hasOwn(SHIM_FAILURES, sourceCode);
      const sourcePhase = response.headers.get("x-chiridion-shim-phase");
      const phase = recognized && ["auth", "routing", "transport", "storage", "schema", "alarm", "kv"].includes(sourcePhase) ? sourcePhase : "transport";
      const code = recognized ? sourceCode : response.status === 404 || response.status === 405 ? "WFP_DO_NOT_READY"
        : response.status === 503 ? "WFP_DO_HTTP_ERROR" : "WFP_DO_UNVERSIONED_RESPONSE";
      // Rebuild all failure responses, including ones bearing a version header
      // but missing a body. No failed source response escapes as a bare 503.
      return shimFailure(code, phase, recognized ? response.status : undefined,
        { name: response.headers.get("x-chiridion-shim-error-name") || "UnknownError" }, response.status);
    }
    return response;
}

export default {
  async fetch(request, env) {
    try { return await dispatchShimRequest(request, env); }
    catch (error) { return shimFailure(runtimeFailure(error, "WFP_SHIM_INTERNAL"), "transport", undefined, error); }
  },
};
`;
}
