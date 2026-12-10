import { isNotebookPath, normalizeNotebookJson } from "./notebook-normalize";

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
  | { ok: false; code: "busy" | "invalid_content" | "invalid_notebook" | "project_changed" | "storage_error" | "not_found" | "is_directory" | "symlink" | "binary" | "too_large" | "invalid_path" };

export type ProjectCodeWriteInput = { actorUserId: string; projectId: string; projectCreatedAt: string; path: string; content: string; baseVersion: string };
export type ProjectCodeArchiveResult =
  | { ok: true; stream: ReadableStream<Uint8Array>; fileCount: number; totalBytes: number }
  | { ok: false; code: "too_large" };

export function parseProjectCodePath(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 1024) return null;
  // oxlint-disable-next-line no-control-regex -- Reject ASCII control characters in filenames.
  if (/[\\\x00-\x1f\x7f]/.test(raw)) return null;
  const parts = raw.split("/").filter(part => part && part !== ".");
  if (!parts.length || parts.includes("..")) return null;
  const path = "/" + parts.join("/");
  return path.length <= 1024 ? path : null;
}

export function validateProjectCodeContent(path: string, content: string) {
  if (content.includes("\0") || !content.isWellFormed()) return "invalid_content";
  if (isNotebookPath(path)) {
    try { normalizeNotebookJson(content); } catch { return "invalid_notebook"; }
  }
  return null;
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
