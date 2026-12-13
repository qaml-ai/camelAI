import { getVanityDomain } from '../../../src/lib/app-url';
import { isSelfhostPublishingMode } from './access-control';
import { renderAppDomainPage } from './app-domain-page';
import { error404Page, errorResponse } from './error-pages';

interface AppDomainEnv {
  MAIN_APP_URL?: string;
  LOCAL_APP_VANITY_DOMAIN?: string;
  CF_ACCOUNT_ID?: string;
  CF_DISPATCH_NAMESPACE?: string;
}

export function getPlatformAppDomain(env: AppDomainEnv): string | null {
  if (isSelfhostPublishingMode(env)) return null;
  return getVanityDomain({
    hostname: env.MAIN_APP_URL,
    vanityDomain: env.LOCAL_APP_VANITY_DOMAIN,
  }).replace(/:\d+$/, '');
}

export const APP_DOMAIN_CSP = "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SECURITY_TXT_PATH = '/.well-known/security.txt';
const SECURITY_TXT_LIFETIME_MS = 300 * 24 * 60 * 60 * 1000;
const PUBLIC_HEADERS = {
  'Cache-Control': 'public, max-age=3600',
  'X-Content-Type-Options': 'nosniff',
};

export function renderSecurityTxt(appDomain: string, now: Date): string {
  const expires = new Date(now.getTime() + SECURITY_TXT_LIFETIME_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `Contact: mailto:security@camelai.app
Expires: ${expires}
Preferred-Languages: en
Canonical: https://${appDomain}${SECURITY_TXT_PATH}
`;
}

export function handleAppDomainRequest(method: string, pathname: string, appDomain: string, homeUrl: string): Response {
  if (pathname !== '/' && pathname !== SECURITY_TXT_PATH) {
    const response = errorResponse(error404Page(homeUrl));
    return method === 'HEAD' ? new Response(null, response) : response;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (pathname === SECURITY_TXT_PATH) {
    return new Response(method === 'HEAD' ? null : renderSecurityTxt(appDomain, new Date()), {
      headers: { ...PUBLIC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  return new Response(method === 'HEAD' ? null : renderAppDomainPage(), {
    headers: { ...PUBLIC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': APP_DOMAIN_CSP },
  });
}
