/** Under the chat's Private/Public menu. */
export const APP_VISIBILITY_MENU_NOTE =
  "Private takes effect as soon as it's saved. Public can take a few seconds.";

/** Under the Public Access switch in App Settings. */
export const APP_VISIBILITY_SWITCH_NOTE =
  "Turning public access off takes effect as soon as it's saved. Turning it on can take a few seconds.";

export function appVisibilitySavedMessage(scriptName: string, isPublic: boolean): string {
  return `${scriptName} is now ${isPublic ? "public" : "private"}`;
}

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
