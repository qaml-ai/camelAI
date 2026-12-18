import type { AppLoadContext } from "react-router";
import { getOrg } from "@/lib/auth-do";
import { BILLING_PLAN_LIMITS } from "@/lib/billing-plans";
import { getCamelCodeAllowancePlan } from "@/lib/camel-code-allowance";
import { getEnv, type CloudflareEnv } from "@/lib/cloudflare.server";
import { isSelfhostRuntime } from "@/lib/selfhost-runtime";
import type { Organization } from "@/types";
import { projectChangedMessage } from "@/lib/project-code";
import { requireWorkspaceAccess, type WorkspaceAccessAuth } from "./workspaces.utils";
import { recordObservabilityEvent } from "../../../workers/main/src/observability";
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

export async function requireCodeOrg(env: CloudflareEnv, orgId: string) {
  const org = await getOrg(env, orgId);
  if (!org) throw codeJson({ error: "Organization not found" }, 404);
  return org;
}

export function canEditProjectCode(env: CloudflareEnv, org: Organization): boolean {
  return isSelfhostRuntime(env) || BILLING_PLAN_LIMITS[getCamelCodeAllowancePlan(org)].codeEditing;
}

/** Check workspace write access and hosted plan eligibility before reading the body and again at admission. */
export async function authorizeProjectCodeSave(request: Request, context: AppLoadContext, workspaceId: string): Promise<WorkspaceAccessAuth> {
  const auth = await requireWorkspaceAccess(request, context, workspaceId, { requireWrite: true });
  const env = getEnv(context);
  const org = await requireCodeOrg(env, auth.orgId);
  if (!canEditProjectCode(env, org)) {
    recordObservabilityEvent(env, {
      event: "project_code_edit_refused", component: "project_code", operation: "save", status: "plan_required",
      workspaceId, orgId: auth.orgId, userId: auth.userId, model: getCamelCodeAllowancePlan(org),
    });
    throw codeJson({ code: "code_editing_requires_paid_plan", error: "Editing code is available on paid plans." }, 403);
  }
  return auth;
}

/** Session and workspace access are cached by Request identity. */
export function freshAuthRequest(request: Request) {
  return new Request(request.url, { method: request.method, headers: request.headers });
}

export function unavailableProjectResponse() {
  return codeJson({ code: "project_unavailable", error: "This project uses older storage. Contact support to check whether its source can be recovered." }, 409);
}

export async function requireCodeProject(workspace: WorkspaceFilesystemClient, ref: string, request: Request) {
  const project = await workspace.resolveCodeProject(ref, { byId: new URL(request.url).searchParams.get("by") === "id" });
  if (project === "unavailable") throw unavailableProjectResponse();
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
    return codeJson({ error: projectChangedMessage, code }, 409);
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
