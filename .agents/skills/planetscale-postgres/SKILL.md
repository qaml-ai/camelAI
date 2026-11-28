---
name: planetscale-postgres
description: Safely query PlanetScale Postgres across camel-bots, camelRun, and camelAI for debugging, metrics, schema inspection, or incident investigation.
---

# PlanetScale Postgres

**For high-volume ad-hoc event/product/error/latency/cost queries across CamelRun v2, camel-bots, and camelAI, default to the `cloudflare-analytics-engine` skill.** Use this Postgres skill for read-only inspection of mutable relational state or joins in camel-bots. CamelRun v2 uses SQLite-backed Cloudflare Durable Objects plus WAE, not Postgres; the `camelrun-proto` entry below is a separate prototype.

## Golden safety rules

1. **Read-only by default.** Every investigation query runs inside `BEGIN TRANSACTION READ ONLY`, followed by `SET LOCAL statement_timeout = '15s'`, then the query and `COMMIT`. Never run `INSERT`, `UPDATE`, `DELETE`, `ALTER`, `DROP`, `TRUNCATE`, or `CREATE` during ad-hoc investigation. A migration or repair requires an explicit user request and verification of the exact target and SQL; this helper never enables writes.
2. **Never print credentials, connection strings, tokens, or raw customer PII.** Select only needed columns, mask emails and identifying fields, aggregate where possible, and always add `LIMIT`. Avoid `SELECT *`, session/token tables, customer messages, payloads, and raw error text, which can contain secrets. The helper's secret masking is defense in depth, not a substitute for choosing safe columns.
3. **Prefer the bundled helper:** `.agents/skills/planetscale-postgres/scripts/query.mjs`. It enforces a read-only transaction, timeout, bounded results, and consistent authentication. Use it instead of raw `psql` or ad-hoc Node one-liners. Reject unfamiliar functions with external effects; a read-only transaction blocks persistent-table writes, including writes inside CTEs/functions, but is not a sandbox for every privileged function or external service.

## Database directory

Inventory supplied by the team on 2026-11-28; verify the target before querying. The SQL database name is `postgres` for the first two entries. A PlanetScale database/branch and a PostgreSQL logical database are different names.

| Helper alias / purpose | PlanetScale org | Branch | Region | Authentication |
| --- | --- | --- | --- | --- |
| `camel-bots` — production control plane | `miguel-vercantez` | `main` | `us-west` / AWS `us-west-2` | `pscale` CLI; AWS secret `camel-bots/PLANETSCALE_DATABASE_URL`; env var |
| `camelrun-proto` — camelRun prototype | `miguel-vercantez` | `main` | `us-east` / AWS `us-east-1` | `pscale` CLI; env var; explicit `--secret` if supplied |
| `camel-stream-production` — Hyperdrive target | Verify actual PlanetScale org* | Verify branch* | Host in AWS `us-east-1` | Env var; `pscale` only after verifying actual database/org/branch |
| `camel-stream-staging` — Hyperdrive target | Verify actual PlanetScale org* | Verify branch* | Host in AWS `us-east-1` | Env var; `pscale` only after verifying actual database/org/branch |

*For stream instances, these are Hyperdrive labels, not confirmed PlanetScale database names. The helper defaults to org `miguel-vercantez`, branch `main`; those defaults do not verify the target. No AWS secret is assumed for these aliases. Use an explicit env var for the verified target or supply its actual `--db`, `--org`, and `--branch` for CLI access.*

| Alias | Direct host | Cloudflare Hyperdrive IDs |
| --- | --- | --- |
| `camel-bots` | `aws-us-west-2-3.pg.psdb.cloud` | `c3fe82b3660e4215a1dac1275b8484ab` (`camel-bots-production`) |
| `camelrun-proto` | `aws-us-east-1-1.pg.psdb.cloud` | `3e6d68e844ec480589e766119f52dead` (`camelrun-proto`) |
| `camel-stream-production` | `aws-us-east-1-2.pg.psdb.cloud` | `dd9665815b80442288c82a7f7cc42e6a`; cached `3f3ec7aa09014fcab81ce4dbd3b58b58` |
| `camel-stream-staging` | `aws-us-east-1-4.pg.psdb.cloud` | `84cf596383414347b6d8bcc9329069fb`; cached `04616b9343974659a1868f03cfa5e59a` |

Hosts alone do not uniquely identify an account or branch. Hyperdrive IDs identify existing bindings, not credentials for this helper.

## Authenticate

Run examples from the repository root. Node 22+ is required; there is no installation step for this skill. For a direct URL, the helper resolves `pg` from the current repository or its parents (also `NODE_PATH`), then uses `psql` if available. CLI authentication uses `pscale shell`, which itself requires `psql` on `PATH`.

### 1. PlanetScale CLI — recommended without AWS access

```bash
pscale auth login
node .agents/skills/planetscale-postgres/scripts/query.mjs --via pscale --db camel-bots --tables
node .agents/skills/planetscale-postgres/scripts/query.mjs --via pscale --db camelrun-proto --schema public.example_table
```

The helper supplies org `miguel-vercantez`, branch `main`, and `--role reader`. CLI login is interactive once. `pscale shell` obtains temporary reader credentials and cleans them up through the PlanetScale API; that authentication lifecycle is separate from read-only SQL.

For an interactive session, use `pscale shell <db> main --org miguel-vercantez --role reader`, then wrap **every** query yourself:

```sql
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';
SELECT current_database() AS database_name LIMIT 1;
COMMIT;
```

Do not use `pscale connect <db> main --org miguel-vercantez --port 5439` for these Postgres instances: the current CLI supports `connect` only for Vitess. Postgres `shell` connects directly using `psql`. See the official [shell implementation](https://github.com/planetscale/cli/blob/main/internal/cmd/shell/shell.go) and [connect implementation](https://github.com/planetscale/cli/blob/main/internal/cmd/connect/connect.go). The helper enables noninteractive shell mode automatically; use a current CLI supporting `PSCALE_ALLOW_NONINTERACTIVE_SHELL`.

### 2. AWS Secrets Manager

With existing AWS credentials that can read secrets in `us-west-2`:

```bash
node .agents/skills/planetscale-postgres/scripts/query.mjs --db camel-bots --tables
node .agents/skills/planetscale-postgres/scripts/query.mjs --via aws --db camel-bots --schema users
node .agents/skills/planetscale-postgres/scripts/query.mjs --via aws --db custom --secret team/database-url --region us-west-2 --tables
```

`camel-bots` defaults to `camel-bots/PLANETSCALE_DATABASE_URL` in AWS `us-west-2`. The helper captures `aws secretsmanager get-secret-value` internally; never run a command that prints its `SecretString` to the terminal. Explicit `--via aws` selects AWS even if a database URL exists in the environment.

### 3. Explicit environment variable

Load a verified connection URL through your normal secret manager or local environment, preferably using a PlanetScale read-only role password. The helper does not load `.env.local` automatically and accepts no connection URL command-line argument.

```bash
node .agents/skills/planetscale-postgres/scripts/query.mjs --via env --db camel-bots --tables
node .agents/skills/planetscale-postgres/scripts/query.mjs --via env --env TEAM_PG_URL --db custom --tables
```

Default lookup is `PLANETSCALE_DATABASE_URL`, then `DATABASE_URL`; `--env NAME` selects a specific variable. An alias labels the intended target but does not override a supplied URL. Check that an existing `DATABASE_URL` belongs to the requested environment. `--via auto` tries the selected environment variable(s), then AWS when the alias has a secret, then PlanetScale CLI; use an explicit backend when investigating an authentication failure or when target ambiguity matters.

### Granting teammate access to camel-bots

An organization admin can invite a teammate from [PlanetScale organization members](https://app.planetscale.com/miguel-vercantez/settings/members). After accepting the invitation with appropriate database access, the teammate runs:

```bash
pscale auth login
node .agents/skills/planetscale-postgres/scripts/query.mjs --via pscale --db camel-bots --tables
```

Alternatively, create or use a dedicated read-only role such as `team-readonly` for `miguel-vercantez` / `camel-bots` / `main` (host `aws-us-west-2-3.pg.psdb.cloud`, logical database `postgres`). Share its complete connection URL through the team's secret manager. To enter that URL privately in Bash and query with the helper:

```bash
IFS= read -r -s -p 'Read-only database URL: ' PLANETSCALE_DATABASE_URL
printf '\n'
export PLANETSCALE_DATABASE_URL
node .agents/skills/planetscale-postgres/scripts/query.mjs --via env --db camel-bots --tables
unset PLANETSCALE_DATABASE_URL
```

Keep the one-time password and credential-bearing URL out of this skill and shared output. `team-readonly` is a named credential role, not a valid `pscale shell --role` value; the CLI login path uses `reader`. A role's name alone does not establish read privileges.

For an explicitly requested initial setup by an owner, the read-only role creation command is below. Check existing roles with `pscale role list camel-bots main --org miguel-vercantez` first so you do not duplicate an existing role, then capture the one-time output and save it to the team's secret manager without echoing it:

```bash
role_credentials="$(pscale role create camel-bots main team-readonly \
  --org miguel-vercantez --inherited-roles pg_read_all_data --format json)"
```

## Query workflows

```bash
# Discover before assuming columns or relationships.
node .agents/skills/planetscale-postgres/scripts/query.mjs --db camel-bots --tables
node .agents/skills/planetscale-postgres/scripts/query.mjs --db camel-bots --schema users
node .agents/skills/planetscale-postgres/scripts/query.mjs --db camel-bots --schema public.bot_events

# One read-only SQL statement, from an argument, file, or stdin.
node .agents/skills/planetscale-postgres/scripts/query.mjs --db camel-bots --sql "SELECT kind, count(*) AS events FROM bot_events WHERE at >= now() - interval '1 hour' GROUP BY kind ORDER BY events DESC LIMIT 50" --limit 50
node .agents/skills/planetscale-postgres/scripts/query.mjs --db camel-bots --file query.sql --format json
printf '%s\n' 'SELECT current_database() AS database_name LIMIT 1' | node .agents/skills/planetscale-postgres/scripts/query.mjs --db camel-bots --format tsv
```

`--limit` defaults to 100 rows and accepts 1–1000; excess rows are omitted with a warning. The helper bounds data-query results at the server and truncates displayed output safely. Still put `LIMIT` and a time/account filter in SQL to keep database work small. `--timeout` defaults to 15000 ms and accepts 1–60000. `--format` is `table` (default), `json`, or `tsv`. `--help` lists all flags. SQL/file/stdin, `--tables`, and `--schema` are alternative inputs. Transaction controls, client meta-commands, multiple statements, and mutating statements are rejected before authentication.

### camel-bots examples

These examples match the repository schema; inspect it again if a column is missing. The ownership table is **`app_bots`**, aliased below as `bots`: `bots.owner = users.id`; the bot identifier is `bots.bot`, not `bots.id`. Discord handles live in `users.username`; display names live in `users.name`. No unqualified table named `bots` is assumed. Replace `known_username` and `known_bot_id` locally; do not paste identifying inputs or unredacted results into reports.

User lookup by known username, returning a pseudonymous reference and dates:

```sql
SELECT md5(id) AS user_ref, created_at, updated_at
FROM users
WHERE lower(username) = lower('known_username')
LIMIT 10;
```

Bot status for that owner; a released version is evidence of a release, not proof the bot is currently healthy:

```sql
SELECT bots.bot, bots.paused, releases.version AS released_version,
       releases.released_at, bots.updated_at
FROM app_bots AS bots
JOIN users ON users.id = bots.owner
LEFT JOIN bot_releases AS releases ON releases.bot = bots.bot
WHERE lower(users.username) = lower('known_username')
ORDER BY bots.updated_at DESC
LIMIT 50;
```

Recent events, avoiding payloads, member details, and raw error strings:

```sql
SELECT id, bot, kind, ok, wall_ms, at
FROM bot_events
WHERE bot = 'known_bot_id' AND at >= now() - interval '24 hours'
ORDER BY at DESC
LIMIT 50;
```

Recent agent turns; omit `data`, `outcome`, `stream`, and `interaction_token`:

```sql
SELECT id, bot, state, cost_usd, created_at, ended_at, delivered_at
FROM bot_agent_turns
WHERE bot = 'known_bot_id' AND created_at >= now() - interval '24 hours'
ORDER BY created_at DESC
LIMIT 50;
```

Credit allowance sync state for a known account. `builder` and `bot` are **raw micro-USD allowances**, not current balances; `bot` is the owner's shared bot pool. `dirty` indicates pending/ambiguous synchronization.

```sql
SELECT md5(users.id) AS user_ref, allowances.builder, allowances.bot,
       allowances.applied_at, allowances.dirty
FROM credit_allowances AS allowances
JOIN users ON users.id = allowances.user_id
WHERE lower(users.username) = lower('known_username')
LIMIT 10;
```

Daily failed-event counts in UTC, for the last seven days:

```sql
SELECT (at AT TIME ZONE 'UTC')::date AS day, count(*) AS failed_events
FROM bot_events
WHERE at >= now() - interval '7 days' AND ok = false
GROUP BY 1
ORDER BY 1 DESC
LIMIT 7;
```

### Existing operations endpoint

For pre-built camel-bots dashboards and metrics without database credentials, use the team's OAuth-gated MCP endpoint at **https://bots.camelai.com/ops/mcp**. Access is restricted to `OPS_MCP_USERS`. Select its read-only metrics/inspection tools; endpoint access does not authorize repair or other mutating tools.

## Package and offline checks

Keep this folder self-contained when copying it into `qaml-ai/camelAI`, `qaml-ai/camel-bots`, or `qaml-ai/run`. The corresponding `.claude/skills/planetscale-postgres` symlink must point to `../../.agents/skills/planetscale-postgres`.

```bash
node .agents/skills/planetscale-postgres/scripts/query.mjs --help
node --check .agents/skills/planetscale-postgres/scripts/query.mjs
node --test .agents/skills/planetscale-postgres/scripts/query.test.mjs
node .agents/skills/planetscale-postgres/scripts/query.mjs --sql 'DELETE FROM users'
```

The last command must exit 2 with a read-only error before any credential lookup or database connection. Do not test safety by executing writes against a database.
