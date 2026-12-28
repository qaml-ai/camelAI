import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render, screen } from "@testing-library/react";
import { UNSAFE_ErrorResponseImpl as ErrorResponseImpl } from "react-router";
import { isTabUserChanged, isTabWorkspaceUnavailable } from "@/lib/tab-workspace";
import { ErrorBoundary } from "@/root";

it("keeps a route failure actionable without flashing a retry or scheduling a reload", () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  try {
    render(createElement(ErrorBoundary, { params: {}, error: new ErrorResponseImpl(503, "Unavailable", {}) }));
    expect(screen.getByRole("alert")).toHaveTextContent("This page couldn’t load");
    expect(screen.getByRole("button", { name: "Reload" })).toBeEnabled();
    expect(screen.queryByText(/retrying/i)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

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

describe("tab user conflicts", () => {
  const body = { code: "tab_user_changed" };
  it("recognizes only account conflicts, parsed or as text", () => {
    expect(isTabUserChanged(new ErrorResponseImpl(409, "Conflict", body))).toBe(true);
    expect(isTabUserChanged(new ErrorResponseImpl(409, "Conflict", JSON.stringify(body)))).toBe(true);
    expect(isTabUserChanged(new ErrorResponseImpl(409, "Conflict", { code: "tab_workspace_unavailable" }))).toBe(false);
    expect(isTabUserChanged(new ErrorResponseImpl(403, "Forbidden", body))).toBe(false);
  });

  it("shows the account-specific explanation and reload button in the root error boundary", () => {
    render(createElement(ErrorBoundary, { params: {}, error: new ErrorResponseImpl(409, "Conflict", body) }));
    expect(screen.getByRole("heading", { name: "Signed in to another account" })).toBeInTheDocument();
    expect(screen.getByText("You signed in to a different account in another tab. Your change wasn’t saved. Reload to continue.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});
