import { staleScopeResponse } from "@/lib/settings-scope";
import { useLoaderData } from "react-router";
import type { Route } from "./+types/_app.settings.organization.workspaces";
import {
  requireAuthContext,
  requireOrgAdmin,
  getAuthEnv,
} from "@/lib/auth.server";
import { getEnv } from "@/lib/cloudflare.server";
import {
  createWorkspace,
  archiveWorkspace,
  listOrgWorkspaces,
} from "@/lib/auth-do";
import { Separator } from "@/components/ui/separator";
import { SettingsHeader } from "@/components/settings/settings-header";
import { WorkspacesList } from "@/components/settings/workspaces-list";
import { retryTransientDurableObjectRead } from "@/lib/do-rpc-retry.server";

type WorkspaceSummaryCounts = {
  workspaceId: string;
  memberCount: number;
  publishedApps: number;
};

export function meta() {
  return [
    { title: "Workspaces - Settings - camelAI" },
    { name: "description", content: "Manage workspaces" },
  ];
}

async function loadWorkspaceSummaryCounts(
  orgStub: ReturnType<ReturnType<typeof getAuthEnv>["ORG"]["get"]>,
  workspaceIds: string[],
): Promise<WorkspaceSummaryCounts[]> {
  return retryTransientDurableObjectRead(
    "OrgDO.getWorkspaceSummaryCounts",
    () =>
      (
        orgStub as unknown as {
          getWorkspaceSummaryCounts(
            workspaceIds: string[],
          ): Promise<WorkspaceSummaryCounts[]>;
        }
      ).getWorkspaceSummaryCounts(workspaceIds),
  );
}

export async function action({ request, context }: Route.ActionArgs) {
  const authContext = await requireAuthContext(request, context);
  const formData = await request.formData();
  const stale = staleScopeResponse(formData, { orgId: authContext.currentOrg.id });
  if (stale) return stale;
  await requireOrgAdmin(request, context, authContext.currentOrg.id);
  const intent = formData.get("intent");
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);
  const orgId = authContext.currentOrg!.id;
  const actorId = authContext.user!.id;

  if (intent === "createWorkspace") {
    const name = formData.get("name") as string;
    const description = formData.get("description") as string;
    if (!name?.trim()) {
      return { error: "Workspace name is required" };
    }
    try {
      await createWorkspace(
        authEnv,
        orgId,
        name.trim(),
        actorId,
        description?.trim() || null,
      );
    } catch (err) {
      if (err instanceof Error && err.message.includes("already exists")) {
        return {
          error:
            "A workspace with that name already exists in this organization",
        };
      }
      if (err instanceof Error && err.message.includes("billing plan")) {
        return { error: err.message };
      }
      throw err;
    }
    return { success: true };
  }

  if (intent === "archiveWorkspace") {
    const workspaceId = formData.get("workspaceId") as string;
    if (!workspaceId) {
      return { error: "Workspace ID is required" };
    }
    try {
      await archiveWorkspace(authEnv, workspaceId, actorId, {
        expectedOrgId: orgId,
      });
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.includes("does not belong to this organization")
      ) {
        return Response.json({ error: err.message }, { status: 403 });
      }
      throw err;
    }
    return { success: true };
  }

  return { error: "Unknown action" };
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const authContext = await requireAuthContext(request, context);
  const env = getEnv(context);
  const authEnv = getAuthEnv(env);

  // Determine current user's role for permission gating
  const currentUserOrg = authContext.orgs.find(
    (o) => o.org_id === authContext.currentOrg.id,
  );
  const currentUserRole = currentUserOrg?.role ?? "member";
  const canManage = currentUserRole === "owner" || currentUserRole === "admin";

  const orgStub = authEnv.ORG.get(
    authEnv.ORG.idFromName(authContext.currentOrg.id),
  );

  const workspaces = authContext.workspaces ?? [];
  const summaryCounts = await loadWorkspaceSummaryCounts(
    orgStub,
    workspaces.map((ws) => ws.id),
  );
  const summaryCountMap = new Map(
    summaryCounts.map((counts) => [counts.workspaceId, counts]),
  );

  // Build WorkspaceSummary objects
  const workspaceSummaries = workspaces.map((ws) => ({
    id: ws.id,
    org_id: ws.org_id,
    name: ws.name,
    description: ws.description,
    created_at: ws.created_at,
    avatar: ws.avatar,
    member_count: summaryCountMap.get(ws.id)?.memberCount ?? 0,
    published_apps: summaryCountMap.get(ws.id)?.publishedApps ?? 0,
    compute_tier: ws.compute_tier ?? "standard",
  }));

  // When user has no accessible workspaces, check if the org actually has workspaces
  let orgWorkspaceCount = workspaceSummaries.length;
  if (workspaceSummaries.length === 0) {
    const allOrgWorkspaces = await listOrgWorkspaces(
      authEnv,
      authContext.currentOrg.id,
    );
    orgWorkspaceCount = allOrgWorkspaces.length;
  }

  return {
    org: authContext.currentOrg,
    workspaces: workspaceSummaries,
    currentWorkspaceId: authContext.currentWorkspace?.id,
    canManage,
    orgWorkspaceCount,
  };
}

export default function WorkspacesPage() {
  const { org, workspaces, currentWorkspaceId, canManage, orgWorkspaceCount } =
    useLoaderData<typeof loader>();

  return (
    <div className="space-y-6">
      <SettingsHeader
        title="Workspaces"
        description="Manage workspaces in your organization."
      />
      <Separator />
      <WorkspacesList
        orgId={org.id}
        workspaces={workspaces}
        canManage={canManage}
        currentWorkspaceId={currentWorkspaceId ?? null}
        orgWorkspaceCount={orgWorkspaceCount}
      />
    </div>
  );
}
