# camelAI Agent Guide

Keep this file concise and durable. Add details here only when they help future agents navigate the repo or avoid common mistakes. Feature-specific behavior should usually live near the code or in tests.

## What This Is

camelAI is an AI coding assistant platform on Cloudflare Workers + Durable Objects with Cloudflare sandbox containers for builds/analysis. Users chat with persistent coding workspaces; each thread's agent runs on the hosted agent runtime, camelRun (`qaml-ai/run`), with this repo (internal codename `chiridion`) serving its tools, keys, billing and UI; generated apps publish to `*.camelai.app` / environment-specific app hosts.

## High-Level Architecture

```text
React Router SSR + browser (reads the runtime agent directly with a short-lived token)
        |
        v
Cloudflare main Worker + Durable Objects (OrgDO, UserDO, WorkspaceDO, WorkspaceFilesystemDO, ...)
        |                      ^
        | sends / config       | tool calls over MCP (/mcp/agent), usage webhooks
        v                      |
camelRun agent runtime (v2 API for hosted; v1 container on self-host) — model loop, history, compaction
        |
        v
Project files in WorkspaceFilesystemDO + R2 (do-r2 backend)
Builds/deploys + analysis + SQL in Cloudflare sandbox containers

Dispatcher Worker serves published user apps as hosted Dynamic Workers.
R2 stores uploads/assets/previews; D1 mirrors identity for admin indexes.
The runtime calls model providers with keys from chiridion's key scopes (hosted or per-org BYOK).
```

Project source files live in `WorkspaceFilesystemDO` + R2 (every project is
`backend: "do-r2"`); builds, deploys, and analysis run in Cloudflare sandbox
containers (`ProjectBuildContainer`, `AnalysisContainer`, `DbQueryContainer`). The
legacy Azure project-runtime-service VM and its `PROJECT_RUNTIME_HOST` bridge are
gone; the only remaining VM is the static-IP database egress relay
(`infra/db-egress-relay/`). SQL queries/exports run in `DbQueryContainer` (the
`DATA_PROXY` binding is served worker-side). There is no in-repo Go sandbox-host or
data-proxy tree.

## Where Things Stand (2026-11-28)

- **Chat runs on camelRun.** The in-DO Pi loop was deleted (2026-09-29); hosted
  threads moved to the camelRun v2 API in 2026-11 (staged route 11-18, rollout across
  production workspaces 11-19, lazy v1→v2 promotion 11-21). `ChatThreadDO` is a
  read-only exporter for threads not yet moved. See **Chat And Runtime Flow**.
- **Hosted Dynamic Workers**: user apps deploy and route as Dynamic Workers inside
  the dispatcher (sharded SQLite Durable Objects, per-tier quotas). Registry
  `runtime_mode` is retained as metadata, not a routing switch. See **Hosted Apps**.
- **App agents run on camelRun** (2026-12): every deployed app gets a `CAMELRUN`
  binding to camelRun through a platform proxy, and the `ai-chat` template is a
  streaming agent chat on it with app tools. See **Hosted Apps**.
- **Per-app secrets/env vars and quota tiers** (2026-11-27/28): self-serve runtime
  env vars, the `prompt_app_secrets` agent flow, Starter/Pro/Enterprise app quota
  tiers synced from billing, usage dashboards and limit alerts.
- **Branches.** `main` deploys to staging on push; production is a manual
  `workflow_dispatch` (`.github/workflows/deploy-production.yml`) and the `production`
  branch records what is deployed. Feature branches are prefixed by origin
  (`codex/`, `camelfs/`, `claude/`, `cursor/`, `fix/`, `feat/`, `chore/`). CI gates
  `lint`, `typecheck`, unit, worker and self-host tests.
- **Open threads:** PR #180 (hosted chats on camelRun platform OpenRouter keys, drop
  AI Gateway) and PR #173 (plan: project files on camelRun projects) are open and old.
  `plans/agent-runtime-migration.md` is the historical design, not current status.

## Repository Map

- `src/` - React Router 7 app, routes, loaders/actions, UI components, shared server/client libraries.
- `src/routes.ts` - Imperative React Router route config. Add page/API routes here.
- `src/routes/api/` - React Router API routes for most user-facing REST (billing checkout, workspaces, chat groups, etc.).
- `src/components/ui/` - shadcn/ui components.
- `workers/main/` - Main Cloudflare Worker (`chiridion-app`), Durable Objects, agent MCP server, runtime webhooks, admin MCP, admin APIs, proxies, container image Dockerfiles.
- `workers/main/src/identity/` - `UserDO` / `OrgDO`, the DO→D1 identity mirror outbox, and identity helpers (`auth.ts` is a compatibility barrel).
- `workers/main/src/agent-runtime/` - Everything chiridion does for threads on camelRun: turns, model routes, key scopes, usage webhooks, channel/scheduled turns, v2 reads, DO→runtime thread migration.
- `workers/main/src/routes/` - Worker-native HTTP (`/mcp/agent`, `/agent-runtime/events*`, workspace status SSE, Stripe webhook, OAuth, admin MCP, most `/api/admin/*`). Prefer documenting new paths here vs `src/routes/api/` — see **API routing** below.
- `workers/dispatcher/` - Serves deployed user apps with the hosted Dynamic Workers runtime (`src/dynamic/`).
- `workers/discord-bridge/` - Discord gateway/control Durable Objects (`bun run test:discord-bridge`).
- `workers/app-usage-guard/` - Account-wide Durable Object SQLite usage monitor and reversible app quarantine Worker.
- `workers/user-logs-tail/` - Tail worker for deployed app logs.
- `workers/e2e-reports/` - Public viewer at `e2e-reports.camelai.dev` serving Playwright E2E reports from R2 (uploaded by the E2E workflow); deploy with `bun run deploy:e2e-reports`.
- `workers/eval-reports/` - Read-only results store + viewer for agent evals at `evals.camelai.dev` (evals run locally; `EVAL_REPORT=1` publishes them); deploy with `bun run deploy:eval-reports`.
- The Go data-proxy (external `qaml-ai/project-runtime-service` `cmd/data-proxy`) is **retired**: SQL queries and warehouse exports now run in the `DbQueryContainer` Cloudflare container (`workers/main/src/db-query-service.ts` + `data-proxy.ts` compat surface), and the `SANDBOX_HOST` VPC binding is gone. Do not reintroduce either.
- `sandbox/` - Agent skills, the published-notebook renderer SPA (`create-worker/renderer/`, built by `bun run build:renderer`), and the canonical `validate-notebook.py` (byte-copied into `workers/main/analysis-sandbox-assets/` for the analysis image build context). Not the agent harness — the model loop is camelRun's; the tools are `workers/main/src/code-mode-tools.ts`.
- `scripts/` - Deploy, eval, self-host and maintenance scripts.
- `docs/` and `plans/` are **gitignored** (`.gitignore`): anything under them is a local-only note, except the two tracked plans `plans/agent-runtime-migration.md` (historical) and `plans/opus-5-upgrade.md`. Do not point this guide at `docs/*`. Tracked top-level docs: `README.md`, `SELF_HOSTING.md`, `ORG_EXPORT.md`, `CUSTOMER_SSO_SETUP_GUIDE.md`, `MARKETING_ATTRIBUTION.md`, `SECURITY_REVIEW.md`.
- `infra/` - Terraform for the static-IP database egress relay VM (`infra/db-egress-relay/`), the Codex egress proxy, and `infra/selfhost/` cloud templates. See `infra/README.md`.
- `tests/` - Vitest UI / `src/lib` unit tests (`vitest.config.ts`).
- `workers/main/tests/` - Worker / Durable Object / Miniflare tests + `evals/` (`vitest.workers.config.ts`).
- `e2e/` - Playwright end-to-end specs.
- `.agents/skills/` - Agent skills for this repo (`running-agent-evals`, `shadcn-components`, Stripe).

### API routing

Two HTTP surfaces share the main worker:

| Surface | Location | Typical contents |
| --- | --- | --- |
| React Router | `src/routes/api/` | Session-cookie user REST (workspaces, billing checkout, uploads, chat groups) |
| Worker-native | `workers/main/src/routes/` | Agent MCP (`/mcp/agent`), runtime webhooks, workspace status SSE, Stripe webhook, OAuth callbacks, admin MCP, most bearer admin REST |

`workers/main/src/index.ts` routes some paths (e.g. `/api/admin/*`) to worker modules before React Router SSR. When adding an API, match an existing neighbor; do not invent a third pattern.

### Internal vs product names

Product name is **camelAI**. Internal Cloudflare resources, DO/MCP class names, headers, and Analytics Engine datasets often still use legacy internal codenames (for example the `*_observability_*` / `*_errors_*` dataset prefixes). Prefer the existing name in code; do not rename bindings or exported DO classes casually.

## Development Commands

Use Bun for JS commands.

```bash
bun run dev                 # React Router dev with Cloudflare bindings, default localhost:3001
bun run build               # Production React Router build
bun run typecheck           # Generate route types, then tsc
bun run lint                # ESLint
bun run test                # Vitest watch mode
bun run test:run            # Vitest run once
bun run test:workers        # Worker/Miniflare tests
bun run test:all            # Unit + worker tests
bun run test:e2e            # Playwright
```

The bundled shadcn/ui catalog served by `add_shadcn_component` and the scaffold's seeded
primitives live in `workers/main/src/shadcn-registry.generated.ts`; refresh it from the public
registry with `bun scripts/generate-shadcn-registry.mjs` (also update
`workers/main/project-build-sandbox-warmup/package.json` — `tests/project-scaffold-warmup.test.ts`
enforces the sync so the build-sandbox image keeps all installable packages in its bun cache).

Common deploy commands:

```bash
bun run deploy:main:prod
bun run deploy:main:staging
bun run deploy:dispatcher:prod
bun run deploy:dispatcher:staging
bun run deploy:dispatcher:evals       # testing-grounds dispatcher for real-deploy evals
bun run deploy:usage-guard:prod
bun run deploy:usage-guard:staging
```

### Real-deploy evals (testing grounds)

Agent evals deploy apps through the normal path. The agent deploys with the normal `deploy_project`
tool, which uploads via `deployWorkerModulesDirect` (`direct-dispatch-deploy.ts`) through the
worker's R2/KV bindings from the worker, so nothing eval-specific sits in the deploy path, and
registers the app in OrgDO exactly like production — so `list_apps` / `set_preview` and
`AgentEvalSessionResult.deployedApps` surface it through the normal app path with no eval-specific
branches in the agent MCP tool path. The testing-grounds host comes from the eval env's
`WORKER_BASE_URL` / `LOCAL_APP_VANITY_DOMAIN` (`*.evals.camelai.app`), and virtual bindings
resolve against the staging main worker (`CF_WORKER_NAME`); these are pinned in
`wrangler.test.jsonc`. Real deploy is the default for agent eval runs whenever `CF_API_TOKEN` is
set; `EVAL_REAL_DEPLOY=0` disables it (deploy evals then skip; the gate is `isRealEvalDeployEnabled`
in `eval-deploy-context.ts`).

Real-deploy evals do not reach the evals dispatcher (`workers/dispatcher/wrangler.evals.jsonc`,
`*.evals.camelai.app`; resources and DNS routes created out-of-band) today: the worker test pool
starts no build container, and its KV/R2 bindings are Miniflare-local (`vitest.workers.config.ts`,
`remoteBindings: false`), so an eval's bundle and registry entry never leave the run and the URL it
reports is not live. The evals dispatcher reads staging's app registry KV and bundle bucket, so it
keeps normal sign-in: no committed dispatcher config may set `SKIP_AUTH`
(`tests/dispatcher-skip-auth-config.test.ts`). Serving eval apps there needs dedicated KV/R2, bound
on both the evals dispatcher and eval runs and never staging's, before any auth relaxation.
Live-data bindings (`DATA_PROXY`/`CONNECTIONS`) won't resolve to the eval's local workspace.

### Eval results viewer (`workers/eval-reports/`)

Agent evals **run locally** (they need Docker + `.dev.vars`; Miniflare spawns the eval sandbox
containers via the local Docker daemon): `bun run test:eval <id>` (or the `:dashboard` / `:deploy`
/ `:sandbox` shortcuts) wraps `scripts/run-agent-eval.mjs`; `scripts/run-eval-suite.sh` runs a
list/`all`. Every eval's thread runs on a local agent runtime (Docker Compose from
`qaml-ai/run`'s `deploy/selfhost` with its dev override; `node scripts/runtime-eval-harness.mjs
up|run|status|down`, started by `run-agent-eval.mjs` when it is not up): the tests call
`runRuntimeEval` (`workers/main/tests/evals/runtime-eval.ts`), and the runtime reaches chiridion's
`/mcp/agent` through the eval relay (`scripts/lib/eval-runtime-relay.mjs`). Needs `~/agent-runtime`
(`AGENT_RUNTIME_DIR`) or `AGENT_RUNTIME_IMAGE`; see the `running-agent-evals` skill. There is no remote runner — the retired `qaml-ai/camelai-eval-runner` VM control plane
was replaced by a shared results store + read-only viewer on Cloudflare (`workers/eval-reports/`,
`evals.camelai.dev`: Worker + R2, everything behind Cloudflare Access, no worker secrets).

Set `EVAL_REPORT=1` on a run to publish it there when it finishes: `run-agent-eval.mjs` captures
the output log and invokes `scripts/report-eval-run.mjs`, which uploads the transcript artifact +
log and posts metadata (auth via an Access service token in `CF_ACCESS_CLIENT_ID/SECRET`, or a
local `cloudflared access login`). Use the **`running-agent-evals`** skill for the run/report/read
workflows; the always-current API doc is served at `GET evals.camelai.dev/skill`. Deploy the
viewer with `bun run deploy:eval-reports`; see `workers/eval-reports/README.md`.
Suite and matrix runs share an `EVAL_BATCH_ID`, and the viewer groups those reported runs into
batches.

**Adding a new eval.** `workers/main/tests/evals/manifest.json` is the single source of truth for the
committed eval list. To add one: (1) create `workers/main/tests/evals/<id>.test.ts`, gated on
`RUN_AGENT_EVALS === "1"`, ending in `emitEvalTranscript({...})` from `./eval-transcript` (every eval
shares one transcript marker pair); (2) add a `{ "id", "description", "kind", "realDeploy"? }` entry to
`manifest.json`. It is then runnable via `bun run test:eval <id>` and included in `EVAL_TARGET=all` —
no other files to edit. `custom-prompt-live` is intentionally not in the manifest (it's the generic
`CUSTOM_EVAL_*`-driven harness). `run-agent-eval.mjs` runs exactly one eval; `run-eval-suite.sh`
iterates a comma-separated list or `all`, running each eval in turn.

**Analysis and builds do not run under the worker test pool yet.** `AnalysisContainer` and
`ProjectBuildContainer` start named images from `ctx.container.images` (the `durable_object`
container policy), which the miniflare/workerd bundled with `@cloudflare/vitest-pool-workers`
predates, so `vitest.workers.config.ts` attaches no container to them and evals that run notebooks
or builds need a pool upgrade first. For local runs of the analysis image (self-host smokes, dev),
`scripts/build-analysis-sandbox-image.mjs` builds it natively for the host arch (on Apple Silicon
the Jupyter kernel never answers its handshake under Rosetta/QEMU; only the static `sandbox-shim`
is amd64) and rebuilds when the Dockerfile or the baked assets under
`workers/main/analysis-sandbox-assets/` change (a content hash is stamped on the image as a label).

**Container egress workaround (workerd#6793).** Evals run the agent in a Cloudflare Container via
`@cloudflare/vitest-pool-workers`/Miniflare. On newer hosts (Linux kernel ~6.17 / Docker 29.x) the
stock `cloudflare/proxy-everything` egress sidecar's TPROXY rules intercept docker bridge *control*
traffic, so the container never becomes ready and evals fail with `kj/timer ... operation timed out`
/ "Container failed to start". `workers/main/eval-egress-fix/` is a thin wrapper image that adds a
bridge-bypass rule; `run-eval-suite.sh` builds it and `run-agent-eval.mjs` auto-selects it via
`MINIFLARE_CONTAINER_EGRESS_IMAGE` (both no-ops where the bug doesn't trigger). Such hosts also need
the docker bridge allowed to reach the host (e.g. `ufw allow in on docker0`). Remove the wrapper
once cloudflare/workerd#6794 ships in a release.

Separately, vitest-pool-workers leaves the eval container + sidecar running after each run
(workers-sdk#14242); they accumulate and exhaust the host. `run-agent-eval.mjs` prunes leftover
`AnalysisContainer`/`ProjectBuildContainer` containers before/after each run. The sweep is global,
so it's only safe when one eval runs at a time (the normal local case); an orchestrator that
runs evals concurrently must set `EVAL_MANAGED_CLEANUP=1` to skip it and own cleanup itself.

## Frontend Conventions

- React Router is in framework mode. Prefer `loader`, `action`, `<Form>`, and `useFetcher` over client-only fetching in `useEffect`.
- Route definitions live in `src/routes.ts`; route modules live in `src/routes/`.
- Tailwind CSS v4 and shadcn/ui are the default UI stack.
- For UI work, use the `shadcn-components` skill and existing primitives in `src/components/ui/`.
- Use `cn()` from `@/lib/utils` for class composition.
- Use Lucide icons where appropriate.
- One-time "What's new" announcements: add an entry to `src/lib/announcements.ts` (registry, eligibility, per-feature availability). Seen state is per user in UserDO (`seen_announcements`) behind `GET/POST /api/announcements`; `src/components/whats-new-host.tsx` shows it at most once per load and never over another dialog. Tests: `bun run test:run -- announcements whats-new`, `bun run test:workers -- user-announcements`.
- Keep app surfaces work-focused and dense. Avoid marketing-style pages unless the task explicitly asks for one.

## Worker And Durable Object Conventions

Important DOs and runtime classes live primarily in `workers/main/src/`:

- `identity/` (`auth.ts` barrel) - `UserDO`, `OrgDO`, and identity helpers; prefer new org logic in `identity/org/` modules rather than growing `org-do.ts`. `OrgDO` also owns per-thread runtime rows (`thread_runtime`) and app records.
- `workspace.ts` - `WorkspaceDO`, workspace metadata, integration state, token refresh alarms.
- `chat-thread-do.ts` - `ChatThreadDO`, now only a read-only exporter for threads the deleted in-DO loop ran (see **Chat And Runtime Flow**); collaborators in `chat-thread/` are the pi_core readers, the migration state machine, titles/summaries and preview state. Tests: `bun run test:workers -- chat-thread`.
- `workspace-cron.ts` - `WorkspaceCronDO`, scheduled prompt storage and dispatch (turns start via `agent-runtime/scheduled-turns.ts`).
- `worker-logs-do.ts` - `WorkerLogsDO`, recent deployed-app logs written by the tail worker and read over RPC (in-memory ring buffer; not SQLite-persisted).
- `app-index-db.ts` + `identity/d1-mirror-outbox.ts` + `d1-mirror-cron.ts` - the DO→D1 identity mirror (`APP_DB`) behind admin indexes and dashboards: DOs mark entities dirty in the same transaction as the fact write, alarms drain to versioned D1 upserts, a 5-minute cron backfills and reconciles. `AdminIndexDO` is gone. Tests: `bun run test:workers -- d1-mirror`.
- `dynamic-worker-registry.ts` / `dynamic-service-broker.ts` - shared schema for hosted Dynamic Workers and the single trusted entrypoint the dispatcher calls back into (see **Hosted Apps**).
- `custom-domain-registry.ts` - `CustomDomainHostDO` owns exact app hostnames and their routing mappings. Check or backfill with `bun run custom-domains:registry`; test with `bun run test:workers -- custom-domain`.
- `email-handle-registry.ts` - `EmailHandleDO`, email handle ownership. `channel-registries.ts` - Slack team / Telegram registries.
- `*-mcp.ts` / `connections-runtime.ts` - Per-provider connection MCP wrappers and shared connection runtime (candidate for an `integrations/` folder).
- `observability.ts` - Shared Cloudflare Analytics Engine event/error writer. New structured instrumentation should go through this helper instead of calling `writeDataPoint` directly.
- `lake-streams.ts` - Tool-call telemetry export (one row per CodeModeToolsBinding call) to an Iceberg table in R2 Data Catalog via Cloudflare Pipelines. The binding is optional and the helper no-ops without it. Setup and queries: `config/pipelines/README.md`.
- `platform-edge-cache.ts` - The only way platform code (main worker or dispatcher) may use the zone Cache API: deployed apps may share `caches.default`, so entries live at secret-keyed URLs, and entries that become code or keys (app bundles, JWKS) are HMAC-signed and verified on every hit. Never `caches.default.match/put` platform data directly. Tests: `bun run test:workers -- dispatcher-cache-integrity`.

Durable Objects use SQLite-backed storage. Prefer:

```ts
this.ctx.storage.sql.exec("SELECT * FROM table WHERE id = ?", id);
this.ctx.storage.kv.put("key", value);
const value = this.ctx.storage.kv.get("key");
```

Do not use legacy async DO storage (`await ctx.storage.get/put`) in new code. Do not use module-level mutable `Map`, `Set`, or singleton instance caches in Worker code; isolate reuse can leak stale state across requests.

For background work in Workers, import `waitUntil` from `cloudflare:workers` and catch/log failures:

```ts
import { waitUntil } from "cloudflare:workers";

waitUntil(
  task().catch((error) => console.error("Background task failed", error)),
);
```

## Observability

- Cloudflare Workers Observability and source-map uploads are enabled in deployed Wrangler configs.
- Structured operational events go to `OBSERVABILITY_EVENTS`; structured errors are mirrored through `ERROR_ANALYTICS`. Use `recordObservabilityEvent` / `recordErrorEvent` from `workers/main/src/observability.ts` for new instrumentation.
- Keep observability payloads diagnostic but not transcript-like: include ids, counts, status, durations, routes, and error metadata; do not store chat message contents, secrets, request bodies, or auth headers. The tool-call lake (`config/pipelines/README.md`) carries timings only; the old transcript lake is no longer written.
- The main app workers attach Tail Consumers to `workers/user-logs-tail/`, which forwards raw Worker trace/log/exception events into `WorkerLogsDO`.
- Production datasets are `chiridion_observability_prod` and `chiridion_errors_prod`; staging uses the corresponding `_staging` datasets. Verify bindings in the environment-specific `wrangler*.jsonc` files before changing collection paths.
- Query Analytics Engine through Cloudflare's SQL API with an account token that has Account Analytics Read. The account id is `CF_ACCOUNT_ID` in Wrangler vars. Example:

```bash
curl "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/analytics_engine/sql" \
  --header "Authorization: Bearer $CF_API_TOKEN" \
  --data "SELECT timestamp, blob1 AS event, blob3 AS component, blob5 AS status, blob9 AS thread_id, double2 AS duration_ms FROM chiridion_observability_staging WHERE timestamp > NOW() - INTERVAL '1' HOUR ORDER BY timestamp DESC LIMIT 100 FORMAT JSON"
```

- `OBSERVABILITY_EVENTS` schema: `blob1 event`, `blob2 severity`, `blob3 component`, `blob4 operation`, `blob5 status`, `blob6 route`, `blob7 method`, `blob8 path`, `blob9 threadId`, `blob10 workspaceId`, `blob11 orgId`, `blob12 userId`, `blob13 requestId`, `blob14 provider`, `blob15 model`, `blob16 errorName`, `blob17 errorMessage`, `blob18 errorStack`; `double1 timestamp_ms`, `double2 duration_ms`, `double3 status_code`, `double4 count`, `double5 size`; `index1 sample key`. A few events carry extra numeric dimensions (`extraCounts`) appended from `double6` on, so the fixed positions above never move; each such event documents its own order at its call site.
- `ERROR_ANALYTICS` has the error-focused subset: `blob1 event`, `blob2 component`, `blob3 operation`, `blob4 status`, `blob5 errorName`, `blob6 errorMessage`, `blob7 threadId`, `blob8 workspaceId`, `blob9 orgId`, `blob10 userId`, `blob11 requestId`, `blob12 route`, `blob13 path`, `blob14 errorStack`; doubles match the same timestamp/duration/status/count/size order.
- Runtime-thread events (`OBSERVABILITY_EVENTS` positions; `blob9-11` thread/workspace/org where known):
  - `app_agent_proxy`: component `app_agents`, one per CAMELRUN call; `blob4` route class, `blob5` outcome, `double2` duration ms, `double3` HTTP status.
  - `app_agent_run_cap` (component `app_agents`) records refusals at the org plan's concurrency limit. `blob4` is `run_start`, `blob5` is `refused`, `double4` the active run count and `double5` the limit.
  - `goal_*` (component `goal_mode`) records goal starts, continuations (including superseded claims), completion, blocks, caps, refusals, pauses, resumes and ends. `blob4` is the operation, `blob5` the status and `double4` the iteration count. `goal_run_event_failed` and `goal_stop_pause_failed` isolate goal errors from ordinary lifecycle bookkeeping. Only identifiers, status and counts are recorded.
  - `runtime_thread_send_failed`: component `runtime_thread`, `blob4` `send`/`first_send`, `blob5` `refused` (`blob16` the refusal code, e.g. `usage_limit`) / `busy` / `runtime_4xx` / `runtime_5xx` / `exception`, `double3` the runtime's HTTP status. Thrown ones also go to `ERROR_ANALYTICS`.
  - `runtime_token_mint_failed`: component `runtime_thread`, `blob4` `token_route`/`page_seed` (the page's first load, token + history), `blob5` `no_agent` (404: the thread has no agent yet) or a thrown error's class as above, `double3` status.
  - `runtime_watch_error` (browser, via /api/client-errors): component `browser`, `blob4` `runtime_watch`, `blob5` the HTTP status or error name; its details carry `phase` `start`/`watch`.
  - `runtime_event_handler_failed` (also `ERROR_ANALYTICS`) / `runtime_event_unknown_thread`: component `agent_runtime_events`, `blob4` the event type, `blob13` the event id. A handler failure answers 500 and the runtime redelivers.
  - `thread_running_lease_expired`: component `workspace_do`, `blob4` `lease_sweep`, `blob5` `any_backend` (the running row does not record which backend ran the turn), `double2` ms since its last heartbeat. `thread_running_lease_refresh_missed`: `blob4` `lease_refresh`, `blob5` the refresher (`runtime_usage`, `chat_thread_do`); a refresh that found no running row (a late tick, or a lease that expired mid-turn).
  - `agent_mcp_call`: component `agent_mcp`, one per tool call on `/mcp/agent`; `blob4` the tool name, `blob5` `ok` / `error` / `forbidden` (authorization refused) / `input_required` / `exception` (thrown; `blob16` its error name), `blob9`–`blob12` thread/workspace/org/user, `double2` duration ms. No arguments or output. `agent_mcp_auth_failed`: the runtime token was refused (401), `blob5` `no_token` / `invalid_token` (expired, wrong audience or issuer, another tenant).
  - `app_private_access_check` records dispatcher member and preview denials or unavailable checks, and revoked leases. `blob4` holds the operation, `blob5` the outcome, `blob11` the org and `index1` the dispatch script name.
  - `app_agent_tool_call` records each dispatcher verification with the result (`ok` or reason class) in `blob5`, org in `blob11`, dispatch script name in `index1`, duration in `double2` and verification HTTP status in `double3`.
- For aggregate counts/sums, account for sampling with `_sample_interval`, for example `SUM(_sample_interval)` instead of `COUNT()`.

## Chat And Runtime Flow

- Every chat thread runs on the hosted agent runtime, camelRun (`qaml-ai/run`; SDK `@camelai/run`), which owns the model loop, history, compaction, retries and turn handoff. Hosted deployments use its v2 API (`AGENT_RUNTIME_V2_*` secrets; `agent-runtime/runtime-v2.ts`, `v2RuntimeUrl` in `runtime-api.ts`); self-host runs the v1 runtime container described in `SELF_HOSTING.md` (`AGENT_RUNTIME_*`). `runtimeDirectThreadsEnabled` in `src/lib/agent-runtime-shared.ts` is the switch. There is no in-DO agent loop, no chat WebSocket and no `/agents/*` route (it answers 404).
- Chiridion keeps one `thread_runtime` row per thread in `OrgDO` (the agent id and the configuration last applied) and no transcript. A send is `POST /api/threads/:id/messages` → `agent-runtime/thread-runtime.ts` (`startRuntimeTurn`: access, bans, file safety, mention context, model route, key scope, spend limit, uploads) → the runtime; stop, preview, human-input answers and fork have sibling routes in `src/routes.ts`. A retry with the same `clientMessageId` is the same request.
- The browser watches the agent itself: `POST /api/threads/:id/token` mints a short-lived read-only token (404 until the first message created the agent); the chat page (`src/components/Chat.tsx`) streams events/state/history from the runtime, and `agent-runtime/v2-thread-read.ts` shapes v2 reads. A private self-host runtime is read through `/api/threads/:id/runtime/...`. Workspace status stays SSE at `/api/workspaces/:id/status/stream`.
- Tools: the runtime calls `ALL /mcp/agent` (v2 agents: `/mcp/agent/v2`; `routes/agent-mcp.ts`), which verifies the runtime's identity token and runs `CodeModeToolsBinding.callToolEnvelope` — the same `code-mode-tools.ts` tools a `js_exec` program sees. There is no shell/`bash` tool; `deploy_project` builds, publishes, returns the live URL and opens preview (`dry_run: true` validates only); `run_notebook` opens a clean run in preview. UI-state tools (todos, preview) write to OrgDO; browsers edit a thread's shared preview tab list with single operations (`PATCH /api/threads/:id/preview`), and each browser tab keeps its own active preview tab. Usage and lifecycle events arrive as webhooks on `POST /agent-runtime/events` (v1) and `/agent-runtime/events/v2`; `agent-runtime/usage.ts` writes usage_log and charges credits. Tool fees (`usage.tool_recorded`, web search at camelRun's catalog price) are v2-only `usage_kind: capability` rows, charged when the run's model usage would be (hosted, not camelCode's free model, not enterprise; BYOK runs record camelAI's cost without charging it). The event is opt-in: the hosted tenant's webhook must list it in its `events` beside `*`.
- Models: `agent-runtime/model-routes.ts` decides how a resolved model runs — the runtime calls the provider itself with the keys of a key scope (`hosted`, or the org's `org_<id>`; `key-scopes.ts`), or the org's ChatGPT (Codex) subscription goes through chiridion's forwarder (`codex-forwarder.ts`, `infra/codex-egress-proxy/`). A model with no route refuses new threads and opens old ones read-only. Channel threads (Discord, Slack, Telegram, email) and scheduled prompts start turns the same way (`channel-turns.ts`, `scheduled-turns.ts`).
- `ChatThreadDO` is only the exporter for threads the deleted in-DO loop ran: it holds their `pi_core_*` history read-only and moves each thread lazily when opened or sent to, or by a sweep (`chat-thread/runtime-migration.ts` drives the leased/committing/moved state machine; `agent-runtime/thread-migration.ts` builds the import; admin endpoints in `routes/admin/runtime-migration-routes.ts`). The class must stay bound and never appear in a migration's `deleted_classes`. `scripts/check-unbounded-pi-core-callers.mjs` (CI) pins the only callers allowed to read a whole transcript.
- Hosted camelRun v2 supports `/goal` across turns when `GOAL_MODE_ENABLED` is enabled. `agent-runtime/goal-mode.ts` is the only loop driver, `identity/org/thread-goals.ts` owns its OrgDO state and run claims, and the agent calls `complete_goal` or `block_goal`. Tests: `bun run test:workers -- goal-mode`.
- Slash commands are allowlisted in `src/lib/slash-commands.ts`; clarifying questions are runtime human inputs answered through `/api/threads/:id/inputs/:inputId`.
- Tests: `bun run test:workers -- agent-mcp agent-runtime runtime-thread thread-migration chat-thread channel-runtime-turns scheduled-runtime-turns`; browser side `bun run test:run -- runtime-thread use-runtime-thread agent-runtime-shared`. `plans/agent-runtime-migration.md` is the design history; its status line predates the cutover.

### Adding a new chat model

When adding a model from Anthropic, OpenAI, OpenRouter, or another provider,
follow the checklist at the top of `src/lib/model-catalog.ts`. The picker,
pricing, and harness routing live in separate files, and the catalog tests fail
if any of them drift apart.

## Uploads, Files, And Safety

- Chat uploads use multipart R2 upload APIs under `/api/workspaces/:id/upload`.
- Workspace file API routes live under `/api/workspaces/:id/fs/*`.
- Code view (developers read, edit and download a project's files): UI in `src/components/project-code/` (chat preview panel "Code" toggle, and `/apps/:scriptName/code`); API `src/routes/api/workspaces.$id.projects.$project.code*.ts` (tree, read, raw, save, zip via `workers/main/src/zip-stream.ts`). The base system prompt tells the agent that users may edit project files directly. Saves need full workspace access and an effective billing plan with `codeEditing` (`authorizeProjectCodeSave` in `src/routes/api/workspace-project-code.server.ts` is the only save authorization, re-checked after the body arrives) and are compare-and-swap on the file's sha256 plus the project DO's identity stamp; each successful save is recorded (actor, path, old/new hash, no content) in the project DO's `project_code_saves` table. Saves hold the project's shared mutation gate; snapshot restore, recursive deletes and the project tombstone hold it exclusively. After the first lookup the UI addresses the project by id (`?by=id`). There is no direct deploy button; the UI hands a fixed deploy request (no file names) to the chat. Tests: `bun run test:run -- project-code zip-stream`, `bun run test:workers -- project-code-access-do runtime-thread-turns`.
- File safety logic lives in `workers/main/src/file-safety.ts` and is applied before agent turns for suspicious uploaded-file/deploy/bridge workflows.
- Notebook content is written by any collaborator, so it never renders in the product document: HTML outputs use sandboxed frames, and Vega / Vega-Lite charts render in a `sandbox="allow-scripts"` `data:` frame whose CSP allows only the Vega libraries and no network (`notebook-preview/chart-frame.ts`; tests `tests/notebook-chart-frame.test.tsx`).
- The agent system prompt is assembled by `workers/main/src/pi-system-prompt.ts` and appended per run from `agent-runtime/run-gates.ts` (`runtimeSystemPromptAppend`); print it with `bun run print:pi-system-prompt`. Keep security-relevant prompt changes explicit and tested.
- Workspace instructions and skills live in OrgDO (`identity/org/workspace-guidance.ts`). `runtimeSystemPromptAppend` reapplies them when `configured.workspaceGuidance` changes, and `read_skill` serves skill bodies. Tests: `bun run test:workers -- workspace-guidance`.

### Integration secret key rotation

- Every sealed secret (OrgDO `integrations`, `llm_provider_config`, `openai_subscription`, `worker_script_env_vars`, the SSO `client_secret_encrypted`, legacy WorkspaceDO `integrations`, the OpenAI device-auth `pending_token`) goes through `src/lib/integration-crypto.ts`. Pass `env` (never a raw key string) to `encryptCredentials`/`decryptCredentials`.
- Formats: legacy unprefixed base64 under `INTEGRATION_SECRET_KEY` (PBKDF2), and `ik2.<kid>.<iv>.<ct>` under `INTEGRATION_KEYRING[kid]` (HKDF). Writes use `INTEGRATION_KEY_PRIMARY` (a wrangler var) when set, legacy otherwise. Unknown kid / malformed ring or blob throws; nothing falls back.
- Ciphertext doubles as a CAS token (token refresh, auth status, the dynamic broker), so never re-encrypt a row outside its owning DO. Re-sealing is `OrgDO.resealIntegrationCredentials` / `WorkspaceDO.resealLegacyIntegrations` (capability-gated, CAS, skips in-flight refreshes, no `env_version`/SSO `config_version` bump), driven by the resumable backfill in `integration-key-reseal.ts` (`/api/admin/integration-keys/reseal`, cron only while `INTEGRATION_KEY_RESEAL_ENABLED=1`).
- Telemetry: `integration_secret_legacy_decrypt` (`blob4` = store) must reach zero, and an `audit` must finish `clean`, before `INTEGRATION_SECRET_KEY` is removed. `integration_secret_reseal` per DO: `double4` resealed, `double5` remaining, `double6` skipped_inflight, `double7` conflicts, `double8` errors.
- Order: `INTEGRATION_KEYRING` secret on every dispatcher, then main; only then set `INTEGRATION_KEY_PRIMARY` (main + dispatchers, staging first). Never drop a kid from the ring while an audit still counts it. Tests: `bun run test:run -- integration-crypto`, `bun run test:workers -- integration-key-reseal`.

## Proxies And Bindings

- Sandbox containers do not get a generic Worker API proxy or any header-authenticated Worker routes. Container access to Worker services goes through DO-side outbound handlers that attach scope (for example the analysis sandbox's `connections.internal`), and deploys go through the platform's own deploy tools (`deployWorkerModulesDirect` in `direct-dispatch-deploy.ts`), not through the container.
- BYOK credentials are scoped by org/thread and should not be placed into container environment variables.
- Any Worker in the account can bind a DO namespace and call every public method (TS `private` is not a boundary). DO methods that return key material, encrypted credential blobs, or decrypted secrets take a required capability argument minted with `mintDoRpcCapability(env, "Class.method")` (`src/lib/do-rpc-capability.ts`, secret `DO_RPC_CAPABILITY_KEY`, needed by main + dispatcher); helpers that touch raw keys are JS-private `#methods`. Tests: `workers/main/tests/do-rpc-capability.test.ts`.
- User app deploys can rewrite internal service bindings such as the data proxy, virtual AI binding, and virtual R2 bucket. Relevant files include `workers/main/src/cf-api-proxy.ts`, `data-proxy-service.ts`, `ai-virtual-binding.ts`, and `r2-virtual-bucket.ts`.
- Outbound database traffic egresses from the sandbox host VM IP `20.46.233.68` (surfaced in direct database connection setup UIs for firewall/VPC allowlisting; constant in `src/lib/sandbox-network.ts`).
- `DbQueryContainer` (bound as `DB_QUERY_SANDBOX`; native Durable Object container, Sandbox SDK 1.0, no user code) is THE SQL query/export path — the connection MCP and the `DATA_PROXY` user-app binding both go through the legacy-contract surface in `workers/main/src/data-proxy.ts` → `db-query-compat.ts` → `db-query-service.ts`. It keeps the static-IP guarantee by dialing databases through a SOCKS relay on the egress relay VM (`infra/db-egress-relay/`); with no relay configured it dials from the container's own IP. The query logic is shipped from the worker per call (not baked): the runner `workers/main/db-query-sandbox-assets/runner/db-query-runner.mjs` is embedded through the `virtual:db-query-runner-source` alias (Vite `?raw` for the main worker, Wrangler `Text` for dispatchers) and piped into node over stdin in one stateless run (`DbQueryContainer.runRunner`); exports write Parquet straight into the workspace's warehouse R2 prefix (an `S3Mount` over an R2 API token on Cloudflare; a copy into the `WAREHOUSE_EXPORT_BUCKET` binding after the run on self-host). The relay forwarder (`cloudflared access tcp`) is a background process started under flock (`startRelayForwarder`); the container has `enableInternet` and no outbound interception. Keep the SSRF denylists in that runner and `infra/db-egress-relay/gost.yaml.example` in sync.

## Stripe Billing And Credits

- Org billing state lives on `org_info` JSON. Key fields include `billing_status`, Stripe customer/subscription ids, purchased credit cents, included/granted credit cents, trial credit grant metadata, and the last included-credit invoice id.
- Hosted model access is enforced in the Worker/DO inference path. Hosted `trialing` and `active` usage requires positive included/purchased credits; BYOK can be used from the free onboarding path and does not consume camelAI credits; `enterprise` bypasses Stripe subscription and credits.
- Hosted credit allowances come from `src/lib/billing-plans.ts`: Starter includes $10/month, Pro includes $40/month, and Team includes $50/month per paid seat. `BILLING_TRIAL_CREDIT_CENTS` and `BILLING_SUBSCRIPTION_INCLUDED_CREDIT_CENTS` are global emergency overrides; do not set them for normal tier-specific pricing.
- Hosted camelCode messages have per-org UTC-day allowances in `BILLING_PLAN_LIMITS`, counted idempotently at turn admission by `identity/org/camel-code-allowance.ts`; BYOK, cron-alarm turns and enterprise are exempt. Manual automation runs count. `CAMEL_CODE_LIMIT_EXEMPT_ORG_IDS` accepts comma-separated org IDs/slugs for staff exemptions; creator privileges do not exempt an org. Inactive paid subscriptions use the Free allowance. `CAMEL_CODE_DAILY_LIMITS_MODE=observe` counts would-block events without refusing or showing an allowance indicator (default `enforce`); counter failures fail open with error telemetry. Channel refusals reply once and are acknowledged without retry.
- Admins can grant credits manually with `POST /api/admin/orgs/:id/credits`; credits add to `billing_credit_grant_total_cents` and can use an idempotency key.
- `STRIPE_MODE` can be set to `test` or `live`; Stripe API calls reject secret keys whose `sk_`/`rk_` prefix does not match. Staging should use `STRIPE_MODE=test`, and production should use `STRIPE_MODE=live`.
- Stripe webhooks land on `POST /api/billing/stripe/webhook`. Subscription events sync status and grant the one-time trial cap; `invoice.payment_succeeded` grants recurring included credits idempotently; credit checkout sessions increment purchased credits.
- Credit balance is purchased credits plus included/granted credits minus sandbox-host usage rows marked `credit_chargeable = 1`.

## Auth, Onboarding, And Admin

- Session/auth helpers are split between app-side loaders/actions in `src/lib/` and Worker-side helpers in `workers/main/src/helpers/`.
- The session cookie's `org_id`/`workspace_id` are only the browser's default (new tabs, full page loads). Each tab sends its own workspace as `X-Camel-Org`/`X-Camel-Workspace` (a same-origin `fetch` wrapper, `src/lib/tab-workspace.client.ts`, pinned from the `_app` loader); `src/lib/tab-workspace.server.ts` checks it for React Router and worker-native sessions alike (reads fall back to the cookie, writes get `409 tab_workspace_unavailable`), and explicit switches answer with the same headers. Never resolve a write's workspace from the cookie alone; native navigations (OAuth starts, downloads) pass an explicit `workspaceId`. Tests: `bun run test:workers -- tab-workspace`, `bun run test:run -- tab-workspace`.
- The main session cookie is a host-only `__Host-` cookie (`workers/main/src/cookies.ts`); never give it a `Domain`. App hosts never see it: private apps sign in via `/auth/worker` into a per-host dispatcher session, and the dispatcher drops app `Set-Cookie`s that carry a `Domain` (on platform hosts) or a platform-reserved name. The legacy `Domain=.camelai.dev` read-and-upgrade fallback is planned for removal 7 days after rollout (active users are upgraded on their first request; the rest sign in again).
- Main-worker responses may only be framed by the main origin (`frame-ancestors 'self'` + `X-Frame-Options: SAMEORIGIN`, `guardFraming` in `browser-request-security.ts`): app hosts are same-site. A response that sandboxes itself (raw file routes) or sets its own `frame-ancestors` keeps its policy. Raw-file responses that a page including them could run or read (scripts, CSS) also send `Cross-Origin-Resource-Policy: same-origin` (`readableWhenEmbedded` in `src/lib/file-content-headers.ts`); images and media do not, so sandboxed HTML previews can still load them.
- `ADMIN_API_KEY` cannot change `is_superuser` (only the OAuth-validated admin MCP principal can). Admin MCP OAuth codes/tokens live under sha256 KV keys (`admin_mcp_*_h:`); the plaintext-key reads are rollout compat to delete after 30 days.
- Reverse-proxy identity providers (auto-login behind Cloudflare Access or Pomerium) share one engine in `workers/main/src/helpers/proxy-auth-core.ts` (JWT verify, JWKS, org mapping, revalidation); per-provider adapters are `access-session.ts` (RS256, get-identity endpoint) and `pomerium-session.ts` (ES256, inline-group claims). The registry/dispatcher is `proxy-auth-providers.ts`; app-side silent login/provisioning is `src/lib/proxy-auth.server.ts`. To add a provider, implement `ProxyAuthProvider` and register it. Tests: `tests/{pomerium,cloudflare-access}-*.test.ts`. Enterprise OIDC SSO per org is separate (`workers/main/src/org-sso.ts`; operator guide `CUSTOMER_SSO_SETUP_GUIDE.md`).
- Self-host Compose uses containerized Caddy as its ingress/TLS service. Bundled Pomerium is plaintext on loopback `127.0.0.1:5444`; do not restore direct Pomerium TLS or a host-installed Caddy service. TLS modes are `automatic` (Cloudflare/Route 53 DNS validation), `external`, and `provided`.
- Self-host agent customization (additive skills + prompt append/prepend) loads from `.selfhost/agent/` at workerd-config generation; see `SELF_HOSTING.md` and `scripts/selfhost-agent-pack.mjs`. Verify with `bun run test:workers -- selfhost-agent-pack` and `bun run test:run -- selfhost-agent-pack-loader`.
- Password auth, OAuth account creation, email verification, onboarding, bans, and blocked signup policies all have tests in `workers/main/tests/`; update or add focused tests when touching these flows.
- First-touch marketing attribution and the durable first-accepted-message definition of `new_camel_activation` are documented in `MARKETING_ATTRIBUTION.md`.
- There is no superuser web UI; admin work goes through the admin REST API and admin MCP below.
- Bearer-auth admin APIs live under `/api/admin/*`; implementation is in `workers/main/src/routes/admin/` (entity detail/management endpoints in `management-routes.ts`); the spec is served at `/api/admin/openapi.json`.
- Admin MCP is served at `/api/admin/mcp` (`https://staging.camelai.dev/api/admin/mcp` in staging) and uses OAuth scope `admin:mcp`. Staging is also behind Cloudflare Access; pass `CF-Access-Token: $(cloudflared access token -app=https://staging.camelai.dev)` when connecting with `mcporter`. If an MCP client opens an authorize URL with `scope=openid+email+profile`, the flow will fail with `invalid_scope`; force `admin:mcp` with `oauthScope` or a pre-registered static OAuth client.
- `admin_js_exec` is the generic superuser remote Worker console for staging/production (binding RPC/fetch, Durable Objects, admin/self/outbound HTTP, assertions, and checked-in smoke suites); its controls live in `workers/main/src/admin-js-exec-controls.ts`, and primitive env values and secrets are intentionally non-readable.
- One hosted org can be exported to a standalone backup with the `ORG_EXPORT.md` workflow (`workers/main/src/org-export.ts`, `routes/admin/org-export-routes.ts`); never use a camelRun tenant export for this, hosted orgs share one tenant.
- A reliable staging smoke path for admin MCP is: register or provide an OAuth client for the chosen localhost callback with `scope: "admin:mcp"`, set `ACCESS_TOKEN=$(cloudflared access token -app=https://staging.camelai.dev)`, then add a private `mcporter` config entry with `baseUrl: "https://staging.camelai.dev/api/admin/mcp"`, `auth: "oauth"`, `oauthScope: "admin:mcp"`, and `headers: { "CF-Access-Token": "$env:ACCESS_TOKEN" }`. Run `npx mcporter auth <server-name>` followed by `npx mcporter list <server-name> --json`. The browser session must be a camelAI superuser, otherwise authorization fails with `Admin access required`.
- Admin and moderation flows often involve durable tombstones in KV plus destructive cleanup. Avoid changing ordering without tests.

## Integrations And Ingress

- Slack ingress starts in `workers/main/src/slack-events-queue.ts`; Discord in `discord-events-queue.ts` (gateway in `workers/discord-bridge/`); Telegram on `/api/integrations/telegram/webhook`. All of them start runtime turns through `agent-runtime/channel-turns.ts`.
- Email ingress starts in `workers/main/src/email-ingress.ts`; workspace addresses are subaddressed by org/workspace slug.
- Local Email Worker ingress can be simulated with `POST /cdn-cgi/handler/email` on the local dev server, passing `from` and `to` query params plus a raw RFC 822-style body. Real MX-routed inbound email always reaches the deployed Worker route, not localhost. Sender authentication (`email-sender-auth.ts`) looks for the topmost `Authentication-Results`/`ARC-Authentication-Results` header from a trusted authserv-id (`mx.cloudflare.net`; override with `EMAIL_INGRESS_TRUSTED_AUTHSERV_IDS`) with a From-aligned (relaxed) DMARC/DKIM/SPF pass. `EMAIL_INGRESS_SENDER_AUTH_MODE` defaults to `log` (accept by envelope sender as before, log `[email-ingress] sender auth` decisions); `enforce` rejects anything else and identifies the member by the authenticated From. In enforce mode a simulated message must include e.g. `Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=<from domain>`.
- Local outbound email uses the `send_email` binding from Wrangler config. For agent email, sender addresses must resolve to workspace email handles on `WORKSPACE_EMAIL_DOMAIN`; do not fall back to `EMAIL_FROM_ADDRESS`/`no-reply` for agent sends.
- OAuth integration code is split across `workers/main/src/services/oauth.ts`, route files, and workspace integration storage. Admin MCP OAuth is implemented separately in `workers/main/src/admin-mcp-oauth.ts`.
- Imported API definitions, typed operation policies and the generic HTTP fallback live in `workers/main/src/connections-runtime.ts` / `connections-service.ts` and the per-provider `*-mcp.ts` wrappers; tests `bun run test:workers -- connections`.
- Scheduled prompts are owned by `WorkspaceCronDO` and exposed through MCP tools; deterministic (no-model) automations run as Cloudflare Workflows (`deterministic-automation-workflow.ts`).

## Project Runtime

- Projects are DO+R2 backed (`backend: "do-r2"`): metadata and source files live in `WorkspaceFilesystemDO` (`ProjectFilesystemClient` for per-project files). Each project also gets a Cloudflare Artifacts repo, but nothing commits to it; the deploy-time source snapshots in the DO (`list_commits` / `revert_project`) are the history.
- Builds/deploys run in `ProjectBuildContainer` (`project-build-container.ts`, native `ctx.container`, Sandbox SDK 1.0; commands in `project-build-commands.ts`); notebook analysis in `AnalysisContainer` (`analysis-container.ts`, native `ctx.container`); SQL in `DbQueryContainer` (`db-query-container.ts`: the runner is piped over stdin per call, databases are dialed through a `cloudflared access tcp` forwarder to the static-IP relay). There is no Sandbox-class session layer, no `probeShell`, no zombie heal: each command is its own process under GNU `timeout`.
- One build container per **workspace** (`projectBuildSandboxKey`, `ws-<workspaceId>`), never shared across workspaces: builds run as root next to every other project of that workspace. Bundle collection only reads real paths inside the project workdir (`realPath`), and build writeback (`bun.lock`, `package.json`) is a compare-and-write against the materialized version (`writeFileIfUnchanged`).
- Container starts are bounded and retried inside the DO (`container-start.ts`): the native API reports no progress (only `running`/`monitor()`), so each start attempt gets a short per-class budget (`*_START_POLICY`), a stuck or failed attempt is destroyed and retried once, and the retry gets the long `freshImageRetryMs` budget when this DO has never started the current image (`LAST_STARTED_IMAGE_KEY`: a host may be pulling it). `containerStartWorstCaseMs(policy)` (attempt + destroy + retry) is what every client-side wait around a start must sit ABOVE — db-query's startup backstop, the build cold-start budget and probe deadline below, and the deployed-app analysis deadline all derive from it.
- A placement that keeps failing starts moves (`sandbox-placement.ts`): a sandbox DO's name carries a generation (`<base>`, `<base>-g<N>`), two whole failed starts within ten minutes rotate it, generation 0 is the registry and bounds rotations, and callers always address generation 0 through `followSandboxGeneration` (a retired generation redirects with `SandboxRelocatedError`). Nothing in these DOs is a source of truth, so a rotation loses only what a container restart already loses. Each DO passes its size from `container-sizing.ts` to `container.start()`. Keep `instance_type` out of Wrangler's `durable_object` declarations. See `tests/container-sizing.test.ts` for sizes, idle windows and image bindings.
- The build container stops after its idle window and takes far longer to start again than the deploy retry ladder spans. `deploy_project`/`add_dependency` therefore run `ensureBuildSandboxReady` (`project-build-readiness.ts`) before their first sandbox call — one `exec("true")` probe when warm, a budgeted re-probe loop when cold — and the 5-attempt ladder (`PROJECT_BUILD_SERVICE_RETRY_DELAYS_MS`) stays as the guard for post-readiness blips (it re-arms the gate between attempts, under one shared budget). The gate and the ladder live in `project-build-readiness.ts`; the admin `project-build-verify` route drives the same pair through `runWithProjectBuildReadiness`, so an operator repro cannot fail on a container the user-facing path would have waited for.
- `ProjectBuildContainer` (native `ctx.container`) has no session layer, so the build path has no zombie handling: every command is its own process under GNU `timeout`, a missing file reads as `null`, a command stopped at its timeout comes back `timedOut: true`, and a call that finds no running container throws `ProjectBuildContainerUnavailableError` (recognized by `ProjectBuildContainerUnavailableError.is()`: across the DO RPC hop only the message survives, prefixed with the name; the next call starts a fresh container).
- `AnalysisContainer` (native `ctx.container`) has no session layer or zombie heal either: every command is its own `bash -c` under GNU `timeout` with the stack's env passed explicitly (`ANALYSIS_BASE_ENV`: `exec()` sees no image `ENV` and starts in `/`), a command stopped at its timeout comes back `timedOut: true` (the service turns that into `error: "Command timed out after <ms>ms"` plus a `sandbox_exec_timeout` event; a program exiting 124 by itself stays an ordinary failure), and a container that stops under a command throws `ANALYSIS_ENVIRONMENT_RESTARTED_MESSAGE` (plus `analysis_container_stopped`), never re-run. `prepare(access)` starts the container with the internet off and registers, in this order, the R2 mounts (`sandbox-mounts.ts`: S3Mount + S3Gateway with an R2 API token on Cloudflare, a copy through the binding on self-host), `connections.internal` → `AnalysisConnectionsGateway` (agent only; org/workspace in its props) and a catch-all → `AnalysisEgress` (PyPI over HTTPS for the agent, 520 for everything else). A hostname intercept registered after the catch-all gets nothing, so a live mount that needs repair on a running container replaces the container instead. The agent container is named `<workspaceId>`, the deployed-app one `app-<workspaceId>` (export mount only, no egress); the class refuses access that does not match its name.
- A probe on a stopped build container blocks for the DO's whole bounded start, so every probe carries its own deadline (`PROJECT_BUILD_PROBE_TIMEOUT_MS`, below `PROJECT_BUILD_COLD_START_BUDGET_MS`; both derived from `containerStartWorstCaseMs(PROJECT_BUILD_START_POLICY)`, never hard-coded below it) and the probe command a container-side bound.
- Permanent build-container startup failures never wait (`isProjectBuildPermanentStartupError`: the build image missing from the deployment, or no container application for the class). Transient causes are the probe's own failures, the exec deadline, `ProjectBuildContainerUnavailableError`, and Durable Object errors the runtime marks `retryable`.
- While a cold boot is in progress the tools stamp `buildEnvironment` onto the result so the agent does not re-deploy into the same boot window.
- Idle containers are stopped by TWO mechanisms (`container-idle.ts`): the native `setInactivityTimeout`, which only counts from the moment the Durable Object becomes inactive (so a DO holding one pending request — an exec the Worker side abandoned at its client deadline — keeps its container forever; prod had 42 standard-3 containers up for days to weeks at ~0% CPU), and the `ContainerIdleReaper` DO alarm, armed at `lastActivity + idleMs` by every container operation and delivered regardless of pending requests, which destroys the container when nothing touched it for the idle window and no in-flight operation is still within its own container timeout + grace (`container_idle_stop`, status `idle` or `wedged`). Keep both; a new sandbox DO must wire the reaper too.
- When a build FINISHES the tools call `noteBuildSessionActivity`, which stretches the container's inactivity timeout (`setInactivityTimeout`) to `PROJECT_BUILD_ACTIVE_SESSION_WINDOW_MS` so a second deploy in the same chat does not pay another cold boot. The `durable_object` scheduling policy has no `max_instances`: warm build containers count only toward the account's concurrent container limits, so widen the window with that in mind.
- Every sandbox exec-class call is bounded CLIENT-side by `createSandboxExecDeadline` (`sandbox-exec-deadline.ts`): op-class default/max (the same constants the services forward container-side) + an op-class IO overhead + a 15s marshalling grace. That covers the whole exec-class surface, including preludes — db-query's relay-forwarder probes and mount ensures run through the same deadline, since their `timeout` is enforced container-side only. The agent's legs are wrapped at the tool boundary (`code-mode-tools.ts`); the deployed-app leg (`AnalysisService.runCodeForApps`, reached through the broker with no tool boundary) wraps itself, with the DO's worst-case start as its overhead because `prepare()` blocks on it. The container's own `timeout` stays primary and its error still wins inside the grace; the deadline only stops a wedged container from holding the caller (an agent tool call, an app request) until the runtime's or the edge's own timeout. The analysis project legs size their IO overhead to the tree (`analysisProjectIoOverheadMs`) because materialize/persist is one RPC round trip per file.
- Nothing is cancelled container-side from the Worker: the native `exec()`'s abort signal only SIGKILLs the direct child, signalling a process that already exited raises an internal Durable Object error, and there is no `startProcess()`/`killProcess()` in 1.0 — a command abandoned by a client deadline stays bounded by its container-side `timeout` (GNU `timeout` kills the process group). Two consequences are load-bearing: `deploy_project`/`add_dependency` share ONE budget across the retry ladder and an EXHAUSTED budget is terminal (`run` refuses to dispatch rather than starting a build it would abandon into the same per-project workdir; the ladder stops on it), and cold-boot waits and backoff sleeps are charged OUTSIDE that budget via `deadline.excluding` so a container wake cannot eat the build's own time.
- Stop (`POST /api/threads/:id/stop`) aborts the run on the runtime; a sandbox RPC already in flight keeps running until its own deadline, since nothing is killed container-side.
- Code-mode tool failures are recorded at the `callToolEnvelope` seam as `code_mode_project_tool_call_failed`, for BOTH surfaces: a throw, and an operational failure returned as a value (`{ success: false }` / `{ ok: false }`). The `provider` column carries `throw`/`value`. Value-shaped failures used to be invisible — a gated deploy failing every attempt showed nothing in telemetry. Two value shapes are deliberately NOT failures (`toolValueFailureMessage`): a SHELL OUTCOME (`exitCode`/`stdout`/`stderr` present — `analysis_exec`/`run_code`/`run_notebook`/`add_python_dependency` set `ok:false` for any non-zero exit of user code, whose `error` field is the container's raw stderr and must never reach ERROR_ANALYTICS), and a `cancelled: true` user-declined confirmation; a STAGED outcome (`deploy_project`'s `stage: build | validate | deploy`) is recorded by stage, exit code and status only, because its `errorSummary` is distilled from the build log (user test output, TypeScript diagnostics with user paths). Events are deduped on tool+message and capped per binding instance (`CODE_MODE_TOOL_FAILURE_EVENT_BUDGET`); the value-path message is bounded (`CODE_MODE_VALUE_FAILURE_MESSAGE_MAX`) so it cannot inflate that key, and carries no fabricated stack. Arguments and program output are never logged.
- The legacy Azure `project-runtime-service` VM, its `PROJECT_RUNTIME_HOST` bridge, the VM `bash`/`vm_exec`/`clone_project` tools, and all their deploy/dev/migration scripts have been removed. The only remaining VM is the static-IP database egress relay (`infra/db-egress-relay/`). Do not reintroduce a project VM runtime.

## Hosted Apps

- Each hosted environment’s bare app domain (`camelai.app`, derived from `MAIN_APP_URL` / `LOCAL_APP_VANITY_DOMAIN`, never self-host) serves the public abuse-report page and `/.well-known/security.txt` (`workers/dispatcher/src/app-domain.ts`, page in `app-domain-page.ts`).
  Tests: `bun run test:workers -- dispatcher-app-domain`, `bun run test:run -- dispatcher-styled-pages`.
- **App agents run on camelRun.** Every deploy binds `CAMELRUN` (`cf-api-proxy.ts` `camelRunAppBinding`) to `CamelRunAppService` (`camelrun-app-service.ts`, routes in `camelrun-app-routes.ts`) through the broker: camelRun's v2 API on chiridion's hosted tenant, with agent keys scoped by the registry instance (`capp.<appId>@<appInstanceId>.<key>`, or `capp.<appId>.<key>` for legacy apps), an allowlist of routes and fields, platform-stamped `toolIdentity.context` (`org`, `workspace`, `app`, `key`, `billing`, with `app` stamped as `<appId>@<appInstanceId>` for instance-scoped apps), the thread model route, and a per-run spend cap. Usage arrives on `/agent-runtime/events/v2` as `usage_surface: "app_agent"` rows. The agent calls the app's own tools at the reserved `/__camelai/agent-tools`, where the dispatcher verifies camelRun's tool JWT (`agent-runtime/app-agent-tool-verifier.ts`) and hands the app `x-camelai-agent-identity` (`app-agent-tools.ts`). The `ai-chat` template (`project-scaffold-ai-chat.ts`) is the reference app; the agent's guidance is `sandbox/skills/developing-software/AI-APPS.md`. Tests: `bun run test:workers -- camelrun-app app-agent-tool-verifier dispatcher-dynamic-routing agent-runtime-events binding-validation`, `bun run test:run -- ai-chat-project-scaffold-build`.
- Apps deploy directly to the Dynamic Worker R2 bundle store (`direct-dispatch-deploy.ts`, `services/deploy.ts`); nothing in the deploy path runs in a container. The dispatcher always uses **Dynamic Workers**, retaining registry reads for org, quota and bundle metadata. `TenantObjectSupervisorDO` hosts each tenant Durable Object as a sharded SQLite facet, with `quota-policy.ts` tiers, `outbound-gate.ts`, and encrypted secrets. Dynamic Workers reach platform services (AI, connections, data proxy, analysis, warehouse, logs) only through `DynamicServiceBroker`, the trusted entrypoint the main worker exports as `MAIN_APP_BROKER`.
- WfP import, lazy migration, live forwarding and operator migration routes/scripts are removed. This cleanup must only merge after every registry entry is `runtime_mode=dynamic` and 24h of zero `lazy_migration_hit` / live forwarding. It does not delete WfP scripts or stored state. Tests: `bun run test:workers -- dynamic-workers-runtime dispatcher-dynamic dynamic-service-broker`.
- Read-only WfP shim name lookup and persisted DO address records remain: completed imports can still need them to locate an existing facet. Remove these only after every named instance has a verified persisted mapping. Keep the installed source shims until then; this repo no longer generates or installs them. `MIGRATION_HMAC_SECRET` remains for authenticating that read-only lookup and decrypting existing secret overlays; operator migration routes are gone.
- Explicitly incomplete imports (an `in_progress` marker or import checkpoint) refuse tenant execution; this is a read-only safety check, with no importer or resumption path. On legacy-marked apps, an unresolved name also needs a completed destination before execution.
- Quotas and cost: the app quota tier (`AppQuotaTier`: free / starter / pro / enterprise / exempt) follows the org's billing plan (`billingPlanToQuotaTier`) and is re-synced on billing changes; fleet-wide alerts, usage dashboards and limit emails come from one 15-minute Analytics Engine query (`app-quota-alerts.ts`, dataset `APP_USAGE_AE`); the account-wide quarantine is `workers/app-usage-guard/`. Legacy WfP cost-control maintenance remains separate from the dynamic deploy path.
- Public access: the dispatcher admits a preview token, then a member session, and only then serves an anonymous request when OrgDO's `worker_scripts` row (`getWorkerScript`) says public for the same app instance (`app_instance_id`, stamped into the KV record) as the record it executes. That answer is reused per colo for 5 s as an HMAC-signed Cache API entry (reads coalesced per isolate, 2 s RPC bound; `workers/dispatcher/src/public-access.ts`); the KV registry's `is_public` is not trusted. Anonymous SSE and WebSocket connections recheck every 5 s and reconnect after 5 min; other bodies recheck once a minute and end short when revoked, keeping a declared `Content-Length` (a compressed 206 passes untouched: it is not decodable on its own) (`revocable-response.ts`). Turning access off waits 7 s for new anonymous admissions to stop. Open anonymous live connections are cut within about 10 s of the change (`app-public-access.ts`), and app responses never reach shared caches (`applyAppResponseCachePolicy`). Event `app_public_access_check` records failed and disagreeing checks. Tests: `bun run test:workers -- dispatcher-public-access dispatcher-revocable-response org-do-app-registry`.
- Member sessions on private apps: `/auth/worker` mints one and the dispatcher re-checks it on every request (`validateWorkerSessionForOrg`), both requiring an active org that still lists the user (`isAdmittedOrgMember` in `src/lib/org-entry.server.ts`, built on OrgDO RPCs the previous main Worker already serves, since the dispatcher deploys first); an archived org keeps its member rows but admits no one. A session's `created_at` is the one-time token's mint time, so a logout during the callback still revokes it. App hosts carry no Cloudflare Access or Pomerium assertion, so a proxy-auth session is refused an hour after `/auth/worker` proved the live identity (`PRIVATE_APP_PROXY_IDENTITY_REPROOF_MS`): a navigation re-proves it there, a background request gets 401 until then. On top of that org admission (which also reads the org's ban record; the session check reads the user's), a private app admits only people with access to the workspace that owns it, for the app instance being served: one app-level policy, `checkAppViewerAccess` (`workers/main/src/app-viewer-access.ts`), shared by the dispatcher (`validateWorkerSessionForApp`), `/auth/worker` and the app screenshot route. A signed-in person without access gets a 403, never a sign-in loop. Member and preview responses that can outlive their check hold a lease on the admitting credential and app instance: WebSockets and SSE recheck every 30 s and reconnect after 30 min (preview ones at token expiry), other bodies once a minute; a slow response is rechecked before its headers go out. On self-host the runner refuses a record that is not the workspace (and instance) the dispatcher authorized. Preview tokens and trusted `fetchWorkspaceApp` requests carry the workspace and app instance and are compared with OrgDO's current row. The session cookie is `__Host-chiridion_run_session` and its record admits only the app origin that created it; sign-in is bound to the starting browser by a `__Host-chiridion_app_signin` nonce, and the session id is derived from the grant and that nonce. A cookie admits an unsafe request or WebSocket only from the app's own origin (`app-request-origin.ts`). Tests: `bun run test:workers -- worker-auth app-viewer-access selfhost-dispatcher-auth single-tab-settings dispatcher-app-cookies`.
- Per-app runtime secrets and env vars: `/api/workspaces/:id/apps/:scriptName/env-vars` plus the agent tools `prompt_app_secrets` / `list_app_secrets` (the user enters values in a dialog; the agent never sees them). Custom domains: `code-mode-custom-domains.ts`. Tests: `bun run test:workers -- org-do-app-env-vars user-app-cost-controls app-quota-alerts`.

## Testing Guidance

- Place tests next to the surface they cover:
  - `tests/` — React Router UI, `src/lib`, and other non-worker unit tests (`bun run test` / `test:run`).
  - `workers/main/tests/` — Worker, Durable Object, and Miniflare tests (`bun run test:workers`). Agent evals live in `workers/main/tests/evals/`.
  - `e2e/` — Playwright (`bun run test:e2e`).
- For UI route/component changes, run at least `bun run typecheck` and the most relevant Vitest test(s).
- For Worker/DO behavior, prefer focused `bun run test:workers -- <test-file>` or `bun run test:workers` when the surface is shared.
- For changes crossing browser chat, worker routing, and project runtime behavior, test the smallest representative path plus typecheck.
- Add tests when changing auth, billing/usage, admin purge/ban behavior, proxy auth, file safety, or persistence semantics.
- `sandbox/validate-notebook.py` is canonical; `workers/main/analysis-sandbox-assets/validate-notebook.py` must stay byte-identical (`tests/analysis-sandbox-asset-drift.test.ts`).

## Error Handling Culture

- Prefer failing loudly and early over silently swallowing errors or falling back to unclear behavior. Hidden failures make production bugs much harder to debug.
- Only add fallbacks when they preserve a clearly defined user experience and still expose enough signal through errors, logs, or tests to diagnose the original failure.
- Do not convert unexpected persistence, auth, upload, billing, or runtime/tool failures into empty data unless the caller explicitly treats "not found" as a valid state.

## Local Environment Notes

Minimal prerequisites: Node.js 22+, Bun, Tailscale, and Cloudflare credentials for deployed/bound services.

Common local secret/config files:

- `.dev.vars` for Worker/dev secrets.
- `wrangler*.jsonc` for environment-specific Cloudflare config.
Useful local variables include `CF_GATEWAY_TOKEN`, OAuth client IDs/secrets, `INTEGRATION_SECRET_KEY`, `TOKEN_SIGNING_SECRET`, and email provider settings.


## Maintenance Rules

- Keep this guide short. Prefer pointers to files and tests over duplicating implementation details.
- When adding a major subsystem, add a short map entry and the canonical test command.
- When removing or renaming a subsystem, update this file in the same change.
- If a detail is likely to drift quickly, document where to verify it instead of freezing it here.

## Cursor Cloud specific instructions

Durable, non-obvious notes for running this repo inside a Cursor Cloud VM (no Cloudflare account/credentials available). Standard commands live in the `README.md` / `package.json` tables above — this section only captures the gotchas.

- **Run fully offline with `E2E_LOCAL=1`.** The default `bun run dev` marks several bindings `remote: true` (`AI`, `R2_BUCKET`, `ARTIFACTS`, `BROWSER`, `send_email`) and expects a Cloudflare login. Setting `E2E_LOCAL=1` forces every binding into local Miniflare and disables sandbox containers (see `vite.config.ts`), so no Cloudflare creds and no Docker are needed for the web app. Use `E2E_LOCAL=1 bun run dev:local-auth` (auto-seeds a `Local Dev` user/org/workspace and auto-logs-in; localhost-only) → app on `http://localhost:3001`.
- **`.dev.vars` is required to boot** and must contain non-empty `TOKEN_SIGNING_SECRET` and `INTEGRATION_SECRET_KEY` (random values are fine — copy `.dev.vars.example`). It is gitignored; the setup step already created one in the snapshot, so it normally persists across sessions. Recreate it if missing.
- **Exercising a real chat turn offline (no model creds):** run the deterministic fake LLM `node scripts/fake-llm.mjs` (port `8788`) and start the dev server with `TEST_LLM_REPLAY_URL=http://localhost:8788` so `resolvePiModel` routes model calls to it. The fake echoes text after `Reply with:` (prefixed `[fake-llm] `). Full hello-world command:
  ```bash
  TEST_LLM_REPLAY_URL=http://localhost:8788 E2E_LOCAL=1 bun run dev:local-auth
  ```
- **Local Playwright E2E:** `E2E_LOCAL=1 bun run test:e2e` reuses an already-running `:3001` dev server (and `:8788` fake LLM) via `reuseExistingServer`; if you want Playwright to own both, stop your manual servers first. Chromium + system deps are already installed in the snapshot (`bunx playwright install --with-deps chromium` to refresh). The two `connections-local` specs can flake against a live Vite dev server (dialog open timing); the app page itself loads fine.
- **CI gates `lint`, `typecheck`, `check:unbounded-pi-core`, `build`, unit, worker, discord-bridge and self-host tests** (`.github/workflows/ci.yml`, sharded). Keep all of them green locally before pushing; `bun run check:unused` is the stricter optional sweep.
- **Bun** is installed at `~/.bun/bin/bun` and symlinked to `/usr/local/bin/bun` so it resolves in non-login shells (the update script's `bun install --frozen-lockfile` depends on this).
