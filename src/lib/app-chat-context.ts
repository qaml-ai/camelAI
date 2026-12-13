export interface AppChatContextInput {
  scriptName: string;
  appUrl: string;
  projectId?: string | null;
}

/**
 * Hidden context sent when a user starts a chat from an app card. App source is
 * DO-backed project storage; never direct the agent toward retired VM checkouts
 * or Wrangler-file searches. A project id outside the platform's id format is
 * treated as unlinked, so it is never echoed into the message.
 */
export function buildAppWorkSystemMessage(input: AppChatContextInput): string {
  const projectId = input.projectId?.trim();
  const sourceInfo = projectId && /^[a-z0-9-]{1,63}$/.test(projectId)
    ? ` The source project id is "${projectId}". To deploy it, call deploy_project with project_id "${projectId}". To read or edit its files, filter list_projects' result in code for id "${projectId}" (clones sit under clones[]; don't print the whole list) and use that project's name with location "project".`
    : ' The source project is not linked in app metadata. Use list_projects and, if needed, list_apps from your code tool to match the app to a DO-backed project. Do not search VM or local filesystem paths.';
  return `<camelai system message>I'd like to work on the app "${input.scriptName}" at ${input.appUrl}.${sourceInfo}</camelai system message>`;
}
