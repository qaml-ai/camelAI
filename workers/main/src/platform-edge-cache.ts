/**
 * Platform entries in the zone's shared Cache API (`caches.default`).
 *
 * Deployed apps run as Dynamic Workers on the dispatcher's zones, and through
 * *.apps.camelai.dev on the main worker's zone. Whether their `caches.default`
 * is the loader's zone cache is undocumented (Workers for Platforms disables it
 * for untrusted user Workers; the Worker Loader docs are silent), so platform
 * code assumes app code can read and write any URL there and never trusts an
 * entry by its URL alone:
 *
 * - Every entry lives at an unguessable URL, an HMAC of (namespace, logical
 *   key): app code can neither find an entry to read nor address one to
 *   overwrite.
 * - Each bundle, JWKS document, or visibility confirmation also carries
 *   an HMAC of (URL, body hash), checked on every hit with WebCrypto's constant-time
 *   verify. A missing, malformed or wrong signature is a miss.
 *
 * Both MACs use a key derived (HKDF-SHA256) from TOKEN_SIGNING_SECRET for this
 * purpose only. Without a usable secret (missing, short, or the self-host
 * placeholder) there is no platform cache: callers read the origin every time.
 */
import { bytesToBase64 } from "./base64-codec.js";
import { SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET } from "./selfhost-placeholder-secrets.mjs";
import { base64urlDecode } from "./signed-session.js";

export type PlatformCacheNamespace = "bundle" | "asset" | "jwks" | "visibility" | "custom_domain" | "imported_objects";
export const PLATFORM_CACHE_SIGNATURE_HEADER = "X-Chiridion-Cache-Signature";

export type SignedCacheRead =
  | { status: "hit"; text: string }
  | { status: "miss" }
  | { status: "rejected"; reason: "unsigned" | "malformed_signature" | "bad_signature" };

/** Shorter secrets are treated as absent (selfhost-doctor holds tokens to the same floor). */
export const MIN_PLATFORM_CACHE_SECRET_LENGTH = 24;

/**
 * Anyone can read the checked-in self-host placeholder, and a short value is
 * guessable, so either would let app code forge entries: both mean no cache.
 */
function isUsableSecret(secret: string | undefined): secret is string {
  return (
    secret !== undefined &&
    secret.length >= MIN_PLATFORM_CACHE_SECRET_LENGTH &&
    secret !== SELFHOST_PLACEHOLDER_TOKEN_SIGNING_SECRET
  );
}

function defaultCache(): Cache | null {
  try {
    return (globalThis as { caches?: CacheStorage }).caches?.default ?? null;
  } catch {
    // Direct workerd self-host throws "No Cache was configured" on access.
    return null;
  }
}

function utf8(text: string) {
  return new TextEncoder().encode(text);
}

function base64url(mac: ArrayBuffer): string {
  return bytesToBase64(new Uint8Array(mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** What a body MAC covers: the entry's URL and the body's SHA-256, so a multi-MiB bundle is never copied to sign it. */
async function signedBytes(url: string, body: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  const prefix = utf8(`body\n${url}\n`);
  const bytes = new Uint8Array(prefix.length + digest.length);
  bytes.set(prefix);
  bytes.set(digest, prefix.length);
  return bytes;
}

export class PlatformEdgeCache {
  private constructor(readonly cache: Cache, private readonly key: CryptoKey) {}

  /**
   * The platform cache, or null without a secret or where the runtime has no
   * default cache (unit tests, self-host workerd). `cache` overrides
   * `caches.default` (tests); pass null for none.
   */
  static async open(secret: string | undefined, cache?: Cache | null): Promise<PlatformEdgeCache | null> {
    const trimmed = secret?.trim();
    if (!isUsableSecret(trimmed)) return null;
    const resolvedCache = cache === undefined ? defaultCache() : cache;
    if (!resolvedCache) return null;

    const material = await crypto.subtle.importKey("raw", utf8(trimmed), "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: utf8("camelai-platform-edge-cache"), info: utf8("v1") },
      material,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign", "verify"],
    );
    return new PlatformEdgeCache(resolvedCache, key);
  }

  /** Opaque cache URL for `logicalKey`, unguessable without the secret. */
  async url(namespace: PlatformCacheNamespace, logicalKey: string): Promise<string> {
    const mac = await crypto.subtle.sign("HMAC", this.key, utf8(`url\n${namespace}\n${logicalKey}`));
    return `https://chiridion-${namespace}-cache.internal/v2/${base64url(mac)}`;
  }

  /** Read a signed text entry. Never throws: a Cache API failure is a miss. */
  async matchSigned(url: string): Promise<SignedCacheRead> {
    try {
      const response = await this.cache.match(url);
      if (!response) return { status: "miss" };
      const sig = response.headers.get(PLATFORM_CACHE_SIGNATURE_HEADER);
      if (sig === null || !/^[A-Za-z0-9_-]{43}$/.test(sig)) {
        void response.body?.cancel().catch(() => {});
        return { status: "rejected", reason: sig === null ? "unsigned" : "malformed_signature" };
      }
      const body = new Uint8Array(await response.arrayBuffer());
      const valid = await crypto.subtle.verify("HMAC", this.key, base64urlDecode(sig), await signedBytes(url, body));
      if (!valid) return { status: "rejected", reason: "bad_signature" };
      return { status: "hit", text: new TextDecoder().decode(body) };
    } catch {
      return { status: "miss" };
    }
  }

  /** Write a signed text entry. Best effort: a failed put only costs a later miss. */
  async putSigned(url: string, text: string, headers: Record<string, string>): Promise<void> {
    try {
      const bytes = utf8(text);
      const mac = await crypto.subtle.sign("HMAC", this.key, await signedBytes(url, bytes));
      await this.cache.put(url, new Response(bytes, {
        headers: { ...headers, [PLATFORM_CACHE_SIGNATURE_HEADER]: base64url(mac) },
      }));
    } catch {
      // Best-effort cache fill.
    }
  }
}
