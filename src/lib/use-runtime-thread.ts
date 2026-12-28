/**
 * A thread that runs directly on the hosted agent runtime, in the browser
 * (plans/runtime-threads-direct.md §5.2). The runtime SDK's watcher reads the
 * agent itself (SSE, then long polls) with a browser token chiridion mints;
 * writes go through chiridion's routes (/api/threads/:id/{messages,inputs,stop,
 * preview}).
 *
 * Chat.tsx's machinery (send recovery, optimistic bubbles, question card,
 * preview panel) reads the thread through two seams: a `client` shaped like a
 * connection (`call(method)`), and a `chat` whose `messages` are the Pi
 * messages projected by pi-render. Agent state (pending question, todos,
 * errors) is derived here and handed to Chat's `onStateUpdate`. A new tool
 * result can open a preview through `onPreviewOpen`.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { AgentMessage } from "@/lib/agent-messages";
import type { ThreadGoal } from "@/lib/thread-goal";
import type { Message, PreviewTarget } from "@/types";
import { normalizePreviewTarget } from "../../workers/main/src/chat-thread/preview-state";
import { localToolName, runtimeInputAppSecrets, runtimeInputQuestions, runtimeSpendLimitError, V2_BROWSER_SESSION, type RuntimeAppSecretsPrompt, type RuntimeInput } from "@/lib/agent-runtime-shared";
import { latestRuntimeTodos, piRender, type PiRenderMemo } from "@/lib/pi-render";
import { createRuntimeFrameReader, type RuntimeFrame } from "@/lib/runtime-stream-view";
import { watchAgent, type AgentView, type Watcher } from "@camelai/run/watch";
import { stripSystemMessageTags } from "@/lib/turn-utils";
import { runtimeWatchProtocol, SEND_ACK_TIMEOUT_MS, trackRuntimeViewMissedReply, trackRuntimeWatchError, trackRuntimeWatchLifecycle } from "@/lib/chat-sse-telemetry";
import { toast } from "sonner";

/** What the loader read server-side for first paint: a token, and the newest page of history. */
export interface RuntimeThreadSeed {
  goal?: ThreadGoal | null;
  agentId: string | null;
  token: string | null;
  expiresAt: number | null;
  url: string | null;
  page: { entries: Array<{ index: number; message: unknown }>; next: number | null } | null;
  previewTabs: PreviewTarget[];
  activeTabId: string | null;
  previewVersion: number;
  /** The first message was refused before any agent ran (limits, credits, a ban): shown as a turn error. */
  startError?: { id: string; error: string } | null;
}

/** The slice of Chat.tsx's agent connection a runtime thread answers. */
export interface RuntimeThreadClient {
  readyState: number;
  readonly transport: "websocket" | "poll";
  send(data: string): void;
  reconnect(): void;
  call<T = unknown>(method: string, args?: unknown[], options?: { timeout?: number }): Promise<T>;
}

export interface RuntimeThreadChat {
  messages: Message[];
  status: "ready" | "submitted" | "streaming";
  isStreaming: boolean;
  isStallClamped: boolean;
  streamingMessageId: string | null;
}

export interface RuntimeThreadState {
  currentTodos: unknown[];
  contextUsedPercent: number | null;
  pendingQuestion: { questionId: string; questions: unknown[] } | null;
  pendingAppSecretsPrompt: RuntimeAppSecretsPrompt | null;
  connectionSetupPrompt: null;
  lastError: { id: string; error: string; billingSource: null; provider: null; status: null; errorType: null } | null;
  modelFallbackNotice?: { id: string; fromModel: string; toModel: string; reason: "hosted_credits_exhausted" | "hosted_subscription_unavailable"; createdAt: number } | null;
}

export interface RuntimeThreadCallbacks {
  onOpen(): void;
  onStateUpdate(state: RuntimeThreadState): void;
  onPreviewOpen?(target: PreviewTarget): void;
  onSendAborted?(clientMessageId: string, text: string): void;
  onSendConfirmed?(clientMessageId: string): void;
}

/** A connection's readyState while it takes calls (as a WebSocket's OPEN). */
export const CLIENT_OPEN = 1;
const OPEN = CLIENT_OPEN;
const CLOSED = 3;
/** How long a sent message counts as "submitted" without its run appearing on the stream. */
const SUBMITTED_WINDOW_MS = 60_000;
const RECONNECT_DELAY_MS = 1_000;
/** The longest pause before resending after sends keep failing (a runtime rollout, an outage). */
const MAX_RECONNECT_DELAY_MS = 30_000;
/**
 * A watcher disconnected this long has stopped (a 403 or 404 ends it without
 * `expired`) or cannot get through: watch again. Allow a resumable partial
 * two SDK backoff intervals before giving up its cursor.
 */
const WATCH_STALL_MS = 20_000;
const RESUME_STALL_MS = 60_000;
/** A drop shorter than this is a routine reconnect, not worth showing. */
const RECONNECTING_NOTICE_MS = 3_000;
/** How long after a run ends its messages may take to reach the view before it counts as missed. */
const MISSED_REPLY_GRACE_MS = 3_000;

/** Set this on the SDK watcher too, so the resume decision uses the same grace. */
export const WATCH_HIDDEN_GRACE_MS = 30_000;
export function needsFreshWatch(hiddenAt: number | null, now: number): boolean {
  return hiddenAt !== null && now - hiddenAt >= WATCH_HIDDEN_GRACE_MS;
}

const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

type BrowserToken = { token: string; expiresAt: number; url: string; agentId: string };
type ThreadActivity = { isRunning: boolean; activityAt: number; lastActiveAt?: number };

export function hasNewThreadActivity(previous: ThreadActivity | undefined, next: ThreadActivity | undefined): boolean {
  if (!next) return false;
  return (next.isRunning && !previous?.isRunning)
    || next.activityAt > (previous?.activityAt ?? 0)
    || (previous?.lastActiveAt !== undefined && (next.lastActiveAt ?? 0) > previous.lastActiveAt);
}

export function isAlreadyAnswered(status: number, code: unknown): boolean {
  // The v1 route can return a bare conflict. Only v2 distinguishes agent_deleting.
  return status === 409 && (code == null || code === "input_already_resolved");
}

export function abortedLocalSendId(
  outcome: AgentView["lastOutcome"], pending: readonly { clientMessageId: string }[],
): string | null {
  return outcome?.stopped === "aborted" && pending.some(send => send.clientMessageId === outcome.id)
    ? outcome.id : null;
}

type SendOutcomes = Map<string, "aborted" | "confirmed">;
type View = Pick<RuntimeFrame, "messages" | "partial" | "interrupted" | "progress" | "indexes" | "running" | "pendingInputs" | "lastOutcome" | "hasOlder" | "loaded"> & { sendOutcomes: SendOutcomes };

function seedView(seed: RuntimeThreadSeed | null | undefined): View {
  const entries = [...(seed?.page?.entries ?? [])].sort((a, b) => a.index - b.index);
  return {
    messages: entries.map((entry) => entry.message as AgentMessage),
    indexes: entries.map((entry) => entry.index),
    partial: null,
    progress: new Map(),
    running: false,
    pendingInputs: [],
    lastOutcome: null,
    sendOutcomes: new Map(),
    hasOlder: Boolean(seed?.page?.next),
    // What the loader read is what the page shows until the watcher has read history itself.
    loaded: Boolean(seed?.page),
  };
}

/** Older pages one "Load earlier messages" reads at most while looking for a prompt. */
export const MAX_OLDER_PAGES_PER_LOAD = 10;

/** Whether the messages older than `oldest` (those an older page just added) include a user's prompt. */
export function olderPageHasPrompt(messages: readonly unknown[], indexes: readonly number[], oldest: number | undefined): boolean {
  return messages.some((message, position) =>
    (oldest === undefined || indexes[position] < oldest) && (message as { role?: string } | null)?.role === "user");
}

const maxIndex = (indexes: number[]) => (indexes.length > 0 ? indexes[indexes.length - 1] : -1);

function snapshot(state: RuntimeFrame, sendOutcomes: SendOutcomes): View {
  return {
    messages: [...state.messages],
    indexes: [...state.indexes],
    partial: state.partial,
    interrupted: state.interrupted,
    progress: new Map(state.progress),
    running: state.running,
    pendingInputs: [...state.pendingInputs],
    lastOutcome: state.lastOutcome,
    sendOutcomes: new Map(sendOutcomes),
    hasOlder: state.hasOlder,
    loaded: state.loaded,
  };
}

function userText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : "")).join("");
}

/** A user message's text as typed: without model-only context blocks or @-mention annotations. */
function comparableText(text: string): string {
  return stripSystemMessageTags(text).replace(/\s+/g, " ").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function postJson(url: string, body?: unknown, signal?: AbortSignal): Promise<{ ok: boolean; status: number; data: any }> {
  const response = await fetch(url, {
    method: "POST",
    signal,
    credentials: "same-origin",
    // Always JSON: the routes refuse anything else (cross-site request forgery).
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json().catch(() => null);
  signal?.throwIfAborted();
  return { ok: response.ok, status: response.status, data };
}

/** A timeout leaves delivery unknown. Cancel outstanding requests on exit. */
function useThreadRequest() {
  const inFlight = useRef(new Set<AbortController>());
  useLayoutEffect(() => {
    const requests = inFlight.current;
    return () => {
      for (const controller of requests) controller.abort();
    };
  }, []);
  return useCallback(async (url: string, body?: unknown, timeout = SEND_ACK_TIMEOUT_MS) => {
    const controller = new AbortController();
    inFlight.current.add(controller);
    const timer = window.setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), timeout);
    try {
      return await postJson(url, body, controller.signal);
    } finally {
      window.clearTimeout(timer);
      inFlight.current.delete(controller);
    }
  }, []);
}

function extractPreviewTarget(toolName: string | undefined, payload: unknown): PreviewTarget | null {
  if (!isRecord(payload)) return null;
  const opened = localToolName(toolName) === "set_preview"
    ? payload
    : isRecord(payload.preview) && payload.preview.success !== false ? payload.preview : null;
  const target = opened?.target;
  return normalizePreviewTarget(target as PreviewTarget | null);
}

/**
 * A preview target a tool result opened, for results that arrive while the
 * page watches: set_preview's `target`, the `preview` a tool that previews
 * what it made reports (run_notebook, deploy_project, …: `preview.target`),
 * or a completed nested call inside `codemode`.
 * The tool already saved it to the thread (thread_ui_state).
 */
function previewTargetOf(message: AgentMessage): PreviewTarget | null {
  const result = message as { role?: string; toolName?: string; details?: unknown; isError?: boolean };
  if (result.role !== "toolResult" || result.isError || !isRecord(result.details)) return null;
  if (localToolName(result.toolName) === "codemode" && Array.isArray(result.details.nestedCalls)) {
    let nestedTarget: PreviewTarget | null = null;
    for (const call of result.details.nestedCalls) {
      if (!isRecord(call) || call.status !== "done" || call.isError === true || typeof call.text !== "string") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(call.text);
      } catch {
        continue;
      }
      nestedTarget = extractPreviewTarget(typeof call.name === "string" ? call.name : undefined, parsed) ?? nestedTarget;
    }
    if (nestedTarget) return nestedTarget;
  }
  return extractPreviewTarget(result.toolName, result.details);
}

export function useRuntimeThread(options: {
  threadId: string | undefined;
  workspaceId: string | null | undefined;
  viewerId?: string;
  seed: RuntimeThreadSeed | null | undefined;
  enabled: boolean;
  activity?: ThreadActivity;
  callbacks: { current: RuntimeThreadCallbacks };
}): {
  client: RuntimeThreadClient;
  chat: RuntimeThreadChat;
  hasOlder: boolean;
  loadOlder(): Promise<boolean>;
  /** The watcher has been down a while and is being re-created. */
  reconnecting: boolean;
} {
  const { threadId, workspaceId, viewerId, seed, enabled, callbacks, activity } = options;
  const [view, setView] = useState<View>(() => seedView(seed));
  const [agentId, setAgentId] = useState<string | null>(seed?.agentId ?? null);
  const agentIdRef = useRef(agentId);
  agentIdRef.current = agentId;
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const request = useThreadRequest();
  const [reconnecting, setReconnecting] = useState(false);
  /** Bumped when this tab sends: the view places a starting turn after messages on their way. */
  const [sends, countSend] = useReducer((count: number) => count + 1, 0);
  /** Where the running run's first message goes (its turn_opened), until it ends. */
  const runStartRef = useRef<number | undefined>(undefined);
  const [fallbackNotice, setFallbackNotice] = useState<RuntimeThreadState["modelFallbackNotice"]>(null);
  const watcherRef = useRef<Watcher | null>(null);
  const watcherAgentRef = useRef<string | null>(null);
  /** Messages this tab sent and has not seen come back, oldest first. */
  const sentRef = useRef<Array<{ clientMessageId: string; text: string; afterIndex: number; steering: boolean }>>([]);
  const sendOutcomes = useRef<SendOutcomes>(new Map());
  /** The client message id of each user message this tab matched to its send, by history index. */
  const [clientMessageIds, setClientMessageIds] = useState<ReadonlyMap<number, string>>(() => new Map());
  /** The newest index seen: its preview results, and any older ones, are history, not news. */
  const newestSeenIndexRef = useRef<number | null>(null);
  const cancelledInputsRef = useRef<Set<string>>(new Set());
  const [answeredQuestions, setAnsweredQuestions] = useState<ReadonlySet<string>>(() => new Set());
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
  const base = threadId ? `/api/threads/${encodeURIComponent(threadId)}` : "";

  // Seed history once. A revalidation can discover the agent of an empty thread.
  const seededRef = useRef(Boolean(seed));
  useEffect(() => {
    if (!seed) return;
    if (!seededRef.current) {
      seededRef.current = true;
      setView(seedView(seed));
    }
    setAgentId((current) => current ?? seed.agentId);
  }, [seed]);

  const discoveredToken = useRef<BrowserToken | null>(null);
  const getToken = useCallback(async () => {
    const requestedAgent = agentIdRef.current;
    const minted = await request(`${base}/token${query}`);
    if (!minted.ok) throw Object.assign(new Error(minted.data?.error ?? `token: HTTP ${minted.status}`), { status: minted.status });
    const token = minted.data as BrowserToken;
    if (!token?.agentId || !token.token || !token.url) throw new Error("Invalid runtime token response");
    if (!requestedAgent) discoveredToken.current = token;
    // A handoff changes the agent behind this thread. Retire the old watcher;
    // a token request started before a newer placement must not switch it back.
    setAgentId((current) => current === requestedAgent ? token.agentId : current);
    return token;
  }, [base, query, request]);

  const discoveryInFlight = useRef(false);
  const activityDuringDiscovery = useRef(false);
  const discover = useCallback(async (fromActivity = false) => {
    if (!enabled || !threadId || agentIdRef.current) return;
    if (discoveryInFlight.current) {
      if (fromActivity) activityDuringDiscovery.current = true;
      return;
    }
    discoveryInFlight.current = true;
    try {
      do {
        activityDuringDiscovery.current = false;
        try {
          await getToken();
          return;
        } catch (error) {
          if ((error as { status?: number }).status !== 404) {
            trackRuntimeWatchError(threadId, error, "start");
            return;
          }
        }
        // The 404 may predate a status update received during this request.
      } while (activityDuringDiscovery.current && !agentIdRef.current);
    } finally {
      discoveryInFlight.current = false;
    }
  }, [enabled, threadId, getToken]);
  const previousActivity = useRef<ThreadActivity | undefined>(undefined);
  useEffect(() => {
    if (hasNewThreadActivity(previousActivity.current, activity)) void discover(true);
    previousActivity.current = activity;
  }, [activity, discover]);
  useEffect(() => {
    if (!enabled || !threadId || agentId) return;
    const onVisibility = () => { if (!pageHidden()) void discover(); };
    const onFocus = () => { void discover(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, threadId, agentId, discover]);

  // Watch the agent once it exists; its first send creates it.
  useEffect(() => {
    if (!enabled || !threadId || !agentId) return;
    if (watcherAgentRef.current !== agentId) runStartRef.current = undefined;
    watcherAgentRef.current = agentId;
    let cancelled = false;
    let frame: number | null = null;
    let latest: RuntimeFrame | null = null;
    const readFrame = createRuntimeFrameReader();
    let restart: number | null = null;
    let stall: number | null = null;
    let notice: number | null = null;
    let hiddenAt = pageHidden() ? Date.now() : null;
    // Which watcher is current: a replaced one's late changes are ignored.
    let generation = 0;
    let restartDelay = RECONNECT_DELAY_MS;
    let sdkStopped = false;
    const flush = () => {
      frame = null;
      // Until the watcher has read history its messages are empty only because
      // they are on their way: keep what is on screen (the seed, or the last
      // watcher's view) rather than flash an empty chat.
      if (!cancelled && latest?.loaded) setView(snapshot(latest, sendOutcomes.current));
    };
    const armNotice = () => {
      if (cancelled || pageHidden() || notice !== null) return;
      notice = window.setTimeout(() => {
        notice = null;
        if (!cancelled) setReconnecting(true);
      }, RECONNECTING_NOTICE_MS);
    };
    const retireWatcher = () => {
      // Disconnects can deliver one final callback synchronously or during
      // backoff. Invalidate the generation before closing the old watcher.
      generation++;
      watcherRef.current?.close();
      watcherRef.current = null;
    };
    const rewatch = () => {
      if (restart !== null || cancelled) return;
      armNotice();
      restart = window.setTimeout(() => {
        restart = null;
        if (cancelled) return;
        start(true).catch((error) => {
          if (cancelled) return;
          console.warn("[runtime-thread] could not watch the agent again", error);
          trackRuntimeWatchError(threadId, error, "rewatch");
          rewatch();
        });
      }, restartDelay);
      restartDelay = Math.min(restartDelay * 2, MAX_RECONNECT_DELAY_MS);
    };
    const canResume = () => watcherRef.current && !sdkStopped && latest?.partial && "streamStep" in latest.partial;
    // A watcher down a while is watched again, unless the page is hidden
    // (its watcher waits for it to show, then catches up by itself).
    const armStall = (showNotice = true) => {
      if (stall !== null || pageHidden()) return;
      if (showNotice) armNotice();
      stall = window.setTimeout(() => {
        stall = null;
        if (cancelled) return;
        retireWatcher();
        rewatch();
      }, canResume() ? RESUME_STALL_MS : WATCH_STALL_MS);
    };
    const onVisibility = () => {
      if (pageHidden()) {
        hiddenAt ??= Date.now();
        if (stall !== null) window.clearTimeout(stall);
        if (notice !== null) window.clearTimeout(notice);
        stall = notice = null;
      } else {
        const fresh = needsFreshWatch(hiddenAt, Date.now());
        hiddenAt = null;
        // The SDK resumes a paused SSE stream from its cursor. A brand-new
        // watcher starts at "latest" and loses text not yet in history.
        if (fresh && !canResume()) {
          if (restart !== null) window.clearTimeout(restart);
          restart = null;
          runStartRef.current = undefined;
          autoOlderRef.current = null;
          setReconnecting(false);
          start(true, true).catch(error => {
            if (cancelled) return;
            trackRuntimeWatchError(threadId, error, "rewatch");
            rewatch();
          });
        } else if (latest && !latest.connected) {
          armStall();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    const start = async (fresh = false, resumed = false) => {
      retireWatcher();
      const mine = generation;
      latest = null;
      sdkStopped = false;
      const cached = discoveredToken.current ?? seed;
      discoveredToken.current = null;
      const initial = !fresh && cached?.token && cached.agentId === agentId && cached.url && (cached.expiresAt ?? 0) - Date.now() > 60_000
        ? { token: cached.token, expiresAt: cached.expiresAt ?? undefined, url: cached.url, agentId: cached.agentId }
        : await getToken();
      if (cancelled || mine !== generation || initial.agentId !== agentId) return;
      let opened = false;
      watcherRef.current = watchAgent({
        url: initial.url,
        agentId,
        token: initial.token,
        transport: initial.token === V2_BROWSER_SESSION ? "sse" : undefined,
        expiresAt: initial.expiresAt ?? undefined,
        getToken,
        hiddenGraceMs: WATCH_HIDDEN_GRACE_MS,
        onEvent: (event: { type?: string; index?: unknown }) => {
          if (cancelled || mine !== generation) return;
          if (event?.type === "turn_opened" && typeof event.index === "number") runStartRef.current = event.index;
          else if (event?.type === "agent_end") runStartRef.current = undefined;
        },
        onChange: (state) => {
          if (cancelled || mine !== generation) return;
          // The watcher stops when its token cannot be renewed: watch again
          // with a new one, backing off while the token route keeps failing.
          if (state.expired) {
            trackRuntimeWatchLifecycle(threadId, "expired", { transport: state.transport, agentId, generation: mine });
            if (stall !== null) window.clearTimeout(stall);
            stall = null;
            retireWatcher();
            rewatch();
            return;
          }
          if (state.connected) {
            sdkStopped = false;
            restartDelay = RECONNECT_DELAY_MS;
            if (!opened) {
              opened = true;
              trackRuntimeWatchLifecycle(threadId, "open", {
                transport: state.transport, agentId, generation: mine,
                nextHopProtocol: runtimeWatchProtocol(initial.url, agentId, state.transport),
              });
            }
            if (stall !== null) window.clearTimeout(stall);
            stall = null;
            if (notice !== null) window.clearTimeout(notice);
            notice = null;
            setReconnecting(false);
          } else {
            armStall(!resumed || opened);
          }
          // agent_start can precede turn_opened, and v2 snapshots have no
          // turn_opened at all. A settled history tail is never the new turn.
          const previous = latest?.loaded ? latest : latestViewRef.current;
          const tail = previous.messages.at(-1);
          if (state.loaded && !state.running) runStartRef.current = undefined;
          if (state.running && !previous.running && tail?.role === "assistant" && tail.stopReason === "stop") {
            runStartRef.current ??= maxIndex(previous.indexes) + 1;
          }
          // Several response frames can arrive before the next render. Keep each
          // local outcome until the history matcher has consumed the echoes.
          const aborted = abortedLocalSendId(state.lastOutcome, sentRef.current);
          if (aborted) sendOutcomes.current.set(aborted, "aborted");
          else if (state.lastOutcome && sentRef.current.some(send => send.clientMessageId === state.lastOutcome?.id)) {
            sendOutcomes.current.set(state.lastOutcome.id, "confirmed");
          }
          latest = readFrame(state);
          // Deltas arrive per token: render at most once a frame.
          if (frame === null) frame = requestAnimationFrame(flush);
        },
        onError: (error) => {
          if (cancelled || mine !== generation) return;
          // Transient failures are progress: the SDK is still retrying at
          // its cursor (up to 30s between attempts). 403/404 end that loop.
          if (canResume()) {
            const status = (error as { status?: number }).status;
            sdkStopped = status === 403 || status === 404;
            if (stall !== null) window.clearTimeout(stall);
            stall = null;
          }
          console.warn("[runtime-thread] watcher", error.message);
          trackRuntimeWatchError(threadId, error, "watch");
        },
      });
    };
    start().catch((error) => {
      if (cancelled) return;
      console.error("[runtime-thread] could not watch the agent", error);
      trackRuntimeWatchError(threadId, error, "start");
      rewatch();
    });
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (frame !== null) cancelAnimationFrame(frame);
      if (restart !== null) window.clearTimeout(restart);
      if (stall !== null) window.clearTimeout(stall);
      if (notice !== null) window.clearTimeout(notice);
      retireWatcher();
    };
    // The seed is read once, when the watcher starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, threadId, agentId, getToken]);

  // Sends are HTTP: the thread is ready as soon as it mounts (after Chat has
  // installed this client, so a queued send flushes through it).
  useEffect(() => {
    if (!enabled || !threadId) return;
    const timer = window.setTimeout(() => callbacks.current.onOpen(), 0);
    return () => window.clearTimeout(timer);
  }, [enabled, threadId, callbacks]);

  // Match explicit ids before trying the legacy (pre-requestId) text fallback.
  // Use the same match for the first render and cleanup. A nearby timestamp
  // or a suffix of a collaborator’s message is not proof of delivery.
  const matches = useMemo(() => {
    const echoed = new Set<string>();
    if (!sentRef.current.length) return { echoed, legacy: clientMessageIds, pendingSends: 0 };
    const legacy = new Map(clientMessageIds);
    for (const message of view.messages) {
      const id = message.requestId;
      if (message.role === "user" && typeof id === "string" && id) echoed.add(id);
    }
    const pending = sentRef.current.filter(send => !echoed.has(send.clientMessageId));
    for (let i = 0; pending.length && i < view.messages.length; i++) {
      const message = view.messages[i];
      const index = view.indexes[i];
      if (message.role !== "user" || message.requestId || message.source?.kind === "agent" || legacy.has(index)) continue;
      // Older runtime rows also carry the sender outside the SDK's type.
      if (viewerId && "from" in message && isRecord(message.from) && message.from.id && message.from.id !== viewerId) continue;
      const text = comparableText(userText(message));
      const at = pending.findIndex(send => index > send.afterIndex && text && text === comparableText(send.text));
      if (at === -1) continue;
      const [matched] = pending.splice(at, 1);
      legacy.set(index, matched.clientMessageId);
      echoed.add(matched.clientMessageId);
    }
    return { echoed, legacy, pendingSends: pending.filter(send => !send.steering).length };
    // `sends` changes when a local send starts or is refused.
  }, [view, clientMessageIds, sends, viewerId]);

  useLayoutEffect(() => {
    if (matches.legacy.size !== clientMessageIds.size) setClientMessageIds(matches.legacy);
    if (sentRef.current.length) {
      sentRef.current = sentRef.current.filter(send => !matches.echoed.has(send.clientMessageId));
    }
    for (const [id, outcome] of view.sendOutcomes) {
      sendOutcomes.current.delete(id);
      const at = sentRef.current.findIndex(send => send.clientMessageId === id);
      if (at < 0) continue;
      const [send] = sentRef.current.splice(at, 1);
      if (outcome === "aborted") callbacks.current.onSendAborted?.(id, send.text);
      else callbacks.current.onSendConfirmed?.(id);
      countSend();
    }
  }, [view, matches, clientMessageIds, callbacks]);

  useEffect(() => {
    if (view.running || view.lastOutcome?.id === submittedId) setSubmittedId(null);
  }, [view.running, view.lastOutcome, submittedId]);

  const latestViewRef = useRef(view);
  latestViewRef.current = view;
  /**
   * A run ended, or a send's submitted window ran out, and no message past
   * `knownMax` is on screen in a visible page: the watcher missed the end of
   * its stream. Diagnostic only (a hidden page's watcher pauses by design,
   * and catches up when the page shows).
   */
  const reportMissedReply = useCallback((reason: "run_ended" | "submitted_expired", knownMax: number) => {
    const shown = latestViewRef.current;
    if (!threadId || pageHidden() || maxIndex(shown.indexes) > knownMax || shown.running) return;
    const watcher = watcherRef.current;
    trackRuntimeViewMissedReply(threadId, {
      reason,
      agentId: agentIdRef.current,
      knownMaxIndex: knownMax,
      viewMaxIndex: maxIndex(shown.indexes),
      connected: watcher?.state.connected ?? false,
      transport: watcher?.state.transport ?? null,
    });
  }, [threadId]);

  // The newest index on screen when a run starts: a run adds at least its
  // prompt, so one that ends without passing it is a missed reply.
  const runFromRef = useRef<number | null>(null);
  useEffect(() => {
    if (view.running) {
      runFromRef.current ??= maxIndex(latestViewRef.current.indexes);
      return;
    }
    const from = runFromRef.current;
    if (from === null) return;
    runFromRef.current = null;
    const timer = window.setTimeout(() => reportMissedReply("run_ended", from), MISSED_REPLY_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [view.running, reportMissedReply]);
  useEffect(() => {
    if (submittedId === null) return;
    // What was on screen when the message went: its run adds past it.
    const from = maxIndex(latestViewRef.current.indexes);
    const timer = window.setTimeout(() => {
      setSubmittedId(null);
      reportMissedReply("submitted_expired", from);
    }, SUBMITTED_WINDOW_MS);
    return () => window.clearTimeout(timer);
  }, [submittedId, reportMissedReply]);

  // A set_preview the agent runs while the page watches opens its tab. Only
  // messages newer than any seen are news: an older page of history (Load
  // earlier messages) holds past set_preview calls, often nested in codemode,
  // and reopening those opened old files (and downloaded old PDFs).
  useEffect(() => {
    if (newestSeenIndexRef.current === null) {
      if (!view.loaded) return;
      newestSeenIndexRef.current = maxIndex(view.indexes);
      return;
    }
    let newest = newestSeenIndexRef.current;
    view.messages.forEach((message, position) => {
      const index = view.indexes[position];
      if (index <= newest) return;
      newest = index;
      const target = previewTargetOf(message);
      if (target) callbacks.current.onPreviewOpen?.(target);
    });
    newestSeenIndexRef.current = newest;
  }, [view, callbacks]);

  // Rows that did not change keep their objects between events (see PiRenderMemo).
  const renderMemoRef = useRef<PiRenderMemo>(new Map());
  const rendered = useMemo(() => {
    return piRender({
      threadId: threadId ?? "",
      messages: view.messages,
      indexes: view.indexes,
      partial: view.partial,
      interrupted: view.interrupted,
      progress: view.progress,
      running: view.running,
      clientMessageIds: matches.legacy,
      pendingSends: matches.pendingSends,
      runStartIndex: view.running ? runStartRef.current : undefined,
    }, renderMemoRef.current);
  }, [threadId, view, matches]);

  // Inputs the chat cannot ask (arbitrary forms with fields) are cancelled, as the DO did, so the turn goes on.
  useEffect(() => {
    if (!enabled) return;
    for (const input of view.pendingInputs as RuntimeInput[]) {
      if (
        runtimeInputQuestions(input) ||
        runtimeInputAppSecrets(input) ||
        cancelledInputsRef.current.has(input.id)
      ) {
        continue;
      }
      cancelledInputsRef.current.add(input.id);
      void postJson(`${base}/inputs/${encodeURIComponent(input.id)}${query}`, { action: "cancel" });
    }
  }, [enabled, view.pendingInputs, base, query]);

  // The agent state Chat.tsx's panels read, derived from the transcript and the stream.
  const agentState = useMemo<RuntimeThreadState>(() => {
    const question = (view.pendingInputs as RuntimeInput[])
      .filter(input => !answeredQuestions.has(input.id))
      .map((input) => ({ input, card: runtimeInputQuestions(input) }))
      .find((entry) => entry.card);
    const appSecretsPrompt = (view.pendingInputs as RuntimeInput[])
      .map((input) => runtimeInputAppSecrets(input))
      .find((entry): entry is RuntimeAppSecretsPrompt => Boolean(entry)) ?? null;
    const newestSeen = newestSeenIndexRef.current;
    let lastError: RuntimeThreadState["lastError"] = null;
    for (let position = view.messages.length - 1; position >= 0; position--) {
      const message = view.messages[position] as { role?: string; stopReason?: string; errorMessage?: string };
      if (message.role === "user") break;
      if (message.role === "assistant" && message.stopReason === "error" && message.errorMessage) {
        const index = view.indexes[position];
        if (newestSeen === null || index <= newestSeen) break;
        lastError = { id: `rt-error:${index}`, error: message.errorMessage, billingSource: null, provider: null, status: null, errorType: null };
        break;
      }
    }
    const outcomeError = view.lastOutcome?.error || runtimeSpendLimitError(view.lastOutcome?.stopped);
    if (!lastError && view.lastOutcome && outcomeError) {
      lastError = { id: `rt-outcome:${view.lastOutcome.id}`, error: outcomeError, billingSource: null, provider: null, status: null, errorType: null };
    }
    // The refusal of the thread's first message, while nothing reached the agent after it.
    if (!lastError && seed?.startError) {
      lastError = { id: seed.startError.id, error: seed.startError.error, billingSource: null, provider: null, status: null, errorType: null };
    }
    return {
      currentTodos: latestRuntimeTodos(view.messages) ?? [],
      contextUsedPercent: null,
      pendingQuestion: question ? { questionId: question.input.id, questions: question.card!.questions } : null,
      pendingAppSecretsPrompt: appSecretsPrompt,
      connectionSetupPrompt: null,
      lastError,
      modelFallbackNotice: fallbackNotice ?? null,
    };
  }, [view, fallbackNotice, seed, answeredQuestions]);

  // Deltas re-derive the state every frame; hand it on only when it changed.
  const lastStateRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const key = JSON.stringify(agentState);
    if (key === lastStateRef.current) return;
    lastStateRef.current = key;
    callbacks.current.onStateUpdate(agentState);
  }, [enabled, agentState, callbacks]);

  /** Sends that failed in a row, and the pending reopen after them (see `reconnect`). */
  const sendFailuresRef = useRef(0);
  const reopenRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (reopenRef.current !== null) window.clearTimeout(reopenRef.current);
  }, []);
  const call = useCallback(async (method: string, args: unknown[] = [], options?: { timeout?: number }): Promise<any> => {
    if (!base) throw new Error("No thread");
    switch (method) {
      case "sendMessage": {
        const [text, clientMessageId] = args as [string, string];
        const requestedAgent = agentIdRef.current;
        // A retry of the same message keeps its one entry.
        if (!sentRef.current.some((entry) => entry.clientMessageId === clientMessageId)) {
          const known = latestViewRef.current;
          sentRef.current.push({
            clientMessageId,
            text,
            afterIndex: maxIndex(known.indexes),
            steering: known.running || known.partial !== null,
          });
          countSend();
        }
        let sent;
        try {
          sent = await request(`${base}/messages${query}`, { text, clientMessageId }, options?.timeout);
          // A malformed success is ambiguous. A definitive refusal (including
          // an HTML 403) must not start an automatic retry loop.
          if (sent.status >= 500 || (sent.ok && !["accepted", "busy", "error"].includes(sent.data?.status))) {
            throw new Error(typeof sent.data?.error === "string" ? sent.data.error : `Invalid send response (HTTP ${sent.status})`);
          }
        } catch (error) {
          if (sentRef.current.some(send => send.clientMessageId === clientMessageId)) sendFailuresRef.current++;
          throw error;
        }
        sendFailuresRef.current = 0;
        const result = sent.ok || sent.data?.status === "error" || sent.data?.status === "busy"
          ? sent.data
          : { status: "error", error: sent.data?.error || `Could not send the message (HTTP ${sent.status}).` };
        if (result.status === "accepted") {
          const current = latestViewRef.current;
          if (!current.running && current.lastOutcome?.id !== clientMessageId &&
              sentRef.current.some(entry => entry.clientMessageId === clientMessageId)) setSubmittedId(clientMessageId);
          if (typeof result.agentId === "string") {
            setAgentId((current) => current === requestedAgent ? result.agentId as string : current);
          }
          const fallback = result.fallback as { fromModel: string; toModel: string; reason: "hosted_credits_exhausted" | "hosted_subscription_unavailable" } | null;
          if (fallback) setFallbackNotice({ id: `rt-fallback:${clientMessageId}`, ...fallback, createdAt: Date.now() });
        } else {
          sentRef.current = sentRef.current.filter((entry) => entry.clientMessageId !== clientMessageId);
          countSend();
        }
        return result;
      }
      case "requestStop": {
        const stopped = await request(`${base}/stop${query}`, undefined, options?.timeout);
        if (!stopped.ok || stopped.data?.stopped !== true) {
          toast.error(typeof stopped.data?.error === "string" ? stopped.data.error : "Couldn’t confirm that the chat stopped. Try again.");
        }
        return undefined;
      }
      case "answerQuestion": {
        const [questionId, answers] = args as [string, Record<string, unknown>];
        const input = (latestViewRef.current.pendingInputs as RuntimeInput[]).find((entry) => entry.id === questionId);
        const card = input ? runtimeInputQuestions(input) : null;
        if (!card) return undefined;
        const answered = await postJson(`${base}/inputs/${encodeURIComponent(questionId)}${query}`, card.answer(answers));
        // Only the turn's actor (or the input's audience) may answer: say so.
        if (isAlreadyAnswered(answered.status, answered.data?.code)) {
          // Chat suppresses this card on submit. Drop it from the local view, too.
          setAnsweredQuestions(current => new Set(current).add(questionId));
          toast.info("This question was already answered in another tab.");
        } else if (!answered.ok) {
          toast.error(answered.status === 403
            ? "Only the person who started this turn can answer this question."
            : typeof answered.data?.error === "string" ? answered.data.error : "Could not send your answer.");
        }
        return undefined;
      }
      case "resolveAppSecretsPrompt": {
        const [inputId, accepted] = args as [string, boolean];
        const answered = await postJson(
          `${base}/inputs/${encodeURIComponent(inputId)}${query}`,
          accepted ? { action: "accept", content: { saved: true } } : { action: "decline" },
        );
        if (!answered.ok) {
          toast.error(answered.status === 403
            ? "Only the person who started this turn can respond to this prompt."
            : typeof answered.data?.error === "string" ? answered.data.error : "Could not resume the agent.");
        }
        return undefined;
      }
      // The next send configures the agent with the thread's model.
      case "refreshModel":
        return undefined;
      default:
        throw new Error(`${method} is not available on runtime threads`);
    }
  }, [base, query, request]);

  const client = useMemo<RuntimeThreadClient>(() => ({
    readyState: enabled ? OPEN : CLOSED,
    transport: "poll",
    send: () => {},
    // A send whose response was lost: open again after a pause, which resends
    // Chat's queued messages under the same ids (the runtime deduplicates them).
    // One reopen at a time, however many failures ask for it, and a longer pause
    // for each send that failed in a row: otherwise every failed resend adds a loop.
    reconnect: () => {
      if (reopenRef.current !== null) return;
      const delay = Math.min(RECONNECT_DELAY_MS * 2 ** sendFailuresRef.current, MAX_RECONNECT_DELAY_MS);
      reopenRef.current = window.setTimeout(() => {
        reopenRef.current = null;
        callbacks.current.onOpen();
      }, delay);
    },
    call: call as RuntimeThreadClient["call"],
  }), [enabled, call, callbacks]);

  const streaming = view.running || view.partial !== null;
  const chat = useMemo<RuntimeThreadChat>(() => ({
    messages: rendered.messages,
    // Streaming once a turn row streams; before its first token the run (or
    // this tab's send) is submitted.
    status: rendered.streamingMessageId !== null ? "streaming" : streaming || submittedId !== null ? "submitted" : "ready",
    isStreaming: streaming,
    isStallClamped: false,
    streamingMessageId: rendered.streamingMessageId,
  }), [rendered, streaming, submittedId]);

  const loadOlder = useCallback(async () => {
    const watcher = watcherRef.current;
    // The loader's page can say there is older history before the watcher has
    // read its own first page; until then it has nowhere to page from. Say so
    // rather than let the click do nothing.
    if (!watcher || !watcher.state.loaded) throw new Error("The chat's history is still loading");
    let loaded = false;
    for (let pages = 0; pages < MAX_OLDER_PAGES_PER_LOAD; pages++) {
      const oldest = watcher.state.indexes[0];
      if (!(await watcher.loadOlder())) break;
      loaded = true;
      // A page of tool calls and results folds into the work already shown, so
      // the click would look like it did nothing: read on to a prompt.
      if (olderPageHasPrompt(watcher.state.messages, watcher.state.indexes, oldest)) break;
    }
    return loaded;
  }, []);

  // A long run's tool calls can fill the newest page, leaving the chat with no
  // prompt on screen: read back to the prompt once, when the chat opens.
  const autoOlderRef = useRef<string | null>(null);
  useEffect(() => {
    // The watcher's own history, not the loader's page it may still be showing.
    const watched = watcherRef.current?.state;
    if (!agentId || autoOlderRef.current === agentId || !watched?.loaded || watched.messages.length === 0) return;
    autoOlderRef.current = agentId;
    if (!watched.hasOlder || watched.messages.some((message) => (message as { role?: string }).role === "user")) return;
    loadOlder().catch((error) => console.warn("[runtime-thread] could not read back to the last prompt", error));
  }, [agentId, view, loadOlder]);

  return { client, chat, hasOlder: view.hasOlder, loadOlder, reconnecting };
}
