import type { SessionData } from "./session-kv";
import { createSignedSession, type SignedSessionData } from "./signed-session";

/** Create the HMAC-signed token that goes in the normal app session cookie. */
export async function createSession(
  env: { TOKEN_SIGNING_SECRET: string },
  userId: string,
  orgId: string,
  workspaceId: string | null = null,
  userInfo?: { name?: string | null; email?: string | null },
  options?: {
    authSource?: SignedSessionData["auth_source"];
    expiresAt?: number;
    ssoConnectionId?: string;
    ssoConfigVersion?: number;
  },
): Promise<{ signedToken: string; sessionData: SessionData }> {
  const now = Date.now();
  const signedSession: SignedSessionData = {
    user_id: userId,
    org_id: orgId,
    workspace_id: workspaceId,
    created_at: now,
    expires_at: options?.expiresAt,
    sso_connection_id: options?.ssoConnectionId ?? null,
    sso_config_version: options?.ssoConfigVersion ?? null,
    user_name: userInfo?.name ?? null,
    user_email: userInfo?.email ?? null,
    auth_source: options?.authSource ?? null,
  };
  const signedToken = await createSignedSession(env.TOKEN_SIGNING_SECRET, signedSession);
  return {
    signedToken,
    sessionData: { ...signedSession, last_accessed: now },
  };
}
