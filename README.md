<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/camelAI-fullname-logo-darkmode.svg">
    <source media="(prefers-color-scheme: light)" srcset="public/camelAI-fullname-logo-lightmode.svg">
    <img alt="camelAI" src="public/camelAI-fullname-logo-lightmode.svg" width="360">
  </picture>
</p>

<p align="center">
  An AI coding assistant for persistent workspaces, connected data, and deployable applications.
</p>

<p align="center">
  <a href="https://camelai.com">Website</a> ·
  <a href="https://camelai.dev">Open camelAI</a> ·
  <a href="https://github.com/qaml-ai/camelAI/actions/workflows/ci.yml">CI</a> ·
  <a href="LICENSE">MIT License</a>
</p>

## What camelAI does

camelAI gives teams persistent AI coding workspaces backed by Cloudflare. Each
chat thread's coding agent runs on [camelRun](https://run.camelai.com)
([`qaml-ai/run`](https://github.com/qaml-ai/run)), our hosted agent runtime.
camelAI supplies the agent's tools, model keys, billing, and UI. Users can
connect external services and data, build applications, and publish them to
managed app hosts.

The platform includes:

- persistent chat threads and project files
- AI coding agents with workspace-aware tools
- integrations for APIs, databases, email, Slack, Discord, and other services
- isolated application builds, notebook analysis, and SQL execution
- previews and production publishing as Cloudflare Dynamic Workers
- organization, authentication, billing, usage, and administrative controls

## Quick start

### Prerequisites

- Node.js 22 or newer
- [Bun](https://bun.sh/)
- a Cloudflare account with access to the development resources
- Docker for sandbox-backed features and agent evals

Install the project and create a local secrets file:

```bash
git clone https://github.com/qaml-ai/camelAI.git
cd camelAI
bun install --frozen-lockfile
cp .dev.vars.example .dev.vars
```

Replace the placeholder signing and encryption secrets in `.dev.vars`. For
hosted model access, also add a development Cloudflare AI Gateway token. You can
instead configure an Anthropic, OpenAI, OpenRouter, Bedrock, or custom provider
from the organization settings after the app starts.

Start the app with local authentication:

```bash
bun run dev:local-auth
```

Open [http://localhost:3001](http://localhost:3001). The local-auth command is
restricted to the Vite development server and seeds a `Local Dev` user,
organization, and workspace.

To exercise the normal OAuth flow, use:

```bash
bun run dev
```

The port defaults to `3001` and can be changed with `VITE_DEV_PORT`.

## Architecture

```text
React Router SSR + browser (reads the camelRun agent with a short-lived token)
                  |
                  v
       Cloudflare main Worker + Durable Objects
       (OrgDO, UserDO, WorkspaceDO, WorkspaceFilesystemDO, ...)
            |                         ^
            | messages, config        | tool calls over MCP (/mcp/agent),
            v                         | usage webhooks
       camelRun agent runtime (the harness)
       model loop, history, compaction
                  |
       +----------+-----------+----------------+
       |                      |                |
       v                      v                v
Code Mode dynamic     WorkspaceFilesystemDO   Short-lived Cloudflare
Worker / V8 isolate     SQLite + R2 files      sandbox containers
JavaScript tools,       Artifacts history      build / notebook / SQL
data connections

deploy_project: project files -> build sandbox -> bundle in R2 + registry in KV
                                                   |
                                                   v
                              Dispatcher Worker -> Dynamic Worker (live app)
                                                   |
                                                   v
                                 TenantObjectSupervisorDO (app Durable Objects)
```

The agent harness is camelRun, our hosted agent runtime. It owns the model loop,
conversation history, and compaction for every chat thread; hosted threads use
its v2 API, and the self-hosted target runs its v1 container. It is not Claude
Code or Codex. Anthropic, OpenAI, OpenRouter, Bedrock, and custom endpoints can
provide the underlying model, but they do not provide the harness.

camelAI is the platform around the harness. The main Worker checks access,
creates and configures each thread's camelRun agent
(`workers/main/src/agent-runtime/`), and serves the agent's tools over MCP. It
supplies model keys from hosted or per-organization (BYOK) key scopes, and
bills usage reported back by webhook. The agent uses native file tools and
writes JavaScript instead of bash; Code Mode runs that JavaScript in fresh V8
isolates with explicit platform and connection methods. Credentials remain
outside the execution sandbox. `ChatThreadDO` survives only as a read-only
exporter for older threads that have not yet moved to camelRun.

Project files live in `WorkspaceFilesystemDO`, with small files in Durable
Object SQLite and larger files in R2. Cloudflare Artifacts provides git history.
Linux is reserved for short-lived jobs that need it: application builds,
notebook analysis, and database queries run in dedicated Cloudflare sandbox
containers. Builds and analysis use `standard-3`, and queries use `standard-1`.
With `durable_object` scheduling, each container selects its size at startup
from [container-sizing.ts](workers/main/src/container-sizing.ts). For larger
workloads, [Cloudflare allows custom sizes](https://developers.cloudflare.com/containers/platform/limits/)
up to 8 vCPU, 24 GiB of memory and 40 GB of disk without a limit increase.
The image must fit the selected disk.

Published user applications run as Cloudflare Dynamic Workers. A deploy stores
the app's bundle in R2 and its registry entry in KV
(`workers/main/src/dynamic-worker-registry.ts`). The dispatcher loads the bundle
for each request, and `TenantObjectSupervisorDO` hosts the app's own Durable
Objects as facets with SQLite storage.

The dispatcher always serves apps as Dynamic Workers, regardless of the legacy
registry `runtime_mode` value. Deploys and rollbacks publish Dynamic Worker
bundles; the registry still supplies org, quota and bundle metadata. WfP import,
lazy migration and live forwarding code is removed. This cleanup must only merge
after every registry entry is `runtime_mode=dynamic` and 24h of zero
`lazy_migration_hit` / live forwarding. WfP scripts and stored state are not deleted.
Read-only shim name lookup, persisted facet-address records and encrypted secret
overlays remain for existing apps. Retiring the lookup requires evidence that
every named instance already has a persisted mapping to its imported data.

For the earlier design, where the agent loop ran inside a Durable Object, and
the tradeoffs that led here, read [Our coding agent runs in a Cloudflare Durable
Object, not a
VM](https://camelai.com/blog/our-coding-agent-runs-in-a-cloudflare-durable-object-not-a-vm).

For deeper implementation details and repository conventions, see
[AGENTS.md](AGENTS.md).

## Repository structure

| Path | Purpose |
| --- | --- |
| `src/` | React Router application, routes, UI, and shared libraries |
| `workers/main/` | Main Worker, Durable Objects, MCP tools for the agent, and sandbox services |
| `workers/main/src/agent-runtime/` | Threads on camelRun: turns, model routes, key scopes, usage webhooks |
| `workers/dispatcher/` | Routing for published user applications |
| `workers/app-usage-guard/` | Usage monitoring for published apps (observe mode in production) |
| `workers/discord-bridge/` | Discord Gateway connection and control Worker |
| `sandbox/` | Agent skills and project scaffold templates |
| `scripts/` | Development, deployment, eval, and maintenance tooling |
| `tests/` | Application and shared-library unit tests |
| `workers/main/tests/` | Worker, Durable Object, Miniflare, and agent eval tests |
| `e2e/` | Playwright end-to-end tests |
| `infra/` | Self-hosting and database egress infrastructure |

## Development commands

Use Bun for JavaScript and TypeScript commands.

| Command | Purpose |
| --- | --- |
| `bun run dev` | Start React Router development with Cloudflare bindings |
| `bun run dev:local-auth` | Start development with a seeded local identity |
| `bun run build` | Create a production build |
| `bun run typecheck` | Generate route types and run TypeScript checks |
| `bun run lint` | Run source and import checks |
| `bun run test` | Run Vitest in watch mode |
| `bun run test:run` | Run application and shared-library tests once |
| `bun run test:workers` | Run Worker and Durable Object tests |
| `bun run test:all` | Run application and Worker test suites |
| `bun run test:e2e` | Run Playwright end-to-end tests |

When changing UI routes or components, run typecheck and the most relevant unit
tests. For Worker or Durable Object behavior, prefer a focused worker test:

```bash
bun run test:workers -- <test-file>
```

Agent evals require Docker and additional credentials. Run a committed eval by
manifest ID:

```bash
bun run test:eval <eval-id>
```

The client and worker CI shards use the shared Azure `azure-ci` runner pool for trusted main/production branch
runs when `CI_RUNNER_LABELS` is `["self-hosted","Linux","X64","azure-ci"]`. PRs use GitHub-hosted runners.
Docker smoke jobs and browser E2E retain hosted runners because they use shared container names or fixed ports.
The organization runner group also enforces the trusted workflow/branch allowlist; changing a PR's `runs-on`
cannot grant access. This trusts branch pushes and does not itself require code review. Delete `CI_RUNNER_LABELS`
to return all new jobs to hosted runners. The Azure pool has four slots shared with run and camel-bots, capped at
8 vCPUs and 24 GiB with CPU priority over DST but no reserved cores. Each test shard uses two Vitest workers.

## Self-hosting

camelAI has a supported single-machine Docker Compose target for private
networks and on-premises evaluation:

```bash
bun run selfhost:init
bun run selfhost:doctor
bun run selfhost:up
```

The self-hosted target supports the web application, authentication, model
providers, durable state, project source files and local history, project
builds and deployments, notebooks, SQL execution, and browser rendering.
Outbound email and password-email verification are intentionally unavailable,
as is multi-node failover.

See [SELF_HOSTING.md](SELF_HOSTING.md) for the release-image and source-build
modes, capability contract, authentication, outbound-email policy, and
operator validation. Detailed requirements, Compose and provider
configuration, backup, and upgrade procedures are in
[infra/selfhost/README.md](infra/selfhost/README.md).

## Deployment

Deployment commands are intended for maintainers with access to the relevant
Cloudflare account and environment secrets.

```bash
# Main application
bun run deploy:main:staging
bun run deploy:main:prod

# Published-app dispatcher
bun run deploy:dispatcher:staging
bun run deploy:dispatcher:prod
```

A dispatcher deploy restarts every published app's in-flight requests,
including long-running AI binding calls, so batch dispatcher changes and deploy
them during quiet periods.

The main application deploys from GitHub Actions: pushes to `main` deploy
staging and the manual Deploy to Production workflow deploys prod (see
[infra/deploy/README.md](infra/deploy/README.md)).
The commands above remain the local fallback.

Other Workers have dedicated `deploy:*` scripts in [package.json](package.json).
Environment-specific bindings live in the corresponding `wrangler*.jsonc`
files.

### Usage limits for published apps

Published apps are not blocked or quarantined for usage. Production runs the
usage guard with `USAGE_GUARD_MODE=observe`, and the dispatcher enforces only
runaway caps (`workers/dispatcher/src/dynamic/quota-policy.ts`), which never
apply to enterprise or exempt tiers. Turning any further enforcement on is a
deliberate product decision, not a default.

### Re-applying user-app cost controls (Workers for Platforms apps)

This retained maintenance tooling applies only to legacy Workers for Platforms
scripts; normal app deploys and rollbacks now publish Dynamic Worker bundles.
The WfP cost-control wrapper implements an alarm throttle and per-script CPU limit (`USER_APP_ALARM_MIN_INTERVAL_MS`,
`USER_APP_ALARM_DAILY_BUDGET`, `USER_APP_CPU_MS` on the main worker; see
`workers/main/src/user-app-cost-controls-policy.ts`). The CPU limit defaults to
15000 ms (Cloudflare's own default is 30 s). `USER_APP_CPU_MS_OVERRIDES` sets it
per app: a comma- or whitespace-separated list of `<dispatchScriptName>=<ms>`,
for example `example-app--acme=30000 other-app--acme=0`, where `0` leaves
that app without a `cpu_ms` limit. Malformed entries are ignored with a warning.
The backfill script reads both from the target's `wrangler.<env>.jsonc` vars and
retains its legacy eligibility scan. Replaying a cached deploy artifact now
publishes a Dynamic Worker bundle with the configured CPU limit; it no longer
uploads a WfP script. Dynamic quota enforcement remains in the dispatcher.

```bash
# Dry run (default): read-only Cloudflare API calls, lists what would be redeployed
CLOUDFLARE_API_TOKEN=... bun run backfill:user-app-cost-controls --env prod --order alarm-spend --limit 20

# Redeploy, top alarm spenders first, one app at a time
CLOUDFLARE_API_TOKEN=... ADMIN_API_KEY=... bun run backfill:user-app-cost-controls \
  --env prod --apply --order alarm-spend --limit 20
```

- `--scripts a,b,c` limits the run to those dispatch script names; `--limit N`
  stops after N redeploys; `--delay-ms N` sets the pause between them (default 2000).
- **Replaying publishes a new bundle, which can reset active Durable Object
  facets** (in-memory state and open WebSockets are dropped;
  storage is kept). Run it off-peak and start with a small `--limit`.
- Apps are skipped when they already carry the current controls, have no
  artifact record in the usage-guard state, are quarantined or suspended by the
  usage guard, or hold a deploy lease. The summary counts each skip reason, and
  the script exits non-zero if any redeploy failed.
- `--apply` calls `POST /api/admin/apps/:dispatchScriptName/cost-controls` on the
  target environment, so the main worker there must already include this code.

## Contributing

Before opening a pull request:

```bash
bun run typecheck
bun run lint
bun run test:all
```

Add focused tests for behavior changes, especially around authentication,
billing, persistence, file safety, and administrative operations. Follow the
architecture and code conventions in [AGENTS.md](AGENTS.md), and keep
feature-specific documentation close to the code it describes.

## License

camelAI is available under the [MIT License](LICENSE).
