import { useEffect, useState, type ReactNode } from "react";
import { data, useFetcher, useParams } from "react-router";
import { toast } from "sonner";
import { ExternalLink, MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Route } from "./+types/_app.apps.$scriptName.code";
import { requireAuthContext } from "@/lib/auth.server";
import { getEnv } from "@/lib/cloudflare.server";
import { getAuthEnv } from "@/lib/auth-helpers";
import { getWorkerScript } from "@/lib/auth-do";
import { getAppUrlContext } from "@/lib/app-url.server";
import { getPreferredAppUrl } from "@/lib/app-url";
import { APP_BUILD_ID } from "@/lib/app-build-id";
import { buildAppWorkSystemMessage } from "@/lib/app-chat-context";
import { buildAppThreadFallbackTitle } from "@/lib/thread-title";
import { useAuthData } from "@/hooks/use-auth-data";
import { isWorkspaceSwitchSupersededError, useSwitchWorkspace } from "@/hooks/use-auth-actions";
import { SwitchWorkspaceDialog } from "@/components/history/switch-workspace-dialog";
import { PageHeader } from "@/components/page-header";
import { ProjectCodeView } from "@/components/project-code/project-code-view";
import { ProjectCodeLeaveGuardProvider, useProjectCodeLeaveGuard } from "@/components/project-code/project-code-leave-guard";
import { ProjectCodeViewSkeleton } from "@/components/project-code/code-view-state";
import { UnlinkedAppCodeState } from "@/components/project-code/app-code-view";

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const auth = await requireAuthContext(request, context);
  const env = getEnv(context);
  const script = await getWorkerScript(getAuthEnv(env), auth.currentOrg.id, params.scriptName);
  if (
    !script?.workspace_id ||
    !auth.workspaces.some((ws) => ws.id === script.workspace_id && ws.access_level !== "none")
  ) {
    throw data(null, { status: 404 });
  }
  return {
    orgId: auth.currentOrg.id,
    scriptName: script.script_name,
    workspaceId: script.workspace_id,
    projectId: script.project_id ?? null,
    appUrl: getPreferredAppUrl(script, {
      hostname: getAppUrlContext(env, request),
      orgSlug: auth.currentOrg.slug,
    }),
  };
}

export function meta({ params }: Route.MetaArgs) {
  return [{ title: `${params.scriptName} code - camelAI` }];
}

function CodePageLayout({ scriptName, actions, children }: { scriptName: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <PageHeader
        actions={actions}
        breadcrumbs={[{ label: "Apps", href: "/apps" }, { label: scriptName }, { label: "Code" }]}
      />
      <div className="flex min-h-0 flex-1 flex-col px-4 pb-4">
        <div className="flex min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-background">
          {children}
        </div>
      </div>
    </>
  );
}

export function HydrateFallback() {
  const { scriptName } = useParams();
  return (
    <CodePageLayout scriptName={scriptName ?? ""}>
      <ProjectCodeViewSkeleton layout="page" />
    </CodePageLayout>
  );
}

export default function AppCodePage(props: Pick<Route.ComponentProps, "loaderData">) {
  return <ProjectCodeLeaveGuardProvider><AppCodePageContent {...props} /></ProjectCodeLeaveGuardProvider>;
}

function AppCodePageContent({ loaderData }: Pick<Route.ComponentProps, "loaderData">) {
  const { orgId, scriptName, workspaceId, projectId, appUrl } = loaderData;
  const { currentWorkspace, workspaces } = useAuthData();
  const { switchWorkspace, isSwitching } = useSwitchWorkspace();
  const { confirmLeave } = useProjectCodeLeaveGuard();
  const fetcher = useFetcher<{ code?: string; error?: string }>();
  const [pending, setPending] = useState<string | null>(null);
  const target = workspaces?.find((workspace) => workspace.id === workspaceId);

  useEffect(() => {
    if (fetcher.state !== "idle") return;
    if (fetcher.data?.code === "stale_scope") toast.error("This page is out of date. Reload it and try again.");
    else if (typeof fetcher.data?.error === "string") toast.error(fetcher.data.error);
  }, [fetcher.state, fetcher.data]);

  async function startChat(message: string) {
    if (fetcher.state !== "idle" || !(await confirmLeave())) return;
    const context = buildAppWorkSystemMessage({ scriptName, appUrl, projectId });
    void fetcher.submit(
      {
        intent: "createThreadAndStart",
        clientBuildId: APP_BUILD_ID,
        initialTitle: buildAppThreadFallbackTitle(scriptName),
        scopeOrgId: orgId,
        scopeWorkspaceId: workspaceId,
        firstMessage: message ? context + "\n\n" + message : context,
        previewApps: scriptName,
      },
      { method: "post", action: "/chat" },
    );
  }
  function requestChat(message = "") {
    if (fetcher.state !== "idle" || isSwitching) return;
    if (!currentWorkspace) {
      toast.error("No workspace selected");
      return;
    }
    if (currentWorkspace.id === workspaceId) void startChat(message);
    else if (target) setPending(message);
    else toast.error("Could not find target workspace");
  }

  return (
    <CodePageLayout
      scriptName={scriptName}
      actions={
        <>
          <Button variant="ghost" size="sm" asChild>
            <a href={appUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink /> Open app
            </a>
          </Button>
          <Button variant="outline" size="sm" onClick={() => requestChat()}>
            <MessageSquarePlus /> Chat about this app
          </Button>
        </>
      }
    >
      {projectId ? (
        <ProjectCodeView
          workspaceId={workspaceId}
          projectRef={projectId}
          refIsProjectId
          appName={scriptName}
          layout="page"
          onRequestDeploy={requestChat}
          onRequestChat={() => requestChat()}
        />
      ) : (
        <UnlinkedAppCodeState />
      )}
      {pending !== null && target && (
        <SwitchWorkspaceDialog
          open
          onOpenChange={(open) => {
            if (!open) setPending(null);
          }}
          workspace={target}
          loading={isSwitching}
          description={pending
            ? "This app belongs to a different workspace. Switch to {workspace} to ask camelCode to deploy it."
            : "This app belongs to a different workspace. Switch to {workspace} to start a chat about this app."}
          onConfirm={async () => {
            setPending(null);
            if (!(await confirmLeave())) return;
            try {
              await switchWorkspace(workspaceId);
              // The editor can change while the workspace switch is in flight.
              void startChat(pending);
            } catch (error) {
              if (!isWorkspaceSwitchSupersededError(error)) toast.error("Failed to switch workspace");
            }
          }}
        />
      )}
    </CodePageLayout>
  );
}
