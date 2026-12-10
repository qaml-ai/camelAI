import { getEnv } from "@/lib/cloudflare.server";
import { getMimeType, isRasterImageType, untrustedFileHeaders } from "@/lib/file-content-headers";
import type { Route } from "./+types/workspaces.$id.projects.$project.code.raw";
import { ProjectFilesystemClient, WorkspaceFilesystemClient } from "../../../workers/main/src/workspace-filesystem-do";
import { requireWorkspaceAccess } from "./workspaces.utils";
import { cacheControl, codePath, codeRouteError, fileError, requireCodeProject } from "./workspace-project-code.server";

/**
 * GET /api/workspaces/:id/projects/:project/code/raw?path=/public/logo.png[&download=1]
 *
 * A project file's raw bytes for the Code view (image previews and the
 * Download button of binary or too-large files). Unlike the older
 * `fs/content/*` route it resolves the project by id or name without
 * provisioning anything, and never follows a symlink. The bytes are
 * untrusted: they keep the sandboxing headers of every other raw file route.
 */
export async function loader({ request, context, params }: Route.LoaderArgs) {
  try {
    await requireWorkspaceAccess(request, context, params.id);
    const url = new URL(request.url);
    const path = codePath(url.searchParams.get("path"));
    if (!path) return fileError("invalid_path");
    const env = getEnv(context);
    const project = await requireCodeProject(new WorkspaceFilesystemClient(env, params.id), params.project, request);
    const result = await new ProjectFilesystemClient(env, project.id).readCodeFileStream(path);
    if (!result.success || !result.stream) {
      if (result.code === "EISDIR") return fileError("is_directory");
      if (result.code === "ELOOP") return fileError("symlink");
      return fileError("not_found");
    }
    const filename = path.split("/").filter(Boolean).pop() || "file";
    const contentType = getMimeType(filename);
    // The Code view only previews raster images; every other type (HTML, SVG,
    // text, scripts) downloads rather than opening as a page on this origin.
    const inline = url.searchParams.get("download") !== "1" && isRasterImageType(contentType);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      ...untrustedFileHeaders(filename, inline, contentType),
    };
    if (typeof result.size === "number") headers["Content-Length"] = String(result.size);
    return new Response(result.stream, { headers });
  } catch (error) {
    return codeRouteError(error, "Failed to read project file");
  }
}
