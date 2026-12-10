import { waitUntil } from "@/lib/wait-until";
import { getEnv } from "@/lib/cloudflare.server";
import type { Route } from "./+types/workspaces.$id.projects.$project.code.archive";
import { untrustedFileHeaders } from "@/lib/file-content-headers";
import { ProjectFilesystemClient, WorkspaceFilesystemClient, projectNameKey } from "../../../workers/main/src/workspace-filesystem-do";
import { recordObservabilityEvent } from "../../../workers/main/src/observability";
import { requireWorkspaceAccess } from "./workspaces.utils";
import { cacheControl, codeJson, codeRouteError, freshAuthRequest, requireCodeProject } from "./workspace-project-code.server";

function leasedStream(stream: ReadableStream<Uint8Array>, renew: () => Promise<boolean>, release: () => void) {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const scheduleRenewal = () => setTimeout(() => waitUntil(renewLease()), 60_000);
      async function renewLease() {
        try {
          if (await renew() || !open) return;
          open = false;
          const error = new Error("Project archive lease no longer exists");
          controller.error(error);
          await reader.cancel(error).catch(reason => console.error("Failed to cancel project archive", reason));
          reader.releaseLock();
        } catch (error) {
          console.error("Failed to renew project archive lease", error);
        } finally {
          if (open) timer = scheduleRenewal();
        }
      }
      let timer = scheduleRenewal();
      // Close, error and cancellation settle this promise even between downstream reads.
      const finish = () => {
        clearTimeout(timer);
        if (open) release();
        open = false;
      };
      void reader.closed.then(finish, finish);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) {
          controller.enqueue(value);
          return;
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      reader.releaseLock();
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { reader.releaseLock(); }
    },
  }, { highWaterMark: 0 });
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  let release: (() => void) | undefined;
  let stream: ReadableStream<Uint8Array> | undefined;
  try {
    const auth = await requireWorkspaceAccess(request, context, params.id);
    const env = getEnv(context);
    const workspace = new WorkspaceFilesystemClient(env, params.id);
    const project = await requireCodeProject(workspace, params.project, request);
    const slug = projectNameKey(project.name);
    const headers = { "Content-Type": "application/zip", "Cache-Control": cacheControl, ...untrustedFileHeaders(slug + ".zip", false, "application/zip") };
    if (request.method === "HEAD") return new Response(null, { headers });

    const lease = await workspace.acquireCodeArchiveLease({ projectId: project.id, userId: auth.userId });
    if (!lease.ok) {
      return new Response("Too many downloads of this project are running. Try again in a minute.", {
        status: 429, headers: { "Content-Type": "text/plain", "Cache-Control": cacheControl, "Retry-After": "30" },
      });
    }
    let released = false;
    release = () => {
      if (released) return;
      released = true;
      waitUntil(workspace.releaseCodeArchiveLease(lease.leaseId).catch(error => console.error("Failed to release project archive lease", error)));
    };
    const fs = new ProjectFilesystemClient(env, project.id);
    const archive = await fs.codeArchive({ rootName: slug });
    if (!archive.ok) {
      release();
      return new Response("This project is too large to download as a zip.", {
        status: 413, headers: { "Content-Type": "text/plain", "Cache-Control": cacheControl },
      });
    }

    stream = archive.stream;
    const admission = await requireWorkspaceAccess(freshAuthRequest(request), context, params.id);
    if (admission.userId !== auth.userId) throw codeJson({ error: "User changed during download" }, 403);

    recordObservabilityEvent(env, { event: "project_code_archive_exported", component: "project_code",
      workspaceId: auth.workspaceId, orgId: auth.orgId, userId: auth.userId, count: archive.fileCount, size: archive.totalBytes });
    stream = leasedStream(stream, () => workspace.renewCodeArchiveLease(lease.leaseId), release);
    return new Response(stream, { headers });
  } catch (error) {
    release?.();
    if (stream) await stream.cancel().catch(reason => console.error("Failed to cancel project archive", reason));
    return codeRouteError(error, "Failed to export project archive");
  }
}
