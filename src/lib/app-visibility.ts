export const APP_VISIBILITY_PROPAGATION_NOTE =
  "Changes can take up to a minute to apply everywhere. Workspace members stay signed in and can still open private apps.";

export function buildSetAppPublicPayload({
  scriptName,
  isPublic,
  threadId,
}: {
  scriptName: string;
  isPublic: boolean;
  threadId?: string;
}) {
  return {
    intent: 'setAppPublic',
    scriptName,
    isPublic: String(isPublic),
    ...(threadId ? { threadId } : {}),
  };
}
