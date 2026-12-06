import { describe, expect, it } from "vitest";
import { usageLogLabel } from "@/lib/usage-log-labels";

describe("usage table labels", () => {
  it("names a tool fee by its tool, not its provider", () => {
    expect(usageLogLabel({ model: "web_search:cloudflare-ceramic", usage_kind: "capability" }))
      .toEqual({ label: "Web search", tool: true });
    expect(usageLogLabel({ model: "image_edit:provider", usage_kind: "capability" }))
      .toEqual({ label: "Image edit", tool: true });
    expect(usageLogLabel({ model: "", usage_kind: "capability" })).toEqual({ label: "Tool", tool: true });
  });

  it("keeps the short model id for model calls", () => {
    expect(usageLogLabel({ model: "claude-sonnet-4-20250514", usage_kind: "llm" }))
      .toEqual({ label: "sonnet-4", tool: false });
    expect(usageLogLabel({ model: "openai/gpt-6-luna" })).toEqual({ label: "openai/gpt-6-luna", tool: false });
  });
});
