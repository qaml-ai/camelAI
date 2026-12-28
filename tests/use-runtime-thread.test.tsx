import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeState = {
  messages: unknown[];
  indexes: number[];
  partial: unknown;
  progress: Map<string, unknown>;
  running: boolean;
  pendingInputs: unknown[];
  lastOutcome: unknown;
  hasOlder: boolean;
  transport: null;
  connected: boolean;
  expired?: boolean;
  loaded: boolean;
};

const watchers: Array<{ options: any; state: FakeState; emit(patch: Partial<FakeState>): void; closed: boolean; loadOlder: ReturnType<typeof vi.fn> }> = [];

vi.mock("@camelai/run/watch", () => ({
  watchAgent: (options: any) => {
    const state: FakeState = { messages: [], indexes: [], partial: null, progress: new Map(), running: false, pendingInputs: [], lastOutcome: null, hasOlder: false, transport: null, connected: true, loaded: true };
    const watcher = {
      options,
      state,
      closed: false,
      loadOlder: vi.fn(async () => true),
      emit(patch: Partial<FakeState>) {
        Object.assign(state, patch);
        options.onChange?.(state);
      },
    };
    watchers.push(watcher);
    return { state, loadOlder: watcher.loadOlder, close: () => { watcher.closed = true; } };
  },
}));

const toastError = vi.fn();
const toastInfo = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args), info: (...args: unknown[]) => toastInfo(...args) } }));
const { missedReply, watchLifecycle } = vi.hoisted(() => ({ missedReply: vi.fn(), watchLifecycle: vi.fn() }));
vi.mock("@/lib/chat-sse-telemetry", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  trackRuntimeViewMissedReply: missedReply,
  trackRuntimeWatchLifecycle: watchLifecycle,
}));

import { abortedLocalSendId, hasNewThreadActivity, isAlreadyAnswered, MAX_OLDER_PAGES_PER_LOAD, needsFreshWatch, olderPageHasPrompt, useRuntimeThread, type RuntimeThreadSeed, WATCH_HIDDEN_GRACE_MS } from "@/lib/use-runtime-thread";
import { runtimeWatchProtocol } from "@/lib/chat-sse-telemetry";
import { useThreadPreview } from "@/components/chat-preview/use-thread-preview";
import { V2_BROWSER_SESSION } from "@/lib/agent-runtime-shared";

const fetchCalls: Array<{ url: string; method: string; body: any }> = [];
let responses: Record<string, unknown> = {};
let statuses: Record<string, number> = {};

beforeEach(() => {
  watchers.length = 0;
  fetchCalls.length = 0;
  missedReply.mockReset();
  watchLifecycle.mockReset();
  responses = {};
  statuses = {};
  toastError.mockReset();
  toastInfo.mockReset();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const call = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    fetchCalls.push(call);
    const path = url.split("?")[0];
    const body = responses[path] ?? {};
    return new Response(JSON.stringify(body), { status: statuses[path] ?? 200, headers: { "Content-Type": "application/json" } });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const seed: RuntimeThreadSeed = {
  agentId: "agt_1",
  token: "abt_seed",
  expiresAt: Date.now() + 900_000,
  url: "https://agents.test",
  page: {
    entries: [
      { index: 0, message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 } },
      { index: 1, message: { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop", timestamp: 2 } },
    ],
    next: null,
  },
  previewTabs: [],
  previewVersion: 0,
  activeTabId: null,
};

function mount(initialSeed: RuntimeThreadSeed | null = seed) {
  const callbacks = { current: { onOpen: vi.fn(), onStateUpdate: vi.fn(), onSendAborted: vi.fn(), onSendConfirmed: vi.fn() } };
  const hook = renderHook(() => useRuntimeThread({ threadId: "t1", workspaceId: "w1", viewerId: "me", seed: initialSeed, enabled: true, callbacks }));
  return { ...hook, callbacks };
}

function mountPreview(initialSeed: RuntimeThreadSeed | null = seed) {
  const callbacks = { current: { onOpen: vi.fn(), onStateUpdate: vi.fn(), onPreviewOpen: vi.fn() } };
  const previewSeed = { previewVersion: initialSeed?.previewVersion ?? 0, preview: {
    tabs: initialSeed?.previewTabs ?? [], activeTabId: initialSeed?.activeTabId ?? null,
  } };
  const hook = renderHook(() => {
    const runtime = useRuntimeThread({ threadId: "t1", workspaceId: "w1", seed: initialSeed, enabled: true, callbacks });
    const preview = useThreadPreview({ threadId: "t1", workspaceId: "w1", seed: previewSeed, enabled: true, running: runtime.chat.isStreaming });
    callbacks.current.onPreviewOpen.mockImplementation(target => preview.applyLocal({ op: "open", target, activate: true }));
    return { ...runtime, preview: preview.session };
  });
  return { ...hook, callbacks };
}

describe("useRuntimeThread", () => {
  const empty = { ...seed, agentId: null, token: null, page: null };
  const idle = { isRunning: false, activityAt: 0 };
  const tokenPath = "/api/threads/t1/token";
  const minted = { token: "discovered", agentId: "agt_1", expiresAt: seed.expiresAt, url: seed.url };

  it("discovers an agent on a new status signal, visibility or focus, and reuses the discovered token", async () => {
    const callbacks = { current: { onOpen: vi.fn(), onStateUpdate: vi.fn() } };
    statuses[tokenPath] = 404;
    const page = renderHook(({ activity }) => useRuntimeThread({
      threadId: "t1", workspaceId: "w1", seed: empty, activity, enabled: true, callbacks,
    }), { initialProps: { activity: idle } });
    expect(fetchCalls).toHaveLength(0);
    await act(async () => page.rerender({ activity: { ...idle, isRunning: true } }));
    await act(async () => page.rerender({ activity: { ...idle, isRunning: true } }));
    expect(fetchCalls).toHaveLength(1);
    await act(async () => page.rerender({ activity: { ...idle, activityAt: 10 } }));
    expect(fetchCalls).toHaveLength(2);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchCalls).toHaveLength(3);
    expect(watchers).toHaveLength(0);
    expect(toastError).not.toHaveBeenCalled();
    responses[tokenPath] = minted;
    statuses[tokenPath] = 200;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(watchers).toHaveLength(1));
    expect(watchers[0].options.token).toBe("discovered");
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(fetchCalls).toHaveLength(4);
  });

  it("uses an agent from a revalidated seed after seeding an empty thread", () => {
    const callbacks = { current: { onOpen: vi.fn(), onStateUpdate: vi.fn() } };
    const page = renderHook(({ seed }) => useRuntimeThread({
      threadId: "t1", workspaceId: "w1", seed, enabled: true, callbacks,
    }), { initialProps: { seed: empty as RuntimeThreadSeed } });
    page.rerender({ seed });
    expect(watchers).toHaveLength(1);
    expect(fetchCalls).toHaveLength(0);
  });

  it("ignores unchanged activity and short hides, restarting at the SDK grace boundary", () => {
    expect(hasNewThreadActivity(undefined, idle)).toBe(false);
    expect(hasNewThreadActivity(idle, { ...idle, isRunning: true })).toBe(true);
    expect(hasNewThreadActivity(idle, { ...idle, activityAt: 1 })).toBe(true);
    expect(hasNewThreadActivity({ ...idle, activityAt: 2 }, { ...idle, activityAt: 1 })).toBe(false);
    expect(needsFreshWatch(null, 60_000)).toBe(false);
    expect(needsFreshWatch(1, WATCH_HIDDEN_GRACE_MS)).toBe(false);
    expect(needsFreshWatch(1, WATCH_HIDDEN_GRACE_MS + 1)).toBe(true);
  });

  it("returns only this tab's unechoed, aborted sends, even with multiple outcomes in one frame", async () => {
    const { callbacks, result } = mount();
    responses["/api/threads/t1/messages"] = { status: "accepted", agentId: seed.agentId };
    for (const id of ["echoed", "queued-1", "queued-2"]) {
      await act(async () => { await result.current.client.call("sendMessage", ["line one\nline two", id]); });
    }
    act(() => {
      watchers[0].emit({
        indexes: [2], messages: [{ role: "user", content: "line one\nline two", requestId: "echoed" }],
        lastOutcome: { id: "echoed", stopped: "aborted" },
      });
      for (const id of ["peer", "queued-1", "queued-2"]) watchers[0].emit({ lastOutcome: { id, stopped: "aborted" } });
    });
    await waitFor(() => expect(callbacks.current.onSendAborted.mock.calls).toEqual([
      ["queued-1", "line one\nline two"], ["queued-2", "line one\nline two"],
    ]));
    await act(async () => {
      watchers[0].emit({ lastOutcome: { id: "queued-1", stopped: "aborted" } });
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(callbacks.current.onSendAborted).toHaveBeenCalledTimes(2);
    expect(abortedLocalSendId({ id: "id", stopped: "turn_limit" }, [{ clientMessageId: "id" }])).toBeNull();
  });

  it("dismisses an already-answered input even when the SDK still lists it", async () => {
    const { result, callbacks } = mount();
    const input = { id: "q", kind: "question", detail: { questions: [{ question: "Q?", options: [{ label: "A" }] }] } };
    act(() => watchers[0].emit({ pendingInputs: [input] }));
    await waitFor(() => expect(callbacks.current.onStateUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
      pendingQuestion: expect.objectContaining({ questionId: "q" }),
    })));
    statuses["/api/threads/t1/inputs/q"] = 409;
    responses["/api/threads/t1/inputs/q"] = { error: "raw conflict", code: "input_already_resolved" };
    await act(async () => { await result.current.client.call("answerQuestion", ["q", { "Q?": "A" }]); });
    act(() => watchers[0].emit({ pendingInputs: [input] }));
    expect(callbacks.current.onStateUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ pendingQuestion: null }));
    expect(toastInfo).toHaveBeenCalledWith("This question was already answered in another tab.");
    expect(toastError).not.toHaveBeenCalled();
    expect(isAlreadyAnswered(409, null)).toBe(true);
    expect(isAlreadyAnswered(409, "agent_deleting")).toBe(false);
    expect(isAlreadyAnswered(410, "input_expired")).toBe(false);
    expect(isAlreadyAnswered(403, null)).toBe(false);
  });

  it("reports the watch URL's protocol and falls back to navigation timing", () => {
    const resource = vi.fn().mockReturnValue([{ nextHopProtocol: "http/1.1" }]);
    vi.stubGlobal("performance", { getEntriesByName: resource, getEntriesByType: () => [{ nextHopProtocol: "h2" }] });
    expect(runtimeWatchProtocol("/proxy/", "agent a", "sse")).toBe("http/1.1");
    expect(resource).toHaveBeenCalledWith(new URL("/proxy/v1/agents/agent%20a/events?snapshot=1", location.href).href, "resource");
    resource.mockReturnValue([]);
    expect(runtimeWatchProtocol("/proxy", "a", "sse")).toBe("h2");
    vi.stubGlobal("performance", {});
    expect(runtimeWatchProtocol("/proxy", "a", "sse")).toBeNull();
  });
  it.each(["turn_limit", "agent_loop_limit"])("does not show a %s completion as an error", async (stopped) => {
    const { callbacks, result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    act(() => watchers[0].emit({
      running: false,
      lastOutcome: { id: "limited-run", stopped },
      messages: [...seed.page!.entries.map((entry) => entry.message), { role: "assistant", content: [{ type: "text", text: "Stopped at the limit" }], stopReason: "stop", timestamp: 3 }],
      indexes: [0, 1, 2],
    }));
    await waitFor(() => expect(JSON.stringify(result.current.chat.messages)).toContain("Stopped at the limit"));
    await waitFor(() => expect(callbacks.current.onStateUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ lastError: null })));
    expect(result.current.chat.isStreaming).toBe(false);
  });

  it("shows a paused spend stop even when the watcher has no error text", async () => {
    const { callbacks, result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    act(() => watchers[0].emit({ running: false, lastOutcome: { id: "budget-run", stopped: "spend_limit" } }));
    await waitFor(() => expect(callbacks.current.onStateUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
      lastError: expect.objectContaining({ id: "rt-outcome:budget-run", error: "The run reached its spend limit" }),
    })));
    expect(result.current.chat.isStreaming).toBe(false);
  });

  it("paints the loader's page, then watches the agent with the loader's token", async () => {
    const { result, callbacks } = mount();
    expect(result.current.chat.messages.map((message) => message.id)).toEqual(["rt:0", "rt:1"]);
    expect(result.current.hasOlder).toBe(false);
    await waitFor(() => expect(callbacks.current.onOpen).toHaveBeenCalled());
    await waitFor(() => expect(watchers).toHaveLength(1));
    expect(watchers[0].options).toMatchObject({ url: "https://agents.test", agentId: "agt_1", token: "abt_seed" });
    expect(watchers[0].options.transport).toBeUndefined();
    expect(fetchCalls).toHaveLength(0);

    act(() => watchers[0].emit({
      messages: seed.page!.entries.map((entry) => entry.message),
      indexes: [0, 1],
      running: true,
      partial: { role: "assistant", content: [{ type: "text", text: "more" }], stopReason: "stop", timestamp: 3 },
    }));
    await waitFor(() => expect(result.current.chat.isStreaming).toBe(true));
    // A response after a finished answer is a new turn (a run no message of ours started).
    expect(result.current.chat.streamingMessageId).toBe("rt:2");
  });

  it("keeps v2 watchers on SSE through reconnection", async () => {
    const url = "/api/threads/t1/runtime/w1";
    responses["/api/threads/t1/token"] = { token: V2_BROWSER_SESSION, expiresAt: Date.now() + 900_000, url, agentId: "agt_1" };
    mount({ ...seed, token: V2_BROWSER_SESSION, url });
    await waitFor(() => expect(watchers).toHaveLength(1));
    expect(watchers[0].options.transport).toBe("sse");
    act(() => watchers[0].emit({ expired: true, connected: false }));
    await waitFor(() => expect(watchers).toHaveLength(2), { timeout: 3_000 });
    expect(watchers[1].options.transport).toBe("sse");
  });

  it("recovers a null seed page through the watcher using the successful seed token", async () => {
    const { result } = mount({ ...seed, page: null });
    await waitFor(() => expect(watchers).toHaveLength(1));
    expect(watchers[0].options).toMatchObject({ token: seed.token, agentId: seed.agentId, url: seed.url });
    expect(fetchCalls).toHaveLength(0); // no second token request
    act(() => watchers[0].emit({
      loaded: true,
      messages: seed.page!.entries.map((entry) => entry.message),
      indexes: [0, 1],
    }));
    await waitFor(() => expect(result.current.chat.messages.map((message) => message.id)).toEqual(["rt:0", "rt:1"]));
  });

  it("keeps the loader's page on screen until the watcher has read history (AgentView.loaded)", async () => {
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    // Connected, history on its way: an empty view is not an empty chat.
    act(() => watchers[0].emit({ loaded: false, messages: [], indexes: [] }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(result.current.chat.messages.map((message) => message.id)).toEqual(["rt:0", "rt:1"]);
    act(() => watchers[0].emit({
      loaded: true,
      messages: [...seed.page!.entries.map((entry) => entry.message), { role: "user", content: [{ type: "text", text: "again" }], timestamp: 3 }],
      indexes: [0, 1, 2],
    }));
    await waitFor(() => expect(result.current.chat.messages.map((message) => message.id)).toEqual(["rt:0", "rt:1", "rt:2"]));
  });

  it("watches again with a new token once the watcher stops on an expired token", async () => {
    responses["/api/threads/t1/token"] = { token: "abt_new", expiresAt: Date.now() + 900_000, url: "https://agents.test", agentId: "agt_1" };
    mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    act(() => watchers[0].emit({ expired: true, connected: false }));
    await waitFor(() => expect(watchers).toHaveLength(2), { timeout: 3_000 });
    expect(watchers[0].closed).toBe(true);
    expect(watchers[1].options).toMatchObject({ agentId: "agt_1", token: "abt_new" });
  });

  it("watches again when the watcher stays disconnected (a 403/404 stops it without expiring)", async () => {
    responses["/api/threads/t1/token"] = { token: "abt_new", expiresAt: Date.now() + 900_000, url: "https://agents.test", agentId: "agt_1" };
    mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      act(() => watchers[0].emit({ connected: false }));
      // A short drop is the watcher's own reconnect: left alone.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      act(() => watchers[0].emit({ connected: true }));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(watchers).toHaveLength(1);
      // Disconnected past the stall limit: a new watcher.
      act(() => watchers[0].emit({ connected: false }));
      await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(watchers).toHaveLength(2), { timeout: 3_000 });
    expect(watchers[0].closed).toBe(true);
    expect(watchers[1].options).toMatchObject({ token: "abt_new" });
  });

  it("keeps trying to watch when the first token cannot be minted", async () => {
    statuses["/api/threads/t1/token"] = 503;
    // The loader's token is too close to expiry to use, so the hook mints one.
    mount({ ...seed, expiresAt: Date.now() });
    await waitFor(() => expect(fetchCalls.filter((call) => call.url.startsWith("/api/threads/t1/token"))).toHaveLength(1));
    statuses["/api/threads/t1/token"] = 200;
    responses["/api/threads/t1/token"] = { token: "abt_late", expiresAt: Date.now() + 900_000, url: "https://agents.test", agentId: "agt_1" };
    await waitFor(() => expect(watchers).toHaveLength(1), { timeout: 3_000 });
    expect(watchers[0].options).toMatchObject({ token: "abt_late" });
  });

  it("shows delayed reconnect feedback when token reads keep failing, then clears it on a healthy stream", async () => {
    vi.useFakeTimers();
    try {
      statuses["/api/threads/t1/token"] = 503;
      const { result, callbacks } = mount({ ...seed, expiresAt: 0 });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_900); });
      expect(result.current.reconnecting).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(result.current.reconnecting).toBe(true);
      expect(result.current.chat.messages).toHaveLength(2);
      statuses["/api/threads/t1/token"] = 200;
      responses["/api/threads/t1/token"] = { ...seed, expiresAt: Date.now() + 900_000 };
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(watchers).toHaveLength(1);
      act(() => watchers[0].emit({ connected: true, loaded: false }));
      expect(result.current.reconnecting).toBe(false);
      expect(callbacks.current.onOpen).toHaveBeenCalledOnce();
      const requests = fetchCalls.filter(call => call.url !== "/api/client-errors");
      expect(requests).toHaveLength(4);
      expect(requests.every(call => call.url.startsWith("/api/threads/t1/token"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores late frames even during the pause before replacing an expired watcher", async () => {
    vi.useFakeTimers();
    try {
      const { result } = mount();
      act(() => watchers[0].emit({ expired: true, connected: false }));
      act(() => watchers[0].emit({
        expired: false, connected: true, messages: [{ role: "user", content: "stale" }], indexes: [5],
      }));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(result.current.chat.messages.map(message => message.id)).toEqual(["rt:0", "rt:1"]);
      expect(result.current.reconnecting).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says it is reconnecting while the watcher stays down, and not after a short drop", async () => {
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    expect(result.current.reconnecting).toBe(false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      act(() => watchers[0].emit({ connected: false }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(result.current.reconnecting).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(result.current.reconnecting).toBe(true);
      act(() => watchers[0].emit({ connected: true }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(result.current.reconnecting).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends through the route, and matches the message that comes back to the client's id", async () => {
    responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_1", agentId: "agt_1", fallback: null };
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    let sent: any;
    await act(async () => {
      sent = await result.current.client.call("sendMessage", ["Deploy it", "cm_1"]);
    });
    expect(sent).toMatchObject({ status: "accepted" });
    expect(fetchCalls[0]).toMatchObject({ url: "/api/threads/t1/messages?workspaceId=w1", method: "POST", body: { text: "Deploy it", clientMessageId: "cm_1" } });
    expect(result.current.chat.status).toBe("submitted");

    act(() => watchers[0].emit({
      messages: [...seed.page!.entries.map((entry) => entry.message), { role: "user", content: [{ type: "text", text: "Deploy it" }], timestamp: 5 }],
      indexes: [0, 1, 2],
      running: true,
    }));
    await waitFor(() => expect(result.current.chat.messages.some((message) => message.id === "cm_1" && message.clientMessageId === "cm_1")).toBe(true));
    // The run answers it, but nothing streams yet: still submitted until its first token.
    expect(result.current.chat.status).toBe("submitted");
  });

  it("starts watching once the first send creates the agent", async () => {
    responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_1", agentId: "agt_new", fallback: null };
    responses["/api/threads/t1/token"] = { token: "abt_new", expiresAt: Date.now() + 900_000, url: "https://agents.test", agentId: "agt_new" };
    const { result } = mount({ ...seed, agentId: null, token: null, url: null, expiresAt: null, page: null });
    expect(watchers).toHaveLength(0);
    await act(async () => {
      await result.current.client.call("sendMessage", ["first", "cm_1"]);
    });
    await waitFor(() => expect(watchers).toHaveLength(1));
    expect(watchers[0].options).toMatchObject({ agentId: "agt_new", token: "abt_new" });
  });

  it("retries the same fenced web send once on its published agent and replaces the old history", async () => {
    responses["/api/threads/t1/messages"] = { error: "Between runtimes", code: "AGENT_V2_CUTOVER", retryable: true };
    statuses["/api/threads/t1/messages"] = 503;
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    await expect(result.current.client.call("sendMessage", ["Deploy it", "cm_move"])).rejects.toThrow("Between runtimes");
    expect(watchers[0].closed).toBe(false);

    responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_move", agentId: "agt_v2", fallback: null };
    statuses["/api/threads/t1/messages"] = 200;
    responses["/api/threads/t1/token"] = {
      token: V2_BROWSER_SESSION, expiresAt: Date.now() + 900_000,
      url: "/api/threads/t1/runtime/w1", agentId: "agt_v2",
    };
    await act(async () => {
      expect(await result.current.client.call("sendMessage", ["Deploy it", "cm_move"])).toMatchObject({ status: "accepted", requestId: "cm_move" });
    });
    await waitFor(() => expect(watchers).toHaveLength(2));
    expect(watchers[0].closed).toBe(true);
    expect(watchers[1].options).toMatchObject({ agentId: "agt_v2", token: V2_BROWSER_SESSION, transport: "sse" });
    expect(fetchCalls.filter((call) => call.url.startsWith("/api/threads/t1/messages"))).toEqual([
      expect.objectContaining({ body: { text: "Deploy it", clientMessageId: "cm_move" } }),
      expect.objectContaining({ body: { text: "Deploy it", clientMessageId: "cm_move" } }),
    ]);
    // Keep the existing paint until the replacement has its authoritative page.
    act(() => watchers[1].emit({ loaded: false }));
    expect(result.current.chat.messages).toHaveLength(2);
    act(() => watchers[1].emit({
      loaded: true,
      messages: [
        ...seed.page!.entries.map((entry) => entry.message),
        { role: "user", content: "Deploy it", requestId: "cm_move", timestamp: 5 },
        { role: "assistant", content: [{ type: "text", text: "Deployed" }], stopReason: "stop", timestamp: 6 },
      ],
      indexes: [40, 41, 42, 43],
    }));
    await waitFor(() => expect(result.current.chat.messages).toHaveLength(4));
    expect(result.current.chat.messages.filter((message) => message.clientMessageId === "cm_move")).toHaveLength(1);
    act(() => watchers[0].emit({ messages: [{ role: "user", content: "stale source frame", timestamp: 7 }], indexes: [99] }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(JSON.stringify(result.current.chat.messages)).not.toContain("stale source frame");
    expect(result.current.chat.messages).toHaveLength(4);
  });

  it("keeps the current watcher when a fenced send resumes on the restored v1 agent", async () => {
    responses["/api/threads/t1/messages"] = { error: "Between runtimes", code: "AGENT_V2_CUTOVER", retryable: true };
    statuses["/api/threads/t1/messages"] = 503;
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    await expect(result.current.client.call("sendMessage", ["Keep going", "cm_restore"])).rejects.toThrow("Between runtimes");
    statuses["/api/threads/t1/messages"] = 200;
    responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_restore", agentId: "agt_1", fallback: null };
    await act(async () => {
      await result.current.client.call("sendMessage", ["Keep going", "cm_restore"]);
    });
    expect(watchers).toHaveLength(1);
    expect(watchers[0].closed).toBe(false);
    expect(fetchCalls.filter((call) => call.url.includes("/token"))).toHaveLength(0);
    expect(fetchCalls.filter((call) => call.url.includes("/messages")).map((call) => call.body.clientMessageId)).toEqual(["cm_restore", "cm_restore"]);
  });

  it("refreshes an existing tab's watcher when token renewal discovers a different agent", async () => {
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    act(() => watchers[0].options.onEvent({ type: "turn_opened", index: 999 }));
    responses["/api/threads/t1/token"] = {
      token: V2_BROWSER_SESSION, expiresAt: Date.now() + 900_000,
      url: "/api/threads/t1/runtime/w1", agentId: "agt_v2",
    };
    await act(async () => { await watchers[0].options.getToken(); });
    await waitFor(() => expect(watchers).toHaveLength(2));
    expect(watchers[0].closed).toBe(true);
    expect(watchers[1].options).toMatchObject({ agentId: "agt_v2", token: V2_BROWSER_SESSION, transport: "sse" });
    expect(result.current.chat.messages).toHaveLength(2);
    act(() => watchers[1].emit({ messages: seed.page!.entries.map((entry) => entry.message), indexes: [40, 41], running: true }));
    await waitFor(() => expect(result.current.chat.streamingMessageId).toBe("rt:41"));
    // A source run anchor cannot survive the identity change or overwrite the
    // destination's new anchor when the closed watcher delivers late events.
    act(() => {
      watchers[1].options.onEvent({ type: "turn_opened", index: 42 });
      watchers[0].options.onEvent({ type: "agent_end" });
      watchers[0].options.onEvent({ type: "turn_opened", index: 0 });
      watchers[0].emit({ expired: true });
      watchers[1].emit({ running: true });
    });
    await waitFor(() => expect(result.current.chat.streamingMessageId).toBeNull());
    expect(watchers[1].closed).toBe(false);
    expect(watchers).toHaveLength(2);
  });

  it("does not let an older token response switch back from a published agent", async () => {
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    let releaseToken!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { releaseToken = resolve; }));
    const oldToken = watchers[0].options.getToken();
    responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_move", agentId: "agt_v2", fallback: null };
    responses["/api/threads/t1/token"] = {
      token: V2_BROWSER_SESSION, expiresAt: Date.now() + 900_000,
      url: "/api/threads/t1/runtime/w1", agentId: "agt_v2",
    };
    await act(async () => { await result.current.client.call("sendMessage", ["Continue", "cm_move"]); });
    await waitFor(() => expect(watchers).toHaveLength(2));
    await act(async () => {
      releaseToken(Response.json({ token: "abt_old", expiresAt: Date.now() + 900_000, url: "https://agents.test", agentId: "agt_1" }));
      await oldToken;
    });
    expect(watchers).toHaveLength(2);
    expect(watchers[1].closed).toBe(false);
    expect(watchers[1].options.agentId).toBe("agt_v2");
  });

  it("asks a pending input as the chat's question card and answers it through the route", async () => {
    const { result, callbacks } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    const input = { id: "in_1", kind: "question", message: "", detail: { questions: [{ question: "Which?", header: "Pick", options: [{ label: "A" }, { label: "B" }] }] } };
    act(() => watchers[0].emit({ messages: seed.page!.entries.map((entry) => entry.message), indexes: [0, 1], pendingInputs: [input] }));
    await waitFor(() => expect(callbacks.current.onStateUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
      pendingQuestion: expect.objectContaining({ questionId: "in_1" }),
    })));
    await act(async () => {
      await result.current.client.call("answerQuestion", ["in_1", { "Which?": "B" }]);
    });
    expect(fetchCalls.at(-1)).toMatchObject({
      url: "/api/threads/t1/inputs/in_1?workspaceId=w1",
      body: { action: "accept", content: { answers: { "Which?": "B" } } },
    });
    await act(async () => {
      await result.current.client.call("requestStop");
    });
    expect(fetchCalls.at(-1)).toMatchObject({ url: "/api/threads/t1/stop?workspaceId=w1", method: "POST" });
  });

  it("S6: Stop shows the server's pause error", async () => {
    const error = "camelAI stopped, but the goal couldn't be paused. Pause it from the goal bar.";
    responses["/api/threads/t1/stop"] = { error };
    statuses["/api/threads/t1/stop"] = 500;
    const { result } = mount();
    await act(async () => { await result.current.client.call("requestStop"); });
    expect(toastError).toHaveBeenCalledWith(error);
  });

  it("shows a refused first message as the turn's error until the thread has an agent", async () => {
    const refused = { ...seed, agentId: null, token: null, url: null, expiresAt: null, page: null, startError: { id: "rt-start:5", error: "LLM usage limit reached." } };
    const { callbacks } = mount(refused);
    await waitFor(() => expect(callbacks.current.onStateUpdate).toHaveBeenCalledWith(expect.objectContaining({
      lastError: expect.objectContaining({ id: "rt-start:5", error: "LLM usage limit reached." }),
    })));
    expect(watchers).toHaveLength(0);
  });

  it("matches a send with @-mentions to the message that carries the model's context for them", async () => {
    responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_m", agentId: "agt_1", fallback: null };
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    await act(async () => {
      await result.current.client.call("sendMessage", ["Check @sales-db", "cm_m"]);
    });
    const modelText = "<camelai system message>\n## Referenced connections\n- @sales-db\n</camelai system message>\n\nCheck @sales-db";
    act(() => watchers[0].emit({
      messages: [...seed.page!.entries.map((entry) => entry.message), { role: "user", content: [{ type: "text", text: modelText }], timestamp: Date.now() }],
      indexes: [0, 1, 2],
    }));
    await waitFor(() => expect(result.current.chat.messages.some((message) => message.id === "cm_m" && message.clientMessageId === "cm_m")).toBe(true));
  });

  it("matches by the echoed requestId, and keeps one entry for a retried send", async () => {
    responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_r", agentId: "agt_1", fallback: null };
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    await act(async () => {
      await result.current.client.call("sendMessage", ["hello", "cm_r"]);
      await result.current.client.call("sendMessage", ["hello", "cm_r"]);
    });
    act(() => watchers[0].emit({
      messages: [
        ...seed.page!.entries.map((entry) => entry.message),
        { role: "user", content: [{ type: "text", text: "something else entirely" }], requestId: "cm_r", timestamp: 1 },
        { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
      ],
      indexes: [0, 1, 2, 3],
    }));
    await waitFor(() => expect(result.current.chat.messages.some((message) => message.id === "cm_r" && message.clientMessageId === "cm_r")).toBe(true));
    expect(result.current.chat.messages.find((message) => message.id === "rt:3")?.clientMessageId).toBeUndefined();
  });

  it("never takes a message that names another send's request as this tab's", async () => {
    responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_mine", agentId: "agt_1", fallback: null };
    const { result } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    await act(async () => {
      await result.current.client.call("sendMessage", ["same words", "cm_mine"]);
    });
    act(() => watchers[0].emit({
      messages: [
        ...seed.page!.entries.map((entry) => entry.message),
        { role: "user", content: [{ type: "text", text: "same words" }], requestId: "cm_theirs", timestamp: Date.now() },
      ],
      indexes: [0, 1, 2],
    }));
    await waitFor(() => expect(result.current.chat.messages.some((message) => message.id === "cm_theirs" && message.clientMessageId === "cm_theirs")).toBe(true));
  });

  it("does not confirm delivery using an unrelated recent message without a request id", async () => {
    const { result, callbacks } = mount();
    responses["/api/threads/t1/messages"] = { status: "accepted" };
    await act(async () => { await result.current.client.call("sendMessage", ["go", "mine"]); });
    act(() => watchers[0].emit({
      messages: [...seed.page!.entries.map(entry => entry.message),
        { role: "user", content: "another user's question", timestamp: Date.now() },
        { role: "user", content: "a long time ago", timestamp: Date.now() },
        { role: "user", content: "go", timestamp: Date.now(), from: { id: "peer" } },
        { role: "user", content: "go", timestamp: Date.now(), source: { kind: "agent", agentId: "agt_2" } }],
      indexes: [0, 1, 2, 3, 4, 5], lastOutcome: { id: "mine", stopped: "aborted" },
    }));
    await waitFor(() => expect(result.current.chat.messages).toHaveLength(6));
    expect(result.current.chat.messages.map(message => message.id)).not.toContain("mine");
    expect(callbacks.current.onSendAborted).toHaveBeenCalledWith("mine", "go");
  });

  it("honors the send timeout and cancels outstanding requests when the conversation closes", async () => {
    const { result, unmount } = mount();
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn((_: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      const signal = init.signal!;
      signals.push(signal);
      signal?.addEventListener("abort", () => reject(signal.reason));
    })));
    vi.useFakeTimers();
    try {
      let slow!: Promise<unknown>;
      let closing!: Promise<unknown>;
      act(() => {
        slow = result.current.client.call("sendMessage", ["slow", "cm_slow"], { timeout: 15_000 }).catch(error => error);
        closing = result.current.client.call("sendMessage", ["leave", "cm_leave"], { timeout: 30_000 }).catch(error => error);
      });
      expect(signals[0]?.aborted).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(signals[0].aborted).toBe(true);
      expect(signals[1].aborted).toBe(false);
      unmount();
      expect(signals[1].aborted).toBe(true);
      expect(await slow).toMatchObject({ name: "TimeoutError" });
      expect(await closing).toMatchObject({ name: "AbortError" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not accept malformed success responses or retransmit an HTML access refusal", async () => {
    const { result } = mount();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ unexpected: true }))
      .mockResolvedValueOnce(new Response("Forbidden", { status: 403 }));
    await act(async () => {
      await expect(result.current.client.call("sendMessage", ["test", "id"])).rejects.toThrow();
      await expect(result.current.client.call("sendMessage", ["test", "id"])).resolves.toMatchObject({ status: "error" });
    });
    expect(result.current.chat.status).toBe("ready");
  });

  it("does not restart the submitted timer on a late acknowledgement of a completed turn", async () => {
    const { result, callbacks } = mount();
    let reply!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    let request!: Promise<unknown>;
    act(() => { request = result.current.client.call("sendMessage", ["done", "cm_done"]); });
    act(() => watchers[0].emit({
      messages: [], indexes: [], running: false, lastOutcome: { id: "cm_done" },
    }));
    await waitFor(() => expect(result.current.chat.messages).toHaveLength(0));
    expect(callbacks.current.onSendConfirmed).toHaveBeenCalledWith("cm_done");
    await act(async () => {
      reply(Response.json({ status: "accepted" }));
      await request;
    });
    expect(result.current.chat.status).toBe("ready");
  });

  it("turns a failed send into a transport failure, so Chat resends it under the same id", async () => {
    responses["/api/threads/t1/messages"] = { error: "socket hang up", retryable: true };
    statuses["/api/threads/t1/messages"] = 503;
    const { result } = mount();
    await expect(result.current.client.call("sendMessage", ["hi", "cm_fail"])).rejects.toThrow("socket hang up");
  });

  it("opens again once for reconnects asked together, and backs off while sends keep failing", async () => {
    responses["/api/threads/t1/messages"] = { error: "This node is shutting down; retry", retryable: true };
    statuses["/api/threads/t1/messages"] = 503;
    const { result, callbacks } = mount();
    await waitFor(() => expect(callbacks.current.onOpen).toHaveBeenCalledTimes(1));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Several failures at once (a queue of sends, a watcher's own reopen): one pending reopen.
      for (const id of ["cm_1", "cm_2"]) await expect(result.current.client.call("sendMessage", ["hi", id])).rejects.toThrow();
      result.current.client.reconnect();
      result.current.client.reconnect();
      result.current.client.reconnect();
      // Two sends failed in a row: 1 s doubled twice.
      await act(async () => { vi.advanceTimersByTime(3_999); });
      expect(callbacks.current.onOpen).toHaveBeenCalledTimes(1);
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(callbacks.current.onOpen).toHaveBeenCalledTimes(2);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(callbacks.current.onOpen).toHaveBeenCalledTimes(2);

      // An accepted send ends the backoff.
      statuses["/api/threads/t1/messages"] = 200;
      responses["/api/threads/t1/messages"] = { status: "accepted", requestId: "cm_3", agentId: "agt_1" };
      await result.current.client.call("sendMessage", ["hi", "cm_3"]);
      result.current.client.reconnect();
      await act(async () => { vi.advanceTimersByTime(1_000); });
      expect(callbacks.current.onOpen).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says why an answer was refused", async () => {
    const { result, callbacks } = mount();
    await waitFor(() => expect(watchers).toHaveLength(1));
    const input = { id: "in_9", kind: "question", message: "", detail: { questions: [{ question: "Q?", header: "", options: [{ label: "A" }] }] } };
    act(() => watchers[0].emit({ messages: seed.page!.entries.map((entry) => entry.message), indexes: [0, 1], pendingInputs: [input] }));
    responses["/api/threads/t1/inputs/in_9"] = { error: "Forbidden" };
    statuses["/api/threads/t1/inputs/in_9"] = 403;
    await waitFor(() => expect(callbacks.current.onStateUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
      pendingQuestion: expect.objectContaining({ questionId: "in_9" }),
    })));
    await act(async () => {
      await result.current.client.call("answerQuestion", ["in_9", { "Q?": "A" }]);
    });
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("Only the person who started this turn"));
  });

  it("opens the preview a set_preview result names while the page watches", async () => {
    const { result } = mountPreview();
    await waitFor(() => expect(watchers).toHaveLength(1));
    const base = seed.page!.entries.map((entry) => entry.message);
    act(() => watchers[0].emit({ messages: base, indexes: [0, 1] }));
    const target = { kind: "app", scriptName: "shop", isPublic: false };
    act(() => watchers[0].emit({
      messages: [...base, { role: "toolResult", toolCallId: "c1", toolName: "camel__set_preview", content: [], details: { success: true, target }, isError: false, timestamp: 9 }],
      indexes: [0, 1, 2],
    }));
    await waitFor(() => expect(result.current.preview).toMatchObject({
      tabs: [target],
      activeTabId: expect.any(String),
    }));
  });

  it("opens what a notebook run or a deploy previewed, as the DO path did", async () => {
    const { result } = mountPreview();
    await waitFor(() => expect(watchers).toHaveLength(1));
    const base = seed.page!.entries.map((entry) => entry.message);
    act(() => watchers[0].emit({ messages: base, indexes: [0, 1] }));
    const notebook = { kind: "file", source: "project", workspaceId: "w1", project: "sales", path: "analysis.ipynb", contentType: "application/x-ipynb+json" };
    act(() => watchers[0].emit({
      messages: [...base, { role: "toolResult", toolCallId: "n1", toolName: "camel__run_notebook", content: [], isError: false, timestamp: 9,
        details: { ok: true, preview: { success: true, target: notebook }, message: "Executed and previewed analysis.ipynb" } }],
      indexes: [0, 1, 2],
    }));
    await waitFor(() => expect(result.current.preview).toMatchObject({ tabs: [notebook] }));
    const app = { kind: "app", scriptName: "shop", isPublic: false };
    act(() => watchers[0].emit({
      messages: [...watchers[0].state.messages, { role: "toolResult", toolCallId: "d1", toolName: "camel__deploy_project", content: [], isError: false, timestamp: 10,
        details: { success: true, url: "https://shop.test", preview: { success: true, target: app } } }],
      indexes: [0, 1, 2, 3],
    }));
    await waitFor(() => expect(result.current.preview).toMatchObject({
      tabs: [notebook, app],
      activeTabId: "app:shop",
    }));
  });

  it("picks up previews set from inside js_exec when the run ends, from the thread's saved preview", async () => {
    const app = { kind: "app", scriptName: "dash", isPublic: true };
    responses["/api/threads/t1/preview"] = { preview: { tabs: [app], activeTabId: "app:dash" }, previewVersion: 3 };
    const { result } = mountPreview();
    await waitFor(() => expect(watchers).toHaveLength(1));
    const base = seed.page!.entries.map((entry) => entry.message);
    act(() => watchers[0].emit({ messages: base, indexes: [0, 1], running: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // A js_exec call deployed from code: its result names no preview.
    act(() => watchers[0].emit({
      messages: [...base, { role: "toolResult", toolCallId: "j1", toolName: "js_exec", content: [{ type: "text", text: "done" }], isError: false, timestamp: 9 }],
      indexes: [0, 1, 2],
      running: false,
    }));
    await waitFor(() => expect(result.current.preview).toMatchObject({
      tabs: [app],
      activeTabId: "app:dash",
    }));
    expect(fetchCalls.some((call) => call.url.startsWith("/api/threads/t1/preview") && call.method === "GET")).toBe(true);
  });

  it("opens a preview target reported by a completed nested call inside codemode immediately", async () => {
    const file = { kind: "file", source: "project", workspaceId: "w1", project: "shop", path: "app/routes/home.tsx" };
    const { result } = mountPreview();
    await waitFor(() => expect(watchers).toHaveLength(1));
    const base = seed.page!.entries.map((entry) => entry.message);
    act(() => watchers[0].emit({
      messages: [
        ...base,
        {
          role: "toolResult",
          toolCallId: "cm_1",
          toolName: "codemode",
          content: [{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\nok" }],
          isError: false,
          timestamp: 9,
          details: {
            nestedCalls: [
              {
                id: "sub_err",
                seq: 1,
                name: "camel__set_preview",
                args: { path: "broken.tsx" },
                status: "done",
                isError: true,
                text: JSON.stringify({ target: { kind: "file", source: "workspace", workspaceId: "w1", path: "broken.tsx" } }),
                createdAt: 5,
                finishedAt: 6,
              },
              {
                id: "sub_ok",
                seq: 2,
                name: "camel__set_preview",
                args: { location: "project", project: "shop", path: "app/routes/home.tsx" },
                status: "done",
                text: JSON.stringify({ target: file }),
                createdAt: 7,
                finishedAt: 8,
              },
            ],
          },
        },
      ],
      indexes: [0, 1, 2],
    }));
    await waitFor(() => expect(result.current.preview).toMatchObject({
      tabs: [file],
      activeTabId: "file:w1:project:shop:app/routes/home.tsx",
    }));
  });

  it("does not reopen previews from an older page of history (Load earlier messages)", async () => {
    const pdf = { kind: "file", source: "workspace", workspaceId: "w1", path: "report.pdf" };
    const { callbacks, result } = mountPreview({ ...seed, page: { entries: seed.page!.entries.map((entry) => ({ ...entry, index: entry.index + 10 })), next: 10 } });
    await waitFor(() => expect(watchers).toHaveLength(1));
    const base = seed.page!.entries.map((entry) => entry.message);
    act(() => watchers[0].emit({ messages: base, indexes: [10, 11], hasOlder: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    callbacks.current.onStateUpdate.mockClear();
    const older = {
      role: "toolResult", toolCallId: "cm_old", toolName: "codemode", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1,
      details: { nestedCalls: [{ id: "n", seq: 1, name: "camel__set_preview", args: {}, status: "done", text: JSON.stringify({ target: pdf }), createdAt: 1 }] },
    };
    act(() => watchers[0].emit({ messages: [{ role: "user", content: [{ type: "text", text: "old" }], timestamp: 0 }, older, ...base], indexes: [3, 4, 10, 11], hasOlder: false }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(callbacks.current.onPreviewOpen).not.toHaveBeenCalled();
    expect(result.current.preview.tabs).not.toContainEqual(pdf);
  });

  describe("a run whose end the watcher missed", () => {
    const reply = { role: "assistant", content: [{ type: "text", text: "pong" }], stopReason: "stop", timestamp: 4 };
    const prompt = { role: "user", content: [{ type: "text", text: "ping" }], timestamp: 3 };
    const setVisibility = (state: "visible" | "hidden") => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    afterEach(() => setVisibility("visible"));

    it("keeps the v2 cursor across long retry backoff, but replaces a stopped watcher", async () => {
      vi.useFakeTimers();
      try {
        responses["/api/threads/t1/token"] = { ...seed, token: V2_BROWSER_SESSION };
        const { result } = mount({ ...seed, token: V2_BROWSER_SESSION });
        const partial = { ...reply, streamRunId: "a", streamStep: "a:1" };
        act(() => watchers[0].emit({ messages: [prompt], indexes: [2], partial, running: true }));
        const disconnect = (status: number) => act(() => {
          watchers[0].options.onError(Object.assign(new Error("events"), { status }));
          watchers[0].emit({ connected: false });
        });
        for (let attempt = 0; attempt < 3; attempt++) {
          disconnect(503);
          await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
          expect(watchers).toHaveLength(1);
          expect(watchers[0].closed).toBe(false);
          expect(result.current.reconnecting).toBe(true);
        }
        disconnect(403);
        await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
        expect(watchers[0].closed).toBe(true);
        expect(watchers).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not mount an empty v2 response if the first delta is delayed", async () => {
      const { result } = mount({ ...seed, token: V2_BROWSER_SESSION });
      const step = { ...reply, streamRunId: "a", streamStep: "a:1" };
      act(() => watchers[0].emit({ messages: [prompt], indexes: [2], partial: { ...step, content: [] }, running: true }));
      await waitFor(() => expect(result.current.chat.status).toBe("submitted"));
      expect(result.current.chat.messages).toHaveLength(1);
      act(() => watchers[0].emit({ partial: step }));
      await waitFor(() => expect(result.current.chat.streamingMessageId).toBe("rt:3"));
    });

    it("leaves a hidden v2 partial on its original resumable cursor when the tab wakes", async () => {
      vi.useFakeTimers();
      try {
        responses["/api/threads/t1/token"] = { ...seed, token: V2_BROWSER_SESSION };
        const { result } = mount({ ...seed, token: V2_BROWSER_SESSION });
        const partial = { ...reply, streamRunId: "a", streamStep: "a:1" };
        act(() => watchers[0].emit({ messages: [prompt], indexes: [2], partial, running: true }));
        await act(async () => { await vi.advanceTimersByTimeAsync(10); });
        act(() => setVisibility("hidden"));
        act(() => watchers[0].emit({ connected: false }));
        await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
        await act(async () => setVisibility("visible"));
        expect(watchers).toHaveLength(1);
        expect(watchers[0].closed).toBe(false);
        expect(result.current.chat.streamingMessageId).toBe("rt:3");
      } finally {
        vi.useRealTimers();
      }
    });

    it("says so in a visible page, reading nothing", async () => {
      mount();
      await waitFor(() => expect(watchers).toHaveLength(1));
      const base = seed.page!.entries.map((entry) => entry.message);
      act(() => watchers[0].emit({ messages: base, indexes: [0, 1], running: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      // The run ends, and the watcher never delivered its messages.
      act(() => watchers[0].emit({ messages: base, indexes: [0, 1], running: false }));
      await waitFor(() => expect(missedReply).toHaveBeenCalledWith("t1", expect.objectContaining({ reason: "run_ended", knownMaxIndex: 1, viewMaxIndex: 1 })), { timeout: 5_000 });
      expect(fetchCalls.some((call) => call.url.includes("/history"))).toBe(false);
    }, 10_000);

    it("says nothing for a hidden page, whose watcher pauses, and does not watch again meanwhile", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        responses["/api/threads/t1/token"] = { token: "abt_reopen", expiresAt: Date.now() + 900_000, url: "https://agents.test", agentId: "agt_1" };
        const { result } = mount();
        await waitFor(() => expect(watchers).toHaveLength(1));
        const base = seed.page!.entries.map((entry) => entry.message);
        act(() => watchers[0].emit({ messages: base, indexes: [0, 1], running: true }));
        act(() => setVisibility("hidden"));
        act(() => watchers[0].emit({ messages: base, indexes: [0, 1], running: false, connected: false }));
        await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
        expect(missedReply).not.toHaveBeenCalled();
        expect(watchers).toHaveLength(1);
        await act(async () => setVisibility("visible"));
        expect(watchers).toHaveLength(2);
        expect(watchers[0].closed).toBe(true);
        expect(watchers[1].options.token).toBe("abt_reopen");
        act(() => watchers[1].emit({ connected: false, loaded: false }));
        await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
        expect(result.current.reconnecting).toBe(false);
        expect(result.current.chat.messages.map(message => message.id)).toEqual(["rt:0", "rt:1"]);
      } finally {
        vi.useRealTimers();
      }
    }, 10_000);

    it("reads nothing when the run's messages arrived", async () => {
      const { result } = mount();
      await waitFor(() => expect(watchers).toHaveLength(1));
      const base = seed.page!.entries.map((entry) => entry.message);
      act(() => watchers[0].emit({ messages: base, indexes: [0, 1], running: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      act(() => watchers[0].emit({ messages: [...base, prompt, reply], indexes: [0, 1, 2, 3], running: false }));
      await waitFor(() => expect(result.current.chat.messages.map((message) => message.id)).toContain("rt:3"));
      await new Promise((resolve) => setTimeout(resolve, 3_200));
      expect(missedReply).not.toHaveBeenCalled();
      expect(fetchCalls.some((call) => call.url.includes("/history"))).toBe(false);
    }, 10_000);

    it("reports when a watcher first connects", async () => {
      mount();
      await waitFor(() => expect(watchers).toHaveLength(1));
      act(() => watchers[0].emit({ connected: true }));
      act(() => watchers[0].emit({ connected: true, running: true }));
      expect(watchLifecycle).toHaveBeenCalledTimes(1);
      expect(watchLifecycle).toHaveBeenCalledWith("t1", "open", expect.objectContaining({ agentId: "agt_1", generation: 1 }));
    });
  });

  describe("older history", () => {
    const tool = (index: number) => ({ index, message: { role: "toolResult", toolCallId: `c${index}`, toolName: "web_search", content: [], isError: false, timestamp: index } });
    const user = (index: number) => ({ index, message: { role: "user", content: [{ type: "text", text: "earlier" }], timestamp: index } });
    // Pages from newest to oldest: two pages of tool results, then one with the prompt.
    function pagedWatcher(watcher: (typeof watchers)[number], pages: Array<Array<{ index: number; message: unknown }>>) {
      watcher.loadOlder.mockImplementation(async () => {
        const page = pages.shift();
        if (!page) return false;
        const entries = [...page, ...watcher.state.indexes.map((index, position) => ({ index, message: watcher.state.messages[position] }))];
        watcher.emit({ messages: entries.map((entry) => entry.message), indexes: entries.map((entry) => entry.index), hasOlder: pages.length > 0 });
        return true;
      });
    }

    it("reads back past pages of tool calls to the prompt on one click", async () => {
      const { result } = mount({ ...seed, page: { entries: [user(200), tool(201)], next: 200 } });
      await waitFor(() => expect(watchers).toHaveLength(1));
      act(() => watchers[0].emit({ messages: [user(200).message, tool(201).message], indexes: [200, 201], hasOlder: true }));
      pagedWatcher(watchers[0], [[tool(150), tool(151)], [tool(100)], [user(50), tool(51)], [user(0)]]);
      await act(async () => { await expect(result.current.loadOlder()).resolves.toBe(true); });
      expect(watchers[0].loadOlder).toHaveBeenCalledTimes(3);
      expect(watchers[0].state.indexes[0]).toBe(50);
    });

    it("reads back to the prompt by itself when the newest page is all tool calls", async () => {
      mount({ ...seed, page: { entries: [tool(150), tool(151)], next: 150 } });
      await waitFor(() => expect(watchers).toHaveLength(1));
      pagedWatcher(watchers[0], [[tool(100)], [user(50), tool(51)]]);
      act(() => watchers[0].emit({ messages: [tool(150).message, tool(151).message], indexes: [150, 151], hasOlder: true }));
      await waitFor(() => expect(watchers[0].loadOlder).toHaveBeenCalledTimes(2));
      expect(watchers[0].state.indexes[0]).toBe(50);
    });

    it("stops at the page cap when no prompt turns up", async () => {
      const { result } = mount();
      await waitFor(() => expect(watchers).toHaveLength(1));
      act(() => watchers[0].emit({ messages: [user(500).message], indexes: [500], hasOlder: true }));
      pagedWatcher(watchers[0], Array.from({ length: 20 }, (_, n) => [tool(400 - n)]));
      await act(async () => { await result.current.loadOlder(); });
      expect(watchers[0].loadOlder).toHaveBeenCalledTimes(MAX_OLDER_PAGES_PER_LOAD);
    });

    it("says so, rather than doing nothing, before the watcher has read history", async () => {
      const { result } = mount({ ...seed, page: { entries: [user(150)], next: 150 } });
      await waitFor(() => expect(watchers).toHaveLength(1));
      watchers[0].state.loaded = false;
      await expect(result.current.loadOlder()).rejects.toThrow("still loading");
      expect(watchers[0].loadOlder).not.toHaveBeenCalled();
    });
  });

  it("olderPageHasPrompt looks only at messages older than the previous oldest", () => {
    expect(olderPageHasPrompt([{ role: "toolResult" }, { role: "user" }], [10, 20], 20)).toBe(false);
    expect(olderPageHasPrompt([{ role: "user" }, { role: "user" }], [10, 20], 20)).toBe(true);
    expect(olderPageHasPrompt([{ role: "user" }], [10], undefined)).toBe(true);
  });
});
