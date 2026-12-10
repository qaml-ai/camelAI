import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CODE_EDITING_FEATURE, PLAN_CONTENT } from "@/components/billing/plan-picker-content";
import { PlanPicker } from "../src/components/billing/plan-picker";

describe("PlanPicker BYOK state", () => {
  it("shows only subscription plans in the individual grid", () => {
    render(
      <PlanPicker byokProviderLabel="OpenRouter" onSelectPlan={vi.fn()} />,
    );

    expect(screen.queryByText("Pay as you go")).not.toBeInTheDocument();
    expect(screen.getByText("Starter")).toBeInTheDocument();
    expect(screen.getByText("Pro")).toBeInTheDocument();
    expect(screen.getByText("Everything in Free, plus:")).toBeInTheDocument();
    expect(screen.getByText("30 deployed apps")).toBeInTheDocument();
    // Web search is billed to credits at cost; no plan sells daily allowances.
    expect(screen.queryByText(/daily web search/)).not.toBeInTheDocument();
    expect(
      screen.getAllByText("Priority over free traffic on camelCode"),
    ).not.toHaveLength(0);
  });

  it.each([false, true])("pins the paid feature on all four cards (recommend Starter=%s)", recommendStarter => {
    const { container } = render(<PlanPicker
      emphasizedFeature={CODE_EDITING_FEATURE}
      {...(recommendStarter ? { highlightedPlan: "starter", highlightLabel: "Recommended" } as const : {})}
      onSelectPlan={vi.fn()}
    />);
    const cards = container.querySelectorAll('[data-slot="card"]');
    expect(cards).toHaveLength(4);
    for (const card of cards) {
      const row = card.querySelector("li");
      expect(row).toHaveTextContent("Edit app code yourself");
      expect(row).toHaveClass("ring-border", "bg-muted");
      expect(row?.querySelector("svg")).toHaveClass("text-foreground");
      expect(Array.from(card.querySelectorAll("li")).filter(li => li.textContent === CODE_EDITING_FEATURE)).toHaveLength(1);
    }
    const highlighted = cards[recommendStarter ? 0 : 1];
    expect(highlighted).toHaveClass("ring-primary");
    expect(highlighted.previousElementSibling).toHaveTextContent(recommendStarter ? "Recommended" : "Most popular");
    expect(PLAN_CONTENT.starter.features[PLAN_CONTENT.starter.features.indexOf("30 deployed apps") + 1]).toBe(CODE_EDITING_FEATURE);
  });

  it("keeps the current-plan action disabled unless a caller opts in", () => {
    render(
      <PlanPicker
        currentPlan="pro"
        byokProviderLabel="OpenRouter"
        onSelectPlan={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Current plan" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Manage in Stripe" })).not.toBeInTheDocument();
  });
});
