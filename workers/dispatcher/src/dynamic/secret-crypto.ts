/**
 * Edge-only AES-256-GCM encryption for WfP-migrated `secret_text` bindings
 * stored at rest in R2 (`dynamic-secrets/<script>.enc.json`).
 *
 * Plaintext secret values are extracted edge-to-edge from WfP Export Shims
 * over the internal `env.DISPATCHER` binding, immediately encrypted using a
 * key derived from `MIGRATION_HMAC_SECRET || TOKEN_SIGNING_SECRET`, and
 * decrypted only inside `chiridion-dispatcher` when booting the tenant's
 * Dynamic Worker isolate. Plaintext secrets never leave Cloudflare's edge.
 *
 * KEY ROTATION: there is exactly one master key and no key ring. Every stored
 * envelope is bound to the key that was active when the app's secrets were
 * exported, so rotating that key (TOKEN_SIGNING_SECRET while
 * MIGRATION_HMAC_SECRET is unset, or MIGRATION_HMAC_SECRET itself) makes every
 * existing envelope undecryptable and the affected apps refuse to boot (see
 * `loadMigratedSecretsOverlay`). Set MIGRATION_HMAC_SECRET before any
 * TOKEN_SIGNING_SECRET rotation, and re-export every app's secrets
 * (`/__chiridion_migrate/export-secrets`) before retiring the old key.
 * Envelopes carry the id of the key that wrote them (`kid`, optional for
 * envelopes written before it existed) so a mismatch is reported as such
 * instead of as an opaque AES-GCM failure.
 */

export interface EncryptedSecretsEnvelope {
  v: 1;
  iv: string;
  ct: string;
  names: string[];
  updatedAt: string;
  /** Id of the master key that encrypted `ct`; absent on envelopes written before it was recorded. */
  kid?: string;
}

/** The envelope was written with a different master key than the one this dispatcher runs with. */
export class SecretsKeyMismatchError extends Error {
  constructor(readonly envelopeKid: string, readonly currentKid: string) {
    super(
      `Secrets envelope was encrypted with master key ${envelopeKid} but the dispatcher runs with ${currentKid}: ` +
        'MIGRATION_HMAC_SECRET/TOKEN_SIGNING_SECRET changed since the secrets were exported; re-export them.',
    );
    this.name = 'SecretsKeyMismatchError';
  }
}

export function dynamicSecretsR2Key(dispatchScriptName: string): string {
  return `dynamic-secrets/${encodeURIComponent(dispatchScriptName)}.enc.json`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function deriveAesKey(masterSecret: string): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(`chiridion-dynamic-secrets-v1:${masterSecret}`);
  const hash = await crypto.subtle.digest('SHA-256', raw);
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * Short public identifier of a master key. Derived through a separate domain
 * tag so it reveals nothing about the AES key material.
 */
export async function secretsMasterKeyId(masterSecret: string): Promise<string> {
  const raw = new TextEncoder().encode(`chiridion-dynamic-secrets-kid-v1:${masterSecret}`);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', raw));
  return [...hash.subarray(0, 6)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function encryptSecretsPayload(
  masterSecret: string,
  secrets: Record<string, string>,
): Promise<EncryptedSecretsEnvelope> {
  const key = await deriveAesKey(masterSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(secrets));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext),
  );
  return {
    v: 1,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(ciphertext),
    names: Object.keys(secrets).sort(),
    updatedAt: new Date().toISOString(),
    kid: await secretsMasterKeyId(masterSecret),
  };
}

export async function decryptSecretsPayload(
  masterSecret: string,
  envelope: EncryptedSecretsEnvelope,
): Promise<Record<string, string>> {
  if (typeof envelope.kid === 'string' && envelope.kid) {
    const currentKid = await secretsMasterKeyId(masterSecret);
    if (envelope.kid !== currentKid) throw new SecretsKeyMismatchError(envelope.kid, currentKid);
  }
  const key = await deriveAesKey(masterSecret);
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ct);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  const parsed = JSON.parse(new TextDecoder().decode(decrypted)) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}
