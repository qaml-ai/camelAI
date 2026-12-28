import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChatThreadSnapshotsProvider, useChatThreadSnapshots } from "@/hooks/use-chat-thread-snapshots";

describe("instant conversation snapshots", () => {
  it.each([
    ["user-2", "org-1", "ws-1"],
    ["user-1", "org-2", "ws-1"],
    ["user-1", "org-1", "ws-2"],
  ])("isolates late writes after switching to %s, %s, %s", (user, org, workspace) => {
    const reads: Array<ReturnType<typeof useChatThreadSnapshots>> = [];
    function Reader() {
      reads.push(useChatThreadSnapshots());
      return null;
    }
    const provider = (scope: string[]) => (
      <ChatThreadSnapshotsProvider scope={JSON.stringify(scope)}>
        <Reader />
      </ChatThreadSnapshotsProvider>
    );
    const initial = ["user-1", "org-1", "ws-1"];
    const page = render(provider(initial));
    const original = reads.at(-1)!;
    const latest = {
      messages: [{ role: "user" as const, id: "id", thread_id: "t", content: "private draft", created_at: 1 }],
      streamingMessageId: "answer", todos: [], runtime: true,
    };
    original.setSnapshot("t", latest);
    page.rerender(provider(initial));
    expect(reads.at(-1)!.getSnapshot("t")).toMatchObject(latest);

    page.rerender(provider([user, org, workspace]));
    expect(reads.at(-1)!.getSnapshot("t")).toBeNull();
    original.setSnapshot("t", latest);
    expect(reads.at(-1)!.getSnapshot("t")).toBeNull();
    page.rerender(provider(initial));
    expect(reads.at(-1)!.getSnapshot("t")).toBeNull();
  });
});
