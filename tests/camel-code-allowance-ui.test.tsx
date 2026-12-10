import { MemoryRouter } from "react-router";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CamelCodeAllowanceIndicator } from "@/components/camel-code-allowance-indicator";
import { ChatApiErrorNotice } from "@/components/chat-api-error-notice";
import { getChatApiErrorPresentation } from "@/lib/chat-api-errors";
import { CAMEL_CODE_LLM_MODEL } from "@/lib/llm-provider-config";
import type { Organization } from "@/types";
import type { CamelCodeAllowanceSnapshot } from "@/lib/camel-code-allowance";
import { camelCodeAllowanceSnapshot, getCamelCodeAllowancePlan } from "@/lib/camel-code-allowance";
import { formatCamelCodePlanAllowance } from "@/components/billing/plan-picker-content";

const now = Date.parse("2026-11-30T21:30:00Z");
const allowance: CamelCodeAllowanceSnapshot = {
  plan: "payg", count: 25, limit: 25, remaining: 0,
  resetsAt: Date.parse("2026-12-01T00:00:00Z"),
  recovery: { kind: "free", canManageBilling: true, hasByok: false },
};

afterEach(() => vi.useRealTimers());

describe("camelCode daily allowance UI", () => {
  it("shows the free limit with the UTC reset and both useful actions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const presentation = getChatApiErrorPresentation({
      status: "error", code: "camel_code_daily_limit", error: "limit reached", details: allowance,
    });
    render(<ChatApiErrorNotice presentation={presentation} />, { wrapper: MemoryRouter });
    expect(screen.getByText(
      "You've used today's 25 free camelCode messages. They reset at midnight UTC (in 3h).",
    )).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Upgrade" })).toHaveAttribute(
      "href", "/settings/organization/billing?view=plans",
    );
    expect(screen.getByRole("link", { name: "Use your own model key" })).toHaveAttribute(
      "href", "/settings/organization/ai-provider",
    );
  });

  it("tells paid users they can select another model and use credits", () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const presentation = getChatApiErrorPresentation(JSON.stringify({
      code: "camel_code_daily_limit",
      details: {
        ...allowance, plan: "pro", limit: 500, count: 500,
        recovery: { kind: "switch_model", canManageBilling: true, hasByok: false },
      },
    }));
    expect(presentation.kind).toBe("camel_code_daily_limit");
    expect(presentation.message).toBe(
      "You've used today's 500 camelCode messages. They reset at midnight UTC (in 3h). Pick a different model to keep going on your credits.",
    );
  });

  it("offers the existing credit checkout when a paid org has exhausted its credits", () => {
    const presentation = getChatApiErrorPresentation({
      code: "camel_code_daily_limit",
      details: {
        ...allowance, plan: "pro", limit: 500, count: 500,
        recovery: { kind: "buy_credits", canManageBilling: true, hasByok: false },
      },
    });
    render(<ChatApiErrorNotice presentation={presentation} />, { wrapper: MemoryRouter });
    expect(screen.getByRole("link", { name: "Buy credits" })).toHaveAttribute(
      "href", "/settings/organization/usage?action=topup",
    );
    expect(screen.getByRole("link", { name: "Upgrade" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Use your own model key" })).toBeInTheDocument();
    expect(presentation.message).not.toContain("on your credits");
  });

  it.each(["past_due", "canceled"] as const)("gives %s orgs the free allowance and payment recovery", (status) => {
    const snapshot = camelCodeAllowanceSnapshot({
      billing_plan: "team", billing_status: status, billing_seat_count: 10,
    }, 25, now);
    expect(snapshot).toMatchObject({ plan: "payg", limit: 25, remaining: 0 });
    const presentation = getChatApiErrorPresentation({
      code: "camel_code_daily_limit",
      details: { ...snapshot, recovery: { kind: "payment_required", canManageBilling: true, hasByok: false } },
    });
    render(<ChatApiErrorNotice presentation={presentation} />, { wrapper: MemoryRouter });
    expect(screen.getByRole("link", { name: "Update payment method" })).toHaveAttribute(
      "href", "/settings/organization/billing",
    );
    expect(screen.queryByRole("link", { name: "Upgrade" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Buy credits" })).not.toBeInTheDocument();
    expect(presentation.message).not.toContain("on your credits");
  });

  it.each(["switch_model", "buy_credits"] as const)("does not offer an upgrade to Team orgs (%s)", (kind) => {
    const presentation = getChatApiErrorPresentation({
      code: "camel_code_daily_limit",
      details: {
        ...allowance, plan: "team", limit: 900, count: 900,
        recovery: { kind, canManageBilling: true, hasByok: false },
      },
    });
    render(<ChatApiErrorNotice presentation={presentation} />, { wrapper: MemoryRouter });
    expect(screen.getByRole("link", { name: "Buy credits" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Upgrade" })).not.toBeInTheDocument();
    expect(presentation.message).not.toMatch(/upgrade/i);
    expect(presentation.message).toContain("different model");
  });

  it("shows members an admin request without admin-only buttons", () => {
    const presentation = getChatApiErrorPresentation({ code: "camel_code_daily_limit", details: allowance }, {
      isOrgAdmin: false,
    });
    render(<ChatApiErrorNotice presentation={presentation} />, { wrapper: MemoryRouter });
    expect(presentation.message).toContain("Ask an org admin to upgrade.");
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("tells orgs with BYOK configured to switch to their own-key model", () => {
    const presentation = getChatApiErrorPresentation({
      code: "camel_code_daily_limit",
      details: { ...allowance, recovery: { kind: "free", canManageBilling: true, hasByok: true } },
    });
    render(<ChatApiErrorNotice presentation={presentation} />, { wrapper: MemoryRouter });
    expect(presentation.message).toContain("Switch this thread to your own-key model to keep going.");
    expect(screen.queryByRole("link", { name: "Use your own model key" })).not.toBeInTheDocument();
  });

  it("does not infer usable credits or admin permissions from a paid plan alone", () => {
    const presentation = getChatApiErrorPresentation({
      code: "camel_code_daily_limit",
      details: { ...allowance, plan: "pro", recovery: undefined },
    });
    render(<ChatApiErrorNotice presentation={presentation} />, { wrapper: MemoryRouter });
    expect(presentation.message).not.toContain("on your credits");
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("ignores malformed recovery metadata", () => {
    const presentation = getChatApiErrorPresentation({
      code: "camel_code_daily_limit",
      details: { ...allowance, recovery: { kind: "switch_model", canManageBilling: "yes", hasByok: false } },
    });
    render(<ChatApiErrorNotice presentation={presentation} />, { wrapper: MemoryRouter });
    expect(presentation.message).toContain("Ask an org admin to upgrade.");
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("keeps active/trialing and legacy paying allowances and enterprise exemptions", () => {
    for (const billing_status of ["active", "trialing", "paying"] as const) {
      expect(camelCodeAllowanceSnapshot({ billing_plan: "pro", billing_status: billing_status as Organization["billing_status"] }, 0, now).limit).toBe(500);
    }
    expect(getCamelCodeAllowancePlan({ billing_plan: "team", billing_status: "inactive" })).toBe("payg");
    expect(getCamelCodeAllowancePlan({ billing_status: "paying" as Organization["billing_status"] })).toBe("starter");
    expect(getCamelCodeAllowancePlan({ billing_plan: "enterprise", billing_status: "active" })).toBe("payg");
    expect(camelCodeAllowanceSnapshot({ billing_plan: "enterprise", billing_status: "enterprise" }, 0, now).limit).toBeNull();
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
