import { getEnv } from "@/lib/cloudflare.server";
import type { Route } from "./+types/workspaces.$id.projects.$project.code.archive";
import { untrustedFileHeaders } from "@/lib/file-content-headers";
import { ProjectFilesystemClient, WorkspaceFilesystemClient, projectNameKey } from "../../../workers/main/src/workspace-filesystem-do";
import { recordObservabilityEvent } from "../../../workers/main/src/observability";
import { requireWorkspaceAccess } from "./workspaces.utils";
import { cacheControl, codeRouteError, requireCodeProject } from "./workspace-project-code.server";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  try {
    const auth = await requireWorkspaceAccess(request, context, params.id);
    const env = getEnv(context);
    const project = await requireCodeProject(new WorkspaceFilesystemClient(env, params.id), params.project);
    const fs = new ProjectFilesystemClient(env, project.id);
    const slug = projectNameKey(project.name);
    const archive = await fs.codeArchive({ rootName: slug });
    if (!archive.ok) {
      return new Response("This project is too large to download as a zip.", {
        status: 413, headers: { "Content-Type": "text/plain", "Cache-Control": cacheControl },
      });
    }

    recordObservabilityEvent(env, { event: "project_code_archive_exported", component: "project_code",
      workspaceId: auth.workspaceId, orgId: auth.orgId, userId: auth.userId, count: archive.fileCount, size: archive.totalBytes });
    return new Response(archive.stream, { headers: {
      "Content-Type": "application/zip", "Cache-Control": cacheControl, ...untrustedFileHeaders(slug + ".zip", false, "application/zip"),
    } });
  } catch (error) {
    return codeRouteError(error, "Failed to export project archive");
  }
}
