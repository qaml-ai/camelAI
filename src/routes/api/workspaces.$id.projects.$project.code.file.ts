import { getEnv, type CloudflareLoadContext } from "@/lib/cloudflare.server";
import type { Route } from "./+types/workspaces.$id.projects.$project.code.file";
import { ProjectFilesystemClient, WorkspaceFilesystemClient } from "../../../workers/main/src/workspace-filesystem-do";
import { recordObservabilityEvent } from "../../../workers/main/src/observability";
import { PROJECT_CODE_MAX_FILE_BYTES } from "../../../workers/main/src/project-code-access";
import { requireWorkspaceAccess, type WorkspaceAccessAuth } from "./workspaces.utils";
import { codeJson, codePath, codeRouteError, fileError, requireCodeProject } from "./workspace-project-code.server";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  try {
    await requireWorkspaceAccess(request, context, params.id);
    const path = codePath(new URL(request.url).searchParams.get("path"));
    if (!path) return fileError("invalid_path");
    const env = getEnv(context);
    const project = await requireCodeProject(new WorkspaceFilesystemClient(env, params.id), params.project);
    const result = await new ProjectFilesystemClient(env, project.id).readCodeFile(path);
    return result.ok ? codeJson(result.file) : fileError(result.code);
  } catch (error) {
    return codeRouteError(error, "Failed to read project file");
  }
}

const maxBodyBytes = PROJECT_CODE_MAX_FILE_BYTES * 6 + 64 * 1024;
const tooLarge = () => codeJson({ code: "too_large", limit: PROJECT_CODE_MAX_FILE_BYTES }, 413);
const invalidRequest = () => codeJson({ code: "invalid_request" }, 400);

async function readSaveBody(request: Request) {
  if (Number(request.headers.get("Content-Length")) > maxBodyBytes) throw tooLarge();
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !request.body) {
    throw invalidRequest();
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBodyBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text + decoder.decode());
  } catch {
    throw invalidRequest();
  }
  if (!parsed || typeof parsed !== "object") throw invalidRequest();
  const { path, content, baseVersion, projectCreatedAt } = parsed as Record<string, unknown>;
  if (typeof projectCreatedAt !== "string" || typeof path !== "string" || typeof content !== "string" || typeof baseVersion !== "string" || !/^[0-9a-f]{64}$/.test(baseVersion)) {
    throw invalidRequest();
  }
  return { path, content, baseVersion, projectCreatedAt };
}

export async function action({ request, context, params }: Route.ActionArgs) {
  let env: ReturnType<typeof getEnv> | undefined;
  let auth: WorkspaceAccessAuth | undefined;
  let size = 0;
  let status = "exception";
  try {
    if (request.method !== "PUT") {
      await requireWorkspaceAccess(request, context, params.id);
      return codeJson({ error: "Method not allowed" }, 405);
    }
    auth = await requireWorkspaceAccess(request, context, params.id, { requireWrite: true });
    env = getEnv(context);
    const body = await readSaveBody(request);
    size = new TextEncoder().encode(body.content).byteLength;
    if (size > PROJECT_CODE_MAX_FILE_BYTES) {
      status = "too_large";
      return tooLarge();
    }
    const path = codePath(body.path);
    if (!path) {
      status = "invalid_path";
      return fileError("invalid_path");
    }
    const workspace = new WorkspaceFilesystemClient(env, params.id);
    const project = await requireCodeProject(workspace, params.project);
    if (project.createdAt !== body.projectCreatedAt) {
      status = "project_changed";
      return fileError("project_changed");
    }
    const result = await new ProjectFilesystemClient(env, project.id).writeCodeFile({
      path, content: body.content, baseVersion: body.baseVersion, projectCreatedAt: body.projectCreatedAt,
    });
    if (!result.ok) {
      status = result.code;
      if (result.code === "conflict") return codeJson({ error: "This file changed since you opened it.", code: result.code, currentVersion: result.currentVersion }, 409);
      if (result.code === "too_large") return tooLarge();
      return fileError(result.code);
    }
    let noticeRecorded = false;
    for (const delay of [0, 50, 200]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try {
        await workspace.recordUserCodeEdit({ projectId: project.id, projectName: project.name, path, userId: auth.userId });
        noticeRecorded = true;
        break;
      } catch {
        // The file is already saved. Only retry its idempotent log entry.
      }
    }
    if (!noticeRecorded) {
      recordObservabilityEvent(env, { event: "project_code_edit_log_failed", severity: "warning", component: "project_code",
        operation: "record_user_edit", workspaceId: params.id, orgId: auth.orgId, userId: auth.userId });
    }
    status = "ok";
    return codeJson({ path: result.path, version: result.version, size: result.size, modifiedAt: result.modifiedAt, notice_recorded: noticeRecorded });
  } catch (error) {
    if (error instanceof Response) {
      status = ({ 400: "invalid_request", 401: "unauthorized", 403: "forbidden", 404: auth ? "project_not_found" : "not_found", 413: "too_large" } as Record<number, string>)[error.status] ?? "exception";
    }
    return codeRouteError(error, "Failed to save project file");
  } finally {
    if (request.method === "PUT") {
      // Access can throw before we acquire the bindings. Still count refused attempts.
      const telemetry = env ?? (context as CloudflareLoadContext).cloudflare?.env;
      recordObservabilityEvent(telemetry, {
        event: "project_code_file_saved", component: "project_code", operation: "save", status,
        workspaceId: params.id, orgId: auth?.orgId, userId: auth?.userId, size,
      });
    }
  }
}
