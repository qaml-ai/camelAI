# Completing lazy WfP migrations

`complete-lazy-migrations.ts` can finish every listed source instance without
knowing its name. Enterprise/protected apps remain excluded by default. Run this only after
deploying the dispatcher implementation with `hexRoutingVersion: 1`.

The hex supervisor durably chooses one destination. A background import chooses
its own hex facet; a first named request can choose its existing name facet.
Later names attach through a persistent forwarding record, with no row copying.
The hex coordinator permits only one name and fences tenant admission. Existing
named or hex state stays authoritative; ambiguous historical copies retain the current owner for serving and are flagged for review. Finished imports
ignore `resume`, and destinations that admitted tenant work refuse reimport.
Apps without the routing marker or an existing durable route retain the original
bounded lazy-import path, including support for older shims. After the routing
marker is published, all first-access adoption requires the O(1) resolver.
Legacy bare-name aliases retain their original physical facet IDs. Routing
failures return promptly; they never trigger a fallback copy over an adopted
destination. Keep the marker for partially imported apps as well as flipped apps.

Each real run refreshes the complete generated export shim, including the signed,
namespace-only `resolve-id` endpoint and freeze diagnostics. It preserves its
modules, namespace bindings, application secrets and import optimizations, and
aligns the embedded migration HMAC key with the authenticated completer key. It then writes the persistent
`dynamic-bundles/<app>/hex-routing.json` marker. The import uses the normal bounded
pages, checkpointing, counts, digests, integrity check, `sqlite_sequence` and alarm
restoration. Calls have a 20-second work budget, a 30-second client timeout, and
at most 40 rounds per instance per run. A stopped or failed run can be rerun with
the same command; it never requests `force`.

The app flips only after every listed instance reports a durable terminal state
for the exact source hex. New imports require a matching verification receipt;
empty sources use the empty terminal marker. Historical terminal imports without
receipts are reported as `legacy_terminal` and preserved rather than reimported.
The final pass checks receipts again; it does not compare a live destination to
the frozen source, since tenant writes and alarms may already have advanced it.

Export `CF_API_TOKEN` (or `CLOUDFLARE_API_TOKEN`) and `MIGRATION_HMAC_SECRET` through
the usual secure operator environment. The following are operator commands, not
commands run during implementation:

```bash
bun scripts/complete-lazy-migrations.ts --env prod --all --dry-run --out /tmp/hex-plan.json --log-file /tmp/hex-plan.jsonl
bun scripts/complete-lazy-migrations.ts --env prod --all --limit 5 --concurrency 1 --out /tmp/hex-canary.json --log-file /tmp/hex-canary.jsonl
bun scripts/complete-lazy-migrations.ts --env prod --all --concurrency 3 --out /tmp/hex-all.json --log-file /tmp/hex-all.jsonl
```

The canary selects the first five eligible apps in sorted order. Review its
`app_done` events and JSON report before running all remaining apps. Failures keep
the app in `dynamic_migrating` and cause a nonzero exit. All reports are local.

## One explicitly approved enterprise app

An operator can select exactly one enterprise/protected app by setting
`COMPLETE_ENTERPRISE_SCRIPT` to the exact `--script` value. This is required for
both a dry run and a real run; it cannot be combined with `--all`, and a mismatch
fails before credentials, network requests, or local report writes. Selection
reads only the named registry key. The authorization is checked again before
the shim refresh and registry flip. `freight-analyzer--gmie6a` remains excluded,
even with an exact opt-in. The existing `COMPLETE_INTERNAL_TEAM_ORGS=1` option
continues to apply only to the internal-team allowlist.

```bash
COMPLETE_ENTERPRISE_SCRIPT=accounts-by-state--gmie6a \
  bun scripts/complete-lazy-migrations.ts --env prod \
  --script accounts-by-state--gmie6a --dry-run --concurrency 1 \
  --out /tmp/accounts-plan.json --log-file /tmp/accounts-plan.jsonl
```

After reviewing the plan and independently approving the production operation,
the same command without `--dry-run` completes that one app. A real run still
refreshes the source shim, writes the routing marker, imports instances and
flips the registry; the opt-in does not change those steps or establish that an
app can tolerate the refresh. It accepts only `dynamic_migrating` apps, so it
does not republish an app that is still on WfP.

## Accept an already-serving Dynamic destination

Use `accept-dynamic-destination.ts` when the verifier has observed the same SQL
schema on both copies and the operator has decided to retain the live Dynamic
data. The tool takes the verifier's exact-environment receipt from the last six
hours. It accepts different contents and row counts. Each destination must
contain application SQL rows, have terminal migration state for that source ID,
and have admitted ordinary tenant work. The receipt is local operator evidence.
Keep it with the dry-run output and pass the original file to execution.

The dry run inventories the exact app's WfP DO namespaces and aliases, and
requires a receipt entry for every stored source. Signed physical status checks
inspect the receipt destination and its legacy hex and bare-name counterparts
without forwarding or starting tenant code. Imports, checkpoints, holds,
unsettled legacy routes and competing physical copies stop execution. A retained
hex-routing marker also stops execution because workloads using it still depend
on the WfP shim for future name resolution.

Execution requires `--execute` and repeats the checks. It uses the same registry
flip as the normal completer. For Accounts, the recorded R2 pointer is absent,
so the flip is one atomic write of `script:accounts-by-state--gmie6a` in KV. If
an eligible app already has a matching migrating R2 pointer, the shared flip
updates it before KV. Both records continue to target the same Dynamic copy.
Cloudflare has no cross-store transaction for R2 and KV. If the KV write fails
after the pointer update, rerun the checks and complete the KV write with a
fresh receipt. If KV already reports `dynamic`, verify the outcome before
taking further action. Coordinate the run with other app deployments and
migration operations since KV does not support compare-and-swap. The normal
runtime-mode change can remount the Dynamic facet on subsequent access.

The production operator needs the dispatcher version that supports the signed
physical status view. Run from the reviewed checkout with `bun` on `PATH`.
The verifier returns exit 1 for observed content differences and writes the
receipt in that case. The cutover preflight independently rejects incomplete or
invalid receipts.

```bash
app=accounts-by-state--gmie6a
secrets="$HOME/projects/chiridion/.dev.vars"
hmac="$HOME/.config/chiridion/migration-hmac-secret"
run_dir=$(mktemp -d /tmp/accounts-cutover.XXXXXX)
receipt="$run_dir/accounts-sql-receipt.json"

COMPLETE_ENTERPRISE_SCRIPT="$app" \
  bun --env-file="$secrets" scripts/verify-dynamic-migration.ts --env prod \
  --script "$app" --manifest "scripts/migration-manifests/$app.json" \
  --hmac-secret-file "$hmac" --out "$receipt" || test -s "$receipt" || exit 1

COMPLETE_ENTERPRISE_SCRIPT="$app" \
  bun --env-file="$secrets" scripts/accept-dynamic-destination.ts --env prod \
  --script "$app" --accept-destination --receipt "$receipt" --hmac-secret-file "$hmac"
```

After reviewing the plan and confirming the observed destination should be
authoritative, execute the same exact-app command while the receipt is fresh.

```bash
COMPLETE_ENTERPRISE_SCRIPT="$app" \
  bun --env-file="$secrets" scripts/accept-dynamic-destination.ts --env prod \
  --script "$app" --accept-destination --receipt "$receipt" --hmac-secret-file "$hmac" --execute
```

The only remote writes are the shared registry flip's routing records. The WfP
source remains a backup with its existing code and data intact.

## Normal completer estimates and retention

Dry run makes read-only requests. It reports instances, resolvable and
hex-importable counts, and bytes where the namespace objects API supplies them.
With the HMAC secret it also obtains source row counts and probes dispatcher/shim
capabilities. Missing byte/count metadata is explicitly unknown. Cost is an
estimated base write count at [$1 per million rows](https://developers.cloudflare.com/durable-objects/platform/pricing/); indexes, FTS rebuilds,
metadata/checkpoints, retries and included allowances are excluded. It is not an
upper bound or a bill.

Do **not** delete the WfP export shim, its DO namespace, or the hex routing marker
after flipping to `dynamic`. Cold names still resolve through that shim, even
after future app redeploys. Cleanup requires a separate plan which eliminates
that dependency for all future name lookups; this tool performs no cleanup.

## Import failures and safe retries

Every failed import reports `errorCode`, a fixed safe `error` message, `phase`,
`retryable`, and (when retryable) `retryAfterSeconds`. The script records these
plus `httpStatus` on the instance and in its JSONL import event. It reads at most
8 KiB of a reply and never records the raw body. Retryable failures return HTTP
503 and `Retry-After`; a rerun uses the existing checkpoint and never forces an
already served destination to reimport. Unknown HTTP 5xx failures are retryable
but retain `IMPORT_UNKNOWN`, rather than being mislabeled as a shim failure.

The dispatcher emits `tenant_import_failure` and the existing
`tenant_router_diagnostic` spans for all imports, with hashed identities,
component, phase, code and elapsed time. Hard isolate termination (for example
`exceededMemory`) cannot execute a catch block or return a structured envelope;
its last phase markers and the client's HTTP/transport failure remain evidence.

These were the paths through the import route's old generic HTTP 500 catch:

| Failure path | Code family / retry | Instance-specific explanation |
| --- | --- | --- |
| Missing supervisor/loader/dispatch/HMAC binding | `IMPORT_CONFIGURATION_ERROR`, no | Usually affects an environment, not selected instances. |
| Identity mismatch, stale ownership, cycle, conflicting state, destination already served | `IMPORT_ROUTING_GUARD`, `LEGACY_*`, `IMPORT_DESTINATION_ACTIVE`; no, except control timeout | Depends on each instance's durable metadata. Existing copies are preserved. |
| Supervisor state/checkpoint/storage or alarm operation | `IMPORT_CHECKPOINT_ERROR`, `IMPORT_STORAGE_ERROR`, or `IMPORT_UNKNOWN` | May differ by instance; known transient storage errors and unknown 5xx can resume. |
| WfP freeze/export/verification HTTP, transport, unavailable old shim, or malformed reply | `IMPORT_SHIM_*`, `IMPORT_NETWORK_ERROR`, `IMPORT_TIMEOUT`, `IMPORT_MALFORMED_RESPONSE` | Old isolates and instance-specific export failures can explain a mixed app. HTTP 401/403 is nonretryable `IMPORT_ACCESS_DENIED`. |
| Schema replay or row insertion | `IMPORT_SCHEMA_ERROR`, `IMPORT_SQL_ERROR`; no | Different schemas/rows may fail; the source and checkpoint remain intact. |
| KV import, finalize, page digest, counts, sequence, integrity check | `IMPORT_STORAGE_ERROR` or `IMPORT_INTEGRITY_ERROR` | Different instance state can fail verification. Integrity failures do not permit cutover. |
| Conflict hold/cancel before commit | `LEGACY_*` or `IMPORT_CANCELED` | Depends on the target's coordination state; cancellation is retryable. |
| Runtime reset/OOM or unclassified exception | `IMPORT_RUNTIME_RESET` or `IMPORT_UNKNOWN`, retry | A single oversized row/KV value can still exceed memory despite byte-bounded pages. A hard kill may only produce a platform response. |

Two confirmed source defects are fixed: verification now permits a missing
`sqlite_sequence` row on both sides for an AUTOINCREMENT table that has never
received an insert; a one-sided row or different value still fails. Also,
`/verify-counts` falls back to the legacy, whole-database `/verify` only after
explicit HTTP 404/405, never after a transient 5xx/network failure. The former
can explain many small/unused instances failing while populated instances pass;
the latter could amplify a transient failure into memory pressure. The supplied
production counts alone do not prove either caused a particular failed import.

A `pendingByHex` import streams directly from the WfP shim into the importer
facet. It does not read a migration dump or the app bundle from R2, and it
short-circuits the legacy-routing-marker R2 check. Concurrent `r2_get` failures
can come from request-time bundle/secret/marker loads and are not proof of a
missing dump in this background path. Non-hex imports can still read the routing
marker; known R2 read failures receive `IMPORT_R2_READ_FAILED`.

Run these on a throwaway Sprite from the committed tree, sequentially (never
copy `.dev.vars` or secrets):

```bash
bun run test:run -- tests/import-errors.test.ts
bun run test:run -- tests/complete-lazy-migrations.test.ts
bun run test:run -- tests/router-diagnostics.test.ts
bun run test:workers -- workers/main/tests/dispatcher-import-diagnostics.test.ts
bun run test:workers -- workers/main/tests/dispatcher-dynamic-migration.test.ts
bun run test:run --config vitest.dispatcher-rpc.config.ts
```

The standalone RPC suite uses real workerd boundaries with synthetic storage
and both shim versions. It has not reproduced production's former
hung-invocation cancellation.

## Persistent freeze failures

`shim_ready` / `already_current` used to check only that the installed source had
an identity resolver. It did not probe a DO or compare HMAC keys. Current runs
regenerate the whole recognized generated shim from the installed API binding
metadata and the completer's current key, and label that event
`installed_source_only`. No old HMAC, binding-map, or secret-list constant needs
to be parsed. In particular, the first six generator revisions predate
`SECRET_NAMES`. Every historical exported class stays exported, including
unbound classes; namespace bindings, other bindings, application secrets, extra
modules, and assets are preserved without storage migrations. The old discovery
callback literal is preserved where readable, with the current environment's
callback as a fallback. Non-shim/rolled-back scripts are refused with
`errorCode: SHIM_NOT_GENERATED` before any upload.
No source check can prove that an already-resident DO has switched implementations.

Historical classes can remain exported after their application binding was removed.
Their objects still appear in the namespace inventory, but the shim cannot address
them and returns `WFP_IDENTITY_INVALID` before it validates the hex ID. During a
real-run refresh, the operator now finds each such class's existing namespace by
exact script, dispatch namespace, and class, then adds a migration-only binding to
that namespace ID. It refuses missing or ambiguous namespace metadata before any
upload. This neither creates a namespace nor changes or discards stored data; the
objects still go through the normal import and verification gates. A read-only
investigation must not refresh the shim or infer an empty object from this error.

Before version 2 the only explicit 503 reachable at `/__migrate/freeze` was failed
HMAC verification in the source DO: missing headers, invalid/expired timestamp,
or mismatched signature/key. The other explicit 503 was public maintenance
traffic outside `/__migrate/*`, unreachable through the dispatcher's fixed freeze
URL. A stale baked-in key (including historical whitespace) is therefore a strong
code-level explanation for specific apps failing every retry. This is not a
production diagnosis without their new error codes.

Version 2 returns only fixed, bounded `reason` strings, `errorCode`, `phase`,
`retryable`, and `shimVersion`. Matching headers let the dispatcher retain the
specific failure without consuming any source/tenant error body. Source and
supervisor logs record the phase and code without tenant content.

| Condition | Error code |
| --- | --- |
| Missing auth headers | `WFP_AUTH_MISSING` |
| Invalid or stale timestamp | `WFP_AUTH_TIMESTAMP_INVALID`, `WFP_AUTH_TIMESTAMP_EXPIRED` |
| Wrong HMAC key/signature | `WFP_AUTH_SIGNATURE_MISMATCH` |
| Missing binding or invalid namespace ID | `WFP_BINDING_NOT_FOUND`, `WFP_IDENTITY_INVALID` |
| Missing fetch handler / HTTP 404 or 405 | `WFP_DO_NOT_READY` |
| Error or non-shim reply from an old/unversioned handler | `WFP_DO_UNVERSIONED_RESPONSE` |
| Source memory failure / runtime interruption | `WFP_DO_MEMORY_LIMIT`, `WFP_DO_RUNTIME_RESET` |
| Freeze marker, schema/counts, KV count, alarm read | `WFP_FREEZE_STORAGE_FAILED`, `WFP_FREEZE_SCHEMA_FAILED`, `WFP_FREEZE_KV_FAILED`, `WFP_FREEZE_ALARM_FAILED` |
| Malformed version-2 freeze or wrong returned hex | `WFP_FREEZE_PAYLOAD_INVALID`, `WFP_FREEZE_IDENTITY_MISMATCH` |
| Other caught shim exception | `WFP_SHIM_INTERNAL` |

The current shim never constructs or calls the original tenant class. Original
DO code can run only in a resident old implementation. A pending alarm is read,
not rejected, and KV-only storage is supported. Name/hex disagreement normally
selects another object rather than producing 503; the dispatcher now rejects a
returned hex that differs from the explicitly requested hex before importing.

A separate correctness bug is fixed: `getSql()` no longer treats arbitrary SQL
access/database-size exceptions as proof of KV-only storage. Only a known
unsupported backend or absent SQL is accepted as KV-only; operational errors
stop the import with a schema failure instead of hiding SQL state. A hard isolate
kill may still prevent its own failure envelope; its caller's rejection and last
phase marker are the remaining evidence.

Version 3 adds a fixed allowlist of `errorName` values to every shim failure and
rebuilds every failed source response, including an empty versioned 503. Bare
source 503s become `WFP_DO_HTTP_ERROR`; caught constructor or
`blockConcurrencyWhile` initialization failures become
`WFP_DO_INITIALIZATION_FAILED`. An outer fetch rejection without a more specific
runtime diagnosis becomes `WFP_SHIM_FETCH_FAILED`.

The current code has no deliberate bare freeze-503 branch. A broad
`IMPORT_SHIM_HTTP_ERROR` did not prove an empty source body: older supervisor
code discarded error bodies and native RPC rejection could discard Error
properties. The supervisor now reads at most 4 KiB for at most one second,
preserves only allowlisted JSON fields, and returns import failures as plain
data across RPC. The completer writes `import_error_body` with that sanitized
body, `errorName`, `sourceHttpStatus`, `shimVersion`, and `responseKind`.
Original arbitrary error text is never logged. `responseKind` distinguishes
coded JSON, empty/non-JSON/unrecognized JSON, oversize, timeout, read failure,
and transport failure.

The legacy `IMPORT_SHIM_NOT_READY` bucket means a missing fetch handler, 404/405,
non-shim payload, malformed JSON at freeze, or exhaustion of the old readiness
loop. A successful script upload (`shim_ready`) proves installed source only,
not that every resident DO has adopted that code. Current responses distinguish
`WFP_DO_NOT_READY`, `WFP_DO_UNVERSIONED_RESPONSE`, and
`WFP_FREEZE_PAYLOAD_INVALID`; a pending alarm or KV-only storage is not itself
a not-ready condition.
