/**
 * Whether a cookie may authenticate this request: safe methods always, unsafe
 * methods and WebSocket upgrades only from the app's own origin. Mirrors the
 * main app's rejectCrossOriginMutation (browser-request-security.ts).
 */
export function isSameOriginCredentialedRequest(request: Request): boolean {
  const upgrade = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
  if (!upgrade && ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return true;

  const site = request.headers.get('Sec-Fetch-Site');
  if (site !== null && site !== 'same-origin' && site !== 'none') return false;
  // A page with Referrer-Policy: no-referrer sends `Origin: null` on its own
  // form posts; like a missing Origin, that passes only with same-origin metadata.
  const origin = request.headers.get('Origin');
  const source = (origin === 'null' ? null : origin) ?? request.headers.get('Referer');
  if (source === null) return site === 'same-origin';
  let sourceOrigin: string;
  try {
    sourceOrigin = new URL(source).origin;
  } catch {
    return false;
  }
  const url = new URL(request.url);
  if (sourceOrigin === url.origin) return true;
  // Self-host ingress terminates TLS and forwards plain HTTP with X-Forwarded-Proto.
  const forwardedProto = request.headers.get('X-Forwarded-Proto')?.split(',')[0]?.trim().toLowerCase();
  return forwardedProto === 'https' && url.protocol === 'http:' && sourceOrigin === `https://${url.host}`;
}
