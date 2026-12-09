import type { WorkerScriptWithCreator } from "@/types";

export function appThumbnailUrl(app: WorkerScriptWithCreator) {
  if (!app.org_id || app.preview_status !== "ready" || !app.preview_key) return null;
  const query = new URLSearchParams({
    v: String(app.preview_updated_at ?? app.updated_at),
    orgId: app.org_id,
  });
  return `/api/apps/${encodeURIComponent(app.script_name)}/preview?${query}`;
}
