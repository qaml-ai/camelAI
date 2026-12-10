import { getEnv } from "@/lib/cloudflare.server";
import type { Route } from "./+types/workspaces.$id.projects.$project.code";
import { ProjectFilesystemClient, WorkspaceFilesystemClient } from "../../../workers/main/src/workspace-filesystem-do";
import { requireWorkspaceAccess } from "./workspaces.utils";
import { codeJson, codeRouteError, requireCodeProject } from "./workspace-project-code.server";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  try {
    const auth = await requireWorkspaceAccess(request, context, params.id);
    const env = getEnv(context);
    const project = await requireCodeProject(new WorkspaceFilesystemClient(env, params.id), params.project, request);
    const { entries, truncated } = await new ProjectFilesystemClient(env, project.id).codeTree();
    return codeJson({ project, canEdit: auth.canWrite, entries, truncated });
  } catch (error) {
    return codeRouteError(error, "Failed to load project files");
  }
}
