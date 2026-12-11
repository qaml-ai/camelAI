import { tabWorkspaceHeaders } from "@/lib/tab-workspace";
import type { Route } from "./+types/auth.switch-workspace";
import { getEnv, type CloudflareEnv } from "@/lib/cloudflare.server";
import {
  createSessionCookieHeader,
  getRemainingSessionCookieMaxAge,
} from "@/lib/cookies.server";
import { type AuthEnv } from "@/lib/auth-helpers";
import { getSession } from "@/lib/auth.server";
import {
  getWorkspace,
  switchSessionOrg,
  switchSessionWorkspace,
} from "@/lib/auth-do";
import { getBanForSessionIdentifiers } from "@/lib/ban.server";
import { orgEntryDenial } from "@/lib/org-entry.server";
import { readRequestWorkspaceAccess } from "@/lib/tab-workspace.server";
import { actionOnlyLoader } from '@/lib/method-not-allowed';

function getAuthEnv(env: CloudflareEnv): AuthEnv {
  return {
    USER: env.USER as AuthEnv["USER"],
    ORG: env.ORG as AuthEnv["ORG"],
    WORKSPACE: env.WORKSPACE as AuthEnv["WORKSPACE"],
    SESSIONS: env.SESSIONS,
    EMAIL_TO_USER: env.EMAIL_TO_USER,
    APP_KV: env.APP_KV,
    TOKEN_SIGNING_SECRET: env.TOKEN_SIGNING_SECRET,
  };
}

export const loader = actionOnlyLoader('POST');

export { tabWorkspaceActionHeaders as headers } from "@/lib/tab-workspace";

export async function action({ request, context }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  try {
    const env = getEnv(context);
    const authEnv = getAuthEnv(env);

    const sessionContext = await getSession(request, context, { cookieOnly: true });
    if (!sessionContext) {
      return Response.json({ error: "Not authenticated" }, { status: 401 });
    }
    const session = sessionContext.session;

    const existingBan = await getBanForSessionIdentifiers(context, {
      userId: session.user_id,
      userEmail: session.user_email,
      orgId: session.org_id,
    });
    if (existingBan) {
      return Response.json(
        { error: "This account has been blocked.", redirect: "/banned" },
        { status: 403 },
      );
    }

    const body = (await request.json()) as { workspaceId?: string };
    const { workspaceId } = body;

    if (!workspaceId) {
      return Response.json(
        { error: "Workspace ID is required" },
        { status: 400 },
      );
    }

    // Get workspace to check its org
    const workspace = await getWorkspace(authEnv, workspaceId);
    if (!workspace) {
      return Response.json({ error: "Workspace not found" }, { status: 404 });
    }

    const { orgAccess, access } = await readRequestWorkspaceAccess(request, env, workspace.org_id, workspaceId, session.user_id);
    const denial = await orgEntryDenial(
      request, env, session, workspace.org_id, orgAccess === "member",
      `/chat?workspaceId=${encodeURIComponent(workspaceId)}`,
    );
    if (denial) return denial;
    if (workspace.archived || access === "none") {
      return Response.json({ error: "No access to this workspace" }, { status: 403 });
    }

    const currentSessionData = {
      user_id: session.user_id,
      org_id: session.org_id,
      workspace_id: session.workspace_id,
      created_at: session.created_at,
      last_accessed: session.created_at,
      expires_at: session.expires_at,
      sso_connection_id: session.sso_connection_id,
      sso_config_version: session.sso_config_version,
      user_name: session.user_name,
      user_email: session.user_email,
      auth_source: session.auth_source ?? null,
    };

    let signedToken: string;
    // If workspace is in a different org, switch org as well
    if (workspace.org_id !== session.org_id) {
      signedToken = await switchSessionOrg(
        authEnv,
        currentSessionData,
        workspace.org_id,
        workspaceId,
      );
    } else {
      signedToken = await switchSessionWorkspace(
        authEnv,
        currentSessionData,
        workspaceId,
      );
    }

    return Response.json(
      { success: true, workspaceId, orgId: workspace.org_id },
      {
        headers: {
          ...tabWorkspaceHeaders(workspace.org_id, workspaceId),
          "Set-Cookie": createSessionCookieHeader(
            signedToken,
            request,
            getRemainingSessionCookieMaxAge(session),
          ),
        },
      },
    );
  } catch (error) {
    if (error instanceof Response) return error;
    console.error("Switch workspace error:", error);
    return Response.json(
      { error: "Failed to switch workspace" },
      { status: 500 },
    );
  }
}
