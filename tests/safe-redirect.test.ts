import { describe, expect, it, vi } from 'vitest';
import { requiresDocumentNavigation, safeRedirectPath } from '../src/lib/safe-redirect';
import { loader as authLayoutLoader } from '../src/routes/_auth';
import { sanitizeOAuthRedirectPath } from '../workers/main/src/routes/oauth-helpers';

vi.mock('../src/lib/auth.server', () => ({
  getSession: async () => ({}),
  getAuthContext: async () => ({}),
}));

describe('safe redirects', () => {
  it.each(['//evil.test', '/\\evil.test', '/\t/evil.test', '/\n/evil.test', 'https://evil.test', '/a/..//evil.test'])('rejects browser-normalized external path %j', (path) => {
    expect(safeRedirectPath(path)).toBe('/');
    expect(sanitizeOAuthRedirectPath(path)).toBe('/connections');
  });
  it('preserves local continuations and nested OAuth URLs', () => {
    const path = '/api/admin/oauth/authorize?redirect_uri=https%3A%2F%2Flocalhost%2Fcallback#step';
    expect(safeRedirectPath(path)).toBe(path);
    expect(safeRedirectPath('/chat?url=https://example.com')).toBe('/chat?url=https://example.com');
    expect(safeRedirectPath(null)).toBe('/');
  });
});

describe('auth redirect navigation', () => {
  it('renders the verified-email login page for an authenticated user and keeps the invitation destination', async () => {
    const target = '/invitations/org/invite';
    const url = new URL('https://camelai.dev/login?emailVerified=1');
    url.searchParams.set('redirect', target);
    await expect(authLayoutLoader({ request: new Request(url) } as Parameters<typeof authLayoutLoader>[0]))
      .resolves.toEqual({ redirectTo: target });
    url.pathname = '/signup';
    await expect(authLayoutLoader({ request: new Request(url) } as Parameters<typeof authLayoutLoader>[0]))
      .rejects.toMatchObject({ status: 302 });
  });

  it.each(['/auth/worker?state=one', '/api/admin/oauth/authorize?client_id=one', '/auth', '/api#section'])(
    'uses a document request for %j', (path) => {
      expect(requiresDocumentNavigation(path)).toBe(true);
    },
  );

  it.each(['/', '/banned', '/sso/acme', '/chat?next=/auth/worker', '/settings#api', '/api-guide'])(
    'uses React Router for %j', (path) => {
      expect(requiresDocumentNavigation(path)).toBe(false);
    },
  );

  it.each([
    ['/auth/worker?state=one', 'true'],
    ['/chat', null],
  ])('sends the expected reload header when the auth layout redirects to %j', async (target, reload) => {
    const url = new URL('https://camelai.dev/login');
    url.searchParams.set('redirect', target);
    const response = await authLayoutLoader({ request: new Request(url) } as Parameters<typeof authLayoutLoader>[0])
      .catch((error: unknown) => error);

    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) return;
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe(target);
    expect(response.headers.get('X-Remix-Reload-Document')).toBe(reload);
  });
});
