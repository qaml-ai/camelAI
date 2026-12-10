import { useCallback, useEffect, useRef } from "react";
import type { LlmModel } from "@/types";
import { isLlmModel } from "@/lib/llm-provider-config";

export function modelFromThreadBroadcast(value: unknown, threadId: string): LlmModel | null {
  if (!value || typeof value !== "object") return null;
  const message = value as { type?: unknown; threadId?: unknown; model?: unknown };
  return message.type === "model" && message.threadId === threadId && isLlmModel(message.model)
    ? message.model : null;
}

export function useThreadModelChannel(
  workspaceId: string | undefined, threadId: string | undefined, onModel: (model: LlmModel) => void,
) {
  const channelRef = useRef<BroadcastChannel | null>(null);
  const listener = useRef(onModel);
  listener.current = onModel;
  useEffect(() => {
    if (!workspaceId || !threadId || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(`camelai:model:${encodeURIComponent(workspaceId)}:${encodeURIComponent(threadId)}`);
    channelRef.current = channel;
    channel.onmessage = ({ data }) => {
      const model = modelFromThreadBroadcast(data, threadId);
      if (model) listener.current(model);
    };
    return () => {
      channelRef.current = null;
      channel.close();
    };
  }, [threadId, workspaceId]);

  return useCallback((model: LlmModel) => {
    channelRef.current?.postMessage({ type: "model", threadId, model });
  }, [threadId]);
}
