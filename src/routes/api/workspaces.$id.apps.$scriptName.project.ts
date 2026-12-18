import { getEnv } from "@/lib/cloudflare.server";
import type { Route } from "./+types/workspaces.$id.apps.$scriptName.project";
import type { AuthEnv } from "@/lib/auth-helpers";
import { getWorkerScript } from "@/lib/auth-do";
import { WorkspaceFilesystemClient } from "../../../workers/main/src/workspace-filesystem-do";
import { requireWorkspaceAccess } from "./workspaces.utils";
import { codeJson, codeRouteError, unavailableProjectResponse } from "./workspace-project-code.server";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  try {
    const auth = await requireWorkspaceAccess(request, context, params.id);
    const env = getEnv(context);
    const script = await getWorkerScript(env as unknown as AuthEnv, auth.orgId, params.scriptName);
    if (!script || script.workspace_id !== params.id) return codeJson({ error: "App not found" }, 404);
    const project = script.project_id ? await new WorkspaceFilesystemClient(env, params.id).resolveCodeProject(script.project_id, { byId: true }) : null;
    if (project === "unavailable") return unavailableProjectResponse();
    return codeJson({ project });
  } catch (error) {
    return codeRouteError(error, "Failed to load app project");
  }
}
