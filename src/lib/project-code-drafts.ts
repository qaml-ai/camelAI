import type { CodeDraft } from "./project-code";

type DraftLocation = { userId: string; workspaceId: string; projectId: string; createdAt: string; path: string };
const prefix = "camelai:code-draft:";
const userPrefix = (userId: string) => `${prefix}v3:${userId}:`;
const key = ({ userId, workspaceId, projectId, createdAt, path }: DraftLocation) =>
  `${userPrefix(userId)}${workspaceId}:${projectId}:${createdAt}:${path}`;

let epoch = 0;
export const codeDraftEpoch = () => epoch;

export function purgeCodeDraftsExcept(userId?: string) {
  if (typeof window === "undefined") return;
  const keep = userId && userPrefix(userId);
  try {
    const storage = window.sessionStorage;
    for (let i = storage.length - 1; i >= 0; i--) {
      const name = storage.key(i);
      if (name?.startsWith(prefix) && !(keep && name.startsWith(keep))) storage.removeItem(name);
    }
  } catch {
    /* Storage can be disabled. */
  }
}

const clearedEvent = "camelai:code-drafts-cleared";
export function onCodeDraftsCleared(listener: () => void) {
  window.addEventListener(clearedEvent, listener);
  return () => window.removeEventListener(clearedEvent, listener);
}

export function clearLocalCodeDrafts() {
  epoch++;
  purgeCodeDraftsExcept();
  if (typeof window !== "undefined") window.dispatchEvent(new Event(clearedEvent));
}

// Keep listening after the Code view closes. This tab can still hold drafts on logout in another tab.
function openDraftChannel() {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  try {
    const channel = new BroadcastChannel("camelai:code-drafts");
    channel.onmessage = ({ data }) => {
      if (data === "clear") clearLocalCodeDrafts();
    };
    return channel;
  } catch {
    return null;
  }
}
const channel = openDraftChannel();

export function clearAllCodeDrafts() {
  clearLocalCodeDrafts();
  channel?.postMessage("clear");
}

export function loadCodeDraft(location: DraftLocation): (CodeDraft & { savedAt: number }) | null {
  if (!location.userId || typeof window === "undefined") return null;
  purgeCodeDraftsExcept(location.userId);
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

export function saveCodeDraft(location: DraftLocation, draft: CodeDraft, scheduledEpoch = epoch) {
  if (!location.userId || scheduledEpoch !== epoch || typeof window === "undefined" ||
      new Blob([draft.content]).size > 1024 * 1024) return;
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
