import { useOptionalAuthData } from "@/hooks/use-auth-data";

export function ScopeFields({ orgId, workspaceId }: { orgId: string; workspaceId?: string }) {
  const userId = useOptionalAuthData()?.user?.id;
  return (
    <>
      {userId && <input type="hidden" name="scopeUserId" value={userId} />}
      <input type="hidden" name="scopeOrgId" value={orgId} />
      {workspaceId && <input type="hidden" name="scopeWorkspaceId" value={workspaceId} />}
    </>
  );
}
