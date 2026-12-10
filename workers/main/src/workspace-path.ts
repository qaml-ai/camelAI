// Pure path helper shared by the WorkspaceFilesystemDO and browser code that
// must name the same file the older project-file routes (Preview) resolve.
const WORKSPACE_ROOT = "/workspace";

export function normalizeWorkspacePath(value: unknown, fallback = "/"): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  let raw = value.trim().replace(/\\/g, "/");
  if (raw === "~" || raw === WORKSPACE_ROOT) return "/";
  if (raw.startsWith("~/")) raw = raw.slice(2);
  if (raw.startsWith(`${WORKSPACE_ROOT}/`)) {
    raw = raw.slice(WORKSPACE_ROOT.length + 1);
  }
  if (!raw.startsWith("/")) raw = `/${raw}`;

  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.length > 0 ? `/${parts.join("/")}` : "/";
}
