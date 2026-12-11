// Runs inside the generated project after its production build.
import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./build/server/worker.js";
import { fromSnapshot } from "./app/lib/chat-state";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentChat } from "./app/components/chat/agent-chat";
import { useAgentChat, reduceChatEvent } from "./app/lib/use-agent-chat";
import { handleAgentToolsRequest } from "./app/lib/agent-tools.server";

const origin = "https://example.camelai.app";
const toolsUrl = origin + "/__camelai/agent-tools";
const identity = { agent: "chat-test", actor: "visitor-test", subject: null, runId: "r", toolCallId: "c", context: { label: "día" } };
const identityHeader = (fields = {}) => Buffer.from(JSON.stringify({ ...identity, ...fields })).toString("base64url");
const header = identityHeader();
const empty = { conversationId: "c", cursor: 4, messages: [], pendingInput: null, activeRun: null };
const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const call = (body, identityHeader = header) => new Request(toolsUrl, {
  method: "POST", headers: { "x-camelai-agent-identity": identityHeader }, body: JSON.stringify(body),
});

test("the tool endpoint authenticates every request and handles batched calls, notifications and tool errors", async () => {
  for (const malformed of ["", "bad!", Buffer.from('{"agent":"a"}').toString("base64url"), identityHeader({ approval: true }), identityHeader({ origin: [] })]) {
    const reply = await handleAgentToolsRequest(call(rpc("ping"), malformed), {});
    assert.equal(reply.status, 401);
    assert.equal((await reply.json()).error.code, -32001);
  }
  for (const fields of [{ approval: null, origin: null }, { approval: { input: "i", by: { id: "reviewer" }, at: 123 }, origin: { channel: "slack" } }]) {
    const reply = await handleAgentToolsRequest(call(rpc("ping"), identityHeader(fields)), {});
    assert.deepEqual((await reply.json()).result, {});
  }
  const batch = [rpc("initialize", {}), rpc("tools/list", {}, 2),
    rpc("tools/call", { name: "get_current_time", arguments: { timeZone: "America/Chicago" }, _meta: { "agent-runtime/callId": "c" } }, 3),
    rpc("tools/call", { name: "get_current_time", arguments: { timeZone: "invalid/zone" } }, 4),
    { jsonrpc: "2.0", method: "notifications/initialized" }, rpc("other", {}, 5), rpc("ping", {}, 6),
    rpc("tools/call", { name: "constructor" }, 7),
    rpc("tools/call", { name: "get_current_time", arguments: { identity } }, 8)];
  // Exercise the built Worker entry. Asset and loader paths must not handle this request.
  const reply = await worker.fetch(call(batch), {}, {});
  const [init, list, time, failed, unknown, ping, inherited, forged] = await reply.json();
  assert.partialDeepStrictEqual(init.result, { capabilities: { tools: {} }, serverInfo: { name: "app" } });
  assert.partialDeepStrictEqual(list.result.tools[0], { name: "get_current_time", inputSchema: { type: "object" } });
  assert.ok(!Object.hasOwn(list.result.tools[0], "label"));
  assert.partialDeepStrictEqual(time.result.structuredContent, { timeZone: "America/Chicago" });
  assert.equal(new Date(time.result.structuredContent.iso).toISOString(), time.result.structuredContent.iso);
  assert.deepEqual(JSON.parse(time.result.content[0].text), time.result.structuredContent);
  assert.equal(failed.result.isError, true);
  assert.ok(failed.result.content[0].text);
  assert.partialDeepStrictEqual(unknown, { id: 5, error: { code: -32601 } });
  assert.deepEqual(ping.result, {});
  assert.equal(inherited.error.code, -32602);
  assert.equal(forged.error.code, -32602);
  const notification = await handleAgentToolsRequest(call({ jsonrpc: "2.0", method: "notifications/initialized" }), {});
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), "");
  for (const method of ["GET", "DELETE"]) {
    assert.equal((await worker.fetch(new Request(toolsUrl, { method, headers: { "x-camelai-agent-identity": header } }), {}, {})).status, 405);
  }
});

test("the reducer replays named SSE frames once and keeps prompts and tool activity with their runs", () => {
  let chat = fromSnapshot({ ...empty, messages: [{ role: "user", id: "optimistic", text: "Time?", pending: true }] });
  const apply = (seq, type, data, runId = "run-a") => {
    chat = reduceChatEvent(chat, { seq, type, data, runId, createdAt: 100 });
  };
  apply(5, "run_queued", { queueMode: "each" });
  apply(6, "run_started", { prompt: "Time?" });
  apply(7, "thinking_start", { contentIndex: 0 });
  apply(8, "text_delta", { delta: "It " });
  apply(9, "text_delta", { delta: "is" });
  const beforeReplay = chat;
  apply(9, "text_delta", { delta: "is" });
  assert.equal(chat, beforeReplay);
  assert.deepEqual(chat.messages.map((m) => m.text), ["Time?", "It is"]);
  apply(10, "tool_call_start", { callId: "c", name: "app__get_current_time" });
  assert.deepEqual(chat.messages[1].tools[0], { id: "c", name: "app__get_current_time", label: "Checking the time", status: "running" });
  apply(11, "tool_call_end", { callId: "c", name: "app__get_current_time", ok: false });
  assert.equal(chat.messages[1].tools[0].status, "error");
  apply(12, "input_required", { input: { id: "q", kind: "question", prompt: { question: "Where?", options: ["Paris"] } } });
  assert.deepEqual(chat.pendingInput, { id: "q", kind: "question", question: "Where?", options: ["Paris"], toolName: null });
  apply(13, "input_resolved", { id: "q", status: "answered" });
  assert.equal(chat.pendingInput, null);
  apply(14, "run_completed", { text: "The final time." });
  assert.partialDeepStrictEqual(chat.messages[1], { text: "The final time.", streaming: false });
  assert.deepEqual(chat.openRuns, []);
  apply(15, "run_started", { prompt: "And tomorrow?" }, "b");
  apply(16, "run_failed", { error: { code: "model_error", message: "Model unavailable" } }, "b");
  assert.equal(chat.messages.at(-1).error, "Model unavailable");
  assert.equal(chat.error, "Model unavailable");
  apply(17, "run_queued", {}, "c");
  apply(18, "run_cancelled", {}, "c");
  assert.partialDeepStrictEqual(chat.messages.at(-1), { stopped: true, streaming: false });
  assert.deepEqual(chat.openRuns, []);
});

test("the built resource routes use one visitor agent, restore history, forward SSE bytes, and rotate the cookie", async () => {
  const seen = [];
  let respond = () => Response.json({ error: { code: "agent_not_found", message: "Missing" } }, { status: 404 });
  const env = { CAMELRUN: { async fetch(req) {
    const call = { url: new URL(req.url), method: req.method, body: req.method === "GET" ? null : await req.json(), headers: req.headers, signal: req.signal };
    seen.push(call);
    return respond(call);
  } } };
  const oldId = "12345678-1234-4000-8000-123456789abc";
  const legacy = "agent_conversation=" + oldId;
  let cookie = legacy + "; __host-agent_conversation=" + oldId + "; unrelated=__Host-agent_conversation=" + oldId;
  const route = (path, body, headers = {}, signal, appOrigin = origin) => worker.fetch(new Request(appOrigin + "/api/chat/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, signal,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, {});
  const first = await route("state");
  const state = await first.json();
  const cookiePair = "__Host-agent_conversation=" + state.conversationId;
  assert.equal(first.headers.get("Set-Cookie"), cookiePair + "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000");
  assert.notEqual(state.conversationId, oldId);
  cookie = legacy + "; " + cookiePair;
  assert.equal(first.headers.get("Access-Control-Allow-Origin"), null);
  assert.deepEqual(state, { ...empty, cursor: 0, conversationId: state.conversationId });
  const agentKey = "chat-" + state.conversationId;
  const actor = "visitor-" + state.conversationId;
  const base = "/v2/agents/" + agentKey;
  assert.deepEqual(seen.map((r) => r.method + r.url.pathname), ["GET" + base]);
  const claimed = { "X-Conversation-Id": state.conversationId };
  const changed = async (response, current) => {
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "conversation_changed", conversationId: current });
    assert.equal(response.headers.get("Set-Cookie"), null);
  };
  for (const path of ["messages", "stop", "inputs/inp", "new"]) {
    for (const [headers, status, error] of [
      [{ "Sec-Fetch-Site": "same-site" }, 403, "Requests to the chat must come from this app's own page."],
      [{ Origin: "https://sibling.camelai.app" }, 403, "Requests to the chat must come from this app's own page."],
      [{ "Content-Type": "text/plain" }, 415, "Requests to the chat must send JSON."],
    ]) {
      const response = await route(path, {}, headers);
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error });
      assert.equal(response.headers.get("Set-Cookie"), null);
    }
    await changed(await route(path, {}, { "X-Conversation-Id": oldId }), state.conversationId);
  }
  await changed(await route("state", undefined, { cookie: legacy, ...claimed }), null);
  await changed(await route("events?after=100&conversation=" + oldId), state.conversationId);
  assert.equal(seen.length, 1);
  for (const text of [" ", "x".repeat(16001)]) {
    assert.equal((await route("messages", { text, clientMessageId: "client-id" })).status, 400);
  }
  assert.equal(seen.length, 1);

  const input = { id: "inp", kind: "approval", status: "pending", prompt: { tool: "app__get_current_time", message: "Approve the clock?" } };
  const run = { id: "r", status: "input_required", text: "Partial", toolCalls: [], inputs: [input] };
  const wire = ": connected\n\nid: 43\nevent: text_delta\ndata: {\"seq\":43,\"runId\":\"r\",\"type\":\"text_delta\",\"data\":{\"delta\":\"☀\"}}\n\n";
  respond = ({ url, headers }) => {
    const path = url.pathname.slice(base.length);
    if (path === "") return Response.json({ id: agentKey, key: agentKey });
    if (path === "/runs") return Response.json({ ...run, activeRunId: null, cursor: 42, runs: [run] });
    if (path === "/inputs") return Response.json({ runs: [run] });
    if (path === "/history") return Response.json({ messages: [
      { seq: 10, role: "user", runId: "r", content: { text: "Time?" } },
      { seq: 11, role: "assistant", runId: "r", content: { toolCalls: [{ id: "tc", name: "app__get_current_time", args: {}, argumentsJson: "{}" }] } },
      { seq: 12, role: "tool", runId: "r", content: { toolCallId: "tc", toolName: "app__get_current_time", text: "UTC" } },
    ] });
    if (path === "/events") return headers.get("Accept") === "text/event-stream" ? new Response(wire) : Response.json({ nextAfter: 41, events: [] });
    if (path === "/inputs/inp") return Response.json(run);
    if (path === "/abort") return Response.json({ aborted: true });
    throw new Error("Unexpected upstream call " + url);
  };
  const httpOrigin = origin.replace("https:", "http:");
  const sent = await route("messages", { text: "Time?", clientMessageId: "stable" },
    { ...claimed, "Sec-Fetch-Site": "same-origin", Origin: httpOrigin, "Content-Type": "application/json; charset=utf-8" },
    undefined, httpOrigin);
  assert.deepEqual(await sent.json(), { runId: "r" });
  assert.partialDeepStrictEqual(seen.at(-2), { method: "PUT", body: { builtins: ["web_search", "web_fetch"], mcpServers: [
    { name: "app", auth: { type: "runtime" }, url: toolsUrl, deferred: false },
  ] } });
  assert.ok(!Object.hasOwn(seen.at(-2).body, "model"));
  assert.deepEqual(seen.at(-1).body, { prompt: "Time?", idempotencyKey: "stable", actor, wait: false });
  const resumed = await (await route("state")).json();
  assert.equal(seen.at(-1).url.searchParams.get("before"), "latest");
  assert.equal(seen.at(-1).url.searchParams.get("limit"), "50");
  assert.partialDeepStrictEqual(resumed, { conversationId: state.conversationId, cursor: 42, activeRun: { id: "r", status: "input_required" },
    pendingInput: { id: "inp", kind: "approval", question: "Approve the clock?", options: [], toolName: "app__get_current_time" } });
  assert.deepEqual(resumed.messages.map((m) => m.text), ["Time?", "Partial"]);
  assert.deepEqual(resumed.messages[1].tools, [{ id: "tc", name: "app__get_current_time", label: "Checking the time", status: "done" }]);
  const ctrl = new AbortController();
  const stream = await route("events?after=1&conversation=" + state.conversationId, undefined, { "Last-Event-ID": "42" }, ctrl.signal);
  assert.equal(stream.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(seen.at(-1).url.search, "?after=42&follow=1");
  assert.equal(seen.at(-1).headers.get("Last-Event-ID"), "42");
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  assert.equal(stream.headers.get("cache-control"), "no-cache, no-transform");
  assert.equal(await stream.text(), wire);
  ctrl.abort();
  assert.equal(seen.at(-1).signal.aborted, true);
  await route("inputs/inp", { approved: false, actor: "other" });
  assert.deepEqual(seen.at(-1).body, { approved: false, actor });
  assert.deepEqual(await (await route("stop", {})).json(), { aborted: true });

  respond = ({ method }) => method === "PUT" ? Response.json({ id: agentKey, key: agentKey })
    : Response.json({ error: { code: "app_agent_busy", message: "Plan limit reached." } }, {
      status: 429, headers: { "Retry-After": "7" },
    });
  const busy = await route("messages", { text: "Hi", clientMessageId: "stable" }, claimed);
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get("Retry-After"), "7");
  assert.deepEqual(await busy.json(), { code: "app_agent_busy", error: "Your message didn't send because the assistant is busy. We put it back in the box so you can try again in a minute." });

  respond = () => Response.json({ error: { code: "credits_exhausted", message: "No credits left" } }, { status: 402 });
  for (const [path, body] of [["messages", { text: "Hi", clientMessageId: "again" }], ["state"], ["events?after=4"]]) {
    const failed = await route(path, body);
    assert.equal(failed.status, 402);
    // A funding refusal never shows the workspace's balance to the visitor.
    assert.deepEqual(await failed.json(), { error: "The assistant is unavailable right now. Please try again later." });
  }
  respond = () => Response.json({ error: { code: "tenant_not_found", message: "Unknown tenant" } }, { status: 404 });
  const missingTenant = await route("state");
  assert.equal(missingTenant.status, 404);
  assert.deepEqual(await missingTenant.json(), { error: "Unknown tenant" });
  const fresh = await route("new", {}, claimed);
  const next = (await fresh.json()).conversationId;
  assert.notEqual(next, state.conversationId);
  cookie = fresh.headers.get("Set-Cookie").split(";")[0];
  assert.equal(cookie, "__Host-agent_conversation=" + next);
  const before = seen.length;
  await changed(await route("messages", { text: "old tab", clientMessageId: "stale" }, claimed), next);
  await changed(await route("events?conversation=" + state.conversationId, undefined, { "Last-Event-ID": "42" }), next);
  assert.equal(seen.length, before);
});

async function mountChat(t, onRender) {
  const dom = new JSDOM("<div id='root'></div>", { url: origin });
  const streams = [];
  class Source extends EventTarget {
    static OPEN = 1;
    static CLOSED = 2;
    readyState = Source.OPEN;
    constructor(url) { super(); this.url = url; streams.push(this); }
    close() { this.readyState = Source.CLOSED; }
    frame(seq, type, data) {
      this.dispatchEvent(new MessageEvent(type, { lastEventId: String(seq), data: JSON.stringify({ seq, runId: "r", type, data }) }));
    }
  }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, EventSource: Source });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  function Chat() { onRender(useAgentChat({ endpoint: "/demo" })); return null; }
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of ["window", "document", "IS_REACT_ACT_ENVIRONMENT", "EventSource"]) delete globalThis[key];
    assert.ok(streams.every((stream) => stream.readyState === Source.CLOSED));
  });
  await act(async () => { root.render(createElement(Chat)); });
  return streams;
}

test("a busy send keeps its optimistic message and retries the same submission after Retry-After", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const posts = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/demo/state") return Response.json({ ...empty, cursor: 0 });
    posts.push(JSON.parse(init.body));
    return posts.length === 1 ? Response.json({ error: "Your message didn't send because the assistant is busy. We put it back in the box so you can try again in a minute.", code: "app_agent_busy" },
      { status: 429, headers: { "Retry-After": "7" } }) : Response.json({ runId: "accepted" });
  });
  let chat, sending;
  await mountChat(t, current => { chat = current; });
  await act(async () => { sending = chat.send("Hello"); });
  assert.equal(chat.status, "submitting");
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.error, null);
  assert.partialDeepStrictEqual(chat.messages[0], { text: "Hello", pending: true });
  const view = JSDOM.fragment(renderToStaticMarkup(createElement(AgentChat, { chat })));
  // Waiting for a slot is a calm status, not an error.
  assert.equal(view.querySelector('form [role="status"]').textContent,
    "The assistant is busy. Keep this page open and your message will send automatically.");
  assert.equal(view.querySelector('form [role="alert"]'), null);
  // An error left from an earlier attempt does not sit beside the waiting status.
  const stale = JSDOM.fragment(renderToStaticMarkup(createElement(AgentChat, { chat: { ...chat, error: "Earlier failure." } })));
  assert.equal(stale.querySelector('form [role="status"]').textContent,
    "The assistant is busy. Keep this page open and your message will send automatically.");
  assert.equal(stale.querySelector('form [role="alert"]'), null);
  await act(async () => { t.mock.timers.tick(6999); });
  assert.equal(posts.length, 1);
  await act(async () => { t.mock.timers.tick(1); await sending; });
  assert.deepEqual(posts, [posts[0], posts[0]]);
  assert.deepEqual(chat.messages, [{ role: "user", id: "user-accepted", text: "Hello" }]);
  assert.equal(chat.error, null);
});

test("a busy send defaults to five seconds and returns to the normal failure state at two minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let attempts = 0, chat, sending;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/demo/state") return Response.json({ ...empty, cursor: 0 });
    attempts++;
    return Response.json({ error: "Your message didn't send because the assistant is busy. We put it back in the box so you can try again in a minute.", code: "app_agent_busy" }, {
      status: 429, headers: attempts === 1 ? {} : { "Retry-After": "180" },
    });
  });
  await mountChat(t, current => { chat = current; });
  await act(async () => { sending = chat.send("Hello"); t.mock.timers.tick(0); });
  await act(async () => { t.mock.timers.tick(4999); });
  assert.equal(attempts, 1);
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(attempts, 2);
  await act(async () => { t.mock.timers.tick(115_000); await sending; });
  assert.equal(attempts, 2);
  assert.equal(chat.error, "Your message didn't send because the assistant is busy. We put it back in the box so you can try again in a minute.");
  assert.equal(chat.status, "error");
  assert.deepEqual(chat.messages, []);
  // The visitor's text comes back so nothing they typed is lost.
  assert.equal(chat.draft, "Hello");
});

test("a fresh visitor stays idle until the first send and sees only the friendly live failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const requests = [];
  let accept;
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url);
    if (url === "/demo/state") return Response.json({ ...empty, cursor: 0 });
    assert.equal(url, "/demo/messages");
    return new Promise((resolve) => { accept = () => resolve(Response.json({ runId: "r" })); });
  });
  let chat;
  const renders = [];
  const streams = await mountChat(t, (current) => {
    chat = current;
    renders.push({ status: chat.status, firstMessage: chat.messages[0]?.text });
  });
  assert.equal(chat.status, "idle");
  assert.equal(streams.length, 0);
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.equal(streams.length, 0);
  assert.deepEqual(requests, ["/demo/state"]);

  renders.length = 0;
  let sending;
  await act(async () => { sending = chat.send("Hi"); });
  assert.partialDeepStrictEqual(chat.messages[0], { role: "user", text: "Hi", pending: true });
  assert.equal(streams.length, 0);
  await act(async () => { accept(); await sending; });
  assert.deepEqual(chat.messages, [{ role: "user", id: "user-r", text: "Hi" }]);
  assert.equal(chat.status, "thinking");
  assert.deepEqual(streams.map((stream) => stream.url), ["/demo/events?after=0&conversation=c"]);
  const [stream] = streams;
  await act(async () => {
    stream.frame(1, "run_started", { prompt: "Hi" });
    stream.frame(2, "text_delta", { delta: "Hello" });
  });
  assert.equal(chat.status, "streaming");
  assert.deepEqual(chat.messages.map((message) => message.text), ["Hi", "Hello"]);
  assert.ok(renders.every((render) => render.status !== "loading" && render.firstMessage === "Hi"));
  assert.deepEqual(requests, ["/demo/state", "/demo/messages"]);

  const raw = { code: "mcp_error", message: `MCP server 'app' HTTP 503: {"jsonrpc":"2.0"}` };
  const log = t.mock.method(console, "error", () => {});
  await act(async () => { stream.frame(3, "run_failed", { error: raw }); });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["Assistant reply failed:", raw]]);
  assert.equal(chat.messages.at(-1).error, raw.message);
  const view = JSDOM.fragment(renderToStaticMarkup(createElement(AgentChat, { chat })));
  assert.equal(view.querySelector('[role="alert"]').textContent, "The assistant couldn't finish this reply. Please try again.");
  assert.ok(!view.textContent.includes(raw.message));
});

test("a send recovers a failed state read and restores failed replies without logging history", async (t) => {
  const requests = [];
  const requestError = "The assistant is unavailable right now. Please try again later.";
  const history = [{ id: "r", role: "assistant", text: "", tools: [], streaming: false, error: "Internal failure" }];
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url);
    if (url === "/demo/new") return Response.json({ conversationId: "next" });
    if (url === "/demo/messages") return Response.json({ runId: "r" });
    assert.equal(url, "/demo/state");
    if (requests.length === 1) return Response.json({ ...empty, cursor: 0 });
    if (!requests.includes("/demo/messages")) return Response.json({ error: requestError }, { status: 503 });
    return Response.json({ ...empty, conversationId: "next", messages: history });
  });
  let chat;
  const streams = await mountChat(t, (current) => { chat = current; });
  await act(async () => { await chat.newConversation(); });
  assert.equal(streams.length, 0);
  const view = JSDOM.fragment(renderToStaticMarkup(createElement(AgentChat, { chat })));
  assert.equal(view.querySelector('form [role="alert"]').textContent, requestError);
  const log = t.mock.method(console, "error", () => {});
  await act(async () => { await chat.send("Hi"); });
  assert.deepEqual(requests, ["/demo/state", "/demo/new", "/demo/state", "/demo/messages", "/demo/state"]);
  assert.deepEqual(chat.messages, history);
  assert.deepEqual(streams.map((stream) => stream.url), ["/demo/events?after=4&conversation=next"]);
  assert.equal(log.mock.callCount(), 0);
});

test("the browser hook hydrates, streams, answers, stops, changes conversations and closes its source", async (t) => {
  const posts = [];
  const requests = [];
  let snapshot = { ...empty, messages: [{ id: "old", role: "user", text: "Earlier" }] };
  let accept;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const id = init.headers.get("X-Conversation-Id");
    requests.push({ url, id });
    const changed = () => Response.json({ error: "conversation_changed", conversationId: snapshot?.conversationId ?? null }, { status: 409 });
    if (url === "/demo/state") {
      if (id !== null && id !== snapshot?.conversationId) return changed();
      snapshot ??= { ...empty, conversationId: "after-clear", cursor: 0 };
      return Response.json(snapshot);
    }
    assert.equal(init.method, "POST");
    assert.equal(init.headers.get("Content-Type"), "application/json");
    posts.push(JSON.parse(init.body));
    if (url === "/demo/messages") return new Promise((resolve) => {
      accept = () => resolve(id !== snapshot.conversationId ? changed() : Response.json({ runId: "r" }));
    });
    if (id !== snapshot.conversationId) return changed();
    if (url === "/demo/new") {
      snapshot = { ...empty, conversationId: "next", cursor: 0 };
      return Response.json({ conversationId: snapshot.conversationId });
    }
    return Response.json({});
  });
  let chat;
  const streams = await mountChat(t, (current) => { chat = current; });
  assert.equal(chat.status, "idle");
  assert.deepEqual(chat.messages, snapshot.messages);
  const stream = streams[0];
  assert.equal(stream.url, "/demo/events?after=4&conversation=c");
  assert.deepEqual(requests, [{ url: "/demo/state", id: null }]);
  let sending;
  await act(async () => { sending = chat.send("Hi"); });
  assert.equal(chat.status, "submitting");
  assert.deepEqual(requests.at(-1), { url: "/demo/messages", id: "c" });
  assert.equal(chat.messages.at(-1).pending, true);
  assert.match(posts[0].clientMessageId, /^[0-9a-f-]{36}$/);
  await act(async () => { accept(); await sending; });
  assert.equal(chat.status, "thinking");
  assert.equal(chat.busy, true);
  assert.ok(!chat.messages.at(-1).pending);
  await act(async () => { stream.frame(5, "run_started", { prompt: "Hi" }); stream.frame(6, "text_delta", { delta: "Where" }); });
  assert.deepEqual(chat.messages.map((message) => message.text), ["Earlier", "Hi", "Where"]);
  assert.equal(chat.status, "streaming");
  await act(async () => { stream.frame(7, "input_required", { inputId: "q", kind: "question", prompt: { question: "Where?" } }); });
  assert.equal(chat.status, "waiting_for_input");
  await act(async () => { await chat.answer({ answer: "Paris" }); });
  assert.deepEqual(posts.at(-1), { answer: "Paris" });
  assert.deepEqual(requests.at(-1), { url: "/demo/inputs/q", id: "c" });
  await act(async () => { stream.frame(8, "input_resolved", { id: "q", status: "answered" }); await chat.stop(); });
  assert.deepEqual(requests.at(-1), { url: "/demo/stop", id: "c" });
  await act(async () => { stream.frame(9, "run_cancelled", {}); });
  assert.equal(chat.busy, false);
  assert.equal(chat.messages.at(-1).stopped, true);
  await act(async () => { await chat.newConversation(); stream.frame(10, "text_delta", { delta: "stale" }); });
  assert.equal(stream.readyState, EventSource.CLOSED);
  assert.deepEqual(requests.slice(-2), [{ url: "/demo/new", id: "c" }, { url: "/demo/state", id: "next" }]);
  assert.equal(streams.length, 1);
  assert.deepEqual(chat.messages, []);
  await act(async () => { sending = chat.send("Hello again"); });
  await act(async () => { accept(); await sending; });
  const nextStream = streams.at(-1);
  assert.equal(nextStream.url, "/demo/events?after=0&conversation=next");
  await act(async () => { nextStream.frame(1, "run_completed", { text: "Welcome back" }); });

  // The visitor can start another draft while a send is in flight.
  await act(async () => { chat.setDraft("  Still here?  "); });
  await act(async () => { sending = chat.send(chat.draft); });
  assert.equal(chat.draft, "");
  await act(async () => { chat.setDraft("One more thing"); });
  snapshot = { ...empty, conversationId: "other-tab", cursor: 2,
    messages: [{ id: "new-user", role: "user", text: "In the other tab" }] };
  await act(async () => { accept(); await sending; });
  assert.equal(chat.draft, "  Still here?  \nOne more thing");
  assert.equal(chat.error, null);
  assert.equal(chat.status, "idle");
  assert.deepEqual(chat.messages, snapshot.messages);
  assert.deepEqual(requests.slice(-2), [{ url: "/demo/messages", id: "next" }, { url: "/demo/state", id: "other-tab" }]);
  assert.equal(nextStream.readyState, EventSource.CLOSED);
  const otherStream = streams.at(-1);
  assert.equal(otherStream.url, "/demo/events?after=2&conversation=other-tab");

  // EventSource exposes no HTTP status. Its state probe detects a second rotation.
  await act(async () => { otherStream.frame(80, "text_delta", { delta: "earlier" }); });
  snapshot = { ...empty, conversationId: "latest", cursor: 1 };
  otherStream.readyState = EventSource.CLOSED;
  await act(async () => { await Promise.all([otherStream.onerror(), otherStream.onerror()]); });
  assert.deepEqual(requests.slice(-2), [{ url: "/demo/state", id: "other-tab" }, { url: "/demo/state", id: "latest" }]);
  assert.equal(streams.at(-1).url, "/demo/events?after=1&conversation=latest");
  await act(async () => {
    otherStream.frame(81, "text_delta", { delta: "stale" });
    streams.at(-1).frame(2, "text_delta", { delta: "fresh" });
  });
  assert.equal(chat.messages.at(-1).text, "fresh");
  assert.equal(chat.draft, "  Still here?  \nOne more thing");
  assert.equal(chat.error, null);

  const streamsBeforeClear = streams.length;
  snapshot = null;
  await act(async () => { await streams.at(-1).onerror(); });
  assert.deepEqual(requests.slice(-2), [{ url: "/demo/state", id: "latest" }, { url: "/demo/state", id: null }]);
  assert.equal(streams.length, streamsBeforeClear);
  assert.equal(streams.at(-1).readyState, EventSource.CLOSED);
  assert.equal(chat.status, "idle");
  assert.equal(chat.error, null);
});
