# Dynamic Worker SQL verification

This operator tool reads WfP source storage through Cloudflare's SQL API and
checks the destination through an HMAC-authenticated dispatcher endpoint. Source
reads never execute the customer constructor. Destination startup is explicitly
allowed: the endpoint uses the exact existing normal-request factory and bundle
key, then invokes the reserved SQL-only snapshot RPC. An ordinary destination
constructor can write as it normally would. The tool never imports migration
data, flips routing, installs a WfP shim, or changes alarms directly.

The production endpoint is opted in only for `accounts-by-state--gmie6a` and
`po-ack-validator--gmie6a`. The staging dispatcher instead opts in to the
synthetic `dyn-verifier-fixture--verifyv2` app using its separate
`STAGING_READ_ONLY_VERIFICATION_HMAC_SECRET` binding.

```bash
COMPLETE_ENTERPRISE_SCRIPT=accounts-by-state--gmie6a \
  bun --env-file=/path/to/.dev.vars scripts/verify-dynamic-migration.ts \
  --env prod --script accounts-by-state--gmie6a \
  --manifest scripts/migration-manifests/accounts-by-state--gmie6a.json \
  --hmac-secret-file /path/to/migration-hmac-secret \
  --out /tmp/accounts-sql-receipt.json
```

Set `CF_API_TOKEN` through the environment file. The secret file is read without
printing its contents. Use the corresponding PO manifest and exact script opt-in
for PO. Receipts are created exclusively with mode 0600; use a new filename each
time. Exit 0 means every manifest instance has `status: sql_match`; exit 1 requires
inspecting the receipt for `mismatch` or `unverifiable`.

`GET /__chiridion_migrate/verify-read` requires exactly `dispatchScriptName`,
`className`, `objectId`, and `sourceHexId`. Its HMAC scope is
`verify-read:<script>:<class>:<object>:<sourceHexId>`, using the existing migration
signature/timestamp headers and key fallback. Non-GET requests receive 405;
invalid auth receives 403; unsafe/unavailable observations receive 409. No request
falls through to public app routing. Redirects are refused by the CLI.

Each table's declared schema, row count, and SHA-256 of sorted typed rows must
match, including `sqlite_sequence`. Binary/text values and 64-bit integers retain
their exact representation. Source reads require existing namespace/object
membership and zero reported rows written. Source snapshots before and after the
destination observation must match. The destination captures all table contents
synchronously before hashing, bypassing customer callbacks and usage-meter writes.
Oversized or changing observations fail closed.

The wrapper RPC uses an unexported app-scoped capability, absent from customer
bindings. The new method and internal receiver are protected against replacement;
customer classes and instances are not frozen. Default wrappers remain byte
identical, and no isolate ID, facet bundle key, or wrapper revision changes.
The five snapshot helpers are embedded as static JavaScript source. If the
helpers change, regenerate the fragment with
`bun scripts/generate-dispatcher-wrapper-helpers.mjs`.
Destination initialization goes through `withMainFacet`, with no refusing factory,
separate cached handle, or alternate startup path. Existing old wrappers without
the RPC remain unavailable until normal lifecycle replacement; this tool does not
force refreshes. Missing/nonterminal metadata is rejected before startup.

`sql_match` is evidence at the observed instants, not permission to cut over. KV,
alarms, hidden rowids, and writes outside those instants are excluded. Receipts say
`sourceReadOnly: true`, `destinationStartup: "normal-request-path"`,
`snapshotReadOnly: true`, and always `cutoverAuthorized: false`.

For an already-serving destination, an operator may use the receipt with the
explicit destination acceptance flow. See [Accept an already-serving Dynamic
destination](complete-lazy-migrations.md#accept-an-already-serving-dynamic-destination).
