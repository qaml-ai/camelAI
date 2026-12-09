export const PROJECT_CODE_MAX_FILE_BYTES = 1_048_576;
export const PROJECT_CODE_TREE_LIMIT = 5_000;
/** The archive walks further than the tree shows: its own caps decide (files and dirs both count here). */
export const PROJECT_CODE_TREE_MAX_LIMIT = 25_000;
export const PROJECT_CODE_ARCHIVE_MAX_FILES = 10_000;
export const PROJECT_CODE_ARCHIVE_MAX_BYTES = 268_435_456;

export type ProjectCodeTreeEntry = {
  path: string;
  type: "file" | "directory" | "symlink";
  size: number;
  modifiedAt: string;
};
export type ProjectCodeFile =
  | { path: string; kind: "text"; content: string; version: string; size: number; modifiedAt: string }
  | { path: string; kind: "binary"; size: number; modifiedAt: string }
  | { path: string; kind: "too_large"; size: number; modifiedAt: string; limit: number }
  | { path: string; kind: "symlink"; modifiedAt: string };
export type ProjectCodeReadResult =
  | { ok: true; file: ProjectCodeFile }
  | { ok: false; code: "storage_error" | "not_found" | "is_directory" | "invalid_path" };
export type ProjectCodeWriteResult =
  | { ok: true; path: string; version: string; size: number; modifiedAt: string }
  | { ok: false; code: "conflict"; currentVersion: string }
  | { ok: false; code: "project_changed" | "storage_error" | "not_found" | "is_directory" | "symlink" | "binary" | "too_large" | "invalid_path" };

export type ProjectCodeWriteInput = { projectCreatedAt: string; path: string; content: string; baseVersion: string };
export type ProjectCodeArchiveResult =
  | { ok: true; stream: ReadableStream<Uint8Array>; fileCount: number; totalBytes: number }
  | { ok: false; code: "too_large" };
export type UserCodeEditInput = { projectId: string; projectName: string; path: string; userId: string };
export type UserCodeEdit = UserCodeEditInput & { seq: number; at: number };

export function parseProjectCodePath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 1024) return null;
  // oxlint-disable-next-line no-control-regex -- Reject ASCII controls before trimming.
  if (/[\\\x00-\x1f\x7f]/.test(raw)) return null;
  const parts = raw.trim().split("/").filter(part => part && part !== ".");
  if (!parts.length || parts.includes("..")) return null;
  const path = "/" + parts.join("/");
  return path.length <= 1024 ? path : null;
}

export function shouldIgnoreProjectSnapshotPath(path: string): boolean {
  return path.split("/").some(part => ["node_modules", ".git", ".wrangler", ".cache", "dist", "build"].includes(part));
}

export function isProjectCodeArchiveIgnored(path: string): boolean {
  const parts = path.split("/").filter(Boolean);
  return parts.some(part => part === "node_modules" || part === ".git" || part === ".wrangler")
    || ["dist", "build", ".cache"].includes(parts[0])
    || (parts[0] === ".camelai" && parts[1] === "tmp");
}

export async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function quoteNoticeValue(value: string): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function buildUserCodeEditNotice(edits: readonly Pick<UserCodeEdit, "projectName" | "path">[], total = edits.length): string {
  if (!edits.length) return "";
  const groups = new Map<string, string[]>();
  for (const edit of edits.slice(0, 20)) {
    const paths = groups.get(edit.projectName) ?? [];
    paths.push(edit.path.replace(/^\//, ""));
    groups.set(edit.projectName, paths);
  }
  const list = Array.from(groups, ([name, paths]) => `project ${quoteNoticeValue(name)}: ${paths.map(quoteNoticeValue).join(", ")}`).join("; ");
  const remainingCount = total - Math.min(edits.length, 20);
  const remaining = remainingCount > 0 ? ", and " + remainingCount + " more" : "";
  return `<camelai system message>Since your last turn, the user edited these project files themselves in the Code view: ${list}${remaining}. Your earlier view of them is out of date: read a file again before changing it, and prefer edit over rewriting it from memory.</camelai system message>`;
}
