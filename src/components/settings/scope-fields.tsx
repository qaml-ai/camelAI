export function ScopeFields({ orgId, workspaceId }: { orgId: string; workspaceId?: string }) {
  return (
    <>
      <input type="hidden" name="scopeOrgId" value={orgId} />
      {workspaceId && <input type="hidden" name="scopeWorkspaceId" value={workspaceId} />}
    </>
  );
}
