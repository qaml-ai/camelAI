import { describe, expect, it } from "vitest";

import { PROJECT_BUILD_ACTIVE_SESSION_MAX_WINDOW_MS } from "../src/container-sizing";
import { nextBuildSessionDeadline, projectBuildSandboxKey } from "../src/project-build-sandbox-lifecycle";

describe("projectBuildSandboxKey", () => {
  it("preserves verbatim workspace ids through 128 characters", () => {
    expect(projectBuildSandboxKey("Workspace_123")).toBe("ws-Workspace_123");
    expect(projectBuildSandboxKey("workspace_123")).toBe("ws-workspace_123");
    expect(projectBuildSandboxKey("a".repeat(128))).toBe("ws-" + "a".repeat(128));
    expect(projectBuildSandboxKey("a".repeat(129))).toBe("ws." + "0061".repeat(129));
  });

  it.each(["g3", "abc-g3", "abc-g999999", " 中 ", "one/two", "_x", "a.b", "🐪"])("hex-encodes %j", id => {
    const hex = Buffer.from(id, "utf16le").swap16().toString("hex");
    expect(projectBuildSandboxKey(id)).toBe("ws." + hex);
    expect(projectBuildSandboxKey(hex)).toBe("ws-" + hex);
  });

  it("distinguishes a lone surrogate from the replacement character", () => {
    expect(projectBuildSandboxKey("\uD800")).toBe("ws.d800");
    expect(projectBuildSandboxKey("�")).toBe("ws.fffd");
  });

  it.each(["", "  "])("rejects empty workspace ids", id => {
    expect(() => projectBuildSandboxKey(id)).toThrow("workspaceId is required");
  });
});

describe("build session window policy", () => {
  it("extends an unset or shorter window and skips a redundant write", () => {
    expect(nextBuildSessionDeadline(1_000, undefined, 60_000)).toBe(61_000);
    expect(nextBuildSessionDeadline(1_000, 30_000, 60_000)).toBe(61_000);
    // Stored deadline already covers the new one — no storage write.
    expect(nextBuildSessionDeadline(1_000, 120_000, 60_000)).toBeNull();
  });

  it("caps a requested window so a caller cannot pin the container", () => {
    expect(nextBuildSessionDeadline(0, undefined, 10 * 60 * 60_000))
      .toBe(PROJECT_BUILD_ACTIVE_SESSION_MAX_WINDOW_MS);
    expect(nextBuildSessionDeadline(0, undefined, 0)).toBeNull();
    expect(nextBuildSessionDeadline(0, undefined, Number.NaN)).toBeNull();
  });
});
