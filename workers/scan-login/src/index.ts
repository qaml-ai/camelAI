import {
  SCAN_LOGIN_HASH_HEADER,
  SCAN_LOGIN_HEADERS,
  SCAN_LOGIN_IP_HEADER,
  SCAN_LOGIN_PATH,
  SCAN_LOGIN_PROOF_HEADER,
  SCAN_LOGIN_TOKEN,
  scanLoginOriginOverride,
  scanLoginProof,
  scanLoginTokenHash,
} from '../../main/src/scan-login-handoff.js';

type Env = { SCAN_LOGIN_SECRET?: string; SCAN_LOGIN_ORIGIN?: string };

export async function handleScanLoginIngress(
  request: Request,
  env: Env,
  fetchOrigin: (request: Request) => Promise<Response> = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  const secret = env.SCAN_LOGIN_SECRET;
  if (url.pathname !== SCAN_LOGIN_PATH || url.protocol !== 'https:' || request.method !== 'GET' || !secret?.trim()) {
    return new Response('Not Found', { status: 404, headers: SCAN_LOGIN_HEADERS });
  }

  // Same-zone Worker subrequests can influence CF-Connecting-IP via x-real-ip.
  if (request.headers.has('cf-worker')) {
    return new Response('Forbidden', { status: 403, headers: SCAN_LOGIN_HEADERS });
  }

  const unavailable = () => new Response('Scan login unavailable', { status: 503, headers: SCAN_LOGIN_HEADERS });
  const origin = scanLoginOriginOverride(env.SCAN_LOGIN_ORIGIN);
  if (origin === null) return unavailable();
  const tokens = url.searchParams.getAll('t');
  try {
    const ip = request.headers.get('cf-connecting-ip') ?? '';
    const hash = tokens.length === 1 && SCAN_LOGIN_TOKEN.test(tokens[0])
      ? await scanLoginTokenHash(secret, tokens[0])
      : '';

    // An alternate hostname takes the handoff outside the public scan route.
    const target = new URL(url.pathname, origin ?? url.origin);
    // A fresh Request keeps the raw URL and caller headers out of the app Worker.
    return await fetchOrigin(new Request(target, {
      cache: 'no-store',
      redirect: 'manual',
      headers: {
        host: target.host,
        [SCAN_LOGIN_IP_HEADER]: ip,
        [SCAN_LOGIN_HASH_HEADER]: hash,
        [SCAN_LOGIN_PROOF_HEADER]: await scanLoginProof(secret, ip, hash),
      },
    }));
  } catch {
    return unavailable();
  }
}

export default {
  fetch: (request: Request, env: Env) => handleScanLoginIngress(request, env),
} satisfies ExportedHandler<Env>;
