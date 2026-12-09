import {
  applyPreviewOperation,
  getPreviewTabId,
  type PreviewOperation,
  type PreviewSession,
} from "../../../workers/main/src/chat-thread/preview-state";
import type { PreviewTarget } from "@/types";

export interface SavedPreview {
  preview: PreviewSession;
  previewVersion: number;
  agentAdditions?: Record<string, number>;
}

export function initPreview(saved: SavedPreview, workspaceId: string, threadId: string) {
  const ids = saved.preview.tabs.map(getPreviewTabId);
  return {
    workspaceId, threadId,
    savedTabs: saved.preview.tabs,
    session: saved.preview,
    version: saved.previewVersion,
    partial: false,
    pending: [] as PreviewOperation[],
    hasSeenTabs: ids.length > 0,
    restored: new Set(ids),
    appRefresh: null as { tabId: string; version: number } | null,
  };
}
export type PreviewState = ReturnType<typeof initPreview>;

type PreviewSnapshotEvent =
  | { type: "seed" | "broadcast" | "read" | "runEnd"; saved: SavedPreview }
  | { type: "ack"; operation: PreviewOperation; saved?: SavedPreview };

type PreviewEvent =
  | PreviewSnapshotEvent
  | { type: "local"; operation: PreviewOperation }
  | { type: "optimistic"; operation: PreviewOperation }
  | { type: "reset"; saved: SavedPreview; workspaceId: string; threadId: string };

function neighbor(previous: PreviewSession, tabs: PreviewTarget[]): string | null {
  const ids = new Set(tabs.map(getPreviewTabId));
  const index = previous.tabs.findIndex(tab => getPreviewTabId(tab) === previous.activeTabId);
  // Prefer the next surviving neighbor, then the previous one.
  const nearby = [...previous.tabs.slice(index + 1), ...previous.tabs.slice(0, index).reverse()];
  return nearby.map(getPreviewTabId).find(id => ids.has(id)) ?? (tabs[0] ? getPreviewTabId(tabs[0]) : null);
}

export function reducePreview(state: PreviewState, event: PreviewEvent): PreviewState {
  if (event.type === "reset") return initPreview(event.saved, event.workspaceId, event.threadId);
  if (event.type === "local" || event.type === "optimistic") {
    const session = applyPreviewOperation(state.session, event.operation, state.workspaceId, state.threadId);
    const optimistic = event.type === "optimistic";
    return {
      ...state, session,
      partial: state.partial || !optimistic,
      savedTabs: optimistic ? state.savedTabs : applyPreviewOperation(
        { tabs: state.savedTabs, activeTabId: state.session.activeTabId }, event.operation, state.workspaceId, state.threadId,
      ).tabs,
      pending: optimistic ? [...state.pending, event.operation] : state.pending,
      hasSeenTabs: state.hasSeenTabs || session.tabs.length > 0,
    };
  }

  return mergePreviewSnapshot(state, event);
}

function mergePreviewSnapshot(state: PreviewState, event: PreviewSnapshotEvent): PreviewState {
  const saved = event.saved;
  const pending = event.type === "ack" ? state.pending.filter(op => op !== event.operation) : state.pending;
  const isSeed = event.type === "seed";
  // A seed only adds tabs. A full read or acknowledgement at the same version
  // can still reconcile removals and metadata the seed deliberately skipped.
  const accept = saved && (saved.previewVersion > state.version ||
    (state.partial && !isSeed && event.type !== "broadcast" && saved.previewVersion === state.version));
  if (!accept && pending === state.pending) return state;

  let savedTabs = state.savedTabs;
  let activeTabId = state.session.activeTabId;
  let restored = state.restored;
  let appRefresh = state.appRefresh;
  if (accept) {
    if (isSeed) {
      const existing = new Set(savedTabs.map(getPreviewTabId));
      const additions = saved.preview.tabs.filter(tab => !existing.has(getPreviewTabId(tab)));
      savedTabs = [...savedTabs, ...additions];
      restored = new Set([...restored, ...additions.map(getPreviewTabId)]);
      if (!activeTabId && !state.hasSeenTabs) activeTabId = saved.preview.activeTabId;
    } else {
      savedTabs = saved.preview.tabs;
    }
    if (event.type === "runEnd") {
      let newestVersion = state.version;
      for (const target of savedTabs) {
        const id = getPreviewTabId(target);
        const version = saved.agentAdditions?.[id];
        if (version === undefined || version <= newestVersion) continue;
        newestVersion = version;
        activeTabId = id;
        appRefresh = target.kind === "app" ? { tabId: id, version } : state.appRefresh;
      }
    }
  }

  // An acknowledgement or a peer's edit can arrive while later local clicks
  // are still in flight. Reapply those edits in click order before rendering.
  const { tabs } = pending.reduce(
    (session, op) => applyPreviewOperation(session, op, state.workspaceId, state.threadId),
    { tabs: savedTabs, activeTabId },
  );
  if (!tabs.some(tab => getPreviewTabId(tab) === activeTabId)) activeTabId = neighbor(state.session, tabs);
  return {
    ...state, savedTabs, pending, session: { tabs, activeTabId }, restored,
    hasSeenTabs: state.hasSeenTabs || tabs.length > 0,
    appRefresh,
    version: accept ? saved.previewVersion : state.version,
    partial: accept ? isSeed : state.partial,
  };
}

/** Targets enter the session through normalizePreviewTabs, with canonical app/file fields. */
export function changedPreviewTargets(before: PreviewTarget[], after: PreviewTarget[]): PreviewTarget[] {
  const previous = new Map(before.map(tab => [getPreviewTabId(tab), tab]));
  return after.filter(tab => {
    const old = previous.get(getPreviewTabId(tab));
    return old && tab.kind !== "runtime_artifact" && old !== tab && JSON.stringify(old) !== JSON.stringify(tab);
  });
}
