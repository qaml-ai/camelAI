/**
 * Admin API: a thread's move to the runtime, dry-run and backoff clearing (routes/admin/runtime-migration-routes.ts).
 *
 * Run with: bun run test:workers
 */
import { describe, expect, it, vi } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";

const { migrateMock } = vi.hoisted(() => ({ migrateMock: vi.fn() }));
vi.mock("../src/agent-runtime/thread-migration.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  migrateThreadToRuntime: migrateMock,
}));

import { handleAdminApi } from "../src/routes/admin/index";
import type { Env as WorkerEnv } from "../src/types";
import { RUNTIME_MIGRATION_KEY } from "../src/chat-thread/runtime-migration";
import { createOrg, createUser, type TestEnv } from "./test-helpers";

const testEnv = env as unknown as TestEnv;

async function post(path: string, body: unknown, envOverrides: Record<string, string> = {}) {
  const request = new Request(`http://example${path}`, {
    method: "POST",
    headers: { Authorization: "Bearer test-admin-api-key", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return await handleAdminApi({
    req: request,
    env: { ...testEnv, ADMIN_API_KEY: "test-admin-api-key", ...envOverrides } as unknown as WorkerEnv,
    ctx: {} as ExecutionContext,
    url: new URL(request.url),
    match: request.url.match(/^.*$/)!,
  });
}

describe("POST /api/admin/runtime-migration/dry-run", () => {
  it("dry-runs the thread's move as its creator in its own workspace, and says what it would import", async () => {
    const { userId } = await createUser(testEnv, `dry-run-${crypto.randomUUID()}@example.com`, "password123", "Dry Run");
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Dry Run Org", userId);
    const thread = await testEnv.ORG.get(testEnv.ORG.idFromName(org.id)).createThread(defaultWorkspaceId as string, "Old thread", userId);
    migrateMock.mockResolvedValueOnce({ status: "dry_run", stats: { total: 4, imported: 4 }, lossy: false, bytes: 1234 });

    const response = await post("/api/admin/runtime-migration/dry-run", { org_id: org.id, thread_id: thread.id });
    expect(response!.status).toBe(200);
    expect(await response!.json()).toMatchObject({
      thread: { id: thread.id, title: "Old thread" },
      result: { status: "dry_run", bytes: 1234, lossy: false },
    });
    expect(migrateMock).toHaveBeenCalledWith(expect.anything(), {
      orgId: org.id, workspaceId: defaultWorkspaceId, threadId: thread.id, userId, userName: null, userEmail: null,
    }, { dryRun: true });

    expect((await post("/api/admin/runtime-migration/dry-run", { org_id: org.id, thread_id: "missing" }))!.status).toBe(404);
  });
});

describe("POST /api/admin/runtime-migration/clear-backoff", () => {
  it("ends a failed move's backoff, and says so", async () => {
    const { userId } = await createUser(testEnv, `backoff-${crypto.randomUUID()}@example.com`, "password123", "Backoff");
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Backoff Org", userId);
    const thread = await testEnv.ORG.get(testEnv.ORG.idFromName(org.id)).createThread(defaultWorkspaceId as string, "Old thread", userId);
    const chat = testEnv.CHAT_THREAD.get(testEnv.CHAT_THREAD.idFromName(thread.id));
    await runInDurableObject(chat, async (_instance, state) => {
      state.storage.kv.put(RUNTIME_MIGRATION_KEY, {
        phase: "failed", failures: 1, retryAt: Date.now() + 24 * 60 * 60_000, error: "refused_400: no key", orgId: org.id, threadId: thread.id,
      });
    });

    const response = await post("/api/admin/runtime-migration/clear-backoff", { org_id: org.id, thread_id: thread.id });
    expect(response!.status).toBe(200);
    expect(await response!.json()).toMatchObject({ thread_id: thread.id, cleared: true, status: { state: null } });
    // Nothing left to clear.
    expect(await (await post("/api/admin/runtime-migration/clear-backoff", { org_id: org.id, thread_id: thread.id }))!.json()).toMatchObject({ cleared: false });
    expect((await post("/api/admin/runtime-migration/clear-backoff", { org_id: org.id, thread_id: "missing" }))!.status).toBe(404);
  });
});

describe("POST /api/admin/runtime-migration/repair-promoted", () => {
  const V2 = { WORKER_BASE_URL: "https://camelai.dev", AGENT_RUNTIME_V2_TENANT: "t", AGENT_RUNTIME_V2_API_TOKEN: "cr_live_test", AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "s" };

  it("says which promoted agents are empty on a dry run, records an agent that has history, and seeds an empty one from the DO", async () => {
    const { userId } = await createUser(testEnv, `repair-${crypto.randomUUID()}@example.com`, "password123", "Repair");
    const { org, defaultWorkspaceId } = await createOrg(testEnv, "Repair Org", userId);
    const orgStub = testEnv.ORG.get(testEnv.ORG.idFromName(org.id));
    const thread = await orgStub.createThread(defaultWorkspaceId as string, "Promoted empty", userId);
    await orgStub.setThreadRuntimeAgent(thread.id, { agentId: "client_old", model: "m", keyScope: null });
    await orgStub.promoteLegacyThreadToV2(thread.id, { agentId: "agt_v2", model: "m", keyScope: null, configured: { migratedFromV1AgentId: "client_old" } });
    let messageCount = 0;
    const original = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.origin !== "https://run.camelai.com") return original(input, init);
      if ((init?.method ?? "GET") === "GET" && url.pathname === "/v2/agents/agt_v2") return Response.json({ id: "agt_v2", messageCount });
      return new Response("{}", { status: 404 });
    });
    try {
      const dry = await post("/api/admin/runtime-migration/repair-promoted", { org_id: org.id, dry_run: true }, V2);
      expect(await dry!.json()).toMatchObject({ scanned: 1, outcomes: { would_seed: 1 }, threads: [{ threadId: thread.id, agentId: "agt_v2", outcome: { status: "would_seed" } }], next: null });
      expect((await orgStub.getThreadRuntime(thread.id))?.configured).not.toHaveProperty("historySeed");
      // The DO never held this thread: the seed finds nothing, and the row records that, so the next page skips it.
      const seeded = await post("/api/admin/runtime-migration/repair-promoted", { org_id: org.id, thread_id: thread.id }, V2);
      expect(await seeded!.json()).toMatchObject({ thread_id: thread.id, outcome: { status: "empty", seed: { status: "empty" } } });
      expect((await orgStub.getThreadRuntime(thread.id))?.configured).toMatchObject({ historySeed: { status: "empty" }, migratedFromV1AgentId: "client_old" });
      const again = await post("/api/admin/runtime-migration/repair-promoted", { org_id: org.id }, V2);
      expect(await again!.json()).toMatchObject({ scanned: 1, outcomes: { seeded_before: 1 } });
      // Another promoted thread whose agent has messages already: recorded, left alone.
      const busy = await orgStub.createThread(defaultWorkspaceId as string, "Promoted with history", userId);
      await orgStub.setThreadRuntimeAgent(busy.id, { agentId: "client_b", model: "m", keyScope: null });
      await orgStub.promoteLegacyThreadToV2(busy.id, { agentId: "agt_v2", model: "m", keyScope: null, configured: { migratedFromV1AgentId: "client_b" } });
      messageCount = 7;
      const has = await post("/api/admin/runtime-migration/repair-promoted", { org_id: org.id, thread_id: busy.id }, V2);
      expect(await has!.json()).toMatchObject({ outcome: { status: "has_history", messageCount: 7 } });
      expect((await orgStub.getThreadRuntime(busy.id))?.configured).toMatchObject({ historySeed: { status: "already", messageCount: 7 } });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
