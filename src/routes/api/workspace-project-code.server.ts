import type { AppLoadContext } from "react-router";
import { requireWorkspaceAccess, type WorkspaceAccessAuth } from "./workspaces.utils";
import type { WorkspaceFilesystemClient } from "../../../workers/main/src/workspace-filesystem-do";
export { parseProjectCodePath as codePath } from "../../../workers/main/src/project-code-access";

export const cacheControl = "private, no-store";

export function codeJson(body: unknown, status = 200, headers?: Record<string, string>) {
  return Response.json(body, { status, headers: { ...headers, "Cache-Control": cacheControl } });
}

export function codeRouteError(error: unknown, message: string) {
  if (error instanceof Response) {
    if (error.headers.get("Content-Type")?.includes("application/json")) error.headers.set("Cache-Control", cacheControl);
    return error;
  }
  console.error(message, error);
  return codeJson({ error: message }, 500);
}

/** Single server-side authorization point for Code view saves. A plan or billing gate for editing belongs here. */
export function authorizeProjectCodeSave(request: Request, context: AppLoadContext, workspaceId: string): Promise<WorkspaceAccessAuth> {
  return requireWorkspaceAccess(request, context, workspaceId, { requireWrite: true });
}

/** Session and workspace access are cached by Request identity. */
export function freshAuthRequest(request: Request) {
  return new Request(request.url, { method: request.method, headers: request.headers });
}

export async function requireCodeProject(workspace: WorkspaceFilesystemClient, ref: string, request: Request) {
  const project = await workspace.resolveCodeProject(ref, { byId: new URL(request.url).searchParams.get("by") === "id" });
  if (project === "ambiguous") {
    throw codeJson({ code: "ambiguous_project", error: "More than one project matches this name, so its code can't be shown." }, 409);
  }
  if (!project) throw codeJson({ error: "Project not found", code: "project_not_found" }, 404);
  return project;
}

export function fileError(code: "invalid_content" | "invalid_notebook" | "busy" | "invalid_path" | "is_directory" | "not_found" | "binary" | "symlink" | "storage_error" | "project_changed") {
  if (code === "busy") {
    return codeJson({ code, error: "This file is busy saving other changes. Try again in a moment." }, 429, { "Retry-After": "2" });
  }
  if (code === "project_changed") {
    return codeJson({ error: "This project was deleted and recreated since you opened it, so your edits can't be saved here.", code }, 409);
  }
  if (code === "storage_error") {
    return codeJson({ error: "This file's storage is inconsistent, so it can't be opened or saved here.", code }, 409);
  }
  const messages = {
    invalid_content: "This text contains a null character or invalid Unicode, so it can't be saved.",
    invalid_notebook: "This notebook isn't valid, so it can't be saved. It must be JSON with a cells array.",
    invalid_path: "Invalid file path",
    is_directory: "That path is a folder",
    not_found: "File not found",
    binary: "Binary files cannot be edited",
    symlink: "Symbolic links cannot be edited",
  };
  return codeJson({ error: messages[code], code }, code === "not_found" ? 404 : 400);
}
