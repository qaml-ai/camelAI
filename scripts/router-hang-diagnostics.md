# Tenant router hang diagnostics

Temporary diagnostics for `telegram-loop-bot--hypcaq` and `spinback--j7ao5f`.
They identify the last completed phase across the router, supervisor, legacy
routing and RPC result handling. They do not assume which phase causes the
production cancellation.

## Reported evidence

These are operator observations supplied in the incident request, not verified
by this change. No production requests were made while implementing it.

| Revision | Reported observation on 2026-11-29 (UTC) |
| --- | --- |
| `affbecc74`, dispatcher `2e12f29e` | Faster byte-bounded shim import deployed at 21:19:05. |
| `c42a174d4`, dispatcher `2ff2685a` | Hex-completion routing deployed at 21:24:59. The first reported router cancellation was at 21:28:53. |
| `b01c836f5`, dispatcher `5ad70a6a` | Subsequent fix did not stop the cancellations; approximately 40/minute remained, limited to the two apps above. |

These timestamps do not establish which change caused the failure. The reported
trace has `TenantObjectSupervisorDO.jsrpc` complete successfully
before the router is cancelled with “code had hung.” Telegram's aliased import
still returns HTTP 500 while its two hex instances report `already_migrated`.
Spinback was not processed by the completion run and still uses its older shim.

## Reading a trace

Filter console records on `tenant_router_diagnostic`. Correlate `traceId`
across components, then use `spanId` to order each component's phases.
`elapsedMs` measures that span and `traceElapsedMs` measures the shared trace.
The app, class, object and method identifiers are SHA-256 prefixes; arguments,
request bodies and returned tenant values are excluded.

| Last completed phase group | What to inspect next |
| --- | --- |
| Router identity / alias lookup | A hex input may have resolved to a legacy bare-name owner. Compare input and destination identity kinds and hashes. |
| `routing.decision` | Its `reason` distinguishes a durable route or completion marker from `legacy_lazy`, the unmarked old path. A marker can exist before an app flips. |
| `routing.name.source`, `routing.hex.*`, `adoption.*`, `claim.*` | Check whether the hex came from persisted state/checkpoint or the shim, and whether the claim selected an existing owner or failed. |
| `lazy.*`, `import.*`, `prefetch.*`, `importer.*` | The request has not reached tenant code. Inspect source fetch/prefetch, importer page verification and the server-side import error, including the paths changed in `affbecc74`. A missing `prefetch.settle.after` identifies an unfinished cleanup wait. This differs from a router failure after a successful supervisor reply. |
| Facet call or metrics | The supervisor has reached tenant execution or its existing metric flush. Do not infer a completed supervisor RPC merely from a completed facet call. |
| Router `rpc.await.after` | Focus on `envelope.unwrap.*`, materialization, stream/capability ownership and disposal. Source prefetch/import is no longer the active wait for this invocation. |
| `envelope.clone.*`, `materialize.*` | Check whether the value was copied or retained as a live capability. Type/category records contain no tenant value. |
| `stream.*`, `rpc.capability.*` | A returned capability or stream has a different lifetime from a copied DTO. A stream pump can finish after the RPC method returns. |
| `dispose.*.before` without matching `.after` | Identify whether the call pipeline or reply was being disposed. The diagnostics do not add disposal or change its ordering. |
| Router `rpc.finally.after` | Its result helper reached the end of `finally`. Check `release` to distinguish disposal from a retained live capability. If cancellation follows, retain this evidence rather than assuming the supervisor is still running. |

The generated importer emits its own `importer.fetch` span through the trusted
supervisor's hash-only diagnostic header. Its `*.json.before/after` phases
separate request-body parsing from storage work. For row pages,
`rows.transaction.before`, `rows.batches.after`, `rows.readback.before/after`,
`rows.transaction.after`, `rows.digest.before` and `rows.return` distinguish SQL
inserts, parity read-back and digest computation. For finalization,
`finalize.transaction.before/after`, `finalize.verify.before` and
`finalize.return` separate schema/sequence replay from count, KV and integrity
verification. `schema.return` and `kv.return` mark their completed operations.
These records include counts and integrity success only, never SQL, table names,
keys, row values, request bodies or returned data.

An unrefreshed shim alone does not imply a resolver request: an unmarked app
without a stored route uses the old lazy gate, which may already have terminal
state and skip source access. A marked or already-routed app retains adoption
even while still `dynamic_migrating`, to protect partially imported state.

The signed `/__chiridion_migrate/import` endpoint logs its caught error message
and stack server-side, with identifiers and appended source/table payloads
redacted. Other diagnostic error phases record the failure category without
copying arbitrary exception messages. The endpoint's existing HTTP response is
unchanged; diagnostics do not add a returned stack. Inspect claim/state conflicts
before assuming another data import is necessary. Do not use `force` based only
on a cancellation.

## Validation and removal

Run focused tests on a throwaway Sprite from a committed `git archive`; do not
copy `.dev.vars`, environment files, keys or credentials. Run files one at a
time: `tests/router-diagnostics.test.ts`, the RPC lifetime file using
`vitest.dispatcher-rpc.config.ts`, and the focused dispatcher migration/import
files using `vitest.workers.config.ts`. Destroy the Sprite after collecting
results. Test execution belongs on the Sprite, not the shared VM.

Remove this temporary diagnostic instrumentation after the operator has enough
phase evidence. Keep the error-delivery fix: error envelopes are detached into
local scalar-only Errors before disposal, and RPC route-resolution failures now
use the same migration-pending response as fetch (503, Retry-After: 2).

`rpc.error`, `routing.error` and `envelope.unwrap.error` include a fixed
`errorCode` and safe `errorName`; custom tenant names and messages are excluded.
`routing.resolve.settled` is a finally marker and does not establish success.
Inspect `routing.error` for the cause before a retryable migration error is
returned. The production phase evidence alone does not prove a malformed error
field was responsible for the cancellation.
