// A thread's preview tabs: their ids and normalization (OrgDO keeps a
// thread's tabs; the preview route and the runtime page read them).
import { normalizeRuntimeCallArtifacts } from "../../../../src/lib/runtime-artifacts";
import type { PreviewTarget } from "./types";

export function getPreviewTabId(target: PreviewTarget): string {
  if (target.kind === "app") {
    return `app:${target.scriptName}`;
  }
  if (target.kind === "runtime_artifact") {
    return `artifact:${target.artifact.id}`;
  }
  return `file:${target.workspaceId}:${target.source}:${target.project ?? target.threadId ?? ""}:${target.path}`;
}

export function normalizePreviewTarget(
  target: PreviewTarget | null | undefined,
): PreviewTarget | null {
  if (!target || typeof target !== "object") {
    return null;
  }

  if (target.kind === "app") {
    if (typeof target.scriptName !== "string") return null;
    const scriptName = target.scriptName
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 63);
    if (!scriptName) return null;
    return {
      kind: "app",
      scriptName,
      isPublic: Boolean(target.isPublic),
    };
  }

  if (target.kind === "runtime_artifact") {
    const artifacts = normalizeRuntimeCallArtifacts([target.artifact]);
    const artifact = artifacts[0];
    return artifact ? { kind: "runtime_artifact", artifact } : null;
  }

  if (target.kind === "file") {
    const source = target.source;
    if (
      source !== "workspace" &&
      source !== "project" &&
      source !== "upload" &&
      source !== "output" &&
      source !== "scratch"
    ) {
      return null;
    }
    // A runtime thread's scratch file: always with its thread, under /workspace/.
    const threadId = source === "scratch" && typeof target.threadId === "string" ? target.threadId.trim() : "";
    if (source === "scratch" && (!threadId || typeof target.path !== "string" || !target.path.startsWith("/workspace/"))) {
      return null;
    }

    const workspaceId =
      typeof target.workspaceId === "string" ? target.workspaceId.trim() : "";
    const path = typeof target.path === "string" ? target.path.trim() : "";

    if (!workspaceId || !path || path.includes("..")) {
      return null;
    }
    const requiresProject = source === "project";
    const project =
      requiresProject && typeof target.project === "string"
        ? target.project.trim()
        : undefined;
    if (requiresProject && !project) {
      return null;
    }

    return {
      kind: "file",
      source,
      workspaceId,
      path,
      project,
      ...(threadId ? { threadId } : {}),
      filename:
        typeof target.filename === "string"
          ? target.filename.trim()
          : undefined,
      contentType:
        typeof target.contentType === "string"
          ? target.contentType
          : undefined,
    };
  }

  return null;
}

/** At most this many preview tabs are kept for a thread. */
export const MAX_PREVIEW_TABS = 32;

/**
 * Preview tabs from outside (a browser's PUT, stored state): each normalized
 * as ChatThreadDO normalizes them, deduplicated, bounded, and file tabs only
 * from `workspaceId`. The active tab must be one of them.
 */
export function normalizePreviewTabs(
  tabs: unknown,
  activeTabId: unknown,
  workspaceId: string,
  threadId?: string,
): { tabs: PreviewTarget[]; activeTabId: string | null } {
  const byId = new Map<string, PreviewTarget>();
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    let normalized: PreviewTarget | null = null;
    try {
      normalized = normalizePreviewTarget(tab as PreviewTarget);
    } catch {
      continue;
    }
    if (!normalized || (normalized.kind === "file" && normalized.workspaceId !== workspaceId)) continue;
    // Scratch files only of this thread.
    if (normalized.kind === "file" && normalized.source === "scratch" && normalized.threadId !== threadId) continue;
    const id = getPreviewTabId(normalized);
    if (!byId.has(id) && byId.size >= MAX_PREVIEW_TABS) continue;
    byId.set(id, normalized);
  }
  const active = typeof activeTabId === "string" && byId.has(activeTabId)
    ? activeTabId
    : (byId.keys().next().value ?? null);
  return { tabs: [...byId.values()], activeTabId: active };
}

export type PreviewSession = ReturnType<typeof normalizePreviewTabs>;

export type PreviewOperation =
  | { op: "open"; target: PreviewTarget; activate: boolean }
  | { op: "close" | "select"; tabId: string }
  | { op: "clear" };

export function parsePreviewOperation(body: unknown): PreviewOperation | null {
  if (!body || typeof body !== "object") return null;
  const fields = body as Record<string, unknown>;
  switch (fields.op) {
    case "open":
      return fields.target && typeof fields.target === "object" && typeof fields.activate === "boolean"
        ? { op: "open", target: fields.target as PreviewTarget, activate: fields.activate }
        : null;
    case "close":
    case "select":
      return typeof fields.tabId === "string" ? { op: fields.op, tabId: fields.tabId } : null;
    case "clear":
      return { op: "clear" };
    default:
      return null;
  }
}

/** Both the optimistic browser edit and the synchronous OrgDO edit use the same rules. */
export function applyPreviewOperation(
  current: PreviewSession, operation: PreviewOperation, workspaceId: string, threadId: string,
  fromAgent = false,
): PreviewSession {
  if (operation.op === "clear") return { tabs: [], activeTabId: null };
  if (operation.op === "open") {
    const [target] = normalizePreviewTabs([operation.target], null, workspaceId, threadId).tabs;
    if (!target) return current;
    const id = getPreviewTabId(target);
    const existing = current.tabs.find(tab => getPreviewTabId(tab) === id);
    if (!existing && current.tabs.length >= MAX_PREVIEW_TABS) return current;
    const activeTabId = operation.activate ? id : current.activeTabId ?? id;
    if (!fromAgent && activeTabId === current.activeTabId && existing && JSON.stringify(existing) === JSON.stringify(target)) {
      return current;
    }
    const tabs = existing
      ? current.tabs.map(tab => getPreviewTabId(tab) === id ? target : tab)
      : [...current.tabs, target];
    return { tabs, activeTabId };
  }
  const index = current.tabs.findIndex(tab => getPreviewTabId(tab) === operation.tabId);
  if (index < 0) return current;
  if (operation.op === "select") {
    return current.activeTabId === operation.tabId ? current : { ...current, activeTabId: operation.tabId };
  }
  const tabs = current.tabs.filter((_, i) => i !== index);
  const neighbor = tabs[index] ?? tabs[index - 1];
  const fallback = neighbor ? getPreviewTabId(neighbor) : null;
  return { tabs, activeTabId: current.activeTabId === operation.tabId ? fallback : current.activeTabId };
}

/** Addition versions let a run-end read distinguish a js_exec deploy from another user's open. */
export function agentPreviewAdditions(preview: Record<string, unknown> | null | undefined): Record<string, number> {
  const additions = preview?.agentAdditions;
  if (!additions || typeof additions !== "object") return {};
  return Object.fromEntries(Object.entries(additions).filter((entry): entry is [string, number] =>
    typeof entry[1] === "number" && Number.isSafeInteger(entry[1])));
}

export function retainedAgentPreviewAdditions(preview: Record<string, unknown> | null | undefined, tabs: PreviewTarget[]) {
  const ids = new Set(tabs.map(getPreviewTabId));
  return Object.fromEntries(Object.entries(agentPreviewAdditions(preview)).filter(([id]) => ids.has(id)));
}
