import {
  createContext,
  use,
  useMemo,
  type ReactNode,
} from "react";
import type { TodoItem } from "@/components/floating-todo";
import type { Message } from "@/types";

export interface ChatThreadSnapshot {
  runtime?: boolean;
  messages: Message[];
  // Id of the assistant message that was mid-stream when this snapshot was
  // captured (null when idle).
  streamingMessageId: string | null;
  todos: TodoItem[];
  updatedAt: number;
}

interface ChatThreadSnapshotsContextValue {
  scope: string;
  getSnapshot: (threadId: string) => ChatThreadSnapshot | null;
  setSnapshot: (threadId: string, snapshot: Omit<ChatThreadSnapshot, "updatedAt">) => void;
}

const ChatThreadSnapshotsContext =
  createContext<ChatThreadSnapshotsContextValue | null>(null);

export function ChatThreadSnapshotsProvider({
  children,
  scope,
}: {
  children: ReactNode;
  scope: string;
}) {
  // Switch synchronously. A late callback from the previous workspace keeps
  // its old map and cannot populate the new account's instant-paint cache.
  const value = useMemo<ChatThreadSnapshotsContextValue>(() => {
    const snapshots = new Map<string, ChatThreadSnapshot>();
    return {
      scope,
      getSnapshot: threadId => snapshots.get(threadId) ?? null,
      setSnapshot: (threadId, snapshot) => {
        snapshots.set(threadId, { ...snapshot, updatedAt: Date.now() });
      },
    };
  }, [scope]);

  return (
    <ChatThreadSnapshotsContext.Provider value={value}>
      {children}
    </ChatThreadSnapshotsContext.Provider>
  );
}

export function useChatThreadSnapshots() {
  const context = use(ChatThreadSnapshotsContext);
  if (!context) {
    throw new Error(
      "useChatThreadSnapshots must be used within ChatThreadSnapshotsProvider",
    );
  }
  return context;
}
