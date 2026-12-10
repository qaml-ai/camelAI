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
  // Self-host ingress terminates TLS and forwards plain HTTP, stating the
  // browser's scheme in X-Forwarded-Proto or CF-Visitor.
  if (url.protocol !== 'http:' || !forwardedOverHttps(request.headers)) return false;
  const external = new URL(url.href);
  external.protocol = 'https:'; // An upstream :443 is then the default port, as browsers serialize it.
  return sourceOrigin === external.origin;
}

function forwardedOverHttps(headers: Headers): boolean {
  if (headers.get('X-Forwarded-Proto')?.split(',')[0]?.trim().toLowerCase() === 'https') return true;
  try {
    return (JSON.parse(headers.get('CF-Visitor') ?? '{}') as { scheme?: unknown })?.scheme === 'https';
  } catch {
    return false;
  }
}
