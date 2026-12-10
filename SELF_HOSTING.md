# Self-hosting camelAI

The supported self-host target is a single Linux VM running Docker Compose. The
application runs under workerd, and workerd starts isolated Docker containers
for project builds, notebook analysis, and database queries.

## Release images and source builds

Production installations should use the release Compose file with immutable
image references. At minimum, `.env.selfhost` must set `SELFHOST_APP_IMAGE` to
the camelAI application image published for the selected release. The
local-artifacts, project-build, analysis, database-query, container-egress and
agent-runtime image variables must refer to the matching release as well.
Prefer digest-pinned values:

```dotenv
SELFHOST_APP_IMAGE=ghcr.io/your-org/camelai-selfhost-app@sha256:...
SELFHOST_LOCAL_ARTIFACTS_IMAGE=ghcr.io/your-org/camelai-selfhost-local-artifacts@sha256:...
SELFHOST_PROJECT_BUILD_IMAGE=ghcr.io/your-org/camelai-selfhost-project-build@sha256:...
SELFHOST_ANALYSIS_IMAGE=ghcr.io/your-org/camelai-selfhost-analysis@sha256:...
SELFHOST_DB_QUERY_IMAGE=ghcr.io/your-org/camelai-selfhost-db-query@sha256:...
SELFHOST_CONTAINER_EGRESS_IMAGE=ghcr.io/your-org/camelai-selfhost-container-egress@sha256:...
SELFHOST_CADDY_IMAGE=ghcr.io/your-org/camelai-selfhost-caddy@sha256:...
SELFHOST_POMERIUM_IMAGE=pomerium/pomerium@sha256:...
SELFHOST_AGENT_RUNTIME_IMAGE=ghcr.io/qaml-ai/run@sha256:...
SELFHOST_AGENT_RUNTIME_POSTGRES_IMAGE=postgres:16@sha256:...
```

Pin all ten dependency references from the same release manifest
(`selfhost-release.json`). Seven are camelAI images, and Pomerium is the tested
upstream image. From `selfhost-v0.2.0`, the last two are the bundled agent
runtime (`ghcr.io/qaml-ai/run` at the version the release pins) and its
Postgres (see "Upgrading to the runtime"). The container-egress
wrapper is required for the known Docker 29 bridge-interception bug and is
covered by the attached-container functional smoke.

Release mode does not build application code on the VM and does not mount a
mutable repository checkout into the application container. This is the
recommended enterprise deployment mode.

For development or release validation from a checkout, set:

```dotenv
SELFHOST_DEPLOYMENT_MODE=source
```

The self-host scripts then add `docker-compose.selfhost.source.yml`, which
builds the application and sandbox images from the current checkout. Source
mode is slower, consumes substantially more disk, CPU, and memory, and should
not be used as a production update strategy.

Initialize and validate the installation with:

```bash
bun run selfhost:init
# Edit .env.selfhost with identity, TLS, DNS, and AI settings.
bun run selfhost:configure
bun run selfhost:doctor
bun run selfhost:up
```

`SELFHOST_AUTH_MODE=bundled-pomerium` is the default production path.
`selfhost:up` automatically adds the Caddy front door, the Pomerium overlay,
and, when HTTPS terminates on the VM, its loopback-JWKS overlay.
External Pomerium and Cloudflare Access remain supported for enterprises that
already operate an identity-aware proxy.

The application container has read-write access to the Docker socket so workerd
can manage sandbox containers. Anyone who can control that container should be
treated as having root-equivalent control of the VM.

On Linux the app service intentionally uses host networking. workerd's
`localDocker` engine assigns loopback addresses to the sandbox egress
sidecars, which are unreachable through a nested Compose bridge. The app still
listens on `SELFHOST_BIND_ADDRESS` (default `127.0.0.1`), so keep that loopback
default and put the deployment behind the documented reverse proxy.

## Per-user LLM usage limits

`selfhost:init` generates a distinct `ADMIN_API_KEY` in `.env.selfhost`. The
operator API accepts it as a bearer token; keep it on the host and never pass it
to project containers, sandbox code, or deployed apps. The CloudFormation and
Terraform single-node installers also run `selfhost:init`, so they generate and
retain the same separate secret in the installation's `0600` environment file.
Upgrades preserve that file. Backups intentionally exclude it along with the
other operator-owned secrets, so retain the environment file in your normal
secret backup system.

For an existing source-mode installation created before this key existed, run
`bun run selfhost:migrate-secrets` once. `selfhost:up` also performs that
idempotent migration automatically.

Run the following commands on the installation host. They read only the two
needed values with the self-host dotenv parser (without sourcing or exporting
the rest of the environment) and use the loopback app URL, which bypasses the
interactive Pomerium login protecting the public URL:

```bash
ADMIN_API_KEY="$(bun -e 'const {readSelfhostEnv}=await import("./scripts/selfhost-common.mjs"); process.stdout.write((await readSelfhostEnv(true)).ADMIN_API_KEY || "")')"
BASE_URL="$(bun -e 'const {readSelfhostEnv}=await import("./scripts/selfhost-common.mjs"); process.stdout.write((await readSelfhostEnv(true)).SELFHOST_INTERNAL_APP_URL || "http://127.0.0.1:3001")')"
curl -fsS -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  "${BASE_URL}/api/admin/orgs?limit=100"
curl -fsS -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  "${BASE_URL}/api/admin/users?limit=100"
```

Inspect one rolling report and its exact provider/model pricing discovery. The
report range is inclusive at `from` and exclusive at `to`:

```bash
NOW_MS=$(date +%s000)
FROM_MS=$((NOW_MS - 30 * 24 * 60 * 60 * 1000))
curl -fsS -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  "${BASE_URL}/api/admin/orgs/${ORG_ID}/usage/users?from=${FROM_MS}&to=${NOW_MS}"
curl -fsS -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  "${BASE_URL}/api/admin/orgs/${ORG_ID}/usage/pricing"
```

Custom model IDs must have exact pricing before a limited member can use them.
An all-zero override is valid for an operator-owned model that is genuinely
free. Pricing `PUT` is a full replacement, not an upsert: first `GET` the
current list, merge the change, and send the complete desired `prices` array.
The following is safe only when this is the complete desired list:

```bash
curl -fsS -X PUT -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  -H 'Content-Type: application/json' \
  --data '{"prices":[{"provider":"custom","model":"acme-code-70b","input_usd_per_million":0.8,"output_usd_per_million":2.4,"cache_creation_usd_per_million":1,"cache_read_usd_per_million":0.08}]}' \
  "${BASE_URL}/api/admin/orgs/${ORG_ID}/usage/pricing"
```

Set simultaneous rolling limits, or clear them with an empty list:

```bash
curl -fsS -X PUT -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  -H 'Content-Type: application/json' \
  --data '{"limits":[{"window_hours":24,"limit_usd":5,"label":"daily"},{"window_hours":720,"limit_usd":50,"label":"30-day"}]}' \
  "${BASE_URL}/api/admin/orgs/${ORG_ID}/usage/users/${USER_ID}/limits"

curl -fsS -X PUT -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  -H 'Content-Type: application/json' --data '{"limits":[]}' \
  "${BASE_URL}/api/admin/orgs/${ORG_ID}/usage/users/${USER_ID}/limits"
```

Limits are rolling stop-new-pull soft caps. A pull already accepted can cross a
cap, and concurrent pulls can settle afterward; the next pull is denied. With
an active limit, an unknown requested model or any unpriced LLM row still in an
active window fails closed. Adding an override makes future pulls for that exact
provider/model eligible, but historical rows are never repriced: an existing
unpriced row continues to block until it ages out of every configured window or
the operator clears the affected user's policy. Main/child agents, context
compaction, and attributable virtual-AI calls count. Auxiliary title,
completion-summary, and chat-group icon generation is not covered in this
version.

When finished, remove the key from the shell:

```bash
unset ADMIN_API_KEY BASE_URL
```

Within a live chat-thread isolate, a failed accounting write is retained and
retried with the same idempotency key before another model pull. That pending
retry queue is currently isolate-local; eviction during an accounting outage is
the remaining recovery boundary.

## Capability contract

`GET /api/selfhost/health` is both the readiness endpoint and the
machine-readable self-host capability contract. The response contains a
versioned `capabilities` object:

```json
{
  "ok": true,
  "mode": "selfhost",
  "status": "ok",
  "checks": [],
  "capabilities": {
    "version": 3,
    "features": {
      "project_builds": {
        "state": "configured",
        "available": null,
        "configured": true,
        "implementation": "workerd-local-docker",
        "verification": {
          "status": "not_checked",
          "command": "bun run selfhost:container:smoke:project"
        }
      },
      "project_deploys": {
        "state": "configured",
        "available": null,
        "configured": true,
        "implementation": "workerd-local-docker",
        "verification": {
          "status": "not_checked",
          "command": "bun run selfhost:container:smoke:mount && bun run selfhost:container:smoke:project"
        }
      },
      "notebooks": {
        "state": "configured",
        "available": null,
        "configured": true,
        "implementation": "workerd-local-docker",
        "verification": {
          "status": "not_checked",
          "command": "bun run selfhost:container:smoke:analysis"
        }
      },
      "sql": {
        "state": "configured",
        "available": null,
        "configured": true,
        "implementation": "workerd-local-docker",
        "verification": {
          "status": "not_checked",
          "command": "bun run selfhost:container:smoke:db-query"
        }
      },
      "connections_binding": {
        "state": "configured",
        "available": true,
        "configured": true,
        "implementation": "ConnectionsService"
      },
      "outbound_email": {
        "state": "disabled",
        "available": false,
        "reason": "Outbound email is disabled in self-host mode. No SMTP transport is implemented."
      },
      "smtp": {
        "state": "disabled",
        "available": false,
        "reason": "SMTP is reserved as a future self-host transport and is not implemented."
      }
    }
  }
}
```

Self-hosted sandbox storage is synchronized, not mounted: workerd's local R2
has no S3 endpoint and containers get no `/dev/fuse`, so no `SYS_ADMIN` or
unconfined AppArmor profile is needed. Before each analysis run the Worker
copies what changed under the workspace's R2 prefixes into the container
(`/uploads`, `/warehouse/<workspace>`, `/outputs`), and after it copies the
run's writes and deletions under `/outputs` back
(`workers/main/src/sandbox-mounts.ts`). `selfhost:doctor` runs this
bidirectional mount smoke whenever the images are already local; it must pass
before treating analysis as healthy.

Project builds and analysis run on `ProjectBuildContainer` and
`AnalysisContainer`, the classes Cloudflare runs: they drive their containers
through workerd's native Durable Object container API (`ctx.container`, Sandbox
SDK 1.0). The generated workerd config exposes `SELFHOST_PROJECT_BUILD_IMAGE`
and `SELFHOST_ANALYSIS_IMAGE` to them as the named images `project-build` and
`analysis`. Those images are built from
`workers/main/project-build-container.Dockerfile` and
`workers/main/analysis-container.Dockerfile`; both carry the Sandbox SDK's
amd64-only `sandbox-shim`. On an arm64 host, build the analysis image natively
(`node scripts/build-analysis-sandbox-image.mjs --tag
camelai-selfhost-analysis:1.0.0`, or source mode): Jupyter is unreliable under
amd64 emulation, and the shim runs fine under it. The analysis container starts
with the internet off; the Worker serves `connections.internal` and forwards
only PyPI over HTTPS, the same as on Cloudflare. To roll back, pin the previous
release's images. `selfhost:container:smoke:project`,
`selfhost:container:smoke:analysis` and `selfhost:container:smoke:mount`
exercise the real classes against the images.

SQL queries and warehouse exports run on `DbQueryContainer`, the same class
Cloudflare runs: the config exposes `SELFHOST_DB_QUERY_IMAGE` to it as the
named image `db-query` (built from `workers/main/db-query-container.Dockerfile`,
amd64). On self-host an export is written to a directory inside
the container and copied into the `WAREHOUSE_EXPORT_BUCKET` binding when the
export finishes, so it needs no FUSE or S3 credentials.
`node scripts/selfhost-container-smoke.mjs db-query` exercises the class
(`bun run selfhost:container:smoke:db-query`; add
`SELFHOST_SMOKE_PUBLIC_DB=1` to also query a public Postgres).

Intentionally disabled capabilities do not make the service unhealthy. Failed
runtime checks still return HTTP 503 and `status: "fail"`. In particular,
`PROJECT_BUILD_SANDBOX`, `ANALYSIS_SANDBOX`, and `DB_QUERY_SANDBOX` are required
bindings. If one is missing, its dependent features report
`state: "unavailable"` instead of claiming local-Docker parity.
For a present binding, `configured` means the namespace and image were wired;
it does not claim Docker execution was tested by the lightweight HTTP probe.
Run the named deep-smoke command in `verification.command` for that evidence.

### Disable CONNECTIONS bindings for deployed apps

Deployed apps normally receive an `env.CONNECTIONS` service binding that can
list and invoke workspace connections (credentials stay platform-side; results
can still return connection-backed data into the app). For on-prem installs that
must keep that broker off:

```dotenv
CONNECTIONS_BINDING_ENABLED=false
```

When disabled:

- new deploys do not rewrite or inject a `CONNECTIONS` binding
- `ConnectionsService` (and deployed-app `ANALYSIS`/`WAREHOUSE` connection
  catalog methods) fail closed, covering already-published apps
- the health capability reports `connections_binding.state: "disabled"`
- the agent system prompt and relevant `read_skill` results tell the model not
  to build apps that call `env.CONNECTIONS` (chat/`js_exec` connection guidance
  stays)
- chat-agent tools, `js_exec`, and the Connections settings UI remain available

Redeploy apps after flipping the flag so stored self-host worker records drop
the binding. Runtime fail-closed still protects apps that were not redeployed.

## AI calls from deployed apps

Deployed apps that declare the `AI` binding call models with
`env.AI.run(model, input)`. On an install with `SELFHOST_AI_PROVIDER=bedrock`,
these calls go to Bedrock with the install's own key and region
(`SELFHOST_AI_API_KEY`, `SELFHOST_AI_AWS_REGION`), the same provider chats use.
Apps built on hosted camelAI work unchanged and never see the key: the binding
runs in the dispatcher, outside app code.

- **Models.**
  - The tiers `cheap`, `fast` and `auto` run Claude Sonnet 5.5. `smart` runs
    Claude Opus 5.5.
  - Claude model ids in their usual spellings (`anthropic/claude-opus-5.5`,
    `claude-sonnet-5-5`, `anthropic.claude-haiku-5-5`) run that Claude model on
    Bedrock.
  - Claude Sonnet 5.5, the `auto` tier's model, answers every other text
    model: Workers AI `@cf/...` ids, and GPT, Gemini, DeepSeek, Kimi and other
    OpenRouter ids. The response's `model` field names the model that
    answered.
  - Models that make images, audio or other non-text output fail with an
    error that names the model.
- **Inputs and results.** Apps can send chat `messages` (including tools and
  `stream: true`), or a plain text `prompt`, which is sent as one user
  message. Any other input, such as text to embed or audio, fails with an
  error that names the model. A result is an OpenAI chat completion
  (`choices[0].message.content`) that also has the text in `response`, as
  Workers AI returns it. A stream is OpenAI `chat.completion.chunk`
  server-sent events, as on hosted camelAI.
- **Usage.** Calls are recorded in the organization's usage with provider
  `bedrock`, like chats, and never use camelAI credits.
- **Not included yet.** Image generation (`env.CAMELAI.generateImage`) and
  audio transcription (`env.CAMELAI.transcribeAudio`) don't run on Bedrock.
  Apps can't reach Bedrock's GPT models yet.

On an install with another `SELFHOST_AI_PROVIDER`, `env.AI.run()` doesn't work
yet. An install that uses a Cloudflare AI Gateway instead of `SELFHOST_AI_*`
serves it through the gateway.

## TLS front door

Caddy is the ingress service for every supported Compose installation.
In automatic and provided modes it is the public TLS front door; in external
mode it is a private origin behind the enterprise TLS terminator. Pomerium and
the camelAI application remain on loopback. The default mode automatically
obtains and renews certificates with ACME DNS validation, which is required
because deployed applications use a wildcard hostname.

Choose exactly one mode in `.env.selfhost`:

### Automatic certificates (recommended)

For a DNS zone hosted by Cloudflare:

```dotenv
SELFHOST_TLS_MODE=automatic
SELFHOST_TLS_DNS_PROVIDER=cloudflare
SELFHOST_TLS_ACME_EMAIL=platform-ops@example.com
SELFHOST_TLS_CLOUDFLARE_API_TOKEN=...
```

Create a narrowly scoped Cloudflare API token with Zone Read and DNS Edit on
only the zone containing the camelAI, Pomerium authenticate, and app wildcard
hostnames. `selfhost:configure` copies it into a protected, read-only secret
mount for Caddy. It is not passed to the container as an environment variable.

For Route 53:

```dotenv
SELFHOST_TLS_MODE=automatic
SELFHOST_TLS_DNS_PROVIDER=route53
SELFHOST_TLS_ACME_EMAIL=platform-ops@example.com
SELFHOST_TLS_ROUTE53_HOSTED_ZONE_ID=Z0123456789EXAMPLE
SELFHOST_TLS_AWS_REGION=us-east-1
```

On EC2, prefer an instance role and leave the access-key fields blank. The AWS
templates create a role policy restricted to TXT ACME challenge records in the
selected hosted zone. A non-AWS VM may set
`SELFHOST_TLS_AWS_ACCESS_KEY_ID`, `SELFHOST_TLS_AWS_SECRET_ACCESS_KEY`, and an
optional session token; the generator writes them to a protected credentials
file.

### Existing enterprise TLS terminator

If an ingress controller, load balancer, or enterprise reverse proxy already
owns certificates:

```dotenv
SELFHOST_TLS_MODE=external
SELFHOST_TLS_EXTERNAL_BIND_ADDRESS=127.0.0.1
SELFHOST_TLS_EXTERNAL_PORT=8080
```

Point the trusted proxy at that HTTP origin and preserve the original `Host`
header. Keep the origin on loopback when the proxy is on the VM. If it must be
reachable over the network, set the bind address to `0.0.0.0` and restrict the
VM firewall/security group to the proxy addresses. Never expose this plaintext
origin directly to users. External Cloudflare Access or Pomerium authentication
must use this TLS mode because those proxies own the public TLS boundary.

### Operator-provided certificate

Use this fallback when automated DNS credentials are not permitted:

```dotenv
SELFHOST_TLS_MODE=provided
SELFHOST_TLS_CERTIFICATE_FILE=/secure/path/tls.crt
SELFHOST_TLS_PRIVATE_KEY_FILE=/secure/path/tls.key
```

The unencrypted PEM key and certificate chain must cover the main hostname,
Pomerium authenticate hostname, every deployed-app wildcard, and a separate
iframe wildcard when configured. Files installed as
`.selfhost/tls/tls.crt` and `.selfhost/tls/tls.key` are also detected. Existing
deployments with direct Pomerium TLS are migrated automatically from
`.selfhost/pomerium/tls.crt` and `.selfhost/pomerium/tls.key`.

After changing any TLS setting, run:

```bash
bun run selfhost:configure
bun run selfhost:doctor
bun run selfhost:up
```

## Authentication and email-dependent flows

Self-host mode has no outbound email transport. Setting
`EMAIL_FROM_ADDRESS` or `WORKSPACE_EMAIL_DOMAIN` does not enable delivery, and
there is no supported SMTP configuration today.

The recommended Compose deployment includes Pomerium Core in all-in-one mode:

```dotenv
SELFHOST_AUTH_MODE=bundled-pomerium
SELFHOST_MAIN_HOSTNAME=camel.example.com
POMERIUM_AUTHENTICATE_URL=https://authenticate.example.com
POMERIUM_AUTHENTICATE_HOSTNAME=authenticate.example.com
POMERIUM_IDP_PROVIDER=oidc
POMERIUM_IDP_PROVIDER_URL=https://idp.example.com/application/o/camelai/
POMERIUM_IDP_CLIENT_ID=camelai
POMERIUM_IDP_CLIENT_SECRET=...
POMERIUM_DEFAULT_ORG_NAME=Your Organization
POMERIUM_ISSUER=camel.example.com
POMERIUM_AUDIENCE=camel.example.com
```

Register `https://authenticate.example.com/oauth2/callback` with the OIDC
provider. The authenticate hostname must be distinct from the camelAI hostname.
`selfhost:configure` writes Pomerium's Docker-mounted secret files with
restrictive permissions so the client, cookie, and shared secrets are not
visible in `docker inspect`. Pomerium binds only to
`127.0.0.1:5444` behind Caddy and retains only `DAC_OVERRIDE`, which lets it
read operator-owned `0600` mounts on Linux without weakening their host
permissions. Never expose that plaintext listener.

Set `SELFHOST_AUTH_MODE=external-pomerium` or `cloudflare-access` to use an
existing enterprise proxy instead. Password signup is rejected before creating
a user because its verification email cannot be delivered.
Verification-email resend and the email-backed help
form return explicit unavailable errors. Organization invitations are still
created so an administrator can copy and deliver the invitation URL through an
approved channel; the API and UI report that the email itself was not sent.
The coding agent's `send_email` tool is omitted from discovery and rejected at
the server boundary.

### Deployed-app previews and authentication

The chat preview embeds a deployed-app hostname inside the camelAI page, so it
is cross-origin even when `LOCAL_APP_IFRAME_DOMAIN` and
`LOCAL_APP_VANITY_DOMAIN` are the same. Self-host deployments support the same
per-app public/private setting as hosted camelAI. In bundled-Pomerium mode,
deployed-app wildcard routes allow unauthenticated requests to reach the
dispatcher, which serves public apps directly and redirects private apps
through camelAI authentication. `selfhost:configure` also adds this response
policy to both deployed-app wildcard routes:

```http
Content-Security-Policy: frame-ancestors 'self' <SELFHOST_PUBLIC_BASE_URL origin>
```

This intentionally supersedes Pomerium's default
`X-Frame-Options: SAMEORIGIN` for browsers that support CSP `frame-ancestors`.
It preserves same-origin app framing and permits only the configured camelAI
origin as an additional parent. The live `selfhost:doctor` check sends a
synthetic app-host request through Pomerium and verifies that policy whenever
the stack is running. Operators using external Pomerium, Cloudflare Access, or
another ingress must allow both `*.LOCAL_APP_VANITY_DOMAIN` and
`*.LOCAL_APP_IFRAME_DOMAIN` to reach the dispatcher if public apps are required,
and configure the equivalent response policy there. A deployment-wide ingress
authentication rule on either wildcard intentionally overrides camelAI's
per-app public setting.

The preview sandbox lets user-initiated popups escape into a normal top-level
window and permits top-level navigation only after a user gesture. This supports
popup-based OAuth and explicit "continue in this tab" flows without allowing a
deployed app to redirect camelAI automatically. It does not override an identity
provider that refuses to render its login page in an iframe. Browser
third-party-cookie restrictions can also affect embedded sessions. Use **Open
in new tab** when a provider requires an ordinary full-page redirect.

Do not add a fake local SMTP service, silently discard messages, or accept
unencrypted SMTP credentials merely to make these flows appear successful.

### Future internal SMTP transport

A future implementation should add a real, operator-selected transport rather
than reusing the Cloudflare Email Sending binding. A proposed configuration
surface is:

```dotenv
SELFHOST_EMAIL_TRANSPORT=smtp
SELFHOST_SMTP_HOST=smtp.corp.example
SELFHOST_SMTP_PORT=465
SELFHOST_SMTP_TLS=implicit
SELFHOST_SMTP_USERNAME=...
SELFHOST_SMTP_PASSWORD=...
SELFHOST_SMTP_FROM=camelai@corp.example
```

These variables are design placeholders and have no effect today. Before they
become supported, the implementation must provide required TLS with certificate
verification, secret handling that avoids logs and generated config files,
connection and delivery timeouts, recipient/header validation, bounded
attachments, auditable delivery results, and tests for verification,
invitation, support, and agent-originated messages. The health contract should
only mark `smtp` and `outbound_email` available after a live transport check
succeeds.

## Agent customization (skills and prompt)

Enterprise self-host installs can add skills and append deployment instructions
without rebuilding the application image. On container start,
`selfhost-workerd-config` loads `.selfhost/agent/` (mounted read-only into the
app container) and injects it into the Worker.

```text
.selfhost/agent/
  README.md                 # created by selfhost:init / configure
  prompt.append.md          # added after the stock camelAI system prompt
  prompt.prepend.md         # optional policy text before the stock prompt
  skills/
    acme-runbooks/
      SKILL.md              # same YAML frontmatter format as sandbox/skills/
      references/foo.md     # optional extras; read via read_skill({ skill, file })
```

Example skill:

```markdown
---
name: acme-runbooks
description: Follow ACME internal deploy checklists. Use when shipping internal tools.
---

# ACME runbooks

1. Call `read_skill({ skill: "developing-software" })` before creating projects.
2. Prefer the `crud` template for internal tools.
3. Never invent production URLs; use `deploy_project` results.
```

Example prompt append:

```markdown
Always prefer internal package mirrors. Do not suggest third-party SaaS unless
the user asks. When creating apps for Finance, include an audit log table.
```

Rules:

- Customization is **additive**. Full system-prompt replacement is not
  supported; stock safety, tool, and evidence rules always remain.
- Custom skills appear in `## Available Skills` and are served by `read_skill`.
- Deployment skills take precedence over bundled skills, and workspace skills
  (Settings → Workspace → Skills) cannot use a bundled or deployment skill’s name.
  If a deployment skill later takes a workspace skill’s name, camelAI uses the
  deployment skill and skips the workspace skill until a member renames it.
- Workspace instructions follow the deployment’s appended instructions.
- After editing the pack, restart the app (`bun run selfhost:up` or recreate the
  `app` container) so workerd-config regenerates bindings.
- Escape hatches: `SELFHOST_AGENT_PROMPT_APPEND`, `SELFHOST_AGENT_PROMPT_PREPEND`,
  `SELFHOST_AGENT_SKILLS_JSON`, `SELFHOST_AGENT_SKILLS_DIR`, and
  `SELFHOST_AGENT_HOST_DIR` (Compose host mount path).

`GET /api/selfhost/health` reports an `agent-pack` check summarizing what loaded.

## Upgrading to the runtime

From `selfhost-v0.2.0`, chat threads run on the camelAI agent runtime, which
the install runs itself. The runtime keeps each thread's agent (its model
loop, history and sandbox) and calls camelAI's tools over MCP. In
`selfhost-v0.1.18` and earlier, each thread ran its own loop inside the app.
From v0.1.18, upgrade with plain `bun run selfhost:upgrade` ("Operational
validation" below). Its upgrader already hands over to the target release's
upgrader, which adds the runtime's secrets and starts the runtime.

### What changes

- **New containers.** `agent-runtime` (image `SELFHOST_AGENT_RUNTIME_IMAGE`,
  `ghcr.io/qaml-ai/run:<version>`, pinned by digest in release
  manifests) and `agent-runtime-postgres` (`postgres:16`, pinned by digest).
  The app starts after the runtime is healthy.
- **New volumes.** `agent-runtime-data` (agents' transcripts, files and
  volumes) and `agent-runtime-postgres` (the runtime's index). Both are in
  `selfhost:backup`/`selfhost:restore`; a backup taken before the first start
  of this release skips them. Budget about 1 vCPU and 2 GB of memory more.
- **Private by design.** Like the app, the runtime shares the VM's network
  namespace and listens on loopback only (`127.0.0.1:8790`). Its Postgres runs
  in its own container, published to the VM's loopback only
  (`127.0.0.1:15432`, where the runtime reaches it, password-protected);
  neither is reachable from other hosts. The app reaches the runtime on
  loopback, and the runtime calls the app's `/mcp/agent` tools and
  `/agent-runtime/events` webhook at `http://127.0.0.1:<SELFHOST_APP_PORT>`. Browsers never reach the runtime: the
  runtime mints browser tokens with no URL (`AGENT_BROWSER_URL` is empty), so
  the app hands the browser its own read route
  (`/api/threads/:id/runtime/...`) and passes each read through, with the
  user's session checked first and the browser token checked by the runtime.
- **New secrets and settings in `.env.selfhost`.** `selfhost:init` writes
  them; on an existing install `selfhost:migrate-secrets` (which
  `selfhost:up` and `selfhost:upgrade` also run) adds whichever are missing
  and never rotates one that exists:
  `AGENT_RUNTIME_TENANT` (the install's single tenant, `camelai-selfhost`),
  `AGENT_RUNTIME_API_TOKEN` (its operator token, the app's credential on the
  runtime), `AGENT_RUNTIME_SESSION_SECRET` and `AGENT_RUNTIME_SECRETS_KEY`
  (the runtime's token signing and stored-key encryption: keep them, changing
  either breaks existing agents or stored keys), `AGENT_RUNTIME_POSTGRES_PASSWORD`,
  and the two image references. Optional: `SELFHOST_AGENT_RUNTIME_PORT`,
  `SELFHOST_AGENT_RUNTIME_POSTGRES_PORT` and
  `SELFHOST_AGENT_RUNTIME_OUTBOUND_ALLOW_ORIGINS`. The session secret,
  secrets key and database password guard the runtime's volumes, so
  `selfhost:migrate-secrets` and `selfhost:init` (with `--force` too) refuse to
  generate them while `agent-runtime-postgres` or `agent-runtime-data` exist:
  restore them from a backup of `.env.selfhost` instead (a rollback keeps one
  beside its snapshot: `.selfhost/releases/<timestamp>/env.selfhost.replaced-*`).
- **Provisioned at every start.** Before workerd starts, the app waits for the
  runtime, upserts the `camelai-thread` definition (stable id; a changed spec
  is a new revision) and registers its events webhook once, keeping the
  webhook's signing secret on the `app-state` volume. If the runtime cannot
  be reached, the last provisioned state is used; on a first start without
  one, chats cannot run until it can, and the log says so.
- **Models.** Threads run on the provider in `SELFHOST_AI_*`, which the app
  syncs into each organization's key scope on the runtime. That operator
  endpoint (`custom` on your network: vLLM, a gateway) may be plain `http`,
  but the runtime reaches private addresses only at origins you allow,
  exactly (`scheme://host:port`):
  `SELFHOST_AGENT_RUNTIME_OUTBOUND_ALLOW_ORIGINS=http://10.1.2.3:8000`
  (`selfhost:doctor` warns when `SELFHOST_AI_BASE_URL` needs one). Endpoints
  organizations set themselves must be `https` and never on loopback. A model
  with no runtime route cannot start a chat.
- **What agents can reach on the VM.** The runtime's outbound guard blocks
  loopback and private addresses except the exact origins it is given
  (`AGENT_OUTBOUND_ALLOW_ORIGINS`): the app's own `http://127.0.0.1:<port>`
  (for its tools and events) and the ones above. Those are for the runtime's
  own calls (MCP tools, model providers, webhooks); agents' `web_fetch` never
  gets them, so an agent cannot fetch the app, the runtime's API, Postgres or
  Caddy on loopback. Caddy's admin API listens on a private unix socket, not
  on TCP. This needs a runtime release with `AGENT_OUTBOUND_ALLOW_ORIGINS`.
  Under `SELFHOST_AUTH_MODE=local` with `LOCAL_AUTH_BYPASS` the app itself
  needs no credentials, which the doctor warns about: keep that mode to smoke
  tests.

`bun run selfhost:doctor` checks the runtime: its secrets and image pins, and
while the stack runs, that it is healthy, the operator token is the tenant's,
the definition calls the app's tools, the events webhook has every event (and
is this app's only one), and the app accepts an event signed with the
provisioned webhook secret. At start, the app refuses to fall back to its last
provisioned state when the runtime rejects the operator token or it belongs
to another tenant: fix `AGENT_RUNTIME_API_TOKEN` instead.

### New and existing threads

Every thread runs on the runtime; the app no longer runs chats itself (its
in-app loop is gone). Threads created before an install had the runtime are
moved there: when they are opened, and by the automatic thread sweep ("Moving
existing threads" below). `SELFHOST_AGENT_RUNTIME_DIRECT_THREADS` no longer
does anything.

### Rollback

`bun run selfhost:upgrade -- --rollback .selfhost/releases/<timestamp>` (the
upgrade prints the exact command) returns to the release in that snapshot:

1. It backs up the volumes, unless you pass `--skip-backup`.
2. It saves the current `.env.selfhost` beside the snapshot as
   `env.selfhost.replaced-<time>`.
3. It restores the snapshot's `.env.selfhost` and checkout, with one
   exception. When the snapshot lacks a value for something the rollback
   leaves in place, the current value is kept: `ADMIN_API_KEY`, and the
   runtime's secrets and settings (`AGENT_RUNTIME_*` and
   `SELFHOST_AGENT_RUNTIME_*`, such as an outbound allow-origin you added).
   An upgrade from `selfhost-v0.1.18` or earlier always has such values,
   because the older release's upgrader took the snapshot before the runtime's
   secrets existed. Without them, the next upgrade would refuse to start over
   the runtime's volumes.
4. It starts the restored release in the background with that release's own
   `selfhost:refresh` (`docker compose up -d --wait`), then runs that release's
   doctor and deep smokes.

A rollback does not reverse migrations: the app's D1 migrations and the
runtime's Postgres migrations only run forward. When a schema has to go back,
restore the matching pre-upgrade volume backup first.

- **To a release without the runtime** (`selfhost-v0.1.18` or earlier):
  Compose removes the `agent-runtime` and `agent-runtime-postgres` containers,
  because that release does not define them. Their volumes and secrets stay,
  and the next upgrade picks them up again. The pre-upgrade backup has no
  runtime volumes, so restoring it leaves them as they are. The older release
  cannot open threads created on the runtime. It does not know which threads
  moved there either. Expect it to show a moved thread as it was before the
  move, and anything sent to that thread from the older release does not
  reach the runtime. Keep such a rollback short.
- **Between two releases that both bundle the runtime:** the runtime's
  containers stay, on the snapshot's runtime image. An older runtime image
  cannot read data a newer one has migrated, so when the pinned runtime
  version differs, also restore the pre-upgrade backup, which includes the
  runtime's volumes.

## Moving existing threads

Threads created before an install ran on the agent runtime were stored
inside the app (in ChatThreadDO). The app no longer runs them there: it keeps
their storage, read-only, and moves each to the runtime with its history, by
itself and with no downtime:

- **When it is opened.** Opening a thread that has not moved yet moves it
  (its page says "Moving this conversation…" for the moment that takes), and
  a message sent to it from a channel or a schedule moves it first. A very
  long history is imported up to the runtime's limit, and the full original
  transcript is kept in the thread's files.
- **By the thread sweep**, in the background: every start of the app begins a
  pass, which walks every organization's threads not yet moved and moves each.

A thread that cannot move (its history is over what the runtime imports,
`too_large`, or refused by it, `invalid_history`, or its model has no runtime
route) opens read-only: its most recent history, with a note, and no
composer. Start a new chat to continue it.

**Support window.** The part of the app that exports these threads is kept
for at least 6 months (until 2027-04) after the release that removed the
in-app loop. After that, a later release may remove it: to upgrade past it,
first upgrade through a release that still has it and let the sweep report
complete (`bun run selfhost:doctor`), so every thread has moved.

The sweep:

- **Bounded.** A few threads move at once, one short step at a time (never
  two steps together), so users keep working; a move that takes minutes (a
  very long history) finishes on its own while the sweep goes on.
- **Paused when the runtime fails.** If the runtime does not answer, or
  several moves fail in one step, the sweep pauses (1 minute, doubling, at
  most 30) rather than burn through every thread; the doctor and the log say
  so.
- **Resumable.** Its progress (a cursor per org and thread, and a record of
  every thread it could not move yet) is in the app's D1 database, so a
  restart resumes where it stopped. After a complete pass it looks again every
  six hours, and at every start.
- **Visible.** The app log has a `[selfhost:runtime-sweep]` line whenever its
  progress changes, and `bun run selfhost:doctor` reports it under "runtime
  thread sweep": complete, or how many threads moved, will be retried, or were
  skipped, with each skipped thread's org, id and reason. The admin API has
  the same, as JSON:

  ```bash
  curl -s -H "Authorization: Bearer $ADMIN_API_KEY" \
    http://127.0.0.1:3001/api/admin/selfhost/runtime-sweep
  ```

  `POST` the same path with `{"action": "start"}` to begin a new pass now,
  or `{"action": "reset"}` to forget its records.
- **What it skips.** A thread whose model has no runtime route (for example
  a custom endpoint the runtime may not call; see "Upgrading to the runtime"),
  or whose history the runtime will not take (`too_large`,
  `invalid_history`); such a thread opens read-only. Failed attempts are
  retried with a growing delay (1 minute, doubling, at most an hour); one
  still failing after 12 tries or 3 days is skipped ("gave up after …"). A
  skipped thread is tried again at the next start, after you fixed its cause
  (allowed the endpoint's origin, changed the thread's model), except one the
  runtime will never take. An organization the app cannot read is passed
  over, recorded, and tried again with the retries.
- **Complete means counted.** Before it reports complete, the sweep counts
  every organization's threads not yet moved; threads that came while it ran
  start another pass.
- `SELFHOST_RUNTIME_SWEEP=0` turns the sweep off (threads still move when
  they are opened).

## Operational validation

After startup, verify:

```bash
curl --fail --silent http://127.0.0.1:3001/api/selfhost/health
bun run selfhost:doctor
```

Upgrade to the latest published self-host release with:

```bash
bun run selfhost:upgrade
```

The upgrader resolves GitHub's latest release once, then pins the checkout and
all ten dependency images to the immutable revision and digests in that
release's `selfhost-release.json`. `--latest` is also accepted explicitly.

To select a particular version instead, download the durable
`selfhost-release.json` asset from the matching
[GitHub Release](https://github.com/qaml-ai/camelAI/releases). The manifest is
also retained as a workflow artifact for release engineering, but operators
should use the release asset:

```bash
bun run selfhost:upgrade -- \
  --release selfhost-vX.Y.Z \
  --manifest /secure/path/selfhost-release.json
```

For every installation whose current upgrader predates the target-code handoff,
download the `selfhost-upgrade-bootstrap.mjs` asset shipped beside the manifest
and use it once. This includes older upgraders that already recognize
`--release` but do not re-execute the target release:

```bash
node /secure/path/selfhost-upgrade-bootstrap.mjs \
  --repo "$PWD" \
  --release selfhost-vX.Y.Z \
  --manifest /secure/path/selfhost-release.json
```

The helper verifies the manifest against the selected checkout, backs up durable
volumes, and snapshots the previous checkout and `.env.selfhost`. Failures
before the new runtime starts restore that runtime configuration automatically.
Once startup begins, D1 migrations may have run, so failures leave the new
checkout and image configuration in place. Either go forward or go back. To go
forward, fix the cause (the log names the failed step) and run `bun run
selfhost:refresh` to finish the upgrade on the new release. To go back, restore
the matching pre-upgrade volume backup before using the printed explicit
rollback command. Before declaring success the helper waits for Compose health,
runs the doctor, and executes the project, analysis, and database-query deep
smokes.
Normal upgrades re-exec the target checkout's upgrader before applying images,
so the target release owns its manifest and migration rules.

To back up and reapply the current checkout and its already configured image
references without selecting a newer release, run:

```bash
bun run selfhost:refresh
```

The detailed Compose variables, reverse-proxy examples, backups, and provider
configuration remain in [`infra/selfhost/README.md`](infra/selfhost/README.md).
