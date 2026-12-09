import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { toast } from "sonner";
import {
  normalizePreviewTabs, type PreviewOperation,
} from "../../../workers/main/src/chat-thread/preview-state";
import { initPreview, reducePreview, type SavedPreview } from "./preview-session-compare";

interface Options {
  threadId: string;
  workspaceId: string;
  enabled: boolean;
  seed: SavedPreview;
  running: boolean;
}

export function useThreadPreview({ threadId, workspaceId, enabled, seed, running }: Options) {
  const [state, dispatch] = useReducer(reducePreview, seed, saved => initPreview(saved, workspaceId, threadId));
  if (state.workspaceId !== workspaceId || state.threadId !== threadId) {
    dispatch({ type: "reset", saved: seed, workspaceId, threadId });
  }
  // Chat is keyed by thread. Bind each async result and channel to its workspace as well.
  const connection = useMemo(() => ({
    url: `/api/threads/${encodeURIComponent(threadId)}/preview?workspaceId=${encodeURIComponent(workspaceId)}`,
    queue: Promise.resolve(),
    channelName: `camelai:preview:${encodeURIComponent(workspaceId)}:${encodeURIComponent(threadId)}`,
    channel: null as BroadcastChannel | null,
    mounted: false,
  }), [threadId, workspaceId]);

  useLayoutEffect(() => {
    connection.mounted = true;
    return () => { connection.mounted = false; };
  }, [connection]);

  const snapshot = useCallback((value: SavedPreview) => {
    if (!Number.isSafeInteger(value?.previewVersion) || !Array.isArray(value.preview?.tabs)) {
      throw new Error("Invalid preview response");
    }
    return { ...value, preview: normalizePreviewTabs(value.preview.tabs, value.preview.activeTabId, workspaceId, threadId) };
  }, [workspaceId, threadId]);

  const broadcast = useCallback((saved: SavedPreview) => {
    if (typeof BroadcastChannel === "undefined") return;
    // A click can finish saving after navigation closed the listening channel.
    let channel = connection.channel;
    try {
      channel ??= new BroadcastChannel(connection.channelName);
      channel.postMessage({ previewVersion: saved.previewVersion, tabs: saved.preview.tabs });
    } catch (error) {
      console.warn("Could not broadcast the saved preview", error);
    } finally {
      if (channel !== connection.channel) channel?.close();
    }
  }, [connection]);

  const read = useCallback(async (type: "read" | "runEnd", signal?: AbortSignal) => {
    const response = await fetch(connection.url, { credentials: "same-origin", signal });
    if (!response.ok) throw new Error(`Preview read failed (HTTP ${response.status})`);
    const saved = snapshot(await response.json());
    if (connection.mounted && !signal?.aborted) dispatch({ type, saved });
    return saved;
  }, [connection, snapshot]);

  const hasVersion = useRef(state.version >= 0);
  hasVersion.current = state.version >= 0;
  useEffect(() => {
    if (!enabled || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(connection.channelName);
    connection.channel = channel;
    channel.onmessage = ({ data }) => {
      if (!Number.isSafeInteger(data?.previewVersion) || !Array.isArray(data.tabs)) return;
      // An older loader may have painted a list without its version. A queued
      // broadcast could predate first paint, so verify it against the DO first.
      if (!hasVersion.current) {
        void read("read").catch(error => console.warn("Could not verify the preview broadcast", error));
        return;
      }
      const preview = normalizePreviewTabs(data.tabs, null, workspaceId, threadId);
      dispatch({ type: "broadcast", saved: { previewVersion: data.previewVersion, preview } });
    };
    return () => {
      channel.close();
      connection.channel = null;
    };
  }, [connection, enabled, threadId, workspaceId, read]);

  useLayoutEffect(() => {
    dispatch({ type: "seed", saved: seed });
  }, [seed]);

  const wasRunning = useRef(false);
  useEffect(() => {
    const ended = wasRunning.current && !running;
    wasRunning.current = running;
    if (!enabled) return;
    if (!ended) return;
    const controller = new AbortController();
    void read("runEnd", controller.signal).catch(error => {
      if (!controller.signal.aborted) console.warn("Could not read the run's preview", error);
    });
    return () => controller.abort();
  }, [enabled, running, read]);

  const edit = useCallback((operation: PreviewOperation) => {
    dispatch({ type: enabled ? "optimistic" : "local", operation });
    if (!enabled) return;
    // One browser's clicks reach OrgDO in order. Each PATCH still edits the
    // latest shared list, including changes made by other tabs or the agent.
    connection.queue = connection.queue.then(async () => {
      let saved: SavedPreview | undefined;
      let changed = true;
      try {
        const response = await fetch(connection.url, {
          method: "PATCH", credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...operation, workspaceId }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result = await response.json<SavedPreview & { changed?: boolean }>();
        saved = snapshot(result);
        changed = result.changed !== false;
      } catch (error) {
        if (connection.mounted) {
          toast.error("Could not save the preview change.");
          console.warn("Could not save the preview change", error);
          // The response may have been lost after the write committed.
          saved = await read("read").catch(() => undefined);
        }
      } finally {
        if (connection.mounted) dispatch({ type: "ack", operation, saved });
      }
      if (saved && changed) broadcast(saved);
    });
  }, [enabled, connection, workspaceId, read, snapshot, broadcast]);

  const applyLocal = useCallback((operation: PreviewOperation) => dispatch({ type: "local", operation }), []);
  const syncAppVisibility = useCallback(() => {
    void read("read").then(broadcast).catch(error => console.warn("Could not read the app's preview visibility", error));
  }, [broadcast, read]);

  return { session: state.session, restored: state.restored, appRefresh: state.appRefresh, edit, applyLocal, syncAppVisibility };
}
