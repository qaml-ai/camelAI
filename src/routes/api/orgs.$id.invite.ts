import type { Route } from './+types/orgs.$id.invite';
import { getEnv } from '@/lib/cloudflare.server';
import { getAuthEnv } from '@/lib/auth-helpers';
import { getSession, requirePathOrgSession } from '@/lib/auth.server';
import { orgEntryBeforeMembershipDenial } from '@/lib/org-entry.server';
import {
  createInvitations,
  getInvitation,
} from '@/lib/auth-do';
import { inviteEmailSchema } from '@/lib/invite-emails';
import { isViewerRole, viewerRoleUnavailableResponse } from '@/lib/org-roles';
import { z } from 'zod';
import {
  buildInvitationUrl,
  resolveAppBaseUrl,
  sendOrgInvitationEmail,
} from '@/lib/email.server';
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
    try {
      const session = await requirePathOrgSession(request, context, orgId, 'admin');
      const body = await request.json();
      const parsed = legacyInviteMemberFormSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json({ error: 'Valid email and role are required' }, { status: 400 });
      }
      if (isViewerRole(parsed.data.role)) return viewerRoleUnavailableResponse();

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
      if (error instanceof Response) return error;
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

      if (user.email_verified_at == null || user.email.toLowerCase() !== invitation.email.toLowerCase()) {
        await requirePathOrgSession(request, context, orgId, 'admin');
      } else {
        const denial = await orgEntryBeforeMembershipDenial(request, env, cookie.session, orgId);
        if (denial) return denial;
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
