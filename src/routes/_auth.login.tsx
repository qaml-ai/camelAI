import { safeRedirectPath } from "@/lib/safe-redirect";
import { useLoaderData } from "react-router";
import type { Route } from "./+types/_auth.login";
import { LoginForm } from "@/components/auth/login-form";

export function meta() {
  return [
    { title: "Sign In - camelAI" },
    { name: "description", content: "Sign in to your camelAI account" },
  ];
}

const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  oauth_denied: 'You cancelled the sign-in.',
  oauth_state_invalid: 'Sign-in expired. Please try again.',
  oauth_race_condition: 'Sign-in conflict. Please try again.',
  oauth_email_domain_blocked: 'Sign-up from this email domain is not allowed.',
  oauth_failed: 'Sign-in failed. Please try again.',
  oauth_invalid: 'Invalid sign-in response. Please try again.',
  oauth_config: 'OAuth is not configured. Please contact support.',
  oauth_banned: 'This account has been blocked.',
};

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const redirectTo = safeRedirectPath(url.searchParams.get("redirect"));
  const errorCode = url.searchParams.get("error");
  const oauthError = errorCode
    ? (OAUTH_ERROR_MESSAGES[errorCode] ?? null)
    : null;
  const passwordResetSuccess = url.searchParams.get("passwordReset") === "1";
  const emailVerified = url.searchParams.get("emailVerified") === "1";
  return { redirectTo, oauthError, passwordResetSuccess, emailVerified };
}

export default function LoginPage() {
  const { redirectTo, oauthError, passwordResetSuccess, emailVerified } =
    useLoaderData<typeof loader>();
  return (
    <LoginForm
      redirectTo={redirectTo}
      oauthError={oauthError}
      passwordResetSuccess={passwordResetSuccess}
      emailVerified={emailVerified}
    />
  );
}
