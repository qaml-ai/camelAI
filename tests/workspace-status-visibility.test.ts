import { describe, expect, it } from "vitest";
import {
  isWorkspaceStatusRevalidationReady,
  shouldKeepWorkspaceStatusStreamOpen,
  statusStreamRetryDelay,
  WORKSPACE_STATUS_HIDDEN_GRACE_MS,
} from "@/lib/workspace-status-visibility";

describe("status stream retry delay", () => {
  it.each([
    [0, 500],
    [1, 1_000],
    [2, 2_000],
    [3, 4_000],
    [4, 7_500],
    [100, 7_500],
  ])("applies full jitter at attempt %i", (attempt, expectedDelay) => {
    expect(statusStreamRetryDelay(attempt, () => 0.5)).toBe(expectedDelay);
  });

  it("includes zero and samples across the full retry window", () => {
    expect(statusStreamRetryDelay(0, () => 0)).toBe(0);
    expect(statusStreamRetryDelay(0, () => 0.999)).toBe(999);
    expect(statusStreamRetryDelay(10, () => 0)).toBe(0);
    expect(statusStreamRetryDelay(10, () => 0.999)).toBe(14_985);
  });
});

describe("workspace status visibility", () => {
  it("keeps the stream open for the hidden grace period and resumes on visibility", () => {
    expect(WORKSPACE_STATUS_HIDDEN_GRACE_MS).toBe(30_000);
    expect(shouldKeepWorkspaceStatusStreamOpen("hidden", 29_999)).toBe(true);
    expect(shouldKeepWorkspaceStatusStreamOpen("hidden", 30_000)).toBe(false);
    expect(shouldKeepWorkspaceStatusStreamOpen("visible", 30_001)).toBe(true);
  });

  it("only releases a pending revalidation when visible", () => {
    expect(isWorkspaceStatusRevalidationReady("hidden", true)).toBe(false);
    expect(isWorkspaceStatusRevalidationReady("visible", true)).toBe(true);
    expect(isWorkspaceStatusRevalidationReady("visible", false)).toBe(false);
  });
});
