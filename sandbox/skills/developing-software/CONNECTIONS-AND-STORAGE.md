# Connections and Object Storage

Read this reference when an app uses workspace connections, databases, external providers, uploads, or R2.

## Workspace Connections

Use the virtual `CONNECTIONS` binding. Credentials remain behind the platform binding and must never be copied into app source or environment variables.

The deployed binding is an RPC service with fixed methods such as `find`,
`methods`, and `invoke`. For method-style calls, wrap it with the scaffolded
`createConnections()` helper. Do not access `context.cloudflare.env.CONNECTIONS[alias]`
directly: Cloudflare RPC interprets the alias as an RPC method name.

Resolve one connection with `find`; use `methods` when the app needs the full
catalog or schemas:

```ts
import { createConnections } from "~/lib/connections";

const binding = context.cloudflare.env.CONNECTIONS;
const connections = createConnections(context.cloudflare.env);
const stripe = await binding.find("stripe");
const result = await connections[stripe.alias]
  .listCustomers({ limit: 10 });
```

Database-style connections expose `query({ query })`. Custom `other`
connections expose authenticated `fetch(input, init)` through the same helper:

```ts
const custom = await binding.find({ type: "other" });
const response = await connections[custom.alias].fetch("/v1/items", {
  method: "GET",
});
```

Prefer an id or alias when several connections can share a provider type;
ambiguous name/type lookup should fail instead of silently choosing one.

When a connection or method comes from user input, validate it against `CONNECTIONS.methods()` before invocation.

`js_exec` already provides a proxied `env.CONNECTIONS`, so its call shape is
deliberately different from a deployed Worker's raw RPC binding. Use it to
inspect and smoke-test workspace connections while developing:

```ts
const entry = await env.CONNECTIONS.find("clickhouse");
return await env.CONNECTIONS[entry.alias].query({ query: "SELECT 1 AS ok" });
```

## R2

Use R2 for files, images, blobs, exports, and other large unstructured objects. Use Durable Object SQLite for relational/queryable application data.

Declare a project-specific bucket name:

```jsonc
{
  "r2_buckets": [
    { "binding": "UPLOADS", "bucket_name": "my-app-uploads" }
  ]
}
```

Access it through `context.cloudflare.env`:

```ts
await context.cloudflare.env.UPLOADS.put(key, file.stream(), {
  httpMetadata: { contentType: file.type },
});

const object = await context.cloudflare.env.UPLOADS.get(key);
if (!object) throw new Response("Not found", { status: 404 });
return new Response(object.body, {
  headers: { "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream" },
});
```

Use multipart upload for large objects and stream bodies (`file.stream()`, `object.body`) rather than buffering large (>32 MB) objects with `.arrayBuffer()` or `.text()`. Validate object keys and content types; do not expose raw workspace R2 keys or accept arbitrary traversal-like paths.

## Large Analytics and DuckDB (`ANALYSIS`)

For multi-million-row analytics, large connected-warehouse queries, or large user-uploaded CSV/Excel/Parquet datasets, use the virtual `ANALYSIS` binding (Python + DuckDB + Polars + Pandas + PyArrow + OpenPyXL in an isolated container) instead of copying millions of raw rows into Durable Object SQLite.

Declare `ANALYSIS` under `services` in `wrangler.jsonc` (the platform rewrites it to an app-isolated `AnalysisAppService` binding at deploy time):

```jsonc
{
  "services": [
    { "binding": "ANALYSIS", "service": "analysis" }
  ]
}
```

Pass dynamic values through `params` (never string-interpolate user input into Python/SQL) and print JSON to `stdout`:

```ts
const res = await context.cloudflare.env.ANALYSIS.runCode({
  code: `
import duckdb, json
con = duckdb.connect()
rows = con.execute(
    "SELECT carrier, COUNT(*) AS n, ROUND(SUM(net_amount), 2) AS spend "
    "FROM read_parquet(?) WHERE ship_date >= ? GROUP BY carrier ORDER BY spend DESC",
    [params["path"], params["since"]],
).fetchdf().to_dict(orient="records")
print(json.dumps(rows))
`,
  params: { path: "/r2/freight-data/invoices/*.parquet", since: "2026-01-01" },
});
if (!res.ok) throw new Error(res.error ?? res.stderr ?? "Analysis query failed");
const data = JSON.parse(res.stdout ?? "[]");
```

Two mount roots are available **read-only** inside `ANALYSIS.runCode` (no outbound network egress):

1. **Connected database/warehouse exports (`/<r2_key>`):** SQL databases (Postgres, MySQL, Neon, PlanetScale), ClickHouse, and BigQuery connections expose `connections[alias].export({ query })`, which streams the full result to R2 without row caps and returns `{ ok, r2_key }` (BigQuery exports additionally return `rows` and `columns`, which lets you handle empty `rows === 0` NDJSON exports without calling `read_json_auto`). Check `await context.cloudflare.env.ANALYSIS.listConnections()` for `exportable` and `exportFormat` (`parquet` → `read_parquet`, BigQuery `ndjson` → `read_json_auto`), then read `'/' + params["r2_key"]` in DuckDB.
2. **App virtual R2 buckets (`/r2/<bucket_name>/<key>`):** Only the `r2_buckets` explicitly declared by this app in `wrangler.jsonc` are mounted into its isolated `ANALYSIS` container (each at `/r2/<bucket_name>`); apps that do not bind any R2 bucket have no `/r2` mount. Any object written to a bucket bound to the app (with `bucket_name: "my-bucket"`) is readable in `ANALYSIS.runCode` at `/r2/my-bucket/<key>`. For large user-uploaded files, store the uploaded CSV, Excel, or Parquet files in R2, query them with DuckDB via `ANALYSIS`, and keep only metadata and small pre-aggregated rollups in Durable Object SQLite.
