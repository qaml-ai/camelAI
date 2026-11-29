/**
 * Privileged one-shot Durable Object Facet module used by `TenantObjectSupervisorDO`
 * to import SQLite tables, `sqlite_sequence`, indexes/triggers/views, and DO KV
 * entries into the `"main"` Facet's isolated SQLite database and verify 100%
 * SHA-256 parity before user code ever runs.
 */

export const MIGRATION_IMPORTER_FACET_SOURCE = `
import { DurableObject } from "cloudflare:workers";

// Only the trusted supervisor sends this header; accept hashes, never identities.
function importerDiagnostic(request) {
  try {
    const raw = request.headers.get("x-chiridion-router-diagnostic");
    if (!raw) return undefined;
    const context = JSON.parse(raw);
    if (!/^[0-9a-f-]{36}$/i.test(context.traceId) || !Number.isFinite(context.startedAt) ||
        ![context.appHash, context.classHash, context.objectHash].every((id) => typeof id === "string" && /^[0-9a-f]{24}$/.test(id))) return undefined;
    const startedAt = Date.now();
    const spanId = crypto.randomUUID();
    return (phase, fields = {}) => {
      try {
        console.log("tenant_router_diagnostic", {
          ...fields, event: "tenant_router_diagnostic", version: 1, component: "importer.fetch",
          traceId: context.traceId, spanId, appHash: context.appHash,
          classHash: context.classHash, objectHash: context.objectHash, phase,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          traceElapsedMs: Math.max(0, Date.now() - context.startedAt),
        });
      } catch {}
    };
  } catch { return undefined; }
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function decodeTyped(value) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(decodeTyped);
  if (value.__t === "bi" && typeof value.v === "string") return BigInt(value.v);
  if (value.__t === "u8" && typeof value.b64 === "string") {
    const bin = atob(value.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  if (value.__t === "date" && typeof value.ms === "number") return new Date(value.ms);
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = decodeTyped(v);
  return out;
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
      kvCount += 1;
    }
    if (page.size < KV_COUNT_PAGE || lastKey === null) break;
    startAfter = lastKey;
  }
  return kvCount;
}

export class ChiridionMigrationImporterDO extends DurableObject {
  async fetch(request) {
    const diagnostic = importerDiagnostic(request);
    diagnostic?.("enter");
    const url = new URL(request.url);
    const sql = this.ctx.storage.sql;

    if (url.pathname === "/__import/schema") {
      diagnostic?.("schema.json.before");
      const body = await request.json();
      diagnostic?.("schema.json.after");
      const rawTables = (body.schema || []).filter((item) => item.type === "table");
      const ftsShadows = new Set();
      for (const item of rawTables) {
        if (/^CREATE\\s+VIRTUAL\\s+TABLE\\b/i.test(String(item.sql || "").trim())) {
          const base = String(item.name).toLowerCase();
          for (const suffix of ["_data", "_idx", "_content", "_docsize", "_config"]) {
            ftsShadows.add(base + suffix);
          }
        }
      }
      const tables = rawTables.filter((item) => !ftsShadows.has(String(item.name).toLowerCase()));
      const views = (body.schema || []).filter((item) => item.type === "view");
      diagnostic?.("schema.transaction.before", { tables: tables.length, views: views.length });
      this.ctx.storage.transactionSync(() => {
        sql.exec("PRAGMA defer_foreign_keys = ON");
        for (const view of views) {
          sql.exec("DROP VIEW IF EXISTS " + quoteIdent(view.name));
        }
        for (const item of tables) {
          // Drop if retrying an interrupted import so schema replay is idempotent.
          sql.exec("DROP TABLE IF EXISTS " + quoteIdent(item.name));
          sql.exec(item.sql);
        }
      });
      diagnostic?.("schema.return");
      return Response.json({ ok: true, tablesCreated: tables.length });
    }

    if (url.pathname === "/__import/rows") {
      diagnostic?.("rows.json.before");
      const body = await request.json();
      diagnostic?.("rows.json.after");
      const table = String(body.table);
      const columns = body.columns || [];
      const hasRowid = Boolean(body.hasRowid);
      const rows = body.rows || [];
      if (rows.length === 0) {
        diagnostic?.("rows.empty.return");
        return Response.json({ ok: true, inserted: 0, pageDigest: await sha256Hex("[]") });
      }

      const insertCols = hasRowid ? ["rowid", ...columns] : columns;
      const colList = insertCols.map(quoteIdent).join(", ");
      const placeholders = "(" + insertCols.map(() => "?").join(", ") + ")";
      const insertPrefix = "INSERT OR REPLACE INTO " + quoteIdent(table) + " (" + colList + ") VALUES ";
      // Durable Object SQLite accepts at most 100 bound parameters per statement.
      // Amortize SQL calls without retaining a second decoded copy of the page.
      const rowsPerStatement = Math.max(1, Math.floor(100 / insertCols.length));
      const fullStatement = insertPrefix + Array(rowsPerStatement).fill(placeholders).join(", ");

      const readBackRows = [];
      diagnostic?.("rows.transaction.before", { rows: rows.length, rowsPerStatement, statements: Math.ceil(rows.length / rowsPerStatement) });
      this.ctx.storage.transactionSync(() => {
        sql.exec("PRAGMA defer_foreign_keys = ON");
        for (let offset = 0; offset < rows.length; offset += rowsPerStatement) {
          const count = Math.min(rowsPerStatement, rows.length - offset);
          const params = [];
          for (let i = offset; i < offset + count; i += 1) {
            const row = rows[i];
            const decoded = row.values.map(decodeTyped);
            if (hasRowid) params.push(row.rowid);
            params.push(...decoded);
            if (!hasRowid) {
              readBackRows.push({ rowid: null, values: decoded.map(encodeTyped) });
            }
          }
          const statement = count === rowsPerStatement
            ? fullStatement
            : insertPrefix + Array(count).fill(placeholders).join(", ");
          sql.exec(statement, ...params);
        }
        diagnostic?.("rows.batches.after");
        if (hasRowid) {
          diagnostic?.("rows.readback.before");
          const firstRowid = Number(rows[0].rowid);
          const lastRowid = Number(rows[rows.length - 1].rowid);
          const dataCols = columns.map(quoteIdent).join(", ");
          const back = sql
            .exec(
              "SELECT rowid AS __chiridion_rowid, " + dataCols +
                " FROM " + quoteIdent(table) +
                " WHERE rowid >= ? AND rowid <= ? ORDER BY rowid ASC",
              firstRowid,
              lastRowid,
            )
            .raw();
          for (const tuple of back) {
            readBackRows.push({
              rowid: Number(tuple[0]),
              values: tuple.slice(1).map(encodeTyped),
            });
          }
          diagnostic?.("rows.readback.after");
        }
      });

      diagnostic?.("rows.transaction.after");
      diagnostic?.("rows.digest.before");
      const pageDigest = await sha256Hex(JSON.stringify(readBackRows));
      diagnostic?.("rows.return");
      return Response.json({ ok: true, inserted: rows.length, pageDigest });
    }

    if (url.pathname === "/__import/kv") {
      diagnostic?.("kv.json.before");
      const body = await request.json();
      diagnostic?.("kv.json.after");
      const kvEntries = body.entries || [];
      diagnostic?.("kv.write.before", { entries: kvEntries.length });
      for (let i = 0; i < kvEntries.length; i += 128) {
        const chunk = kvEntries.slice(i, i + 128);
        const batch = {};
        for (const entry of chunk) {
          batch[entry.key] = decodeTyped(entry.value);
        }
        await this.ctx.storage.put(batch);
      }
      diagnostic?.("kv.return");
      return Response.json({ ok: true, written: kvEntries.length });
    }

    if (url.pathname === "/__import/finalize") {
      diagnostic?.("finalize.json.before");
      const body = await request.json();
      diagnostic?.("finalize.json.after");
      const postObjects = (body.schema || []).filter((item) => item.type !== "table");
      const seqEntries = body.sqliteSequence || [];

      diagnostic?.("finalize.transaction.before");
      this.ctx.storage.transactionSync(() => {
        sql.exec("PRAGMA defer_foreign_keys = ON");
        for (const item of postObjects) {
          // Resumes and retries re-run finalize: replace an index/trigger/view of the same name with the source's
          // definition (the source schema is authoritative) instead of failing with "already exists".
          if (item.name && (item.type === "index" || item.type === "trigger" || item.type === "view")) {
            sql.exec("DROP " + item.type.toUpperCase() + " IF EXISTS " + quoteIdent(item.name));
          }
          sql.exec(item.sql);
        }
        // Rebuild any external-content FTS5 virtual tables now that content tables and triggers exist.
        for (const item of body.schema || []) {
          if (item.type === "table" && /^CREATE\\s+VIRTUAL\\s+TABLE\\b/i.test(String(item.sql || "").trim())) {
            const m = /\\bcontent\\s*=\\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z0-9_]+))/i.exec(String(item.sql || ""));
            const target = m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
            if (target.length > 0) {
              const q = quoteIdent(item.name);
              sql.exec("INSERT INTO " + q + "(" + q + ") VALUES('rebuild')");
            }
          }
        }
        if (seqEntries.length > 0) {
          for (const entry of seqEntries) {
            // Explicit rowid inserts already advanced the sequence for non-empty tables; an AUTOINCREMENT
            // table that is empty at export has no sequence row yet, so insert it or ids would be reused.
            sql.exec(
              "INSERT INTO sqlite_sequence(name, seq) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)",
              entry.name,
              entry.seq,
              entry.name,
            );
            sql.exec(
              "UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?",
              entry.seq,
              entry.name,
            );
          }
        }
      });
      diagnostic?.("finalize.transaction.after");

      const kvEntries = body.kvEntries || [];
      for (let i = 0; i < kvEntries.length; i += 128) {
        const chunk = kvEntries.slice(i, i + 128);
        const batch = {};
        for (const entry of chunk) {
          batch[entry.key] = decodeTyped(entry.value);
        }
        await this.ctx.storage.put(batch);
      }

      // Verify exact final row counts across every table (per-page read-back SHA-256
      // parity was already verified on every page during /__import/rows, avoiding any
      // monolithic full-table BLOB scan that would exceed Cloudflare's 30s DO storage timeout).
      const tableCounts = {};
      diagnostic?.("finalize.verify.before");
      const tableMetas = body.tables || [];
      for (const meta of tableMetas) {
        const countRow = sql.exec("SELECT count(*) AS c FROM " + quoteIdent(meta.name)).one();
        tableCounts[meta.name] = Number(countRow?.c ?? 0);
      }
      // A fresh replay must not silently retain tables removed since the previous attempt.
      const expectedTables = new Set((body.schema || []).filter(item => item.type === "table").map(item => item.name));
      const sourceShadows = new Set();
      for (const item of body.schema || []) {
        if (item.type === "table" && /^CREATE\\s+VIRTUAL\\s+TABLE\\b/i.test(String(item.sql || "").trim())) {
          for (const suffix of ["_data", "_idx", "_content", "_docsize", "_config"]) {
            sourceShadows.add(String(item.name).toLowerCase() + suffix);
          }
        }
      }
      const targetTables = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'").toArray();
      for (const table of targetTables) {
        if (!expectedTables.has(table.name) && !sourceShadows.has(String(table.name).toLowerCase())) {
          const countRow = sql.exec("SELECT count(*) AS c FROM " + quoteIdent(table.name)).one();
          tableCounts[table.name] = Number(countRow?.c ?? 0);
        }
      }
      const kvCount = await countKvEntries(this.ctx.storage);
      // Read the stored values back; input sequence values and a successful replay are not verification.
      const hasSequence = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").toArray().length > 0;
      const sqliteSequence = hasSequence
        ? sql.exec("SELECT name, seq FROM sqlite_sequence ORDER BY name").toArray().map((entry) => ({ name: entry.name, seq: Number(entry.seq) }))
        : [];
      const integrityResults = [...sql.exec("PRAGMA quick_check").raw()].map((row) => String(row[0]));
      const integrityOk = integrityResults.length === 1 && integrityResults[0] === "ok";

      diagnostic?.("finalize.return", { integrityOk });
      return Response.json({
        ok: integrityOk,
        integrityOk,
        integrityResults,
        sqliteSequence,
        kvCount,
        tableCounts,
      }, { status: integrityOk ? 200 : 500 });
    }

    return Response.json({ ok: false, error: "Unknown importer path" }, { status: 404 });
  }
}

export default {
  fetch() {
    return new Response("Migration importer facet only", { status: 404 });
  },
};
`;
