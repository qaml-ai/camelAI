export function isSameOriginCredentialedRequest(request: Request): boolean {
  const upgrade = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
  if (!upgrade && ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return true;

  const site = request.headers.get('Sec-Fetch-Site');
  if (site !== null && site !== 'same-origin' && site !== 'none') return false;
  const source = request.headers.get('Origin') ?? request.headers.get('Referer');
  if (source === null) return site === 'same-origin';
  try {
    return new URL(source).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}
