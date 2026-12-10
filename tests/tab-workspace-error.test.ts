import { describe, expect, it } from "vitest";
import { UNSAFE_ErrorResponseImpl as ErrorResponseImpl } from "react-router";
import { isTabWorkspaceUnavailable } from "@/lib/tab-workspace";

describe("isTabWorkspaceUnavailable", () => {
  const body = { code: "tab_workspace_unavailable", error: "This tab's workspace is no longer available to you." };

  it("recognizes the server's 409 refusal, parsed or as text", () => {
    expect(isTabWorkspaceUnavailable(new ErrorResponseImpl(409, "Conflict", body))).toBe(true);
    expect(isTabWorkspaceUnavailable(new ErrorResponseImpl(409, "Conflict", JSON.stringify(body)))).toBe(true);
  });

  it("ignores other errors", () => {
    expect(isTabWorkspaceUnavailable(new ErrorResponseImpl(409, "Conflict", { code: "other" }))).toBe(false);
    expect(isTabWorkspaceUnavailable(new ErrorResponseImpl(404, "Not Found", body))).toBe(false);
    expect(isTabWorkspaceUnavailable(new ErrorResponseImpl(409, "Conflict", "not json"))).toBe(false);
    expect(isTabWorkspaceUnavailable(new Error("boom"))).toBe(false);
  });
});
