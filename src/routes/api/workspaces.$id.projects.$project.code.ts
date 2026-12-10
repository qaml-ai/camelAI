import { getEnv } from "@/lib/cloudflare.server";
import { isOrgAdmin } from "@/lib/auth-do";
import type { Route } from "./+types/workspaces.$id.projects.$project.code";
import { ProjectFilesystemClient, WorkspaceFilesystemClient } from "../../../workers/main/src/workspace-filesystem-do";
import { requireWorkspaceAccess } from "./workspaces.utils";
import { canEditProjectCode, codeJson, codeRouteError, requireCodeOrg, requireCodeProject } from "./workspace-project-code.server";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  try {
    const auth = await requireWorkspaceAccess(request, context, params.id);
    const env = getEnv(context);
    const project = await requireCodeProject(new WorkspaceFilesystemClient(env, params.id), params.project, request);
    const [{ entries, truncated }, org, canManageBilling] = await Promise.all([
      new ProjectFilesystemClient(env, project.id).codeTree(),
      auth.canWrite ? requireCodeOrg(env, auth.orgId) : null,
      isOrgAdmin(env, auth.userId, auth.orgId),
    ]);
    const editAccess = org ? (canEditProjectCode(env, org) ? "allowed" : "plan") : "role";
    return codeJson({ project, editAccess, canEdit: editAccess === "allowed", canManageBilling, entries, truncated });
  } catch (error) {
    return codeRouteError(error, "Failed to load project files");
  }
}
