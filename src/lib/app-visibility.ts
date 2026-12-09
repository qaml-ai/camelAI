export const APP_VISIBILITY_PROPAGATION_NOTE =
  "Changes can take up to a minute to apply everywhere. Workspace members stay signed in and can still open private apps.";

export function buildSetAppPublicPayload({
  scopeOrgId,
  scopeWorkspaceId,
  scriptName,
  isPublic,
  threadId,
}: {
  scopeOrgId: string;
  scopeWorkspaceId: string;
  scriptName: string;
  isPublic: boolean;
  threadId?: string;
}) {
  return {
    scopeOrgId,
    scopeWorkspaceId,
    intent: 'setAppPublic',
    scriptName,
    isPublic: String(isPublic),
    ...(threadId ? { threadId } : {}),
  };
}
