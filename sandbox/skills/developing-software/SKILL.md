---
name: developing-software
description: Build and deploy software with camelAI projects on Cloudflare Workers. Use whenever creating, scaffolding, modifying, building, testing, or deploying an API, website, browser game, fullstack application, internal tool, dashboard, AI agent or chatbot, or AI-powered app. Covers create_project template selection, scaffold adaptation, vanilla web apps, React Router, Durable Objects, workspace connections, AI bindings, validation, and deployment.
---

# Developing Software

Read this file completely once per task before the first `create_project` call. Do not reread it during the same task unless the instructions change. Read a reference below with `await tools.camel__read_skill({ skill: "developing-software", file: "<filename>" })`; do not use the generic project/workspace file tools for skill files.

## Workflow

1. Choose the template for the dominant user experience.
2. Create the project with a concise description and an explicit `template`.
3. Inspect the seeded files before editing. Treat the scaffold as working architecture, not disposable sample code.
4. Reshape the starter into the requested product. Rename the example entity, schema, routes, actions, validation, and UI copy consistently instead of adding a second implementation beside the demo.
5. In React Router projects, add standard UI through `tools.camel__add_shadcn_component`; do not hand-write components or page shells that the bundled registry provides. In `vanilla` projects, work directly in `public/`.
6. Use `deploy_project` directly to build, publish, return the live URL, and open the app in preview. No manual `set_preview` or `list_apps` call is needed afterward; `set_preview` remains available when you explicitly want to reopen or switch previews. Pass `dry_run: true` only when the user explicitly wants validation without publishing.
7. Treat a successful deploy as sufficient completion evidence for routine build-and-ship requests. Do not automatically launch a browser or capture screenshots after every deploy. Use browser or visual verification only when the user asks for it, the task is specifically diagnosing a deployed UI/runtime issue, or the task explicitly requires browser evidence.

Use camelAI project tools for scaffolding, dependencies, builds, and deploys. Do not run `create-worker`, `wrangler init`, `npm create cloudflare`, package-manager deploy commands, or shell-based scaffolding.

## Template Selection

| Template | Choose when |
| --- | --- |
| `crud` | The product is primarily a stateful app, admin tool, tracker, portal, or workflow. This is the default and includes React Router loaders/actions plus Durable Object SQLite CRUD. |
| `vanilla` | The experience is client-only plain HTML/CSS/JavaScript: a small site, landing page, calculator, quiz, interactive demo, or simple DOM/canvas game. Prefer `crud` when it needs accounts, durable server records, a shared leaderboard, or multiplayer state. |
| `ai-chat` | An agent, chatbot or assistant is the primary experience: a streaming chat whose agent runs on camelRun, with app tools, questions and approvals. An otherwise stateful app with one AI-assisted feature should normally remain `crud` and add an agent or the `AI` binding (see `AI-APPS.md`). |
| `integration-dashboard` | Discovering, monitoring, or operating workspace-connected SaaS/database services is central. If connections only provide business metrics, prefer `data-dashboard`. |
| `data-dashboard` | Users interact with KPIs, filters, charts, tables, exports, or drill-downs. |
| `data-analysis` | The deliverable is a notebook-first, read-only analytical report. Use the `data-analysis` skill and `run_notebook`; do not treat it like a React app. |

For mixed requests, choose the dominant experience and add secondary capabilities. Templates are starting architectures, not feature restrictions: CRUD apps can call AI, AI chats can persist conversations, and data dashboards can query connections. Ask one brief question only when the dominant experience is genuinely unclear and the choice would cause substantial rework.

```ts
await tools.camel__create_project({
  name: "my-app",
  description: "Stateful operations portal for ...",
  template: "crud",
});
```

The React Router templates include SSR, Tailwind v4, Cloudflare deployment metadata, `components.json`, `~/lib/utils`, and common shadcn primitives. Import seeded components from `~/components/ui/*`. The `vanilla` template deliberately has no React, router, Tailwind, or shadcn layer.

## Platform Invariants

- In React Router projects, use framework mode: route `loader`/`action`, `<Form>`, and `useFetcher` instead of client-only fetching in `useEffect`.
- Durable Object SQL is not D1. Use `ctx.storage.sql.exec(sql, ...params)` and cursor methods; never use `.prepare()`, `.bind()`, `.all()`, `.first()`, or `.run()`.
- Calls through a Durable Object binding/stub are RPCs and always return promises, even when the class method itself is synchronous. `await` every stub result before passing it to `Response.json`, loaders, actions, or UI data.
- Keep Durable Object exports, `durable_objects.bindings`, and `migrations.new_sqlite_classes` aligned.
- Use virtual `CAMELRUN`, `AI`, `CONNECTIONS`, `ANALYSIS`, and R2 bindings; never place connection or model credentials in source or environment variables.
- Every agent or chatbot runs on camelRun through the `CAMELRUN` binding; never hand-roll an agent loop (see `AI-APPS.md`).
- Declare every package and build CLI in `package.json`. Add packages with `tools.camel__add_dependency`.
- Preserve the scaffold's build script, deploy-manifest writer, TypeScript strictness, and binding metadata unless the architecture requires a deliberate change.
- Fail loudly on unexpected persistence, binding, or runtime errors. Do not turn failures into empty data.
- Never silently replace requested live data with samples, random values, modeled estimates, cached fixtures, or fallback data. If a non-live mode is explicitly useful, label it in the UI and API as `sample`, `simulated`, `modeled`, `cached`, or `delayed`, include freshness where known, and keep connection failures visible.

## Read Only the Relevant Reference

- Call `await tools.camel__read_skill({ skill: "developing-software", file: "VANILLA-APPS.md" })` when using the `vanilla` template or building a client-only browser game.
- Call `await tools.camel__read_skill({ skill: "developing-software", file: "REACT-ROUTER.md" })` when adding routes, forms, APIs, or UI behavior.
- Call `await tools.camel__read_skill({ skill: "developing-software", file: "DURABLE-OBJECTS.md" })` when changing persistence, migrations, instance identity, transactions, or WebSockets.
- Call `await tools.camel__read_skill({ skill: "developing-software", file: "AI-APPS.md" })` when the app has an agent, chatbot or assistant, agent tools, model calls, or image generation.
- Call `await tools.camel__read_skill({ skill: "developing-software", file: "CONNECTIONS-AND-STORAGE.md" })` when using workspace connections, databases, external providers, uploads, R2, or large analytics (`ANALYSIS` / DuckDB).

Do not load references unrelated to the requested feature.

## Build and Deploy

```ts
// Publishing: deploy_project builds first and opens the app in preview
await tools.camel__deploy_project({ project: "my-app", script_name: "my-app" });

// Validation only, without publishing or changing preview
await tools.camel__deploy_project({ project: "my-app", dry_run: true });
```

If a build or deploy fails, read the returned error and log excerpt, fix the source, and retry. Never report success for a failed deploy.
When the task explicitly requires live API or runtime correctness, verify response bodies and semantic values—not only HTTP 200 statuses—before reporting success.

### Optional Browser Verification

Do not run browser automation merely because deployment succeeded. When the user requests browser/E2E verification, the task is specifically debugging deployed behavior, or the task explicitly requires browser evidence, use a focused check:

```ts
const { sessionId } = await tools.camel__browser_launch({ script_name: "my-app" });
try {
  await tools.camel__browser_action({ sessionId, method: "click", selector: "button" });
  await tools.camel__browser_action({ sessionId, method: "waitForText", text: "Saved" });
  const logs = await tools.camel__browser_action({ sessionId, method: "logs" });
  if (logs.pageErrors.length) throw new Error(logs.pageErrors.join("\n"));
} finally {
  await tools.camel__browser_action({ sessionId, method: "close" });
}
```

Limit the check to the relevant flow and inspect `logs.pageErrors`. Avoid expanding a routine deploy into a broad E2E test pass.
