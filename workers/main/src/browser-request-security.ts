/**
 * Guard the session-authenticated React Router surface. SameSite cookies are
 * insufficient: deployed user apps can be on a sibling (same-site) origin.
 * Webhooks and bearer-auth Worker routes run before this guard.
 */
export function rejectCrossOriginMutation(request: Request): Response | null {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return null;
  const forbidden = () => Response.json({ error: "Invalid request origin" }, { status: 403 });
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") return forbidden();

  const origin = request.headers.get("Origin");
  const referer = request.headers.get("Referer");
  const source = origin ?? referer;
  if (source !== null) {
    try {
      if (new URL(source).origin !== new URL(request.url).origin) return forbidden();
    } catch {
      return forbidden();
    }
    return null;
  }
  if (site === "same-origin") return null;
  // Non-browser callers may authenticate explicitly without browser metadata.
  // Cookie-authenticated calls must prove their source, even if Referrer-Policy
  // suppresses the Referer header. Browsers supply Origin on same-origin POSTs.
  return request.headers.has("Cookie") ? forbidden() : null;
}

/** The product's own pages may be framed only by the product itself. */
export const FRAME_ANCESTORS_SELF = "frame-ancestors 'self'";

// A policy that sandboxes the document (an untrusted file in an opaque origin)
// or names its own frame ancestors is that response's own framing decision.
const OWN_FRAMING_POLICY = /(?:^|[;,])\s*(?:sandbox|frame-ancestors)(?=[\s;,]|$)/i;

/**
 * Keeps main-worker pages out of other sites' frames. Deployed apps on a
 * sibling host are same-site, so a framed product page would carry the
 * signed-in session and its controls could be clicked under a disguise.
 * Responses that sandbox themselves keep their own policy: the product's file
 * previews frame them, and frames nested inside those previews have an opaque
 * origin that `'self'` would refuse.
 */
export function withFrameAncestorsPolicy(response: Response): Response {
  // A WebSocket upgrade cannot be rebuilt (and is never framed).
  if (response.status === 101) return response;
  if (OWN_FRAMING_POLICY.test(response.headers.get("Content-Security-Policy") ?? "")) return response;
  const guarded = new Response(response.body, response);
  guarded.headers.append("Content-Security-Policy", FRAME_ANCESTORS_SELF);
  if (!guarded.headers.has("X-Frame-Options")) guarded.headers.set("X-Frame-Options", "SAMEORIGIN");
  return guarded;
}

export function guardFraming<Env, Context>(
  handle: (request: Request, env: Env, context: Context) => Promise<Response>,
) {
  return async (request: Request, env: Env, context: Context) =>
    withFrameAncestorsPolicy(await handle(request, env, context));
}
