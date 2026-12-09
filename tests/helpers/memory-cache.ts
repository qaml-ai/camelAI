import { vi } from "vitest";

/** The Cache API consumes writes and returns a fresh response body on every hit. */
export function createMemoryCache() {
  const entries = new Map<string, { status: number; headers: Headers; body: ArrayBuffer | null }>();
  const url = (key: RequestInfo | URL) => key instanceof Request ? key.url : String(key);
  const match = vi.fn(async (key: RequestInfo | URL) => {
    const entry = entries.get(url(key));
    return entry && new Response(entry.body, { status: entry.status, headers: entry.headers });
  });
  const put = vi.fn(async (key: RequestInfo | URL, response: Response) => {
    entries.set(url(key), {
      status: response.status,
      headers: new Headers(response.headers),
      body: response.body === null ? null : await response.arrayBuffer(),
    });
  });
  return { entries, match, put };
}
