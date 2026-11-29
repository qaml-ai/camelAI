# Durable Objects

Read this reference when changing persistent state, migrations, object identity, transactions, or WebSockets.

## Preserve the Vertical Slice

The CRUD scaffold includes a working Durable Object, binding, migration, route loader/action, and UI. Rename and extend that slice consistently. Do not create a parallel database layer while leaving the example item store active.

Keep these three surfaces aligned:

1. The exported Durable Object class in `workers/`.
2. `durable_objects.bindings` in `wrangler.jsonc`.
3. A migration with `new_sqlite_classes` for every new SQLite-backed class.

```jsonc
{
  "durable_objects": {
    "bindings": [{ "name": "ORDERS", "class_name": "OrderStore" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["OrderStore"] }]
}
```

## SQLite API

Durable Object SQLite is not D1. Pass parameters directly to `exec` and read the cursor:

```ts
const rows = this.ctx.storage.sql
  .exec("SELECT * FROM orders WHERE status = ?", status)
  .toArray();

const order = this.ctx.storage.sql
  .exec("SELECT * FROM orders WHERE id = ?", id)
  .one();
```

Do not use `.prepare()`, `.bind()`, `.all()`, `.first()`, `.run()`, or `.batch()`.

Initialize idempotently in the constructor with `CREATE TABLE IF NOT EXISTS`. Use `transactionSync` when several writes must commit atomically:

```ts
this.ctx.storage.transactionSync(() => {
  this.ctx.storage.sql.exec("UPDATE accounts SET balance = balance - ? WHERE id = ?", amount, from);
  this.ctx.storage.sql.exec("UPDATE accounts SET balance = balance + ? WHERE id = ?", amount, to);
});
```

Use `ctx.storage.kv` for simple object-local configuration or session values. It is synchronous; do not add `await`.

Calls made through a Durable Object binding are RPCs and always return promises, regardless of
whether the class method is synchronous. Await the stub result before serializing or rendering it:

```ts
const stub = context.cloudflare.env.ORDERS.getByName("global");
const summary = await stub.summary();
return Response.json(summary);
```

Passing `stub.summary()` directly to `Response.json` serializes a promise-like RPC handle rather
than the data and can still return HTTP 200, so verify the response body shape and values.

## Indexing, Rollups, and Data Scale

Durable Object SQLite bills per row read and written, so unindexed full-table scans on large tables become slow and expensive quickly:

- Add `CREATE INDEX IF NOT EXISTS` in the constructor for every column used in `WHERE`, `JOIN`, `GROUP BY`, `ORDER BY`, or `DELETE` predicates (especially dates, foreign keys, invoice/order IDs, and status columns). Prefer composite indexes matching your primary filter and grouping columns (for example, `(ship_date, carrier)`).
- Keep indexes selective—every secondary index adds a row write on insert or update, so avoid indexing unused columns or low-cardinality flags.
- For tables expected to exceed ~100k rows, maintain pre-aggregated daily, weekly, or category rollup tables updated on ingest (or cache summary queries) rather than full-scanning raw line items on every dashboard load.
- Do not mirror millions of rows from an external database or warehouse into DO SQLite just to aggregate them locally, and do not store multi-million-row uploaded CSV/Excel datasets exclusively as raw DO SQLite rows. Query the connection directly or use the `ANALYSIS` (DuckDB over R2) binding—see `CONNECTIONS-AND-STORAGE.md`.

## Object Identity

A Durable Object instance owns an isolated database. Choose the id/name from the intended tenancy boundary—workspace, user, room, document, or another domain key. Do not accidentally route every user to one global instance unless shared state is the product requirement.

## Hibernatable WebSockets

Use `ctx.acceptWebSocket(server)` rather than `server.accept()` when idle connections should hibernate. Implement `webSocketMessage`, `webSocketClose`, and `webSocketError`; recover required per-socket metadata with `serializeAttachment`/`deserializeAttachment` because in-memory fields disappear during hibernation.

Use tags with `ctx.getWebSockets(tag)` for targeted broadcast and auto-responses for heartbeat traffic that should not wake the object.
