# App usage guard

This Worker queries the account's Durable Object billing analytics
(`durableObjectsPeriodicGroups` in the GraphQL Analytics API) every five
minutes, attributes SQLite rows read/written to the namespace's owning dispatch
script, and evaluates them per script. Workers Observability events stopped
carrying Durable Object row counts, which left the previous telemetry query
reporting zero usage for every app. Analytics are per namespace rather than per
script version; `eligible_at` keeps windows from reaching back past the
eligible deployment. Only
apps successfully deployed through the updated deploy pipeline are eligible;
there is intentionally no backfill.

Production and staging are committed to `enforce`; production configuration is
not deployed as part of this work. Staging was enabled after the 2026-07-13
quarantine/recovery smoke passed. In `enforce` mode, a suspension replaces
the dispatch script with a generated quarantine Worker whose Durable Object
`alarm()` handlers are no-ops. Durable Object namespaces and stored user data
are not deleted. A successful user redeploy is always allowed and starts a
one-hour probation period. Dispatcher registry updates mirror the canonical
D1/runtime state but are best-effort, so a KV outage cannot prevent quarantine.

## Tier-aware thresholds

Each app's quota tier is read from `quota_tier` on its `script:` KV registry
record (the field the dispatcher enforces), in one bulk read per run; missing
or unknown means `free`. Thresholds derive from the dispatcher's
`QUOTA_LIMITS_BY_TIER` (no copied numbers):

`D = maxRowsWrittenPerDay/1e6 * $1 + maxRowsReadPerDay/1e6 * $0.001`
(free $0.125, starter $0.625, pro $2.50, enterprise $12.50).

- 24 h: warn at max(2.5, D), suspend at max(5, 2D), catastrophic at max(25, 10D).
  The free-tier values are the floor, so free, starter and pro stay at
  2.5 / 5 / 25 and enterprise is 12.5 / 25 / 125.
- 15 m and 60 m: window/1440 scaling would always fall under today's floors, so
  they keep today's values (15 m 0.5/1/5, 60 m 1/2/10) multiplied by the
  factor the 24 h threshold got over its floor (enterprise x5).
- `rawWriteLimit` (1M rows written in 15 m) is multiplied by the same suspend factor.
- `exempt` is never warned or suspended but is still logged in the run summary.
- Protected orgs (`APP_QUOTA_PROTECTED_ORG_SLUGS`, same list as the dispatcher)
  are no longer exempt: every threshold is multiplied by 10 (on the Enterprise
  base when the registry tier is `exempt`). A per-org `APP_QUOTA_ORG_OVERRIDES`
  entry of `exempt` skips the guard and `<N>x` multiplies the thresholds.
- A suspension writes a notice with the usage and how to resume into the app's
  logs (`WORKER_LOGS`) and an enforced `quota_trip` (`usage_guard`) row into
  `chiridion_app_usage_prod` for the dashboard alert. See `APP_LIMITS.md`.

Decision logs carry `tier`; the run summary carries `tiers` counts.

## Deploy

Deploy the main Worker, dispatcher, and guard from the same revision:

```bash
bun run deploy:main:staging
bun run deploy:dispatcher:staging
bun run deploy:usage-guard:staging
```

Set the guard's `CF_API_TOKEN` as a Wrangler encrypted secret in each
environment. The token needs Account Analytics read access, Workers Scripts
read access (to resolve Durable Object namespace owners), and permission to
read/update scripts in the configured dispatch namespace.

Do not deploy production from this task. The production flag is prepared in
source control only; staging remains the proving ground.

The staging smoke used a one-second self-rearming SQLite alarm. Its counter
reached 117 before quarantine, remained exactly 117 after recovery, and its
sentinel row remained `preserved`. The replacement contained the same Durable
Object class binding and no migration. Staging KV propagation lagged the runtime
replacement, so the quarantine Worker itself serves the full suspension notice
and headers instead of relying solely on the dispatcher registry.

## Verification

```bash
bunx wrangler deploy -c workers/app-usage-guard/wrangler.jsonc --env staging --dry-run
bun run test:workers -- app-usage-guard direct-dispatch-deploy
bun run check:db-query-runner-source
```

The D1 tables are created idempotently by each cron run and are also described
in `migrations/0002_app_usage_guard.sql`. `app_usage_guard_events` is the audit
log; `app_usage_guard_evaluations` stores the non-zero windows used by policy;
`app_usage_guard_state` is the current per-app state, and
`app_usage_guard_health` records cron success and failure.
