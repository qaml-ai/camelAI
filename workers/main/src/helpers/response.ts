/**
 * Response helper functions
 */

export function redirect(url: string): Response {
  return new Response(null, { status: 302, headers: { Location: url } });
}

export const text = (body: string, status = 200) => new Response(body, { status });
