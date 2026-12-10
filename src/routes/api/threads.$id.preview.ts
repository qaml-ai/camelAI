import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { requestWorkspaceId, requireRuntimeThread } from "@/lib/runtime-threads.server";
import type { OrgDO } from "../../../workers/main/src/identity/org-do";
import { agentPreviewAdditions, normalizePreviewTabs, parsePreviewOperation } from "../../../workers/main/src/chat-thread/preview-state";

const MAX_BODY_BYTES = 64 * 1024;

/**
 * PATCH edits the shared tab list. Older clients use PUT to replace the session.
 */
export async function action({ request, context, params }: ActionFunctionArgs) {
  if (request.method !== "PUT" && request.method !== "PATCH") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return Response.json({ error: "Too many preview tabs" }, { status: 413 });
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return Response.json({ error: "Too many preview tabs" }, { status: 413 });
  const body = (() => { try { return JSON.parse(raw); } catch { return null; } })() as
    | { tabs?: unknown; activeTabId?: unknown; workspaceId?: unknown }
    | null;
  const { env, context: threadContext } = await requireRuntimeThread(
    request,
    context,
    params.id,
    requestWorkspaceId(request, body),
  );
  const org = env.ORG.get(env.ORG.idFromName(threadContext.orgId)) as unknown as Pick<OrgDO, "setThreadUiState" | "applyThreadPreviewOperation">;
  if (request.method === "PATCH") {
    const operation = parsePreviewOperation(body);
    if (!operation) return Response.json({ error: "Invalid preview operation" }, { status: 400 });
    const saved = await org.applyThreadPreviewOperation(threadContext.threadId, operation);
    return saved ? Response.json(saved) : Response.json({ error: "Thread not found" }, { status: 404 });
  }
  // Tabs render as iframes and links: keep only well-formed targets, and
  // files only from this thread's workspace.
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.tabs)) {
    return Response.json({ error: "Invalid preview state" }, { status: 400 });
  }
  const preview = normalizePreviewTabs(body.tabs, body.activeTabId, threadContext.workspaceId, threadContext.threadId);
  if (body.tabs.length > 0 && preview.tabs.length === 0) {
    return Response.json({ error: "Invalid preview state" }, { status: 400 });
  }
  const saved = await org.setThreadUiState(threadContext.threadId, preview);
  return Response.json({ previewVersion: saved?.previewVersion ?? null });
}

/**
 * GET /api/threads/:id/preview: a runtime thread's saved preview tabs (what
 * set_preview, a notebook run or a deploy opened, and the user's own tabs),
 * normalized as they are stored.
 */
export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const { env, context: threadContext } = await requireRuntimeThread(request, context, params.id, requestWorkspaceId(request));
  const org = env.ORG.get(env.ORG.idFromName(threadContext.orgId)) as unknown as Pick<OrgDO, "getThreadUiState">;
  const saved = await org.getThreadUiState(threadContext.threadId);
  const preview = normalizePreviewTabs(saved?.preview?.tabs, saved?.preview?.activeTabId, threadContext.workspaceId, threadContext.threadId);
  return Response.json(
    { preview, previewVersion: saved?.previewVersion ?? 0, agentAdditions: agentPreviewAdditions(saved?.preview) },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
