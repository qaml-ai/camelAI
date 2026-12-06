/** How a usage_log row is named in the usage table. */
export interface UsageLogLabel {
  label: string;
  /** A tool fee (usage_kind `capability`, e.g. a web search): no tokens to show. */
  tool: boolean;
}

const TOOL_LABELS: Record<string, string> = {
  web_search: "Web search",
  web_fetch: "Web fetch",
};

/**
 * A tool fee's model is `<tool>:<provider>` (`web_search:cloudflare-ceramic`);
 * it shows as the tool alone. Model rows keep their short model id.
 */
export function usageLogLabel(entry: { model: string; usage_kind?: string | null }): UsageLogLabel {
  if (entry.usage_kind === "capability") {
    const tool = entry.model.split(":")[0] ?? "";
    const label = TOOL_LABELS[tool] ?? tool.replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase());
    return { label: label || "Tool", tool: true };
  }
  return { label: entry.model.replace("claude-", "").replace(/-\d{8}$/, ""), tool: false };
}
