export const APP_VISIBILITY_PROPAGATION_NOTE =
  "Turning public access off takes effect everywhere as soon as it's saved. Turning it on can take a few seconds.";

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
