import { useEffect, useState } from "react";
import { CircleAlert, FolderX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appProjectUrl, type AppProjectResponse, type CodeProject } from "@/lib/project-code";
import { CodeViewState, ProjectCodeViewSkeleton } from "./code-view-state";
import { ProjectCodeView, responseError, type ProjectCodeViewProps } from "./project-code-view";

export type AppCodeViewProps = Pick<
  ProjectCodeViewProps,
  "workspaceId" | "refreshKey" | "onRequestDeploy" | "onRequestChange" | "previewTabId"
> & { scriptName: string };

export function UnlinkedAppCodeState() {
  return (
    <div className="h-full flex-1">
      <CodeViewState
        icon={FolderX}
        title="No code to show"
        description="This app isn't linked to a project, so its code can't be shown here."
      />
    </div>
  );
}

function AppCodeSession({ workspaceId, scriptName, refreshKey, onRequestDeploy, onRequestChange, previewTabId }: AppCodeViewProps) {
  const [project, setProject] = useState<CodeProject | null>();
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    async function load() {
      const response = await fetch(appProjectUrl(workspaceId, scriptName), {
        credentials: "same-origin",
        signal: request.signal,
      });
      if (!response.ok && response.status !== 404) throw await responseError(response);
      const next = response.status === 404 ? null : (await response.json<AppProjectResponse>()).project;
      if (!request.signal.aborted) {
        setProject(next);
        setError(null);
      }
    }
    void load().catch((cause) => {
      if (request.signal.aborted) return;
      console.error("Couldn't load this app's code", cause);
      setError(cause.message);
    });
    return () => request.abort();
  }, [workspaceId, scriptName, retry, refreshKey]);
  if (project === undefined && error)
    return (
      <CodeViewState
        icon={CircleAlert}
        title="Couldn't load this app's code"
        description={error}
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setError(null);
              setRetry(retry + 1);
            }}
          >
            Try again
          </Button>
        }
      />
    );
  if (project === undefined) return <ProjectCodeViewSkeleton />;
  if (project === null) return <UnlinkedAppCodeState />;
  return (
    <ProjectCodeView
      workspaceId={workspaceId}
      projectRef={project.id}
      refIsProjectId
      appName={scriptName}
      layout="panel"
      previewTabId={previewTabId}
      refreshKey={refreshKey}
      onRequestDeploy={onRequestDeploy}
      onRequestChange={onRequestChange}
    />
  );
}

export function AppCodeView(props: AppCodeViewProps) {
  return <AppCodeSession key={JSON.stringify([props.workspaceId, props.scriptName])} {...props} />;
}
export default AppCodeView;
