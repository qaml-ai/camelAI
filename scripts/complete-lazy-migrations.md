# Completing lazy WfP migrations

`complete-lazy-migrations.ts` can finish every listed source instance without
knowing its name. Enterprise/protected apps remain excluded. Run this only after
deploying the dispatcher implementation with `hexRoutingVersion: 1`.

The hex supervisor durably chooses one destination. A background import chooses
its own hex facet; a first named request can choose its existing name facet.
Later names attach through a persistent forwarding record, with no row copying.
The hex coordinator permits only one name and fences tenant admission. Existing
named or hex state stays authoritative; conflicts fail closed. Finished imports
ignore `resume`, and destinations that admitted tenant work refuse reimport.
Apps without the routing marker or an existing durable route retain the original
bounded lazy-import path, including support for older shims. After the routing
marker is published, all first-access adoption requires the O(1) resolver.
Legacy bare-name aliases retain their original physical facet IDs. Routing
failures return promptly; they never trigger a fallback copy over an adopted
destination. Keep the marker for partially imported apps as well as flipped apps.

Each real run first upgrades the installed export shim with a signed,
namespace-only `resolve-id` endpoint, preserving its modules, bindings, secrets
and all current import optimizations. It then writes the persistent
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

Local incident regressions, run one file at a time:

```bash
bun run test:run --config vitest.dispatcher-rpc.config.ts
bun run test:workers -- workers/main/tests/dispatcher-dynamic-migration.test.ts
bun run test:run -- tests/hex-routing.test.ts
```

The standalone RPC suite uses real local workerd boundaries with synthetic
storage and both shim versions. `HEX_ROUTING_BASELINE=1` replays `c42a174d4` and
reproduces the bare-alias import failures. The local workerd version has not
reproduced production's hung-invocation cancellation.
