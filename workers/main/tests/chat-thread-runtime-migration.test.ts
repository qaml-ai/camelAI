/**
 * ChatThreadDO's side of moving a thread to the agent runtime: the move the
 * DO drives (chat-thread/runtime-migration.ts).
 *
 * Run with: bun run test:workers
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runtimeApiMock } = vi.hoisted(() => ({ runtimeApiMock: vi.fn() }));
vi.mock("../src/agent-runtime/runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runtimeApi: runtimeApiMock,
}));

import {
  ChatThreadRuntimeMigration,
  RUNTIME_MIGRATION_KEY,
  RUNTIME_MIGRATION_LEASE_MS,
  ORPHAN_KEY_SETTLE_MS,
  PERMANENT_FAILURE_RETRY_MS,
  migrationBackoffMs,
  type RuntimeMigrationRecord,
} from "../src/chat-thread/runtime-migration";
import { RuntimeApiError, provisionedAgentId, retryAfterMs } from "../src/agent-runtime/runtime-api";
import { RUNTIME_PROMPT_VERSION } from "../src/agent-runtime/runtime-prompt";
import { ARCHIVE_PATH, MAX_IMPORT_BYTES, MAX_TOOL_RESULT_CHARS, convertTranscript } from "../src/agent-runtime/thread-migration";
import { renderArchiveToPiMessages } from "../src/chat-thread/render-archive-export";

const context = { orgId: "org1", workspaceId: "ws1", threadId: "t1", userId: "u1", userName: "Ada", userEmail: null };
const ROW = { threadId: "t1", agentId: "agt_new", model: null, keyScope: null, configured: null, createdAt: 1, updatedAt: 1 };
const agentModel = {
  model: "openrouter/anthropic/claude-sonnet-5",
  keyScope: "hosted",
  modelHeaders: { "cf-aig-metadata": "{}" },
  thinkingLevel: "medium" as const,
};
const user = (text: string, timestamp = 1) => ({ role: "user", content: text, timestamp });

const V1_ENV = {
  AGENT_RUNTIME_URL: "https://runtime.test",
  AGENT_RUNTIME_API_TOKEN: "operator",
  AGENT_RUNTIME_TENANT: "chiridion",
  AGENT_RUNTIME_DEFINITION: "def_1",
};
const V2_ENV = {
  WORKER_BASE_URL: "https://camelai.dev",
  AGENT_RUNTIME_V2_TENANT: "chiridion-prod",
  AGENT_RUNTIME_V2_API_TOKEN: "cr_live_test",
  AGENT_RUNTIME_V2_EVENTS_WEBHOOK_SECRET: "whsec",
};

function harness(options: { runtimeEnv?: Record<string, string> } = {}) {
  const store = new Map<string, unknown>();
  const state = {
    busy: null as string | null,
    relay: false,
    revision: { generation: 1, count: 1 },
    history: [user("hi")] as unknown[],
    whole: true,
    openingRenderMessageId: null as string | null,
    renderPages: [] as unknown[][],
    payloads: [['{"role":"user","content":"hi"}'], ['{"role":"assistant"}']] as string[][],
  };
  const org = {
    getWorkspaceAgentGuidance: vi.fn(async () => ({ instructions: "", skills: [], revision: 0 })),
    setThreadUiState: vi.fn(async () => ({})),
    claimThreadRuntimeAgent: vi.fn(async (_threadId: string, agentId: string) => ({ row: { ...ROW, agentId }, claimed: true })),
    getThreadRuntime: vi.fn(async () => null as typeof ROW | null),
  };
  const alarms: number[] = [];
  const pending: Promise<unknown>[] = [];
  const loadHistory = vi.fn(async (_maxChars: number) => ({ messages: state.history as never[], whole: state.whole, openingRenderMessageId: state.openingRenderMessageId }));
  const onUndone = vi.fn();
  const migration = new ChatThreadRuntimeMigration({
    env: {
      ...(options.runtimeEnv ?? V1_ENV),
      ORG: { idFromName: (name: string) => name, get: () => org },
    } as never,
    kv: { get: <T>(key: string) => store.get(key) as T | undefined, put: (key, value) => { store.set(key, structuredClone(value)); } },
    busyReason: () => state.busy,
    hasRelayAgent: () => state.relay,
    revision: () => state.revision,
    loadHistory,
    renderArchivePages: () => state.renderPages as never,
    firstStoredAtMs: () => undefined,
    onUndone,
    orgId: () => "org1",
    payloadBatches: () => state.payloads,
    preview: () => ({ tabs: [{ kind: "app", scriptName: "shop", isPublic: true } as never], activeTabId: "app:shop" }),
    scheduleAlarm: (at) => { alarms.push(at); },
    waitUntil: (promise) => { pending.push(promise); },
  });
  const record = () => store.get(RUNTIME_MIGRATION_KEY) as RuntimeMigrationRecord | undefined;
  const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  return { store, state, org, alarms, migration, record, settle, loadHistory, onUndone };
}

type FetchCall = { url: string; init: RequestInit };
let fetchCalls: FetchCall[];
let createResponse: () => Promise<Response>;
let archiveResponse: (body: ReadableStream<Uint8Array>) => Promise<Response>;
let archived: string[];

function creates(): FetchCall[] {
  return fetchCalls.filter((call) => call.init.method === "POST");
}
const bodyText = async (call: FetchCall) => (call.init.body instanceof Blob ? await call.init.body.text() : String(call.init.body));
const createBody = async (index = 0) => JSON.parse(await bodyText(creates()[index]));
const header = (call: FetchCall, name: string) => (call.init.headers as Record<string, string>)[name];
const deleted = () => runtimeApiMock.mock.calls.filter((call) => call[1] === "DELETE").map((call) => call[2] as string);

beforeEach(() => {
  vi.clearAllMocks();
  runtimeApiMock.mockResolvedValue(null);
  fetchCalls = [];
  archived = [];
  createResponse = async () => new Response(JSON.stringify({ id: "agt_new" }), { status: 201 });
  archiveResponse = async (body) => {
    archived.push(await new Response(body).text());
    return new Response("{}", { status: 201 });
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const call = { url: String(input), init: init ?? {} };
    fetchCalls.push(call);
    if (call.init.method === "POST") return await createResponse();
    return await archiveResponse(call.init.body as ReadableStream<Uint8Array>);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ChatThreadRuntimeMigration", () => {
  it("moves a thread: an agent with its history, the row claimed, then final, then its preview tabs", async () => {
    const h = harness();
    const result = await h.migration.migrate({ context, subject: "u1", agentModel });
    expect(result).toMatchObject({ status: "migrated", row: ROW, archived: false });
    const [create] = creates();
    expect(create.url).toBe("https://runtime.test/v1/agents");
    const body = await createBody();
    expect(body).toMatchObject({ definition: "def_1", name: "t1", subject: "u1", ttlSeconds: null, context: { org: "org1", workspace: "ws1", thread: "t1" } });
    // Made as a new thread's agent is: its model, key scope, model headers and thinking level.
    expect(body).toMatchObject({ model: agentModel.model, keyScope: "hosted", modelHeaders: agentModel.modelHeaders, thinkingLevel: "medium" });
    expect(body.initialMessages[0].content).toContain("with all of its messages");
    expect(body.initialMessages[1]).toEqual(user("hi"));
    // This attempt's own key: the thread and its lease.
    expect(header(create, "Idempotency-Key")).toBe(`migrate_t1_${(h.record() as { leaseId: string }).leaseId.replace(/-/g, "").slice(0, 16)}`);
    expect(create.init.signal).toBeInstanceOf(AbortSignal);
    // The row records that configuration, so the first send reconfigures nothing.
    expect(h.org.claimThreadRuntimeAgent).toHaveBeenCalledWith("t1", "agt_new", {
      model: agentModel.model,
      keyScope: "hosted",
      configured: { thinkingLevel: "medium", promptVersion: RUNTIME_PROMPT_VERSION },
    }, "v1");
    expect(h.org.setThreadUiState).toHaveBeenCalledWith("t1", { tabs: [{ kind: "app", scriptName: "shop", isPublic: true }], activeTabId: "app:shop" });
    expect(h.record()).toMatchObject({ phase: "moved", agentId: "agt_new" });
    expect(h.migration.state()).toBe("moved");
    expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "skipped", reason: "moved" });
  });

  it("records only the base prompt when migration cannot read the guidance", async () => {
    const h = harness();
    h.org.getWorkspaceAgentGuidance.mockRejectedValueOnce(new Error("read failed"));
    expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated" });
    expect((await createBody()).systemPromptAppend).toContain("Thread ID: t1");
    expect(h.org.claimThreadRuntimeAgent).toHaveBeenCalledWith("t1", "agt_new", expect.objectContaining({
      configured: { thinkingLevel: "medium", promptVersion: RUNTIME_PROMPT_VERSION },
    }), "v1");
  });

  it("holds the thread while it moves", async () => {
    const h = harness();
    let release!: () => void;
    createResponse = () => new Promise((resolve) => { release = () => resolve(new Response(JSON.stringify({ id: "agt_new" }), { status: 201 })); });
    const moving = h.migration.migrate({ context, subject: "u1", agentModel });
    await vi.waitFor(() => expect(creates()).toHaveLength(1));
    expect(h.migration.state()).toBe("moving");
    expect(h.migration.status()).toEqual({ state: "moving" });
    expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "busy", reason: "moving" });
    release();
    expect(await moving).toMatchObject({ status: "migrated" });
  });

  describe("race with a turn (blocker 1)", () => {
    it("does not commit when a turn started after the export, and lets the thread run here", async () => {
      const h = harness();
      h.loadHistory.mockImplementation(async () => {
        h.state.busy = "running";
        return { messages: h.state.history as never[], whole: true };
      });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "busy", reason: "running" });
      await h.settle();
      expect(h.org.claimThreadRuntimeAgent).not.toHaveBeenCalled();
      expect(deleted()).toContain("/v1/agents/agt_new");
      expect(h.record()).toMatchObject({ phase: "failed" });
      expect(h.migration.state()).toBeNull();
    });

    it("does not commit when the transcript changed since the lease began", async () => {
      const h = harness();
      h.loadHistory.mockImplementation(async () => {
        h.state.revision = { generation: 2, count: 3 };
        return { messages: h.state.history as never[], whole: true };
      });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "busy", reason: "the thread changed while it was moving" });
      expect(h.org.claimThreadRuntimeAgent).not.toHaveBeenCalled();
      expect(h.migration.state()).toBeNull();
    });
  });

  describe("split brain (blocker 2)", () => {
    it("undoes a move whose lease ran out, and a late finish of it commits nothing", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      let release!: () => void;
      createResponse = () => new Promise((resolve) => { release = () => resolve(new Response(JSON.stringify({ id: "agt_new" }), { status: 201 })); });
      const moving = h.migration.migrate({ context, subject: "u1", agentModel });
      await vi.waitFor(() => expect(creates()).toHaveLength(1));
      vi.setSystemTime(Date.now() + RUNTIME_MIGRATION_LEASE_MS + 1);
      await h.migration.onAlarm();
      expect(h.record()).toMatchObject({ phase: "failed", error: "the move's lease ran out" });
      expect(h.migration.state()).toBeNull();
      release();
      expect(await moving).toEqual({ status: "failed", error: "the move's lease ran out" });
      expect(h.org.claimThreadRuntimeAgent).not.toHaveBeenCalled();
    });

    it("never lets a commit expire: a failed row write keeps the thread held until the alarm finishes it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      h.org.claimThreadRuntimeAgent.mockRejectedValueOnce(new Error("OrgDO reset"));
      h.org.getThreadRuntime.mockRejectedValueOnce(new Error("OrgDO reset"));
      const result = await h.migration.migrate({ context, subject: "u1", agentModel });
      expect(result).toMatchObject({ status: "failed", error: expect.stringContaining("commit is pending") });
      vi.setSystemTime(Date.now() + 10 * RUNTIME_MIGRATION_LEASE_MS);
      expect(h.record()).toMatchObject({ phase: "committing", agentId: "agt_new" });
      expect(h.migration.state()).toBe("moving");
      await h.migration.onAlarm();
      expect(h.record()).toMatchObject({ phase: "moved", agentId: "agt_new" });
      expect(deleted()).toEqual([]);
    });

    it("keeps the agent a thread already has: the row is claimed compare-and-set, the spare agent deleted", async () => {
      const h = harness();
      h.org.claimThreadRuntimeAgent.mockResolvedValueOnce({ row: { ...ROW, agentId: "agt_first" }, claimed: false });
      h.org.getThreadRuntime.mockResolvedValue({ ...ROW, agentId: "agt_first" });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "runtime", row: { ...ROW, agentId: "agt_first" } });
      await h.settle();
      expect(deleted()).toEqual(["/v1/agents/agt_new"]);
      expect(h.record()).toMatchObject({ phase: "moved", agentId: "agt_first" });
    });

    it("saves the preview tabs best-effort: a failed save never holds the commit (L1)", async () => {
      const h = harness();
      h.org.setThreadUiState.mockRejectedValueOnce(new Error("OrgDO busy"));
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated" });
      await h.settle();
      expect(h.record()).toMatchObject({ phase: "moved" });
    });
  });

  describe("stale writes around an earlier attempt's agent (H1)", () => {
    it("deletes the leftover agent under the new lease, so a concurrent call cannot move meanwhile", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      h.store.set(RUNTIME_MIGRATION_KEY, { phase: "failed", failures: 1, retryAt: Date.now() - 1, error: "x", orgId: "org1", threadId: "t1", orphanAgentId: "agt_old" });
      let releaseDelete!: () => void;
      runtimeApiMock.mockImplementationOnce(() => new Promise((resolve) => { releaseDelete = () => resolve(null); }));
      const first = h.migration.migrate({ context, subject: "u1", agentModel });
      await vi.waitFor(() => expect(deleted()).toEqual(["/v1/agents/agt_old"]));
      expect(h.record()).toMatchObject({ phase: "leased", orphanAgentId: "agt_old" });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "busy", reason: "moving" });
      releaseDelete();
      expect(await first).toMatchObject({ status: "migrated" });
      expect(creates()).toHaveLength(1);
      expect(h.record()).toMatchObject({ phase: "moved", agentId: "agt_new" });
    });

    it("never deletes the agent the thread's runtime row holds", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      h.store.set(RUNTIME_MIGRATION_KEY, { phase: "failed", failures: 1, retryAt: Date.now() + 60_000, error: "x", orgId: "org1", threadId: "t1", orphanAgentId: "agt_committed" });
      h.org.getThreadRuntime.mockResolvedValue({ ...ROW, agentId: "agt_committed" });
      await h.migration.onAlarm();
      await h.settle();
      expect(deleted()).toEqual([]);
    });
  });

  describe("compacted history (H2)", () => {
    it("brings the render archive a compaction left as the only copy of earlier history, and archives the whole", async () => {
      const h = harness();
      h.state.history = [user("[Context Summary]\n\nEarlier: built the shop.", 50), user("and now?", 60)];
      h.state.renderPages = [[
        { id: "u1", role: "user", parts: [{ type: "text", text: "build a shop" }], metadata: { pi: { createdAtMs: 10 } } },
        { id: "a1", role: "assistant", parts: [{ type: "text", text: "Built it." }], metadata: { pi: { createdAtMs: 11 } } },
      ]];
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated", archived: true });
      const imported = (await createBody()).initialMessages as Array<{ role: string; content?: unknown; summary?: string }>;
      expect(imported[0]).toMatchObject({ role: "user", content: "build a shop" });
      expect(imported[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Built it." }] });
      expect(imported[2]).toMatchObject({ role: "compactionSummary", summary: "Earlier: built the shop." });
      expect(String(imported[3].content)).toContain(ARCHIVE_PATH);
      expect(archived[0]).toContain('"archivedRenderMessage"');
      expect(archived[0]).toContain("build a shop");
    });

    it("keeps the previous turn's reply when the export opens mid-turn on another render message (H-B2)", async () => {
      const h = harness();
      h.state.history = [user("[Context Summary]\n\nEarlier.", 50), { role: "assistant", content: [{ type: "text", text: "tail of turn 2" }], timestamp: 60 }];
      h.state.openingRenderMessageId = "turn2";
      h.state.renderPages = [[
        { id: "q1", role: "user", parts: [{ type: "text", text: "question 1" }], metadata: { pi: { createdAtMs: 10 } } },
        { id: "turn1", role: "assistant", parts: [{ type: "text", text: "answer 1" }], metadata: { pi: { createdAtMs: 11 } } },
      ]];
      await h.migration.migrate({ context, subject: "u1", agentModel });
      expect(JSON.stringify((await createBody()).initialMessages)).toContain("answer 1");
    });

    it("counts a thread whose rows open on a summary as not whole, even with no render archive", async () => {
      const h = harness();
      h.state.history = [user("[Context Summary]\n\nEarlier.", 50), user("and now?", 60)];
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated", archived: true });
      expect(JSON.stringify((await createBody()).initialMessages)).not.toContain("with all of its messages");
    });
  });

  describe("a create cut off (M1, H-A)", () => {
    it("records the key before the call, and deletes the agent the key made once it appears", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      let keyDuringCall: string | undefined;
      createResponse = async () => {
        keyDuringCall = (h.record() as { pendingKey?: string }).pendingKey;
        throw new DOMException("The operation timed out.", "TimeoutError");
      };
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "failed" });
      const key = header(creates()[0], "Idempotency-Key");
      expect(keyDuringCall).toBe(key);
      const byKey = `/v1/agents/${await provisionedAgentId("chiridion", key)}`;
      // The runtime has not made it (yet): the key is kept, and looked for again later.
      runtimeApiMock.mockRejectedValueOnce(new RuntimeApiError("gone", 404));
      await h.settle();
      expect(deleted()).toEqual([byKey]);
      expect(h.record()).toMatchObject({ phase: "failed", orphanKey: key });
      expect(h.alarms.at(-1)).toBeGreaterThanOrEqual(Date.now() + ORPHAN_KEY_SETTLE_MS - 1_000);
      // It appeared after all: the alarm deletes it, and the key is forgotten.
      await h.migration.onAlarm();
      await h.settle();
      expect(deleted()).toEqual([byKey, byKey]);
      expect((h.record() as { orphanKey?: string }).orphanKey).toBeUndefined();
    });

    it("forgets a cut-off key that never made an agent only once it has settled", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      createResponse = async () => { throw new DOMException("The operation timed out.", "TimeoutError"); };
      runtimeApiMock.mockRejectedValue(new RuntimeApiError("gone", 404));
      await h.migration.migrate({ context, subject: "u1", agentModel });
      await h.settle();
      expect(h.record()).toHaveProperty("orphanKey");
      vi.setSystemTime(Date.now() + ORPHAN_KEY_SETTLE_MS + 1);
      await h.migration.onAlarm();
      await h.settle();
      expect((h.record() as { orphanKey?: string }).orphanKey).toBeUndefined();
    });

    it("makes no new agent while an earlier attempt's key may still make one", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      h.store.set(RUNTIME_MIGRATION_KEY, { phase: "failed", failures: 1, retryAt: Date.now() - 1, error: "x", orgId: "org1", threadId: "t1", orphanKey: "migrate_t1_old", orphanKeyAt: Date.now() - 60_000 });
      runtimeApiMock.mockRejectedValue(new RuntimeApiError("gone", 404));
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "skipped", reason: expect.stringContaining("backoff") });
      expect(creates()).toHaveLength(0);
      expect(h.record()).toMatchObject({ phase: "failed", orphanKey: "migrate_t1_old", failures: 1 });
      expect(h.migration.state()).toBeNull();
    });
  });

  describe("a cleanup that outlived its record (H-A)", () => {
    it("deletes nothing more once the failed record it was for is gone", async () => {
      const h = harness();
      h.store.set(RUNTIME_MIGRATION_KEY, { phase: "failed", failures: 1, retryAt: Date.now() + 60_000, error: "x", orgId: "org1", threadId: "t1", orphanAgentId: "agt_old", orphanKey: "migrate_t1_old", orphanKeyAt: 1 });
      let releaseFirst!: () => void;
      runtimeApiMock.mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => resolve(null); }));
      await h.migration.onAlarm();
      await vi.waitFor(() => expect(deleted()).toEqual(["/v1/agents/agt_old"]));
      // Meanwhile the thread moved (another attempt, another key and agent).
      h.store.set(RUNTIME_MIGRATION_KEY, { phase: "moved", leaseId: "l2", agentId: "agt_committed", movedAt: 1 });
      releaseFirst();
      await h.settle();
      expect(deleted()).toEqual(["/v1/agents/agt_old"]);
      expect(h.record()).toMatchObject({ phase: "moved", agentId: "agt_committed" });
    });
  });

  describe("the archive (M2)", () => {
    it("renews the lease as the archive streams, so a long archive does not undo the move", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      h.state.whole = false;
      h.state.payloads = [["a"], ["b"], ["c"], ["d"], ["e"], ["f"]];
      archiveResponse = async (body) => {
        const reader = body.getReader();
        let text = "";
        for (;;) {
          // One chunk's upload each: the pulls between them renew the lease.
          vi.setSystemTime(Date.now() + RUNTIME_MIGRATION_LEASE_MS * 0.4);
          const { done, value } = await reader.read();
          if (done) break;
          text += new TextDecoder().decode(value);
        }
        archived.push(text);
        return new Response("{}", { status: 201 });
      };
      const result = await h.migration.migrate({ context, subject: "u1", agentModel });
      expect(result).toMatchObject({ status: "migrated", archived: true });
      expect(archived[0]).toBe("a\nb\nc\nd\ne\nf\n");
    });

    it("moves without an archive the runtime will not keep, and says so in the file the import names", async () => {
      const h = harness();
      h.state.whole = false;
      let puts = 0;
      archiveResponse = async (body) => {
        puts += 1;
        if (puts === 1) return new Response(JSON.stringify({ error: "too large" }), { status: 413 });
        archived.push(await new Response(body).text());
        return new Response("{}", { status: 201 });
      };
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated", reason: expect.stringContaining("archive too large") });
      expect(archived[0]).toContain("too large to save here");
    });

    it("retries an archive the runtime refuses otherwise on the usual backoff", async () => {
      const h = harness();
      h.state.whole = false;
      archiveResponse = async () => new Response(JSON.stringify({ error: "bad" }), { status: 400 });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "failed" });
      expect((h.record() as { retryAt: number }).retryAt).toBeLessThanOrEqual(Date.now() + migrationBackoffMs(1));
    });

    it("gives every runtime call a deadline", async () => {
      const h = harness();
      h.state.whole = false;
      h.org.claimThreadRuntimeAgent.mockResolvedValueOnce({ row: { ...ROW, agentId: "agt_first" }, claimed: false });
      await h.migration.migrate({ context, subject: "u1", agentModel });
      await h.settle();
      expect(fetchCalls.every((call) => call.init.signal instanceof AbortSignal)).toBe(true);
      // The spare agent's delete goes through the deadline fetch.
      expect(runtimeApiMock.mock.calls.find((call) => call[1] === "DELETE")?.[5]).toEqual(expect.any(Function));
    });
  });

  describe("history the runtime refuses (M4)", () => {
    it("waits a day after INVALID_HISTORY instead of retrying every minute", async () => {
      const h = harness();
      createResponse = async () => new Response(JSON.stringify({ error: "INVALID_HISTORY: initialMessages[3] …", code: "INVALID_HISTORY" }), { status: 400 });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "skipped", reason: expect.stringContaining("invalid_history") });
      expect((h.record() as { retryAt: number }).retryAt).toBeGreaterThanOrEqual(Date.now() + PERMANENT_FAILURE_RETRY_MS - 1_000);
      expect(h.migration.status()).toMatchObject({ state: "backoff" });
    });
  });

  describe("a runtime that asks to wait (the cloud sweep)", () => {
    it("says how long the runtime asked to wait, and backs off at least that long", async () => {
      const h = harness();
      createResponse = async () => new Response(JSON.stringify({ error: "slow down" }), { status: 429, headers: { "Retry-After": "300" } });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "failed", retryAfterMs: 300_000 });
      expect((h.record() as { retryAt: number }).retryAt).toBeGreaterThanOrEqual(Date.now() + 299_000);
      expect((h.record() as { retryAt: number }).retryAt).toBeLessThan(Date.now() + PERMANENT_FAILURE_RETRY_MS / 2);
    });

    it("reads Retry-After as seconds or a date", () => {
      expect(retryAfterMs("120", 0)).toBe(120_000);
      expect(retryAfterMs(new Date(60_000).toUTCString(), 0)).toBe(60_000);
      expect(retryAfterMs("soon", 0)).toBeNull();
      expect(retryAfterMs(null)).toBeNull();
    });
  });

  describe("the agent's model and key scope (canary 1)", () => {
    it("retries a create refused for chiridion's configuration (a key scope the runtime lacks) on the usual backoff, not a day", async () => {
      const h = harness();
      createResponse = async () => new Response(JSON.stringify({ error: "No openrouter API key is configured for tenant chiridion-staging" }), { status: 400 });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "failed", error: expect.stringContaining("No openrouter API key") });
      expect((h.record() as { retryAt: number }).retryAt).toBeLessThanOrEqual(Date.now() + migrationBackoffMs(1));
    });

    it("makes no agent without the model it runs", async () => {
      const h = harness();
      expect(await h.migration.migrate({ context, subject: "u1" })).toMatchObject({ status: "failed", error: expect.stringContaining("no model") });
      expect(creates()).toHaveLength(0);
      // Nothing was made, so nothing is left to delete.
      expect(h.record()).toMatchObject({ phase: "failed" });
      expect(h.record()).not.toHaveProperty("orphanKey");
    });

    it("clears a failed move's backoff, so the next attempt moves at once", async () => {
      const h = harness();
      createResponse = async () => new Response(JSON.stringify({ error: "INVALID_HISTORY", code: "INVALID_HISTORY" }), { status: 400 });
      await h.migration.migrate({ context, subject: "u1", agentModel });
      expect(h.migration.status()).toMatchObject({ state: "backoff" });
      expect(h.migration.clearBackoff()).toBe(true);
      expect(h.migration.status()).toEqual({ state: null });
      expect(h.migration.clearBackoff()).toBe(false);
      createResponse = async () => new Response(JSON.stringify({ id: "agt_new" }), { status: 201 });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated" });
    });
  });

  describe("review 3 lows", () => {
    it("takes a 402 as passing (the tenant's, not the thread's): the usual backoff, not a day", async () => {
      const h = harness();
      createResponse = async () => new Response(JSON.stringify({ error: "payment required" }), { status: 402 });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "failed" });
      expect((h.record() as { retryAt: number }).retryAt).toBeLessThan(Date.now() + PERMANENT_FAILURE_RETRY_MS / 2);
    });

    it("takes back channel notes queued for the runtime when a move is undone (L3)", async () => {
      const h = harness();
      h.state.busy = null;
      h.loadHistory.mockImplementationOnce(async () => {
        h.state.busy = "running";
        return { messages: h.state.history as never[], whole: true };
      });
      await h.migration.migrate({ context, subject: "u1", agentModel });
      expect(h.onUndone).toHaveBeenCalledTimes(1);
    });

    it("reports a commit in progress as such, so an open re-drives it (M-C)", async () => {
      const h = harness();
      h.store.set(RUNTIME_MIGRATION_KEY, { phase: "committing", leaseId: "l", agentId: "agt_new", orgId: "org1", threadId: "t1", previewTabs: [], previewActiveTabId: null, attempts: 3 });
      expect(h.migration.status()).toEqual({ state: "committing" });
      expect(await h.migration.migrate({ context, subject: null, agentModel })).toMatchObject({ status: "runtime" });
      expect(h.record()).toMatchObject({ phase: "moved" });
    });
  });

  describe("ambiguous row write (blocker 6)", () => {
    it("reads the row back: a write that landed commits, and the agent is kept", async () => {
      const h = harness();
      h.org.claimThreadRuntimeAgent.mockRejectedValueOnce(new Error("network lost after write"));
      h.org.getThreadRuntime.mockResolvedValueOnce(ROW);
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated", row: ROW });
      await h.settle();
      expect(deleted()).toEqual([]);
      expect(h.record()).toMatchObject({ phase: "moved" });
    });
  });

  describe("idempotency (blocker 5)", () => {
    it("sends the same import on every attempt, whenever it runs", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      h.state.history = [user("hi", 5), { role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 6 }];
      createResponse = async () => new Response("unavailable", { status: 503 });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "failed" });
      vi.setSystemTime(Date.now() + migrationBackoffMs(1) + 1);
      createResponse = async () => new Response(JSON.stringify({ id: "agt_new" }), { status: 201 });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated" });
      // The same import, under each attempt's own key: no two attempts share an agent.
      expect(await bodyText(creates()[1])).toBe(await bodyText(creates()[0]));
      expect(header(creates()[1], "Idempotency-Key")).not.toBe(header(creates()[0], "Idempotency-Key"));
      expect(header(creates()[1], "Idempotency-Key")).toMatch(/^migrate_t1_[0-9a-f]{16}$/);
    });
  });

  describe("backoff (11)", () => {
    it("waits out a failed attempt before trying again", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const h = harness();
      createResponse = async () => new Response("unavailable", { status: 503 });
      await h.migration.migrate({ context, subject: "u1", agentModel });
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "skipped", reason: expect.stringContaining("backoff") });
      expect(creates()).toHaveLength(1);
      vi.setSystemTime(Date.now() + migrationBackoffMs(1) + 1);
      await h.migration.migrate({ context, subject: "u1", agentModel });
      expect(creates()).toHaveLength(2);
      expect(h.record()).toMatchObject({ phase: "failed", failures: 2 });
      expect(migrationBackoffMs(2)).toBe(2 * migrationBackoffMs(1));
    });
  });

  describe("size (blocker 4)", () => {
    it("refuses a history not even whose newest turn fits, without making an agent", async () => {
      const h = harness();
      h.state.history = [{ role: "user", content: [{ type: "image", data: "A".repeat(MAX_IMPORT_BYTES + 1), mimeType: "image/png" }], timestamp: 1 }];
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "skipped", reason: "too_large" });
      expect(creates()).toHaveLength(0);
      expect(h.migration.state()).toBeNull();
      expect(h.loadHistory).toHaveBeenCalledWith(12_000_000);
    });

    it("archives the whole original, streamed from storage, when the import is not all of it", async () => {
      const h = harness();
      h.state.whole = false;
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated", archived: true });
      const archive = fetchCalls.find((call) => call.init.method === "PUT")!;
      expect(archive.url).toBe("https://runtime.test/v1/agents/agt_new/uploads/camel-migration/original-transcript.jsonl");
      expect(archived[0]).toBe('{"role":"user","content":"hi"}\n{"role":"assistant"}\n');
      expect((await createBody()).initialMessages[0].content).toContain(ARCHIVE_PATH);
    });

    it("archives when a tool result was shortened", async () => {
      const h = harness();
      h.state.history = [
        { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }], timestamp: 1 },
        { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "z".repeat(MAX_TOOL_RESULT_CHARS + 1) }], isError: false, timestamp: 2 },
      ];
      expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toMatchObject({ status: "migrated", archived: true });
    });
  });

  it("waits out a running turn, and points a relay thread at adoption", async () => {
    const h = harness();
    h.state.busy = "question";
    expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "busy", reason: "question" });
    h.state.busy = null;
    h.state.relay = true;
    expect(await h.migration.migrate({ context, subject: "u1", agentModel })).toEqual({ status: "relay" });
    expect(h.record()).toBeUndefined();
  });

  it("reports a dry run without holding the thread or making anything", async () => {
    const h = harness();
    expect(await h.migration.migrate({ context, subject: "u1", agentModel, dryRun: true })).toMatchObject({ status: "dry_run", lossy: false, stats: { total: 1, imported: 1 } });
    expect(creates()).toHaveLength(0);
    expect(h.record()).toBeUndefined();
  });
});

describe("renderArchiveToPiMessages (H2)", () => {
  it("rebuilds a render turn as pi messages: calls, their results after them, and the reply after the results", () => {
    const messages = renderArchiveToPiMessages([
      { id: "u", role: "user", parts: [{ type: "text", text: "list files" }], metadata: { pi: { createdAtMs: 10 } } },
      {
        id: "a",
        role: "assistant",
        metadata: { pi: { createdAtMs: 11 } },
        parts: [
          { type: "text", text: "Looking." },
          { type: "tool-Bash", toolCallId: "c1", toolName: "Bash", state: "output-available", input: { command: "ls" }, output: { content: "a.txt", isError: false, status: "completed" } },
          { type: "text", text: "One file." },
        ],
      },
    ] as never) as unknown as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
    expect(messages[0]).toMatchObject({ content: "list files", timestamp: 10 });
    expect(messages[1]).toMatchObject({ stopReason: "toolUse", content: [{ type: "text", text: "Looking." }, { type: "toolCall", id: "c1", name: "Bash" }] });
    expect(messages[2]).toMatchObject({ toolCallId: "c1", toolName: "Bash", isError: false });
    expect(messages[3]).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "One file." }] });
    // What the runtime's import validator takes.
    const converted = convertTranscript(messages as never);
    expect(converted.stats.normalized).toBe(0);
  });
});

describe("ChatThreadRuntimeMigration on camelRun v2", () => {
  const v2AgentModel = { model: "openrouter/anthropic/claude-sonnet-5", keyScope: "hosted", modelHeaders: null, thinkingLevel: "medium" as const };
  type V2Call = { method: string; path: string; body: unknown };

  /** camelRun v2 as the DO sees it: every call recorded, answered by path. */
  function fakeV2(answers: Record<string, (call: V2Call) => Response> = {}) {
    const calls: V2Call[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const call = { method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const answer = answers[`${call.method} ${call.path}`];
      if (answer) return answer(call);
      if (call.method === "PUT" && call.path === "/v2/agents/chiridion-thread-t1") return Response.json({ id: "agt_v2" });
      if (call.method === "POST" && call.path === "/v2/agents/agt_v2/import-history") {
        return Response.json({ imported: (call.body as { messages: unknown[] }).messages.length, appendedFromSource: 0, alreadyImported: false, messageCount: (call.body as { messages: unknown[] }).messages.length });
      }
      if (call.method === "PUT" && call.path === "/v2/agents/agt_v2/repo") return Response.json({ repoId: "repo_1", branch: "main" });
      if (call.method === "POST" && call.path === "/v2/repos/repo_1/write") return Response.json({ commit: "c1" });
      return new Response(JSON.stringify({ error: { code: "not_found", message: `no fake for ${call.method} ${call.path}` } }), { status: 404 });
    });
    return calls;
  }

  it("makes the agent under the thread's own key, imports its history as v2 messages, and claims the row as v2", async () => {
    const h = harness({ runtimeEnv: V2_ENV });
    h.org.getWorkspaceAgentGuidance.mockResolvedValueOnce({ instructions: "Migration convention.", skills: [], revision: 1 });
    h.state.history = [user("hi"), { role: "assistant", content: [{ type: "text", text: "hello" }, { type: "toolCall", id: "call_1", name: "camel__ls", arguments: { path: "/" } }], timestamp: 2 }, { role: "toolResult", toolCallId: "call_1", toolName: "camel__ls", content: [{ type: "text", text: "a b" }], isError: false, timestamp: 3 }];
    const calls = fakeV2();
    const result = await h.migration.migrate({ context, subject: "u1", agentModel: v2AgentModel, runtimeVersion: "v2" });
    expect(result).toMatchObject({ status: "migrated", archived: false });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["PUT /v2/agents/chiridion-thread-t1", "POST /v2/agents/agt_v2/import-history"]);
    expect(calls[0].body).toMatchObject({ model: v2AgentModel.model, instructions: expect.stringContaining("<workspace_instructions>\nMigration convention."), toolIdentity: { subject: "u1", context: { org: "org1", workspace: "ws1", thread: "t1" } } });
    expect(calls[0].body).not.toHaveProperty("keyScope");
    const imported = calls[1].body as { messages: Array<Record<string, unknown>>; append: boolean };
    expect(imported.append).toBe(false);
    expect(imported.messages.map((message) => message.role)).toEqual(["user", "user", "assistant", "tool"]);
    expect((imported.messages[0].content as { text: string }).text).toContain("with all of its messages");
    expect(imported.messages[1]).toMatchObject({ seq: 2, role: "user", content: { text: "hi" }, createdAt: 1 });
    expect(imported.messages[2]).toMatchObject({ role: "assistant", content: { text: "hello", toolCalls: [{ id: "call_1", name: "camel__ls", argumentsJson: '{"path":"/"}', args: { path: "/" } }] } });
    expect(imported.messages[3]).toMatchObject({ role: "tool", content: { toolCallId: "call_1", toolName: "camel__ls", text: "a b", isError: false } });
    expect(h.org.claimThreadRuntimeAgent).toHaveBeenCalledWith("t1", "agt_v2", {
      model: v2AgentModel.model,
      keyScope: "hosted",
      configured: { thinkingLevel: "medium", promptVersion: RUNTIME_PROMPT_VERSION, workspaceGuidance: expect.stringMatching(/^1:[a-f0-9]{16}$/), agentKey: "chiridion-thread-t1" },
    }, "v2");
    expect(h.record()).toMatchObject({ phase: "moved", agentId: "agt_v2" });
  });

  it("archives the original into the agent's repo when the import is not all of it", async () => {
    const h = harness({ runtimeEnv: V2_ENV });
    h.state.whole = false;
    const calls = fakeV2();
    const outcome = await h.migration.migrate({ context, subject: "u1", agentModel: v2AgentModel, runtimeVersion: "v2" });
    if (outcome.status === "failed") throw new Error(`move failed: ${outcome.error}`);
    expect(outcome).toMatchObject({ status: "migrated", archived: true });
    const writes = calls.filter((call) => call.path === "/v2/repos/repo_1/write").map((call) => (call.body as { puts: Array<{ path: string; base64: string }> }).puts[0]);
    expect(writes.map((put) => put.path)).toEqual(["uploads/camel-migration/original-transcript.0001.jsonl", "uploads/camel-migration/original-transcript.jsonl"]);
    expect(atob(writes[0].base64)).toBe('{"role":"user","content":"hi"}\n{"role":"assistant"}\n');
    expect(JSON.parse(atob(writes[1].base64))).toEqual({ note: "The original transcript is in 1 part: uploads/camel-migration/original-transcript.0001.jsonl." });
  });

  it("exports nothing, and backs off an hour, for a runtime that is not configured", async () => {
    // Asked for a v2 move with no v2 tenant: refused before the export.
    const v1 = harness();
    expect(await v1.migration.migrate({ context, subject: "u1", agentModel: v2AgentModel, runtimeVersion: "v2" }))
      .toEqual({ status: "skipped", reason: "not_configured: the v2 agent runtime is not configured" });
    expect(v1.loadHistory).not.toHaveBeenCalled();
    // The runtime itself says it is not configured (its create): the backoff is an hour, kept by the worker.
    const h = harness({ runtimeEnv: { ...V2_ENV, AGENT_RUNTIME_V2_TENANT: "" } });
    h.state.history = [user("hi")];
    fakeV2();
    expect(await h.migration.migrate({ context, subject: "u1", agentModel: v2AgentModel, runtimeVersion: "v2" })).toMatchObject({ status: "skipped", reason: /^not_configured: / });
    expect(h.loadHistory).not.toHaveBeenCalled();
  });

  it("seeds a v2 agent made elsewhere with the DO's history, once, and says when there is none", async () => {
    const h = harness({ runtimeEnv: V2_ENV });
    const calls = fakeV2();
    expect(await h.migration.seedHistory("agt_v2")).toEqual({ status: "seeded", imported: 2, messageCount: 2, archived: false });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /v2/agents/agt_v2/import-history"]);
    expect((calls[0].body as { messages: Array<{ content: { text: string } }> }).messages[1].content.text).toBe("hi");
    // The agent already has its history: nothing is doubled.
    const again = fakeV2({ "POST /v2/agents/agt_v2/import-history": () => Response.json({ imported: 0, appendedFromSource: 0, alreadyImported: true, messageCount: 2 }) });
    expect(await h.migration.seedHistory("agt_v2")).toEqual({ status: "already", messageCount: 2 });
    expect(again).toHaveLength(1);
    // A DO that never held the thread (born on the runtime): nothing to seed, nothing called.
    h.state.history = [];
    const none = fakeV2();
    expect(await h.migration.seedHistory("agt_v2")).toEqual({ status: "empty" });
    expect(none).toHaveLength(0);
  });
});
