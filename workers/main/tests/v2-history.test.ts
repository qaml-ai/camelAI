/**
 * Pi messages as camelRun v2's import takes them (agent-runtime/v2-history.ts).
 *
 * Run with: bun run test:workers
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEnv } from "../src/chat-thread/types";
import { pinnedV2AgentKey, toV2ImportMessages, v2ThreadAgentKey } from "../src/agent-runtime/v2-history";
import { convertTranscript, withImportNote } from "../src/agent-runtime/thread-migration";

describe("toV2ImportMessages", () => {
  it("maps user, assistant (text and tool calls), tool result and summary messages, numbering them", () => {
    const { messages, omittedImages } = toV2ImportMessages([
      { role: "compactionSummary", summary: "They talked about cats.", timestamp: 5 },
      { role: "user", content: [{ type: "text", text: "hi" }, { type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 10 },
      { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "hello" }, { type: "toolCall", id: "c1", name: "camel__ls", arguments: { path: "/" } }], timestamp: 11 },
      { role: "toolResult", toolCallId: "c1", toolName: "camel__ls", content: [{ type: "text", text: "a" }], isError: true, timestamp: 12 },
      { role: "assistant", content: [], timestamp: 13 },
      { role: "user", content: "   ", timestamp: 14 },
    ] as never);
    expect(omittedImages).toBe(1);
    expect(messages.map((message) => [message.seq, message.role, message.createdAt])).toEqual([[1, "user", 5], [2, "user", 10], [3, "assistant", 11], [4, "tool", 12]]);
    expect(messages[0].content.text).toContain("Summary of the conversation so far");
    expect(messages[0].content.text).toContain("They talked about cats.");
    expect(messages[1].content.text).toBe("hi\n[image left out of the import; see /workspace/uploads/camel-migration/original-transcript.jsonl]");
    expect(messages[2].content).toEqual({ text: "hello", toolCalls: [{ id: "c1", name: "camel__ls", argumentsJson: '{"path":"/"}', args: { path: "/" } }] });
    expect(messages[3].content).toEqual({ toolCallId: "c1", toolName: "camel__ls", text: "a", isError: true });
    expect(messages.every((message) => message.runId === null && message.tokensEst > 0)).toBe(true);
  });

  it("takes convertTranscript's output with its note, so a move and a seed import the same thing", () => {
    const converted = convertTranscript([
      { role: "user", content: "[Context Summary] earlier", timestamp: 1 },
      { role: "user", content: "later", timestamp: 2 },
    ] as never);
    const { messages } = toV2ImportMessages(withImportNote(converted.messages, false));
    expect(messages.map((message) => message.content.text)).toEqual([
      expect.stringContaining("earlier"),
      expect.stringContaining("with all of its messages"),
      "later",
    ]);
  });
});

describe("v2ThreadAgentKey", () => {
  it("is the thread's own key, for a new or moved thread's agent", () => {
    expect(v2ThreadAgentKey("t1")).toBe("chiridion-thread-t1");
  });
});

describe("pinnedV2AgentKey", () => {
  const env = { AGENT_RUNTIME_V2_API_TOKEN: "test-key", WORKER_BASE_URL: "https://camelai.dev" } as ChatEnv;
  afterEach(() => vi.restoreAllMocks());

  function fakeAgent(response: Response) {
    const paths: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      paths.push(`${init?.method ?? "GET"} ${url.origin}${url.pathname}`);
      return response.clone();
    });
    return paths;
  }

  it("is the key the row records, with no runtime call", async () => {
    const paths = fakeAgent(Response.json({}));
    expect(await pinnedV2AgentKey(env, { agentId: "agt_1", configured: { agentKey: "custom-key", migratedFromV1AgentId: "client_1" } }))
      .toEqual({ key: "custom-key", source: "recorded" });
    expect(paths).toEqual([]);
  });

  it("asks camelRun for the pinned agent's own key when the row records none (a recovered thread's -v1rec key)", async () => {
    const paths = fakeAgent(Response.json({ id: "agt_recovered", key: "chiridion-thread-t1-v1rec-1795292252046" }));
    expect(await pinnedV2AgentKey(env, { agentId: "agt_recovered", configured: { migratedFromV1AgentId: "client_1" } }))
      .toEqual({ key: "chiridion-thread-t1-v1rec-1795292252046", source: "runtime" });
    expect(paths).toEqual(["GET https://run.camelai.com/v2/agents/agt_recovered"]);
  });

  it("fails as v2_agent_missing when camelRun no longer has the pinned agent, instead of letting a PUT make another", async () => {
    fakeAgent(Response.json({ error: { code: "not_found", message: "Agent not found" } }, { status: 404 }));
    await expect(pinnedV2AgentKey(env, { agentId: "agt_gone", configured: null })).rejects.toMatchObject({ status: 409, code: "v2_agent_missing" });
  });

  it("fails as v2_agent_key_unknown when camelRun reports another agent or no key", async () => {
    fakeAgent(Response.json({ id: "agt_other", key: "chiridion-thread-t1" }));
    await expect(pinnedV2AgentKey(env, { agentId: "agt_1", configured: null })).rejects.toMatchObject({ code: "v2_agent_key_unknown" });
    vi.restoreAllMocks();
    fakeAgent(Response.json({ id: "agt_1" }));
    await expect(pinnedV2AgentKey(env, { agentId: "agt_1", configured: null })).rejects.toMatchObject({ code: "v2_agent_key_unknown" });
  });
});
