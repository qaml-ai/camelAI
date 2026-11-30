import { validateOutboundHttpUrl } from "../../../src/lib/remote-mcp";

export const DEFAULT_MCP_HTTP_TIMEOUT_MS = 30_000;
export const ANALYTICS_MCP_HTTP_TIMEOUT_MS = 60_000;
export const DEFAULT_MCP_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MCP_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const DEFAULT_SENSITIVE_REDIRECT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-shopify-access-token",
  "x-clickhouse-key",
  "x-clickhouse-user",
];

export interface FetchMcpHttpOptions {
  /** Maximum redirect hops to follow manually (defaults to 5). */
  maxRedirects?: number;
  /** Require HTTPS on the initial URL and all redirect targets. */
  requireHttps?: boolean;
  /** Optional origin pin: if set, any redirect leaving this origin is rejected. */
  allowedOrigin?: string;
  /** Additional header names (e.g. custom auth headers) to strip on cross-origin redirects. */
  sensitiveHeaders?: Iterable<string>;
}

function stripHeaders(
  headers: HeadersInit | undefined,
  namesToStrip: ReadonlySet<string>,
): HeadersInit | undefined {
  if (!headers || namesToStrip.size === 0) return headers;
  if (headers instanceof Headers) {
    const next = new Headers();
    headers.forEach((value, key) => {
      if (!namesToStrip.has(key.toLowerCase())) next.append(key, value);
    });
    return next;
  }
  if (Array.isArray(headers)) {
    return headers.filter(([key]) => !namesToStrip.has(key.toLowerCase()));
  }
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!namesToStrip.has(key.toLowerCase())) next[key] = value;
  }
  return next;
}

export function textToolResult(value: unknown): Record<string, unknown> {
  return {
    content: [
      {
        type: "text",
        text:
          typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

export async function fetchMcpHttp(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs: number | null = DEFAULT_MCP_HTTP_TIMEOUT_MS,
  options: FetchMcpHttpOptions = {},
): Promise<Response> {
  const initialUrl = validateOutboundHttpUrl(input, {
    requireHttps: options.requireHttps,
    label: "Upstream URL",
  });
  if (options.allowedOrigin && initialUrl.origin !== options.allowedOrigin) {
    throw Object.assign(
      new Error(`Upstream request was blocked because it left ${options.allowedOrigin}.`),
      { status: 400 },
    );
  }

  const timeoutSignal =
    typeof timeoutMs === "number" ? AbortSignal.timeout(timeoutMs) : null;
  const signal =
    timeoutSignal && init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : (timeoutSignal ?? init.signal);

  const followRedirects = init.redirect !== "manual";
  const maxRedirects = options.maxRedirects ?? DEFAULT_MCP_MAX_REDIRECTS;
  const sensitiveHeaderSet = new Set<string>(DEFAULT_SENSITIVE_REDIRECT_HEADERS);
  if (options.sensitiveHeaders) {
    for (const name of options.sensitiveHeaders) {
      const normalized = name.trim().toLowerCase();
      if (normalized) sensitiveHeaderSet.add(normalized);
    }
  }

  let currentUrl = initialUrl;
  let currentInit: RequestInit = {
    ...init,
    redirect: "manual",
    ...(signal ? { signal } : {}),
  };

  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    let response: Response;
    try {
      const target = redirects === 0 && typeof input === "string"
        ? input
        : currentUrl;
      response = await fetch(target, currentInit);
    } catch (error) {
      if (
        timeoutSignal?.aborted ||
        (timeoutMs !== null &&
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError"))
      ) {
        throw Object.assign(
          new Error(`Upstream connection request timed out after ${timeoutMs}ms`),
          { status: 504 },
        );
      }
      throw error;
    }

    if (!followRedirects || !REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    const location = response.headers.get("location");
    if (!location) return response;

    // Drain/cancel the unconsumed redirect body before following or throwing
    // so Workers never leaks outbound connection slots.
    await response.body?.cancel().catch(() => undefined);

    if (redirects === maxRedirects) {
      throw Object.assign(
        new Error(`Upstream connection request exceeded the redirect limit (${maxRedirects}).`),
        { status: 502 },
      );
    }

    let resolvedLocation: URL;
    try {
      resolvedLocation = new URL(location, currentUrl);
    } catch {
      throw Object.assign(
        new Error("Upstream redirect Location header is not a valid URL."),
        { status: 502 },
      );
    }

    const nextUrl = validateOutboundHttpUrl(resolvedLocation, {
      requireHttps: options.requireHttps,
      label: "Upstream redirect URL",
    });

    if (options.allowedOrigin && nextUrl.origin !== options.allowedOrigin) {
      throw Object.assign(
        new Error(`Upstream redirect was blocked because it left ${options.allowedOrigin}.`),
        { status: 400 },
      );
    }

    let nextHeaders = currentInit.headers;
    if (nextUrl.origin !== currentUrl.origin) {
      nextHeaders = stripHeaders(nextHeaders, sensitiveHeaderSet);
    }

    const currentMethod = (currentInit.method ?? "GET").toUpperCase();
    const downgradeToGet =
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && currentMethod === "POST");
    if (downgradeToGet) {
      nextHeaders = stripHeaders(nextHeaders, new Set(["content-length", "content-type"]));
      currentInit = {
        ...currentInit,
        method: "GET",
        body: undefined,
        headers: nextHeaders,
      };
    } else if (nextHeaders !== currentInit.headers) {
      currentInit = {
        ...currentInit,
        headers: nextHeaders,
      };
    }

    currentUrl = nextUrl;
  }

  throw Object.assign(
    new Error("Upstream connection request could not resolve its redirect."),
    { status: 502 },
  );
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes = DEFAULT_MCP_MAX_RESPONSE_BYTES,
): Promise<string> {
  const limit = Math.max(0, Math.floor(maxBytes));
  const contentLength = response.headers?.get("content-length");
  const declared = contentLength === null || contentLength === undefined ? null : Number(contentLength);
  if (declared !== null && Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw Object.assign(
      new Error(`Upstream response exceeded ${limit} byte limit`),
      { status: 502 },
    );
  }
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > limit) {
      throw Object.assign(
        new Error(`Upstream response exceeded ${limit} byte limit`),
        { status: 502 },
      );
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let done = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      done = chunk.done;
      if (done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => undefined);
        throw Object.assign(
          new Error(`Upstream response exceeded ${limit} byte limit`),
          { status: 502 },
        );
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    if (!done) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

export function objectArg(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseJsonObject(
  value: string | null | undefined,
): Record<string, unknown> {
  if (!value) return {};
  try {
    return objectArg(JSON.parse(value));
  } catch {
    return {};
  }
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw Object.assign(new Error(`${field} is required`), { status: 400 });
  }
  return value.trim();
}
