import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CamelCodeAllowanceIndicator } from "@/components/camel-code-allowance-indicator";
import { ChatApiErrorNotice } from "@/components/chat-api-error-notice";
import { getChatApiErrorPresentation } from "@/lib/chat-api-errors";
import { CAMEL_CODE_LLM_MODEL } from "@/lib/llm-provider-config";
import type { CamelCodeAllowanceSnapshot } from "@/lib/camel-code-allowance";
import { formatCamelCodePlanAllowance } from "@/components/billing/plan-picker-content";

const now = Date.parse("2026-11-30T21:30:00Z");
const allowance: CamelCodeAllowanceSnapshot = {
  plan: "payg", count: 25, limit: 25, remaining: 0,
  resetsAt: Date.parse("2026-12-01T00:00:00Z"),
};

afterEach(() => vi.useRealTimers());

describe("camelCode daily allowance UI", () => {
  it("shows the free limit with the UTC reset and both useful actions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const presentation = getChatApiErrorPresentation({
      status: "error", code: "camel_code_daily_limit", error: "limit reached", details: allowance,
    });
    render(<ChatApiErrorNotice presentation={presentation} />);
    expect(screen.getByText(
      "You've used today's 25 free camelCode messages. They reset at midnight UTC (in 3h).",
    )).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Upgrade" })).toHaveAttribute(
      "href", "/settings/organization/billing?view=plans",
    );
    expect(screen.getByRole("link", { name: "Use your own model key" })).toHaveAttribute(
      "href", "/settings/organization/models",
    );
  });

  it("tells paid users they can select another model and use credits", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const presentation = getChatApiErrorPresentation(JSON.stringify({
      code: "camel_code_daily_limit",
      details: { ...allowance, plan: "pro", limit: 500, count: 500 },
    }));
    expect(presentation.kind).toBe("camel_code_daily_limit");
    expect(presentation.message).toBe(
      "You've used today's 500 camelCode messages. They reset at midnight UTC (in 3h). Upgrade your plan, or pick a different model to keep going on your credits.",
    );
  });

  it("only shows the last five messages for the selected camelCode model", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { rerender } = render(
      <CamelCodeAllowanceIndicator model={CAMEL_CODE_LLM_MODEL} allowance={{ ...allowance, count: 19, remaining: 6 }} />,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    rerender(<CamelCodeAllowanceIndicator model={CAMEL_CODE_LLM_MODEL} allowance={{ ...allowance, count: 20, remaining: 5 }} />);
    expect(screen.getByRole("status")).toHaveTextContent("5 of 25 left today");
    rerender(<CamelCodeAllowanceIndicator model="sonnet" allowance={allowance} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    rerender(<CamelCodeAllowanceIndicator model={CAMEL_CODE_LLM_MODEL} allowance={allowance} />);
    expect(screen.getByRole("status")).toHaveTextContent("0 of 25 left today");
    vi.setSystemTime(allowance.resetsAt);
    rerender(<CamelCodeAllowanceIndicator model={CAMEL_CODE_LLM_MODEL} allowance={{ ...allowance }} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("hides unknown and unlimited allowances", () => {
    const { rerender } = render(<CamelCodeAllowanceIndicator model={CAMEL_CODE_LLM_MODEL} allowance={null} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    rerender(<CamelCodeAllowanceIndicator model={CAMEL_CODE_LLM_MODEL} allowance={{ ...allowance, limit: null, remaining: null }} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("derives all plan copy from the configured allowance", () => {
    expect(formatCamelCodePlanAllowance("free")).toBe("25 camelCode messages / day per organization");
    expect(formatCamelCodePlanAllowance("payg")).toBe("25 camelCode messages / day per organization");
    expect(formatCamelCodePlanAllowance("starter")).toBe("150 camelCode messages / day per organization");
    expect(formatCamelCodePlanAllowance("pro")).toBe("500 camelCode messages / day per organization");
    expect(formatCamelCodePlanAllowance("team")).toBe("300 camelCode messages / day / paid seat");
    expect(formatCamelCodePlanAllowance("enterprise")).toBe("Unlimited camelCode messages");
  });
});
