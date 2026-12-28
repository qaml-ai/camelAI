import { afterEach, describe, expect, it, vi } from "vitest";
import { v2Fetch } from "../src/agent-runtime/runtime-v2";
import { readV2Thread } from "../src/agent-runtime/v2-thread-read";
import { watchAgent } from "@camelai/run/watch";
import type { ChatEnv } from "../src/chat-thread/types";

const env = { AGENT_RUNTIME_V2_API_TOKEN: "captured-server-key" } as ChatEnv;
const agentId = "agt_thread";
const request = (read: string) => new Request(`https://app.test/threads/123/${read}`);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("uses Workers-compatible manual redirects and never repeats the request at the redirect target", async () => {
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.redirect("https://other.test/", 307));
  await expect(v2Fetch(env, "/agents/test")).rejects.toMatchObject({ status: 502, code: "v2_runtime_redirect" });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith("https://run.camelai.com/v2/agents/test", expect.objectContaining({
    redirect: "manual",
  }));
});

it("projects v2 messages and hides the upstream agent's configuration", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer captured-server-key");
    return String(input).includes("/history?") ? Response.json({
      messages: [{ seq: 9, role: "user", createdAt: 123, content: { text: "Hello", meta: { requestId: "client-123" } } }],
      nextBefore: 9,
    }) : Response.json({ activeRunId: "run_abc", mcpServers: [{ headers: { Authorization: "private" } }] });
  });
  const history = await readV2Thread(env, agentId, "viewer", "history", request("history"));
  expect(await history.json()).toEqual({
    entries: [{ index: 9, message: { role: "user", content: "Hello", timestamp: 123, requestId: "client-123" } }],
    next: 9,
  });
  const state = await readV2Thread(env, agentId, "viewer", "state", request("state"));
  expect(await state.json()).toEqual({ requests: [{ method: "prompt", state: "running", began: true }] });
});

it("delivers a tool snapshot and a text delta while the run is still active", async () => {
  const pending = new ReadableStream<Uint8Array>({
    start(controller) {
      const event = (seq: number, type: string, data: object) =>
        `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type, runId: "run_abc", createdAt: 123, data })}\n\n`;
      controller.enqueue(new TextEncoder().encode(
        event(2, "tool_call_start", { callId: "call_abc", name: "camel__list_projects" }) +
        event(3, "text_delta", { delta: "Working", step: 2 }),
      ));
    },
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const query = new URL(String(input)).searchParams;
    if (query.get("after") === "latest") return Response.json({ nextAfter: 1 });
    expect(query.get("after")).toBe("1");
    expect(query.get("follow")).toBe("1");
    return new Response(pending, { headers: { "content-type": "text/event-stream" } });
  });
  const response = await readV2Thread(env, agentId, "viewer", "events", request("events"));
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  try {
    const read = async () => decoder.decode((await reader.read()).value);
    expect(await read()).toContain("event: ready");
    expect(await read()).toContain("id: 1");
    expect(await read()).toContain('id: 2\ndata: {"type":"snapshot","turn":{"start":null,"messages":[],"partial":null}}');
    const text = await read();
    expect(text).toContain('"type":"message_start"');
    expect(text).toContain('"delta":"Working"');
  } finally {
    await reader.cancel();
  }
});

it("reads a run as running from its latest run's status when the agent's activeRunId is empty", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ activeRunId: null, lastRun: { id: "run_abc", status: "running" } }));
  const state = await readV2Thread(env, agentId, "viewer", "state", request("state"));
  expect(await state.json()).toEqual({ requests: [{ method: "prompt", state: "running", began: true }] });
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ activeRunId: null, lastRun: { id: "run_abc", status: "completed" } }));
  const idle = await readV2Thread(env, agentId, "viewer", "state", request("state"));
  expect(await idle.json()).toEqual({ requests: [] });
});

describe("v2 browser long polls", () => {
  const poll = (cursor: number | null = 10, wait = "25", signal?: AbortSignal) => new Request(
    `https://app.test/threads/123/events?poll=1&wait=${wait}`,
    { headers: cursor === null ? {} : { "Last-Event-ID": String(cursor) }, signal },
  );
  const event = (seq: number, type = "run_started", data: object = {}) =>
    ({ seq, type, runId: "run_abc", createdAt: 123, data });
  const wire = (value: ReturnType<typeof event>) =>
    `id: ${value.seq}\nevent: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;

  it.each(["run_cancelled", "run_failed"])("projects a %s cancellation under the sender's client id", async type => {
    const error = { code: "cancelled", message: "Run stopped before Pi accepted the prompt" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async url => String(url).includes("/runs/")
      ? Response.json({ id: "run_abc", idempotencyKey: "client-123", error })
      : Response.json({ events: [event(11, type)], nextAfter: 11 }));
    const result = await readV2Thread(env, agentId, "viewer", "events", poll(10, "0"));
    expect(await result.json()).toMatchObject({ events: [
      { data: { type: "snapshot" } },
      { data: { type: "response", id: "client-123", outcome: { stopped: "aborted" } } },
    ] });
  });

  function fixture(records: ReturnType<typeof event>[] = [], onSubscribe?: () => void, readCancellation?: Error) {
    let current!: { push: (text: string) => void; cancelled: ReturnType<typeof vi.fn> };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const query = new URL(String(input)).searchParams;
      if (query.get("after") === "latest") return Response.json({ nextAfter: records.at(-1)?.seq ?? 0 });
      const after = Number(query.get("after"));
      if (query.has("follow")) {
        onSubscribe?.();
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const cancelled = vi.fn();
        const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel: cancelled });
        if (readCancellation) init?.signal?.addEventListener("abort", () => controller.error(readCancellation), { once: true });
        current = { push: (text) => controller.enqueue(new TextEncoder().encode(text)), cancelled };
        current.push(": connected\n\n" + records.filter((item) => item.seq > after).map(wire).join(""));
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      const events = records.filter((item) => item.seq > after);
      return Response.json({ events, nextAfter: events.at(-1)?.seq ?? after });
    });
    return {
      fetcher, records, source: () => current,
      emit(value: ReturnType<typeof event>) { records.push(value); current.push(wire(value)); },
    };
  }

  it("uses the Workers runtime for the event subscription fixtures", () => {
    expect(typeof WebSocketPair).toBe("function");
  });

  it.each(["0", "5"])("orders and deduplicates a native page before expanding its deltas (wait=%s)", async wait => {
    const delta = (seq: number, text: string) => event(seq, "text_delta", { step: 1, delta: text });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      events: [delta(10, "already seen"), delta(13, "ha"), delta(11, "ha"), event(12, "usage_updated"), delta(11, "ha")],
      nextAfter: 13,
    }));
    const response = await readV2Thread(env, agentId, "viewer", "events", poll(10, wait));
    expect(await response.json()).toMatchObject({
      cursor: 13,
      events: [
        { id: "11", data: { event: { type: "message_start", message: { streamRunId: "run_abc" } } } },
        { id: "11", data: { event: { assistantMessageEvent: { delta: "ha" } } } },
        { id: "13", data: { event: { assistantMessageEvent: { delta: "ha" } } } },
      ],
    });
  });

  it("holds an empty poll through heartbeats, with no repeated native requests, and cancels at 25 seconds", async () => {
    vi.useFakeTimers();
    const f = fixture();
    let settled = false;
    const pending = readV2Thread(env, agentId, "viewer", "events", poll(10, "1000")).then((value) => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(10_000);
    f.source().push(": heartbeat\n\n");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe(false);
    expect(f.fetcher).toHaveBeenCalledTimes(2); // One canonical page and one subscription, no timer-driven native reads.
    expect(new URL(String(f.fetcher.mock.calls[1][0])).search).toBe("?after=10&follow=1");
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ cursor: 10, events: [] });
    expect(f.source().cancelled).toHaveBeenCalledTimes(1);
    expect(f.fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });

  it("returns the idle deadline response when upstream cancellation rejects read with a platform Error", async () => {
    vi.useFakeTimers();
    const f = fixture([], undefined, new Error("Reader cancelled"));
    const pending = readV2Thread(env, agentId, "viewer", "events", poll());
    // Fetch response bodies may reject reads with a platform Error, rather
    // than the AbortSignal reason or a DOMException named AbortError.
    const result = pending.then(value => ({ response: value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(25_000);
    expect(await result).not.toHaveProperty("error");
    expect(await ((await result) as { response: Response }).response.json()).toEqual({ cursor: 10, events: [] });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("also bounds repeated empty polls at cursor zero, which the SDK omits from Last-Event-ID", async () => {
    vi.useFakeTimers();
    const f = fixture();
    for (let index = 0; index < 2; index++) {
      let settled = false;
      const pending = readV2Thread(env, agentId, "viewer", "events", poll(null)).then((value) => { settled = true; return value; });
      await vi.advanceTimersByTimeAsync(24_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await (await pending).json()).toEqual({ cursor: 0, events: [{ id: "", data: { type: "snapshot" } }] });
      expect(f.source().cancelled).toHaveBeenCalledTimes(1);
    }
    expect(f.fetcher).toHaveBeenCalledTimes(6); // Initial head, canonical page and subscription per 25-second poll.
  });

  it("wakes an idle poll on run admission without waiting for the deadline or making a status request", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const pending = readV2Thread(env, agentId, "viewer", "events", poll());
    await vi.advanceTimersByTimeAsync(12_000);
    f.emit(event(11));
    expect(await (await pending).json()).toEqual({ cursor: 11, events: [{ id: "11", data: { type: "snapshot", turn: { start: null, messages: [], partial: null } } }] });
    expect(f.fetcher).toHaveBeenCalledTimes(3); // Initial page, subscription, then one canonical page on wake.
    expect(f.fetcher.mock.calls.every(([url]) => !String(url).includes("/runs/"))).toBe(true);
    expect(f.source().cancelled).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves canonical-page batching across the subscribe race and repeated normal events", async () => {
    const records: ReturnType<typeof event>[] = [];
    const f = fixture(records, () => records.push(
      event(11, "text_delta", { delta: "Work", step: 2 }),
      event(12, "text_delta", { delta: "ing", step: 2 }),
      event(13, "tool_call_start", { callId: "call_abc" }),
    ));
    const first = await readV2Thread(env, agentId, "viewer", "events", poll());
    const body = await first.json() as { cursor: number; events: Array<{ id: string; data: { event?: { type: string } } }> };
    expect(body.cursor).toBe(13);
    expect(body.events.map((item) => item.id)).toEqual(["11", "11", "12", "13"]);
    expect(body.events.filter((item) => item.data.event?.type === "message_start")).toHaveLength(1);
    records.push(event(14));
    const second = await readV2Thread(env, agentId, "viewer", "events", poll(13));
    expect(await second.json()).toEqual({ cursor: 14, events: [{ id: "14", data: { type: "snapshot", turn: { start: null, messages: [], partial: null } } }] });
    expect(f.fetcher).toHaveBeenCalledTimes(4); // The second poll keeps the original immediate-page fast path.
    expect(f.source().cancelled).toHaveBeenCalledTimes(1);
  });

  it("advances past unprojected events and split frames without treating a heartbeat as progress", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const pending = readV2Thread(env, agentId, "viewer", "events", poll());
    await vi.advanceTimersByTimeAsync(1);
    const ignored = event(11, "usage_updated");
    f.records.push(ignored);
    const packet = wire(ignored);
    f.source().push(packet.slice(0, 20));
    await vi.advanceTimersByTimeAsync(1);
    f.source().push(packet.slice(20) + ": heartbeat\n\n");
    await vi.advanceTimersByTimeAsync(24_998);
    expect(await (await pending).json()).toEqual({ cursor: 11, events: [] });
    expect(f.fetcher).toHaveBeenCalledTimes(3);
  });

  it("cancels a waiting subscription and rejects when the browser aborts", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const controller = new AbortController();
    const pending = readV2Thread(env, agentId, "viewer", "events", poll(10, "25", controller.signal));
    const rejected = expect(pending).rejects.toThrow("Browser left");
    await vi.advanceTimersByTimeAsync(1);
    controller.abort(new Error("Browser left"));
    await rejected;
    expect(f.source().cancelled).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("bounds opening the subscription without empty success (platform error: %s)", async (platformError) => {
    vi.useFakeTimers();
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      if (!new URL(String(_url)).searchParams.has("follow")) return Promise.resolve(Response.json({ events: [], nextAfter: 10 }));
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(platformError ? new Error("Request cancelled") : signal.reason), { once: true });
      });
    });
    const pending = readV2Thread(env, agentId, "viewer", "events", poll());
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await pending).status).toBe(502);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("bounds terminal-run lookup without acknowledging a cursor (platform error: %s)", async (platformError) => {
    vi.useFakeTimers();
    const f = fixture();
    const original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation((url, init) => String(url).includes("/runs/")
      ? new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(platformError ? new Error("Request cancelled") : signal.reason), { once: true });
      }) : original(url, init));
    const pending = readV2Thread(env, agentId, "viewer", "events", poll());
    await vi.advanceTimersByTimeAsync(1);
    f.emit(event(11, "run_completed"));
    await vi.advanceTimersByTimeAsync(24_999);
    const response = await pending;
    expect(response.status).toBe(502);
    expect(await response.json()).not.toHaveProperty("cursor");
    expect(f.source().cancelled).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps wait=0 as one immediate page and refuses invalid waits and unsafe cursors", async () => {
    const f = fixture();
    const response = await readV2Thread(env, agentId, "viewer", "events", poll(10, "0"));
    expect(await response.json()).toEqual({ cursor: 10, events: [] });
    expect(new URL(String(f.fetcher.mock.calls[0][0])).search).toBe("?after=10");
    for (const wait of ["-1", "NaN", "Infinity"]) {
      expect((await readV2Thread(env, agentId, "viewer", "events", poll(10, wait))).status).toBe(400);
    }
    expect((await readV2Thread(env, agentId, "viewer", "events", poll(Number.MAX_SAFE_INTEGER + 1))).status).toBe(400);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });

  it("fails on a prematurely ended subscription and invalid native sequence", async () => {
    const empty = new Response("", { headers: { "content-type": "text/event-stream" } });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => new URL(String(url)).searchParams.has("follow")
      ? empty : Response.json({ events: [], nextAfter: 10 }));
    await expect(readV2Thread(env, agentId, "viewer", "events", poll())).rejects.toThrow("ended before the poll completed");
    vi.useFakeTimers();
    const f = fixture();
    const pending = readV2Thread(env, agentId, "viewer", "events", poll());
    const rejected = expect(pending).rejects.toThrow("Invalid v2 event sequence");
    await vi.advanceTimersByTimeAsync(1);
    f.emit(event(1.5));
    await rejected;
    expect(f.source().cancelled).toHaveBeenCalledTimes(1);
  });
});

describe("v2 input_required and input_resolved event projection", () => {
  const runRecord = {
    id: "run_abc",
    actor: "viewer",
    idempotencyKey: "req_123",
    status: "input_required",
    inputs: [],
    startedAt: 1_700_000_000_000,
    error: null,
  };

  function streamFixture(events: Array<{ seq: number; type: string; data: Record<string, unknown> }>) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const payload = events
          .map(({ seq, type, data }) =>
            `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type, runId: "run_abc", createdAt: 123, data })}\n\n`,
          )
          .join("");
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/runs/run_abc")) return Response.json(runRecord);
      if (url.searchParams.get("after") === "latest") return Response.json({ nextAfter: 1 });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
  }

  async function readAllSseFrames(response: Response): Promise<Array<Record<string, unknown>>> {
    const text = await response.text();
    const frames: Array<Record<string, unknown>> = [];
    for (const block of text.split("\n\n")) {
      const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) continue;
      const parsed = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
      if (Object.keys(parsed).length > 0) frames.push(parsed);
    }
    return frames;
  }

  it("projects flat camelrun-v2 input_required payloads on SSE stream without crashing", async () => {
    streamFixture([
      {
        seq: 2,
        type: "input_required",
        data: {
          inputId: "inp_flat_1",
          toolCallId: "call_delete_1",
          kind: "approval",
          prompt: { message: 'Delete app "demo"?' },
          expiresAt: 1_795_000_000_000,
        },
      },
      {
        seq: 3,
        type: "input_resolved",
        data: { inputId: "inp_flat_1", status: "approved" },
      },
    ]);

    const response = await readV2Thread(env, agentId, "viewer", "events", request("events"));
    const frames = await readAllSseFrames(response);
    expect(frames).toContainEqual({
      type: "event",
      event: {
        type: "input_required",
        input: {
          id: "inp_flat_1",
          agent: agentId,
          requestId: "req_123",
          toolCallId: "call_delete_1",
          kind: "approval",
          message: 'Delete app "demo"?',
          state: "pending",
          detail: {},
          responders: { audience: ["viewer"] },
          createdAt: 1_700_000_000_000,
          expiresAt: 1_795_000_000_000,
        },
      },
    });
    expect(frames).toContainEqual({
      type: "response",
      id: "req_123",
      outcome: { stopped: "input_required" },
    });
    expect(frames).toContainEqual({
      type: "event",
      event: { type: "input_resolved", id: "inp_flat_1", state: "approved" },
    });
  });

  it("does not expose another actor’s input on a resumed stream", async () => {
    streamFixture([{
      seq: 2, type: "input_required",
      data: { inputId: "private_input", toolCallId: "private_call", kind: "approval", prompt: { message: "private question" } },
    }]);
    const resumed = new Request(request("events"), { headers: { "Last-Event-ID": "1" } });
    const response = await readV2Thread(env, agentId, "someone_else", "events", resumed);
    const frames = await readAllSseFrames(response);
    expect(frames).toEqual([{ type: "snapshot" }, { type: "response", id: "req_123", outcome: { stopped: "input_required" } }]);
    expect(JSON.stringify(frames)).not.toContain("private");
  });

  it("projects nested event.data.input payloads and question options", async () => {
    streamFixture([
      {
        seq: 2,
        type: "input_required",
        data: {
          input: {
            id: "inp_nested_1",
            toolCallId: "call_q_1",
            kind: "question",
            status: "pending",
            prompt: { question: "Pick a region", options: ["us-east", "eu-west"] },
            expiresAt: 1_795_000_000_123,
          },
        },
      },
      {
        seq: 3,
        type: "input_resolved",
        data: { id: "inp_nested_1", status: "answered" },
      },
    ]);

    const response = await readV2Thread(env, agentId, "viewer", "events", request("events"));
    const frames = await readAllSseFrames(response);
    expect(frames).toContainEqual({
      type: "event",
      event: {
        type: "input_required",
        input: expect.objectContaining({
          id: "inp_nested_1",
          kind: "question",
          message: "Pick a region",
          detail: {
            questions: [
              {
                question: "Pick a region",
                options: [
                  { label: "us-east", description: "" },
                  { label: "eu-west", description: "" },
                ],
                allowOther: true,
              },
            ],
          },
        }),
      },
    });
    expect(frames).toContainEqual({
      type: "event",
      event: { type: "input_resolved", id: "inp_nested_1", state: "answered" },
    });
  });

  it("skips missing or malformed input_required payloads without crashing the SSE stream", async () => {
    streamFixture([
      { seq: 2, type: "input_required", data: {} },
      { seq: 3, type: "input_required", data: { input: null } },
      { seq: 4, type: "input_required", data: { inputId: "inp_no_prompt", kind: "approval" } },
      { seq: 5, type: "input_required", data: { inputId: "inp_bad_prompt", prompt: "not-an-object" } },
    ]);

    const response = await readV2Thread(env, agentId, "viewer", "events", request("events"));
    const frames = await readAllSseFrames(response);
    // Stream completed cleanly: emitted snapshot + response frames, skipped invalid input_required events.
    expect(frames.filter((frame) => frame.type === "event")).toEqual([]);
    expect(frames.filter((frame) => frame.type === "response")).toHaveLength(4);
  });

  it("skips malformed pending inputs when reading /inputs", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      runs: [
        {
          ...runRecord,
          inputs: [
            { id: "inp_missing_prompt", status: "pending" },
            {
              inputId: "inp_valid_flat",
              toolCallId: "call_1",
              kind: "approval",
              status: "pending",
              prompt: { message: "Confirm?" },
              expiresAt: 1_795_000_000_000,
            },
          ],
        },
      ],
    }));

    const response = await readV2Thread(env, agentId, "viewer", "inputs", request("inputs"));
    const inputs = await response.json() as Array<{ id: string; message: string }>;
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ id: "inp_valid_flat", message: "Confirm?" });
  });
});

it("keeps the browser watcher's run running across tool calls while its reads are pending (runtime_view_missed_reply)", async () => {
  // The camelRun side: a run that is running, then a tool call's end and the next call's start, as one chunk.
  const event = (seq: number, type: string, data: object = {}) =>
    `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ seq, type, runId: "run_abc", createdAt: 123, data })}\n\n`;
  let push!: (text: string) => void;
  const upstream = new ReadableStream<Uint8Array>({ start(controller) { push = (text) => controller.enqueue(new TextEncoder().encode(text)); } });
  // Reads made for the tool-call frames are held open, as a slow read is in production.
  const held: Array<() => void> = [];
  let readsAfterTools = 0;
  let toolsSent = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.get("after") === "latest") return Response.json({ nextAfter: 1 });
    if (url.searchParams.has("follow")) return new Response(upstream, { headers: { "content-type": "text/event-stream" } });
    const body = url.pathname.endsWith("/history")
      ? { messages: [{ seq: 1, role: "user", createdAt: 1, content: { text: "Hello" } }], nextBefore: null }
      : { activeRunId: "run_abc", lastRun: { id: "run_abc", status: "running" } };
    if (!toolsSent) return Response.json(body);
    readsAfterTools++;
    await new Promise<void>((resolve) => held.push(resolve));
    return Response.json(body);
  });
  // The browser's watcher, reading chiridion's runtime read route (here, readV2Thread itself).
  const routeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const read = url.pathname.split("/").at(-1)!;
    return readV2Thread(env, agentId, "viewer", read, new Request(url, init));
  };
  const watcher = watchAgent({ url: "https://app.test/rt", agentId, token: "chiridion-v2-session", transport: "sse", fetch: routeFetch });
  try {
    await vi.waitFor(() => expect(watcher.state.loaded).toBe(true));
    push(event(2, "run_started"));
    await vi.waitFor(() => expect(watcher.state.running).toBe(true));
    toolsSent = true;
    push(event(3, "tool_call_end", { callId: "call_1" }) + event(4, "tool_call_start", { callId: "call_2" }));
    // While the frames' reads are pending, the view (which renders this state object) must still say running.
    await vi.waitFor(() => expect(readsAfterTools).toBeGreaterThan(0));
    expect(watcher.state.running).toBe(true);
    while (held.length) held.shift()!();
    await vi.waitFor(() => expect(readsAfterTools).toBeGreaterThan(1));
    expect(watcher.state.running).toBe(true);
    while (held.length) held.shift()!();
  } finally {
    watcher.close();
    while (held.length) held.shift()!();
    // Let the closed watcher's aborted reads settle before the next test mocks fetch.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

it("preserves nestedCalls on codemode assistant toolCalls and toolResult details in v2 history", async () => {
  const nestedCalls = [{
    id: "sub_1",
    seq: 1,
    name: "camel__read",
    args: { location: "project", project: "demo", path: "app/page.tsx" },
    status: "done" as const,
    text: "\"hello\"",
    createdAt: 100,
    finishedAt: 120,
  }];
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
    messages: [
      {
        seq: 10,
        role: "assistant",
        createdAt: 100,
        content: {
          toolCalls: [{ id: "cm_1", name: "codemode", args: { code: "await tools.camel__read({})" }, nestedCalls }],
        },
      },
      {
        seq: 11,
        role: "tool",
        createdAt: 130,
        content: {
          toolCallId: "cm_1",
          toolName: "codemode",
          text: "Script completed\nWall time 0.1 seconds\nOutput:\n\"done\"",
          nestedCalls,
          isError: false,
        },
      },
    ],
    nextBefore: null,
  }));
  const history = await readV2Thread(env, agentId, "viewer", "history", request("history"));
  const body = await history.json() as { entries: Array<{ message: { content: unknown; details?: unknown } }> };
  expect(body.entries[0].message.content).toEqual([
    { type: "toolCall", id: "cm_1", name: "codemode", arguments: { code: "await tools.camel__read({})" }, nestedCalls },
  ]);
  expect(body.entries[1].message.details).toEqual({ nestedCalls });
});
