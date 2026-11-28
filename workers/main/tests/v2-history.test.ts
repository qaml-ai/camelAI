/**
 * Pi messages as camelRun v2's import takes them (agent-runtime/v2-history.ts).
 *
 * Run with: bun run test:workers
 */
import { describe, expect, it } from "vitest";
import { toV2ImportMessages, v2ThreadAgentKey } from "../src/agent-runtime/v2-history";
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
  it("is the recorded key, else -v2 for a thread promoted from a v1 agent, else the thread's own", () => {
    expect(v2ThreadAgentKey("t1", { configured: { agentKey: "custom-key" } })).toBe("custom-key");
    expect(v2ThreadAgentKey("t1", { configured: { migratedFromV1AgentId: "client_1" } })).toBe("chiridion-thread-t1-v2");
    expect(v2ThreadAgentKey("t1", { configured: null })).toBe("chiridion-thread-t1");
    expect(v2ThreadAgentKey("t1")).toBe("chiridion-thread-t1");
  });
});
