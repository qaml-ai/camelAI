import { requiresDocumentNavigation, safeRedirectPath } from "@/lib/safe-redirect";
import { Outlet, redirect, redirectDocument, data } from 'react-router';
import type { Route } from './+types/_auth';
import { getAuthContext, getSession } from '@/lib/auth.server';
import {
  createDeleteSessionCookieHeader,
  createSessionCookieHeader,
} from '@/lib/cookies.server';

/**
 * Auth layout for public routes (login, signup).
 * Redirects to home if user is already authenticated.
 *
 * Uses getAuthContext (not just getSession) to break the redirect loop:
 * if the session cookie exists but auth context fails (corrupted profile/org),
 * we clear the stale cookie so the user can re-login.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  try {
    return await loadAuthLayout({ request, context });
  } catch (error) {
    if (error instanceof Response && error.headers.get("Location")?.startsWith("/sso/")) {
      return { redirectTo: safeRedirectPath(new URL(request.url).searchParams.get("redirect")) };
    }
    throw error;
  }
}

async function loadAuthLayout({ request, context }: Pick<Route.LoaderArgs, "request" | "context">) {
  const url = new URL(request.url);
  const redirectTo = safeRedirectPath(url.searchParams.get('redirect'));
  if (url.pathname === '/login' && url.searchParams.get('emailVerified') === '1') {
    return { redirectTo };
  }
  // A fetcher submission can revalidate this loader before the form handles success.
  const redirectAfterSignIn = requiresDocumentNavigation(redirectTo) ? redirectDocument : redirect;

  const sessionContext = await getSession(request, context, { orgAccess: "resource" });
  if (sessionContext) {
    // Ordinary signed sessions get both org entry and page context from the bootstrap.
    if (!sessionContext.createdSessionCookie && await getAuthContext(request, context)) {
      throw redirectAfterSignIn(redirectTo);
    }
    // A newly provisioned session needs an entry check before setting its cookie.
    // If full auth failed, keep the identity cookie for users with no usable org.
    if (!await getSession(request, context)) return { redirectTo };
    if (sessionContext.createdSessionCookie) {
      throw redirectAfterSignIn(redirectTo, {
        headers: {
          'Set-Cookie': createSessionCookieHeader(
            sessionContext.createdSessionCookie,
            request,
          ),
        },
      });
    }
    // Session exists but auth context failed (corrupted profile/org) —
    // clear the stale cookie to break the redirect loop with _app routes.
    return data(
      { redirectTo },
      { headers: { 'Set-Cookie': createDeleteSessionCookieHeader(request) } }
    );
  }

  return { redirectTo };
}

export default function AuthLayout() {
  return <Outlet />;
}
