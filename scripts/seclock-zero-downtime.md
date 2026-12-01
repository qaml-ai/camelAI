# SECLOCK: read-only verification and staged live-copy runbook

No production migration, deployment, app probe or verification was executed while
preparing this change. The IDs in `migration-manifests/` are the 2026-11-30
read-only inventory; the verifier rechecks source membership before querying.
The reviewed dispatcher/wrapper changes must be available before the new signed
destination read can work. Deployment is a separate operator decision.

| App | Historical state | Class / destination identity | Required disposition |
| --- | --- | --- | --- |
| `po-ack-validator--gmie6a` | WfP, 13 source rows | `ValidationStore` / `name:default` | Keep serving WfP; production live copy remains blocked |
| `accounts-by-state--gmie6a` | `dynamic_migrating`, 2 source rows, no receipt | `AccountsCache` / `name:global` | Observe existing target only; no reimport or flip |

## Exact read-only commands

Bun reads `CF_API_TOKEN` from `~/projects/chiridion/.dev.vars`; the verifier
reads the HMAC key from its explicit file without printing it. Keep shell tracing
off; never print or shell-source either file. Run from the reviewed checkout:

```bash
set +x
APP=accounts-by-state--gmie6a
COMPLETE_ENTERPRISE_SCRIPT="$APP" bun --env-file="$HOME/projects/chiridion/.dev.vars" scripts/verify-dynamic-migration.ts \
  --env prod --script "$APP" \
  --hmac-secret-file "$HOME/.config/chiridion/migration-hmac-secret" \
  --manifest "scripts/migration-manifests/$APP.json" \
  --out "/tmp/$APP-sql-receipt-$(date -u +%Y%m%dT%H%M%SZ).json"

APP=po-ack-validator--gmie6a
COMPLETE_ENTERPRISE_SCRIPT="$APP" bun --env-file="$HOME/projects/chiridion/.dev.vars" scripts/verify-dynamic-migration.ts \
  --env prod --script "$APP" \
  --hmac-secret-file "$HOME/.config/chiridion/migration-hmac-secret" \
  --manifest "scripts/migration-manifests/$APP.json" \
  --out "/tmp/$APP-sql-receipt-$(date -u +%Y%m%dT%H%M%SZ).json"
```

PO ACK is expected to be unverifiable because there is no proven terminal
destination. This must not create one. Accounts may be unverifiable if its facet
is cold or its running wrapper predates this method. Do not send app traffic to
warm it as part of the read-only operation. A successful command reports SQL
parity for every listed instance/table, with both content checksums in the local
receipt; mismatch/unavailable returns nonzero. `sqlMatches: true` still has
`cutoverAuthorized: false`, because KV, alarms and concurrent later writes are not
proven. Never turn a missing receipt into a fresh import.

## Staging rehearsal only

Create a synthetic staging fixture through the normal test setup, with the
reviewed dispatcher and `LIVE_MIGRATION_SCRIPT` set to its exact script. Do not
reuse SECLOCK data. For an already prepared fixture named `zdm-fixture--test`:

```bash
APP=zdm-fixture--test
export COMPLETE_ENTERPRISE_SCRIPT="$APP"
bun scripts/live-migrate-do.ts --script "$APP" --env staging \
  --class Store --object name:default --dry-run
bun scripts/live-migrate-do.ts --script "$APP" --env staging \
  --class Store --object name:default --upload-at "$(date -u -d '+2 minutes' +%Y-%m-%dT%H:%M:%SZ)"
# Scheduling is staging only; it does not remove code-update interruption risk.
# Copy alone does not switch ownership.
bun scripts/live-migrate-do.ts --script "$APP" --env staging \
  --class Store --object name:default --rehearse
bun scripts/live-migrate-do.ts --script "$APP" --env staging \
  --class Store --object name:default --switch
```

`--switch` commits this object, then attempts app promotion only after a fresh
inventory. New/untransferred objects retain WfP fallback. `--finish` can retry a
promotion after all objects commit. Do not pass `--fresh`, `force`, or legacy
initial-copy/completer commands for SECLOCK. There is intentionally no executable
production-copy or production-flip command in this runbook.

## Abort and incident steps

Before a staging object commits, run the same exact selection with `--abort`.
That stops tracking and keeps the serving wrapper, local journal and ownership
tombstone. Retain both databases and bundles. After commit, `--abort` refuses;
recover forward. `migrate-dynamic-workers.ts --rollback` also refuses either
SECLOCK DO app, even if a historical receipt matches. Never restore plain WfP
over a live destination: there is no implemented reverse sync. Legacy rollback
execution is disabled for all apps until the current publication can be proven
without relying on eventually consistent metadata; its dry-run remains offline.

For production mismatch, an unavailable read, or an unexpected marker: stop the
operator sequence, save the local receipt and inspect metadata only. Do not
install a shim, refresh a shim, probe normal app URLs, clear a facet, edit a route,
delete a source, or retry via the legacy completer. The 11-29 PO ACK rollback
trigger was not established by the retained findings; the known maintenance-shim
behavior is a code-level hazard, not proof of that incident's cause.
