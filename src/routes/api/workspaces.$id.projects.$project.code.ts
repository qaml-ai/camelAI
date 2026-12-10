import { getOccupiedSeatCountForOrg } from "@/lib/billing.server";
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
    const editAccess = !org ? "role"
      : canEditProjectCode(env, org) ? "allowed"
      : org.billing_status === "past_due" ? "payment" : "plan";
    let upgradeBillingMode = "individual";
    if (editAccess === "plan" && canManageBilling) {
      try {
        if (await getOccupiedSeatCountForOrg(env, auth.orgId) > 1) upgradeBillingMode = "team";
      } catch (error) {
        console.error("Code view seat lookup failed", error);
      }
    }
    return codeJson({ project, editAccess, upgradeBillingMode, canEdit: editAccess === "allowed", canManageBilling, entries, truncated });
  } catch (error) {
    return codeRouteError(error, "Failed to load project files");
  }
}
