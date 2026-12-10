import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useThreadPreview } from "@/components/chat-preview/use-thread-preview";
import { applyPreviewOperation, type PreviewSession } from "../workers/main/src/chat-thread/preview-state";

const app = { kind: "app", scriptName: "a", isPublic: false } as const;
const file = { kind: "file", source: "workspace", workspaceId: "ws", path: "file" } as const;
const fileId = "file:ws:workspace::file";
const seed = { preview: { tabs: [app], activeTabId: "app:a" }, previewVersion: 1 };
const options = { threadId: "t", workspaceId: "ws", enabled: true, seed, running: false };

afterEach(() => vi.unstubAllGlobals());

describe("preview synchronization between browser tabs", () => {
  it("shares acknowledged operations, preserves local focus and closes scoped channels", async () => {
    const messages: unknown[] = [];
    const channels: Channel[] = [];
    class Channel {
      onmessage?: (event: { data: unknown }) => void;
      closed = false;
      constructor(readonly name: string) { channels.push(this); }
      postMessage(data: unknown) {
        messages.push(data);
        for (const peer of channels) {
          if (!peer.closed && peer !== this && peer.name === this.name) peer.onmessage?.({ data });
        }
      }
      close() { this.closed = true; }
    }
    vi.stubGlobal("BroadcastChannel", Channel);
    let saved: PreviewSession = seed.preview;
    let version = seed.previewVersion;
    const fetcher = vi.fn(async (_url: string, request: RequestInit) => {
      if (request.method === "PATCH") {
        const op = JSON.parse(String(request.body));
        saved = applyPreviewOperation(saved, op, op.workspaceId, "t");
        version++;
      }
      return Response.json({ preview: saved, previewVersion: version });
    });
    vi.stubGlobal("fetch", fetcher);
    const a = renderHook(() => useThreadPreview(options));
    const b = renderHook(props => useThreadPreview(props), { initialProps: options });
    const other = renderHook(() => useThreadPreview({ ...options, workspaceId: "other" }));

    act(() => a.result.current.edit({ op: "open", target: file, activate: true }));
    expect(a.result.current.session.activeTabId).toBe(fileId);
    await waitFor(() => expect(b.result.current.session.tabs).toEqual([app, file]));
    expect(b.result.current.session.activeTabId).toBe("app:a");
    expect(other.result.current.session.tabs).toEqual([app]);
    expect(messages).toEqual([{ tabs: [app, file], previewVersion: 2 }]);

    act(() => b.result.current.edit({ op: "select", tabId: "app:a" }));
    await waitFor(() => expect(messages).toHaveLength(2));
    expect(a.result.current.session.activeTabId).toBe(fileId);
    expect(JSON.parse(String(fetcher.mock.calls[1][1].body))).toEqual({
      op: "select", tabId: "app:a", workspaceId: "ws",
    });

    b.rerender({ ...options, seed: { preview: seed.preview, previewVersion: 2 } });
    expect(b.result.current.session.tabs).toEqual([app, file]);
    b.rerender({ ...options, threadId: "different" });
    expect(channels[1].closed).toBe(true);
    expect(b.result.current.session).toEqual(seed.preview);
    a.unmount();
    b.unmount();
    other.unmount();
    expect(channels.every(channel => channel.closed)).toBe(true);
  });

  it("merges newer seeds and ignores older revalidations without a preview request", () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const current = { tabs: [app, file], activeTabId: fileId };
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const page = renderHook(({ seed }) => useThreadPreview({ ...options, seed }), {
      initialProps: { seed: options.seed as { preview: PreviewSession; previewVersion: number } },
    });
    page.rerender({ seed: { preview: current, previewVersion: 2 } });
    expect(page.result.current.session.tabs).toEqual(current.tabs);
    expect(page.result.current.session.activeTabId).toBe("app:a");
    page.rerender({ seed });
    expect(fetcher).not.toHaveBeenCalled();
    expect(page.result.current.session).toEqual({ tabs: current.tabs, activeTabId: "app:a" });
  });

  it("adopts a PATCH result without BroadcastChannel and never loses an agent-added tab", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const deployed = { ...app, scriptName: "new" };
    const saved = { tabs: [app, deployed], activeTabId: "app:new" };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ preview: saved, previewVersion: 3 })));
    const page = renderHook(() => useThreadPreview(options));
    act(() => page.result.current.edit({ op: "select", tabId: "app:a" }));
    await waitFor(() => expect(page.result.current.session.tabs).toEqual(saved.tabs));
    expect(page.result.current.session.activeTabId).toBe("app:a");
  });

  it("applies the saved list without broadcasting a no-op PATCH", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("BroadcastChannel", class { postMessage = postMessage; close() {} });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      preview: { tabs: [app, file], activeTabId: "app:a" }, previewVersion: 2, changed: false,
    })));
    const page = renderHook(() => useThreadPreview(options));
    act(() => page.result.current.edit({ op: "open", target: app, activate: true }));
    await waitFor(() => expect(page.result.current.session.tabs).toEqual([app, file]));
    expect(postMessage).not.toHaveBeenCalled();
  });
});
