# Hosted app limits

Hosted apps (Dynamic Workers served by `chiridion-dispatcher`) run under three kinds of limit.

**Production state (after the turn-on change): enforced.** Before it: Only the daily row limits (rows written and read per day) block, as they did before these limits were added. Every other limit, the always-on cap, the protected ceiling and the usage guard record what they *would* block (`would_block` metrics, guard `observe_*` decisions) and change nothing. "Turning it on" below lists the switches.

| | What | Who | Where |
|---|---|---|---|
| (a) Tier quotas | Database rows read and written per day, database size, outbound requests per request; the usage guard's $ thresholds | Free, Starter and Pro apps | Dispatcher (`quota-policy.ts`, `AppQuotaDO`) and the usage guard (`workers/app-usage-guard`) |
| (b) Always-on cap | Durable Object awake hours per app per UTC day | Free, Starter and Pro apps | Dispatcher (`TenantObjectSupervisorDO` meters, `AppQuotaDO` sums) |
| (c) Protected ceiling | 10x the Enterprise daily limits, 10x the usage guard thresholds (separate switch, `APP_PROTECTED_CEILING_MODE`) | Apps of orgs in `APP_QUOTA_PROTECTED_ORG_SLUGS` | Both |

Enterprise apps and apps whose registry record has no plan tier stay unlimited by (a) and (b). The usage guard still applies to Enterprise apps at their own thresholds.

## Limits per plan

| Limit | Free | Starter | Pro | Enterprise |
|---|---|---|---|---|
| Rows written per day | 100,000 | 500,000 | 2,000,000 | unlimited (guard only) |
| Rows read per day | 25M | 125M | 500M | unlimited (guard only) |
| Database size | 500 MiB | 1 GiB | 4 GiB | unlimited |
| Outbound requests in one request | 200 | 500 | 1,000 | unlimited |
| Always-on (awake) hours per day | 2 h | 48 h | 120 h | unlimited |
| Usage guard, 24 h suspend | $5 | $5 | $5 | $25 |

The numbers live in `QUOTA_LIMITS_BY_TIER` (`workers/dispatcher/src/dynamic/quota-policy.ts`); the usage guard's thresholds derive from them (`workers/app-usage-guard/src/policy.ts`).

### How awake time is measured

Durable Objects are billed for the time they stay in memory. The supervisor counts the gap between two admissions (an HTTP request, an RPC or an alarm reaching the app's object) as awake time when the gap is at most two minutes (`ACTIVE_GAP_MAX_MS`). An alarm loop or a gateway kept alive with alarms every minute is therefore awake 24 hours a day, while a poller every five minutes counts almost nothing. Awake time is summed over the app's objects in `AppQuotaDO` and resets at 00:00 UTC. Each object batches it locally and reports it at most once per 5 minutes of awake time (`ACTIVE_REPORT_BATCH_MS`), on a counter report it would make anyway or as one extra report, so an always-on app adds at most one counter request per object every 5 minutes; the cap can trip up to 5 minutes late. Enterprise and exempt apps never report it.

## What the owner sees

Once a limit is switched to enforce and an app hits it:

- **Daily limits (rows, always-on):** the app's Durable Objects pause until 00:00 UTC. Requests to them get `429` with the limit message, alarms are re-armed for just after midnight (so alarm loops resume on their own), and for the always-on cap the running instance is stopped, closing any gateway socket it holds. The app's other routes keep working.
- **Per-request limits (database size, outbound requests):** that request fails with `429` and the limit message.
- **Usage guard:** the app is paused (`503`, with how to resume). Redeploying resumes it, with a one-hour probation.

The owner is told in three places:

1. The app's logs (Apps > app > Logs) get one `[camelAI limit]` line per limit per day: which limit, the usage against it, when it resets and how to upgrade.
2. The dashboard: the Apps page names the limit and usage for each app that hit one, and the sidebar shows "App limit hit · Upgrade" to org admins.
3. Org owners and admins get an email (at most one per app per 24 h) naming the limit.

## Metrics

- Analytics Engine `chiridion_app_usage_prod`: every enforced limit hit is a `quota_trip` row with `blob6 = 'enforced'` and `blob7` = the limit (`active_hours`, `daily_rows_written`, `daily_rows_read`, `db_size_bytes`, `subrequests`, `usage_guard`), `double7` = usage, `double8` = cap. Observe-only crossings are `would_block`.

  ```sql
  SELECT blob7 AS limit_name, blob4 AS tier, COUNT(DISTINCT index1) AS apps, SUM(_sample_interval) AS hits
  FROM chiridion_app_usage_prod
  WHERE timestamp >= NOW() - INTERVAL '24' HOUR AND blob3 = 'quota_trip' AND blob6 = 'enforced'
  GROUP BY limit_name, tier ORDER BY hits DESC
  ```

- Worker logs: `[app-quota] limit_enforced` (dispatcher, first hit per app, limit and day) and `[usage-guard] app_limit_enforced` (guard suspension); the guard also logs a `[usage-guard] run` summary every five minutes.

## Turning it on (and off again)

All switches are plain Worker variables. They can be flipped in the Cloudflare dashboard (Workers > the Worker > Settings > Variables, which deploys a new version immediately) and should then be committed to the wrangler config so the next deploy keeps them.

| Switch | Worker | Observe (current) | Enforce |
|---|---|---|---|
| (a) extra tier limits, (b) always-on cap | `chiridion-dispatcher` | `APP_TIER_QUOTA_ENFORCE_LIMITS=daily_rows_written,daily_rows_read` | `APP_TIER_QUOTA_ENFORCE_LIMITS=daily_rows_written,daily_rows_read,db_size_bytes,subrequests,active_hours` |
| (c) protected ceiling | `chiridion-dispatcher` | `APP_PROTECTED_CEILING_MODE=observe` | `APP_PROTECTED_CEILING_MODE=enforce` |
| (a) usage guard | `chiridion-app-usage-guard` | `USAGE_GUARD_MODE=observe` | `USAGE_GUARD_MODE=enforce` |

Each limit can be turned on separately by adding only its name to `APP_TIER_QUOTA_ENFORCE_LIMITS`.

To roll back, set the value in the Observe column. `APP_TIER_QUOTA_MODE=observe` on the dispatcher is the big switch: it stops every tier limit, including the daily row limits that are enforced today; the runaway caps (25M rows written or 25B rows read per app per day) stay on. Apps the guard already suspended stay suspended until they are redeployed or exempted.

## Per-org override

`APP_QUOTA_ORG_OVERRIDES` (set on both `chiridion-dispatcher` and the `prod` env of `chiridion-app-usage-guard`; a test keeps the two equal) takes comma-separated `org-slug=value` entries:

- `exempt`: no tier limits, no always-on cap, no protected ceiling and no usage guard for that org.
- `<N>x` (for example `3x`): the org's daily limits (rows, always-on hours) and the usage guard thresholds are multiplied by N. For an Enterprise or protected org the base is the Enterprise tier, so a protected org with `3x` gets 30x Enterprise.

The slug is matched against the app's org slug and the suffix after the last `--` in its dispatch script name. Unparseable entries are ignored.

## Deploy

The dispatcher and the usage guard are not part of the production workflow; deploy them from the merged `main` (with the switches above still on observe, a deploy changes no enforcement):

```bash
bun run deploy:dispatcher:prod
bun run deploy:usage-guard:prod
```

The dashboard and email changes ship with the main app (`Deploy to Production` workflow).
