/**
 * Sealing for integration credentials, BYOK keys, app env vars/secrets, SSO
 * client secrets and the OpenAI subscription (see "Integration secret key
 * rotation" in AGENTS.md).
 *
 * Two ciphertext formats are readable:
 *
 *   legacy   base64(iv[12] || ct+tag), AES-256-GCM under
 *            PBKDF2(INTEGRATION_SECRET_KEY). No key id. Decrypt-only once
 *            INTEGRATION_KEY_PRIMARY is set; removed by the contract phase.
 *   ik2      `ik2.<kid>.<b64url(iv)>.<b64url(ct+tag)>`, AES-256-GCM under
 *            HKDF-SHA256(ikm = INTEGRATION_KEYRING[kid], salt =
 *            "chiridion-integrations-v2", info = kid).
 *
 * Legacy base64 never contains ".", so a "." means versioned. Writes use ik2
 * with the INTEGRATION_KEY_PRIMARY kid when that var is set, legacy otherwise
 * (rollback = unset the var). Nothing here falls back silently: an unknown
 * kid, a missing key, a malformed ring or blob all throw. Error messages name
 * kids, never key material.
 *
 * Per AGENTS.md there is no module-level key cache: derived CryptoKeys live on
 * a PreparedIntegrationKeys instance, which a caller creates once per batch
 * (prepareIntegrationKeys) to pay PBKDF2 once for N rows.
 */
import { recordObservabilityEvent } from "../../workers/main/src/observability";

const ALGORITHM = "AES-GCM";
const KEY_LENGTH = 256;
const IV_LENGTH = 12;
const LEGACY_SALT = "chiridion-integrations-v1";
const V2_SALT = "chiridion-integrations-v2";
const V2_PREFIX = "ik2";
const KEYRING_KEY_BYTES = 32;
const KID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const LEGACY_INTEGRATION_KID = "legacy";

/**
 * The env fields the helper reads. Every Worker Env that declares
 * INTEGRATION_SECRET_KEY satisfies this structurally, so callers pass `env`.
 */
export interface IntegrationKeys {
  /** Legacy master secret (PBKDF2). Decrypts unprefixed blobs; writes only when no primary. */
  INTEGRATION_SECRET_KEY?: string;
  /** Secret: JSON {"<kid>": "<base64 32 random bytes>", ...}. */
  INTEGRATION_KEYRING?: string;
  /** Plain var: the kid used for writes. Empty/unset keeps writing legacy. */
  INTEGRATION_KEY_PRIMARY?: string;
  /** When present, legacy decrypts emit `integration_secret_legacy_decrypt`. */
  OBSERVABILITY_EVENTS?: AnalyticsEngineDataset;
}

/**
 * What encrypt/decrypt accept. A bare string is a legacy INTEGRATION_SECRET_KEY
 * (tests/scripts, and string-param helpers during the expand phase); runtime
 * callers pass `env` so the ring and primary are honored.
 */
export type IntegrationKeyInput = IntegrationKeys | PreparedIntegrationKeys | string;

/** Low-cardinality label for the legacy-decrypt telemetry (which store was read). */
export interface DecryptContext {
  store?: string;
}

export class IntegrationKeyUnavailableError extends Error {
  readonly kid: string;
  constructor(kid: string, detail: string) {
    super(`Integration key "${kid}" is unavailable: ${detail}`);
    this.name = "IntegrationKeyUnavailableError";
    this.kid = kid;
  }
}

export class IntegrationKeyringConfigError extends Error {
  constructor(detail: string) {
    super(`INTEGRATION_KEYRING misconfigured: ${detail}`);
    this.name = "IntegrationKeyringConfigError";
  }
}

export class MalformedIntegrationCiphertextError extends Error {
  constructor(detail: string) {
    super(`Malformed integration ciphertext: ${detail}`);
    this.name = "MalformedIntegrationCiphertextError";
  }
}

function bytesToBinary(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return binary;
}

function base64UrlEncode(bytes: Uint8Array<ArrayBuffer>): string {
  return btoa(bytesToBinary(bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string, what: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new MalformedIntegrationCiphertextError(`${what} is not base64url`);
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  try {
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    throw new MalformedIntegrationCiphertextError(`${what} is not base64url`);
  }
}

/**
 * Legacy blobs were read with a bare atob(), which tolerates ASCII whitespace
 * and missing padding (forgiving-base64). Keep exactly that tolerance for
 * legacy blobs only; ik2 parts stay strict.
 */
function base64DecodeLegacy(value: string): Uint8Array<ArrayBuffer> | null {
  const compact = value.replace(/[\t\n\f\r ]+/g, "");
  if (compact.length % 4 === 1) return null;
  return base64DecodeStrict(compact + "=".repeat((4 - (compact.length % 4)) % 4));
}

function base64DecodeStrict(value: string): Uint8Array<ArrayBuffer> | null {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try {
    return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * Parse INTEGRATION_KEYRING. Returns null when unset/empty. Throws on any
 * malformation (never echoing key material).
 */
export function parseIntegrationKeyring(raw: string | undefined): Map<string, Uint8Array<ArrayBuffer>> | null {
  if (raw === undefined || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new IntegrationKeyringConfigError("not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new IntegrationKeyringConfigError("must be a JSON object of kid -> base64 key");
  }
  const ring = new Map<string, Uint8Array<ArrayBuffer>>();
  // Errors report entry position and lengths only: a JSON mistake can put key
  // bytes in the kid slot, so neither kids nor keys are ever echoed here.
  let position = 0;
  for (const [kid, value] of Object.entries(parsed as Record<string, unknown>)) {
    position += 1;
    if (!KID_RE.test(kid) || kid === LEGACY_INTEGRATION_KID) {
      throw new IntegrationKeyringConfigError(
        `entry ${position}: kid (length ${kid.length}) must match ${KID_RE} and must not be "${LEGACY_INTEGRATION_KID}"`,
      );
    }
    const bytes = typeof value === "string" ? base64DecodeStrict(value.trim()) : null;
    if (!bytes || bytes.length !== KEYRING_KEY_BYTES) {
      throw new IntegrationKeyringConfigError(
        `entry ${position}: key must be base64 of exactly ${KEYRING_KEY_BYTES} bytes (got ${
          typeof value === "string" ? `a string of length ${value.length}` : typeof value
        })`,
      );
    }
    ring.set(kid, bytes);
  }
  if (ring.size === 0) throw new IntegrationKeyringConfigError("no keys");
  return ring;
}

/**
 * Key material derived on demand and memoized per instance (one batch). Never
 * shared across requests.
 */
export class PreparedIntegrationKeys {
  readonly source: IntegrationKeys;
  #ring: Map<string, Uint8Array<ArrayBuffer>> | null | undefined;
  #derived = new Map<string, Promise<CryptoKey>>();

  constructor(source: IntegrationKeys) {
    this.source = source;
  }

  #keyring(): Map<string, Uint8Array<ArrayBuffer>> | null {
    if (this.#ring === undefined) this.#ring = parseIntegrationKeyring(this.source.INTEGRATION_KEYRING);
    return this.#ring;
  }

  /** The CryptoKey for `kid` ("legacy" = PBKDF2 of INTEGRATION_SECRET_KEY). */
  key(kid: string): Promise<CryptoKey> {
    let pending = this.#derived.get(kid);
    if (!pending) {
      pending = kid === LEGACY_INTEGRATION_KID ? this.#deriveLegacy() : this.#deriveV2(kid);
      // A failed derivation is not memoized.
      pending.catch(() => this.#derived.delete(kid));
      this.#derived.set(kid, pending);
    }
    return pending;
  }

  /** The kid writes use: the primary when set (validated against the ring), else legacy. */
  writeKid(): string {
    const primary = integrationKeyPrimary(this.source);
    if (!primary) return LEGACY_INTEGRATION_KID;
    const ring = this.#keyring();
    if (!ring) {
      throw new IntegrationKeyUnavailableError(
        primary,
        "INTEGRATION_KEY_PRIMARY is set but INTEGRATION_KEYRING is not configured",
      );
    }
    if (!ring.has(primary)) {
      throw new IntegrationKeyUnavailableError(primary, "INTEGRATION_KEY_PRIMARY is not present in INTEGRATION_KEYRING");
    }
    return primary;
  }

  async #deriveLegacy(): Promise<CryptoKey> {
    const secret = this.source.INTEGRATION_SECRET_KEY;
    if (!secret) {
      throw new IntegrationKeyUnavailableError(LEGACY_INTEGRATION_KID, "INTEGRATION_SECRET_KEY is not configured");
    }
    const encoder = new TextEncoder();
    const material = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "PBKDF2" }, false, [
      "deriveKey",
    ]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: encoder.encode(LEGACY_SALT), iterations: 100000, hash: "SHA-256" },
      material,
      { name: ALGORITHM, length: KEY_LENGTH },
      false,
      ["encrypt", "decrypt"],
    );
  }

  async #deriveV2(kid: string): Promise<CryptoKey> {
    const ring = this.#keyring();
    if (!ring) throw new IntegrationKeyUnavailableError(kid, "INTEGRATION_KEYRING is not configured");
    const ikm = ring.get(kid);
    if (!ikm) throw new IntegrationKeyUnavailableError(kid, "kid is not present in INTEGRATION_KEYRING");
    const encoder = new TextEncoder();
    const material = await crypto.subtle.importKey("raw", ikm, { name: "HKDF" }, false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: encoder.encode(V2_SALT), info: encoder.encode(kid) },
      material,
      { name: ALGORITHM, length: KEY_LENGTH },
      false,
      ["encrypt", "decrypt"],
    );
  }
}

/** The configured write kid, or null (legacy writes). Does not validate the ring. */
export function integrationKeyPrimary(keys: IntegrationKeys | PreparedIntegrationKeys): string | null {
  const source = keys instanceof PreparedIntegrationKeys ? keys.source : keys;
  const primary = source.INTEGRATION_KEY_PRIMARY?.trim();
  return primary ? primary : null;
}

/** Non-secret description of the key configuration (admin status). Never throws. */
export function describeIntegrationKeyConfig(keys: IntegrationKeys): {
  legacy_key_configured: boolean;
  keyring_configured: boolean;
  keyring_kids: string[];
  primary: string | null;
  writes: "ik2" | "legacy";
  error: string | null;
} {
  const primary = integrationKeyPrimary(keys);
  let kids: string[] = [];
  let error: string | null = null;
  try {
    kids = [...(parseIntegrationKeyring(keys.INTEGRATION_KEYRING)?.keys() ?? [])];
    if (primary && !kids.includes(primary)) {
      error = `INTEGRATION_KEY_PRIMARY "${primary}" is not in INTEGRATION_KEYRING`;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return {
    legacy_key_configured: Boolean(keys.INTEGRATION_SECRET_KEY),
    keyring_configured: Boolean(keys.INTEGRATION_KEYRING?.trim()),
    keyring_kids: kids,
    primary,
    writes: primary ? "ik2" : "legacy",
    error,
  };
}

/** Derive keys once for a batch of encrypt/decrypt calls (per-call scope only). */
export function prepareIntegrationKeys(keys: IntegrationKeys | PreparedIntegrationKeys): PreparedIntegrationKeys {
  return keys instanceof PreparedIntegrationKeys ? keys : new PreparedIntegrationKeys(keys);
}

type ParsedCiphertext = { kid: string; iv: Uint8Array<ArrayBuffer>; ct: Uint8Array<ArrayBuffer> };

function parseCiphertext(blob: string): ParsedCiphertext {
  if (typeof blob !== "string" || blob.length === 0) {
    throw new MalformedIntegrationCiphertextError("empty or not a string");
  }
  if (!blob.includes(".")) {
    const combined = base64DecodeLegacy(blob);
    if (!combined || combined.length <= IV_LENGTH) {
      throw new MalformedIntegrationCiphertextError("legacy blob is not valid base64");
    }
    return { kid: LEGACY_INTEGRATION_KID, iv: combined.slice(0, IV_LENGTH), ct: combined.slice(IV_LENGTH) };
  }
  const parts = blob.split(".");
  if (parts.length !== 4 || parts[0] !== V2_PREFIX) {
    throw new MalformedIntegrationCiphertextError(`expected ${V2_PREFIX}.<kid>.<iv>.<ct>`);
  }
  const kid = parts[1]!;
  if (!KID_RE.test(kid) || kid === LEGACY_INTEGRATION_KID) {
    throw new MalformedIntegrationCiphertextError("invalid kid");
  }
  const iv = base64UrlDecode(parts[2]!, "iv");
  const ct = base64UrlDecode(parts[3]!, "ciphertext");
  if (iv.length !== IV_LENGTH) throw new MalformedIntegrationCiphertextError("iv must be 12 bytes");
  if (ct.length < 16) throw new MalformedIntegrationCiphertextError("ciphertext too short");
  return { kid, iv, ct };
}

/** "legacy" for an unprefixed blob, else the ik2 kid. Throws on malformed input. */
export function integrationCiphertextKid(blob: string): string {
  return parseCiphertext(blob).kid;
}

async function encryptBytes(plaintext: Uint8Array<ArrayBuffer>, prepared: PreparedIntegrationKeys): Promise<string> {
  const kid = prepared.writeKid();
  const key = await prepared.key(kid);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: ALGORITHM, iv }, key, plaintext));
  if (kid === LEGACY_INTEGRATION_KID) {
    const combined = new Uint8Array(iv.length + encrypted.byteLength);
    combined.set(iv, 0);
    combined.set(encrypted, iv.length);
    return btoa(bytesToBinary(combined));
  }
  return `${V2_PREFIX}.${kid}.${base64UrlEncode(iv)}.${base64UrlEncode(encrypted)}`;
}

async function decryptBytes(
  blob: string,
  prepared: PreparedIntegrationKeys,
): Promise<{ kid: string; plaintext: Uint8Array<ArrayBuffer> }> {
  const { kid, iv, ct } = parseCiphertext(blob);
  const key = await prepared.key(kid);
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: ALGORITHM, iv }, key, ct));
  return { kid, plaintext };
}

function normalizeKeys(keys: IntegrationKeyInput): PreparedIntegrationKeys {
  // A bare string is a legacy secret (tests / scripts only); runtime callers pass env.
  if (typeof keys === "string") return new PreparedIntegrationKeys({ INTEGRATION_SECRET_KEY: keys });
  return prepareIntegrationKeys(keys);
}

export async function encryptCredentials(
  credentials: Record<string, unknown>,
  keys: IntegrationKeyInput,
): Promise<string> {
  return encryptBytes(new TextEncoder().encode(JSON.stringify(credentials)), normalizeKeys(keys));
}

export async function decryptCredentials<T = Record<string, unknown>>(
  encryptedData: string,
  keys: IntegrationKeyInput,
  context: DecryptContext = {},
): Promise<T> {
  const prepared = normalizeKeys(keys);
  const { kid, plaintext } = await decryptBytes(encryptedData, prepared);
  if (kid === LEGACY_INTEGRATION_KID && integrationKeyPrimary(prepared)) {
    // Watch legacy reads go to zero before the contract phase. Only once a
    // primary is set (before that every read is legacy, so the signal is just
    // volume). Store label only: no ids, no ciphertext.
    recordObservabilityEvent(prepared.source, {
      event: "integration_secret_legacy_decrypt",
      component: "integration_crypto",
      operation: context.store ?? "unspecified",
      status: "legacy",
      sampleIndex: context.store ?? "integration_crypto",
    });
  }
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}

/**
 * Re-seal `blob` under the primary kid with byte-identical plaintext (no JSON
 * round trip). Returns null when there is nothing to do: the blob is already
 * on the primary kid, or no primary is configured. Throws when the blob cannot
 * be decrypted.
 */
export async function resealCredentials(
  blob: string,
  keys: IntegrationKeys | PreparedIntegrationKeys,
): Promise<string | null> {
  const prepared = prepareIntegrationKeys(keys);
  if (!integrationKeyPrimary(prepared)) return null;
  const kid = integrationCiphertextKid(blob);
  if (kid === prepared.writeKid()) return null;
  const { plaintext } = await decryptBytes(blob, prepared);
  return encryptBytes(plaintext, prepared);
}
