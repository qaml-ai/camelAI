import type { AgentInput, Message } from "@camelai/run";
import type { ChatEnv } from "../chat-thread/types";
import { v2AgentPath, v2Fetch, v2Json, type V2Agent, type V2Input, type V2Run } from "./runtime-v2";
import { userFacingRunError } from "./runtime-funding";

interface V2NestedCall {
  id: string;
  seq: number;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "done";
  text?: string;
  isError?: boolean;
  createdAt: number;
  finishedAt?: number | null;
}

interface V2Message {
  seq: number;
  runId?: string | null;
  createdAt: number;
  role: "user" | "assistant" | "system" | "tool";
  content: {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown>; nestedCalls?: V2NestedCall[] }>;
    toolCallId?: string;
    toolName?: string;
    nestedCalls?: V2NestedCall[];
    isError?: boolean;
    meta?: { requestId?: string | null; v1?: Message };
  };
}

interface V2Event {
  seq: number;
  type: string;
  runId: string | null;
  createdAt: number;
  data: Record<string, unknown>;
}

function assistant(timestamp: number, content: Extract<Message, { role: "assistant" }>["content"] = []): Extract<Message, { role: "assistant" }> {
  return { role: "assistant", timestamp, provider: "camelRun", model: "v2", stopReason: "stop", content };
}

function message({ role, content, createdAt: timestamp, runId }: V2Message): Message {
  if (content.meta?.v1) return content.meta.v1;
  const text = content.text ?? "";
  if (role === "system") return { role, timestamp, content: text };
  if (role === "user") return { role, timestamp, content: text, ...(content.meta?.requestId ? { requestId: content.meta.requestId } : {}) };
  if (role === "tool") {
    let details: unknown;
    try { details = JSON.parse(text); } catch { details = undefined; }
    if (Array.isArray(content.nestedCalls) && content.nestedCalls.length > 0) {
      details = details && typeof details === "object" && !Array.isArray(details)
        ? { ...(details as Record<string, unknown>), nestedCalls: content.nestedCalls }
        : { nestedCalls: content.nestedCalls };
    }
    return {
      role: "toolResult", timestamp, content: [{ type: "text", text }],
      toolCallId: content.toolCallId ?? "", toolName: content.toolName ?? "",
      details, isError: content.isError ?? false,
    };
  }
  const blocks: Extract<Message, { role: "assistant" }>["content"] = text ? [{ type: "text", text }] : [];
  for (const tool of content.toolCalls ?? []) {
    const toolCall: Extract<Message, { role: "assistant" }>["content"][number] & { nestedCalls?: V2NestedCall[] } = {
      type: "toolCall",
      id: tool.id,
      name: tool.name,
      arguments: tool.args,
      ...(Array.isArray(tool.nestedCalls) && tool.nestedCalls.length > 0 ? { nestedCalls: tool.nestedCalls } : {}),
    };
    blocks.push(toolCall);
  }
  return { ...assistant(timestamp, blocks), ...(runId ? { streamRunId: runId } : {}), stopReason: content.toolCalls?.length ? "toolUse" : "stop" };
}

export async function v2HistoryPage(env: ChatEnv, agentId: string, page: {
  limit?: number; before?: number | null; signal?: AbortSignal;
} = {}) {
  const query = new URLSearchParams({ before: String(page.before ?? "latest"), limit: String(page.limit ?? 50) });
  const result = await v2Json<{ messages: V2Message[]; nextBefore: number | null }>(
    env, v2AgentPath(agentId) + "/history?" + query, { signal: page.signal },
  );
  return { entries: result.messages.map((row) => ({ index: row.seq, message: message(row) })), next: result.nextBefore };
}

function extractV2Input(raw: unknown): V2Input | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const nested = record.input;
  const candidate = (
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? nested
      : record
  ) as Record<string, unknown>;
  const prompt = candidate.prompt;
  if (!prompt || typeof prompt !== "object" || Array.isArray(prompt)) return null;
  const id = typeof candidate.id === "string" && candidate.id.trim()
    ? candidate.id
    : typeof candidate.inputId === "string" && candidate.inputId.trim()
      ? candidate.inputId
      : "";
  if (!id) return null;
  const rawPrompt = prompt as V2Input["prompt"];
  return {
    id,
    toolCallId: typeof candidate.toolCallId === "string" ? candidate.toolCallId : "",
    kind: candidate.kind === "approval" ? "approval" : "question",
    status: typeof candidate.status === "string" ? candidate.status : "pending",
    prompt: rawPrompt,
    expiresAt: typeof candidate.expiresAt === "number" ? candidate.expiresAt : 0,
  };
}

function browserInput(agentId: string, run: V2Run, raw: unknown): AgentInput | null {
  const input = extractV2Input(raw);
  if (!input || !input.prompt) return null;
  const prompt = input.prompt;
  const message = prompt.message ?? prompt.question ?? "Input requested";
  const kind = prompt.elicitation?.mode ?? input.kind;
  const options = Array.isArray(prompt.options) ? prompt.options : [];
  return {
    id: input.id, agent: agentId, requestId: run.idempotencyKey ?? run.id, toolCallId: input.toolCallId,
    kind, message, state: "pending",
    detail: {
      ...(kind === "question" ? { questions: [{
        question: message,
        options: options.map((label) => ({ label, description: "" })),
        allowOther: true,
      }] } : {}),
      ...(kind === "form" ? { requestedSchema: prompt.elicitation?.requestedSchema } : {}),
      ...(kind === "url" ? { url: prompt.elicitation?.url } : {}),
    } as AgentInput["detail"],
    responders: run.actor ? { audience: [run.actor] } : {},
    createdAt: run.startedAt, expiresAt: input.expiresAt,
  };
}

async function pendingInputs(env: ChatEnv, agentId: string, viewer: string, signal: AbortSignal) {
  const { runs } = await v2Json<{ runs: V2Run[] }>(env, v2AgentPath(agentId) + "/inputs", { signal });
  return (runs ?? []).filter((run) => run.actor === viewer).flatMap((run) =>
    (run.inputs ?? [])
      .filter((input) => input?.status === "pending")
      .map((input) => browserInput(agentId, run, input))
      .filter((input): input is AgentInput => input !== null));
}

type BrowserFrame = Record<string, unknown>;
/** Where the watcher must ask: it reads the agent's state (and history) to learn whether a turn runs. */
const snapshot = { type: "snapshot" };
/**
 * A run's own event (it started, resumed, or began or finished a tool call): the run is running, and history has
 * what it finished so far. The watcher takes a snapshot's `turn` as running from the moment the frame arrives;
 * a bare snapshot instead marks it not running until its state read answers, so every tool call showed the run
 * as ended for as long as that read took (runtime_view_missed_reply, reason run_ended). `start: null` leaves the
 * messages to the history read.
 */
const runningSnapshot = { type: "snapshot", turn: { start: null, messages: [], partial: null } };
const eventFrame = (event: BrowserFrame) => ({ type: "event", event });

/** Both transports read the same native SSE framing, including split CRLFs. */
function nativeEventReader() {
  const decoder = new TextDecoder();
  let pending = "";
  return function* read(chunk: Uint8Array) {
    pending = (pending + decoder.decode(chunk, { stream: true })).replaceAll("\r\n", "\n");
    for (let end; (end = pending.indexOf("\n\n")) !== -1;) {
      const packet = pending.slice(0, end);
      pending = pending.slice(end + 2);
      const data = packet.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      const event: V2Event | null = data ? JSON.parse(data) : null;
      if (event && (!Number.isSafeInteger(event.seq) || event.seq <= 0)) throw new Error("Invalid v2 event sequence");
      yield event;
    }
  };
}

async function eventPage(env: ChatEnv, resource: string, after: number, signal: AbortSignal) {
  const page = await v2Json<{ events: V2Event[]; nextAfter: number }>(env, resource + "?after=" + after, { signal });
  if (!Number.isSafeInteger(page.nextAfter) || page.nextAfter < after) throw new Error("Invalid v2 event cursor");
  let through = after;
  const events = page.events.sort((a, b) => a.seq - b.seq).filter(event => {
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0 || event.seq > page.nextAfter) throw new Error("Invalid v2 event sequence");
    if (event.seq <= through) return false;
    through = event.seq;
    return true;
  });
  return { events, nextAfter: page.nextAfter };
}

function translateEvents(env: ChatEnv, agentId: string, viewer: string, signal: AbortSignal) {
  let partialStep: string | null = null;
  return async (event: V2Event): Promise<BrowserFrame[]> => {
    const { type, runId, createdAt } = event;
    const data = event.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : {};
    if (type === "text_delta") {
      if (typeof data.delta !== "string" || !data.delta) return [];
      const step = JSON.stringify([runId, data.step]);
      const start = partialStep !== step;
      partialStep = step;
      return [
        // The SDK starts a fresh partial here, including when a new SSE
        // connection resumes the same step. Give the UI its stable identity.
        ...(start ? [eventFrame({ type: "message_start", message: {
          ...assistant(createdAt), streamStep: step, streamRunId: runId,
        } })] : []),
        eventFrame({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: data.delta } }),
      ];
    }
    if (type === "tool_call_start" || type === "tool_call_end" || type === "run_started" || type === "run_resumed") {
      partialStep = null;
      // v2 persists assistant and tool messages before publishing these events.
      return [runningSnapshot];
    }
    if (type === "input_resolved") {
      const resolvedId = data.id ?? data.inputId;
      return resolvedId !== undefined ? [eventFrame({ type, id: resolvedId, state: data.status })] : [];
    }
    if (!runId || !["run_completed", "run_failed", "run_cancelled", "input_required"].includes(type)) return [];
    partialStep = null;
    const run = await v2Json<V2Run>(env, v2AgentPath(agentId) + "/runs/" + encodeURIComponent(runId), { signal });
    const id = run.idempotencyKey ?? runId;
    if (type === "input_required") {
      const projected = run.actor === viewer ? browserInput(agentId, run, data) : null;
      return [
        snapshot,
        ...(projected ? [eventFrame({ type, input: projected })] : []),
        { type: "response", id, outcome: { stopped: "input_required" } },
      ];
    }
    // A stop before the prompt is accepted can finish as run_failed/cancelled.
    const aborted = type === "run_cancelled" || (type === "run_failed" && run.error?.code === "cancelled");
    const outcome = aborted ? { stopped: "aborted" }
      : type === "run_failed" && run.error ? { error: userFacingRunError(env, run.error, run.error.message, { operation: "v2_thread_read" }, false) }
      : {};
    return [snapshot, { type: "response", id, outcome }];
  };
}

async function v2Events(env: ChatEnv, agentId: string, viewer: string, req: Request) {
  const resource = v2AgentPath(agentId) + "/events";
  const supplied = req.headers.get("Last-Event-ID");
  if (supplied && (!/^\d{1,16}$/.test(supplied) || !Number.isSafeInteger(Number(supplied)))) return Response.json({ error: "Invalid event cursor" }, { status: 400 });
  const { signal } = req;
  const query = new URL(req.url).searchParams;
  if (query.has("poll")) {
    const wait = Number(query.get("wait") ?? 0);
    if (!Number.isFinite(wait) || wait < 0) return Response.json({ error: "Invalid event wait" }, { status: 400 });
    if (wait > 0) return pollV2Events(env, agentId, viewer, supplied, req.signal, Math.min(wait, 25) * 1000);
  }
  const cursor = supplied ?? String((await v2Json<{ nextAfter: number }>(env, resource + "?after=latest", { signal })).nextAfter);
  const translate = translateEvents(env, agentId, viewer, signal);
  if (query.has("poll")) {
    const page = await eventPage(env, resource, Number(cursor), signal);
    const events = [];
    if (!supplied) events.push({ id: "", data: snapshot });
    for (const event of page.events) {
      for (const data of await translate(event)) events.push({ id: String(event.seq), data });
    }
    return Response.json({ cursor: page.nextAfter, events }, { headers: { "Cache-Control": "no-store" } });
  }
  const upstream = await v2Fetch(env, resource + "?after=" + cursor + "&follow=1", { signal, headers: { Accept: "text/event-stream" } });
  if (!upstream.ok || !upstream.body || !upstream.headers.get("content-type")?.includes("text/event-stream")) {
    await upstream.body?.cancel();
    return Response.json({ error: "Could not open the v2 event stream" }, { status: 502 });
  }
  const read = nativeEventReader();
  let through = Number(cursor);
  const encoder = new TextEncoder();
  async function relay(event: V2Event, controller: TransformStreamDefaultController<Uint8Array>) {
    const frames = await translate(event);
    // Send the cursor only on the last frame. A reconnect must be able to
    // replay the entire event if it lost the delta after message_start.
    const encoded = frames.map((data, index) =>
      `${index === frames.length - 1 ? `id: ${event.seq}\n` : ""}data: ${JSON.stringify(data)}\n\n`).join("");
    if (encoded) controller.enqueue(encoder.encode(encoded));
    through = event.seq;
  }
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
      if (!supplied) controller.enqueue(encoder.encode(`id: ${cursor}\ndata: ${JSON.stringify(snapshot)}\n\n`));
    },
    async transform(chunk, controller) {
      for (const event of read(chunk)) {
        if (!event) {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
          continue;
        }
        if (event.seq <= through) continue;
        if (event.seq === through + 1) {
          await relay(event, controller);
          continue;
        }
        // Live subscription and replay can overlap. The runtime commits
        // before publishing. Only a gap needs a canonical read.
        const page = await eventPage(env, resource, through, signal);
        for (const saved of page.events) await relay(saved, controller);
        if (through < event.seq) throw new Error("The v2 event page did not include the subscribed event");
      }
    },
  });
  return new Response(upstream.body.pipeThrough(stream), {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" },
  });
}

/** Wait in the front Worker on the native hibernatable event subscription, never by polling the DO. */
async function pollV2Events(
  env: ChatEnv,
  agentId: string,
  viewer: string,
  cursor: string | null,
  signal: AbortSignal,
  waitMs: number,
) {
  const controller = new AbortController();
  const upstreamSignal = AbortSignal.any([signal, controller.signal]);
  const resource = v2AgentPath(agentId) + "/events";
  const translate = translateEvents(env, agentId, viewer, upstreamSignal);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timedOut = false;
  let waiting = false;
  let nextAfter = Number(cursor ?? 0);
  const events: Array<{ id: string; data: BrowserFrame }> = cursor === null ? [{ id: "", data: snapshot }] : [];
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, waitMs);
  const response = () => Response.json({ cursor: nextAfter, events }, { headers: { "Cache-Control": "no-store" } });
  async function page() {
    const page = await eventPage(env, resource, nextAfter, upstreamSignal);
    for (const event of page.events) {
      for (const data of await translate(event)) events.push({ id: String(event.seq), data });
    }
    nextAfter = page.nextAfter;
  }
  try {
    signal.throwIfAborted();
    if (cursor === null) nextAfter = (await v2Json<{ nextAfter: number }>(env, resource + "?after=latest", { signal: upstreamSignal })).nextAfter;
    if (!Number.isSafeInteger(nextAfter) || nextAfter < 0) throw new Error("Invalid v2 event cursor");
    await page();
    if (events.length > (cursor === null ? 1 : 0)) return response();
    const upstream = await v2Fetch(env, resource + "?after=" + nextAfter + "&follow=1", {
      signal: upstreamSignal, headers: { Accept: "text/event-stream" },
    });
    upstreamSignal.throwIfAborted();
    if (!upstream.ok || !upstream.body || !upstream.headers.get("content-type")?.includes("text/event-stream")) {
      await upstream.body?.cancel();
      return Response.json({ error: "Could not open the v2 event stream" }, { status: 502 });
    }
    reader = upstream.body.getReader();
    upstreamSignal.addEventListener("abort", cancel, { once: true });
    if (upstreamSignal.aborted) cancel();
    const read = nativeEventReader();
    waiting = true;
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        if (!timedOut) throw new Error("The v2 event stream ended before the poll completed");
        return response();
      }
      for (const event of read(value)) {
        if (!event || event.seq <= nextAfter) continue;
        // The native stream subscribes before replay and persists each event
        // before publishing it. Read its canonical page to preserve batching
        // and projection, including a burst of deltas from one model step.
        waiting = false;
        await page();
        if (nextAfter < event.seq) throw new Error("The v2 event page did not include the subscribed event");
        if (events.length > (cursor === null ? 1 : 0)) return response();
        waiting = true;
      }
    }
  } catch (error) {
    // Workerd can reject a cancelled fetch-body read with a generic Error.
    // Our own deadline, not that platform error's identity, owns this result.
    if (!timedOut || signal.aborted) throw error;
    if (waiting) return response();
    return Response.json({ error: "Could not complete the v2 event poll" }, { status: 502 });
  } finally {
    clearTimeout(timer);
    upstreamSignal.removeEventListener("abort", cancel);
    controller.abort();
    void reader?.cancel().catch(() => {});
  }
}

/** Expose the fields used by the existing watcher after the app has authenticated the thread. */
export async function readV2Thread(env: ChatEnv, agentId: string, userId: string, read: string, request: Request) {
  const query = new URL(request.url).searchParams;
  if (read === "events") return v2Events(env, agentId, userId, request);
  if (read === "history") {
    const before = query.get("before");
    return Response.json(await v2HistoryPage(env, agentId, {
      before: before === null ? null : Number(before), limit: Number(query.get("limit") ?? 50), signal: request.signal,
    }));
  }
  if (read === "inputs") return Response.json(await pendingInputs(env, agentId, userId, request.signal));
  const state = await v2Json<V2Agent>(env, v2AgentPath(agentId), { signal: request.signal });
  // `activeRunId` is the agent object's in-memory note, empty for a while after the object restarts mid-run; the
  // latest run's stored status is not.
  const running = Boolean(state.activeRunId) || state.lastRun?.status === "running";
  return Response.json({ requests: running ? [{ method: "prompt", state: "running", began: true }] : [] });
}
