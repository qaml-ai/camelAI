import type { WorkspaceFilesystemClient } from "../../../workers/main/src/workspace-filesystem-do";
import { parseProjectCodePath } from "../../../workers/main/src/project-code-access";
import { normalizeWorkspacePath } from "./workspaces.utils";

export const cacheControl = "private, no-store";

export function codeJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": cacheControl } });
}

export function codeRouteError(error: unknown, message: string) {
  if (error instanceof Response) {
    if (error.headers.get("Content-Type")?.includes("application/json")) error.headers.set("Cache-Control", cacheControl);
    return error;
  }
  console.error(message, error);
  return codeJson({ error: message }, 500);
}

export function codePath(raw: unknown) {
  const parsed = parseProjectCodePath(raw);
  return parsed && normalizeWorkspacePath(parsed);
}

export async function requireCodeProject(workspace: WorkspaceFilesystemClient, ref: string) {
  const project = await workspace.findProject(ref);
  if (!project) throw codeJson({ error: "Project not found", code: "project_not_found" }, 404);
  return project;
}

export function fileError(code: "invalid_path" | "is_directory" | "not_found" | "binary" | "symlink" | "storage_error" | "project_changed") {
  if (code === "project_changed") {
    return codeJson({ error: "This project was deleted and recreated since you opened it, so your edits can't be saved here.", code }, 409);
  }
  if (code === "storage_error") {
    return codeJson({ error: "This file's storage is inconsistent, so it can't be opened or saved here.", code }, 409);
  }
  const messages = {
    invalid_path: "Invalid file path",
    is_directory: "That path is a folder",
    not_found: "File not found",
    binary: "Binary files cannot be edited",
    symlink: "Symbolic links cannot be edited",
  };
  return codeJson({ error: messages[code], code }, code === "not_found" ? 404 : 400);
}
