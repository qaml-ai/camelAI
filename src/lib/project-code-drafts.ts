import type { CodeDraft } from "./project-code";

type DraftLocation = { workspaceId: string; projectId: string; createdAt: string; path: string };
const key = ({ workspaceId, projectId, createdAt, path }: DraftLocation) =>
  `camelai:code-draft:v2:${workspaceId}:${projectId}:${createdAt}:${path}`;

export function loadCodeDraft(location: DraftLocation): (CodeDraft & { savedAt: number }) | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(key(location));
    if (!raw) return null;
    const draft = JSON.parse(raw);
    return typeof draft?.content === "string" &&
      typeof draft.baseVersion === "string" &&
      typeof draft.savedAt === "number"
      ? draft
      : null;
  } catch {
    return null;
  }
}

export function saveCodeDraft(location: DraftLocation, draft: CodeDraft) {
  if (typeof window === "undefined" || new Blob([draft.content]).size > 1024 * 1024) return;
  try {
    window.sessionStorage.setItem(key(location), JSON.stringify({ ...draft, savedAt: Date.now() }));
  } catch {
    /* Storage can be full or disabled. */
  }
}

export function clearCodeDraft(location: DraftLocation) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(key(location));
  } catch {
    /* Storage can be disabled. */
  }
}
