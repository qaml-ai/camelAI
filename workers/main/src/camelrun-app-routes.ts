export const CAMELRUN_APP_TIMEOUT_MS = 60_000;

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
  "POST agents/:key/compact": "compact",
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
