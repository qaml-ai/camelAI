import type { AppLoadContext } from "react-router";
import { requireUserContext } from "@/lib/auth.server";
import { getEnv } from "@/lib/cloudflare.server";
import { sendUserVerificationEmail } from "@/lib/email-verification.server";
import { isSelfhostRuntime } from "@/lib/selfhost-runtime";
import { SELFHOST_EMAIL_VERIFICATION_DISABLED_MESSAGE } from "@/lib/selfhost-capabilities";
import { actionOnlyLoader } from '@/lib/method-not-allowed';

export const loader = actionOnlyLoader('POST');

export async function action({
  request,
  context,
}: {
  request: Request;
  context: AppLoadContext;
}) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const { user } = await requireUserContext(request, context, { cookieOnly: true });
  const env = getEnv(context);
  if (isSelfhostRuntime(env)) {
    return Response.json(
      { error: SELFHOST_EMAIL_VERIFICATION_DISABLED_MESSAGE },
      { status: 503 },
    );
  }
  const userStub = env.USER.get(env.USER.idFromName(user.id));
  const verificationStatus = await userStub.getEmailVerificationStatus();

  if (!verificationStatus.required || verificationStatus.verified) {
    return Response.json({
      success: true,
      alreadyVerified: verificationStatus.verified,
    });
  }

  let next: unknown;
  const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (request.body && contentType === "application/json") {
    const body = await request.json<{ next?: unknown } | null>();
    next = body?.next;
  } else if (request.body && (contentType === "application/x-www-form-urlencoded" || contentType === "multipart/form-data")) {
    next = (await request.formData()).get("next");
  }
  const delivery = await sendUserVerificationEmail({
    env,
    requestUrl: new URL(request.url),
    userId: user.id,
    email: user.email,
    next: typeof next === "string" ? next : undefined,
  });

  if (delivery.status === "sent") {
    return Response.json({ success: true });
  }

  console.error("Failed to send verification email:", delivery.reason);
  return Response.json(
    {
      error: "Unable to send verification email right now. Please try again.",
    },
    { status: delivery.status === "skipped" ? 503 : 500 },
  );
}
