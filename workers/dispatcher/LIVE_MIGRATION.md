# Live WfP copy: staged implementation, production blocked

This opt-in prototype reuses and reviews the live-copy implementation from
`codex/zero-downtime-do-migration`. It is **not a production zero-downtime approval**.
The CLI rejects production mutations before credentials, requests or journal writes;
the signed dispatcher control route independently rejects live-copy actions in
production/unknown namespaces. Ordinary deployment exclusion locks remain available.
Staging additionally requires `LIVE_MIGRATION_SCRIPT` to name exactly
one app. The operator must match `COMPLETE_ENTERPRISE_SCRIPT` and `--script`.

## Copy and ownership

The WfP wrapper retains the customer default handler, class implementations and
bindings. It runs ordinary requests while SQL triggers record committed changes
in the source transaction. Bounded snapshot pages are hashed independently on
both sides; changed rows and KV keys are replayed idempotently. Checkpoints retain
the generation, cursors and verified ranges. Retry resumes that generation;
another generation, a historical migration or admitted destination work refuses
before the destructive importer is mounted.

After catch-up, an admission gate queues new object calls and drains admitted
fetch/RPC calls, streams, alarms and registered `ctx.waitUntil` work. Already
admitted code keeps write access while draining. Only then does final replay and
verification run. A mismatch never invokes the ownership-commit callback.

The per-object R2 ETag decision is the ownership linearization point. Preparation
persists source pending ownership and destination recovery/alarm state before
the decision. Commit and expiry compete on the same ETag. Before commit the
source owns writes; after commit its durable marker/authority reconciliation
forwards calls to the destination. An uncertain authority never permits reopening
the source writer. A crash before commit can release the source after the authority
aborts; a crash after commit reconciles to Dynamic. App-wide R2/KV routing is only
updated after the inventoried objects commit; stale WfP routes use the bridge.
Unknown objects continue to WfP, never to newly empty Dynamic objects.

This is a conditional no-lost-write argument for the supported staged protocol,
not proof of uninterrupted production execution. Customer background work must be
registered and drainable. The source audit rejects module `waitUntil`, ambiguous
RPC fields and WebSockets; it cannot prove arbitrary JavaScript has no detached
timers/promises or out-of-band writes. Source schema changes, unsupported values
and unverifiable tails refuse the switch.

## Abort and rollback

An abort before commit stops tracking and releases the source fence, retaining
the wrapper, ownership tombstone and local journal. It does not upload plain WfP
code. The bridge and migration/deployment exclusion remain for stale callers.
After commit, abort and legacy rollback refuse. There is no reverse sync; operators
must retain both stores and recover forward. The ordinary rollback command is
disabled before network access, including apparently stateless apps: eventual KV
metadata cannot exclude a newer deployment that added a DO. A historical matching
receipt does not prove that no later Dynamic write exists.

## Read-only verification

`scripts/verify-dynamic-migration.ts` checks every manifest source against the
Cloudflare namespace/object inventory, then sends internally generated SELECTs
through the Cloudflare SQL API. No source Worker/DO method is invoked. It compares
per-table row counts, schema hashes and SHA-256 content hashes with a signed
destination read. Values are typed, integers remain text, binary/text bytes are
hex encoded, duplicates are retained, and row ordering does not affect the hash.
A second source observation detects observed source changes during the check.

The destination must have a matching durable terminal migration identity and an
already running facet. The getter never initializes identity, imports, rotates,
or aborts a facet. A cold-facet factory throws before returning a class; a running
pre-feature wrapper without the method also refuses. The wrapper reads captured
native SQL without customer construction, user-module import or quota accounting.
All its storage reads finish synchronously before hashing yields.

Receipts are local files only. They describe declared SQL columns and explicitly
exclude KV, alarms and hidden rowids. They do not claim concurrent source and
destination observations are one atomic snapshot. Every receipt includes
`cutoverAuthorized: false`; it cannot authorize a flip or overwrite newer data.
Missing/cold targets, malformed/truncated responses, changed schemas, unavailable
SQL and content mismatches produce no positive match.

## Unresolved strict zero-downtime boundaries

1. Installing the WfP wrapper can reset in-flight objects on a code update.
   Scheduling an update does not remove that interruption risk.
2. A stale Dynamic route can admit work before wrapper installation and initial
   ownership protection. The new destination guard refuses known old state, but
   it does not serialize that pre-installation admission race.
3. The final fence includes remote authority/storage I/O. Five seconds is its
   configured lease, not a measured millisecond bound on request delay. Authority
   outages must fail closed and can extend waits.
4. An Accounts SQL match cannot explain later Dynamic writes or prove KV/alarm
   parity. Its cold/old destination remains unverifiable without a normal serving
   load of a compatible wrapper; the verifier must never warm it itself.

Do not remove the production execution guards based on synthetic test results.
Resolve these boundaries and rehearse the actual app code and platform deployment
behavior before proposing a production operation. No benchmark result from the
earlier branch is asserted as current validation here.
