/**
 * AES-256-GCM envelopes for existing app secret_text bindings stored in R2.
 *
 * Completed migrations left encrypted app secrets in this format. The runtime
 * must continue reading them until the secrets are moved to managed app env vars.
 * Envelopes remain bound to the original MIGRATION_HMAC_SECRET (when configured)
 * or TOKEN_SIGNING_SECRET; changing that key without re-encryption prevents boot.
 * The optional key id reports a mismatch without exposing secret material.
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
        'The app secrets encryption key changed; restore the original key or re-encrypt the envelope.',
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
