export const SCAN_LOGIN_PATH = '/__scan/login';
export const SCAN_LOGIN_IP_HEADER = 'x-camel-scan-ip';
export const SCAN_LOGIN_HASH_HEADER = 'x-camel-scan-hash';
export const SCAN_LOGIN_PROOF_HEADER = 'x-camel-scan-proof';
export const SCAN_LOGIN_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
};
export const SCAN_LOGIN_TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const SCAN_LOGIN_HASH = /^[0-9a-f]{64}$/;

export function scanLoginOriginOverride(value: string | undefined): string | undefined | null {
  const hostname = value?.trim();
  if (!hostname) return undefined;
  const url = `https://${hostname}`;
  if (hostname.length > 253 ||
      !hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      !URL.canParse(url)) return null;
  return new URL(url).origin;
}

const encoder = new TextEncoder();

function importHmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage],
  );
}

async function sign(secret: string, message: string): Promise<string> {
  const key = await importHmacKey(secret, 'sign');
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function scanLoginTokenHash(secret: string, token: string): Promise<string> {
  return sign(secret, `scan-login-token\0${token}`);
}

export function scanLoginProof(secret: string, ip: string, hash: string): Promise<string> {
  return sign(secret, `${ip}\0${hash}`);
}

export async function verifyScanLoginProof(
  secret: string,
  ip: string,
  hash: string,
  proof: string,
): Promise<boolean> {
  if (!SCAN_LOGIN_HASH.test(proof)) return false;
  const signature = Uint8Array.from(proof.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  const key = await importHmacKey(secret, 'verify');
  return crypto.subtle.verify('HMAC', key, signature, encoder.encode(`${ip}\0${hash}`));
}
