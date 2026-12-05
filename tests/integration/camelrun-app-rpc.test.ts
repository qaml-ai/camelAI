import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";

async function worker(source: string) {
  const result = await build({
    stdin: { contents: source, resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    write: false,
    platform: "neutral",
    format: "esm",
    target: "es2022",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
    loader: { ".md": "text" },
    plugins: [
      {
        name: "unused-build-assets",
        setup(builder) {
          // Vite normally inlines the agent's bundled skills in the main worker.
          builder.onResolve({ filter: /\/pi-skills-bundle(?:\.js)?$/ }, () => ({
            path: "skills",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^skills$/, namespace: "fixture" }, () => ({
            contents: "export const PI_SKILL_FILES = {}, PI_SKILL_DESCRIPTIONS = {}, PI_SKILL_NAMES = []",
          }));
          builder.onResolve({ filter: /^virtual:db-query-runner-source$/ }, () => ({
            path: "unused",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: 'export default ""' }));
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

it("streams from camelRun through the real HTTP binding and broker RPC beyond the header deadline", async () => {
  const [dispatcher, main] = await Promise.all([
    worker('export { DynamicCamelRunService } from "./workers/dispatcher/src/dynamic/service-proxies"'),
    worker(`
      import { DynamicServiceBroker, DYNAMIC_SERVICE_BROKER_TIMEOUT_MS } from "./workers/main/src/dynamic-service-broker";
      DYNAMIC_SERVICE_BROKER_TIMEOUT_MS.CamelRunAppService = 250;
      export { DynamicServiceBroker };
    `),
  ]);
  const props = { orgId: "org", workspaceId: "ws", appId: "demo--org" };
  const common = {
    modules: true as const,
    compatibilityDate: "2026-07-13",
    compatibilityFlags: ["nodejs_compat"],
  };
  const mf = new Miniflare({
    workers: [
      {
        ...common,
        name: "user-app",
        script: "export default { fetch(req, env) { return env.CAMELRUN.fetch(req) } }",
        serviceBindings: { CAMELRUN: { name: "dispatcher", entrypoint: "DynamicCamelRunService", props } },
      },
      {
        ...common,
        name: "dispatcher",
        script: dispatcher,
        serviceBindings: { MAIN_APP_BROKER: { name: "main", entrypoint: "DynamicServiceBroker" } },
      },
      {
        ...common,
        name: "main",
        modules: [{ type: "ESModule", path: "main.mjs", contents: main }],
        outboundService: "runtime",
        bindings: {
          WORKER_BASE_URL: "https://camelai.dev",
          AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "fixture",
          AGENT_RUNTIME_V2_TENANT: "tenant",
          AGENT_RUNTIME_V2_API_TOKEN: "fixture-token",
        },
      },
      {
        ...common,
        name: "runtime",
        script: `export default {
      async fetch(req, env, ctx) {
        if (req.headers.get("Authorization") !== "Bearer fixture-token") return new Response(null, { status: 401 });
        const { pathname } = new URL(req.url);
        if (pathname === "/v2/models") {
          const late = new TransformStream();
          ctx.waitUntil(new Promise(resolve => setTimeout(resolve, 500)).then(() => late.writable.close()).catch(() => {}));
          return new Response(late.readable, { headers: { "Content-Type": "application/json" } });
        }
        if (pathname === "/v2/agents/capp.demo--org.chat/inputs/in_1") return Response.json(await req.json());
        if (pathname !== "/v2/agents/capp.demo--org.chat/events") return new Response(null, { status: 404 });
        const stream = new TransformStream();
        const writer = stream.writable.getWriter();
        ctx.waitUntil((async () => {
          await writer.write(new TextEncoder().encode("data: one\\n\\n"));
          await new Promise(resolve => setTimeout(resolve, 500));
          await writer.write(new TextEncoder().encode("data: two\\n\\n"));
          await writer.close();
        })());
        return new Response(stream.readable, { headers: { "Content-Type": "text/event-stream" } });
      }
    }`,
      },
    ],
  });
  try {
    const answer = await mf.dispatchFetch("https://example.test/v2/agents/chat/inputs/in_1", {
      method: "POST",
      body: JSON.stringify({ approved: true, wait: true }),
      headers: { "Content-Type": "application/json" },
    });
    expect(await answer.json()).toEqual({ approved: true, actor: "app-user", wait: false });
    const late = await mf.dispatchFetch("https://example.test/v2/models");
    expect(late.status).toBe(504);
    expect(await late.json()).toMatchObject({ error: { code: "runtime_timeout" } });
    const events = await mf.dispatchFetch("https://example.test/v2/agents/chat/events", {
      headers: { Accept: "text/event-stream" },
    });
    expect(events.status).toBe(200);
    expect(events.headers.get("Content-Type")).toBe("text/event-stream");
    expect(await events.text()).toBe("data: one\n\ndata: two\n\n");
  } finally {
    await mf.dispose();
  }
});
