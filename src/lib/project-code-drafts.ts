import type { CodeDraft } from "./project-code";

type DraftLocation = { userId: string; workspaceId: string; projectId: string; createdAt: string; path: string };
const prefix = "camelai:code-draft:";
const clearMarker = "camelai:code-drafts:cleared-at";

function readClearMarker() {
  try {
    return typeof window === "undefined" ? 0 : Number(window.localStorage.getItem(clearMarker)) || 0;
  } catch {
    return 0; // Storage can be disabled.
  }
}

let lastClear = readClearMarker();
// A new document can inherit sessionStorage from before logout, even though it
// starts with the current marker. Only restore drafts written under that marker.
const userPrefix = (userId: string) => `${prefix}${lastClear ? `v4:${lastClear}` : "v3"}:${userId}:`;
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

export function checkForMissedDraftClear(marker = readClearMarker()) {
  if (!(marker > lastClear)) return false;
  lastClear = marker;
  clearLocalCodeDrafts();
  return true;
}

// Keep listening after the Code view closes. This tab can still hold drafts on logout in another tab.
function openDraftChannel() {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  try {
    const channel = new BroadcastChannel("camelai:code-drafts");
    channel.onmessage = ({ data }) => {
      if (data === "clear-local") clearLocalCodeDrafts();
      if (data === "clear") {
        const marker = readClearMarker();
        if (marker) checkForMissedDraftClear(marker);
        else clearLocalCodeDrafts();
      }
    };
    return channel;
  } catch {
    return null;
  }
}
const channel = openDraftChannel();
if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key === clearMarker) checkForMissedDraftClear(Number(event.newValue));
  });
  window.addEventListener("pageshow", () => checkForMissedDraftClear());
}

export function clearAllCodeDrafts() {
  let signal = "clear";
  try {
    const marker = Math.max(Date.now(), lastClear + 1, readClearMarker() + 1);
    window.localStorage.setItem(clearMarker, String(marker));
    lastClear = marker;
  } catch {
    signal = "clear-local";
  }
  clearLocalCodeDrafts();
  channel?.postMessage(signal);
}

export function loadCodeDraft(location: DraftLocation): (CodeDraft & { savedAt: number }) | null {
  if (checkForMissedDraftClear() || !location.userId || typeof window === "undefined") return null;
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
  if (checkForMissedDraftClear() || !location.userId || scheduledEpoch !== epoch || typeof window === "undefined" ||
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
