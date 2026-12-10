import { TAB_ORG_HEADER, TAB_WORKSPACE_HEADER } from "../../../../src/lib/tab-workspace";

// Fetch forwards custom headers on redirects. Inspect the final response from
// every main-worker route before the browser can follow it. Never replay the request.
export function guardPinnedRedirects<Env, Context>(
  handle: (request: Request, env: Env, context: Context) => Promise<Response>,
) {
  return async (request: Request, env: Env, context: Context) => {
    const response = await handle(request, env, context);
    if (response.status < 300 || response.status >= 400) return response;

    const location = response.headers.get("Location");
    if (location === null) return response;
    const origin = new URL(request.url).origin;
    if (URL.canParse(location, request.url) && new URL(location, request.url).origin === origin) return response;

    if (!(request.headers.has(TAB_ORG_HEADER) || request.headers.has(TAB_WORKSPACE_HEADER))) {
      // A cached navigation redirect must not be reused for a later pinned fetch.
      const navigation = new Response(response.body, response);
      navigation.headers.append("Vary", `${TAB_ORG_HEADER}, ${TAB_WORKSPACE_HEADER}`);
      return navigation;
    }
    return Response.json({
      error: "Open this link in your browser to continue.",
      code: "pinned_cross_origin_redirect",
    }, { status: 409, headers: { "Cache-Control": "no-store" } });
  };
}
