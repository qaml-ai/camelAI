import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { V2_BROWSER_SESSION } from "@/lib/agent-runtime-shared";
import { useRuntimeThread } from "@/lib/use-runtime-thread";
import { readV2Thread } from "../workers/main/src/agent-runtime/v2-thread-read";
import type { ChatEnv } from "../workers/main/src/chat-thread/types";

afterEach(() => vi.unstubAllGlobals());

// Exercise the actual v2 → SSE → SDK → chat pipeline. Only the native
// runtime is simulated. Its event cursor is independent of message indexes.
async function watch({ crlf = false }: { crlf?: boolean } = {}) {
  const env = { AGENT_RUNTIME_V2_API_TOKEN: "fixture" } as ChatEnv;
  const agentId = "agt_fixture";
  const history: Array<{ seq: number; runId: string; role: string; createdAt: number; content: { text: string; meta?: { requestId: string } } }> =
    [{ seq: 1, runId: "run_a", role: "user", createdAt: 10, content: { text: "Hello" } }];
  const connections: number[] = [];
  const pages: number[] = [];
  const persisted = new Map<number, object>();
  let channel!: ReadableStreamDefaultController<Uint8Array>;
  let running = true;
  let holdHistory: Promise<void> | undefined;
  let historyReads = 0;
  const callbacks = { current: { onOpen: vi.fn(), onStateUpdate: vi.fn() } };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://chat.test");
    if (url.pathname === "/api/client-errors") return new Response(null, { status: 204 });
    if (url.origin === "https://chat.test") {
      return readV2Thread(env, agentId, "viewer", url.pathname.split("/").at(-1)!, new Request(url, init));
    }
    if (url.searchParams.get("after") === "latest") return Response.json({ nextAfter: 1 });
    if (url.searchParams.has("follow")) {
      connections.push(Number(url.searchParams.get("after")));
      const stream = new ReadableStream<Uint8Array>({ start(controller) { channel = controller; } });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.pathname.endsWith("/events")) {
      const after = Number(url.searchParams.get("after"));
      pages.push(after);
      const events = [...persisted.entries()].filter(([seq]) => seq > after).sort(([a], [b]) => a - b);
      return Response.json({ events: events.map(([, event]) => event), nextAfter: events.at(-1)?.[0] ?? after });
    }
    if (url.pathname.endsWith("/inputs")) return Response.json({ runs: [] });
    if (url.pathname.endsWith("/history")) {
      historyReads++;
      if (holdHistory) await holdHistory;
      return Response.json({ messages: history, nextBefore: null });
    }
    if (url.pathname.endsWith("/runs/run_a")) return Response.json({ idempotencyKey: "send_a", error: { message: "Run failed" } });
    return Response.json({ activeRunId: running ? "run_a" : null });
  }));
  const seed = {
    agentId, token: V2_BROWSER_SESSION, url: "https://chat.test/rt", expiresAt: Date.now() + 900_000,
    page: null, previewTabs: [], activeTabId: null, previewVersion: 0,
  };
  const hook = renderHook(() => useRuntimeThread({ enabled: true, threadId: "t", workspaceId: "ws", seed, callbacks }));
  const chat = () => hook.result.current.chat;
  await waitFor(() => expect(chat().messages[0]?.content).toBe("Hello"));
  const push = (seq: number, type: string, data: object = {}, runId = "run_a") => act(() => {
    const event = { seq, type, data, createdAt: 10 + seq, runId };
    persisted.set(seq, event);
    const line = crlf ? "\r\n" : "\n";
    const packet = new TextEncoder().encode([`id: ${seq}`, `event: ${type}`, `data:${crlf ? "" : " "}${JSON.stringify(event)}`, "", ""].join(line));
    channel.enqueue(packet.slice(0, -1));
    channel.enqueue(packet.slice(-1));
  });
  return {
    chat, push, connections, callbacks, pages,
    delayHistory() {
      let resume!: () => void;
      holdHistory = new Promise(resolve => { resume = resolve; });
      const before = historyReads;
      return { resume, started: () => historyReads > before };
    },
    delta: (seq: number, delta: string, step = 1) => push(seq, "text_delta", { step, delta }),
    disconnect: () => act(() => channel.close()),
    followUp() {
      running = true;
      history.push({ seq: 2, runId: "run_b", role: "user", createdAt: 102, content: { text: "Continue", meta: { requestId: "follow" } } });
      push(4, "run_started", {}, "run_b");
    },
    finish: (text?: string) => {
      running = false;
      if (text) history.push({ seq: 2, runId: "run_a", role: "assistant", createdAt: 100, content: { text } });
    },
    text: () => chat().messages.flatMap(message => message.role === "assistant" && Array.isArray(message.content)
      ? message.content.flatMap(block => block.type === "text" ? [block.text] : [])
      : []).join(""),
  };
}

describe("runtime v2 streaming", () => {
  it("fills a live sequence gap from persisted events, then ignores the late arrival", async () => {
    const view = await watch();
    view.delta(2, "A");
    await waitFor(() => expect(view.text()).toBe("A"));
    expect(view.pages).toEqual([]);
    view.delta(4, "C");
    view.delta(3, "B");
    view.delta(5, "D");
    await waitFor(() => expect(view.text()).toBe("ABCD"));
    expect(view.pages).toEqual([2]);
  });

  it("handles split CRLF framing and a data field without a leading space", async () => {
    const view = await watch({ crlf: true });
    view.delta(2, "Résumé ✓");
    await waitFor(() => expect(view.text()).toBe("Résumé ✓"));
  });

  it("keeps the last coherent frame while terminal history is slow", async () => {
    const view = await watch();
    view.delta(2, "Still here");
    const hold = view.delayHistory();
    view.finish("Still here.");
    view.push(3, "run_completed");
    await waitFor(() => expect(hold.started()).toBe(true));
    expect(view.chat().isStreaming).toBe(true);
    expect(view.text()).toBe("Still here");
    hold.resume();
    await waitFor(() => expect(view.chat().status).toBe("ready"));
    expect(view.text()).toBe("Still here.");
  });

  it("starts a new run even when the model step number repeats", async () => {
    const view = await watch();
    view.delta(2, "First");
    await waitFor(() => expect(view.text()).toBe("First"));
    view.push(3, "text_delta", { step: 1, delta: "Second" }, "run_b");
    await waitFor(() => expect(view.text()).toBe("Second"));
  });

  it("continues the same reply across reconnects and ignores replayed sequence numbers", async () => {
    const view = await watch();
    view.delta(2, "Testing ");
    await waitFor(() => expect(view.text()).toBe("Testing "));
    const row = view.chat().streamingMessageId;
    view.disconnect();
    await waitFor(() => expect(view.connections).toEqual([1, 2]));
    view.delta(3, "a ");
    await waitFor(() => expect(view.text()).toBe("Testing a "));
    view.delta(3, "a ");
    view.delta(2, "Testing ");
    view.delta(4, "test.");
    await waitFor(() => expect(view.text()).toBe("Testing a test."));
    expect(view.chat().streamingMessageId).toBe(row);
    view.finish("Testing a test.");
    view.push(5, "run_completed");
    await waitFor(() => expect(view.chat().status).toBe("ready"));
    expect(view.text()).toBe("Testing a test.");
    expect(view.chat().messages.at(-1)?.id).toBe(row);
  });

  it("preserves repeated words across unrelated frames, without repeating duplicates", async () => {
    const view = await watch();
    view.delta(2, "very ");
    view.push(3, "usage_updated");
    view.delta(4, "very ");
    await waitFor(() => expect(view.text()).toBe("very very "));
    view.delta(4, "very ");
    view.delta(5, "useful");
    await waitFor(() => expect(view.text()).toBe("very very useful"));
    view.delta(6, "!", 2);
    await waitFor(() => expect(view.text()).toBe("!"));
  });

  it.each(["run_failed", "run_cancelled"])("keeps interrupted text visible without marking it complete after %s", async (type) => {
    const view = await watch();
    view.delta(2, "Incomplete");
    await waitFor(() => expect(view.text()).toBe("Incomplete"));
    const row = view.chat().streamingMessageId;
    view.finish();
    view.push(3, type);
    await waitFor(() => expect(view.chat().status).toBe("ready"));
    expect(view.text()).toContain("Incomplete");
    expect(view.chat().messages.at(-1)?.id).toBe(row);
    expect(view.chat().messages.at(-1)?.completedAtMs).toBeUndefined();
    expect(view.chat().messages.at(-1)?.forkEntryId).toBeUndefined();
  });

  it("does not append a replayed partial to the answer already in a faster history read", async () => {
    const view = await watch();
    view.finish("Only once.");
    view.push(2, "run_started");
    view.delta(3, "Only ");
    await waitFor(() => expect(view.chat().status).toBe("streaming"));
    expect(view.text()).toBe("Only once.");
    expect(view.chat().messages).toHaveLength(2);
    view.push(4, "run_completed");
    await waitFor(() => expect(view.chat().status).toBe("ready"));
    expect(view.text()).toBe("Only once.");
  });

  it("keeps unfinished text beside its prompt when the user follows up", async () => {
    const view = await watch();
    view.delta(2, "Half written.");
    await waitFor(() => expect(view.text()).toBe("Half written."));
    view.finish();
    view.push(3, "run_failed");
    await waitFor(() => expect(view.chat().status).toBe("ready"));
    view.followUp();
    await waitFor(() => expect(view.chat().messages.at(-1)?.content).toBe("Continue"));
    expect(view.chat().messages[1]).toMatchObject({ role: "assistant", interrupted: true });
    view.push(5, "text_delta", { step: 1, delta: "New answer." }, "run_b");
    await waitFor(() => expect(view.text()).toBe("Half written.New answer."));
    expect(new Set(view.chat().messages.map(message => message.id)).size).toBe(4);
  });

  it("replaces provisional text if canonical history arrives late", async () => {
    const view = await watch();
    view.delta(2, "Partial");
    await waitFor(() => expect(view.text()).toBe("Partial"));
    view.finish();
    view.push(3, "run_completed");
    await waitFor(() => expect(view.chat().messages.at(-1)?.interrupted).toBe(true));
    view.finish("Full answer");
    view.push(4, "run_completed");
    await waitFor(() => expect(view.text()).toBe("Full answer"));
    expect(view.chat().messages).toHaveLength(2);
    expect(view.chat().messages[1].interrupted).toBeUndefined();
  });
});
