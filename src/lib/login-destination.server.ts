import type { User } from "@/types";
import type { AuthEnv } from "./auth-helpers";
import {
  checkUserOrphaned,
  handleOrphanedUserLogin,
  getUserOrgs,
  listUserWorkspaces,
  createSession,
} from "./auth-do";
import { createSessionCookieHeader } from "./cookies.server";
import { tabWorkspaceHeaders } from "./tab-workspace";
import { selectOrdinaryLoginOrg } from "../../workers/main/src/org-sso";

export async function completePasswordLogin(
  request: Request,
  authEnv: AuthEnv,
  { userId, user }: { userId: string; user: User },
): Promise<Response> {
  const isOrphaned = await checkUserOrphaned(authEnv, userId);

  let orgId: string;
  let workspaceId: string | null = null;

  if (isOrphaned) {
    const result = await handleOrphanedUserLogin(authEnv, userId);
    if (!result) {
      return Response.json(
        { error: "Failed to create organization" },
        { status: 500 },
      );
    }
    orgId = result.org.id;
    workspaceId = result.workspace.id;
  } else {
    const orgs = await getUserOrgs(authEnv, userId);
    const [firstOrg, ...otherOrgs] = orgs;
    if (!firstOrg) {
      return Response.json(
        { error: "User has no organizations" },
        { status: 400 },
      );
    }
    orgId = (await selectOrdinaryLoginOrg(authEnv, [firstOrg, ...otherOrgs])).org_id;
    const workspaces = await listUserWorkspaces(
      authEnv,
      userId,
      orgId,
    );
    workspaceId = workspaces[0]?.id ?? null;
  }

  const { signedToken } = await createSession(
    authEnv,
    userId,
    orgId,
    workspaceId,
    {
      name: user.name,
      email: user.email,
    },
  );

  return Response.json(
    { success: true },
    {
      headers: {
        ...tabWorkspaceHeaders(orgId, workspaceId),
        "Set-Cookie": createSessionCookieHeader(signedToken, request),
      },
    },
  );
}
