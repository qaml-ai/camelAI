import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { modelFromThreadBroadcast, useThreadModelChannel } from "@/hooks/use-thread-model-channel";
import {
  isModelVisibleForChatRuntime,
  resolveAgentFallbackOptimisticModel,
  resolveSelectedThreadModel,
  shouldIgnoreOlderThreadModelUpdate,
  shouldIgnoreStaleThreadModelResult,
} from "@/components/Chat";
import type { ModelCatalogEntry } from "@/lib/model-catalog";

const visibleCatalog = [
  { id: "deepseek-v4-auto" },
  { id: "sonnet" },
] as ModelCatalogEntry[];

describe("new-chat selected model", () => {
  it("accepts model broadcasts only for this thread and a recognized model", () => {
    const message = { type: "model", threadId: "here", model: "sonnet" };
    expect(modelFromThreadBroadcast(message, "here")).toBe("sonnet");
    for (const other of [null, { ...message, type: "preview" }, { ...message, model: "?" }, { ...message, threadId: "elsewhere" }]) {
      expect(modelFromThreadBroadcast(other, "here")).toBeNull();
    }
  });

  it("receives a peer's model without sending it back and closes the scoped channel on navigation", () => {
    const channels: Channel[] = [];
    class Channel {
      onmessage?: (event: { data: unknown }) => void;
      close = vi.fn();
      postMessage = vi.fn();
      constructor(readonly name: string) { channels.push(this); }
    }
    vi.stubGlobal("BroadcastChannel", Channel);
    try {
      const receive = vi.fn();
      const page = renderHook((threadId: string) => useThreadModelChannel("ws", threadId, receive), { initialProps: "t1" });
      act(() => page.result.current("sonnet"));
      expect(channels[0].postMessage).toHaveBeenCalledWith({ type: "model", threadId: "t1", model: "sonnet" });
      act(() => channels[0].onmessage!({ data: { type: "model", threadId: "t1", model: "gemini-3.8-flash" } }));
      expect(receive).toHaveBeenCalledWith("gemini-3.8-flash");
      expect(channels[0].postMessage).toHaveBeenCalledTimes(1);
      page.rerender("t2");
      expect(channels.map(channel => channel.name)).toEqual(["camelai:model:ws:t1", "camelai:model:ws:t2"]);
      expect(channels[0].close).toHaveBeenCalledOnce();
      page.unmount();
      expect(channels[1].close).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("never exposes camelCode in the self-host chat runtime", () => {
    expect(
      isModelVisibleForChatRuntime("deepseek-v4-auto", "selfhost"),
    ).toBe(false);
    expect(isModelVisibleForChatRuntime("sonnet", "selfhost")).toBe(true);
    expect(isModelVisibleForChatRuntime("deepseek-v4-auto", "enterprise", false)).toBe(false);
    expect(isModelVisibleForChatRuntime("opus-5.5", "byok", false)).toBe(true);
    expect(
      isModelVisibleForChatRuntime("deepseek-v4-auto", "camel_free"),
    ).toBe(true);
  });

  it("holds a recent Agent-state fallback over a stale loader model", () => {
    const now = Date.parse("2026-07-16T12:00:00.000Z");
    expect(
      resolveAgentFallbackOptimisticModel({
        threadId: "thread_123",
        model: "deepseek-v4-auto",
        notice: {
          id: "fallback_123",
          fromModel: "gemini-3.8-flash",
          toModel: "deepseek-v4-auto",
          reason: "hosted_credits_exhausted",
          createdAt: now - 1_000,
        },
        now,
      }),
    ).toEqual({ threadId: "thread_123", model: "deepseek-v4-auto" });
  });

  it("ignores a stale model-update result after an authoritative fallback", () => {
    expect(
      shouldIgnoreStaleThreadModelResult({
        threadId: "thread_123",
        nextModel: "gemini-3.8-flash",
        optimistic: {
          threadId: "thread_123",
          model: "deepseek-v4-auto",
        },
      }),
    ).toBe(true);
    expect(
      shouldIgnoreStaleThreadModelResult({
        threadId: "thread_123",
        nextModel: "deepseek-v4-auto",
        optimistic: {
          threadId: "thread_123",
          model: "deepseek-v4-auto",
        },
      }),
    ).toBe(false);
  });

  it("orders conflicting model updates behind the authoritative fallback", () => {
    const authoritative = {
      threadId: "thread_123",
      model: "deepseek-v4-auto" as const,
      updatedAt: 200,
    };
    expect(
      shouldIgnoreOlderThreadModelUpdate({
        threadId: "thread_123",
        nextModel: "gemini-3.8-flash",
        nextUpdatedAt: 100,
        authoritative,
      }),
    ).toBe(true);
    expect(
      shouldIgnoreOlderThreadModelUpdate({
        threadId: "thread_123",
        nextModel: "gemini-3.8-flash",
        nextUpdatedAt: 300,
        authoritative,
      }),
    ).toBe(false);
  });

  it("keeps the loader-selected camelCode model instead of the platform default", () => {
    expect(
      resolveSelectedThreadModel({
        threadModel: "deepseek-v4-auto",
        allowedThreadModels: ["deepseek-v4-auto", "sonnet"],
        llmProvider: null,
        availableThreadModels: visibleCatalog,
        effectivePickerDefaultModel: null,
        hasEffectivePickerDefault: false,
      }),
    ).toBe("deepseek-v4-auto");
  });

  it("still honors an available recent model when billing did not force camelCode", () => {
    expect(
      resolveSelectedThreadModel({
        threadModel: "sonnet",
        allowedThreadModels: ["deepseek-v4-auto", "sonnet"],
        llmProvider: null,
        availableThreadModels: visibleCatalog,
        effectivePickerDefaultModel: null,
        hasEffectivePickerDefault: false,
        recentModel: "deepseek-v4-auto",
      }),
    ).toBe("deepseek-v4-auto");
  });
});
