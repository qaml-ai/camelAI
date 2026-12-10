import { Outlet } from 'react-router';
import type { Route } from './+types/_invite';
import { getUserContext } from '@/lib/auth.server';

/**
 * Layout for invitation pages. Fetches optional auth state
 * so child pages can check if user is logged in.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const authContext = await getUserContext(request, context, { cookieOnly: true });
  return {
    user: authContext?.user ?? null,
    emailVerified: authContext?.user.email_verified_at != null,
  };
}

export default function InviteLayout() {
  return <Outlet />;
}
