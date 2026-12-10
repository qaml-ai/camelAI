import type { Route } from './+types/orgs.$id.invite';
import { getEnv, type CloudflareEnv } from '@/lib/cloudflare.server';
import { getAuthEnv } from '@/lib/auth-helpers';
import { getSession, type Session } from '@/lib/auth.server';
import {
  createInvitations,
  getInvitation,
  isOrgAdmin,
} from '@/lib/auth-do';
import { inviteEmailSchema } from '@/lib/invite-emails';
import { z } from 'zod';
import {
  buildInvitationUrl,
  resolveAppBaseUrl,
  sendOrgInvitationEmail,
} from '@/lib/email.server';
import { requireAccessMappedOrg } from '@/lib/cloudflare-access-auth.server';
import { actionOnlyLoader } from '@/lib/method-not-allowed';

const legacyInviteMemberFormSchema = z.object({
  email: inviteEmailSchema,
  role: z.enum(['admin', 'member', 'viewer']).default('member'),
});

function isSeatCapacityError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    error.message.startsWith('Your current billing plan includes ')
  );
}

export const loader = actionOnlyLoader('POST', 'DELETE');

export async function action({ request, context, params }: Route.ActionArgs) {
  const orgId = params.id;
  if (!orgId) {
    return Response.json({ error: 'Organization ID is required' }, { status: 400 });
  }

  const env = getEnv(context);
  const authEnv = getAuthEnv(env);

  if (request.method === 'POST') {
    const session = await mappedSession(request, context, env, orgId);
    if (session instanceof Response) return session;
    try {
      const body = await request.json();
      const parsed = legacyInviteMemberFormSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({ error: 'Valid email and role are required' }, { status: 400 });
      }

      const isAdmin = await isOrgAdmin(authEnv, session.user_id, orgId);
      if (!isAdmin) {
        return Response.json({ error: 'Insufficient permissions' }, { status: 403 });
      }

      const email = parsed.data.email.toLowerCase().trim();
      const role = parsed.data.role;

      const orgStub = authEnv.ORG.get(authEnv.ORG.idFromName(orgId));
      const existingInvitation = await orgStub.getInvitationByEmail(email);
      if (existingInvitation) {
        return Response.json(
          { error: `An active invitation already exists for ${email}` },
          { status: 409 },
        );
      }

      const org = await orgStub.getInfo();
      if (!org) {
        return Response.json({ error: 'Organization not found' }, { status: 404 });
      }
      const invitation = (await createInvitations(
        authEnv,
        orgId,
        [email],
        role,
        session.user_id,
      ))[0];
      const inviter = await authEnv.USER.get(
        authEnv.USER.idFromName(session.user_id)
      ).getProfile();

      const baseUrl = resolveAppBaseUrl(env, new URL(request.url));
      const invitationUrl = buildInvitationUrl(baseUrl, orgId, invitation.id);
      const emailDelivery = await sendOrgInvitationEmail({
        env,
        to: email,
        orgName: org?.name ?? 'your organization',
        inviterName: inviter?.name ?? inviter?.email ?? null,
        role,
        invitationUrl,
        expiresAt: invitation.expires_at,
      });

      return Response.json({
        id: invitation.id,
        email,
        role,
        expires_at: invitation.expires_at,
        invitation_url: invitationUrl,
        email_delivery: emailDelivery.status,
        email_delivery_reason: emailDelivery.reason ?? null,
      });
    } catch (error) {
      console.error('Create invitation error:', error);
      if (isSeatCapacityError(error)) {
        return Response.json(
          {
            error: 'insufficient_paid_seats',
            message: error.message,
          },
          { status: 409 },
        );
      }
      return Response.json(
        {
          error:
            error instanceof Error
              ? error.message
              : 'Failed to create invitation',
        },
        { status: 500 },
      );
    }
  }

  if (request.method === 'DELETE') {
    const cookie = await getSession(request, context, { cookieOnly: true });
    if (!cookie) return Response.json({ error: 'Not authenticated' }, { status: 401 });
    try {
      const body = await request.json().catch(() => null);
      const invitationId =
        body && typeof body === 'object'
          ? (body as { invitation_id?: string }).invitation_id
          : undefined;

      if (!invitationId) {
        return Response.json({ error: 'Invitation ID is required' }, { status: 400 });
      }

      const invitation = await getInvitation(authEnv, orgId, invitationId);
      if (!invitation) {
        return Response.json({ error: 'Invitation not found' }, { status: 404 });
      }

      const user = await authEnv.USER.get(
        authEnv.USER.idFromName(cookie.session.user_id)
      ).getProfile();
      if (!user) {
        return Response.json({ error: 'Not authenticated' }, { status: 401 });
      }

      if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
        // Cancelling someone else's invitation still requires mapped org-admin access.
        const adminSession = await mappedSession(request, context, env, orgId);
        if (adminSession instanceof Response) return adminSession;
        if (!await isOrgAdmin(authEnv, adminSession.user_id, orgId)) {
          return Response.json({ error: 'Insufficient permissions' }, { status: 403 });
        }
      }

      const orgStub = authEnv.ORG.get(authEnv.ORG.idFromName(orgId));
      await orgStub.deleteInvitation(invitationId);

      return Response.json({ success: true });
    } catch (error) {
      if (error instanceof Response) return error;
      console.error('Delete invitation error:', error);
      return Response.json({ error: 'Failed to delete invitation' }, { status: 500 });
    }
  }

  return Response.json({ error: 'Method not allowed' }, { status: 405 });
}

async function mappedSession(
  request: Request, context: Route.ActionArgs['context'], env: CloudflareEnv, orgId: string,
): Promise<Session | Response> {
  // The caller checks active org-admin membership on the target. For a different
  // target the session's own org still needs an independent entry check.
  let auth = await getSession(request, context, { orgAccess: "resource" });
  if (auth && auth.session.org_id !== orgId) auth = await getSession(request, context);
  if (!auth) return Response.json({ error: 'Not authenticated' }, { status: 401 });
  return await requireAccessMappedOrg(request, env, auth.session, orgId) ?? auth.session;
}
