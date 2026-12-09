import type { AuthEnv } from "./auth-helpers";
import type { Workspace } from "@/types";
import { getAppIndexReadDatabase } from "../../workers/main/src/app-index-db";
import { retryTransientDurableObjectRead } from "./do-rpc-retry.server";

const WORKSPACE_ORG_INDEX_PREFIX = "workspace_org:";

export async function getWorkspaceOrgId(
  env: Pick<AuthEnv, "APP_KV" | "APP_DB" | "WORKSPACE">,
  workspaceId: string,
): Promise<string | null> {
  const indexed = await env.APP_KV.get(`${WORKSPACE_ORG_INDEX_PREFIX}${workspaceId}`);
  if (indexed) return indexed;
  const appIndex = getAppIndexReadDatabase(env);
  const orgId = appIndex ? await appIndex.getWorkspaceOrgId(workspaceId) : null;
  if (orgId) {
    await env.APP_KV.put(`${WORKSPACE_ORG_INDEX_PREFIX}${workspaceId}`, orgId);
    return orgId;
  }
  const workspaceStub = env.WORKSPACE.get(env.WORKSPACE.idFromName(workspaceId));
  const workspace = await retryTransientDurableObjectRead(
    "WorkspaceDO.getInfo",
    () =>
      (
        workspaceStub as unknown as {
          getInfo(): Promise<Workspace | null>;
        }
      ).getInfo(),
  );
  if (workspace?.org_id) {
    await env.APP_KV.put(
      `${WORKSPACE_ORG_INDEX_PREFIX}${workspaceId}`,
      workspace.org_id,
    );
    return workspace.org_id;
  }
  return null;
}
