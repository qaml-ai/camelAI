import { tabWorkspaceHeaders } from "@/lib/tab-workspace";
import type { Route } from './+types/invitations.$orgId.$invitationId';
import { getEnv } from '@/lib/cloudflare.server';
import { getAuthEnv, type SessionData, type AuthEnv } from '@/lib/auth-helpers';
import { getActiveOrgMember, orgEntryBeforeMembershipDenial, orgSsoRequirementDenial } from '@/lib/org-entry.server';
import { getSession } from '@/lib/auth.server';
import { createSessionCookieHeader } from '@/lib/cookies.server';
import {
  acceptInvitation,
  getInvitation,
  getOrg,
  linkInvitationMember,
  switchSessionOrg,
} from '@/lib/auth-do';

export { tabWorkspaceActionHeaders as headers } from "@/lib/tab-workspace";

async function getMemberInvitation(request: Request, env: AuthEnv, session: SessionData, orgId: string) {
  const member = await getActiveOrgMember(env, session.user_id, orgId);
  if (!member) return null;
  const denial = await orgEntryBeforeMembershipDenial(request, env, session, orgId);
  if (denial) throw denial;
  const [user, org] = await Promise.all([
    env.USER.get(env.USER.idFromName(session.user_id)).getProfile(),
    getOrg(env, orgId),
  ]);
  if (!user || !org || org.archived) return null;
  return { email: user.email, role: member.role, org: { id: org.id, name: org.name }, alreadyMember: true };
}

export async function loader({ params, context, request }: Route.LoaderArgs) {
  try {
    const orgId = params.orgId;
    const invitationId = params.invitationId;

    if (!orgId || !invitationId) {
      return Response.json({ error: 'Organization ID and invitation ID are required' }, { status: 400 });
    }

    const env = getEnv(context);
    const authEnv = getAuthEnv(env);
    const invitation = await getInvitation(authEnv, orgId, invitationId);

    if (!invitation) {
      const auth = await getSession(request, context, { cookieOnly: true });
      const member = auth && await getMemberInvitation(request, env, auth.session, orgId);
      if (member) return Response.json(member, { headers: { 'Cache-Control': 'private, no-store' } });
      return Response.json({ error: 'Invitation not found' }, { status: 404 });
    }

    const sso = await orgSsoRequirementDenial(request, env, null, orgId, '/onboarding?team=1');
    const ssoLoginUrl = sso?.headers.get('Location');
    return Response.json({
      email: invitation.email,
      role: invitation.role,
      org: {
        id: invitation.org.id,
        name: invitation.org.name,
      },
      ...(ssoLoginUrl ? { ssoLoginUrl } : {}),
    }, sso ? { headers: { 'Cache-Control': 'private, no-store' } } : undefined);
  } catch (error) {
    if (error instanceof Response) return error;
    console.error('Load invitation error:', error);
    return Response.json({ error: 'Failed to load invitation' }, { status: 500 });
  }
}

export async function action({ request, context, params }: Route.ActionArgs) {
  if (request.method !== 'POST') {
    return Response.json({ error: 'Method not allowed' }, { status: 405 });
  }

  try {
    const orgId = params.orgId;
    const invitationId = params.invitationId;

    if (!orgId || !invitationId) {
      return Response.json({ error: 'Organization ID and invitation ID are required' }, { status: 400 });
    }

    const env = getEnv(context);
    const authEnv = getAuthEnv(env);

    const sessionContext = await getSession(request, context, { cookieOnly: true });
    if (!sessionContext) {
      return Response.json({ error: 'Not authenticated' }, { status: 401 });
    }
    const session = sessionContext.session;

    const invitation = await getInvitation(authEnv, orgId, invitationId)
      ?? await getMemberInvitation(request, env, session, orgId);
    if (!invitation) {
      return Response.json({ error: 'Invitation not found' }, { status: 404 });
    }

    let accepted;
    if ('alreadyMember' in invitation) {
      accepted = await linkInvitationMember(authEnv, session.user_id, orgId, invitation.role);
    } else {
      const user = await authEnv.USER.get(
        authEnv.USER.idFromName(session.user_id)
      ).getProfile();
      if (!user) {
        return Response.json({ error: 'Not authenticated' }, { status: 401 });
      }
      if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
        return Response.json({ error: 'Invitation email does not match current user' }, { status: 403 });
      }
      if (user.email_verified_at == null) {
        return Response.json({
          error: 'Verify your email address before accepting this invitation.',
          code: 'email_unverified',
        }, { status: 403 });
      }
      accepted = await acceptInvitation(request, env, session, orgId, invitationId);
    }
    if (!accepted) {
      return Response.json({ error: 'Invitation not found' }, { status: 404 });
    }
    const { workspaceId } = accepted;
    const signedToken = await switchSessionOrg(authEnv, session, orgId, workspaceId);

    return Response.json(
      {
        success: true,
        org: { id: invitation.org.id, name: invitation.org.name },
        workspace: workspaceId ? { id: workspaceId } : null,
      },
      { headers: { ...tabWorkspaceHeaders(orgId, workspaceId), 'Set-Cookie': createSessionCookieHeader(signedToken, request) } }
    );
  } catch (error) {
    if (error instanceof Response) return error;
    console.error('Accept invitation error:', error);
    return Response.json({ error: 'Failed to accept invitation' }, { status: 500 });
  }
}
