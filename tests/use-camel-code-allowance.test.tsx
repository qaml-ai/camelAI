import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAMEL_CODE_LLM_MODEL } from "@/lib/llm-provider-config";
import { useCamelCodeAllowance } from "@/hooks/use-camel-code-allowance";
import type { CamelCodeAllowanceSnapshot } from "@/lib/camel-code-allowance";
import type { LlmModel } from "@/types";

const fetcher = vi.hoisted(() => ({
  state: "idle",
  data: undefined as { workspaceId: string; allowance: CamelCodeAllowanceSnapshot | null } | undefined,
  load: vi.fn(),
}));
vi.mock("react-router", () => ({ useFetcher: () => fetcher }));

afterEach(() => {
  vi.useRealTimers();
  fetcher.state = "idle";
  fetcher.data = undefined;
  fetcher.load.mockClear();
});

describe("useCamelCodeAllowance", () => {
  it("refreshes on acceptance/refusal, focus, and the UTC reset; skips other models", () => {
    vi.useFakeTimers();
    const resetsAt = Date.parse("2026-12-01T00:00:00Z");
    vi.setSystemTime(resetsAt - 1_000);
    const { result, rerender } = renderHook(
      ({ model }) => useCamelCodeAllowance({ workspaceId: "ws_123", model, enabled: true }),
      { initialProps: { model: CAMEL_CODE_LLM_MODEL as LlmModel } },
    );
    expect(fetcher.load).toHaveBeenCalledWith("/api/workspaces/ws_123/camel-code-allowance");
    fetcher.data = { workspaceId: "ws_123", allowance: { plan: "payg", count: 25, limit: 25, remaining: 0, resetsAt } };
    rerender({ model: CAMEL_CODE_LLM_MODEL });
    expect(result.current.allowance?.remaining).toBe(0);
    act(() => result.current.refresh());
    expect(fetcher.load).toHaveBeenCalledTimes(2);
    act(() => window.dispatchEvent(new Event("focus")));
    expect(fetcher.load).toHaveBeenCalledTimes(3);
    act(() => vi.advanceTimersByTime(1_001));
    expect(result.current.allowance).toBeNull();
    expect(fetcher.load).toHaveBeenCalledTimes(4);
    rerender({ model: "sonnet" });
    act(() => result.current.refresh());
    expect(result.current.allowance).toBeNull();
    expect(fetcher.load).toHaveBeenCalledTimes(4);
  });

  it("does not load for a read-only chat", () => {
    renderHook(() => useCamelCodeAllowance({ workspaceId: "ws_123", model: CAMEL_CODE_LLM_MODEL, enabled: false }));
    expect(fetcher.load).not.toHaveBeenCalled();
  });
});
