# Read-only SQL migration verification

`verify-dynamic-migration.ts` compares each listed source Durable Object with its
already-running destination facet. It writes a local receipt containing row counts,
SHA-256 content hashes and schema hashes for every declared SQL table. Duplicate
rows, SQL types, blobs, NULs, and 64-bit integers are preserved by the checksum.
Each side captures its tables in one SQLite statement; the source is read again
after the destination, and a changed source makes the result a mismatch.

The source uses Cloudflare's SQL query API, with generated SELECT statements only,
and requires `rows_written: 0` for every response. It never calls the source app,
its constructor, a shim, or an import. Source namespace and stored object IDs must
already occur in the Cloudflare inventory for the exact script and class.

The destination route requires a signed exact identity, an existing terminal
migration marker for the same source hex, and no copy checkpoint. It does not
initialize or resolve identities. Its facet startup callback always throws: a
cold/missing facet or a warm wrapper predating this feature is **unverifiable**.
The operator must not warm it with an app request or abort it to obtain a receipt.
Natural customer traffic may make it observable later. The wrapper reads native
SQL without importing the customer module or running metering callbacks.

This is an observational **SQL** receipt, not a cutover permit. It excludes
Durable Object KV, alarms and hidden rowids. Source and destination are observed
at different instants; equal before/after source hashes cannot rule out an ABA
write. `cutoverAuthorized` is always `false`. Mismatches, unavailable destinations,
truncated API responses, changed schemas and the 4 MiB inspection response budget
fail closed. No automatic repair, retry import, flip or rollback is attempted.

## SECLOCK manifests and commands

These source identities are the **2026-11-30 runbook baseline**, not freshly
verified production state. The verifier independently checks that each exists
before querying it. The new dispatcher observation endpoint must have been
separately reviewed and deployed before these commands can return a destination
receipt. This PR does not deploy it.

Create `/tmp/accounts-verify.json` locally:

```json
{
  "version": 1,
  "env": "prod",
  "script": "accounts-by-state--gmie6a",
  "instances": [{
    "className": "AccountsCache",
    "namespaceId": "9b2d8ef2d4ab425ca288609d39b49a27",
    "sourceHexId": "bdb5e4b4391a950c6175c5c5dee99e3f16a641887a3c081b3e1735cef1c7968d",
    "objectId": "name:global"
  }]
}
```

Load the existing environment file without printing its contents, and explicitly
name the HMAC file. The HMAC file is read only after exact-script and manifest
validation; its contents never enter command output or the receipt. Operators
who already have `MIGRATION_HMAC_SECRET` in the environment can omit the file flag.

```bash
COMPLETE_ENTERPRISE_SCRIPT=accounts-by-state--gmie6a \
  bun --env-file="$HOME/projects/chiridion/.dev.vars" scripts/verify-dynamic-migration.ts --env prod \
  --script accounts-by-state--gmie6a --manifest /tmp/accounts-verify.json \
  --hmac-secret-file "$HOME/.config/chiridion/migration-hmac-secret" \
  --out /tmp/accounts-sql-receipt.json
```

The corresponding PO ACK manifest is:

```json
{
  "version": 1,
  "env": "prod",
  "script": "po-ack-validator--gmie6a",
  "instances": [{
    "className": "ValidationStore",
    "namespaceId": "907d2ba9758d4c3b8c6efe985afe6f5f",
    "sourceHexId": "8ca19d869e04e7bfcc1db7d8a1cc52583a9b9e7c42d534ca3c2808082b4b369d",
    "objectId": "name:default"
  }]
}
```

Save it as `/tmp/po-ack-verify.json`, then the read-only command is:

```bash
COMPLETE_ENTERPRISE_SCRIPT=po-ack-validator--gmie6a \
  bun --env-file="$HOME/projects/chiridion/.dev.vars" scripts/verify-dynamic-migration.ts --env prod \
  --script po-ack-validator--gmie6a --manifest /tmp/po-ack-verify.json \
  --hmac-secret-file "$HOME/.config/chiridion/migration-hmac-secret" \
  --out /tmp/po-ack-sql-receipt.json
```

PO ACK currently has no known terminal destination, so an unavailable result is
expected; this command must not be used to create one. Receipts use exclusive
local file creation to preserve prior evidence. Choose a new output filename
for another observation. Any non-match exits nonzero. Stop on a mismatch or
unavailable result and retain the receipt; aborting the verifier requires no
production cleanup because it made no production writes.
