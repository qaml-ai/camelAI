import type { CloudflareEnv } from "./cloudflare.server";
import { safeRedirectPath } from "./safe-redirect";
import {
  resolveAppBaseUrl,
  sendEmailVerificationEmail,
  type EmailDeliveryResult,
} from "./email.server";
import {
  createEmailVerificationToken,
  EMAIL_VERIFICATION_TOKEN_TTL_MS,
} from "./email-verification-token";

export function invitationVerificationPath(next: unknown): string | null {
  const path = safeRedirectPath(typeof next === "string" ? next : null);
  return /^\/invitations\/[^/?#]+\/[^/?#]+$/.test(path) ? path : null;
}

export async function sendUserVerificationEmail(args: {
  env: Pick<
    CloudflareEnv,
    | "TOKEN_SIGNING_SECRET"
    | "WORKER_BASE_URL"
    | "EMAIL"
    | "EMAIL_FROM_ADDRESS"
    | "CF_ACCOUNT_ID"
    | "CF_DISPATCH_NAMESPACE"
  >;
  requestUrl: URL;
  userId: string;
  email: string;
  next?: string | null;
}): Promise<EmailDeliveryResult> {
  const { env, requestUrl, userId } = args;
  const email = args.email.trim().toLowerCase();

  const issuedAt = Date.now();
  const expiresAt = issuedAt + EMAIL_VERIFICATION_TOKEN_TTL_MS;
  const token = await createEmailVerificationToken(env.TOKEN_SIGNING_SECRET, {
    user_id: userId,
    email,
    issuedAt,
    ttlMs: EMAIL_VERIFICATION_TOKEN_TTL_MS,
  });

  const baseUrl = resolveAppBaseUrl(env, requestUrl);
  const verificationUrl = new URL("/api/auth/verify-email", baseUrl);
  verificationUrl.searchParams.set("token", token);
  const next = invitationVerificationPath(args.next);
  if (next) verificationUrl.searchParams.set("next", next);

  return sendEmailVerificationEmail({
    env,
    to: email,
    verificationUrl: verificationUrl.toString(),
    expiresAt,
  });
}
