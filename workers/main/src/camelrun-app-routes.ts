export const CAMELRUN_APP_TIMEOUT_MS = 60_000;

// Only the reserved app field can prove ownership for both legacy and scoped agents.
export function appAgentContextApp(appId: string | undefined, appInstanceId?: string | null): string {
  if (typeof appId !== "string" || !appId || /[.@]/.test(appId)) throw new Error("Missing app scope");
  if (appInstanceId == null || appInstanceId === "") return appId;
  if (typeof appInstanceId !== "string" || /[^A-Za-z0-9-]/.test(appInstanceId)) throw new Error("Missing app scope");
  return `${appId}@${appInstanceId}`;
}

export function parseAppAgentContextApp(value: string) {
  const separator = value.indexOf("@");
  return separator < 0 ? { appId: value, appInstanceId: null }
    : { appId: value.slice(0, separator), appInstanceId: value.slice(separator + 1) };
}

export function appAgentKeyPrefix(appId: string | undefined, appInstanceId?: string | null): string {
  return `capp.${appAgentContextApp(appId, appInstanceId)}.`;
}

// A saved bundle can outlive the app that deployed it. Only the registry supplies the instance.
export function camelRunBindingProps(stored: Record<string, unknown>, appInstanceId?: string | null) {
  const props = { ...stored };
  if (typeof appInstanceId === "string" && appInstanceId) props.appInstanceId = appInstanceId;
  else delete props.appInstanceId;
  return props;
}

const routes = {
  "GET models": "models",
  "GET agents": "agent_list",
  "PUT agents/:key": "agent_upsert",
  "GET agents/:key": "agent_get",
  "DELETE agents/:key": "agent_delete",
  "POST agents/:key/runs": "run_start",
  "GET agents/:key/runs": "run_list",
  "GET agents/:key/runs/:id": "run_get",
  "GET agents/:key/events": "events",
  "GET agents/:key/history": "history",
  "GET agents/:key/inputs": "inputs",
  "POST agents/:key/inputs/:id": "input_answer",
  "POST agents/:key/abort": "abort",
  "POST agents/:key/reset-context": "reset_context",
  "POST agents/:key/fork": "fork",
} as const;
export type AppAgentOperation = (typeof routes)[keyof typeof routes];

export function matchCamelRunAppRoute(method: string, path: string) {
  const [, version, resource, segment, action, id, ...extra] = path.split("/");
  if (version !== "v2" || extra.length || segment === "" || action === "" || id === "") return;
  const route = [resource, segment && ":key", action, id && ":id"].filter(Boolean).join("/");
  const operation = routes[`${method} ${route}` as keyof typeof routes];
  if (operation) return { operation, segment, action, id };
}

/** The self-host dispatcher and the hosted broker use the same SDK refusal. */
export function camelRunUnavailableResponse() {
  return Response.json(
    {
      error: {
        code: "camelrun_unavailable",
        message: "camelRun agents are not available on this camelAI installation.",
      },
    },
    { status: 501 },
  );
}
